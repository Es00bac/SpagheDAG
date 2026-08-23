import type { Graph, GraphEdge, GraphNode } from "./types.js";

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
  /** Immutable lexical stack, outermost first, for every persisted node. */
  nodeLoopStacks: Record<string, string[]>;
  transfers: StructuredControlTransfer[];
}

export interface StructuredControlCompilation {
  plan?: StructuredControlPlan;
  diagnostics: StructuredControlDiagnostic[];
}

const LOOP_ACTIONS = new Map<GraphNode["type"], "next" | "break" | "continue">([
  ["loop-next", "next"],
  ["loop-break", "break"],
  ["loop-continue", "continue"],
]);

const DEFAULT_MAX_CONTROL_STEPS = 10_000;
const DEFAULT_MAX_LOOP_DEPTH = 8;
const MAX_CONTROL_STEPS = 1_000_000;
const MAX_LOOP_DEPTH = 16;
const MAX_LOOP_ITERATIONS = 100_000;
const MAX_LOOP_ELAPSED_MS = 30 * 24 * 60 * 60 * 1_000;
const LOOP_INTERFACE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_LOOP_INTERFACE_PORTS = 16;
const CONTROL_VALUE_PRODUCER_TYPES = new Set<GraphNode["type"]>([
  "model",
  "review",
  "model-map",
  "rubric-examiner",
  "synthesis-judge",
]);

function isExactPrefix(left: readonly string[], right: readonly string[]): boolean {
  return left.length <= right.length && left.every((value, index) => value === right[index]);
}

function controlEdges(graph: Graph): GraphEdge[] {
  return graph.edges.filter((edge) => (edge.channel ?? "control") === "control");
}

function parentScope(node: GraphNode): string | undefined {
  return node.parentLoopId || undefined;
}

function exactlyOne<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

function actionFor(node: GraphNode): "next" | "break" | "continue" | undefined {
  return LOOP_ACTIONS.get(node.type);
}

/**
 * Compile language-v2 control flow into explicit lexical loop regions.
 *
 * Repetition is represented only by loop action -> ancestor loop edges. After
 * those transfer edges are removed, the remaining control graph must be a DAG.
 * This gives the runtime a bounded, inspectable control stack without turning
 * the agent-orchestration language into an arbitrary goto machine.
 */
