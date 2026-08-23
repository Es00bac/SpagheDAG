import type { RuntimeGraphProjection } from "../runtimeGraph";

function loopName(projection: RuntimeGraphProjection, loopId: string): string {
  return projection.graph.nodes.find((node) => node.id === loopId)?.label ?? loopId;
}

export function RuntimePathPanel({ projection, selectedNodeId, onSelect }: { projection: RuntimeGraphProjection; selectedNodeId?: string | null; onSelect: (nodeId: string) => void }) {
  const recent = projection.path.slice(-40).reverse();
  const latestStates = Object.values(projection.loopStates)
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, 3);
  const selectedRecovery = selectedNodeId ? projection.recoveryByNodeId[selectedNodeId] : undefined;
  return (
    <aside className="runtime-flow-path" aria-label="Live execution path">
      <header><span>LIVE PATH</span><small>{projection.activeNodeIds.length} active</small></header>
      <div className="runtime-flow-task"><b>{projection.graph.name}</b><code>{projection.taskId}</code></div>
      {projection.activeLoopStack.length > 0 && (
        <div className="runtime-loop-breadcrumb" aria-label="Active loop stack">
          <strong>ACTIVE LOOP BREADCRUMB</strong>
          {projection.activeLoopStack.map((frame) => <button type="button" key={frame.iterationId} data-runtime-path-node-id={frame.loopId} aria-current={selectedNodeId === frame.loopId ? "true" : undefined} onClick={() => onSelect(frame.loopId)}>
            <span>⟳ {loopName(projection, frame.loopId)} <b>iteration {frame.iteration}</b></span>
            <code>{frame.iterationId}</code>
          </button>)}
        </div>
      )}
      <section className="runtime-comprehension-overview" aria-label="Latest loop evidence">
        <div><strong>LAST TRANSFER</strong>{projection.lastLoopTransfer ? <button type="button" data-runtime-path-node-id={projection.lastLoopTransfer.sourceNodeId} onClick={() => onSelect(projection.lastLoopTransfer!.sourceNodeId)}><b>{projection.lastLoopTransfer.action} → {loopName(projection, projection.lastLoopTransfer.targetLoopId)}</b><small>{projection.lastLoopTransfer.reason ?? "reason unavailable in event"}{projection.lastLoopTransfer.unwindLoopIds.length ? ` · unwind ${projection.lastLoopTransfer.unwindLoopIds.map((id) => loopName(projection, id)).join(" → ")}` : ""}</small></button> : <p>Unavailable — no named transfer event yet.</p>}</div>
        <div><strong>COMMITTED STATE</strong>{latestStates.length ? latestStates.map((state) => <button type="button" key={state.nodeId} data-runtime-path-node-id={state.nodeId} onClick={() => onSelect(state.nodeId)}><b>{projection.graph.nodes.find((node) => node.id === state.nodeId)?.label ?? state.nodeId}</b><small>{state.phase} · {state.valueAvailability === "available" ? "value visible" : "value unavailable"} · <code title={state.valueSha256}>{state.valueId.slice(0, 20)}…</code></small></button>) : <p>Unavailable — no committed Loop State event yet.</p>}</div>
        {selectedRecovery ? <div className="runtime-outline-recovery" data-classification={selectedRecovery.classification}><strong>SELECTED RECOVERY CLASS</strong><p>{selectedRecovery.classification === "pure-host-recoverable" ? "Pure-host recovery class" : selectedRecovery.classification === "effectful-needs-operator" ? "Effectful · needs operator" : "Unknown"} · exact checkpoint unavailable</p></div> : null}
      </section>
      <div className="runtime-path-list">
        {recent.length === 0 ? <p>No runtime event has reached a graph node yet.</p> : recent.map((entry) => (
          <button type="button" key={entry.id} data-runtime-path-node-id={entry.nodeId} aria-current={selectedNodeId === entry.nodeId ? "true" : undefined} aria-controls="runtime-live-node-inspector" onClick={() => onSelect(entry.nodeId)}>
            <i data-kind={entry.kind} />
            <span><b>{entry.label}</b><small>{entry.nodeId}{entry.detail ? ` · ${entry.detail}` : ""}</small></span>
          </button>
        ))}
      </div>
      <p className="runtime-flow-truth">Only durable, explicit events light routes. The canvas never guesses an invisible decision.</p>
    </aside>
  );
}
