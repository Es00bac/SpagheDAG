import type { Graph, WorkflowIntent } from "../types";

const INTENT_LABELS: Record<WorkflowIntent, string> = {
  adaptive: "Adaptive",
  balanced: "Balanced",
  deliberation: "Deliberation",
  confidence: "Confidence",
  throughput: "Throughput",
  resilience: "Resilience",
  direct: "Direct",
};

function title(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function workflowStageNodeIds(graph: Graph, stageIndex: number): string[] {
  const known = new Set(graph.nodes.map((node) => node.id));
  return [...new Set(graph.preset?.stageNodeIds?.[stageIndex] ?? [])].filter((id) => known.has(id));
}

export function WorkflowBrief({
  graph,
  variant = "card",
  activeStage,
  onFocusStage,
}: {
  graph: Graph;
  variant?: "card" | "strip" | "context";
  activeStage?: number;
  onFocusStage?: (stageIndex: number) => void;
}) {
  const policy = graph.preset;
  if (!policy) return null;
  return (
    <section className={`workflow-brief workflow-brief-${variant} workflow-intent-${policy.intent}${activeStage === undefined ? "" : " is-stage-focused"}`}>
      <div className="workflow-brief-heading">
        <span className="workflow-intent-badge">{INTENT_LABELS[policy.intent]}</span>
        {variant !== "strip" && <strong>{graph.name}</strong>}
        <div className="workflow-policy-metrics">
          <span><b>{title(policy.cost)}</b> usage</span>
          <span><b>{title(policy.latency)}</b> pace</span>
          <span><b>{title(policy.learning)}</b> learning</span>
        </div>
      </div>
      <p>{policy.summary}</p>
      {variant !== "strip" && (
        <>
          <div className="workflow-recommendation"><span>Best for</span>{policy.recommendedFor}</div>
          <div className="workflow-stage-preview" aria-label="Workflow stages">
            {policy.stages.map((stage, index) => {
              const focusable = workflowStageNodeIds(graph, index).length > 0 && onFocusStage;
              return focusable ? (
                <button
                  type="button"
                  key={`${stage}-${index}`}
                  className={activeStage === index ? "active" : ""}
                  aria-label={`Focus stage ${index + 1}: ${stage}`}
                  aria-pressed={activeStage === index}
                  onClick={() => onFocusStage?.(index)}
                >
                  <i>{index + 1}</i>{stage}<b aria-hidden="true">⌖</b>
                </button>
              ) : <span key={`${stage}-${index}`}><i>{index + 1}</i>{stage}</span>;
            })}
          </div>
        </>
      )}
    </section>
  );
}

export function WorkflowGallery({
  graphs,
  activeId,
  onSelect,
  onClose,
}: {
  graphs: Graph[];
  activeId?: string;
  onSelect: (graph: Graph) => void;
  onClose: () => void;
}) {
  return (
    <section className="workflow-gallery">
      <header>
        <div>
          <strong>Choose an orchestration policy</strong>
          <span>Each preset changes comparison spend, parallelism, verification, and learning cadence.</span>
        </div>
        <button type="button" onClick={onClose} aria-label="Close preset chooser">×</button>
      </header>
      <div className="workflow-gallery-track">
        {graphs.map((graph) => {
          const policy = graph.preset;
          return (
            <button
              type="button"
              key={graph.id}
              className={`workflow-gallery-card${activeId === graph.id ? " active" : ""}${policy ? ` workflow-intent-${policy.intent}` : ""}`}
              onClick={() => onSelect(graph)}
            >
              <span className="workflow-gallery-card-head">
                <strong>{graph.name}</strong>
                {policy && <i>{INTENT_LABELS[policy.intent]}</i>}
              </span>
              <span className="workflow-gallery-summary">{policy?.summary ?? "Custom routing graph"}</span>
              {policy && (
                <span className="workflow-gallery-meta">
                  <b>{title(policy.cost)} usage</b>
                  <b>{title(policy.latency)} pace</b>
                  <b>{title(policy.learning)} learning</b>
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