export function compileStructuredControlGraph(graph: Graph): StructuredControlCompilation {
  const diagnostics: StructuredControlDiagnostic[] = [];
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const loops = graph.nodes.filter((node) => node.type === "loop-region");
  const loopIds = new Set(loops.map((loop) => loop.id));
  const edges = controlEdges(graph);

  if (graph.languageVersion !== 2) {
    const structured = graph.nodes.filter((node) => node.type.startsWith("loop-") || node.type === "fact-gate" || node.type === "verdict-router");
    if (structured.length > 0) {
      diagnostics.push({
        severity: "error",
        code: "structured-language-version",
        message: "Structured loop and assessment nodes require graph languageVersion 2.",
        relatedNodeIds: structured.map((node) => node.id),
        suggestion: "Upgrade the graph to languageVersion 2; legacy cycles are never converted automatically.",
      });
    }
    return { diagnostics };
  }

  const maxControlSteps = graph.limits?.maxControlSteps ?? DEFAULT_MAX_CONTROL_STEPS;
  const maxLoopDepth = graph.limits?.maxLoopDepth ?? DEFAULT_MAX_LOOP_DEPTH;
  if (!Number.isSafeInteger(maxControlSteps) || maxControlSteps < 1 || maxControlSteps > MAX_CONTROL_STEPS) {
    diagnostics.push({
      severity: "error",
      code: "control-step-limit",
      message: `maxControlSteps must be an integer from 1 to ${MAX_CONTROL_STEPS}.`,
      suggestion: "Use a finite global bound that includes every nested iteration and ordinary stage.",
    });
  }
  if (!Number.isSafeInteger(maxLoopDepth) || maxLoopDepth < 1 || maxLoopDepth > MAX_LOOP_DEPTH) {
    diagnostics.push({
      severity: "error",
      code: "loop-depth-limit",
      message: `maxLoopDepth must be an integer from 1 to ${MAX_LOOP_DEPTH}.`,
    });
  }

  for (const node of graph.nodes) {
    if (!node.parentLoopId) continue;
    if (node.parentLoopId === node.id || !loopIds.has(node.parentLoopId)) {
      diagnostics.push({
        severity: "error",
        code: "loop-parent-invalid",
        message: `${node.label}: parentLoopId must name another Loop Region.`,
        nodeId: node.id,
        loopId: node.parentLoopId,
      });
    }
  }

  const stackCache = new Map<string, string[]>();
  const stackFor = (node: GraphNode): string[] => {
    const cached = stackCache.get(node.id);
    if (cached) return cached;
    const stack: string[] = [];
    const seen = new Set<string>([node.id]);
    let cursor = node.parentLoopId;
    while (cursor) {
      if (seen.has(cursor)) {
        diagnostics.push({
          severity: "error",
          code: "loop-parent-cycle",
          message: `${node.label}: loop membership contains a cycle.`,
          nodeId: node.id,
          loopId: cursor,
          relatedNodeIds: [...seen, cursor],
        });
        break;
      }
      seen.add(cursor);
      const parent = nodeById.get(cursor);
      if (!parent || parent.type !== "loop-region") break;
      stack.unshift(cursor);
      cursor = parent.parentLoopId;
    }
    stackCache.set(node.id, stack);
    return stack;
  };
  for (const node of graph.nodes) {
    const stack = stackFor(node);
    if (stack.length > maxLoopDepth) {
      diagnostics.push({
        severity: "error",
        code: "loop-depth-exceeded",
        message: `${node.label}: lexical loop depth ${stack.length} exceeds the graph limit ${maxLoopDepth}.`,
        nodeId: node.id,
        relatedNodeIds: stack,
      });
    }
    if (stack.length > 0 && node.type === "fanout") {
      diagnostics.push({
        severity: "error",
        code: "loop-fanout-unresolved",
        message: `${node.label}: v2 cannot yet unwind a loop while parallel side-effect lanes are unresolved.`,
        nodeId: node.id,
        relatedNodeIds: stack,
        suggestion: "Place fan-out outside the loop for now, or wait for the activation-aware fan-out/join scheduler.",
      });
    }
  }

  const transfers: StructuredControlTransfer[] = [];
  const transferEdgeIds = new Set<string>();
  for (const node of graph.nodes) {
    const action = actionFor(node);
    if (!action) continue;
    const outgoing = edges.filter((edge) => edge.from === node.id);
    const edge = exactlyOne(outgoing);
    const expectedHandle = action;
    const target = edge ? nodeById.get(edge.to) : undefined;
    const exitId = action === "break" && edge?.targetHandle?.startsWith("exit:")
      ? edge.targetHandle.slice("exit:".length)
      : undefined;
    const targetHandleMatches = action === "break"
      ? Boolean(exitId)
      : edge?.targetHandle === expectedHandle;
    if (!edge || target?.type !== "loop-region" || !targetHandleMatches) {
      diagnostics.push({
        severity: "error",
        code: "loop-transfer-invalid",
        message: `${node.label}: connect its single ${action} output directly to an enclosing Loop Region’s ${action === "break" ? "named exit" : expectedHandle} input.`,
        nodeId: node.id,
        relatedEdgeIds: outgoing.map((candidate) => candidate.id),
      });
      continue;
    }
    const stack = stackFor(node);
    const targetIndex = stack.indexOf(target.id);
    const nearestIndex = stack.length - 1;
    if (targetIndex < 0 || (action === "next" && targetIndex !== nearestIndex)) {
      diagnostics.push({
        severity: "error",
        code: "loop-transfer-target",
        message: action === "next"
          ? `${node.label}: Next Iteration must target its nearest enclosing Loop Region.`
          : `${node.label}: ${action} may target only an enclosing Loop Region.`,
        nodeId: node.id,
        loopId: target.id,
        relatedNodeIds: stack,
      });
      continue;
    }
    if (action === "break" && !target.config.loop?.exits.some((candidate) => candidate.id === exitId)) {
      diagnostics.push({
        severity: "error",
        code: "loop-transfer-exit",
        message: `${node.label}: selected loop exit does not exist on ${target.label}.`,
        nodeId: node.id,
        loopId: target.id,
        edgeId: edge.id,
      });
      continue;
    }
    transferEdgeIds.add(edge.id);
    transfers.push({
      nodeId: node.id,
      action,
      targetLoopId: target.id,
      ...(exitId ? { exitId } : {}),
      unwindLoopIds: stack.slice(targetIndex + (action === "continue" || action === "next" ? 1 : 0)).reverse(),
    });
  }

  const loopPlans: StructuredLoopPlan[] = [];
  for (const loop of loops) {
    const config = loop.config.loop;
    const entryIds = new Set(config?.entries.map((entry) => entry.id) ?? []);
    const exitIds = new Set(config?.exits.map((exit) => exit.id) ?? []);
    const interfaceValid = Boolean(config
      && config.entries.length >= 1
      && config.entries.length <= MAX_LOOP_INTERFACE_PORTS
      && entryIds.size === config.entries.length
      && config.entries.every((entry) => LOOP_INTERFACE_ID.test(entry.id) && entry.label.trim().length > 0 && entry.label.length <= 120)
      && config.exits.length >= 1
      && config.exits.length <= MAX_LOOP_INTERFACE_PORTS
      && exitIds.size === config.exits.length
      && config.exits.every((exit) => LOOP_INTERFACE_ID.test(exit.id) && exit.label.trim().length > 0 && exit.label.length <= 120)
      && exitIds.has(config.exhaustedExitId)
      && config.exits.find((exit) => exit.id === config.exhaustedExitId)?.kind === "exhausted"
      && (config.errorExitId === undefined
        || (exitIds.has(config.errorExitId)
          && config.exits.find((exit) => exit.id === config.errorExitId)?.kind === "error")));
    if (!config
      || !Number.isSafeInteger(config.maxIterations)
      || config.maxIterations < 1
      || config.maxIterations > MAX_LOOP_ITERATIONS
      || !interfaceValid
      || (config.maxElapsedMs !== undefined
        && (!Number.isSafeInteger(config.maxElapsedMs) || config.maxElapsedMs < 1 || config.maxElapsedMs > MAX_LOOP_ELAPSED_MS))) {
      diagnostics.push({
        severity: "error",
        code: "loop-bounds-invalid",
        message: `${loop.label}: configure finite bounds, 1–${MAX_LOOP_INTERFACE_PORTS} uniquely named entries/exits, an exhausted exit, and an optional error exit.`,
        nodeId: loop.id,
        loopId: loop.id,
      });
      continue;
    }
    const outgoing = edges.filter((edge) => edge.from === loop.id && !transferEdgeIds.has(edge.id));
    const entryRoutes = config.entries.map((entry) => ({
      entry,
      edge: exactlyOne(outgoing.filter((edge) => edge.sourceHandle === `body:${entry.id}`)),
    }));
    const exitRoutes = config.exits.map((exit) => ({
      exit,
      edge: exactlyOne(outgoing.filter((edge) => edge.sourceHandle === `exit:${exit.id}`)),
    }));
    const expectedHandles = new Set([
      ...config.entries.map((entry) => `body:${entry.id}`),
      ...config.exits.map((exit) => `exit:${exit.id}`),
    ]);
    if (entryRoutes.some((route) => !route.edge)
      || exitRoutes.some((route) => !route.edge)
      || outgoing.some((edge) => !expectedHandles.has(edge.sourceHandle ?? ""))) {
      diagnostics.push({
        severity: "error",
        code: "loop-routes-invalid",
        message: `${loop.label}: every named entry needs one body route and every named exit needs one parent-scope route.`,
        nodeId: loop.id,
        loopId: loop.id,
        relatedEdgeIds: outgoing.map((edge) => edge.id),
      });
      continue;
    }
    for (const route of entryRoutes) {
      const target = route.edge ? nodeById.get(route.edge.to) : undefined;
      if (route.edge && target?.parentLoopId !== loop.id) {
        diagnostics.push({
          severity: "error",
          code: "loop-body-scope",
          message: `${loop.label}: entry “${route.entry.label}” must begin at a direct member of this loop region.`,
          nodeId: loop.id,
          loopId: loop.id,
          edgeId: route.edge.id,
        });
      }
    }
    for (const route of exitRoutes) {
      const target = route.edge ? nodeById.get(route.edge.to) : undefined;
      if (route.edge && target && parentScope(target) !== parentScope(loop)) {
        diagnostics.push({
          severity: "error",
          code: "loop-exit-scope",
          message: `${loop.label}: exit “${route.exit.label}” must resume in the loop’s parent scope.`,
          nodeId: loop.id,
          loopId: loop.id,
          edgeId: route.edge.id,
        });
      }
    }
    if (entryRoutes.every((route) => route.edge) && exitRoutes.every((route) => route.edge)) {
      loopPlans.push({
        loopId: loop.id,
        ...(loop.parentLoopId ? { parentLoopId: loop.parentLoopId } : {}),
        depth: stackFor(loop).length + 1,
        entries: entryRoutes.map((route) => ({
          entryId: route.entry.id,
          label: route.entry.label,
          bodyEntryNodeId: route.edge!.to,
        })),
        exits: exitRoutes.map((route) => ({
          exitId: route.exit.id,
          label: route.exit.label,
          kind: route.exit.kind,
          nextNodeId: route.edge!.to,
        })),
        exhaustedExitId: config.exhaustedExitId,
        ...(config.errorExitId ? { errorExitId: config.errorExitId } : {}),
        maxIterations: config.maxIterations,
        ...(config.maxElapsedMs !== undefined ? { maxElapsedMs: config.maxElapsedMs } : {}),
      });
    }
  }

  for (const edge of edges) {
    if (transferEdgeIds.has(edge.id)) continue;
    const source = nodeById.get(edge.from);
    const target = nodeById.get(edge.to);
    if (!source || !target) continue;
    if (target.type === "loop-region") {
      const entryId = edge.targetHandle?.startsWith("enter:")
        ? edge.targetHandle.slice("enter:".length)
        : undefined;
      if (!entryId
        || !target.config.loop?.entries.some((entry) => entry.id === entryId)
        || parentScope(source) !== parentScope(target)) {
        diagnostics.push({
          severity: "error",
          code: "loop-entry-invalid",
          message: `${target.label}: enter it only through a visible named entry port from its parent scope.`,
          edgeId: edge.id,
          loopId: target.id,
        });
      }
      continue;
    }
    if (source.type === "loop-region") {
      // Body/exit scope rules are reported with the loop plan above.
      continue;
    }
    if (parentScope(source) !== parentScope(target)) {
      diagnostics.push({
        severity: "error",
        code: "loop-boundary-crossing",
        message: `Control edge ${edge.id} crosses a loop boundary without an explicit Loop Region or loop-control port.`,
        edgeId: edge.id,
        relatedNodeIds: [source.id, target.id],
        suggestion: "Enter through the Loop Region, or add an explicit Break/Continue/Next Iteration node.",
      });
    }
  }

  // A language-v2 graph is a DAG after its explicit loop transfers are
  // removed. Any remaining SCC would be an unstructured hidden loop.
  const adjacency = new Map<string, Array<{ nodeId: string; edgeId: string }>>();
  for (const edge of edges) {
    if (transferEdgeIds.has(edge.id)) continue;
    adjacency.set(edge.from, [...(adjacency.get(edge.from) ?? []), { nodeId: edge.to, edgeId: edge.id }]);
  }
  const active = new Set<string>();
  const complete = new Set<string>();
  const path: string[] = [];
  const visit = (nodeId: string): boolean => {
    if (active.has(nodeId)) {
      const start = path.indexOf(nodeId);
      diagnostics.push({
        severity: "error",
        code: "unstructured-control-cycle",
        message: "Language-v2 control cycles must be expressed with Loop Region and explicit loop-control nodes.",
        nodeId,
        relatedNodeIds: [...path.slice(Math.max(0, start)), nodeId],
        suggestion: "Wrap the repeated path in a Loop Region and route its tail through Next Iteration.",
      });
      return true;
    }
    if (complete.has(nodeId)) return false;
    active.add(nodeId);
    path.push(nodeId);
    for (const next of adjacency.get(nodeId) ?? []) if (visit(next.nodeId)) break;
    path.pop();
    active.delete(nodeId);
    complete.add(nodeId);
    return false;
  };
  for (const node of graph.nodes) visit(node.id);

  // Every path that begins in a loop body must reach an explicit transfer.
  // Falling off an internal path would otherwise make "loop completed" an
  // invisible runtime convention rather than a readable part of the graph.
  const transferByNode = new Map(transfers.map((transfer) => [transfer.nodeId, transfer] as const));
  for (const loop of loopPlans) {
    const walked = new Set<string>();
    const walkBody = (nodeId: string, pathNodes: string[]): void => {
      if (walked.has(nodeId)) return;
      walked.add(nodeId);
      if (transferByNode.has(nodeId)) return;
      const node = nodeById.get(nodeId);
      if (!node) return;
      const stack = stackFor(node);
      if (!stack.includes(loop.loopId)) return;
      const next = adjacency.get(nodeId) ?? [];
      if (next.length === 0) {
        diagnostics.push({
          severity: "error",
          code: "loop-open-path",
          message: `${node.label}: a loop-body path ends without Next Iteration, Break, or Continue.`,
          nodeId: node.id,
          loopId: loop.loopId,
          relatedNodeIds: [...pathNodes, node.id],
          suggestion: "End every loop-body route with an explicit loop-control node.",
        });
        return;
      }
      for (const target of next) walkBody(target.nodeId, [...pathNodes, node.id]);
    };
    for (const entry of loop.entries) walkBody(entry.bodyEntryNodeId, []);
  }

  // Iteration-local data cannot silently leak across a region boundary. A
  // dedicated snapshot/collector node will be the only v2 exception.
  for (const edge of graph.edges.filter((candidate) => (candidate.channel ?? "control") === "data")) {
    const source = nodeById.get(edge.from);
    const target = nodeById.get(edge.to);
    if (!source || !target) continue;
    const sourceStack = stackFor(source);
    const targetStack = stackFor(target);
    const left = sourceStack.join("/");
    const right = targetStack.join("/");
    const explicitPlanInput = target.type === "loop-region"
      && edge.targetHandle === "plan"
      && parentScope(source) === parentScope(target);
    const activePlanOutput = source.type === "loop-region"
      && edge.sourceHandle === "activePlan"
      && target.parentLoopId === source.id;
    const stateOwner = target.type === "loop-state" && target.parentLoopId
      ? nodeById.get(target.parentLoopId)
      : undefined;
    const activationInitial = target.type === "loop-state"
      && edge.targetHandle === "initial"
      && stateOwner?.type === "loop-region"
      && parentScope(source) === parentScope(stateOwner);
    // Model-bearing control stages retain an activation-scoped value cache at
    // runtime. Their root/ancestor values can therefore flow into a lexical
    // descendant: the runtime additionally proves the producer's complete
    // activation+iteration stack is an exact prefix of the active stack.
    const visibleControlValueAncestor = CONTROL_VALUE_PRODUCER_TYPES.has(source.type)
      && isExactPrefix(sourceStack, targetStack);
    if (left !== right
      && !explicitPlanInput
      && !activePlanOutput
      && !activationInitial
      && !visibleControlValueAncestor) {
      diagnostics.push({
        severity: "error",
        code: "loop-data-boundary",
        message: `Typed data edge ${edge.id} crosses a loop boundary without an explicit activation snapshot or collector.`,
        edgeId: edge.id,
        relatedNodeIds: [source.id, target.id],
        suggestion: "Use a loop input snapshot or iteration collector so stale values cannot escape implicitly.",
      });
    }
  }

  const input = graph.nodes.find((node) => node.type === "input");
  if (!input || input.parentLoopId) {
    diagnostics.push({
      severity: "error",
      code: "structured-entry-invalid",
      message: "Language-v2 needs one root-scope Input node.",
      nodeId: input?.id,
    });
  }

  if (diagnostics.some((diagnostic) => diagnostic.severity === "error") || !input) {
    return { diagnostics };
  }
  const nodeLoopStacks = Object.fromEntries(graph.nodes.map((node) => [node.id, stackFor(node)]));
  return {
    plan: {
      mode: STRUCTURED_CONTROL_MODE,
      languageVersion: 2,
      entryNodeId: input.id,
      maxControlSteps,
      maxLoopDepth,
      loops: loopPlans.sort((left, right) => left.depth - right.depth || left.loopId.localeCompare(right.loopId)),
      nodeLoopStacks,
      transfers: transfers.sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
    },
    diagnostics,
  };
}
