import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import {
  NotificationCommandClientError,
  listUncertainNotificationCommands,
  markAutomationNotificationsRead,
  retryNotificationCommand,
  type NotificationCommandOutboxRecord,
} from "../automationNotificationCommands";
import { automationStatusLabel, browserNotificationSummary, parseAutomationEventEnvelope } from "../automations";
import { getTaskCommandActor } from "../taskCommands";
import type { AutomationEventEnvelope } from "../types";

interface AutomationNotificationCenterProps {
  open: boolean;
  onClose: () => void;
  onUnreadChange: (count: number, overflow: boolean) => void;
  onOpenAutomation: (automationId: string) => void;
  onOpenTask: (taskId: string) => void;
}

function eventTitle(event: AutomationEventEnvelope): string {
  if (event.payload.type === "occurrence-state") return event.payload.status === "succeeded" ? "Execution completed · unverified" : `Occurrence ${automationStatusLabel(event.payload.status)}`;
  if (event.payload.type === "automation-misfire") return `${event.payload.missedCount} occurrence${event.payload.missedCount === 1 ? "" : "s"} missed`;
  return `Automation ${event.payload.action.replace(/-/g, " ")}`;
}

function eventDetail(event: AutomationEventEnvelope): string {
  if (event.payload.type === "occurrence-state") return event.payload.reason ?? `${event.payload.trigger} occurrence · definition r${event.payload.definitionRevision}`;
  if (event.payload.type === "automation-misfire") return `${event.payload.policy.replace(/_/g, " ")} · ${event.payload.materializedCount} materialized`;
  return event.payload.reason ?? `${event.payload.status} · definition r${event.payload.definitionRevision}`;
}

function eventTone(event: AutomationEventEnvelope): "success" | "warning" | "danger" | "info" {
  if (event.payload.type === "occurrence-state") {
    if (event.payload.status === "succeeded") return "success";
    if (event.payload.status === "failed" || event.payload.status === "interrupted") return "danger";
    if (event.payload.status === "needs_attention" || event.payload.status === "skipped") return "warning";
  }
  if (event.payload.type === "automation-misfire" || (event.payload.type === "automation-state" && event.payload.action === "system-paused")) return "warning";
  return "info";
}

function mergeNotificationEvents(current: AutomationEventEnvelope[], incoming: AutomationEventEnvelope[]): AutomationEventEnvelope[] {
  const byId = new Map(current.map((event) => [event.eventId, event]));
  for (const event of incoming) {
    const previous = byId.get(event.eventId);
    if (previous && (previous.cursor !== event.cursor || previous.automationId !== event.automationId)) throw new Error("Notification replay changed durable event identity");
    byId.set(event.eventId, event);
  }
  return [...byId.values()].sort((left, right) => right.cursor - left.cursor);
}

