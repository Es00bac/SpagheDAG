import type { Graph, TaskAgentProfileCatalogView, WsEvent } from "./types";
import { parseAgentProfileLifecycleEvent } from "./agentProfiles";

export type RuntimeNodeStatus = "idle" | "running" | "ok" | "warning" | "error";

export interface RuntimeLoopFrame {
  loopId: string;
  iteration: number;
  iterationId: string;
}

export interface RuntimeLoopStateProjection {
  nodeId: string;
  loopId: string;
  activationId: string;
  iterationId: string;
  phase: "initialized" | "committed" | "finalized";
  lifecyclePhase: "initialized" | "committed" | "finalized" | "discarded";
  valueType: Extract<WsEvent, { type: "loop-state" }>["valueType"];
  valueId: string;
  valueSha256: string;
  bytes: number;
  fromIteration: number;
  toIteration?: number;
  reason: string;
  valueAvailability: "available" | "unavailable";
  /** Exact `current` routing value observed for this committed iteration.
   * Absence is explicit: loop-state events carry identity/hash, not value bytes. */
  value?: unknown;
  valueBinding?: "same-iteration-observation";
  valueObservedIteration?: number;
  valueObservedIterationId?: string;
  updatedAt?: number;
}

export interface RuntimeLoopTransferProjection {
  sourceNodeId: string;
  action: "next" | "continue" | "break";
  targetLoopId: string;
  activationId: string;
  iterationId: string;
  loopStack: RuntimeLoopFrame[];
  unwindLoopIds: string[];
  exitId?: string;
  exitLabel?: string;
  assessmentId?: string;
  reason?: string;
  reasonAvailability: "available" | "unavailable";
  updatedAt?: number;
}

export interface RuntimeRecoveryProjection {
  classification: "pure-host-recoverable" | "effectful-needs-operator" | "unknown";
  scope: "node" | "loop-region";
  scopeNodeIds: string[];
  reason: string;
  evidence: string[];
  /** The current task-event payloads do not expose an authoritative scheduler
   * checkpoint or a restorable bit, so the UI must keep this unavailable. */
  checkpointAvailability: "unavailable-in-events";
}

export interface RuntimeNodeProjection {
  nodeId: string;
  status: RuntimeNodeStatus;
  executions: number;
  activationId?: string;
  iterationId?: string;
  loopStack?: RuntimeLoopFrame[];
  provider?: string;
  model?: string;
  effort?: string;
  agentProfile?: {
    laneActivationId: string;
    profileId: string;
    revisionId: string;
    definitionDigest?: string;
    bindingDigest: string;
    instructionSha256?: string;
    instructionBytes?: number;
    contextMode?: Extract<WsEvent, { type: "agent-profile-bound" }>["contextMode"];
    logicalSessionId?: string;
    nativeSessionId?: string;
    requirementEnforcement?: "verified_subset";
    ambientRuntimeControl?: "controlled" | "uncontrolled";
    status: "started" | "prepared" | "ok" | "limit" | "error";
    outputSha256?: string;
    outputBytes?: number;
    handoffSha256?: string;
    handoffBytes?: number;
    route?: "success" | "failover" | "terminal";
    verificationStatus?: "execution_completed_unverified";
    durationMs?: number;
  };
  verdict?: "pass" | "fail" | "unknown";
  /** Read-only per-lane state of a model-map batch; lanes are never editable. */
  modelMap?: {
    batchId: string;
    stage: "plan" | "propose" | "judge" | "verify";
    maxParallel: number;
    lanes: Array<{
      lane: number;
      sourceItemId: string;
      provider: string;
      model: string;
      effort?: string;
      status: "pending" | "ok" | "limit" | "error";
      resultId?: string;
      outputTruncated?: boolean;
      durationMs?: number;
      error?: string;
    }>;
  };
  /** Judge-authored synthesis with host-validated source attribution. */
  synthesis?: {
    synthesisId: string;
    judge: { provider: string; model: string; effort?: string };
    verdict: "pass" | "fail" | "unknown";
    score?: number;
    sourceResultIds: string[];
    contributions: Array<{ resultId: string; summary: string }>;
    rubricSha256: string;
  };
  /** Latest non-discarded committed identity of an activation-local register. */
  loopState?: RuntimeLoopStateProjection;
  lastLoopTransfer?: RuntimeLoopTransferProjection;
  recovery?: RuntimeRecoveryProjection;
  lastEventType?: string;
  lastDetail?: string;
  /** Exact latest typed value emitted by this node. Kept separate from the
   * compact canvas label so lists, envelopes, and generated loop plans remain
   * inspectable in Live mode instead of disappearing behind a summary. */
  dataValue?: {
    port: string;
    dataType: Extract<WsEvent, { type: "routing-value" }>["dataType"];
    value: unknown;
  };
  updatedAt?: number;
}

