import { useCallback, useEffect, useMemo, useState } from "react";
import * as api from "../api";
import type {
  EffectTransitionRecord,
  ExecutionCheckpointRecord,
  RuntimeAuditRecord,
  RuntimeEffectRecord,
  RuntimeRecoveryState,
} from "../types";

export interface RecoveryPresentation {
  tone: "clear" | "warning" | "danger" | "muted";
  title: string;
  detail: string;
}

export function recoveryPresentation(
  state: RuntimeRecoveryState | undefined,
  reason?: string,
): RecoveryPresentation {
  switch (state) {
    case "needs_operator":
      return {
        tone: "danger",
        title: "Operator review required",
        detail: reason === "unsettled_effects"
          ? "At least one dispatched effect has an uncertain outcome. It will not be repeated automatically."
          : "Recovery is blocked until the ambiguous runtime state is reconciled.",
      };
    case "recoverable":
      return {
        tone: "warning",
        title: "Recovery state available",
        detail: "The runtime reports a recoverable frontier. Inspect its coverage before resuming.",
      };
    case "unavailable":
      return {
        tone: "warning",
        title: "Exact recovery unavailable",
        detail: reason === "checkpoint_unavailable"
          ? "The task is durable, but its exact scheduler frontier was not captured."
          : "This execution cannot currently be restored from a checkpoint.",
      };
    case "abandoned":
      return {
        tone: "muted",
        title: "Recovery abandoned",
        detail: "This execution generation was deliberately left unresolved.",
      };
    case "none":
      return {
        tone: "clear",
        title: "No recovery issue",
        detail: "No interrupted or uncertain state is recorded for the current generation.",
      };
    default:
      return {
        tone: "muted",
        title: "No runtime generation",
        detail: "This legacy task has no execution-audit record.",
      };
  }
}

export function checkpointCoverage(checkpoint?: ExecutionCheckpointRecord): {
  captured: string[];
  missing: string[];
} {
  if (!checkpoint) return { captured: [], missing: [] };
  const rows = Object.entries(checkpoint.coverage).sort(([left], [right]) => left.localeCompare(right));
  return {
    captured: rows.filter(([, covered]) => covered).map(([name]) => name),
    missing: rows.filter(([, covered]) => !covered).map(([name]) => name),
  };
}

export function canRecoverTask(
  audit: RuntimeAuditRecord | null,
  taskStatus: string | undefined,
): boolean {
  const checkpointId = audit?.recovery?.checkpointId;
  const checkpoint = checkpointId
    ? audit?.checkpoints.find((candidate) => candidate.checkpointId === checkpointId)
    : audit?.checkpoints.at(-1);
  return taskStatus === "interrupted"
    && audit?.recovery?.state === "recoverable"
    && Boolean(audit.recovery.frontier)
    && Boolean(checkpoint?.restorable);
}

function label(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .replace(/^./, (letter: string) => letter.toUpperCase());
}

function shortHash(value: string | undefined): string {
  return value ? value.slice(0, 10) : "—";
}

function time(value: number | undefined): string {
  return value ? new Date(value).toLocaleString() : "—";
}

