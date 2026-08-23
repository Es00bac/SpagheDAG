import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import {
  AutomationCommandClientError,
  dispatchAutomationCommand,
  inspectAutomationCommand,
  listUncertainAutomationCommands,
  retryAutomationCommand,
  type AutomationCommandOutboxRecord,
} from "../automationCommands";
import {
  automationDraftKey,
  getAutomationDraft,
  newAutomationDraftKey,
  prepareAutomationDraft,
  putAutomationDraft,
  settleAutomationDraftLockByCommand,
  type AutomationEditorDraft,
} from "../automationDrafts";
import {
  AUTOMATION_LIMITS,
  automationOccurrenceTerminal,
  automationStatusLabel,
  parseAutomationScheduleInput,
  readableAutomationSchedule,
} from "../automations";
import {
  automationProjectId,
  definitionFromAutomationDraft,
  draftFromAutomation,
  occurrenceCanCancel,
  occurrenceTone,
  targetSummary,
} from "../automationUi";
import { createTaskCommandUuid } from "../taskCommands";
import type {
  AutomationCommandIntent,
  AutomationOccurrenceRecord,
  AutomationListView,
  AutomationRecord,
  AutomationRevisionView,
  AutomationSchedulePreviewView,
  Graph,
  ProjectRecord,
  RunSummary,
} from "../types";

interface AutomationWorkbenchProps {
  active: boolean;
  onOpenTask: (taskId: string) => void;
  openAutomation?: { automationId: string; requestId: number };
}

type Notice = { tone: "info" | "success" | "warning" | "danger"; text: string };

function relativeTime(value: number | undefined, now: number): string {
  if (value === undefined) return "—";
  const delta = value - now;
  const absolute = Math.abs(delta);
  if (absolute < 60_000) return delta >= 0 ? "in under a minute" : "just now";
  if (absolute < 3_600_000) return `${delta >= 0 ? "in " : ""}${Math.round(absolute / 60_000)}m${delta < 0 ? " ago" : ""}`;
  if (absolute < 86_400_000) return `${delta >= 0 ? "in " : ""}${Math.round(absolute / 3_600_000)}h${delta < 0 ? " ago" : ""}`;
  return `${delta >= 0 ? "in " : ""}${Math.round(absolute / 86_400_000)}d${delta < 0 ? " ago" : ""}`;
}

