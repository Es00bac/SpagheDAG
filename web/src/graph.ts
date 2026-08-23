// Conversion between the contract graph schema and React Flow state,
// plus node defaults and a naive layered layout for templates that
// arrive without usable positions.

import type { Edge, Node } from "@xyflow/react";
import type {
  EdgeChannel,
  EdgeKind,
  Graph,
  GraphEdge,
  GraphNode,
  NodeType,
  RoutingDataType,
} from "./types";
import type { RuntimeEdgeProjection, RuntimeNodeProjection } from "./runtimeGraph";
import type { NodeLegibility } from "./nodeLegibility";

export interface FlowNodeData extends Record<string, unknown> {
  node: GraphNode;
  directMemberCount?: number;
  nestedLoopCount?: number;
  scopeBreadcrumb?: string[];
  legibility?: NodeLegibility;
  runtime?: RuntimeNodeProjection;
}

export type AppNode = Node<FlowNodeData, NodeType>;

export interface FlowEdgeData extends Record<string, unknown> {
  kind: EdgeKind;
  channel: EdgeChannel;
  dataType: RoutingDataType;
  label?: string;
  valid?: boolean;
  reason?: string;
  runtime?: RuntimeEdgeProjection;
}

export type AppEdge = Edge<FlowEdgeData>;

