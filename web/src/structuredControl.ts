import type { Graph, GraphEdge, GraphNode } from "./types";

export const STRUCTURED_CONTROL_MODE = "structured-control-v1" as const;

export interface StructuredControlDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  loopId?: string;
  relatedNodeIds?: string[];
  relatedEdgeIds?: string[];
  suggestion?: string;
}

export interface StructuredLoopPlan {
  loopId: string;
  parentLoopId?: string;
  depth: number;
  entries: Array<{ entryId: string; label: string; bodyEntryNodeId: string }>;
  exits: Array<{
    exitId: string;
    label: string;
    kind: "complete" | "return" | "needs-operator" | "unsupported" | "exhausted" | "error";
    nextNodeId: string;
  }>;
  exhaustedExitId: string;
  errorExitId?: string;
  maxIterations: number;
  maxElapsedMs?: number;
}

export interface StructuredControlTransfer {
  nodeId: string;
  action: "next" | "break" | "continue";
  targetLoopId: string;
  exitId?: string;
  unwindLoopIds: string[];
}

export interface StructuredControlPlan {
  mode: typeof STRUCTURED_CONTROL_MODE;
  languageVersion: 2;
  entryNodeId: string;
  maxControlSteps: number;
  maxLoopDepth: number;
  loops: StructuredLoopPlan[];
  nodeLoopStacks: Record<string, string[]>;
  transfers: StructuredControlTransfer[];
}

const ACTIONS = new Map<GraphNode["type"], "next" | "break" | "continue">([
  ["loop-next", "next"], ["loop-break", "break"], ["loop-continue", "continue"],
]);
const INTERFACE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const controlEdges = (graph: Graph): GraphEdge[] => graph.edges.filter((edge) => (edge.channel ?? "control") === "control");
const scope = (node: GraphNode): string | undefined => node.parentLoopId || undefined;

