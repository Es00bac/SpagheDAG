import { NODE_TYPE_META } from "../graph";
import { routingDataTypeKey } from "../routingLanguage";
import type {
  RuntimeGraphProjection,
  RuntimeLoopStateProjection,
  RuntimeLoopTransferProjection,
  RuntimeNodeProjection,
  RuntimeRecoveryProjection,
} from "../runtimeGraph";
import type { GraphNode } from "../types";
import { frozenProfileForBinding, shortAgentProfileId } from "../agentProfiles";

function prettyRuntimeValue(value: unknown): string {
  try { return JSON.stringify(value, null, 2); }
  catch { return String(value); }
}

function loopLabel(projection: RuntimeGraphProjection, loopId: string): string {
  return projection.graph.nodes.find((candidate) => candidate.id === loopId)?.label ?? loopId;
}

function stateRecordsForNode(node: GraphNode, projection: RuntimeGraphProjection): Array<{ node: GraphNode; state?: RuntimeLoopStateProjection }> {
  const loopId = node.type === "loop-region" ? node.id : node.type === "loop-state" ? node.parentLoopId : node.parentLoopId;
  if (!loopId) return [];
  return projection.graph.nodes
    .filter((candidate) => candidate.type === "loop-state" && candidate.parentLoopId === loopId && (node.type !== "loop-state" || candidate.id === node.id))
    .map((candidate) => ({ node: candidate, state: projection.loopStates[candidate.id] }));
}

function recoveryLabel(recovery: RuntimeRecoveryProjection): string {
  if (recovery.classification === "pure-host-recoverable") return "Pure-host recovery class";
  if (recovery.classification === "effectful-needs-operator") return "Effectful · needs operator";
  return "Recovery class unknown";
}

function TransferEvidence({ transfer, projection }: { transfer?: RuntimeLoopTransferProjection; projection: RuntimeGraphProjection }) {
  return (
    <section className="runtime-transfer" aria-labelledby="runtime-transfer-title">
      <b id="runtime-transfer-title">Latest named loop transfer</b>
      {!transfer ? <p className="runtime-unavailable">Unavailable — no break, continue, or next event names this scope yet.</p> : <>
        <p className="runtime-transfer-route">
          <span data-action={transfer.action}>{transfer.action}</span>
          <strong>→ {loopLabel(projection, transfer.targetLoopId)}</strong>
          {transfer.exitId ? <em>exit {transfer.exitLabel ?? transfer.exitId} <code>{transfer.exitId}</code></em> : null}
        </p>
        <dl>
          <dt>reason</dt><dd>{transfer.reasonAvailability === "available" ? transfer.reason : <span className="runtime-unavailable">unavailable in event</span>}</dd>
          <dt>unwind</dt><dd>{transfer.unwindLoopIds.length ? transfer.unwindLoopIds.map((loopId) => loopLabel(projection, loopId)).join(" → ") : "none; remain in target scope"}</dd>
          <dt>iteration</dt><dd><code>{transfer.iterationId}</code></dd>
          {transfer.assessmentId ? <><dt>cause</dt><dd><code>{transfer.assessmentId}</code></dd></> : null}
        </dl>
      </>}
    </section>
  );
}

function LoopStateEvidence({ record }: { record: { node: GraphNode; state?: RuntimeLoopStateProjection } }) {
  const state = record.state;
  return (
    <article className="runtime-loop-state-record" data-available={Boolean(state)}>
      <header><strong>{record.node.label}</strong><span>Loop-carried state · {state?.phase ?? "unavailable"}</span><code>{record.node.id}</code></header>
      {!state ? <p className="runtime-unavailable">Latest committed state unavailable — no durable loop-state boundary has been observed.</p> : <>
        <p><span className="runtime-state-phase">{state.phase}</span> · iteration {state.fromIteration}{state.toIteration === undefined ? "" : ` → ${state.toIteration}`} · {state.bytes} bytes · {routingDataTypeKey(state.valueType)}</p>
        {state.lifecyclePhase === "discarded" ? <p className="runtime-state-warning">The activation was later discarded; this remains historical committed evidence, not an active frontier.</p> : null}
        {state.valueAvailability === "available"
          ? <details className="runtime-state-value" open><summary>Committed value observed · iteration {state.valueObservedIteration}</summary><p>Matched by node, activation, and iteration. The browser displays the server’s hash evidence; it does not recompute canonical hashing.</p><pre>{prettyRuntimeValue(state.value)}</pre></details>
          : <p className="runtime-unavailable">Committed value unavailable — the durable event carries identity and hash, but no matching <code>current</code> value for iteration {state.toIteration ?? state.fromIteration}.</p>}
        <dl>
          <dt>value ID</dt><dd><code>{state.valueId}</code></dd>
          <dt>SHA-256</dt><dd><code>{state.valueSha256}</code></dd>
          <dt>boundary</dt><dd>{state.reason}</dd>
          {state.valueObservedIterationId ? <><dt>observed at</dt><dd><code>{state.valueObservedIterationId}</code></dd></> : null}
        </dl>
      </>}
    </article>
  );
}