export interface RuntimeEdgeProjection {
  edgeId: string;
  state: "idle" | "traversed" | "active";
  traversals: number;
  lastOrder?: number;
  label?: string;
}

export interface RuntimePathEntry {
  id: string;
  order: number;
  nodeId: string;
  kind: string;
  label: string;
  detail?: string;
  activationId?: string;
  iterationId?: string;
  loopStack?: RuntimeLoopFrame[];
}

export interface RuntimeGraphProjection {
  taskId: string;
  graph: Graph;
  agentProfiles?: TaskAgentProfileCatalogView;
  nodes: Record<string, RuntimeNodeProjection>;
  edges: Record<string, RuntimeEdgeProjection>;
  activeNodeIds: string[];
  activeLoopStack: RuntimeLoopFrame[];
  loopStates: Record<string, RuntimeLoopStateProjection>;
  lastLoopTransfer?: RuntimeLoopTransferProjection;
  transfersByNodeId: Record<string, RuntimeLoopTransferProjection>;
  recoveryByNodeId: Record<string, RuntimeRecoveryProjection>;
  path: RuntimePathEntry[];
  updatedAt?: number;
}

export interface RuntimeComprehensionProjection {
  activeLoopStack: RuntimeLoopFrame[];
  loopStates: Record<string, RuntimeLoopStateProjection>;
  lastLoopTransfer?: RuntimeLoopTransferProjection;
  transfersByNodeId: Record<string, RuntimeLoopTransferProjection>;
  recoveryByNodeId: Record<string, RuntimeRecoveryProjection>;
}

function copyStack(stack: RuntimeLoopFrame[] | undefined): RuntimeLoopFrame[] | undefined {
  return stack?.map((frame) => ({ ...frame }));
}

function eventStack(event: WsEvent): RuntimeLoopFrame[] | undefined {
  return "loopStack" in event && Array.isArray(event.loopStack) ? copyStack(event.loopStack) : undefined;
}

function eventTime(event: WsEvent): number | undefined {
  return "ts" in event && typeof event.ts === "number" ? event.ts : undefined;
}

const PURE_HOST_NODE_TYPES = new Set<Graph["nodes"][number]["type"]>([
  "input", "output", "merge", "branch", "switch", "condition", "verdict-router",
  "loop-region", "loop-next", "loop-break", "loop-continue", "literal", "typed-list",
  "list-update", "list-length", "list-select", "list-slice", "envelope", "envelope-get",
  "fact-gate", "loop-state", "loop-plan-builder", "loop-plan-gate", "compare", "logic", "monitor",
]);

const EFFECT_BOUNDARY_EVENTS = new Set<WsEvent["type"]>([
  "agent-session", "agent-turn-start", "tool-call", "tool-call-update", "terminal-output",
  "approval-request", "approval-resolved", "workspace",
]);

function nodeScope(graph: Graph, nodeId: string): Graph["nodes"] {
  const selected = graph.nodes.find((node) => node.id === nodeId);
  if (!selected) return [];
  if (selected.type !== "loop-region") return [selected];
  const byId = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const belongsToRegion = (candidate: Graph["nodes"][number]): boolean => {
    const seen = new Set<string>();
    let cursor = candidate.parentLoopId;
    while (cursor && !seen.has(cursor)) {
      if (cursor === selected.id) return true;
      seen.add(cursor);
      cursor = byId.get(cursor)?.parentLoopId;
    }
    return false;
  };
  return [selected, ...graph.nodes.filter((candidate) => candidate.id !== selected.id && belongsToRegion(candidate))];
}

