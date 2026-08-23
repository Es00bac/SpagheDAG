import { useEffect, useRef, useState } from "react";
import { shortIdentity } from "../sessionLifecycle";
import type { TaskForkGoalInheritance, TaskGoalList, TaskLineageView } from "../types";

interface ForkDialogProps {
  open: boolean;
  taskTitle: string;
  lineage?: TaskLineageView;
  goals?: TaskGoalList;
  loading: boolean;
  error?: string;
  busy: boolean;
  commandLocked?: boolean;
  onRefresh: () => void;
  onClose: () => void;
  onConfirm: (goalInheritance: TaskForkGoalInheritance) => void;
}

function Digest({ label, value }: { label: string; value?: string }) {
  return (
    <div className="fork-digest">
      <span>{label}</span>
      {value ? <code title={value}>{value}</code> : <em>none</em>}
    </div>
  );
}

const EXCLUSIONS = [
  ["Queued prompts", "The child starts with an empty FIFO."],
  ["Active turn", "Only a stable completed boundary can be forked."],
  ["Provider sessions", "The child uses a fresh replay session."],
  ["Approvals & effects", "Pending or unresolved work blocks fork creation."],
  ["Recovery state", "Interrupted recovery state is never copied."],
  ["Background work", "Processes and external side effects are not cloned or rewound."],
] as const;

export function wrappedModalFocusIndex(current: number, length: number, backwards: boolean): number | undefined {
  if (length < 1) return undefined;
  if (backwards && current <= 0) return length - 1;
  if (!backwards && (current < 0 || current >= length - 1)) return 0;
  return undefined;
}