/** Live, evidence-backed node detail. This component deliberately receives the
 * durable runtime projection rather than querying hidden editor state. */
export function RuntimeNodeInspector({
  node,
  runtime,
  projection,
  onFocusCanvas,
  onFocusPath,
  onSelectNode,
}: {
  node: GraphNode | null;
  runtime?: RuntimeNodeProjection;
  projection: RuntimeGraphProjection;
  onFocusCanvas?: (nodeId: string) => void;
  onFocusPath?: (nodeId: string) => void;
  onSelectNode?: (nodeId: string) => void;
}) {
  const states = node ? stateRecordsForNode(node, projection) : [];
  const recovery = node ? runtime?.recovery ?? projection.recoveryByNodeId[node.id] : undefined;
  const frozenProfile = node ? frozenProfileForBinding(projection.agentProfiles, node.id) : undefined;
  return (
    <aside id="runtime-live-node-inspector" className="inspector runtime-node-inspector" aria-label="Live node inspector" tabIndex={-1}>
      <div className="inspector-title">Live node inspector</div>
      {!node ? <p>Select a node from the canvas or live path to inspect its authored policy and exact runtime evidence.</p> : (
        <>
          <nav className="runtime-focus-actions" aria-label="Move focus between live graph views">
            <button type="button" onClick={() => onFocusCanvas?.(node.id)} disabled={!onFocusCanvas}>Focus in canvas</button>
            <button type="button" onClick={() => onFocusPath?.(node.id)} disabled={!onFocusPath}>Find in live path</button>
          </nav>
          <header><span>{NODE_TYPE_META[node.type].icon}</span><div><strong>{node.label}</strong><code>{node.id} · {node.type}</code></div></header>
          <div className="runtime-inspector-state" data-status={runtime?.status ?? "idle"}>
            <span><i />{runtime?.status ?? "idle"}</span><b>{runtime?.executions ?? 0} execution{runtime?.executions === 1 ? "" : "s"}</b>
          </div>
          <section className="runtime-active-scope" aria-labelledby="runtime-active-scope-title">
            <b id="runtime-active-scope-title">Active loop breadcrumb</b>
            {projection.activeLoopStack.length ? <ol>{projection.activeLoopStack.map((frame) => <li key={frame.iterationId}>
              <button type="button" onClick={() => onSelectNode?.(frame.loopId)} disabled={!onSelectNode}><span>{loopLabel(projection, frame.loopId)}</span><b>iteration {frame.iteration}</b></button>
              <code>{frame.loopId}</code><code>{frame.iterationId}</code>
            </li>)}</ol> : <p className="runtime-unavailable">No loop is active in the latest durable event frontier.</p>}
          </section>
          {runtime?.loopStack?.length ? <div className="runtime-inspector-stack"><b>Node’s latest event stack</b>{runtime.loopStack.map((frame) => <span key={frame.iterationId}>⟳ {loopLabel(projection, frame.loopId)} · iteration {frame.iteration}<code>{frame.iterationId}</code></span>)}</div> : null}
          {runtime?.lastDetail && <section><b>Latest visible decision</b><p>{runtime.lastDetail}</p></section>}
          <TransferEvidence transfer={runtime?.lastLoopTransfer} projection={projection} />
          {states.length ? <section className="runtime-loop-states" aria-labelledby="runtime-loop-states-title"><b id="runtime-loop-states-title">Latest committed Loop State</b>{states.map((record) => <LoopStateEvidence key={record.node.id} record={record} />)}</section> : null}
          {recovery && <section className="runtime-recovery-class" data-classification={recovery.classification} aria-labelledby="runtime-recovery-title">
            <b id="runtime-recovery-title">Recovery / restorability</b>
            <p><span>{recoveryLabel(recovery)}</span> · selected {recovery.scope}</p>
            <p>{recovery.reason}</p>
            <ul>{recovery.evidence.map((item) => <li key={item}>{item}</li>)}</ul>
            <p className="runtime-unavailable"><strong>Exact checkpoint status unavailable.</strong> Current graph events do not carry a scheduler checkpoint ID, covered frontier, or authoritative restorable flag.</p>
          </section>}
          {runtime?.dataValue && <section className="runtime-data-value"><b>Current runtime value</b><p><code>{runtime.dataValue.port} · {routingDataTypeKey(runtime.dataValue.dataType)}</code></p><pre>{prettyRuntimeValue(runtime.dataValue.value)}</pre></section>}
          {(runtime?.provider || runtime?.model || runtime?.effort) && <section><b>Model route</b><p>{[runtime.provider, runtime.model, runtime.effort].filter(Boolean).join(" · ")}</p></section>}
          {node.config.agentProfile && <section className="runtime-agent-profile-evidence"><b>Agent profile lane</b><div className="runtime-agent-profile-pin"><span><strong>{frozenProfile?.profile.definition.name ?? "Exact profile pin"}</strong><small>{frozenProfile ? "task-frozen revision" : "frozen binding unavailable"}</small></span><code title={node.config.agentProfile.profileId}>{shortAgentProfileId(node.config.agentProfile.profileId)}</code><code title={node.config.agentProfile.revisionId}>{shortAgentProfileId(node.config.agentProfile.revisionId)}</code></div>{runtime?.agentProfile ? <dl><dt>Lifecycle</dt><dd>{runtime.agentProfile.status} · lane <code>{runtime.agentProfile.laneActivationId}</code></dd><dt>Binding</dt><dd><code>{runtime.agentProfile.bindingDigest}</code></dd><dt>Instruction delivery</dt><dd>{runtime.agentProfile.instructionBytes ?? frozenProfile?.binding.instructionBytes ?? "unavailable"} bytes · <code>{runtime.agentProfile.instructionSha256 ?? frozenProfile?.binding.instructionSha256 ?? "unavailable"}</code></dd><dt>Context</dt><dd>{runtime.agentProfile.contextMode?.replace(/_/g, " ") ?? "prepared evidence unavailable"}</dd><dt>Authority</dt><dd>{runtime.agentProfile.requirementEnforcement ?? "frozen requirement evidence unavailable"} · ambient {runtime.agentProfile.ambientRuntimeControl ?? "unavailable"}</dd>{runtime.agentProfile.outputSha256 && <><dt>Output</dt><dd>{runtime.agentProfile.outputBytes} bytes · <code>{runtime.agentProfile.outputSha256}</code></dd><dt>Verification</dt><dd>execution completed · objective unverified</dd></>}</dl> : <p className="runtime-unavailable">No valid durable agent-profile-bound event has been observed for this lane yet. The frozen revision remains inspectable, but dispatch is not claimed.</p>}{frozenProfile && <details><summary>Inspect frozen instructions and requirements</summary><p>{frozenProfile.profile.definition.description}</p><pre>{frozenProfile.profile.definition.instructions}</pre><p>{frozenProfile.binding.requiredExtensionIds.length} extension requirements · {frozenProfile.binding.requiredMcpServerIds.length} MCP requirements · no authority expansion</p></details>}</section>}
          {runtime?.verdict && <section><b>Assessment</b><p className={`runtime-verdict verdict-${runtime.verdict}`}>{runtime.verdict}</p></section>}
          {runtime?.modelMap && (
            <section className="runtime-lanes"><b>Model map · batch <code>{runtime.modelMap.batchId}</code></b>
              <p>{runtime.modelMap.stage} · {runtime.modelMap.lanes.length} lanes · ≤{runtime.modelMap.maxParallel} parallel</p>
              <ul>
                {runtime.modelMap.lanes.map((lane) => (
                  <li key={lane.sourceItemId} className="runtime-lane" data-status={lane.status}>
                    <span className="runtime-lane-title">{lane.lane}. {lane.provider}/{lane.model}{lane.effort ? ` · ${lane.effort}` : ""}</span>
                    <span className="runtime-lane-meta">
                      <b>{lane.status}</b>
                      {lane.resultId ? <code title={lane.resultId}>{lane.resultId.slice(0, 23)}…</code> : null}
                      {lane.durationMs !== undefined ? <span>{lane.durationMs} ms</span> : null}
                      {lane.outputTruncated ? <span>truncated</span> : null}
                      {lane.error ? <span>{lane.error}</span> : null}
                    </span>
                    <code className="runtime-lane-source" title={lane.sourceItemId}>{lane.sourceItemId}</code>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {runtime?.synthesis && (
            <section className="runtime-synthesis"><b>Synthesis · <code>{runtime.synthesis.synthesisId}</code></b>
              <p>judge {runtime.synthesis.judge.provider}/{runtime.synthesis.judge.model}{runtime.synthesis.judge.effort ? ` · ${runtime.synthesis.judge.effort}` : ""} · rubric <code title={runtime.synthesis.rubricSha256}>{runtime.synthesis.rubricSha256.slice(0, 12)}…</code></p>
              <p><span className={`runtime-verdict verdict-${runtime.synthesis.verdict}`}>{runtime.synthesis.verdict}</span>{runtime.synthesis.score !== undefined ? ` · ${Math.round(runtime.synthesis.score * 100)}%` : ""} · {runtime.synthesis.sourceResultIds.length} source{runtime.synthesis.sourceResultIds.length === 1 ? "" : "s"}</p>
              <ul>
                {runtime.synthesis.contributions.map((contribution) => (
                  <li key={contribution.resultId}>
                    <code title={contribution.resultId}>{contribution.resultId.slice(0, 23)}…</code>
                    <span>{contribution.summary}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section><b>Authored configuration</b><pre>{JSON.stringify(node.config, null, 2)}</pre></section>
          <section><b>Identity</b><dl><dt>task</dt><dd><code>{projection.taskId}</code></dd>{runtime?.activationId && <><dt>activation</dt><dd><code>{runtime.activationId}</code></dd></>}{runtime?.iterationId && <><dt>iteration</dt><dd><code>{runtime.iterationId}</code></dd></>}</dl></section>
        </>
      )}
    </aside>
  );
}