function recoveryProjection(graph: Graph, events: WsEvent[], nodeId: string): RuntimeRecoveryProjection {
  const selected = graph.nodes.find((node) => node.id === nodeId);
  const scopeNodes = nodeScope(graph, nodeId);
  if (!selected || scopeNodes.length === 0) {
    return {
      classification: "unknown",
      scope: "node",
      scopeNodeIds: [nodeId],
      reason: "The selected runtime node is absent from the frozen graph, so recovery safety is unknown.",
      evidence: ["frozen graph node unavailable"],
      checkpointAvailability: "unavailable-in-events",
    };
  }
  const scopeIds = new Set(scopeNodes.map((node) => node.id));
  const boundaryEvents = events.filter((event) => "nodeId" in event
    && typeof event.nodeId === "string"
    && scopeIds.has(event.nodeId)
    && EFFECT_BOUNDARY_EVENTS.has(event.type));
  const nonPure = scopeNodes.filter((node) => !PURE_HOST_NODE_TYPES.has(node.type)
    || (node.type === "condition" && node.config.condition?.signal === "provider-available"));
  const evidence = [
    ...nonPure.slice(0, 6).map((node) => `${node.label} (${node.type}) is outside the pure-host scheduler subset`),
    ...Array.from(new Set(boundaryEvents.map((event) => `${event.type} observed`))).slice(0, 4),
  ];
  if (nonPure.length > 0 || boundaryEvents.length > 0) {
    return {
      classification: "effectful-needs-operator",
      scope: selected.type === "loop-region" ? "loop-region" : "node",
      scopeNodeIds: scopeNodes.map((node) => node.id),
      reason: "This scope crosses provider, tool, workspace, live-fact, memory, or other non-journaled state. An interrupted replay needs operator/runtime reconciliation.",
      evidence: evidence.length ? evidence : ["effect boundary present"],
      checkpointAvailability: "unavailable-in-events",
    };
  }
  if (graph.languageVersion !== 2) {
    return {
      classification: "unknown",
      scope: selected.type === "loop-region" ? "loop-region" : "node",
      scopeNodeIds: scopeNodes.map((node) => node.id),
      reason: "The selected nodes are host-local, but these graph events do not prove a structured recovery plan for this graph version.",
      evidence: ["languageVersion 2 structured frontier not present"],
      checkpointAvailability: "unavailable-in-events",
    };
  }
  return {
    classification: "pure-host-recoverable",
    scope: selected.type === "loop-region" ? "loop-region" : "node",
    scopeNodeIds: scopeNodes.map((node) => node.id),
    reason: "The authored scope uses only the documented pure structured-host subset. Exact checkpoint availability is not carried by these task events.",
    evidence: [`${scopeNodes.length} pure-host node${scopeNodes.length === 1 ? "" : "s"} in selected scope`],
    checkpointAvailability: "unavailable-in-events",
  };
}

function loopValueKey(nodeId: string, activationId: string, iteration: number): string {
  return `${nodeId}\0${activationId}\0${iteration}`;
}

/** Evidence-only comprehension projection for Live Task. This intentionally
 * does not import scheduler internals or infer checkpoint availability. */
