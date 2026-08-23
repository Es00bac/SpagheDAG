import { useEffect, useMemo, useState } from "react";
import type {
  GoalEvidence,
  TaskGoalBudget,
  TaskGoalDetail,
  TaskGoalList,
  TaskGoalState,
  TaskGoalVerificationStatus,
} from "../types";

export type GoalUpdateInput = {
  state?: TaskGoalState;
  reason?: string;
  budget?: { mode: "replace"; limits: TaskGoalBudget };
  evidence?: {
    evidenceId: string;
    kind: GoalEvidence["kind"];
    summary: string;
    outcome: GoalEvidence["outcome"];
    eventSeq?: number;
    artifactId?: string;
  };
  verification?: {
    status: TaskGoalVerificationStatus;
    summary?: string;
    evidenceIds: string[];
  };
};

interface GoalPanelProps {
  goals?: TaskGoalList;
  detail?: TaskGoalDetail;
  selectedGoalId?: string;
  loading: boolean;
  error?: string;
  busyAction?: string;
  commandLocked?: boolean;
  latestEventSeq?: number;
  onRefresh: () => void;
  onSelect: (goalId: string) => void;
  onCreate: (input: {
    objective: string;
    budget: TaskGoalBudget;
    verification: { required: boolean; criteria: string[] };
  }) => Promise<boolean>;
  onUpdate: (goalId: string, update: GoalUpdateInput) => Promise<boolean>;
}

