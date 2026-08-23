import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { hookCoverageTruth, type HookLifecycleEvent } from "../hooks";
import type {
  HookCoverageEvidence,
  TaskHookActivationDetail,
  TaskHookActivationList,
  TaskHookView,
  TaskPluginCatalogView,
} from "../types";

function short(value: string): string {
  return value.length > 22 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
}

function formatBytes(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(value < 10_240 ? 1 : 0)} KB`;
  return `${(value / 1_048_576).toFixed(1)} MB`;
}

function formatDate(value: number): string {
  return new Date(value).toLocaleString();
}

function CoverageRow({ evidence }: { evidence: HookCoverageEvidence }) {
  return (
    <article className={`hook-coverage-row coverage-${evidence.coverage}`}>
      <span className="hook-coverage-mark" aria-hidden="true" />
      <div>
        <strong>{evidence.path.replace(/_/g, " ")}</strong>
        <small>{hookCoverageTruth(evidence.coverage)} · context {evidence.contextDelivery.replace(/_/g, " ")}</small>
        <p>{evidence.reason}</p>
      </div>
      <div className="hook-control-list" aria-label={`Portable controls for ${evidence.path}`}>
        {evidence.controls.length ? evidence.controls.map((control) => <code key={control}>{control.replace(/_/g, " ")}</code>) : <em>no controls</em>}
      </div>
    </article>
  );
}

function ActivationDetail({ detail }: { detail: TaskHookActivationDetail }) {
  const { activation } = detail;
  return (
    <section className="hook-activation-detail" aria-label={`Hook activation ${activation.activationId}`}>
      <header>
        <div><span>Exact activation evidence</span><strong>{activation.event}</strong></div>
        <b className={`hook-status status-${activation.status}`}>{activation.status.replace(/_/g, " ")}</b>
      </header>
      <dl className="hook-evidence-grid">
        <div><dt>Activation</dt><dd><code title={activation.activationId}>{short(activation.activationId)}</code></dd></div>
        <div><dt>Subject</dt><dd><code title={activation.subjectSha256}>{short(activation.subjectSha256)}</code></dd></div>
        <div><dt>Coverage</dt><dd>{hookCoverageTruth(activation.coverage.coverage)} · {activation.coverage.path.replace(/_/g, " ")}</dd></div>
        <div><dt>Cohort</dt><dd>{activation.cohortSize} matched · {activation.requiredCount} required</dd></div>
        <div><dt>Prepared</dt><dd><time dateTime={new Date(activation.preparedAt).toISOString()}>{formatDate(activation.preparedAt)}</time></dd></div>
        <div><dt>Plan digest</dt><dd><code title={activation.hookPlanDigest}>{short(activation.hookPlanDigest)}</code></dd></div>
      </dl>
      <p className="hook-activation-reason">{activation.reason}</p>
      {activation.status === "needs_operator" && (
        <div className="hook-needs-operator" role="alert">
          <strong>Operator action required · task stop only</strong>
          <p>A required hook outcome is uncertain or fail-closed. It cannot be waived or retried. Stop the task from Task control; this does not retroactively mark the hook successful.</p>
        </div>
      )}
      {activation.decision && (
        <section className={`hook-decision-proof outcome-${activation.decision.outcome}`} aria-label="Reduced hook decision evidence">
          <header><strong>Deterministic reducer decision</strong><b>{activation.decision.outcome.replace(/_/g, " ")}</b></header>
          <div className="hook-decision-facts">
            <span><b>Permission</b>{activation.decision.permission.replace(/_/g, " ")}</span>
            <span><b>Context</b>{activation.decision.contextCount} · {formatBytes(activation.decision.contextBytes)}</span>
            <span><b>Required failure</b>{activation.decision.requiredFailure ? "yes" : "no"}</span>
            <span><b>Input changed</b>{activation.decision.originalInputSha256 === activation.decision.effectiveInputSha256 ? "no" : "digest changed"}</span>
          </div>
          <p>{activation.decision.reason}</p>
          {activation.decision.permission === "allow" && <small>Allow is a hook recommendation subordinate to host policy. It does not approve or bypass permission checks.</small>}
          {activation.decision.continuationConsumed && <small>One continuation consumed for this node activation.</small>}
        </section>
      )}
      <section className="hook-run-ledger" aria-label="Hook subprocess evidence">
        <header><strong>Hook runs</strong><span>Hashes and byte counts only · no raw stdin, stdout, stderr, prompt, tool input, or environment values</span></header>
        {detail.runs.map((run) => {
          const dispatched = run.dispatchedAt !== undefined;
          const uncertain = run.status === "uncertain";
          const taskStopOnly = uncertain && activation.status === "needs_operator";
          return (
            <article key={run.runId} className={`hook-run-row status-${run.status}`}>
              <span className="hook-run-order">{run.frozenOrder + 1}</span>
              <div>
                <header><strong>{run.hookId}</strong><b>{run.status.replace(/_/g, " ")}</b></header>
                <small>{run.required ? "required" : "optional"} · {run.trust} exact binding · {dispatched ? "dispatch boundary crossed · process may have started" : "dispatch boundary not crossed"}</small>
                <code title={run.runId}>run {short(run.runId)}</code>
                <p>{run.reason}</p>
                {taskStopOnly && <em role="alert">The process may have run. Never retry this run; the blocked activation can only be resolved by stopping the task.</em>}
                {uncertain && !taskStopOnly && <em>The optional process may have run. Its advisory failure or abstention is recorded; never retry this run.</em>}
              </div>
              <dl>
                <div><dt>Input</dt><dd>{formatBytes(run.inputBytes)} · <code title={run.inputSha256}>{short(run.inputSha256)}</code></dd></div>
                <div><dt>Stdout</dt><dd>{run.stdoutSha256 ? `${formatBytes(run.stdoutBytes ?? 0)} · ${short(run.stdoutSha256)}` : "not recorded"}</dd></div>
                <div><dt>Stderr</dt><dd>{run.stderrSha256 ? `${formatBytes(run.stderrBytes ?? 0)} · ${short(run.stderrSha256)}` : "not recorded"}</dd></div>
                <div><dt>Action</dt><dd>{run.outputAction?.replace(/_/g, " ") ?? "none"}</dd></div>
              </dl>
            </article>
          );
        })}
        {detail.runs.length === 0 && <p>No hook subprocess matched this lifecycle activation.</p>}
      </section>
    </section>
  );
}

export function TaskHookPanel({ taskId, catalog, refreshKey = 0 }: { taskId: string; catalog: TaskPluginCatalogView; refreshKey?: number }) {
  const [view, setView] = useState<TaskHookView>();
  const [history, setHistory] = useState<TaskHookActivationList>();
  const [detail, setDetail] = useState<TaskHookActivationDetail>();
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");
  const [hasOlder, setHasOlder] = useState(true);
  const generation = useRef(0);
  const detailGeneration = useRef(0);
  const loadedScope = useRef("");

  const loadLatest = useCallback(async () => {
    const requestGeneration = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const [nextView, nextHistory] = await Promise.all([
        api.getRunHooks(taskId),
        api.getRunHookActivations(taskId, { limit: 50 }),
      ]);
      if (requestGeneration !== generation.current) return;
      if (nextView.plan.hookPlanDigest !== catalog.hooks.hookPlanDigest || nextView.frozen !== catalog.frozen) {
        throw new Error("Hook resource plan does not match the selected task's frozen plugin snapshot.");
      }
      setView(nextView);
      setHistory(nextHistory);
      setHasOlder(nextHistory.items.length === 50);
      const nextSelected = nextHistory.items.some((item) => item.activationId === selectedId)
        ? selectedId
        : nextHistory.items[0]?.activationId ?? "";
      setSelectedId(nextSelected);
      if (!nextSelected) setDetail(undefined);
    } catch (nextError) {
      if (requestGeneration === generation.current) setError((nextError as Error).message);
    } finally {
      if (requestGeneration === generation.current) setLoading(false);
    }
  }, [catalog.frozen, catalog.hooks.hookPlanDigest, selectedId, taskId]);

  const selectActivation = useCallback(async (activationId: string) => {
    const scopeGeneration = generation.current;
    const requestGeneration = ++detailGeneration.current;
    setSelectedId(activationId);
    setDetail(undefined);
    setDetailLoading(true);
    setError("");
    try {
      const next = await api.getRunHookActivation(taskId, activationId);
      if (scopeGeneration === generation.current && requestGeneration === detailGeneration.current && activationId === next.activation.activationId) setDetail(next);
    } catch (nextError) {
      if (scopeGeneration === generation.current && requestGeneration === detailGeneration.current) setError((nextError as Error).message);
    } finally {
      if (scopeGeneration === generation.current && requestGeneration === detailGeneration.current) setDetailLoading(false);
    }
  }, [taskId]);

  const loadOlder = useCallback(async () => {
    if (!history?.previousSeq || !hasOlder) return;
    const requestGeneration = generation.current;
    setLoading(true);
    setError("");
    try {
      const older = await api.getRunHookActivations(taskId, { beforeSeq: history.previousSeq, limit: 50 });
      if (requestGeneration !== generation.current) return;
      const merged = [...history.items, ...older.items]
        .filter((item, index, items) => items.findIndex((candidate) => candidate.activationId === item.activationId) === index)
        .sort((left, right) => right.seq - left.seq);
      setHistory({ ...history, items: merged, previousSeq: merged.at(-1)?.seq, nextSeq: merged[0]?.seq });
      setHasOlder(older.items.length === 50);
    } catch (nextError) {
      if (requestGeneration === generation.current) setError((nextError as Error).message);
    } finally {
      if (requestGeneration === generation.current) setLoading(false);
    }
  }, [hasOlder, history, taskId]);

  useEffect(() => {
    const scope = `${taskId}\u001f${catalog.hooks.hookPlanDigest}`;
    const scopeChanged = loadedScope.current !== scope;
    loadedScope.current = scope;
    generation.current += 1;
    detailGeneration.current += 1;
    if (scopeChanged) {
      setView(undefined);
      setHistory(undefined);
      setDetail(undefined);
      setSelectedId("");
    }
    setError("");
    void loadLatest();
    return () => { generation.current += 1; detailGeneration.current += 1; };
  }, [taskId, catalog.hooks.hookPlanDigest, refreshKey]); // loadLatest intentionally reads the exact render scope.

  useEffect(() => {
    if (selectedId && detail?.activation.activationId !== selectedId && !detailLoading) void selectActivation(selectedId);
  }, [detail?.activation.activationId, detailLoading, selectActivation, selectedId]);

  const plan = catalog.hooks;
  if (!plan.frozen) {
    return <section className="task-hook-panel hook-legacy" aria-label="Task hooks unavailable"><header><strong>Task hooks</strong><b>Legacy unavailable</b></header><p>This task predates a task-frozen hook plan. No hook selection or execution is inferred.</p></section>;
  }
  const ready = plan.entries.filter((entry) => entry.support === "ready");
  return (
    <section className="task-hook-panel" aria-labelledby="task-hooks-heading" aria-busy={loading}>
      <header className="task-hook-heading">
        <div><span className="hook-glyph" aria-hidden="true">⌁</span><div><h3 id="task-hooks-heading">Task hook plan</h3><p>Immutable selection, coverage, activation, dispatch, and reducer evidence</p></div></div>
        <button type="button" className="button button-ghost" disabled={loading} onClick={() => void loadLatest()}>{loading ? "Refreshing…" : "Refresh"}</button>
      </header>
      <div className="hook-truth-banner" role="note"><span aria-hidden="true">i</span><p><strong>Five truths stay separate.</strong> A plugin revision is selected; exact hook definitions may be trusted; a lifecycle activation may match them; a subprocess may cross the dispatch boundary; only verified pre-effect coverage can enforce. Observed-only hooks never block or prevent an operation.</p></div>
      <div className="hook-summary-grid">
        <span><b>Plan entries</b>{plan.entries.length}</span><span><b>Ready</b>{ready.length}</span><span><b>Activations</b>{view?.activationCounts.total ?? "—"}</span><span><b>Needs operator</b>{view?.activationCounts.needsOperator ?? "—"}</span>
      </div>
      <section className="hook-capability-strip" aria-label="Hook execution capability truth">
        <span><b>Execution</b>{catalog.capabilities.hookExecution === "trusted_portable_v1" ? "trusted portable V1" : "unsupported on this host"}</span><span><b>Coverage</b>per activation path</span><span><b>Crash</b>no replay after dispatch</span><span><b>Automation</b>disabled unattended</span><span><b>Resolution</b>task stop only</span><span><b>Hot reload</b>no</span>
      </section>
      {error && <div className="hook-load-error" role="alert"><strong>Hook evidence unavailable</strong><p>{error}</p><button type="button" onClick={() => void loadLatest()}>Retry exact task</button></div>}

      <details className="hook-plan-entries" open={plan.entries.length > 0}>
        <summary><strong>Frozen definitions</strong><span>{ready.length} ready / {plan.entries.length}</span><small>Exact revision + trust + executor binding</small></summary>
        <div>
          {plan.entries.map((entry) => (
            <article key={`${entry.pluginId}:${entry.hookId}`} className={`support-${entry.support}`}>
              <span className="hook-entry-order">{entry.frozenOrder + 1}</span>
              <div>
                <header><strong>{entry.event}</strong><b>{entry.support.replace(/_/g, " ")}</b></header>
                <small>{entry.required ? "required" : "optional"} · {entry.trust} exact definition · {entry.executor ? entry.executor.kind.replace(/_/g, " ") : "no executor bound"}</small>
                <p>Matcher: {entry.matcher.value === undefined ? <em>wildcard — value absent</em> : <code title={entry.matcher.value}>exact {entry.matcher.value}</code>}</p>
                {entry.reason && <p>{entry.reason}</p>}
                {entry.environmentReferenceNames.length > 0 && <p>Environment references: {entry.environmentReferenceNames.map((name) => <code key={name}>{name}</code>)}</p>}
              </div>
              <dl>
                <div><dt>Hook</dt><dd><code title={entry.hookId}>{short(entry.hookId)}</code></dd></div>
                <div><dt>Revision</dt><dd><code title={entry.revisionId}>{short(entry.revisionId)}</code></dd></div>
                <div><dt>Timeout</dt><dd>{entry.timeoutMs} ms</dd></div>
                <div><dt>Output/context</dt><dd>{formatBytes(entry.maxOutputBytes)} / {formatBytes(entry.maxContextBytes)}</dd></div>
              </dl>
            </article>
          ))}
          {plan.entries.length === 0 && <p>No hook definitions were selected into this task.</p>}
        </div>
      </details>

      <details className="hook-coverage-ledger">
        <summary><strong>Coverage matrix</strong><span>{plan.coverage.length} paths</span><small>Exact control and context-delivery claims</small></summary>
        <div>{plan.coverage.map((evidence) => <CoverageRow key={evidence.path} evidence={evidence} />)}</div>
        <p className="hook-observation-truth"><strong>Observation-only lifecycle events stay observational.</strong> SessionEnd, PostToolUseFailure, PreCompact, PostCompact, SubagentStart, and SubagentStop can only abstain, even when another event on the same coverage path has controls.</p>
        <p className="hook-allow-truth"><strong>Allow never bypasses policy.</strong> It is a hook recommendation; host permissions and approval policy still govern effects.</p>
      </details>

      <section className="hook-activation-history" aria-label="Hook activation history">
        <header><div><strong>Activation history</strong><span>Newest first · exact task sequence</span></div><b>{history?.items.length ?? 0}</b></header>
        {!history && loading && <p role="status">Loading durable hook activations…</p>}
        {history?.items.length === 0 && <p>No hook lifecycle activation has been recorded for this task.</p>}
        {history && history.items.length > 0 && (
          <div className="hook-history-layout">
            <div className="hook-activation-list" role="list" aria-label="Hook activations newest first">
              {history.items.map((activation) => (
                <button type="button" role="listitem" key={activation.activationId} className={`${activation.activationId === selectedId ? "selected " : ""}status-${activation.status}`} aria-pressed={activation.activationId === selectedId} onClick={() => void selectActivation(activation.activationId)}>
                  <span className="hook-activation-seq">#{activation.seq}</span><div><strong>{activation.event}</strong><small>{activation.cohortSize} matched · {hookCoverageTruth(activation.coverage.coverage)}</small><code title={activation.activationId}>{short(activation.activationId)}</code></div><b>{activation.status.replace(/_/g, " ")}</b>
                </button>
              ))}
              <button type="button" className="hook-load-older" disabled={loading || !hasOlder} onClick={() => void loadOlder()}>{hasOlder ? loading ? "Loading…" : "Load older activations" : "Oldest loaded"}</button>
            </div>
            <div className="hook-history-detail">
              {detailLoading && <p role="status">Loading exact activation evidence…</p>}
              {!detailLoading && detail && <ActivationDetail detail={detail} />}
              {!detailLoading && !detail && <p>Select an activation to inspect its immutable reducer and subprocess evidence.</p>}
            </div>
          </div>
        )}
      </section>
    </section>
  );
}

export function HookLifecycleCard({ event }: { event: HookLifecycleEvent }) {
  if (event.type === "hook-activation") {
    return (
      <article className={`hook-lifecycle-card hook-activation-card phase-${event.phase}`}>
        <span className="hook-timeline-mark" aria-hidden="true">⌁</span>
        <div><header><strong>{event.event} hook activation</strong><b>{event.phase.replace(/_/g, " ")}</b></header><p>{event.reason}</p><small>{event.cohortSize} matched · {event.requiredCount} required · {hookCoverageTruth(event.coverage)} · {event.coveragePath.replace(/_/g, " ")}</small><code title={event.activationId}>{short(event.activationId)}</code>{event.phase === "needs_operator" && <em role="alert">No waiver or retry. Task stop is the only operator resolution.</em>}</div>
      </article>
    );
  }
  if (event.type === "hook-run") {
    const dispatchBoundaryKnown = ["dispatched", "succeeded", "timed_out", "uncertain"].includes(event.phase);
    return (
      <article className={`hook-lifecycle-card hook-run-card phase-${event.phase}`}>
        <span className="hook-timeline-mark" aria-hidden="true">▷</span>
        <div><header><strong>Hook subprocess · {event.phase.replace(/_/g, " ")}</strong><b>{event.required ? "required" : "optional"}</b></header><p>{event.reason}</p><small>{event.trust} binding · input {formatBytes(event.inputBytes)} · {dispatchBoundaryKnown ? "dispatch boundary crossed; process may have started" : "open exact activation evidence for dispatch state"} · raw output unavailable</small><code title={`${event.runId}\n${event.hookId}`}>{short(event.hookId)} · run {short(event.runId)}</code>{event.phase === "uncertain" && event.required && <em role="alert">Process may have run. Never retry this hook run; a required uncertain outcome can only be resolved by stopping the task.</em>}{event.phase === "uncertain" && !event.required && <em>Optional advisory uncertainty recorded. The process may have run; never retry this hook run.</em>}</div>
      </article>
    );
  }
  return (
    <article className={`hook-lifecycle-card hook-decision-card outcome-${event.outcome}`}>
      <span className="hook-timeline-mark" aria-hidden="true">◆</span>
      <div><header><strong>{event.event} hook decision</strong><b>{event.outcome.replace(/_/g, " ")}</b></header><p>{event.reason}</p><small>permission {event.permission.replace(/_/g, " ")} · {event.contextCount} context item{event.contextCount === 1 ? "" : "s"} · reducer {event.reducerVersion}</small><code title={event.activationId}>{short(event.activationId)}</code>{event.permission === "allow" && <em>Recommendation only; host approval policy still applies.</em>}{event.continuationConsumed && <em>One continuation consumed for this node activation.</em>}</div>
    </article>
  );
}