export function deriveRuntimeComprehension(graph: Graph, events: WsEvent[]): RuntimeComprehensionProjection {
  type CommittedLoopStateEvent = Extract<WsEvent, { type: "loop-state" }> & { phase: "initialized" | "committed" | "finalized" };
  const currentValues = new Map<string, { value: unknown; iteration: number; iterationId: string }>();
  const latestState = new Map<string, CommittedLoopStateEvent>();
  const lifecyclePhase = new Map<string, Extract<WsEvent, { type: "loop-state" }>["phase"]>();
  const transfersByNodeId: Record<string, RuntimeLoopTransferProjection> = {};
  let activeLoopStack: RuntimeLoopFrame[] = [];
  let lastLoopTransfer: RuntimeLoopTransferProjection | undefined;

  for (const event of events) {
    const stack = eventStack(event);
    if (stack) activeLoopStack = stack;
    if (event.type === "loop-exit") {
      const exitedAt = event.loopStack.findIndex((frame) => frame.loopId === event.loopId);
      activeLoopStack = exitedAt < 0 ? event.loopStack.slice(0, -1) : event.loopStack.slice(0, exitedAt);
    }
    if (event.type === "routing-value" && event.port === "current" && event.activationId && event.loopStack?.length) {
      const owner = graph.nodes.find((node) => node.id === event.nodeId)?.parentLoopId;
      const frame = owner ? event.loopStack.find((candidate) => candidate.loopId === owner) : event.loopStack.at(-1);
      if (frame) currentValues.set(loopValueKey(event.nodeId, event.activationId, frame.iteration), {
        value: event.value,
        iteration: frame.iteration,
        iterationId: frame.iterationId,
      });
    }
    if (event.type === "loop-state") {
      lifecyclePhase.set(event.nodeId, event.phase);
      if (event.phase !== "discarded") latestState.set(event.nodeId, event as CommittedLoopStateEvent);
    }
    if (event.type === "loop-control") {
      const exitId = event.action === "break"
        ? graph.edges.find((edge) => edge.from === event.nodeId && edge.to === event.targetLoopId && edge.targetHandle?.startsWith("exit:"))?.targetHandle?.slice("exit:".length)
        : undefined;
      const exitLabel = exitId
        ? graph.nodes.find((node) => node.id === event.targetLoopId)?.config.loop?.exits.find((candidate) => candidate.id === exitId)?.label
        : undefined;
      const transfer: RuntimeLoopTransferProjection = {
        sourceNodeId: event.nodeId,
        action: event.action,
        targetLoopId: event.targetLoopId,
        activationId: event.activationId,
        iterationId: event.iterationId,
        loopStack: event.loopStack.map((frame) => ({ ...frame })),
        unwindLoopIds: [...event.unwindLoopIds],
        ...(exitId ? { exitId } : {}),
        ...(exitLabel ? { exitLabel } : {}),
        ...(event.assessmentId ? { assessmentId: event.assessmentId } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        reasonAvailability: event.reason ? "available" : "unavailable",
        ...(event.ts !== undefined ? { updatedAt: event.ts } : {}),
      };
      lastLoopTransfer = transfer;
      const affected = new Set([event.nodeId, event.targetLoopId, ...event.unwindLoopIds]);
      for (const nodeId of affected) transfersByNodeId[nodeId] = transfer;
    }
  }

  const loopStates: Record<string, RuntimeLoopStateProjection> = {};
  for (const [nodeId, event] of latestState) {
    const committedIteration = event.toIteration ?? event.fromIteration;
    const observed = currentValues.get(loopValueKey(nodeId, event.activationId, committedIteration));
    loopStates[nodeId] = {
      nodeId,
      loopId: event.loopId,
      activationId: event.activationId,
      iterationId: event.iterationId,
      phase: event.phase,
      lifecyclePhase: lifecyclePhase.get(nodeId) ?? event.phase,
      valueType: event.valueType,
      valueId: event.valueId,
      valueSha256: event.valueSha256,
      bytes: event.bytes,
      fromIteration: event.fromIteration,
      ...(event.toIteration === undefined ? {} : { toIteration: event.toIteration }),
      reason: event.reason,
      valueAvailability: observed ? "available" : "unavailable",
      ...(observed ? {
        value: observed.value,
        valueBinding: "same-iteration-observation" as const,
        valueObservedIteration: observed.iteration,
        valueObservedIterationId: observed.iterationId,
      } : {}),
      ...(event.ts !== undefined ? { updatedAt: event.ts } : {}),
    };
  }

  const recoveryByNodeId = Object.fromEntries(graph.nodes.map((node) => [node.id, recoveryProjection(graph, events, node.id)]));
  return {
    activeLoopStack: activeLoopStack.map((frame) => ({ ...frame })),
    loopStates,
    ...(lastLoopTransfer ? { lastLoopTransfer } : {}),
    transfersByNodeId,
    recoveryByNodeId,
  };
}

function compact(value: unknown, max = 150): string {
  let text: string;
  try { text = typeof value === "string" ? value : JSON.stringify(value); }
  catch { text = String(value); }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function routingValueSummary(event: Extract<WsEvent, { type: "routing-value" }>): string {
  const value = event.value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.protocol === "spaghedag.typed-list" && Array.isArray(record.items)) {
      const itemType = typeof record.itemType === "string"
        ? record.itemType
        : compact(record.itemType, 42);
      return `${event.port}: ${record.items.length} ${itemType} item${record.items.length === 1 ? "" : "s"}`;
    }
    if (record.protocol === "spaghedag.loop-plan") {
      const conditions = Array.isArray(record.conditions) ? record.conditions.length : 0;
      return `${event.port}: ${String(record.purpose ?? "purpose-specific plan")} · ${conditions} condition${conditions === 1 ? "" : "s"}`;
    }
    if (record.protocol === "spaghedag.data-envelope" && Array.isArray(record.entries)) {
      return `${event.port}: ${record.entries.length} envelope entr${record.entries.length === 1 ? "y" : "ies"}`;
    }
  }
  return `${event.port}: ${compact(value)}`;
}

/**
 * Pure projection from the durable task event sequence to a live graph view.
 * It never guesses hidden control. Edges light only when an event names the
 * destination or the structured loop transfer makes the route unambiguous.
 */