function absoluteTime(value: number | undefined): string {
  return value === undefined ? "Unavailable" : new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function referenceSummary(record: AutomationRecord): string {
  const references = record.definition.target.references ?? [];
  const staticCount = references.filter((reference) => reference.capture === "at_definition").length;
  const mutableCount = references.length - staticCount;
  return `${staticCount} frozen · ${mutableCount} recaptured`;
}

function selectionSummary(record: AutomationRecord): string {
  const target = record.definition.target;
  const extensions = target.extensions?.explicit.length ?? 0;
  if (target.kind === "existing_task") return `${extensions} extensions · task context frozen`;
  return `${extensions} extensions · MCP ${target.mcp?.mode ?? "default"} · plugins ${target.plugins?.mode ?? "none"}`;
}

function scheduleInputFromDraft(draft: AutomationEditorDraft) {
  if (draft.scheduleKind === "at") {
    const at = Date.parse(draft.atLocal);
    if (!Number.isFinite(at)) throw new Error("Choose a valid one-time date and time.");
    return parseAutomationScheduleInput({ kind: "at", at });
  }
  return parseAutomationScheduleInput({
    kind: "cron",
    expression: draft.cronExpression,
    timezone: draft.timezone,
    dialect: "numeric-vixie-5",
    dstPolicy: { gap: "skip", overlap: "first" },
  });
}

function commandLabel(intent: AutomationCommandIntent["type"]): string {
  return intent.replace("automation.", "").replace("occurrence.", "occurrence ").replace(/_/g, " ");
}

export function AutomationWorkbench({ active, onOpenTask, openAutomation }: AutomationWorkbenchProps) {
  const [automations, setAutomations] = useState<AutomationRecord[]>([]);
  const [automationPreviousCursor, setAutomationPreviousCursor] = useState<number>();
  const [limits, setLimits] = useState<AutomationListView["limits"]>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<AutomationRecord>();
  const [occurrences, setOccurrences] = useState<AutomationOccurrenceRecord[]>([]);
  const [occurrenceCursor, setOccurrenceCursor] = useState<number>();
  const [revision, setRevision] = useState<AutomationRevisionView>();
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [graphs, setGraphs] = useState<Graph[]>([]);
  const [tasks, setTasks] = useState<RunSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<AutomationEditorDraft>(() => prepareAutomationDraft(undefined));
  const [draftScope, setDraftScope] = useState(newAutomationDraftKey());
  const [preview, setPreview] = useState<AutomationSchedulePreviewView>();
  const [previewError, setPreviewError] = useState("");
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState<string>();
  const [locks, setLocks] = useState<AutomationCommandOutboxRecord[]>([]);
  const [filter, setFilter] = useState<"all" | AutomationRecord["status"]>("all");
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(Date.now());
  const scopeRef = useRef(draftScope);
  const draftRef = useRef(draft);
  const loadGeneration = useRef(0);

  useEffect(() => {
    scopeRef.current = draftScope;
    draftRef.current = draft;
  }, [draft, draftScope]);

  const refreshLocks = useCallback(async () => {
    try {
      setLocks(await listUncertainAutomationCommands());
    } catch (error) {
      setNotice({ tone: "danger", text: `Automation command journal unavailable: ${(error as Error).message}` });
    }
  }, []);

  const refreshCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const response = await api.listAutomations({ limit: 100 });
      const byId = new Map(response.items.map((record) => [record.automationId, record]));
      const sorted = [...byId.values()].sort((left, right) => right.cursor - left.cursor);
      setAutomations(sorted);
      setLimits(response.limits);
      setAutomationPreviousCursor(response.previousCursor);
      setSelectedId((current) => current && byId.has(current) ? current : sorted.find((item) => item.status !== "deleted")?.automationId ?? sorted[0]?.automationId ?? null);
      setNotice(undefined);
    } catch (error) {
      setNotice({ tone: "danger", text: `Could not load automations: ${(error as Error).message}` });
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshSelected = useCallback(async (automationId: string, resetOccurrences = true) => {
    try {
      const [record, history] = await Promise.all([
        api.getAutomation(automationId),
        api.listAutomationOccurrences(automationId, { limit: 100 }),
      ]);
      setSelected(record);
      setOccurrences(history.items.sort((left, right) => right.cursor - left.cursor));
      setOccurrenceCursor(history.previousCursor);
      if (resetOccurrences) setRevision(undefined);
    } catch (error) {
      setNotice({ tone: "danger", text: `Could not load automation detail: ${(error as Error).message}` });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void Promise.all([
      refreshCatalog(),
      refreshLocks(),
      api.getProjects().then(setProjects),
      api.getGraphs().then(setGraphs),
      api.getRuns({ archived: "false" }).then(setTasks),
    ]).catch((error) => setNotice({ tone: "danger", text: (error as Error).message }));
  }, [active, refreshCatalog, refreshLocks]);

  useEffect(() => {
    if (!active || !selectedId) {
      if (!selectedId) {
        setSelected(undefined);
        setOccurrences([]);
      }
      return;
    }
    void refreshSelected(selectedId);
  }, [active, refreshSelected, selectedId]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (!editorOpen || draft.lock) return;
    const timer = window.setTimeout(() => void putAutomationDraft(draftScope, draft).catch((error) => {
      setNotice({ tone: "danger", text: `Automation draft could not be saved: ${(error as Error).message}` });
    }), 350);
    return () => window.clearTimeout(timer);
  }, [draft, draftScope, editorOpen]);

  useEffect(() => {
    if (!editorOpen) return;
    const timer = window.setTimeout(() => {
      try {
        const schedule = scheduleInputFromDraft(draft);
        setPreviewError("");
        void api.previewAutomationSchedule({ schedule, after: Date.now(), count: 5 })
          .then(setPreview)
          .catch((error) => {
            setPreview(undefined);
            setPreviewError((error as Error).message);
          });
      } catch (error) {
        setPreview(undefined);
        setPreviewError((error as Error).message);
      }
    }, 450);
    return () => window.clearTimeout(timer);
  }, [draft.atLocal, draft.cronExpression, draft.scheduleKind, draft.timezone, editorOpen]);

  const switchDraft = useCallback(async (key: string, fallback: AutomationEditorDraft) => {
    const generation = loadGeneration.current + 1;
    loadGeneration.current = generation;
    try {
      await putAutomationDraft(scopeRef.current, draftRef.current);
    } catch {
      // The visible notice from autosave is sufficient; never erase the in-memory draft.
    }
    const stored = await getAutomationDraft(key).catch(() => undefined);
    if (loadGeneration.current !== generation) return;
    const next = prepareAutomationDraft(stored ?? fallback);
    setDraftScope(key);
    setDraft(next);
    scopeRef.current = key;
    draftRef.current = next;
  }, []);

  const beginNew = useCallback(() => {
    const projectId = projects.find((project) => !project.archived)?.id ?? "";
    const graphId = graphs[0]?.id ?? "";
    const key = newAutomationDraftKey(projectId);
    void switchDraft(key, prepareAutomationDraft({ projectId, graphId })).then(() => {
      setSelectedId(null);
      setSelected(undefined);
      setEditorOpen(true);
      setNotice(undefined);
    });
  }, [graphs, projects, switchDraft]);

  const beginEdit = useCallback(() => {
    if (!selected) return;
    void switchDraft(automationDraftKey(selected.automationId), draftFromAutomation(selected)).then(() => {
      setEditorOpen(true);
      setNotice(undefined);
    });
  }, [selected, switchDraft]);

  const closeEditor = useCallback(() => {
    void putAutomationDraft(scopeRef.current, draftRef.current).catch((error) => {
      setNotice({ tone: "danger", text: `Automation draft could not be saved: ${(error as Error).message}` });
    });
    setEditorOpen(false);
  }, []);

  const selectAutomation = useCallback((automationId: string) => {
    if (editorOpen) closeEditor();
    setSelectedId(automationId);
    setNotice(undefined);
  }, [closeEditor, editorOpen]);

  useEffect(() => {
    if (!active || !openAutomation?.automationId) return;
    selectAutomation(openAutomation.automationId);
    // requestId deliberately replays navigation even when the same automation is already selected.
  }, [active, openAutomation?.requestId, selectAutomation]);

  const settleDraft = useCallback(async (commandId: string, outcome: "applied" | "rejected") => {
    const settled = await settleAutomationDraftLockByCommand(commandId, outcome);
    if (!settled || settled.key !== scopeRef.current) return;
    if (settled.record) setDraft(prepareAutomationDraft(settled.record));
  }, []);

  const submitDefinition = useCallback(async () => {
    let definition;
    try {
      definition = definitionFromAutomationDraft(draft);
    } catch (error) {
      setNotice({ tone: "danger", text: (error as Error).message });
      return;
    }
    const editing = Boolean(selected && selectedId === selected.automationId);
    const automationId = editing ? selected!.automationId : createTaskCommandUuid();
    const intent: AutomationCommandIntent = { type: editing ? "automation.update" : "automation.create", definition };
    setBusy(intent.type);
    let preparedCommandId: string | undefined;
    try {
      const receipt = await dispatchAutomationCommand({
        automationId,
        expectedRevision: editing ? selected!.revision : 0,
        intent,
        onPrepared: async (envelope) => {
          preparedCommandId = envelope.commandId;
          const locked = prepareAutomationDraft({ ...draftRef.current, lock: { commandId: envelope.commandId, automationId, intentType: intent.type as "automation.create" | "automation.update", expectedRevision: editing ? selected!.revision : 0 } });
          await putAutomationDraft(scopeRef.current, locked);
          setDraft(locked);
        },
      });
      await settleDraft(receipt.commandId, "applied");
      setEditorOpen(false);
      setSelectedId(automationId);
      setNotice({ tone: "success", text: editing ? "Automation revision saved. Running occurrences remain bound to their original revision." : "Automation created with an immutable launch snapshot." });
      await refreshCatalog();
      await refreshSelected(automationId);
    } catch (error) {
      const failure = error as AutomationCommandClientError;
      const commandId = failure.details?.commandId ?? preparedCommandId;
      if ((failure.kind === "rejected" || failure.kind === "revision-conflict") && commandId) await settleDraft(commandId, "rejected");
      setNotice({ tone: failure.kind === "uncertain" || failure.kind === "storage" ? "warning" : "danger", text: failure.message });
      await refreshLocks();
    } finally {
      setBusy(undefined);
    }
  }, [draft, refreshCatalog, refreshLocks, refreshSelected, selected, selectedId, settleDraft]);

  const runCommand = useCallback(async (record: AutomationRecord, intent: AutomationCommandIntent) => {
    if (intent.type === "automation.delete" && !window.confirm("Delete this automation definition? Immutable occurrence and task history is retained. Active tasks continue; undispatched occurrences are cancelled.")) return;
    setBusy(`${record.automationId}:${intent.type}`);
    try {
      const receipt = await dispatchAutomationCommand({ automationId: record.automationId, expectedRevision: record.revision, intent });
      setNotice({ tone: "success", text: intent.type === "automation.trigger" ? "Run now accepted as an exact manual occurrence; cadence is unchanged." : `${commandLabel(intent.type)} applied.` });
      await refreshCatalog();
      await refreshSelected(record.automationId);
      if (receipt.result?.type === "automation.triggered") setOccurrenceCursor(undefined);
    } catch (error) {
      const failure = error as AutomationCommandClientError;
      setNotice({ tone: failure.kind === "uncertain" || failure.kind === "storage" ? "warning" : "danger", text: failure.message });
      await refreshLocks();
    } finally {
      setBusy(undefined);
    }
  }, [refreshCatalog, refreshLocks, refreshSelected]);

  const cancelOccurrence = useCallback(async (occurrence: AutomationOccurrenceRecord) => {
    if (!selected) return;
    await runCommand(selected, { type: "occurrence.cancel", occurrenceId: occurrence.occurrenceId });
  }, [runCommand, selected]);

  const loadMoreOccurrences = useCallback(async () => {
    if (!selectedId || occurrenceCursor === undefined) return;
    setLoadingMore(true);
    try {
      const page = await api.listAutomationOccurrences(selectedId, { beforeCursor: occurrenceCursor, limit: 100 });
      setOccurrences((current) => {
        const byId = new Map([...current, ...page.items].map((item) => [item.occurrenceId, item]));
        return [...byId.values()].sort((left, right) => right.cursor - left.cursor);
      });
      setOccurrenceCursor(page.previousCursor);
    } catch (error) {
      setNotice({ tone: "danger", text: `Could not load more occurrence history: ${(error as Error).message}` });
    } finally {
      setLoadingMore(false);
    }
  }, [occurrenceCursor, selectedId]);

  const loadOlderAutomations = useCallback(async () => {
    if (automationPreviousCursor === undefined) return;
    setLoadingMore(true);
    try {
      const page = await api.listAutomations({ beforeCursor: automationPreviousCursor, limit: 100 });
      setAutomations((current) => {
        const byId = new Map([...current, ...page.items].map((item) => [item.automationId, item]));
        return [...byId.values()].sort((left, right) => right.cursor - left.cursor);
      });
      setAutomationPreviousCursor(page.previousCursor);
    } catch (error) {
      setNotice({ tone: "danger", text: `Could not load older automations: ${(error as Error).message}` });
    } finally {
      setLoadingMore(false);
    }
  }, [automationPreviousCursor]);

  const inspectRevision = useCallback(async (definitionRevision: number) => {
    if (!selectedId) return;
    setBusy(`revision:${definitionRevision}`);
    try {
      setRevision(await api.getAutomationRevision(selectedId, definitionRevision));
    } catch (error) {
      setNotice({ tone: "danger", text: `Could not inspect revision ${definitionRevision}: ${(error as Error).message}` });
    } finally {
      setBusy(undefined);
    }
  }, [selectedId]);

  const reconcileLock = useCallback(async (lock: AutomationCommandOutboxRecord, retry: boolean) => {
    setBusy(`lock:${lock.commandId}`);
    try {
      const receipt = retry ? await retryAutomationCommand(lock.commandId) : await inspectAutomationCommand(lock.commandId);
      if (receipt.status === "pending") {
        setNotice({ tone: "warning", text: `Command ${lock.commandId.slice(0, 8)} is durably pending; its exact draft remains locked.` });
      } else {
        await settleDraft(lock.commandId, receipt.status === "applied" ? "applied" : "rejected");
        setNotice({ tone: receipt.status === "applied" ? "success" : "danger", text: `Command ${lock.commandId.slice(0, 8)} is ${receipt.status}.` });
      }
      await Promise.all([refreshLocks(), refreshCatalog()]);
      if (selectedId) await refreshSelected(selectedId);
    } catch (error) {
      setNotice({ tone: "warning", text: (error as Error).message });
    } finally {
      setBusy(undefined);
    }
  }, [refreshCatalog, refreshLocks, refreshSelected, selectedId, settleDraft]);

  const filtered = useMemo(() => automations.filter((record) => {
    if (filter !== "all" && record.status !== filter) return false;
    const needle = query.trim().toLocaleLowerCase();
    return !needle || `${record.definition.name} ${record.automationId} ${automationProjectId(record)}`.toLocaleLowerCase().includes(needle);
  }), [automations, filter, query]);

  const currentLock = useMemo(() => locks.find((lock) => lock.envelope.automationId === (selectedId ?? draft.lock?.automationId)), [draft.lock?.automationId, locks, selectedId]);
  const runningCount = occurrences.filter((item) => !automationOccurrenceTerminal(item.status)).length;
  const patchDraft = <K extends keyof AutomationEditorDraft>(key: K, value: AutomationEditorDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  return (
    <section className="automation-workbench" aria-label="Scheduled task automations">
      <aside className="automation-list-pane">
        <header className="automation-pane-header">
          <div><span className="eyebrow">Local scheduler</span><h1>Automations</h1></div>
          <button className="button button-primary" onClick={beginNew}>New</button>
        </header>
        <p className="automation-truth-note">Definitions schedule occurrences. Every admitted occurrence owns a normal task and a fresh provider session.</p>
        <div className="automation-filter-bar">
          <input aria-label="Search automations" placeholder="Search automations" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="Filter automation status" value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
            <option value="all">All states</option><option value="active">Active</option><option value="paused">Paused</option><option value="completed">Completed</option><option value="deleted">Deleted</option>
          </select>
        </div>
        <div className="automation-list" aria-busy={loading}>
          {loading && <p className="automation-empty">Loading durable definitions…</p>}
          {!loading && filtered.length === 0 && <p className="automation-empty">No matching automations.</p>}
          {filtered.map((record) => (
            <button key={record.automationId} className={`automation-row status-${record.status}${selectedId === record.automationId ? " selected" : ""}`} aria-current={selectedId === record.automationId ? "true" : undefined} onClick={() => selectAutomation(record.automationId)}>
              <span className="automation-row-state" aria-hidden="true" />
              <span><strong>{record.definition.name}</strong><small>{targetSummary(record.definition.target)}</small><small>{record.nextFireAt ? `Next ${relativeTime(record.nextFireAt, now)}` : record.status === "completed" ? "One-time schedule complete" : "No next occurrence"}</small></span>
              <em>{automationStatusLabel(record.status)}</em>
            </button>
          ))}
          {automationPreviousCursor !== undefined && <button className="button button-ghost automation-load-more" disabled={loadingMore} onClick={() => void loadOlderAutomations()}>{loadingMore ? "Loading…" : "Load older definitions"}</button>}
        </div>
      </aside>

      <main className="automation-main">
        {notice && <div className={`automation-notice notice-${notice.tone}`} role={notice.tone === "danger" ? "alert" : "status"}>{notice.text}</div>}
        {locks.length > 0 && (
          <section className="automation-command-locks" aria-label="Uncertain automation commands">
            <strong>{locks.length} exact command{locks.length === 1 ? " is" : "s are"} locked</strong>
            {locks.map((lock) => <div key={lock.commandId}><span><code>{lock.commandId.slice(0, 8)}</code> · {commandLabel(lock.envelope.intent.type)} · {lock.state}</span><button className="button button-ghost" disabled={Boolean(busy)} onClick={() => void reconcileLock(lock, false)}>Check receipt</button><button className="button button-ghost" disabled={Boolean(busy)} onClick={() => void reconcileLock(lock, true)}>Retry exact command</button></div>)}
          </section>
        )}

        {editorOpen ? (
          <form className="automation-editor" onSubmit={(event) => { event.preventDefault(); void submitDefinition(); }}>
            <header className="automation-detail-header"><div><span className="eyebrow">{selected ? `Revision ${selected.definitionRevision + 1}` : "New definition"}</span><h2>{selected ? `Edit ${selected.definition.name}` : "Schedule a task"}</h2></div><button type="button" className="button button-ghost" onClick={closeEditor}>Cancel</button></header>
            {draft.lock && <div className="automation-draft-lock" role="alert"><strong>Delivery uncertain</strong><span>This exact definition is locked to command <code>{draft.lock.commandId.slice(0, 8)}</code>. Check or retry that command; do not submit a new identity.</span></div>}
            <fieldset disabled={Boolean(draft.lock) || Boolean(busy)}>
              <legend>Identity and schedule</legend>
              <label><span>Name</span><input value={draft.name} maxLength={AUTOMATION_LIMITS.maxNameChars} onChange={(event) => patchDraft("name", event.target.value)} placeholder="Weekday verification" required /></label>
              <div className="automation-choice-row" role="group" aria-label="Schedule kind"><button type="button" aria-pressed={draft.scheduleKind === "at"} onClick={() => patchDraft("scheduleKind", "at")}>One time</button><button type="button" aria-pressed={draft.scheduleKind === "cron"} onClick={() => patchDraft("scheduleKind", "cron")}>Recurring cron</button></div>
              {draft.scheduleKind === "at" ? <label><span>Local date and time</span><input type="datetime-local" value={draft.atLocal} onChange={(event) => patchDraft("atLocal", event.target.value)} required /></label> : <div className="automation-field-grid"><label><span>Numeric Vixie cron</span><input value={draft.cronExpression} maxLength={AUTOMATION_LIMITS.maxCronChars} onChange={(event) => patchDraft("cronExpression", event.target.value)} required /></label><label><span>IANA timezone</span><input value={draft.timezone} maxLength={AUTOMATION_LIMITS.maxTimezoneChars} onChange={(event) => patchDraft("timezone", event.target.value)} placeholder="America/Denver" required /></label></div>}
              <div className="automation-preview" aria-live="polite"><strong>Server schedule preview</strong>{previewError ? <p className="field-error">{previewError}</p> : preview ? <ol>{preview.occurrences.map((item) => <li key={item.scheduledFor}><time dateTime={new Date(item.scheduledFor).toISOString()}>{item.localDateTime}</time><span>{item.timezone} · UTC{item.utcOffsetMinutes >= 0 ? "+" : ""}{item.utcOffsetMinutes / 60}</span></li>)}</ol> : <p>Waiting for a valid schedule…</p>}<small>Cron DST is fixed: nonexistent local times skip; repeated local times use the first instant.</small></div>
            </fieldset>

            <fieldset disabled={Boolean(draft.lock) || Boolean(busy)}>
              <legend>Task launch template</legend>
              <div className="automation-choice-row" role="group" aria-label="Task target"><button type="button" aria-pressed={draft.targetKind === "fresh_task"} onClick={() => patchDraft("targetKind", "fresh_task")}>Fresh task</button><button type="button" aria-pressed={draft.targetKind === "existing_task"} onClick={() => patchDraft("targetKind", "existing_task")}>Existing task</button></div>
              {draft.targetKind === "fresh_task" ? <>
                <div className="automation-field-grid"><label><span>Trusted project</span><select value={draft.projectId} onChange={(event) => { const projectId = event.target.value; if (selected) patchDraft("projectId", projectId); else void switchDraft(newAutomationDraftKey(projectId), prepareAutomationDraft({ ...draftRef.current, projectId })); }} required><option value="">Select project…</option>{projects.filter((project) => !project.archived).map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><label><span>Workflow</span><select value={draft.graphId} onChange={(event) => patchDraft("graphId", event.target.value)} required><option value="">Select workflow…</option>{graphs.map((graph) => <option key={graph.id} value={graph.id}>{graph.name}</option>)}</select></label></div>
                <label><span>Workspace</span><select value={draft.workspaceMode} onChange={(event) => patchDraft("workspaceMode", event.target.value as AutomationEditorDraft["workspaceMode"])}><option value="shared_read_only">Shared read-only · safe default</option><option value="isolated_git_worktree">Isolated Git worktree · explicit</option></select><small>Unattended writes are unsupported. Isolated worktrees are an explicit opt-in, never a fallback, and the server permits at most {limits?.maxManagedWorktrees ?? "the configured limit"} managed worktrees.</small></label>
              </> : <div className="automation-field-grid"><label><span>Existing task</span><select value={draft.existingTaskId} onChange={(event) => { const task = tasks.find((item) => item.id === event.target.value); patchDraft("existingTaskId", event.target.value); if (task?.projectId) patchDraft("projectId", task.projectId); }} required><option value="">Select task…</option>{tasks.map((task) => <option key={task.id} value={task.id}>{task.title || task.prompt?.slice(0, 60) || task.id}</option>)}</select></label><label><span>Exact ACP node</span><input value={draft.nodeId} onChange={(event) => patchDraft("nodeId", event.target.value)} placeholder="model-node-id" required /></label></div>}
              <label><span>Prompt</span><textarea value={draft.prompt} maxLength={AUTOMATION_LIMITS.maxPromptChars} onChange={(event) => patchDraft("prompt", event.target.value)} rows={7} required /></label>
              <div className="automation-frozen-summary"><span>References <b>{draft.references.length}</b></span><span>Extensions <b>{draft.extensions?.explicit.length ?? 0}</b></span><span>MCP <b>{draft.targetKind === "fresh_task" ? draft.mcp?.mode ?? "default" : "not selectable"}</b></span><span>Plugins <b>{draft.targetKind === "fresh_task" ? draft.plugins?.mode ?? "none" : "not selectable"}</b></span></div>
              <p className="automation-truth-note">Uploads/task events freeze at definition time. Project files, folders, and Git diffs recapture at each occurrence and publish exact digests. Editing creates a new revision; existing occurrences never change retroactively.</p>
            </fieldset>

            <fieldset disabled={Boolean(draft.lock) || Boolean(busy)}>
              <legend>Misfire, overlap, and attention</legend>
              <div className="automation-field-grid"><label><span>Missed schedule</span><select value={draft.misfireMode} onChange={(event) => patchDraft("misfireMode", event.target.value as AutomationEditorDraft["misfireMode"])}><option value="skip">Skip and record</option><option value="fire_once">Fire once within grace</option><option value="catch_up">Bounded catch-up</option></select></label>{draft.misfireMode !== "skip" && <label><span>Grace milliseconds</span><input type="number" min={AUTOMATION_LIMITS.minMisfireGraceMs} max={AUTOMATION_LIMITS.maxMisfireGraceMs} value={draft.graceMs} onChange={(event) => patchDraft("graceMs", event.target.value)} /></label>}{draft.misfireMode === "catch_up" && <label><span>Maximum catch-up occurrences</span><input type="number" min="1" max={AUTOMATION_LIMITS.maxCatchUpOccurrences} value={draft.maxOccurrences} onChange={(event) => patchDraft("maxOccurrences", event.target.value)} /></label>}</div>
              <div className="automation-field-grid"><label><span>Maximum active</span><input type="number" min="1" max={AUTOMATION_LIMITS.maxActive} value={draft.maxActive} onChange={(event) => patchDraft("maxActive", event.target.value)} /></label><label><span>When work overlaps</span><select value={draft.overlap} onChange={(event) => patchDraft("overlap", event.target.value as AutomationEditorDraft["overlap"])}><option value="coalesce_latest">Do not overlap · keep latest</option><option value="skip">Do not overlap · skip</option><option value="queue">Queue pending occurrences</option></select></label><label><span>Maximum pending</span><input type="number" min="0" max={AUTOMATION_LIMITS.maxPending} value={draft.maxPending} onChange={(event) => patchDraft("maxPending", event.target.value)} /></label></div>
              <div className="automation-notify-options"><span>Durable in-app notifications</span>{(["success", "failure", "needs_attention", "skipped"] as const).map((reason) => <label key={reason}><input type="checkbox" checked={draft.notifyOn.includes(reason)} onChange={(event) => patchDraft("notifyOn", event.target.checked ? [...draft.notifyOn, reason] : draft.notifyOn.filter((item) => item !== reason))} />{reason.replace(/_/g, " ")}</label>)}</div>
              <p className="automation-safety-callout"><strong>No unattended approval.</strong> Saved prompts are not consent for runtime effects. Approval requests or uncertain effects stop as needs attention; external notification delivery is unavailable.</p>
            </fieldset>
            <footer className="automation-editor-actions"><button type="button" className="button button-ghost" onClick={closeEditor}>Cancel</button><button className="button button-primary" disabled={Boolean(draft.lock) || Boolean(busy)}>{busy ? "Saving exact command…" : selected ? "Save new revision" : "Create automation"}</button></footer>
          </form>
        ) : selected ? (
          <>
            <header className="automation-detail-header"><div><span className="eyebrow">Automation → occurrence → task</span><h2>{selected.definition.name}</h2><div className="automation-detail-meta"><span className={`automation-state-pill state-${selected.status}`}>{automationStatusLabel(selected.status)}</span><code title={selected.automationId}>{selected.automationId.slice(0, 8)}</code><span>definition r{selected.definitionRevision}</span><span>record r{selected.revision}</span></div></div><div className="automation-detail-actions"><button className="button button-ghost" disabled={Boolean(currentLock) || Boolean(busy) || selected.status === "deleted"} onClick={beginEdit}>Edit</button><button className="button button-primary" disabled={Boolean(currentLock) || Boolean(busy) || selected.status === "deleted" || selected.status === "completed"} onClick={() => void runCommand(selected, { type: "automation.trigger" })}>Run now</button><button className="button button-ghost" disabled={Boolean(currentLock) || Boolean(busy) || selected.status === "deleted" || selected.status === "completed"} onClick={() => void runCommand(selected, { type: selected.status === "paused" ? "automation.resume" : "automation.pause" })}>{selected.status === "paused" ? "Resume schedule" : "Pause schedule"}</button><button className="button button-danger" disabled={Boolean(currentLock) || Boolean(busy) || selected.status === "deleted"} onClick={() => void runCommand(selected, { type: "automation.delete" })}>Delete</button></div></header>
            <section className="automation-summary-grid" aria-label="Automation definition summary">
              <article><span>Next occurrence</span><strong>{selected.nextFireAt ? relativeTime(selected.nextFireAt, now) : "None"}</strong><time dateTime={selected.nextFireAt ? new Date(selected.nextFireAt).toISOString() : undefined}>{absoluteTime(selected.nextFireAt)}</time>{selected.nextFireDefinitionRevision && <small>definition r{selected.nextFireDefinitionRevision}</small>}</article>
              <article><span>Schedule</span><strong>{readableAutomationSchedule(selected.definition.schedule)}</strong><small>{selected.definition.schedule.kind === "cron" ? "DST gap skip · overlap first" : "One-time UTC instant"}</small></article>
              <article><span>Occurrence control</span><strong>{selected.definition.concurrencyPolicy.maxActive} active · {selected.definition.concurrencyPolicy.overlap.replace(/_/g, " ")}</strong><small>{selected.definition.concurrencyPolicy.maxPending} pending maximum · {runningCount} visible unsettled</small></article>
              <article><span>Execution authority</span><strong>Local host · server required</strong><small>deny approvals · writes unsupported · completion is unverified</small></article>
            </section>
            {selected.pauseReason && <p className="automation-pause-reason" role="status"><strong>{selected.pauseReason === "system_attention" ? "System-paused for attention." : "Paused by operator."}</strong> Future automatic triggers are suppressed; active tasks continue.</p>}
            <section className="automation-contract-card"><header><div><span className="eyebrow">Immutable launch contract</span><h3>{targetSummary(selected.definition.target)}</h3></div><button className="button button-ghost" disabled={busy === `revision:${selected.definitionRevision}`} onClick={() => void inspectRevision(selected.definitionRevision)}>Inspect revision</button></header><dl><div><dt>Project</dt><dd>{projects.find((project) => project.id === automationProjectId(selected))?.name ?? automationProjectId(selected)}</dd></div><div><dt>References</dt><dd>{referenceSummary(selected)}</dd></div><div><dt>Composed catalogs</dt><dd>{selectionSummary(selected)}</dd></div><div><dt>Template digest</dt><dd><code title={selected.frozen.templateDigest}>{selected.frozen.templateDigest.slice(0, 12)}</code></dd></div><div><dt>Mutable selector</dt><dd><code title={selected.frozen.mutableReferencePolicyDigest}>{selected.frozen.mutableReferencePolicyDigest.slice(0, 12)}</code></dd></div><div><dt>Safety proof</dt><dd>{selected.safetyProof ? "Effect-free read-only verified" : "Unavailable — execution cannot claim unattended safety"}</dd></div></dl>{selected.safetyProof && <div className="automation-proof"><strong>{selected.safetyProof.verdict.replace(/_/g, " ")}</strong><span>Policy {selected.safetyProof.policyVersion}</span>{selected.safetyProof.forbiddenCapabilities.length > 0 && <span>Forbidden: {selected.safetyProof.forbiddenCapabilities.join(", ")}</span>}</div>}<p className="automation-prompt-preview">{selected.definition.target.prompt}</p></section>
            {revision && <section className="automation-revision-card"><header><strong>Definition revision {revision.definitionRevision}</strong><button className="icon-button" aria-label="Close revision detail" onClick={() => setRevision(undefined)}>×</button></header><p>Captured <time dateTime={new Date(revision.capturedAt).toISOString()}>{absoluteTime(revision.capturedAt)}</time> · command <code>{revision.createdByCommandId.slice(0, 8)}</code></p><div>{Object.entries(revision.componentCounts).map(([key, value]) => <span key={key}>{key.replace(/([A-Z])/g, " $1").toLowerCase()} <b>{value}</b></span>)}</div></section>}
            <section className="automation-history"><header><div><span className="eyebrow">Durable occurrence history</span><h3>Occurrences</h3></div><span>{occurrences.length} loaded{occurrenceCursor !== undefined ? " · more available" : ""}</span></header>{occurrences.length === 0 ? <p className="automation-empty">No occurrences in this loaded history window.</p> : <div className="automation-occurrence-list">{occurrences.map((occurrence) => <article key={occurrence.occurrenceId} className={`automation-occurrence occurrence-${occurrenceTone(occurrence.status)}`}><span className="occurrence-mark" aria-hidden="true" /><div className="occurrence-copy"><header><strong>{occurrence.status === "succeeded" ? "execution completed" : automationStatusLabel(occurrence.status)}</strong><span>{occurrence.trigger} · definition r{occurrence.definitionRevision}</span></header><time dateTime={new Date(occurrence.scheduledUtc).toISOString()} title={`UTC ${new Date(occurrence.scheduledUtc).toISOString()}`}>{absoluteTime(occurrence.scheduledUtc)}</time><small>{occurrence.dispatchState.replace(/_/g, " ")}{occurrence.outcome ? ` · verification ${occurrence.outcome.verificationStatus.replace(/_/g, " ")}` : ""}{occurrence.coalescedCount ? ` · ${occurrence.coalescedCount} coalesced` : ""}{occurrence.recoveryState && occurrence.recoveryState !== "none" ? ` · recovery ${occurrence.recoveryState.replace(/_/g, " ")}` : ""}</small>{occurrence.reason && <p>{occurrence.reason}</p>}<code title={occurrence.occurrenceId}>occurrence {occurrence.occurrenceId.slice(0, 12)}</code></div><div className="occurrence-actions"><button className="button button-ghost" onClick={() => void inspectRevision(occurrence.definitionRevision)}>Revision</button>{occurrence.taskId && <button className="button button-ghost" onClick={() => onOpenTask(occurrence.taskId!)}>Open task</button>}{occurrenceCanCancel(occurrence.status) && <button className="button button-danger" disabled={Boolean(busy)} onClick={() => void cancelOccurrence(occurrence)}>{occurrence.status === "running" ? "Request stop" : "Cancel"}</button>}</div></article>)}</div>}{occurrenceCursor !== undefined && <button className="button button-ghost automation-load-more" disabled={loadingMore} onClick={() => void loadMoreOccurrences()}>{loadingMore ? "Loading…" : "Load older history"}</button>}<p className="automation-history-truth">Occurrence history is immutable and retained when a definition is deleted. “Execution completed” does not claim objective verification. The task link is execution truth; deleting or pausing a schedule does not rewrite task history.</p></section>
          </>
        ) : (
          <section className="automation-welcome"><span aria-hidden="true">◷</span><h2>Schedule durable coding tasks</h2><p>Create an immutable definition, preview its exact server-normalized instants, and inspect every occurrence and spawned task.</p><button className="button button-primary" onClick={beginNew}>Create automation</button></section>
        )}
      </main>
    </section>
  );
}