/** Browser mirror of the authoritative server structured-control compiler. */
export function compileStructuredControlGraph(graph: Graph): {
  plan?: StructuredControlPlan;
  diagnostics: StructuredControlDiagnostic[];
} {
  const diagnostics: StructuredControlDiagnostic[] = [];
  const nodes = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const loops = graph.nodes.filter((node) => node.type === "loop-region");
  const loopIds = new Set(loops.map((loop) => loop.id));
  const edges = controlEdges(graph);
  const structured = graph.nodes.filter((node) => node.type.startsWith("loop-") || node.type === "fact-gate" || node.type === "verdict-router");
  if (graph.languageVersion !== 2) {
    if (structured.length) diagnostics.push({
      severity: "error", code: "structured-language-version",
      message: "Structured loop and assessment nodes require graph languageVersion 2.",
      relatedNodeIds: structured.map((node) => node.id),
      suggestion: "Upgrade explicitly; legacy cycles are never converted automatically.",
    });
    return { diagnostics };
  }

  const maxControlSteps = graph.limits?.maxControlSteps ?? 10_000;
  const maxLoopDepth = graph.limits?.maxLoopDepth ?? 8;
  if (!Number.isSafeInteger(maxControlSteps) || maxControlSteps < 1 || maxControlSteps > 1_000_000) diagnostics.push({ severity: "error", code: "control-step-limit", message: "maxControlSteps must be an integer from 1 to 1000000." });
  if (!Number.isSafeInteger(maxLoopDepth) || maxLoopDepth < 1 || maxLoopDepth > 16) diagnostics.push({ severity: "error", code: "loop-depth-limit", message: "maxLoopDepth must be an integer from 1 to 16." });

  for (const node of graph.nodes) if (node.parentLoopId && (node.parentLoopId === node.id || !loopIds.has(node.parentLoopId))) diagnostics.push({ severity: "error", code: "loop-parent-invalid", message: `${node.label}: parentLoopId must name another Loop Region.`, nodeId: node.id, loopId: node.parentLoopId });

  const stacks = new Map<string, string[]>();
  const stackFor = (node: GraphNode): string[] => {
    const cached = stacks.get(node.id);
    if (cached) return cached;
    const result: string[] = [];
    const seen = new Set([node.id]);
    let cursor = node.parentLoopId;
    while (cursor) {
      if (seen.has(cursor)) {
        diagnostics.push({ severity: "error", code: "loop-parent-cycle", message: `${node.label}: loop membership contains a cycle.`, nodeId: node.id, loopId: cursor, relatedNodeIds: [...seen, cursor] });
        break;
      }
      seen.add(cursor);
      const parent = nodes.get(cursor);
      if (!parent || parent.type !== "loop-region") break;
      result.unshift(cursor);
      cursor = parent.parentLoopId;
    }
    stacks.set(node.id, result);
    return result;
  };
  for (const node of graph.nodes) {
    const stack = stackFor(node);
    if (stack.length > maxLoopDepth) diagnostics.push({ severity: "error", code: "loop-depth-exceeded", message: `${node.label}: lexical loop depth ${stack.length} exceeds ${maxLoopDepth}.`, nodeId: node.id, relatedNodeIds: stack });
    if (stack.length && node.type === "fanout") diagnostics.push({ severity: "error", code: "loop-fanout-unresolved", message: `${node.label}: parallel lanes cannot yet be unwound from a loop safely.`, nodeId: node.id, relatedNodeIds: stack });
  }

  const transfers: StructuredControlTransfer[] = [];
  const transferEdges = new Set<string>();
  for (const node of graph.nodes) {
    const action = ACTIONS.get(node.type);
    if (!action) continue;
    const outgoing = edges.filter((edge) => edge.from === node.id);
    const edge = outgoing.length === 1 ? outgoing[0] : undefined;
    const target = edge ? nodes.get(edge.to) : undefined;
    const exitId = action === "break" && edge?.targetHandle?.startsWith("exit:") ? edge.targetHandle.slice(5) : undefined;
    if (!edge || target?.type !== "loop-region" || (action === "break" ? !exitId : edge.targetHandle !== action)) {
      diagnostics.push({ severity: "error", code: "loop-transfer-invalid", message: `${node.label}: connect its single ${action} output to an enclosing Loop Region’s visible ${action === "break" ? "named exit" : action} input.`, nodeId: node.id, relatedEdgeIds: outgoing.map((candidate) => candidate.id) });
      continue;
    }
    const stack = stackFor(node);
    const index = stack.indexOf(target.id);
    if (index < 0 || (action === "next" && index !== stack.length - 1)) {
      diagnostics.push({ severity: "error", code: "loop-transfer-target", message: action === "next" ? `${node.label}: Next Iteration must target its nearest loop.` : `${node.label}: ${action} may target only an enclosing loop.`, nodeId: node.id, loopId: target.id, relatedNodeIds: stack });
      continue;
    }
    if (action === "break" && !target.config.loop?.exits.some((candidate) => candidate.id === exitId)) {
      diagnostics.push({ severity: "error", code: "loop-transfer-exit", message: `${node.label}: selected loop exit does not exist.`, nodeId: node.id, loopId: target.id, edgeId: edge.id });
      continue;
    }
    transferEdges.add(edge.id);
    transfers.push({ nodeId: node.id, action, targetLoopId: target.id, ...(exitId ? { exitId } : {}), unwindLoopIds: stack.slice(index + (action === "break" ? 0 : 1)).reverse() });
  }

  const plans: StructuredLoopPlan[] = [];
  for (const loop of loops) {
    const config = loop.config.loop;
    const entryIds = new Set(config?.entries.map((entry) => entry.id) ?? []);
    const exitIds = new Set(config?.exits.map((exit) => exit.id) ?? []);
    const valid = Boolean(config
      && Number.isSafeInteger(config.maxIterations) && config.maxIterations >= 1 && config.maxIterations <= 100_000
      && (config.maxElapsedMs === undefined || (Number.isSafeInteger(config.maxElapsedMs) && config.maxElapsedMs >= 1 && config.maxElapsedMs <= 2_592_000_000))
      && config.entries.length >= 1 && config.entries.length <= 16 && entryIds.size === config.entries.length
      && config.entries.every((entry) => INTERFACE_ID.test(entry.id) && entry.label.trim() && entry.label.length <= 120)
      && config.exits.length >= 1 && config.exits.length <= 16 && exitIds.size === config.exits.length
      && config.exits.every((exit) => INTERFACE_ID.test(exit.id) && exit.label.trim() && exit.label.length <= 120)
      && exitIds.has(config.exhaustedExitId) && config.exits.find((exit) => exit.id === config.exhaustedExitId)?.kind === "exhausted"
      && (config.errorExitId === undefined || (exitIds.has(config.errorExitId) && config.exits.find((exit) => exit.id === config.errorExitId)?.kind === "error")));
    if (!config || !valid) {
      diagnostics.push({ severity: "error", code: "loop-bounds-invalid", message: `${loop.label}: configure finite bounds, uniquely named entries/exits, and an exhausted exit.`, nodeId: loop.id, loopId: loop.id });
      continue;
    }
    const outgoing = edges.filter((edge) => edge.from === loop.id && !transferEdges.has(edge.id));
    const entries = config.entries.map((entry) => ({ entry, edges: outgoing.filter((edge) => edge.sourceHandle === `body:${entry.id}`) }));
    const exits = config.exits.map((exit) => ({ exit, edges: outgoing.filter((edge) => edge.sourceHandle === `exit:${exit.id}`) }));
    const expected = new Set([...config.entries.map((entry) => `body:${entry.id}`), ...config.exits.map((exit) => `exit:${exit.id}`)]);
    if (entries.some((item) => item.edges.length !== 1) || exits.some((item) => item.edges.length !== 1) || outgoing.some((edge) => !expected.has(edge.sourceHandle ?? ""))) {
      diagnostics.push({ severity: "error", code: "loop-routes-invalid", message: `${loop.label}: every named entry needs one body route and every named exit needs one parent route.`, nodeId: loop.id, loopId: loop.id, relatedEdgeIds: outgoing.map((edge) => edge.id) });
      continue;
    }
    for (const item of entries) if (nodes.get(item.edges[0]!.to)?.parentLoopId !== loop.id) diagnostics.push({ severity: "error", code: "loop-body-scope", message: `${loop.label}: entry “${item.entry.label}” must begin at a direct member.`, nodeId: loop.id, edgeId: item.edges[0]!.id, loopId: loop.id });
    for (const item of exits) {
      const target = nodes.get(item.edges[0]!.to);
      if (target && scope(target) !== scope(loop)) diagnostics.push({ severity: "error", code: "loop-exit-scope", message: `${loop.label}: exit “${item.exit.label}” must resume in the parent scope.`, nodeId: loop.id, edgeId: item.edges[0]!.id, loopId: loop.id });
    }
    plans.push({
      loopId: loop.id,
      ...(loop.parentLoopId ? { parentLoopId: loop.parentLoopId } : {}),
      depth: stackFor(loop).length + 1,
      entries: entries.map((item) => ({ entryId: item.entry.id, label: item.entry.label, bodyEntryNodeId: item.edges[0]!.to })),
      exits: exits.map((item) => ({ exitId: item.exit.id, label: item.exit.label, kind: item.exit.kind, nextNodeId: item.edges[0]!.to })),
      exhaustedExitId: config.exhaustedExitId,
      ...(config.errorExitId ? { errorExitId: config.errorExitId } : {}),
      maxIterations: config.maxIterations,
      ...(config.maxElapsedMs !== undefined ? { maxElapsedMs: config.maxElapsedMs } : {}),
    });
  }

  for (const edge of edges) {
    if (transferEdges.has(edge.id)) continue;
    const source = nodes.get(edge.from);
    const target = nodes.get(edge.to);
    if (!source || !target) continue;
    if (target.type === "loop-region") {
      const entryId = edge.targetHandle?.startsWith("enter:") ? edge.targetHandle.slice(6) : undefined;
      if (!entryId || !target.config.loop?.entries.some((entry) => entry.id === entryId) || scope(source) !== scope(target)) diagnostics.push({ severity: "error", code: "loop-entry-invalid", message: `${target.label}: use a visible named entry from its parent scope.`, edgeId: edge.id, loopId: target.id });
    } else if (source.type !== "loop-region" && scope(source) !== scope(target)) diagnostics.push({ severity: "error", code: "loop-boundary-crossing", message: `Control edge ${edge.id} crosses a loop boundary without an explicit region/control port.`, edgeId: edge.id, relatedNodeIds: [source.id, target.id] });
  }

  const adjacency = new Map<string, string[]>();
  for (const edge of edges) if (!transferEdges.has(edge.id)) adjacency.set(edge.from, [...(adjacency.get(edge.from) ?? []), edge.to]);
  const active = new Set<string>();
  const done = new Set<string>();
  const path: string[] = [];
  const visit = (id: string): void => {
    if (active.has(id)) {
      diagnostics.push({ severity: "error", code: "unstructured-control-cycle", message: "Language-v2 cycles must use Loop Region and explicit loop-control nodes.", nodeId: id, relatedNodeIds: [...path, id] });
      return;
    }
    if (done.has(id)) return;
    active.add(id); path.push(id);
    for (const next of adjacency.get(id) ?? []) visit(next);
    path.pop(); active.delete(id); done.add(id);
  };
  for (const node of graph.nodes) visit(node.id);

  for (const edge of graph.edges.filter((item) => (item.channel ?? "control") === "data")) {
    const source = nodes.get(edge.from); const target = nodes.get(edge.to);
    const explicitPlanInput = source && target && target.type === "loop-region" && edge.targetHandle === "plan" && scope(source) === scope(target);
    const activePlanOutput = source && target && source.type === "loop-region" && edge.sourceHandle === "activePlan" && target.parentLoopId === source.id;
    const stateOwner = target?.type === "loop-state" && target.parentLoopId ? nodes.get(target.parentLoopId) : undefined;
    const activationInitial = source && target?.type === "loop-state" && edge.targetHandle === "initial" && stateOwner?.type === "loop-region" && scope(source) === scope(stateOwner);
    if (source && target && !explicitPlanInput && !activePlanOutput && !activationInitial && stackFor(source).join("/") !== stackFor(target).join("/")) diagnostics.push({ severity: "error", code: "loop-data-boundary", message: `Typed data edge ${edge.id} crosses a loop boundary without a snapshot/collector.`, edgeId: edge.id, relatedNodeIds: [source.id, target.id] });
  }
  const input = graph.nodes.find((node) => node.type === "input");
  if (!input || input.parentLoopId) diagnostics.push({ severity: "error", code: "structured-entry-invalid", message: "Language-v2 needs one root-scope Input node.", nodeId: input?.id });
  if (!input || diagnostics.some((item) => item.severity === "error")) return { diagnostics };
  return {
    plan: {
      mode: STRUCTURED_CONTROL_MODE, languageVersion: 2, entryNodeId: input.id,
      maxControlSteps, maxLoopDepth,
      loops: plans.sort((a, b) => a.depth - b.depth || a.loopId.localeCompare(b.loopId)),
      nodeLoopStacks: Object.fromEntries(graph.nodes.map((node) => [node.id, stackFor(node)])),
      transfers: transfers.sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    },
    diagnostics,
  };
}