export function deriveRuntimeGraphProjection(
  taskId: string,
  graph: Graph,
  events: WsEvent[],
  agentProfiles?: TaskAgentProfileCatalogView,
): RuntimeGraphProjection {
  const comprehension = deriveRuntimeComprehension(graph, events);
  const nodes: Record<string, RuntimeNodeProjection> = Object.fromEntries(graph.nodes.map((node) => [node.id, {
    nodeId: node.id,
    status: node.type === "input" ? "ok" : "idle",
    executions: 0,
    provider: node.config.provider,
    model: node.config.model,
    effort: node.config.effort,
  }]));
  const edges: Record<string, RuntimeEdgeProjection> = Object.fromEntries(graph.edges.map((edge) => [edge.id, {
    edgeId: edge.id,
    state: "idle",
    traversals: 0,
    label: edge.label,
  }]));
  const activeKeys = new Map<string, Set<string>>();
  const path: RuntimePathEntry[] = [];
  let activeLoopStack: RuntimeLoopFrame[] = [];
  let updatedAt: number | undefined;

  const nodeFor = (nodeId: string): RuntimeNodeProjection => nodes[nodeId] ??= { nodeId, status: "idle", executions: 0 };
  const activationKey = (event: { activationId?: string; iterationId?: string }): string => `${event.activationId ?? "node"}:${event.iterationId ?? "turn"}`;
  const pushPath = (order: number, event: WsEvent, label: string, detail?: string): void => {
    if (!("nodeId" in event) || typeof event.nodeId !== "string") return;
    const stack = eventStack(event);
    path.push({
      id: `${order}:${event.type}:${event.nodeId}`,
      order,
      nodeId: event.nodeId,
      kind: event.type,
      label,
      ...(detail ? { detail } : {}),
      ...("activationId" in event && typeof event.activationId === "string" ? { activationId: event.activationId } : {}),
      ...("iterationId" in event && typeof event.iterationId === "string" ? { iterationId: event.iterationId } : {}),
      ...(stack ? { loopStack: stack } : {}),
    });
    if (path.length > 120) path.splice(0, path.length - 120);
  };
  const markEdge = (order: number, from: string, to: string, predicate?: (edge: Graph["edges"][number]) => boolean): void => {
    const matches = graph.edges.filter((edge) => edge.from === from && edge.to === to && (!predicate || predicate(edge)));
    for (const edge of matches) {
      const state = edges[edge.id] ??= { edgeId: edge.id, state: "idle", traversals: 0 };
      state.state = "traversed";
      state.traversals += 1;
      state.lastOrder = order;
    }
  };
  const updateNode = (event: WsEvent, detail?: string): RuntimeNodeProjection | undefined => {
    if (!("nodeId" in event) || typeof event.nodeId !== "string") return undefined;
    const node = nodeFor(event.nodeId);
    const stack = eventStack(event);
    node.lastEventType = event.type;
    node.updatedAt = eventTime(event) ?? node.updatedAt;
    if (detail) node.lastDetail = detail;
    if ("activationId" in event && typeof event.activationId === "string") node.activationId = event.activationId;
    if ("iterationId" in event && typeof event.iterationId === "string") node.iterationId = event.iterationId;
    if (stack) {
      node.loopStack = stack;
      activeLoopStack = stack;
    }
    return node;
  };

  events.forEach((event, order) => {
    updatedAt = eventTime(event) ?? updatedAt;
    switch (event.type) {
      case "node-start": {
        const node = updateNode(event);
        if (!node) break;
        node.executions += 1;
        node.status = "running";
        node.provider = event.provider ?? node.provider;
        node.model = event.model ?? node.model;
        node.effort = event.effort ?? node.effort;
        const keys = activeKeys.get(event.nodeId) ?? new Set<string>();
        keys.add(activationKey(event));
        activeKeys.set(event.nodeId, keys);
        pushPath(order, event, "Started", [event.provider, event.model, event.effort].filter(Boolean).join(" · "));
        break;
      }
      case "node-end": {
        const node = updateNode(event, event.error);
        if (!node) break;
        const keys = activeKeys.get(event.nodeId) ?? new Set<string>();
        keys.delete(activationKey(event));
        activeKeys.set(event.nodeId, keys);
        node.status = keys.size ? "running" : event.status === "ok" ? "ok" : event.status === "limit" ? "warning" : "error";
        pushPath(order, event, event.status === "ok" ? "Completed" : "Failed", event.error);
        break;
      }
      case "routing-value": {
        const node = updateNode(event, routingValueSummary(event));
        if (node) node.dataValue = { port: event.port, dataType: event.dataType, value: event.value };
        break;
      }
      case "route-decision": {
        const detail = `${event.branch}${event.nextNodeId ? ` → ${event.nextNodeId}` : " → unconnected"}`;
        updateNode(event, detail);
        if (event.nextNodeId) markEdge(order, event.nodeId, event.nextNodeId, (edge) => edge.sourceHandle === event.branch || edge.label?.toLowerCase() === event.branch.toLowerCase());
        pushPath(order, event, `Decision · ${event.branch}`, detail);
        break;
      }
      case "condition": {
        updateNode(event, `${event.signal}=${String(event.value)} → ${event.branch}`);
        if (event.nextNodeId) markEdge(order, event.nodeId, event.nextNodeId);
        pushPath(order, event, `Condition · ${event.branch}`, `${event.signal}=${String(event.value)}`);
        break;
      }
      case "classify":
        updateNode(event, `${event.class}${event.nextNodeId ? ` → ${event.nextNodeId}` : ""}`);
        if (event.nextNodeId) markEdge(order, event.nodeId, event.nextNodeId);
        pushPath(order, event, `Classified · ${event.class}`, event.nextNodeId);
        break;
      case "gate-evaluated": {
        const node = updateNode(event, event.assessment.reason);
        if (node) node.verdict = event.assessment.verdict;
        pushPath(order, event, `${event.conditionId ? `Condition ${event.conditionId}` : "Fact gate"} · ${event.assessment.verdict}`, event.assessment.reason);
        break;
      }
      case "model-fit-bound":
        updateNode(event, `${event.snapshot.taskCategory}/${event.snapshot.projectArea} · ${event.snapshot.candidates.filter((candidate) => candidate.known).length} evidenced candidates`);
        pushPath(order, event, "Model fit frozen", `${event.snapshot.stage} · ${event.snapshot.snapshotId}`);
        break;
      case "model-map-started": {
        const node = updateNode(event, `${event.candidates.length} lanes · ≤${event.maxParallel} parallel`);
        if (node) {
          node.modelMap = {
            batchId: event.batchId,
            stage: event.stage,
            maxParallel: event.maxParallel,
            lanes: event.candidates.map((candidate, index) => ({
              lane: index + 1,
              sourceItemId: candidate.sourceItemId,
              provider: candidate.provider,
              model: candidate.model,
              ...(candidate.effort ? { effort: candidate.effort } : {}),
              status: "pending",
            })),
          };
        }
        pushPath(order, event, "Model map started", `${event.stage} · ${event.candidates.length} lanes · ≤${event.maxParallel} parallel`);
        break;
      }
      case "model-map-result": {
        const node = updateNode(event);
        if (node?.modelMap && node.modelMap.batchId === event.batchId) {
          const lane = node.modelMap.lanes.find((candidate) => candidate.sourceItemId === event.sourceItemId) ?? node.modelMap.lanes[event.lane - 1];
          if (lane) {
            lane.status = event.status;
            lane.resultId = event.resultId;
            lane.outputTruncated = event.outputTruncated;
            lane.durationMs = event.durationMs;
            if (event.error) lane.error = event.error;
          }
          const done = node.modelMap.lanes.filter((candidate) => candidate.status !== "pending").length;
          node.lastDetail = `${done}/${node.modelMap.lanes.length} lanes done`;
        }
        pushPath(order, event, `Lane ${event.lane} · ${event.status}`, `${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""}${event.error ? ` · ${event.error}` : ""}`);
        break;
      }
      case "synthesis-evaluated": {
        const score = event.synthesis.assessment.score;
        const node = updateNode(event, `${event.synthesis.assessment.verdict}${score === undefined ? "" : ` · ${Math.round(score * 100)}%`} · ${event.synthesis.sourceResultIds.length} sources`);
        if (node) {
          node.provider = event.provider;
          node.model = event.model;
          node.effort = event.effort;
          node.verdict = event.synthesis.assessment.verdict;
          node.synthesis = {
            synthesisId: event.synthesis.synthesisId,
            judge: { provider: event.synthesis.judge.provider, model: event.synthesis.judge.model, ...(event.synthesis.judge.effort ? { effort: event.synthesis.judge.effort } : {}) },
            verdict: event.synthesis.assessment.verdict,
            ...(score === undefined ? {} : { score }),
            sourceResultIds: [...event.synthesis.sourceResultIds],
            contributions: event.synthesis.contributions.map((contribution) => ({ ...contribution })),
            rubricSha256: event.synthesis.rubricSha256,
          };
        }
        pushPath(order, event, `Synthesis · ${event.synthesis.assessment.verdict}`, `${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""} · ${event.synthesis.synthesisId}`);
        break;
      }
      case "examiner-selected": {
        const node = updateNode(event, `${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""}`);
        if (node) {
          node.provider = event.provider;
          node.model = event.model;
          node.effort = event.effort;
        }
        pushPath(order, event, `Examiner selected · ${event.stage}`, `${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""}`);
        break;
      }
      case "examiner-evaluated": {
        const node = updateNode(event, event.assessment.reason);
        if (node) node.verdict = event.assessment.verdict;
        pushPath(order, event, `Examined · ${event.assessment.verdict}`, `${event.assessment.score === undefined ? "unscored" : Math.round(event.assessment.score * 100) + "%"} · ${event.assessment.reason}`);
        break;
      }
      case "loop-plan-created":
        updateNode(event, `${event.plan.purpose} → ${event.plan.targetLoopId}:${event.plan.entryId}`);
        pushPath(order, event, "Loop plan created", event.plan.purpose);
        break;
      case "loop-plan-bound": {
        const node = updateNode(event, `${event.purpose} · ≤${event.maxIterations} iterations`);
        if (node) {
          node.status = "running";
          node.activationId = event.activationId;
        }
        pushPath(order, event, "Loop plan bound", `${event.purpose} · ${event.conditionIds.join(", ") || "no conditions"}`);
        break;
      }
      case "loop-state": {
        const transition = event.toIteration === undefined
          ? `iteration ${event.fromIteration}`
          : `iteration ${event.fromIteration} → ${event.toIteration}`;
        const node = updateNode(event, `${event.phase} · ${transition} · ${event.bytes} B · ${event.valueId.slice(0, 22)}…`);
        if (node) {
          node.status = event.phase === "discarded" ? "warning" : "ok";
          node.loopState = comprehension.loopStates[event.nodeId];
        }
        pushPath(order, event, `Loop state · ${event.phase}`, `${transition} · ${event.bytes} B · ${event.reason}`);
        break;
      }
      case "loop-enter": {
        const node = updateNode(event, `${event.entryId} entry · iteration ${event.iteration}/${event.maxIterations}`);
        if (node) node.status = "running";
        const route = graph.edges.find((edge) => edge.to === event.loopId && edge.targetHandle === `enter:${event.entryId}`);
        if (route) markEdge(order, route.from, route.to, (edge) => edge.id === route.id);
        pushPath(order, event, `Enter loop via ${event.entryId} · ${event.iteration}/${event.maxIterations}`);
        break;
      }
      case "loop-iteration": {
        const node = updateNode(event, `iteration ${event.iteration} ${event.phase}`);
        if (node) node.status = event.phase === "started" ? "running" : "ok";
        pushPath(order, event, `Iteration ${event.iteration} · ${event.phase}`);
        break;
      }
      case "loop-control": {
        const detail = [event.reason, event.unwindLoopIds.length ? `unwind ${event.unwindLoopIds.join(" → ")}` : "current scope"].filter(Boolean).join(" · ");
        updateNode(event, detail);
        markEdge(order, event.nodeId, event.targetLoopId, (edge) => event.action === "break" ? edge.targetHandle?.startsWith("exit:") === true : edge.targetHandle === event.action);
        pushPath(order, event, `${event.action} → ${event.targetLoopId}`, detail);
        break;
      }
      case "loop-exit": {
        const node = updateNode(event, `${event.exitLabel ?? event.exitId ?? event.outcome} · ${event.reason}`);
        if (node) node.status = event.outcome === "error" ? "error" : event.outcome === "exhausted" || event.outcome === "needs-operator" ? "warning" : "ok";
        if (event.exitId) {
          const route = graph.edges.find((edge) => edge.from === event.loopId && edge.sourceHandle === `exit:${event.exitId}`);
          if (route) markEdge(order, route.from, route.to, (edge) => edge.id === route.id);
        }
        activeLoopStack = event.loopStack.slice(0, -1);
        pushPath(order, event, `Exit loop · ${event.exitLabel ?? event.exitId ?? event.outcome}`, event.reason);
        break;
      }
      case "adaptive-decision": {
        const node = updateNode(event, event.reason);
        if (node && event.selected) {
          node.provider = event.selected.provider;
          node.model = event.selected.model;
          node.effort = event.selected.effort;
        }
        pushPath(order, event, `Adaptive ${event.stage}`, event.selected ? `${event.selected.provider}/${event.selected.model}${event.selected.effort ? ` · ${event.selected.effort}` : ""}` : event.reason);
        break;
      }
      case "agent-profile-bound": {
        let profileEvent: Extract<WsEvent, { type: "agent-profile-bound" }>;
        try { profileEvent = parseAgentProfileLifecycleEvent(event) as Extract<WsEvent, { type: "agent-profile-bound" }>; } catch { break; }
        const node = nodeFor(profileEvent.nodeId);
        node.provider = profileEvent.provider;
        node.model = profileEvent.model;
        node.effort = profileEvent.effort;
        node.agentProfile = {
          laneActivationId: profileEvent.laneActivationId,
          profileId: profileEvent.profileId,
          revisionId: profileEvent.profileRevisionId,
          definitionDigest: profileEvent.definitionDigest,
          bindingDigest: profileEvent.bindingDigest,
          instructionSha256: profileEvent.instructionSha256,
          instructionBytes: profileEvent.instructionBytes,
          contextMode: profileEvent.contextMode,
          logicalSessionId: profileEvent.session.logicalSessionId,
          ...(profileEvent.session.nativeSessionId ? { nativeSessionId: profileEvent.session.nativeSessionId } : {}),
          requirementEnforcement: profileEvent.requirementEnforcement,
          ambientRuntimeControl: profileEvent.ambientRuntimeControl,
          status: "prepared",
        };
        node.lastEventType = profileEvent.type;
        node.lastDetail = `${profileEvent.provider}/${profileEvent.model}${profileEvent.effort ? ` · ${profileEvent.effort}` : ""} · exact profile ${profileEvent.profileRevisionId}`;
        pushPath(order, profileEvent, "Agent profile bound", `${profileEvent.profileId} · ${profileEvent.profileRevisionId} · ${profileEvent.contextMode}`);
        break;
      }
      case "agent-lane-result": {
        let profileEvent: Extract<WsEvent, { type: "agent-lane-result" }>;
        try { profileEvent = parseAgentProfileLifecycleEvent(event) as Extract<WsEvent, { type: "agent-lane-result" }>; } catch { break; }
        const node = nodeFor(profileEvent.nodeId);
        node.provider = profileEvent.provider;
        node.model = profileEvent.model;
        node.effort = profileEvent.effort;
        node.agentProfile = {
          ...(node.agentProfile?.laneActivationId === profileEvent.laneActivationId ? node.agentProfile : {
            laneActivationId: profileEvent.laneActivationId,
            profileId: profileEvent.profileId,
            revisionId: profileEvent.profileRevisionId,
            bindingDigest: profileEvent.bindingDigest,
          }),
          status: profileEvent.status,
          outputSha256: profileEvent.outputSha256,
          outputBytes: profileEvent.outputBytes,
          handoffSha256: profileEvent.handoffSha256,
          handoffBytes: profileEvent.handoffBytes,
          route: profileEvent.route,
          verificationStatus: profileEvent.verificationStatus,
          durationMs: profileEvent.durationMs,
        };
        node.lastEventType = profileEvent.type;
        node.lastDetail = `${profileEvent.status} · ${profileEvent.route} · execution completed, objective unverified`;
        pushPath(order, profileEvent, `Agent lane ${profileEvent.status}`, `${profileEvent.provider}/${profileEvent.model} · ${profileEvent.route} · ${profileEvent.outputBytes} bytes`);
        break;
      }
      case "failover":
        markEdge(order, event.fromNodeId, event.toNodeId);
        nodeFor(event.fromNodeId).status = "warning";
        nodeFor(event.toNodeId).status = "running";
        break;
      default:
        break;
    }
  });

  activeLoopStack = comprehension.activeLoopStack;
  for (const [nodeId, node] of Object.entries(nodes)) {
    node.loopState = comprehension.loopStates[nodeId] ?? node.loopState;
    node.lastLoopTransfer = comprehension.transfersByNodeId[nodeId];
    node.recovery = comprehension.recoveryByNodeId[nodeId];
  }
  // A completed iteration does not close its Loop Region. The durable loop
  // stack, not a transient node-end status, is authoritative for active scope.
  for (const frame of activeLoopStack) nodeFor(frame.loopId).status = "running";
  const activeNodeIds = Object.values(nodes).filter((node) => node.status === "running").map((node) => node.nodeId);
  for (const state of Object.values(edges)) {
    if (state.state !== "traversed" || state.lastOrder === undefined) continue;
    const edge = graph.edges.find((candidate) => candidate.id === state.edgeId);
    if (edge && activeNodeIds.includes(edge.to)) state.state = "active";
  }
  return {
    taskId,
    graph,
    ...(agentProfiles ? { agentProfiles } : {}),
    nodes,
    edges,
    activeNodeIds,
    activeLoopStack,
    loopStates: comprehension.loopStates,
    ...(comprehension.lastLoopTransfer ? { lastLoopTransfer: comprehension.lastLoopTransfer } : {}),
    transfersByNodeId: comprehension.transfersByNodeId,
    recoveryByNodeId: comprehension.recoveryByNodeId,
    path,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}
