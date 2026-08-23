import type { PromptQueueItemView, TaskControlView } from "../types";
import { queueAdmissionLabel } from "../taskControl";

interface TaskControlPanelProps {
  control?: TaskControlView;
  loading: boolean;
  error?: string;
  busyAction?: string;
  lastEventSeq?: number;
  nodeLabel: (nodeId: string) => string;
  onRefresh: () => void;
  onPauseChange: (paused: boolean) => void;
  onCancel: (item: PromptQueueItemView) => void;
  onInterrupt: (turnId: string) => void;
  onStopTask: () => void;
  stopLocked?: boolean;
}

function relativeTimestamp(value: number): string {
  const delta = Math.max(0, Date.now() - value);
  if (delta < 10_000) return "now";
  if (delta < 60_000) return `${Math.floor(delta / 1000)}s ago`;
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  return new Date(value).toLocaleString();
}

function statusIcon(status: PromptQueueItemView["status"]): string {
  if (status === "succeeded") return "✓";
  if (status === "failed" || status === "interrupted") return "!";
  if (status === "cancelled") return "×";
  if (status === "admitted" || status === "running") return "▶";
  return "↳";
}

export function TaskControlPanel({
  control,
  loading,
  error,
  busyAction,
  lastEventSeq,
  nodeLabel,
  onRefresh,
  onPauseChange,
  onCancel,
  onInterrupt,
  onStopTask,
  stopLocked = false,
}: TaskControlPanelProps) {
  if (!control) {
    return (
      <section className="task-control-panel task-control-loading" aria-live="polite" aria-busy={loading}>
        <span className="control-state-icon" aria-hidden="true">⌁</span>
        <div>
          <strong>{loading ? "Synchronizing task control…" : "Task control unavailable"}</strong>
          <p>{error || "Exact queue and turn identity must load before another command can be sent."}</p>
        </div>
        {!loading && <button className="button button-ghost" onClick={onRefresh}>Retry</button>}
      </section>
    );
  }

  const activeTurn = control.activeTurn;
  const admissionTone = control.queue.admission === "eligible" ? "eligible" : control.queue.admission;
  const queuedItems = control.queue.items.filter((item) => item.status === "queued");
  const interruptCapability = control.capabilities.interruptMode === "turn_native"
    ? "turn-native interrupt"
    : control.capabilities.interruptMode === "session_cancel"
      ? "session cancellation"
      : "interrupt unavailable";
  const resumeCapability = control.capabilities.sessionResume === "native"
    ? "native resume"
    : control.capabilities.sessionResume === "replay"
      ? "replay resume"
      : "resume unsupported";
  const readySteerTargets = control.steerTargets.filter((target) => target.mode === "immediate" && target.availability === "ready");
  const immediateSteerTargets = control.steerTargets.filter((target) => target.mode === "immediate");
  const steerCapability = control.capabilities.steerMode === "immediate"
    ? `steer ${readySteerTargets.length}/${immediateSteerTargets.length} ready · immediate injection`
    : control.capabilities.steerMode === "safe_boundary"
      ? "safe-boundary steer only"
      : "same-turn steer unsupported";
  const pauseBusy = busyAction === "queue.pause" || busyAction === "queue.resume";
  return (
    <section className="task-control-panel" aria-label="Task queue and active turn">
      <span className="sr-only" aria-live="polite">
        {activeTurn ? `Turn ${activeTurn.status}. ` : "No active turn. "}
        {control.queue.queued} queued. {queueAdmissionLabel(control)}.
      </span>
      <header className="task-control-header">
        <div>
          <span className={`control-admission control-${admissionTone}`}>
            <i aria-hidden="true" />{queueAdmissionLabel(control)}
          </span>
          <strong>{activeTurn ? "Turn active" : control.queue.queued ? "Work queued" : "Task idle"}</strong>
          <small>
            {control.queue.queued} queued · task rev {control.taskRevision}
            {lastEventSeq ? ` · event ${lastEventSeq}` : ""}
          </small>
        </div>
        <div className="task-control-actions">
          <button
            className="button button-ghost queue-gate-button"
            disabled={Boolean(busyAction)}
            aria-pressed={control.queue.mode === "paused"}
            onClick={() => onPauseChange(control.queue.mode !== "paused")}
          >
            {pauseBusy ? "Updating…" : control.queue.mode === "paused" ? "Resume queue" : "Pause queue"}
          </button>
          <button className="icon-button" aria-label="Refresh task control" disabled={loading || Boolean(busyAction)} onClick={onRefresh}>↻</button>
        </div>
      </header>

      {control.queue.admission !== "eligible" && (
        <p className={`control-admission-reason control-${admissionTone}`} role={control.queue.admission === "blocked" ? "alert" : "status"}>
          <strong>{control.queue.admission === "paused" ? "Future admissions are paused." : "Queue admission is blocked."}</strong>{" "}
          {control.hookBlock
            ? "The current turn is waiting for operator action; no queued work will start."
            : activeTurn ? "The current turn continues." : "No queued work will start."}
          {control.queue.reason ? ` ${control.queue.reason.replace(/_/g, " ")}.` : ""}
        </p>
      )}

      {control.hookBlock && (
        <section className="task-hook-block" role="alert" aria-labelledby="task-hook-block-title">
          <span className="task-hook-block-mark" aria-hidden="true">⌁</span>
          <div>
            <strong id="task-hook-block-title">Required hook needs operator action</strong>
            <p>{control.hookBlock.reason}</p>
            <small>
              {control.hookBlock.event} · activation <code title={control.hookBlock.activationId}>{control.hookBlock.activationId}</code>
            </small>
            <em>No waiver or retry exists. Stopping the task preserves completed effects and does not mark the hook successful.</em>
          </div>
          <button
            type="button"
            className="button hook-stop-task-button"
            disabled={Boolean(busyAction) || stopLocked}
            onClick={onStopTask}
          >
            {stopLocked ? "Stop outcome uncertain" : busyAction?.startsWith("task.stop:") ? "Stopping task…" : "Stop task"}
          </button>
        </section>
      )}

      {activeTurn && (
        <article className={`active-turn-card turn-${activeTurn.status}`}>
          <span className="active-turn-mark" aria-hidden="true">●</span>
          <div className="active-turn-copy">
            <span>Current turn · {activeTurn.status.replace(/_/g, " ")}</span>
            <strong>{nodeLabel(activeTurn.nodeId)}</strong>
            <small>
              {([activeTurn.provider, activeTurn.model, activeTurn.effort].filter(Boolean).join(" · ") || "Provider dispatch pending")}
              {` · ${activeTurn.dispatchState.replace(/_/g, " ")} · generation ${activeTurn.generation}`}
            </small>
            <small className="active-turn-capabilities">Control · {interruptCapability} · {resumeCapability} · {steerCapability}</small>
            {(activeTurn.contextRevisionId || activeTurn.goalId) && <small className="active-turn-context">{activeTurn.contextRevisionId ? `context ${activeTurn.contextRevisionId}` : ""}{activeTurn.contextRevisionId && activeTurn.goalId ? " · " : ""}{activeTurn.goalId ? `goal ${activeTurn.goalId}` : ""}</small>}
            {activeTurn.reason && <em>{activeTurn.reason}</em>}
            <code title="Exact active turn ID">turn {activeTurn.turnId}</code>
          </div>
          {activeTurn.status === "waiting_hook" ? (
            <span className="control-disabled-reason">Hook block resolution: task stop only</span>
          ) : control.capabilities.interruptMode !== "unsupported" ? (
            <button
              className="button interrupt-turn-button"
              disabled={Boolean(busyAction) || activeTurn.status === "cancelling"}
              onClick={() => onInterrupt(activeTurn.turnId)}
            >
              {activeTurn.status === "cancelling" || busyAction === `turn.interrupt:${activeTurn.turnId}` ? "Interrupting…" : "Interrupt turn"}
            </button>
          ) : (
            <span className="control-disabled-reason">Interrupt unavailable for this runtime</span>
          )}
        </article>
      )}

      {control.steerTargets.length > 0 && (
        <details className="steer-target-ledger">
          <summary>
            <span aria-hidden="true">↝</span>
            <strong>Live steer targets</strong>
            <b>{readySteerTargets.length}/{control.steerTargets.length}</b>
            <small>Exact turn + node</small>
          </summary>
          <ul>
            {control.steerTargets.map((target) => (
              <li key={`${target.turnId}:${target.nodeId}`} className={`steer-target-${target.availability}`}>
                <span aria-hidden="true">{target.availability === "ready" ? "●" : target.availability === "busy" ? "◐" : "○"}</span>
                <div>
                  <strong>{nodeLabel(target.nodeId)}</strong>
                  <small>{target.backend} · generation {target.generation} · {target.mode} · {target.availability}</small>
                  {target.reason && <em>{target.reason.replace(/_/g, " ")}</em>}
                  <code title={`turn ${target.turnId}\nsession ${target.sessionId}\ndispatch ${target.dispatchId}`}>
                    turn {target.turnId} · session {target.sessionId} · dispatch {target.dispatchId}
                  </code>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}

      {(queuedItems.length > 0 || !activeTurn) && (
        <details className="queue-drawer" open={queuedItems.length > 0}>
          <summary>
            <span aria-hidden="true">↳</span>
            <strong>Next turns</strong>
            <b>{queuedItems.length}</b>
            <small>Immutable FIFO</small>
          </summary>
          <ol className="queue-items">
            {queuedItems.length === 0 && (
              <li className="queue-empty">No queued prompts. A follow-up sent here will auto-admit when the task is eligible.</li>
            )}
            {queuedItems.map((item) => (
              <li className={`queue-item queue-${item.status}`} key={item.queueItemId}>
                <span className="queue-item-position" aria-label={item.position ? `Queue position ${item.position}` : item.status}>
                  {item.position ?? statusIcon(item.status)}
                </span>
                <div className="queue-item-copy">
                  <header>
                    <strong>{nodeLabel(item.nodeId)}</strong>
                    <span>{item.status}</span>
                    <time>{relativeTimestamp(item.updatedAt)}</time>
                  </header>
                  <p>{item.prompt}</p>
                  <small>
                    {item.referenceIds.length} context · {item.extensionInvocationIds.length} extension · ordinal {item.ordinal}
                  </small>
                  {(item.contextRevisionId || item.goalId) && <small>{item.contextRevisionId ? `context ${item.contextRevisionId}` : ""}{item.contextRevisionId && item.goalId ? " · " : ""}{item.goalId ? `goal ${item.goalId}` : ""}</small>}
                  <code title="Exact queue item ID">item {item.queueItemId}</code>
                </div>
                {item.status === "queued" && (
                  <button
                    className="button button-ghost queue-cancel-button"
                    disabled={Boolean(busyAction)}
                    onClick={() => onCancel(item)}
                  >
                    {busyAction === `prompt.cancel:${item.queueItemId}` ? "Cancelling…" : "Cancel"}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