export function ForkDialog({
  open,
  taskTitle,
  lineage,
  goals,
  loading,
  error,
  busy,
  commandLocked,
  onRefresh,
  onClose,
  onConfirm,
}: ForkDialogProps) {
  const [inheritance, setInheritance] = useState<TaskForkGoalInheritance>("none");
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  const commandLockedRef = useRef(commandLocked);
  closeRef.current = onClose;
  busyRef.current = busy;
  commandLockedRef.current = commandLocked;
  useEffect(() => {
    if (!open) return;
    setInheritance("none");
    const prior = document.activeElement as HTMLElement | null;
    window.setTimeout(() => dialogRef.current?.querySelector<HTMLElement>("button, input")?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busyRef.current && !commandLockedRef.current) closeRef.current();
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(
        "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex='-1'])",
      )].filter((item) => !item.hasAttribute("hidden") && item.getAttribute("aria-hidden") !== "true");
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current.focus();
        return;
      }
      const current = focusable.indexOf(document.activeElement as HTMLElement);
      const target = wrappedModalFocusIndex(current, focusable.length, event.shiftKey);
      if (target !== undefined) {
        event.preventDefault();
        focusable[target]?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      prior?.focus();
    };
  }, [open]);
  if (!open) return null;

  const boundary = lineage?.eligibleBoundary;
  const canFork = Boolean(
    lineage?.eligibility.canFork
    && lineage.capabilities.isolatedGitWorktree
    && boundary
    && !busy
    && !commandLocked,
  );
  const activeGoal = goals?.activeGoalId
    ? goals.goals.find((goal) => goal.goalId === goals.activeGoalId)
    : undefined;
  return (
    <div className="session-dialog-scrim" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy && !commandLocked) onClose();
    }}>
      <div className="fork-dialog" role="dialog" aria-modal="true" aria-labelledby="fork-dialog-title" ref={dialogRef} tabIndex={-1}>
        <header>
          <div><span className="lifecycle-eyebrow">Conversation checkpoint</span><h2 id="fork-dialog-title">Fork “{taskTitle}”</h2><p>Create a new durable task from one exact completed boundary. The parent remains unchanged.</p></div>
          <button aria-label="Close fork dialog" disabled={busy || commandLocked} onClick={onClose}>×</button>
        </header>

        {!lineage ? (
          <div className="fork-loading" aria-live="polite" aria-busy={loading}><strong>{loading ? "Verifying fork boundary…" : "Fork preflight unavailable"}</strong><p>{error || "Exact lineage and workspace evidence must load before a fork can be created."}</p>{!loading && <button className="button button-ghost" onClick={onRefresh}>Retry preflight</button>}</div>
        ) : (
          <div className="fork-dialog-body">
            {error && <div className="lifecycle-inline-error" role="alert">{error}</div>}
            {commandLocked && <div className="lifecycle-command-lock" role="alert"><strong>A lifecycle command outcome is uncertain.</strong> Its exact goal, context, or child identity is locked to the original command. Reconcile that receipt before creating a fork.</div>}
            <section className={`fork-eligibility ${lineage.eligibility.canFork ? "eligible" : "blocked"}`}>
              <span aria-hidden="true">{lineage.eligibility.canFork ? "✓" : "!"}</span>
              <div><strong>{lineage.eligibility.canFork ? "Exact boundary is eligible" : "Fork is blocked"}</strong><p>{lineage.eligibility.canFork ? "Queue, approvals, effects, recovery, and Git cleanliness passed the authoritative preflight." : (lineage.eligibility.reason ?? "No eligible completed boundary is available.").replace(/_/g, " ")}</p></div>
              <button className="icon-button" aria-label="Refresh fork preflight" disabled={loading || busy || commandLocked} onClick={onRefresh}>↻</button>
            </section>

            <section className="fork-boundary-card">
              <header><div><span>Exact cutoff</span><strong>Latest completed turn</strong></div><b>{boundary ? "Stable" : "Unavailable"}</b></header>
              <div className="fork-boundary-flow">
                <article><span>Parent task</span><code title={lineage.taskId}>{lineage.taskId}</code><small>revision {lineage.taskRevision}</small></article>
                <span aria-hidden="true">→</span>
                <article><span>Completed turn</span><code title={boundary?.baseTurnId}>{boundary ? boundary.baseTurnId : "none"}</code><small>{boundary ? `terminal event ${boundary.baseEventSeq}` : "No stable turn"}</small></article>
                <span aria-hidden="true">→</span>
                <article><span>Event head</span><strong>{boundary?.headSeq ?? lineage.headSeq}</strong><small>exact CAS cutoff</small></article>
              </div>
            </section>

            <div className="fork-contract-grid">
              <section className="fork-workspace-card">
                <header><span>Workspace</span><strong>Isolated Git worktree</strong></header>
                <p>A new detached worktree is created from the verified clean Git HEAD. Shared writable forks are unsupported and never used as fallback.</p>
                {lineage.workspace ? <dl><dt>Current path</dt><dd><code title={lineage.workspace.path}>{lineage.workspace.path}</code></dd><dt>Base HEAD</dt><dd><code>{lineage.workspace.headOid}</code></dd></dl> : <small>Target path is assigned by the server and returned in the durable receipt.</small>}
              </section>

              <fieldset className="fork-goal-inheritance">
                <legend>Goal inheritance</legend>
                <label className={inheritance === "none" ? "selected" : ""}><input type="radio" name="goal-inheritance" value="none" checked={inheritance === "none"} onChange={() => setInheritance("none")} /><span><strong>No goals</strong><small>Recommended · start the child without inherited goal state.</small></span></label>
                <label className={inheritance === "active" ? "selected" : ""}><input type="radio" name="goal-inheritance" value="active" checked={inheritance === "active"} disabled={!activeGoal} onChange={() => setInheritance("active")} /><span><strong>Active goal</strong><small>{activeGoal ? activeGoal.objective : "No active goal is available."}</small></span></label>
                <label className={inheritance === "all" ? "selected" : ""}><input type="radio" name="goal-inheritance" value="all" checked={inheritance === "all"} disabled={!goals?.goals.length} onChange={() => setInheritance("all")} /><span><strong>All goals</strong><small>{goals?.goals.length ? `${goals.goals.length} durable goal records` : "No goal records are available."}</small></span></label>
              </fieldset>
            </div>

            <section className="fork-digest-card">
              <header><strong>Frozen child inputs</strong><span>Authoritative server digests</span></header>
              <Digest label="Route config" value={lineage.frozen.configDigest} />
              <Digest label="Instructions" value={lineage.frozen.instructionDigest} />
              <Digest label="Extensions" value={lineage.frozen.extensionDigest} />
              <Digest label="References" value={lineage.frozen.referenceDigest} />
              <Digest label="Context revision" value={lineage.frozen.contextRevisionId} />
            </section>

            <section className="fork-exclusions">
              <header><strong>Explicitly excluded from the child</strong><span>No implicit carry-over</span></header>
              <div>{EXCLUSIONS.map(([label, copy]) => <article key={label}><span aria-hidden="true">×</span><div><strong>{label}</strong><small>{copy}</small></div></article>)}</div>
            </section>

            <div className="fork-rewind-warning"><strong>This does not rewind files or the parent conversation.</strong><span>Completed shell commands and external side effects are not reversible. “Restore both” remains intentionally unavailable.</span></div>

            {lineage.parent && <p className="fork-lineage-origin"><strong>Current branch origin</strong> Parent {shortIdentity(lineage.parent.parentTaskId)} · turn {shortIdentity(lineage.parent.baseTurnId)} · event {lineage.parent.baseEventSeq}</p>}
            {lineage.children.length > 0 && <p className="fork-lineage-origin"><strong>Existing children</strong> {lineage.children.length} fork{lineage.children.length === 1 ? "" : "s"} from this task.</p>}
          </div>
        )}

        <footer>
          <span>{boundary ? `turn ${shortIdentity(boundary.baseTurnId)} · event ${boundary.baseEventSeq} · head ${boundary.headSeq}` : "No verified boundary"}</span>
          <button className="button button-ghost" disabled={busy || commandLocked} onClick={onClose}>Cancel</button>
          <button className="button button-primary" disabled={!canFork} onClick={() => onConfirm(inheritance)}>{busy ? "Creating isolated fork…" : "Create conversation fork"}</button>
        </footer>
      </div>
    </div>
  );
}
