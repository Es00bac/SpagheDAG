import { useCallback, useEffect, useMemo, useState } from "react";
import * as api from "../api";
import type { FlowEvolutionPolicy, FlowEvolutionView, Graph, ProjectRecord } from "../types";

function authorLabel(view: FlowEvolutionView["revisions"][number]): string {
  const author = view.authoredBy;
  if (author.kind === "operator") return "Operator";
  if (author.kind === "deploy") return "Built-in release";
  return `${author.kind === "steward" ? "Flow Steward" : "Flow Designer"} · task ${author.taskId.slice(0, 8)}`;
}

function rate(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function FlowRevisionTimeline({
  revisions,
  busy = false,
  onRollback,
}: {
  revisions: FlowEvolutionView["revisions"];
  busy?: boolean;
  onRollback: (revisionId: string) => void;
}) {
  return (
    <div className="flow-revision-timeline">
      <h4>Revision timeline</h4>
      {revisions.length === 0 && <p>No recorded revisions yet. The next save or steward review starts the ledger.</p>}
      {revisions.map((revision, index) => (
        <article key={revision.revisionId}>
          <span className="flow-revision-dot" aria-hidden="true" />
          <div>
            <header><strong>{authorLabel(revision)}</strong><time>{new Date(revision.createdAt).toLocaleString()}</time></header>
            <p>{revision.reason || revision.patchSummary}</p>
            {revision.reason && <small>{revision.patchSummary}</small>}
            {revision.evidenceDigest && <code>evidence {revision.evidenceDigest.slice(0, 12)}…</code>}
            {revision.subsequent && <small>
              {revision.subsequent.runs} subsequent runs · {revision.subsequent.beforeDeliveredRate === undefined
                ? `${rate(revision.subsequent.deliveredRate)} delivered (no earlier baseline)`
                : `${rate(revision.subsequent.beforeDeliveredRate)} → ${rate(revision.subsequent.deliveredRate)} delivered`}
            </small>}
            {index > 0 && <button type="button" className="button button-ghost" disabled={busy} onClick={() => onRollback(revision.revisionId)}>Roll back to this revision</button>}
          </div>
        </article>
      ))}
    </div>
  );
}

export function FlowEvolutionPanel({
  graph,
  active,
  onLoadGraph,
  onLaunch,
  onViewChange,
}: {
  graph: Graph;
  active: boolean;
  onLoadGraph: (graph: Graph) => void;
  onLaunch: (graph: Graph, prompt: string) => void;
  onViewChange?: (view: FlowEvolutionView | undefined) => void;
}) {
  const projectId = graph.projectId ?? window.localStorage.getItem("spaghedag.project") ?? undefined;
  const [view, setView] = useState<FlowEvolutionView>();
  const [project, setProject] = useState<ProjectRecord>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (!graph.id) return;
    try {
      const [next, projects] = await Promise.all([
        api.getFlowEvolution(graph.id, projectId),
        api.getProjects(),
      ]);
      setView(next);
      onViewChange?.(next);
      setProject(projects.find((item) => item.id === projectId));
      setError("");
    } catch (nextError) {
      setView(undefined);
      onViewChange?.(undefined);
      setError((nextError as Error).message);
    }
  }, [graph.id, onViewChange, projectId]);

  useEffect(() => {
    if (active && graph.id) void refresh();
  }, [active, graph.id, refresh]);

  const pending = useMemo(() => view?.proposals.filter((item) => item.status === "pending") ?? [], [view]);
  if (!graph.id || graph.evolutionExempt) return null;

  const runAction = async (key: string, operation: () => Promise<void>): Promise<void> => {
    setBusy(key);
    setError("");
    try { await operation(); }
    catch (nextError) { setError((nextError as Error).message); }
    finally { setBusy(""); }
  };

  return (
    <section className={`flow-evolution-panel${open ? " open" : ""}`}>
      <button type="button" className="flow-evolution-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span aria-hidden="true">⌁</span>
        <strong>Tuning</strong>
        {view?.due.due && <b>{view.due.runsSince} new runs · due</b>}
        {!view?.due.due && pending.length > 0 && <b>{pending.length} pending</b>}
        <i aria-hidden="true">{open ? "▴" : "▾"}</i>
      </button>
      {open && (
        <div className="flow-evolution-body">
          <header>
            <div>
              <strong>{view?.due.due ? "Evidence review is due" : "Evidence-driven evolution"}</strong>
              <small>{view?.due.reasons.join(" · ") || `${view?.due.runsSince ?? 0} outcome-bearing runs since the latest revision`}</small>
            </div>
            <button type="button" className="button button-primary" disabled={Boolean(busy)} onClick={() => void runAction("tune", async () => {
              const operation = await api.tuneFlow(graph.id, projectId);
              if (projectId) window.localStorage.setItem("spaghedag.project", projectId);
              onLaunch(operation.graph, operation.prompt);
            })}>{busy === "tune" ? "Preparing…" : "Tune now"}</button>
          </header>

          {project && (
            <div className="flow-policy-row">
              <label className="flow-policy-control">
                <span>Project policy</span>
                <select value={project.flowEvolution ?? "tuned"} disabled={Boolean(busy)} onChange={(event) => void runAction("policy", async () => {
                  const updated = await api.updateProject(project.id, { flowEvolution: event.target.value as FlowEvolutionPolicy });
                  setProject(updated);
                  await refresh();
                })}>
                  <option value="manual">Manual · proposals only</option>
                  <option value="tuned">Tuned · safe knobs auto-apply</option>
                  <option value="autonomous">Autonomous · compiled structure auto-applies</option>
                </select>
              </label>
              <button type="button" className="button button-secondary" disabled={Boolean(busy)} onClick={() => void runAction("schedule", async () => {
                const scheduled = await api.scheduleFlowSteward(project.id, graph.id, Intl.DateTimeFormat().resolvedOptions().timeZone);
                if (scheduled.graph.id !== graph.id) onLoadGraph(scheduled.graph);
              })}>{busy === "schedule" ? "Scheduling…" : `Schedule steward · every ${project.flowStewardCadenceHours ?? 24}h`}</button>
            </div>
          )}

          {!graph.projectId && projectId && (
            <button type="button" className="button button-secondary" disabled={Boolean(busy)} onClick={() => void runAction("customize", async () => {
              const result = await api.customizeFlow(graph.id, projectId);
              onLoadGraph(result.graph);
            })}>{busy === "customize" ? "Creating copy…" : "Customize for this project"}</button>
          )}

          {pending.length > 0 && (
            <div className="flow-proposals">
              <h4>Pending proposals</h4>
              {pending.map((proposal) => (
                <article key={proposal.proposalId}>
                  <header><strong>{proposal.verdict} · {proposal.kind}</strong><small>{new Date(proposal.createdAt).toLocaleString()}</small></header>
                  <p>{proposal.rationale}</p>
                  {proposal.knobPatches?.flatMap((patch) => Object.entries(patch.config).map(([key, value]) => (
                    <code className="flow-diff-chip" key={`${patch.nodeId}:${key}`}>{patch.nodeId} · {key} → {JSON.stringify(value)}</code>
                  )))}
                  {proposal.evidenceCited.length > 0 && <small>Evidence: {proposal.evidenceCited.join(" · ")}</small>}
                  <footer>
                    <button type="button" className="button button-primary" disabled={Boolean(busy)} onClick={() => void runAction(proposal.proposalId, async () => {
                      const applied = await api.applyFlowProposal(proposal.proposalId);
                      onLoadGraph(applied.graph);
                      await refresh();
                    })}>Apply</button>
                    <button type="button" className="button button-ghost" disabled={Boolean(busy)} onClick={() => void runAction(proposal.proposalId, async () => {
                      await api.dismissFlowProposal(proposal.proposalId);
                      await refresh();
                    })}>Dismiss</button>
                  </footer>
                </article>
              ))}
            </div>
          )}

          <FlowRevisionTimeline
            revisions={view?.revisions ?? []}
            busy={Boolean(busy)}
            onRollback={(revisionId) => void runAction(revisionId, async () => {
              const rolled = await api.rollbackFlowRevision(revisionId);
              onLoadGraph(rolled.graph);
              await refresh();
            })}
          />
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      )}
    </section>
  );
}