function parseLimit(value: string): number | undefined {
  const number = Number(value);
  return value.trim() && Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/** W5.6: durable identities stay one tooltip away, never ambient chrome. */
function shortIdentityLabel(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;
}

function compact(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function duration(value: number): string {
  if (value < 60_000) return `${Math.round(value / 1_000)}s`;
  if (value < 3_600_000) return `${Math.round(value / 60_000)}m`;
  return `${Math.round(value / 3_600_000)}h`;
}

function stateLabel(state: TaskGoalState): string {
  if (state === "complete") return "Complete";
  return `${state.charAt(0).toUpperCase()}${state.slice(1)}`;
}

function BudgetMeter({ label, used, limit, known = true }: {
  label: string;
  used: number;
  limit?: number;
  known?: boolean;
}) {
  const percentage = limit && known ? Math.min(100, (used / limit) * 100) : 0;
  return (
    <div className="goal-budget-meter">
      <div><span>{label}</span><b>{known ? compact(used) : "unknown"}{limit ? ` / ${compact(limit)}` : " · no limit"}</b></div>
      <div
        className="goal-budget-track"
        {...(limit && known ? {
          role: "progressbar",
          "aria-label": `${label} budget usage`,
          "aria-valuemin": 0,
          "aria-valuemax": limit,
          "aria-valuenow": Math.min(used, limit),
          "aria-valuetext": `${used} used of ${limit}`,
        } : { "aria-label": `${label}: ${known ? used : "usage unknown"}; no measurable limit` })}
      ><span style={{ width: `${percentage}%` }} /></div>
    </div>
  );
}

function EvidenceProvenance({ evidence }: { evidence: GoalEvidence }) {
  const coordinate = evidence.kind === "event"
    ? `event ${evidence.eventSeq}`
    : evidence.kind === "artifact"
      ? `artifact ${evidence.artifactId}`
      : undefined;
  const sourceTaskId = evidence.sourceTaskId;
  const sourceDescription = sourceTaskId && coordinate
    ? `Inherited durable source: task ${sourceTaskId}, ${coordinate}`
    : coordinate
      ? `Durable source: owning task, ${coordinate}`
      : "Evidence without a durable event or artifact coordinate";
  return (
    <div className={`goal-evidence-source${sourceTaskId ? " inherited" : ""}`} aria-label={sourceDescription} title={sourceDescription}>
      {sourceTaskId && (
        <>
          <span className="goal-evidence-inherited-badge">Inherited</span>
          <span>source task</span>
          <code title={sourceTaskId}>{shortIdentityLabel(sourceTaskId)}</code>
          <span aria-hidden="true">→</span>
        </>
      )}
      {coordinate && <code className="goal-evidence-coordinate">{coordinate}</code>}
      <time>{new Date(evidence.createdAt).toLocaleString()}</time>
    </div>
  );
}

function GoalCreateForm({ disabled, onCreate }: {
  disabled: boolean;
  onCreate: GoalPanelProps["onCreate"];
}) {
  const [objective, setObjective] = useState("");
  const [maxTurns, setMaxTurns] = useState("");
  const [maxInput, setMaxInput] = useState("");
  const [maxOutput, setMaxOutput] = useState("");
  const [maxElapsedMinutes, setMaxElapsedMinutes] = useState("");
  const [verificationRequired, setVerificationRequired] = useState(true);
  const [criteria, setCriteria] = useState("");
  const budget = useMemo<TaskGoalBudget>(() => ({
    ...(parseLimit(maxTurns) ? { maxTurns: parseLimit(maxTurns) } : {}),
    ...(parseLimit(maxInput) ? { maxInputTokens: parseLimit(maxInput) } : {}),
    ...(parseLimit(maxOutput) ? { maxOutputTokens: parseLimit(maxOutput) } : {}),
    ...(parseLimit(maxElapsedMinutes) ? { maxElapsedMs: parseLimit(maxElapsedMinutes)! * 60_000 } : {}),
  }), [maxElapsedMinutes, maxInput, maxOutput, maxTurns]);
  const verificationCriteria = criteria.split("\n").map((item) => item.trim()).filter(Boolean);
  return (
    <form className="goal-create-form" onSubmit={async (event) => {
      event.preventDefault();
      const applied = await onCreate({ objective: objective.trim(), budget, verification: { required: verificationRequired, criteria: verificationCriteria } });
      if (!applied) return;
      setObjective("");
      setMaxTurns("");
      setMaxInput("");
      setMaxOutput("");
      setMaxElapsedMinutes("");
      setCriteria("");
    }}>
      <label><span>Objective</span><textarea value={objective} onChange={(event) => setObjective(event.target.value)} placeholder="A durable outcome this task should continue toward" /></label>
      <fieldset>
        <legend>Optional budget limits</legend>
        <label><span>Turns</span><input inputMode="numeric" value={maxTurns} onChange={(event) => setMaxTurns(event.target.value)} placeholder="No limit" /></label>
        <label><span>Input tokens</span><input inputMode="numeric" value={maxInput} onChange={(event) => setMaxInput(event.target.value)} placeholder="No limit" /></label>
        <label><span>Output tokens</span><input inputMode="numeric" value={maxOutput} onChange={(event) => setMaxOutput(event.target.value)} placeholder="No limit" /></label>
        <label><span>Elapsed minutes</span><input inputMode="numeric" value={maxElapsedMinutes} onChange={(event) => setMaxElapsedMinutes(event.target.value)} placeholder="No limit" /></label>
      </fieldset>
      <label className="goal-verification-toggle"><input type="checkbox" checked={verificationRequired} onChange={(event) => setVerificationRequired(event.target.checked)} /><span>Require verification before completion</span></label>
      <label><span>Verification criteria · one per line</span><textarea value={criteria} onChange={(event) => setCriteria(event.target.value)} placeholder="Tests pass&#10;Requested behavior is demonstrated" /></label>
      <button className="button button-primary" disabled={disabled || !objective.trim() || (verificationRequired && verificationCriteria.length === 0)}>Create durable goal</button>
    </form>
  );
}

function GoalBudgetEditor({ goal, disabled, onUpdate }: {
  goal: TaskGoalDetail;
  disabled: boolean;
  onUpdate: GoalPanelProps["onUpdate"];
}) {
  const [turns, setTurns] = useState(goal.budget.maxTurns?.toString() ?? "");
  const [input, setInput] = useState(goal.budget.maxInputTokens?.toString() ?? "");
  const [output, setOutput] = useState(goal.budget.maxOutputTokens?.toString() ?? "");
  const [elapsed, setElapsed] = useState(goal.budget.maxElapsedMs ? String(Math.round(goal.budget.maxElapsedMs / 60_000)) : "");
  return (
    <form className="goal-budget-editor" onSubmit={async (event) => {
      event.preventDefault();
      await onUpdate(goal.goalId, {
        budget: {
          mode: "replace",
          limits: {
            ...(parseLimit(turns) ? { maxTurns: parseLimit(turns) } : {}),
            ...(parseLimit(input) ? { maxInputTokens: parseLimit(input) } : {}),
            ...(parseLimit(output) ? { maxOutputTokens: parseLimit(output) } : {}),
            ...(parseLimit(elapsed) ? { maxElapsedMs: parseLimit(elapsed)! * 60_000 } : {}),
          },
        },
      });
    }}>
      <p>This replaces the complete budget. Leave a field blank to remove that limit.</p>
      <div>
        <label><span>Turns</span><input value={turns} onChange={(event) => setTurns(event.target.value)} inputMode="numeric" /></label>
        <label><span>Input</span><input value={input} onChange={(event) => setInput(event.target.value)} inputMode="numeric" /></label>
        <label><span>Output</span><input value={output} onChange={(event) => setOutput(event.target.value)} inputMode="numeric" /></label>
        <label><span>Minutes</span><input value={elapsed} onChange={(event) => setElapsed(event.target.value)} inputMode="numeric" /></label>
      </div>
      <button className="button button-ghost" disabled={disabled}>Replace budget</button>
    </form>
  );
}

function GoalEvidenceForm({ goal, disabled, latestEventSeq, onUpdate }: {
  goal: TaskGoalDetail;
  disabled: boolean;
  latestEventSeq?: number;
  onUpdate: GoalPanelProps["onUpdate"];
}) {
  const [kind, setKind] = useState<GoalEvidence["kind"]>("test");
  const [outcome, setOutcome] = useState<GoalEvidence["outcome"]>("supports");
  const [summary, setSummary] = useState("");
  const [eventSeq, setEventSeq] = useState("");
  const [artifactId, setArtifactId] = useState("");
  return (
    <form className="goal-evidence-form" onSubmit={async (event) => {
      event.preventDefault();
      const applied = await onUpdate(goal.goalId, {
        evidence: {
          evidenceId: crypto.randomUUID(),
          kind,
          outcome,
          summary: summary.trim(),
          ...(kind === "event" && parseLimit(eventSeq) ? { eventSeq: parseLimit(eventSeq) } : {}),
          ...(kind === "artifact" && artifactId.trim() ? { artifactId: artifactId.trim() } : {}),
        },
      });
      if (!applied) return;
      setSummary("");
      setEventSeq("");
      setArtifactId("");
    }}>
      <div>
        <label><span>Kind</span><select value={kind} onChange={(event) => setKind(event.target.value as GoalEvidence["kind"])}><option value="test">Test</option><option value="event">Task event</option><option value="artifact">Artifact</option><option value="operator_note">Operator note</option></select></label>
        <label><span>Outcome</span><select value={outcome} onChange={(event) => setOutcome(event.target.value as GoalEvidence["outcome"])}><option value="supports">Supports</option><option value="contradicts">Contradicts</option><option value="neutral">Neutral</option></select></label>
      </div>
      <label><span>Evidence summary</span><textarea value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="What was observed and why it matters" /></label>
      {kind === "event" && <label><span>Event sequence</span><input value={eventSeq} onChange={(event) => setEventSeq(event.target.value)} inputMode="numeric" placeholder={latestEventSeq ? String(latestEventSeq) : "Required event sequence"} /></label>}
      {kind === "artifact" && <label><span>Artifact ID</span><input value={artifactId} onChange={(event) => setArtifactId(event.target.value)} placeholder="Required artifact ID" /></label>}
      <button className="button button-ghost" disabled={disabled || !summary.trim() || (kind === "event" && !parseLimit(eventSeq)) || (kind === "artifact" && !artifactId.trim())}>Add evidence</button>
    </form>
  );
}

export function GoalPanel({
  goals,
  detail,
  selectedGoalId,
  loading,
  error,
  busyAction,
  commandLocked,
  latestEventSeq,
  onRefresh,
  onSelect,
  onCreate,
  onUpdate,
}: GoalPanelProps) {
  const [stateReason, setStateReason] = useState("");
  const [verificationSummary, setVerificationSummary] = useState("");
  const disabled = Boolean(busyAction || commandLocked);
  const requestedGoalId = selectedGoalId ?? goals?.activeGoalId ?? goals?.goals[0]?.goalId;
  const selectedRecord = goals?.goals.find((goal) => goal.goalId === requestedGoalId);
  const selected = detail?.goalId === requestedGoalId ? detail : selectedRecord;
  useEffect(() => {
    if (requestedGoalId && detail?.goalId !== requestedGoalId) onSelect(requestedGoalId);
  }, [detail?.goalId, onSelect, requestedGoalId]);
  if (!goals) {
    return (
      <section className="goal-panel lifecycle-loading" aria-live="polite" aria-busy={loading}>
        <div><strong>{loading ? "Loading durable goals…" : "Durable goals unavailable"}</strong><p>{error || "Goal state could not be verified."}</p></div>
        {!loading && <button className="button button-ghost" onClick={onRefresh}>Retry</button>}
      </section>
    );
  }
  if (!selected) {
    return (
      <section className="goal-panel" aria-label="Durable goal">
        <header className="lifecycle-panel-header"><div><span className="lifecycle-eyebrow">Long-horizon control</span><h3>No durable goal</h3><p>A goal survives turns and records budgets, evidence, and verification.</p></div><button className="icon-button" onClick={onRefresh} aria-label="Refresh durable goals">↻</button></header>
        <div className="goal-truth-note"><strong>Host-bound goal</strong><span>Operator prompts remain available. Automatic goal driving is not supported in this runtime.</span></div>
        {error && <div className="lifecycle-inline-error" role="alert">{error}</div>}
        {commandLocked && <div className="lifecycle-command-lock" role="alert">This goal action has an uncertain receipt. Reconcile its original command before creating or updating a goal.</div>}
        <GoalCreateForm disabled={disabled} onCreate={onCreate} />
      </section>
    );
  }
  const terminal = selected.state === "complete" || selected.state === "cancelled";
  const verificationEvidenceIds = detail?.evidence.map((item) => item.evidenceId) ?? selected.verification.evidenceIds;
  return (
    <section className={`goal-panel goal-${selected.state}`} aria-label="Durable goal">
      <header className="lifecycle-panel-header">
        <div><span className="lifecycle-eyebrow">Durable goal</span><h3>{selected.objective}</h3><p><span className={`goal-state-chip state-${selected.state}`}>{stateLabel(selected.state)}</span> · {selected.evidenceCount} evidence item{selected.evidenceCount === 1 ? "" : "s"} · rev {goals.taskRevision}</p></div>
        <button className="icon-button" onClick={onRefresh} aria-label="Refresh durable goals">↻</button>
      </header>
      <div className="goal-truth-note"><strong>Goal pause ≠ queue pause</strong><span>Pausing this goal never suspends an active turn or blocks operator-enqueued prompts. Automatic goal driving is unsupported.</span></div>
      {error && <div className="lifecycle-inline-error" role="alert">{error}</div>}
      {commandLocked && <div className="lifecycle-command-lock" role="alert">This goal action has an uncertain receipt. Reconcile its original command before another mutation.</div>}
      {goals.goals.length > 1 && <label className="goal-history-select"><span>Goal record</span><select value={selected.goalId} onChange={(event) => onSelect(event.target.value)}>{goals.goals.map((goal) => <option key={goal.goalId} value={goal.goalId}>{stateLabel(goal.state)} · {goal.objective}</option>)}</select></label>}
      <div className="goal-budget-grid">
        <BudgetMeter label="Turns" used={selected.usage.turns} limit={selected.budget.maxTurns} />
        <BudgetMeter label="Input tokens" used={selected.usage.inputTokens} limit={selected.budget.maxInputTokens} known={selected.usage.inputTokensKnown} />
        <BudgetMeter label="Output tokens" used={selected.usage.outputTokens} limit={selected.budget.maxOutputTokens} known={selected.usage.outputTokensKnown} />
        <BudgetMeter label="Elapsed" used={selected.usage.elapsedMs} limit={selected.budget.maxElapsedMs} known={selected.usage.elapsedKnown} />
      </div>
      <section className={`goal-verification-card verify-${selected.verification.status}`}>
        <header><div><span>Verification</span><strong>{selected.verification.status}</strong></div><b>{selected.verification.required ? "Required to complete" : "Optional"}</b></header>
        {selected.verification.criteria.length > 0 && <ul>{selected.verification.criteria.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>}
        {selected.verification.summary && <p>{selected.verification.summary}</p>}
        <small>{selected.verification.evidenceIds.length} linked evidence ID{selected.verification.evidenceIds.length === 1 ? "" : "s"}</small>
      </section>
      {selected.stateReason && <p className="goal-state-reason"><strong>State reason</strong>{selected.stateReason}</p>}
      {!terminal && (
        <div className="goal-state-actions">
          <input value={stateReason} onChange={(event) => setStateReason(event.target.value)} placeholder="State reason (recommended)" aria-label="Goal state reason" />
          {selected.state === "paused" || selected.state === "blocked" ? <button disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { state: "active", reason: stateReason.trim() || undefined })) setStateReason(""); }}>Resume goal</button> : <button disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { state: "paused", reason: stateReason.trim() || undefined })) setStateReason(""); }}>Pause goal</button>}
          <button disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { state: "blocked", reason: stateReason.trim() || "Operator marked blocked" })) setStateReason(""); }}>Mark blocked</button>
          <button disabled={disabled || (selected.verification.required && selected.verification.status !== "verified")} title={selected.verification.required && selected.verification.status !== "verified" ? "Required verification must pass before completion" : undefined} onClick={async () => { if (await onUpdate(selected.goalId, { state: "complete", reason: stateReason.trim() || undefined })) setStateReason(""); }}>Complete</button>
          <button className="danger" disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { state: "cancelled", reason: stateReason.trim() || undefined })) setStateReason(""); }}>Cancel</button>
        </div>
      )}
      {detail && (
        <details className="goal-detail-drawer" open>
          <summary><strong>Evidence & verification</strong><span>{detail.evidence.length} / 500</span></summary>
          <div className="goal-evidence-list">
            {detail.evidence.map((item) => (
              <article key={item.evidenceId} className={`evidence-${item.outcome}`}>
                <span>{item.outcome === "supports" ? "+" : item.outcome === "contradicts" ? "−" : "○"}</span>
                <div>
                  <strong>{item.kind.replace("_", " ")} · {item.outcome}</strong>
                  <p>{item.summary}</p>
                  <EvidenceProvenance evidence={item} />
                  <code title={item.evidenceId}>{shortIdentityLabel(item.evidenceId)}</code>
                </div>
              </article>
            ))}
            {detail.evidence.length === 0 && <p className="goal-empty-evidence">No evidence recorded yet.</p>}
          </div>
          {!terminal && <GoalEvidenceForm goal={detail} disabled={disabled} latestEventSeq={latestEventSeq} onUpdate={onUpdate} />}
          {!terminal && (
            <form className="goal-verify-form" onSubmit={(event) => { event.preventDefault(); }}>
              <label><span>Verification summary</span><textarea value={verificationSummary} onChange={(event) => setVerificationSummary(event.target.value)} placeholder="What the evidence establishes" /></label>
              <div>
                <button disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { verification: { status: "verified", summary: verificationSummary.trim() || undefined, evidenceIds: verificationEvidenceIds } })) setVerificationSummary(""); }}>Mark verified</button>
                <button disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { verification: { status: "failed", summary: verificationSummary.trim() || undefined, evidenceIds: verificationEvidenceIds } })) setVerificationSummary(""); }}>Mark failed</button>
                <button disabled={disabled} onClick={async () => { if (await onUpdate(selected.goalId, { verification: { status: "pending", summary: verificationSummary.trim() || undefined, evidenceIds: verificationEvidenceIds } })) setVerificationSummary(""); }}>Reset pending</button>
              </div>
            </form>
          )}
        </details>
      )}
      {detail && !terminal && <details className="goal-detail-drawer"><summary><strong>Replace budget</strong><span>Explicit full replacement</span></summary><GoalBudgetEditor goal={detail} disabled={disabled} onUpdate={onUpdate} /></details>}
      <footer className="lifecycle-identity-row"><code title={selected.goalId}>goal {shortIdentityLabel(selected.goalId)}</code><span>{selected.usage.elapsedKnown ? duration(selected.usage.elapsedMs) : "elapsed usage unknown"}</span></footer>
    </section>
  );
}