export function AutomationNotificationCenter({ open, onClose, onUnreadChange, onOpenAutomation, onOpenTask }: AutomationNotificationCenterProps) {
  const [actor, setActor] = useState("");
  const [events, setEvents] = useState<AutomationEventEnvelope[]>([]);
  const [readThroughCursor, setReadThroughCursor] = useState(0);
  const [previousCursor, setPreviousCursor] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [locks, setLocks] = useState<NotificationCommandOutboxRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const latestCursorRef = useRef(0);
  const initializedRef = useRef(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onUnreadChangeRef = useRef(onUnreadChange);

  const refreshLocks = useCallback(async () => {
    try {
      setLocks(await listUncertainNotificationCommands());
    } catch (cause) {
      setError(`Notification command journal unavailable: ${(cause as Error).message}`);
    }
  }, []);

  const loadLatest = useCallback(async (currentActor: string) => {
    setLoading(true);
    try {
      const page = await api.listAutomationNotifications({ actor: currentActor, unreadOnly: false, limit: 100 });
      setEvents(page.items.sort((left, right) => right.cursor - left.cursor));
      setReadThroughCursor(page.readThroughCursor);
      setPreviousCursor(page.previousCursor);
      latestCursorRef.current = Math.max(page.readThroughCursor, ...page.items.map((event) => event.cursor));
      initializedRef.current = true;
      setError("");
    } catch (cause) {
      setError(`Could not load the durable automation inbox: ${(cause as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void getTaskCommandActor().then((value) => {
      setActor(value);
      return Promise.all([loadLatest(value), refreshLocks()]);
    }).catch((cause) => setError((cause as Error).message));
  }, [loadLatest, refreshLocks]);

  const catchUp = useCallback(async () => {
    if (!actor || !initializedRef.current) return;
    try {
      let afterCursor = latestCursorRef.current;
      const incoming: AutomationEventEnvelope[] = [];
      let moreAvailable = false;
      for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
        const page = await api.listAutomationNotifications({ actor, afterCursor, unreadOnly: false, limit: 100 });
        incoming.push(...page.items.map((event) => parseAutomationEventEnvelope(event)));
        setReadThroughCursor(page.readThroughCursor);
        if (page.nextCursor === undefined) {
          moreAvailable = false;
          break;
        }
        moreAvailable = true;
        afterCursor = page.nextCursor;
      }
      if (incoming.length === 0) {
        if (!moreAvailable) setError("");
        return;
      }
      const genuinelyNew = incoming.filter((event) => event.cursor > latestCursorRef.current);
      latestCursorRef.current = Math.max(latestCursorRef.current, ...genuinelyNew.map((event) => event.cursor));
      setEvents((current) => mergeNotificationEvents(current, genuinelyNew));
      setError(moreAvailable
        ? "More than 1,000 durable notifications arrived. Catch-up will continue from the last accepted cursor."
        : "");
      if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.visibilityState === "hidden") {
        for (const event of genuinelyNew.filter((item) => item.notification)) {
          const summary = browserNotificationSummary(event);
          new Notification(summary.title, { body: summary.body, tag: `spaghedag:${event.eventId}` });
        }
      }
    } catch (cause) {
      setError(`Automation inbox catch-up failed: ${(cause as Error).message}`);
    }
  }, [actor]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => closeButtonRef.current?.focus());
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [onClose, open]);

  useEffect(() => {
    if (!actor) return;
    const timer = window.setInterval(() => void catchUp(), 5_000);
    const online = () => void catchUp();
    window.addEventListener("online", online);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", online);
    };
  }, [actor, catchUp]);

  const unreadEvents = useMemo(() => events.filter((event) => event.cursor > readThroughCursor), [events, readThroughCursor]);
  const overflow = previousCursor !== undefined && (events.at(-1)?.cursor ?? Number.POSITIVE_INFINITY) > readThroughCursor;
  useEffect(() => {
    onUnreadChangeRef.current = onUnreadChange;
  }, [onUnreadChange]);
  useEffect(() => onUnreadChangeRef.current(unreadEvents.length, overflow), [overflow, unreadEvents.length]);

  const loadOlder = useCallback(async () => {
    if (!actor || previousCursor === undefined) return;
    setLoading(true);
    try {
      const page = await api.listAutomationNotifications({ actor, beforeCursor: previousCursor, unreadOnly: false, limit: 100 });
      setEvents((current) => mergeNotificationEvents(current, page.items));
      setReadThroughCursor(page.readThroughCursor);
      setPreviousCursor(page.previousCursor);
    } catch (cause) {
      setError(`Could not load older notifications: ${(cause as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [actor, previousCursor]);

  const markRead = useCallback(async () => {
    const throughCursor = Math.max(readThroughCursor, ...events.map((event) => event.cursor));
    if (throughCursor <= readThroughCursor || locks.length > 0) return;
    setBusy(true);
    try {
      const receipt = await markAutomationNotificationsRead(throughCursor);
      setReadThroughCursor(receipt.throughCursor);
      setError("");
    } catch (cause) {
      const failure = cause as NotificationCommandClientError;
      setError(failure.message);
      await refreshLocks();
    } finally {
      setBusy(false);
    }
  }, [events, locks.length, readThroughCursor, refreshLocks]);

  const retryLock = useCallback(async (commandId: string) => {
    setBusy(true);
    try {
      const receipt = await retryNotificationCommand(commandId);
      setReadThroughCursor(receipt.throughCursor);
      await refreshLocks();
      setError("");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }, [refreshLocks]);

  const enableSystemAlerts = useCallback(async () => {
    if (typeof Notification === "undefined") {
      setError("This browser does not expose system notifications. The durable in-app inbox remains available.");
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") setError("System alerts were not enabled. The durable in-app inbox remains authoritative.");
    else setError("");
  }, []);

  const shown = unreadOnly ? unreadEvents : events;
  return (
    <aside id="automation-inbox" className={`automation-inbox${open ? " open" : ""}`} aria-hidden={!open} aria-label="Automation notifications">
      <header><div><span className="eyebrow">Durable in-app record</span><h2>Automation inbox</h2><p>{overflow ? `${unreadEvents.length}+ unread in loaded window` : `${unreadEvents.length} unread`}</p></div><button ref={closeButtonRef} className="icon-button" aria-label="Close automation inbox" onClick={onClose}>×</button></header>
      <div className="automation-inbox-actions"><button className="button button-ghost" aria-pressed={unreadOnly} onClick={() => setUnreadOnly((value) => !value)}>Unread only</button><button className="button button-ghost" onClick={() => void enableSystemAlerts()}>Enable system alerts</button><button className="button button-primary" disabled={busy || locks.length > 0 || unreadEvents.length === 0} onClick={() => void markRead()}>{busy ? "Recording…" : "Mark loaded as read"}</button></div>
      <p className="automation-truth-note">This inbox is authoritative. Browser/system alerts are optional best-effort mirrors; email, push, and webhooks are unavailable in V1.</p>
      {error && <div className="automation-notice notice-danger" role="alert">{error}</div>}
      {locks.map((lock) => <div className="automation-inbox-lock" role="alert" key={lock.commandId}><span>Read receipt <code>{lock.commandId.slice(0, 8)}</code> is uncertain. No newer acknowledgement will be sent.</span><button className="button button-ghost" disabled={busy} onClick={() => void retryLock(lock.commandId)}>Retry exact receipt</button></div>)}
      <div className="automation-inbox-list" aria-busy={loading} aria-live="polite">
        {loading && events.length === 0 && <p className="automation-empty">Loading durable notifications…</p>}
        {!loading && shown.length === 0 && <p className="automation-empty">{unreadOnly ? "No unread notifications." : "No automation notifications yet."}</p>}
        {shown.map((event) => {
          const unread = event.cursor > readThroughCursor;
          const taskId = event.payload.type === "occurrence-state" ? event.payload.taskId : undefined;
          return <article key={event.eventId} className={`automation-inbox-item inbox-${eventTone(event)}${unread ? " unread" : ""}`}><span className="inbox-mark" aria-hidden="true" /><div><header><strong>{eventTitle(event)}</strong>{unread && <em>Unread</em>}</header><p>{eventDetail(event)}</p><small><time dateTime={event.timestamp}>{new Date(event.timestamp).toLocaleString()}</time> · cursor {event.cursor} · seq {event.seq}</small><code title={event.automationId}>automation {event.automationId.slice(0, 8)}</code></div><footer><button className="button button-ghost" onClick={() => { onOpenAutomation(event.automationId); onClose(); }}>Open automation</button>{taskId && <button className="button button-ghost" onClick={() => { onOpenTask(taskId); onClose(); }}>Open task</button>}</footer></article>;
        })}
        {previousCursor !== undefined && !unreadOnly && <button className="button button-ghost automation-load-more" disabled={loading} onClick={() => void loadOlder()}>{loading ? "Loading…" : "Load older notifications"}</button>}
      </div>
    </aside>
  );
}
