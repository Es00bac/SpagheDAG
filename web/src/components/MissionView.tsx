import type { Graph, GraphNode } from "../types";

/**
 * Mission-card rendering of a preset flow: one card per declared preset stage,
 * left to right, with routing plumbing folded away. The typed graph stays the
 * executable and audited truth; this view only regroups what the preset
 * already declares in stageNodeIds, so it can never disagree with the wiring.
 */

const PLUMBING_TYPES = new Set<GraphNode["type"]>([
  "typed-list", "list-length", "list-select", "list-slice", "list-update",
  "loop-state", "loop-next", "loop-break", "loop-region", "fact-gate",
  "verdict-router", "condition", "merge", "literal", "task-profile",
]);

export type MissionFamily = "io" | "lanes" | "judge" | "execute" | "memory" | "control";

export interface MissionStage {
  title: string;
  family: MissionFamily;
  /** Human labels of the semantic (non-plumbing) member nodes, in graph order. */
  members: string[];
  /** True when every member is plumbing: rendered as a slim checkpoint, not a card. */
  checkpoint: boolean;
  loop?: { loopId: string; maxIterations?: number };
}

function familyOf(nodes: GraphNode[]): MissionFamily {
  if (nodes.some((node) => node.type === "model-map" && node.config.modelMap?.stage === "execute")) return "execute";
  if (nodes.some((node) => node.type === "adaptive")) return "execute";
  if (nodes.some((node) => node.type === "synthesis-judge" || node.type === "rubric-examiner")) return "judge";
  if (nodes.some((node) => node.type === "model-map" || node.type === "model" || node.type === "review")) return "lanes";
  if (nodes.some((node) => node.type === "memory-recall" || node.type === "reflection" || node.type === "memory-write" || node.type === "model-fit" || node.type === "model-experiment")) return "memory";
  if (nodes.some((node) => node.type === "input" || node.type === "output")) return "io";
  return "control";
}

export function deriveMissionStages(graph: Graph): MissionStage[] | undefined {
  const stageNodeIds = graph.preset?.stageNodeIds;
  const titles = graph.preset?.stages;
  if (!stageNodeIds || stageNodeIds.length === 0 || !titles || titles.length !== stageNodeIds.length) return undefined;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return stageNodeIds.map((ids, index) => {
    const nodes = ids.map((id) => byId.get(id)).filter((node): node is GraphNode => Boolean(node));
    const semantic = nodes.filter((node) => !PLUMBING_TYPES.has(node.type));
    const loopIds = [...new Set(nodes.map((node) => node.parentLoopId).filter((id): id is string => Boolean(id)))];
    const loopId = loopIds.length === 1 ? loopIds[0] : undefined;
    const loopNode = loopId ? byId.get(loopId) : undefined;
    return {
      title: titles[index] ?? `Stage ${index + 1}`,
      family: familyOf(semantic.length > 0 ? semantic : nodes),
      members: semantic.map((node) => node.label),
      checkpoint: semantic.length === 0,
      ...(loopId ? { loop: { loopId, maxIterations: loopNode?.config.loop?.maxIterations } } : {}),
    };
  });
}

const FAMILY_LABELS: Record<MissionFamily, string> = {
  io: "task",
  lanes: "deliberate",
  judge: "judge",
  execute: "execute",
  memory: "memory",
  control: "control",
};

export function MissionView({ graph, pendingKnobPatches = [] }: {
  graph: Graph;
  pendingKnobPatches?: Array<{ nodeId: string; config: Record<string, unknown> }>;
}) {
  const stages = deriveMissionStages(graph);
  if (!stages) return null;
  return (
    <div className="mission-view" aria-label={`Mission view of ${graph.name}`}>
      {graph.preset?.summary && <p className="mission-summary">{graph.preset.summary}</p>}
      <div className="mission-rail">
        {stages.map((stage, index) => {
          const nodeIds = new Set(graph.preset?.stageNodeIds?.[index] ?? []);
          const stagePatches = pendingKnobPatches.filter((patch) => nodeIds.has(patch.nodeId));
          return (
          <div className="mission-step" key={`${index}-${stage.title}`}>
            {index > 0 && <span className="mission-arrow" aria-hidden="true">→</span>}
            {stage.checkpoint ? (
              <div className={`mission-checkpoint mission-family-${stage.family}`} title={stage.title}>
                <span>{stage.title}</span>
              </div>
            ) : (
              <section className={`mission-card mission-family-${stage.family}`}>
                <header>
                  <em>{FAMILY_LABELS[stage.family]}</em>
                  <strong>{stage.title}</strong>
                </header>
                <ul>
                  {stage.members.map((label) => <li key={label}>{label}</li>)}
                </ul>
                {stagePatches.length > 0 && (
                  <div className="mission-tuning-diffs" aria-label="Pending tuning changes">
                    {stagePatches.flatMap((patch) => Object.entries(patch.config).map(([key, value]) => (
                      <code className="flow-diff-chip" key={`${patch.nodeId}:${key}`}>{key} → {JSON.stringify(value)}</code>
                    )))}
                  </div>
                )}
                {stage.loop && (
                  <footer className="mission-loop" title={`Runs inside ${stage.loop.loopId}`}>
                    <span>Loop</span>
                    <b>{stage.loop.maxIterations ? `up to ${stage.loop.maxIterations}×` : "bounded"}</b>
                  </footer>
                )}
              </section>
            )}
          </div>
          );
        })}
      </div>
    </div>
  );
}