let idCounter = 0;
export function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}${Date.now().toString(36)}${idCounter}`;
}

export const NODE_TYPE_META: Record<
  NodeType,
  { icon: string; color: string; hint: string }
> = {
  input: { icon: "▸", color: "#8b949e", hint: "run entry point" },
  "task-profile": { icon: "◫", color: "#4fc3d7", hint: "live task signals" },
  "provider-state": { icon: "◉", color: "#7ee787", hint: "live quota and load" },
  literal: { icon: "=", color: "#e7a84f", hint: "typed constant" },
  "typed-list": { icon: "[ ]", color: "#44c7b0", hint: "versioned agent work set" },
  "list-update": { icon: "±", color: "#44c7b0", hint: "conditionally add or remove an item" },
  "list-length": { icon: "#", color: "#44c7b0", hint: "count or test an agent work set" },
  "list-select": { icon: "[i]", color: "#44c7b0", hint: "select one stable work item" },
  "list-slice": { icon: "[i:j]", color: "#44c7b0", hint: "take a visible bounded range from a typed list" },
  envelope: { icon: "▣", color: "#8d9bf6", hint: "keyed typed orchestration bundle" },
  "envelope-get": { icon: "⌗", color: "#8d9bf6", hint: "select a keyed envelope entry" },
  "fact-gate": { icon: "ƒ", color: "#e7a84f", hint: "deterministic pass, fail, or unknown assessment" },
  "verdict-router": { icon: "◇", color: "#aa8cf2", hint: "route an explicit assessment verdict" },
  "loop-region": { icon: "⟳", color: "#4fc3d7", hint: "bounded region with named entries and exits" },
  "loop-state": { icon: "z⁻¹", color: "#44c7b0", hint: "typed value carried to the next loop iteration" },
  "loop-next": { icon: "↻", color: "#4fc3d7", hint: "finish this iteration and begin the next" },
  "loop-break": { icon: "↗", color: "#ef7994", hint: "leave an enclosing loop through a named exit" },
  "loop-continue": { icon: "↺", color: "#4fc3d7", hint: "continue an enclosing loop and unwind inner loops" },
  "loop-plan-builder": { icon: "⟳+", color: "#44c7b0", hint: "construct a bounded purpose-specific loop plan" },
  "loop-plan-gate": { icon: "ƒ⟳", color: "#e7a84f", hint: "evaluate one condition carried by the active plan" },
  compare: { icon: "≷", color: "#ef7994", hint: "typed comparison" },
  logic: { icon: "∧", color: "#ef7994", hint: "AND / OR / XOR / NOT" },
  branch: { icon: "◇", color: "#f1cc68", hint: "boolean control branch" },
  switch: { icon: "⑂", color: "#f1cc68", hint: "multi-case control route" },
  monitor: { icon: "⌁", color: "#aa8cf2", hint: "inspect a typed value" },
  "memory-recall": { icon: "◌", color: "#5bd6c2", hint: "query durable project/model evidence" },
  "model-fit": { icon: "FIT", color: "#5bd6c2", hint: "freeze contextual model effectiveness evidence" },
  "model-map": { icon: "MAP", color: "#79c0ff", hint: "bounded read-only lanes over visible candidates" },
  "rubric-examiner": { icon: "◈?", color: "#d69df2", hint: "model-backed typed rubric assessment" },
  "synthesis-judge": { icon: "◈Σ", color: "#d2a8ff", hint: "judge-authored synthesis with cited sources" },
  "model-experiment": { icon: "⇄", color: "#e7a84f", hint: "compare models only when valuable" },
  "memory-write": { icon: "✎", color: "#aa8cf2", hint: "store a durable project memory" },
  reflection: { icon: "✧", color: "#d69df2", hint: "periodic evidence-backed reflection" },
  classify: { icon: "⋔", color: "#bc8cff", hint: "route by class" },
  condition: { icon: "◊", color: "#a09e98", hint: "legacy combined predicate" },
  adaptive: { icon: "✦", color: "#7ee787", hint: "live capability router" },
  model: { icon: "◈", color: "#58a6ff", hint: "LLM call" },
  review: { icon: "✔", color: "#f778ba", hint: "LLM reviewer" },
  fanout: { icon: "⑃", color: "#e3b341", hint: "parallel children" },
  merge: { icon: "⋈", color: "#39c5cf", hint: "concat outputs" },
  output: { icon: "■", color: "#3fb950", hint: "final result" },
};

export function defaultConfig(type: NodeType): GraphNode["config"] {
  switch (type) {
    case "model":
      return {
        runtime: "acp",
        permissionPolicy: "ask",
        effort: "medium",
        role: "",
        timeoutSec: 1800,
      };
    case "review":
      return {
        runtime: "acp",
        permissionPolicy: "ask",
        effort: "medium",
        role: "",
        timeoutSec: 1800,
      };
    case "classify":
      return {
        classes: ["bugfix", "feature"],
        runtime: "acp",
        permissionPolicy: "deny",
      };
    case "condition":
      return {
        condition: { signal: "complexity", operator: "at-least", value: "4" },
      };
    case "provider-state":
      return { providerState: { provider: "codex" } };
    case "literal":
      return { literalType: "number", literalValue: 4 };
    case "typed-list":
      return { typedList: { itemType: "work-item", items: [] } };
    case "list-update":
      return { listUpdate: { itemType: "work-item", operation: "append", match: "deep-equal" } };
    case "list-select":
      return { listSelect: { itemType: "work-item", index: 0, missing: "unknown" } };
    case "list-slice":
      return { listSlice: { itemType: "work-item", start: 0, count: 3 } };
    case "envelope":
      return { envelope: { itemType: "work-item", entries: [] } };
    case "envelope-get":
      return { envelopeGet: { itemType: "work-item", key: "item", missing: "unknown" } };
    case "fact-gate":
      return { factGate: { operator: "equals", expected: true, missing: "unknown", reason: "Evaluate this exact fact." } };
    case "loop-state":
      return { loopState: { valueType: { kind: "list", item: "work-item" }, maxBytes: 1_048_576 } };
    case "loop-region":
      return {
        loop: {
          maxIterations: 8,
          maxElapsedMs: 3_600_000,
          entries: [{ id: "start", label: "Start" }],
          exits: [
            { id: "complete", label: "Complete", kind: "complete" },
            { id: "exhausted", label: "Bounds exhausted", kind: "exhausted" },
            { id: "error", label: "Loop error", kind: "error" },
          ],
          exhaustedExitId: "exhausted",
          errorExitId: "error",
        },
      };
    case "loop-plan-builder":
      return {
        loopPlan: {
          targetLoopId: "",
          entryId: "start",
          purpose: "Handle one situational work set",
          maxIterations: 4,
          maxElapsedMs: 900_000,
          conditions: [{
            protocol: "spaghedag.loop-condition",
            version: 1,
            conditionId: "work-complete",
            label: "Working set is empty",
            operator: "equals",
            expected: 0,
            missing: "unknown",
            reason: "All purpose-specific work items have been handled.",
          }],
        },
      };
    case "loop-plan-gate":
      return { loopPlanGate: { conditionId: "work-complete" } };
    case "compare":
      return { comparison: { operator: "at-least" } };
    case "logic":
      return { logic: { operator: "and" } };
    case "switch":
      return { cases: ["simple", "text-code", "architecture"] };
    case "adaptive":
      return {
        runtime: "acp",
        permissionPolicy: "ask",
        browserMode: "headless",
        strategy: "balanced",
        maxParallel: 2,
        maxWaves: 2,
        independentReview: true,
        modelExperiment: { mode: "auto", stage: "execute", maxCandidates: 2, minValue: 0.62, cooldownHours: 24 },
        timeoutSec: 1800,
      };
    case "memory-recall":
      return { memoryRecall: { scope: "both" } };
    case "model-fit":
      return { modelFit: { scope: "both", stage: "judge" } };
    case "model-map":
      return { modelMap: { stage: "propose", maxCandidates: 4, maxParallel: 2, failurePolicy: "allow-partial" } };
    case "rubric-examiner":
      return {
        runtime: "acp",
        permissionPolicy: "deny",
        timeoutSec: 600,
        rubricExaminer: {
          selection: "least-cost-qualified",
          stage: "judge",
          rubric: "Determine whether the supplied result satisfies its stated purpose using only the connected evidence.",
          passThreshold: 0.8,
          unknownPolicy: "route-unknown",
          minConfidence: 0,
          minSuccessLow: 0,
          maxCandidates: 12,
        },
      };
    case "synthesis-judge":
      return {
        runtime: "acp",
        permissionPolicy: "deny",
        timeoutSec: 600,
        synthesisJudge: {
          selection: "least-cost-qualified",
          rubric: "Determine whether the synthesis faithfully answers the work subject using only the cited model results.",
          instruction: "Synthesize the connected model results into one answer, citing every contributing result.",
          passThreshold: 0.8,
          unknownPolicy: "route-unknown",
          minConfidence: 0,
          minSuccessLow: 0,
          maxCandidates: 12,
        },
      };
    case "model-experiment":
      return { modelExperiment: { mode: "auto", stage: "execute", maxCandidates: 2, minValue: 0.62, cooldownHours: 24 } };
    case "memory-write":
      return { memoryWrite: { scope: "project", kind: "project-note", tags: [], confidence: 0.72 } };
    case "reflection":
      return { reflection: { cadence: "when-due", everyObservations: 8, maxEntries: 4 } };
    case "fanout":
      return { workspaceIsolation: "git-worktree", maxParallel: 2, fanoutFailurePolicy: "collect_all" };
    default:
      return {};
  }
}

export function makeNode(
  type: NodeType,
  position: { x: number; y: number },
): GraphNode {
  return {
    id: nextId("n"),
    type,
    label: type.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" "),
    config: defaultConfig(type),
    position,
    ...(type === "loop-region" ? { size: { width: 600, height: 420 } } : {}),
  };
}

export function toFlowNode(node: GraphNode): AppNode {
  const size = node.type === "loop-region" ? (node.size ?? { width: 600, height: 420 }) : undefined;
  return {
    id: node.id,
    type: node.type,
    position: { ...node.position },
    ...(node.parentLoopId ? { parentId: node.parentLoopId, extent: "parent" as const, expandParent: true } : {}),
    ...(size ? { style: { width: size.width, height: size.height }, zIndex: 0 } : { zIndex: node.parentLoopId ? 2 : 1 }),
    data: { node: { ...node, config: { ...node.config } } },
  };
}

export function toFlowEdge(edge: GraphEdge): AppEdge {
  return {
    id: edge.id,
    source: edge.from,
    target: edge.to,
    ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
    type: "kind",
    data: {
      kind: edge.kind,
      channel: edge.channel ?? "control",
      dataType: edge.dataType ?? (edge.channel === "data" ? "any" : "control"),
      label: edge.label ?? edge.sourceHandle ?? undefined,
    },
  };
}

export function graphToFlow(graph: Graph): { nodes: AppNode[]; edges: AppEdge[] } {
  const nodes = needsLayout(graph.nodes) ? layoutGraph(graph).nodes : graph.nodes;
  return {
    nodes: nodes.map(toFlowNode),
    edges: graph.edges.map(toFlowEdge),
  };
}

export function graphFromFlow(
  nodes: AppNode[],
  edges: AppEdge[],
  meta: Pick<Graph, "id" | "name" | "builtin" | "preset" | "postures" | "languageVersion" | "limits" | "projectId" | "evolutionStatus" | "evolutionExempt" | "sourceGraphId">,
): Graph {
  return {
    id: meta.id,
    name: meta.name,
    ...(meta.languageVersion ? { languageVersion: meta.languageVersion } : {}),
    ...(meta.limits ? { limits: { ...meta.limits } } : {}),
    ...(meta.builtin ? { builtin: true } : {}),
    ...(meta.preset ? { preset: meta.preset } : {}),
    ...(meta.postures ? { postures: meta.postures } : {}),
    ...(meta.projectId ? { projectId: meta.projectId } : {}),
    ...(meta.evolutionStatus ? { evolutionStatus: meta.evolutionStatus } : {}),
    ...(meta.evolutionExempt ? { evolutionExempt: true } : {}),
    ...(meta.sourceGraphId ? { sourceGraphId: meta.sourceGraphId } : {}),
    nodes: nodes.map((n) => {
      const width = n.measured?.width ?? n.data.node.size?.width;
      const height = n.measured?.height ?? n.data.node.size?.height;
      return {
        ...n.data.node,
        id: n.id,
        position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
        ...(n.parentId ? { parentLoopId: n.parentId } : {}),
        ...(n.type === "loop-region" && width && height
          ? { size: { width: Math.round(width), height: Math.round(height) } }
          : {}),
      };
    }),
    edges: edges.map((e) => ({
      id: e.id,
      from: e.source,
      to: e.target,
      kind: e.data?.kind ?? "success",
      channel: e.data?.channel ?? "control",
      dataType: e.data?.dataType ?? (e.data?.channel === "data" ? "any" : "control"),
      ...(e.data?.label ? { label: e.data.label } : {}),
      ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
      ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
    })),
  };
}

function needsLayout(nodes: GraphNode[]): boolean {
  if (nodes.length === 0) return false;
  return nodes.every(
    (n) => !n.position || (n.position.x === 0 && n.position.y === 0),
  );
}

// Full-graph layout used when positions are unusable. Topo-ish BFS over edges.
export function layoutGraph(graph: Graph): Graph {
  const X_GAP = 260;
  const Y_GAP = 130;
  const depth = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const e of graph.edges) {
    const list = adjacency.get(e.from) ?? [];
    list.push(e.to);
    adjacency.set(e.from, list);
  }
  const queue: string[] = [];
  for (const n of graph.nodes) {
    if (n.type === "input") {
      depth.set(n.id, 0);
      queue.push(n.id);
    }
  }
  if (queue.length === 0 && graph.nodes[0]) {
    depth.set(graph.nodes[0].id, 0);
    queue.push(graph.nodes[0].id);
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const d = depth.get(id)!;
    for (const next of adjacency.get(id) ?? []) {
      if ((depth.get(next) ?? -1) < d + 1) {
        if (!depth.has(next)) queue.push(next);
        depth.set(next, Math.max(depth.get(next) ?? 0, d + 1));
      }
    }
  }
  const perLayerCount = new Map<number, number>();
  const laidOut = graph.nodes.map((n) => {
    const d = depth.get(n.id) ?? 0;
    const idx = perLayerCount.get(d) ?? 0;
    perLayerCount.set(d, idx + 1);
    return { ...n, position: { x: d * X_GAP, y: idx * Y_GAP } };
  });
  return { ...graph, nodes: laidOut };
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return slug || `graph-${Date.now().toString(36)}`;
}

// Client-side construction of the Direct quick-run graph:
// input -> single model node -> output, all success edges.
export function buildDirectGraph(
  provider: string,
  model: string,
  effort: string,
): Graph {
  const nodes: GraphNode[] = [
    { id: "in", type: "input", label: "Prompt", config: {}, position: { x: 0, y: 0 } },
    {
      id: "m1",
      type: "model",
      label: `${provider}/${model}`,
      config: {
        provider,
        model,
        runtime: provider === "kimi-api" ? "legacy" : "acp",
        permissionPolicy: "ask",
        ...(effort ? { effort } : {}),
        timeoutSec: 1800,
      },
      position: { x: 260, y: 0 },
    },
    { id: "out", type: "output", label: "Output", config: {}, position: { x: 520, y: 0 } },
  ];
  const edges: GraphEdge[] = [
    { id: "e1", from: "in", to: "m1", kind: "success" },
    { id: "e2", from: "m1", to: "out", kind: "success" },
  ];
  return {
    id: "direct-adhoc",
    name: "Direct (ad-hoc)",
    preset: {
      intent: "direct",
      summary: "Sends the task to exactly one selected model without automatic routing, comparison, verification, or reflection.",
      recommendedFor: "Known-model experiments and quick work where you deliberately want full manual control.",
      cost: "minimal",
      latency: "fast",
      learning: "off",
      stages: ["Selected model", "Result"],
    },
    nodes,
    edges,
  };
}