function EffectRow({ effect }: { effect: RuntimeEffectRecord }) {
  const [open, setOpen] = useState(false);
  const [transitions, setTransitions] = useState<EffectTransitionRecord[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const toggle = async (): Promise<void> => {
    const next = !open;
    setOpen(next);
    if (!next || transitions || loading) return;
    setLoading(true);
    setError("");
    try {
      setTransitions((await api.getEffectTransitions(effect.effectId)).transitions);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className={`runtime-effect effect-${effect.state}`}>
      <button className="runtime-effect-summary" onClick={() => void toggle()} aria-expanded={open}>
        <span className="runtime-effect-mark" aria-hidden="true" />
        <span>
          <strong>{label(effect.operation)}</strong>
          <small>{effect.sourceKind} · generation {effect.generation}</small>
        </span>
        <span className={`runtime-chip effect-state-${effect.state}`}>{label(effect.state)}</span>
        <span className="runtime-chip">{effect.recoveryClass}</span>
        <b>{open ? "−" : "+"}</b>
      </button>
      {open && (
        <div className="runtime-effect-detail">
          <div className="runtime-kv"><span>Effect ID</span><code title={effect.effectId}>{shortHash(effect.effectId)}</code></div>
          <div className="runtime-kv"><span>Prepared</span><time>{time(effect.preparedAt)}</time></div>
          <div className="runtime-kv"><span>Dispatch count</span><b>{effect.dispatchCount}</b></div>
          <pre>{JSON.stringify(effect.redactedIntent, null, 2)}</pre>
          {loading && <p className="runtime-subtle">Loading transition history…</p>}
          {error && <p className="runtime-inline-error">{error}</p>}
          {transitions?.map((transition) => (
            <div className="effect-transition" key={transition.ordinal}>
              <i />
              <span><strong>{label(transition.toState)}</strong><small>{transition.reason}</small></span>
              <time>{time(transition.createdAt)}</time>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export function RuntimeAudit({
  taskId,
  taskStatus,
  refreshKey,
  recovering = false,
  onRecover,
}: {
  taskId: string;
  taskStatus?: string;
  refreshKey?: unknown;
  recovering?: boolean;
  onRecover?: () => Promise<void>;
}) {
  const [audit, setAudit] = useState<RuntimeAuditRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setAudit(await api.getRunRuntime(taskId));
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const latest = audit?.checkpoints.at(-1);
  const coverage = useMemo(() => checkpointCoverage(latest), [latest]);
  const interrupted = audit?.runtime?.executionState === "interrupted" || taskStatus === "interrupted";
  const presentation = recoveryPresentation(
    interrupted ? (audit?.recovery?.state ?? audit?.runtime?.recoveryState) : audit?.runtime?.recoveryState,
    interrupted ? (audit?.recovery?.reason ?? audit?.runtime?.recoveryReason) : audit?.runtime?.recoveryReason,
  );
  const canRecover = Boolean(onRecover) && canRecoverTask(audit, taskStatus);

  return (
    <section className="context-section runtime-audit-section">
      <header>
        <span>Runtime audit</span>
        <button className="runtime-refresh" disabled={loading} onClick={() => void load()}>{loading ? "Loading…" : "Refresh"}</button>
      </header>
      {error && <div className="runtime-inline-error">{error}</div>}
      {!error && (
        <>
          <div className={`recovery-banner recovery-${presentation.tone}`}>
            <span className="recovery-symbol" aria-hidden="true">{presentation.tone === "clear" ? "✓" : presentation.tone === "danger" ? "!" : "○"}</span>
            <div><strong>{presentation.title}</strong><p>{presentation.detail}</p></div>
            {canRecover && (
              <button
                className="runtime-recover"
                disabled={recovering}
                onClick={() => void onRecover?.()}
              >
                {recovering ? "Recovering…" : "Recover task"}
              </button>
            )}
          </div>

          {audit?.runtime && (
            <div className="runtime-summary-grid">
              <div><span>Execution</span><b>{label(audit.runtime.executionState)}</b></div>
              <div><span>Generation</span><b>{audit.runtime.generation}</b></div>
              <div><span>Scheduler rev</span><b>{audit.runtime.schedulerRevision}</b></div>
              <div><span>Graph hash</span><code title={audit.runtime.graphHash}>{shortHash(audit.runtime.graphHash)}</code></div>
            </div>
          )}

          {latest && (
            <details className="checkpoint-card" open={audit?.runtime?.recoveryState === "needs_operator" || audit?.runtime?.recoveryState === "unavailable"}>
              <summary>
                <span><strong>Checkpoint {latest.generation}.{latest.ordinal}</strong><small>{label(latest.reason)} · event {latest.lastEventSeq}</small></span>
                <span className={`runtime-chip ${latest.restorable ? "checkpoint-ready" : "checkpoint-observational"}`}>{latest.restorable ? "restorable" : "observational"}</span>
              </summary>
              <div className="checkpoint-detail">
                {coverage.captured.length > 0 && <div><span>Captured</span><p>{coverage.captured.map(label).join(" · ")}</p></div>}
                {coverage.missing.length > 0 && <div className="coverage-missing"><span>Missing for restore</span><p>{coverage.missing.map(label).join(" · ")}</p></div>}
                {latest.state.unsettledEffectIds.length > 0 && <div className="coverage-danger"><span>Unsettled effects</span><p>{latest.state.unsettledEffectIds.length}</p></div>}
                <div><span>State hash</span><code title={latest.stateHash}>{shortHash(latest.stateHash)}</code></div>
              </div>
            </details>
          )}

          {audit?.warning && <p className="runtime-warning">{audit.warning}</p>}

          {audit?.scheduler && audit.scheduler.workItems.length > 0 && (
            <details className="runtime-generations">
              <summary>Durable scheduler · {audit.scheduler.workItems.filter((item) => item.status === "completed").length}/{audit.scheduler.workItems.length} settled</summary>
              {audit.scheduler.workItems.map((item) => (
                <div className="runtime-generation-row" key={`${item.generation}:${item.ordinal}`}>
                  <span><b>{item.ordinal + 1}. {item.nodeId}</b><small>{item.nextNodeId ? `next ${item.nextNodeId}` : "terminal frontier"}</small></span>
                  <span>{label(item.status)}</span>
                  <time>{time(item.completedAt ?? item.startedAt)}</time>
                </div>
              ))}
            </details>
          )}

          {audit && audit.effects.length > 0 && (
            <div className="runtime-effects">
              <div className="runtime-subhead"><span>External effects</span><b>{audit.effects.length}</b></div>
              {audit.effects.map((effect) => <EffectRow effect={effect} key={effect.effectId} />)}
            </div>
          )}

          {audit && audit.generations.length > 0 && (
            <details className="runtime-generations">
              <summary>{audit.generations.length} execution generation{audit.generations.length === 1 ? "" : "s"}</summary>
              {audit.generations.slice().reverse().map((generation) => (
                <div className="runtime-generation-row" key={generation.generation}>
                  <span><b>#{generation.generation}</b><small>{generation.engineVersion}</small></span>
                  <span>{generation.terminalState ? label(generation.terminalState) : "Open"}</span>
                  <time>{time(generation.createdAt)}</time>
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </section>
  );
}
