import crypto from "node:crypto";
import type { Graph, RoutingLoopPlanValue, RoutingValueDataType } from "./types.js";
import {
  compileStructuredControlGraph,
  STRUCTURED_CONTROL_MODE,
  type StructuredControlPlan,
} from "./structuredControl.js";
import { isRoutingLoopPlanValue, routingValueMatchesType } from "./routingLanguage.js";

export const EXECUTION_CHECKPOINT_PROTOCOL = "spaghedag.execution-checkpoint" as const;
export const EXECUTION_CHECKPOINT_VERSION = 1 as const;

export type RuntimeExecutionState =
  | "running"
  | "stopped"
  | "interrupted"
  | "succeeded"
  | "failed"
  | "abandoned";

export type RuntimeRecoveryState =
  | "none"
  | "unavailable"
  | "recoverable"
  | "needs_operator"
  | "abandoned";

export interface TaskRuntimeRecord {
  taskId: string;
  generation: number;
  executionState: RuntimeExecutionState;
  recoveryState: RuntimeRecoveryState;
  recoveryReason?: string;
  schedulerRevision: number;
  currentCheckpointId?: string;
  graphHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExecutionGenerationRecord {
  taskId: string;
  generation: number;
  graphHash: string;
  graph: unknown;
  engineVersion: string;
  contextRevision: number;
  permissionProfile: unknown;
  budget: unknown;
  createdAt: number;
  endedAt?: number;
  terminalState?: RuntimeExecutionState;
}

export interface ExecutionCheckpointState {
  protocol: typeof EXECUTION_CHECKPOINT_PROTOCOL;
  version: typeof EXECUTION_CHECKPOINT_VERSION;
  taskId: string;
  generation: number;
  graphHash: string;
  schedulerRevision: number;
  observational: boolean;
  observed: Record<string, unknown>;
  unsettledEffectIds: string[];
  scheduler?: DurableSchedulerSnapshot;
}

export interface ExecutionCheckpointRecord {
  checkpointId: string;
  taskId: string;
  generation: number;
  ordinal: number;
  schedulerRevision: number;
  schemaVersion: 1;
  reason: string;
  /** True only for a checkpoint whose complete, narrowly supported frontier was verified. */
  restorable: boolean;
  coverage: Record<string, boolean>;
  state: ExecutionCheckpointState;
  stateHash: string;
  lastEventSeq: number;
  createdAt: number;
}

export type EffectRecoveryClass = "replayable" | "probeable" | "manual" | "opaque";
export type EffectState =
  | "prepared"
  | "in_flight"
  | "succeeded"
  | "failed"
  | "uncertain"
  | "needs_operator"
  | "abandoned";

export interface RuntimeEffectRecord {
  effectId: string;
  taskId: string;
  generation: number;
  attemptId: string;
  sourceKind: string;
  sourceCallId: string;
  operation: string;
  recoveryClass: EffectRecoveryClass;
  state: EffectState;
  intentHash: string;
  redactedIntent: unknown;
  result?: unknown;
  evidence?: unknown;
  dispatchCount: number;
  preparedAt: number;
  dispatchedAt?: number;
  settledAt?: number;
  updatedAt: number;
}

export interface EffectTransitionRecord {
  effectId: string;
  ordinal: number;
  fromState?: EffectState;
  toState: EffectState;
  actor: string;
  reason: string;
  evidence?: unknown;
  createdAt: number;
}

export interface PrepareEffectInput {
  taskId: string;
  generation: number;
  attemptId: string;
  sourceKind: string;
  sourceCallId: string;
  operation: string;
  recoveryClass: EffectRecoveryClass;
  /** Used only to derive the conflict-detecting hash; never persisted verbatim. */
  intent: unknown;
  redactedIntent: unknown;
  evidence?: unknown;
}

export const DURABLE_SCHEDULER_MODE = "deterministic-linear-v1" as const;
export const DURABLE_STRUCTURED_SCHEDULER_MODE = STRUCTURED_CONTROL_MODE;

export type SchedulerMode = typeof DURABLE_SCHEDULER_MODE | typeof DURABLE_STRUCTURED_SCHEDULER_MODE | "unsupported";
export type SchedulerExecutionState = "running" | "interrupted" | "completed" | "abandoned";
export type SchedulerWorkItemState = "pending" | "running" | "completed";

export interface DeterministicSchedulerPlan {
  mode: typeof DURABLE_SCHEDULER_MODE;
  nodeIds: string[];
}

export interface UnsupportedSchedulerPlan {
  mode: "unsupported";
  reason: string;
}

export interface DurableStructuredSchedulerPlan {
  mode: typeof DURABLE_STRUCTURED_SCHEDULER_MODE;
  control: StructuredControlPlan;
  /** Every control node in this first durable tranche is host-pure. A later
   * mode will journal model/tool dispatch separately rather than pretending it
   * can replay an ambiguous provider call. */
  recoveryClass: "pure-host";
  stateNodes: Array<{
    nodeId: string;
    loopId: string;
    valueType: RoutingValueDataType;
    maxBytes: number;
  }>;
}

export interface StructuredSchedulerLoopFrame {
  loopId: string;
  activationId: string;
  entryId: string;
  iteration: number;
  iterationId: string;
  enteredAt: number;
  maxIterations: number;
  maxElapsedMs?: number;
  currentInputs: string[];
  plan?: RoutingLoopPlanValue;
}

export interface StructuredSchedulerFrontier {
  protocol: "spaghedag.structured-frontier";
  version: 1;
  nodeId: string;
  incomingEdgeId?: string;
  inputs: string[];
  /** Pure typed-data results already evaluated in this control activation.
   * Persisting them prevents a restart—or the next control node—from silently
   * re-reading a fact and emitting a second logical evaluation. */
  valueCache: Record<string, Record<string, unknown>>;
  /** Activation-local delay registers. They are committed with the same
   * scheduler transaction as the loop-control step that advances them. */
  loopState?: Record<string, StructuredSchedulerLoopStateRecord>;
  controlSteps: number;
  loopStack: StructuredSchedulerLoopFrame[];
  /** Generated before a Loop Region starts so a crash cannot mint a second
   * logical activation identity for the same durable frontier. */
  pendingActivationId?: string;
}

export interface StructuredSchedulerLoopStateRecord {
  nodeId: string;
  loopId: string;
  activationId: string;
  valueType: RoutingValueDataType;
  current: unknown;
  valueId: string;
  valueSha256: string;
  bytes: number;
  committedIteration: number;
}

export type RecoverableSchedulerPlan = DeterministicSchedulerPlan | DurableStructuredSchedulerPlan;
export type SchedulerPlan = RecoverableSchedulerPlan | UnsupportedSchedulerPlan;

export interface SchedulerGenerationRecord {
  taskId: string;
  generation: number;
  mode: SchedulerMode;
  status: SchedulerExecutionState;
  plan: SchedulerPlan;
  frontier?: StructuredSchedulerFrontier;
  unavailableReason?: string;
  finalOutput?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SchedulerWorkItemRecord {
  taskId: string;
  generation: number;
  ordinal: number;
  nodeId: string;
  status: SchedulerWorkItemState;
  inputs: string[];
  outputs?: string[];
  nextNodeId?: string;
  startedAt?: number;
  completedAt?: number;
}

export interface DurableSchedulerSnapshot {
  mode: typeof DURABLE_SCHEDULER_MODE | typeof DURABLE_STRUCTURED_SCHEDULER_MODE;
  status: SchedulerExecutionState;
  plan: RecoverableSchedulerPlan;
  workItems: SchedulerWorkItemRecord[];
  frontier?: StructuredSchedulerFrontier;
}

export interface SchedulerRecoveryAssessment {
  taskId: string;
  generation?: number;
  state: "recoverable" | "unavailable" | "needs_operator";
  reason: string;
  checkpointId?: string;
  frontier?: SchedulerWorkItemRecord;
  structuredFrontier?: StructuredSchedulerFrontier;
}

/** Stable JSON form used for graph/checkpoint/effect hashes. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== "object" || value === null) return value;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(source)
      .sort()
      .map((key) => [key, canonicalize(source[key])]),
  );
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function contentSha256(value: string): string {
  return sha256(Buffer.from(value, "utf8"));
}

export function runtimeEffectId(input: Pick<
  PrepareEffectInput,
  "taskId" | "generation" | "attemptId" | "sourceKind" | "sourceCallId" | "operation"
>): string {
  return sha256([
    "spaghedag.effect.v1",
    input.taskId,
    String(input.generation),
    input.attemptId,
    input.sourceKind,
    input.sourceCallId,
    input.operation,
  ].join("\u0000"));
}

export function effectIntentHash(intent: unknown): string {
  return sha256(canonicalJson(intent));
}

export function checkpointStateHash(state: ExecutionCheckpointState): string {
  return sha256(canonicalJson(state));
}

export const OBSERVATIONAL_CHECKPOINT_COVERAGE = {
  eventSequence: true,
  graphHash: true,
  observedBoundary: true,
  effectIds: true,
  durableWorklist: false,
  branchJoinState: false,
  inputArtifacts: false,
} as const;

export const DURABLE_LINEAR_CHECKPOINT_COVERAGE = {
  eventSequence: true,
  graphHash: true,
  observedBoundary: true,
  effectIds: true,
  durableWorklist: true,
  branchJoinState: true,
  inputArtifacts: true,
  atomicNodeCommit: true,
} as const;

export const DURABLE_STRUCTURED_CHECKPOINT_COVERAGE = {
  ...DURABLE_LINEAR_CHECKPOINT_COVERAGE,
  structuredControlCursor: true,
  loopStack: true,
  loopBounds: true,
  activationIdentity: true,
} as const;

const PURE_STRUCTURED_CONTROL_NODES = new Set([
  "input", "output", "merge", "branch", "switch", "condition", "verdict-router",
  "loop-region", "loop-next", "loop-break", "loop-continue",
]);

const PURE_STRUCTURED_DATA_NODES = new Set([
  "literal", "typed-list", "list-update", "list-length", "list-select", "list-slice",
  "envelope", "envelope-get", "fact-gate", "loop-state", "loop-plan-builder", "loop-plan-gate",
  "compare", "logic", "monitor",
]);

/** Compile a recovery-safe language-v2 interpreter plan. Model, tool, memory,
 * provider-health, approval, and parallel nodes are deliberately rejected
 * until their own dispatch/merge state is journaled. */
export function compileDurableStructuredSchedulerPlan(
  graph: unknown,
): DurableStructuredSchedulerPlan | UnsupportedSchedulerPlan {
  if (typeof graph !== "object" || graph === null || Array.isArray(graph)) {
    return { mode: "unsupported", reason: "graph_snapshot_invalid" };
  }
  const candidate = graph as Partial<Graph>;
  if (candidate.languageVersion !== 2 || !Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) {
    return { mode: "unsupported", reason: "structured_graph_required" };
  }
  const compiled = compileStructuredControlGraph(candidate as Graph);
  if (!compiled.plan || compiled.diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { mode: "unsupported", reason: "structured_graph_does_not_compile" };
  }
  for (const node of candidate.nodes) {
    const controlNode = !PURE_STRUCTURED_DATA_NODES.has(node.type);
    if (controlNode && !PURE_STRUCTURED_CONTROL_NODES.has(node.type)) {
      return { mode: "unsupported", reason: `structured_effect_frontier_not_captured:${node.type}` };
    }
    if (node.type === "condition" && node.config.condition?.signal === "provider-available") {
      return { mode: "unsupported", reason: "structured_live_provider_fact_not_frozen" };
    }
  }
  return {
    mode: DURABLE_STRUCTURED_SCHEDULER_MODE,
    control: compiled.plan,
    recoveryClass: "pure-host",
    stateNodes: candidate.nodes
      .filter((node) => node.type === "loop-state" && node.parentLoopId && node.config.loopState)
      .map((node) => ({
        nodeId: node.id,
        loopId: node.parentLoopId!,
        valueType: structuredClone(node.config.loopState!.valueType),
        maxBytes: node.config.loopState!.maxBytes,
      }))
      .sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
  };
}

export function compileRecoverableSchedulerPlan(graph: unknown): SchedulerPlan {
  const linear = compileDeterministicSchedulerPlan(graph);
  if (linear.mode === DURABLE_SCHEDULER_MODE) return linear;
  const structured = compileDurableStructuredSchedulerPlan(graph);
  return structured.mode === DURABLE_STRUCTURED_SCHEDULER_MODE ? structured : {
    mode: "unsupported",
    reason: structured.reason === "structured_graph_required" ? linear.reason : structured.reason,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ITERATION_ID = /^iteration_[0-9a-f]{64}$/;

export function structuredSchedulerIterationId(activationId: string, iteration: number): string {
  return `iteration_${sha256([
    "spaghedag.loop-iteration.v1",
    activationId,
    String(iteration),
  ].join("\u0000"))}`;
}

export function validateStructuredSchedulerFrontier(
  plan: DurableStructuredSchedulerPlan,
  value: unknown,
): { ok: true; frontier: StructuredSchedulerFrontier } | { ok: false; reason: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "structured_frontier_invalid" };
  }
  const frontier = value as Partial<StructuredSchedulerFrontier>;
  if (frontier.protocol !== "spaghedag.structured-frontier" || frontier.version !== 1) {
    return { ok: false, reason: "structured_frontier_protocol_invalid" };
  }
  if (typeof frontier.nodeId !== "string" || !(frontier.nodeId in plan.control.nodeLoopStacks)) {
    return { ok: false, reason: "structured_frontier_node_invalid" };
  }
  if (frontier.incomingEdgeId !== undefined
    && (typeof frontier.incomingEdgeId !== "string" || !frontier.incomingEdgeId)) {
    return { ok: false, reason: "structured_frontier_edge_invalid" };
  }
  if (!Array.isArray(frontier.inputs)
    || frontier.inputs.length > 1_000
    || !frontier.inputs.every((input) => typeof input === "string" && Buffer.byteLength(input, "utf8") <= 4 * 1024 * 1024)) {
    return { ok: false, reason: "structured_frontier_inputs_invalid" };
  }
  if (!frontier.valueCache
    || typeof frontier.valueCache !== "object"
    || Array.isArray(frontier.valueCache)
    || Object.keys(frontier.valueCache).length > 512
    || Object.keys(frontier.valueCache).some((nodeId) => !(nodeId in plan.control.nodeLoopStacks))
    || Object.values(frontier.valueCache).some((values) => !values || typeof values !== "object" || Array.isArray(values))) {
    return { ok: false, reason: "structured_frontier_value_cache_invalid" };
  }
  try {
    if (Buffer.byteLength(canonicalJson(frontier.valueCache), "utf8") > 8 * 1024 * 1024) {
      return { ok: false, reason: "structured_frontier_value_cache_too_large" };
    }
  } catch {
    return { ok: false, reason: "structured_frontier_value_cache_invalid" };
  }
  const loopState = frontier.loopState ?? {};
  if (!loopState || typeof loopState !== "object" || Array.isArray(loopState)
    || Object.keys(loopState).length > 128) {
    return { ok: false, reason: "structured_frontier_loop_state_invalid" };
  }
  if (!Number.isSafeInteger(frontier.controlSteps)
    || Number(frontier.controlSteps) < 0
    || Number(frontier.controlSteps) >= plan.control.maxControlSteps) {
    return { ok: false, reason: "structured_frontier_control_steps_invalid" };
  }
  if (!Array.isArray(frontier.loopStack) || frontier.loopStack.length > plan.control.maxLoopDepth) {
    return { ok: false, reason: "structured_frontier_loop_stack_invalid" };
  }
  const expectedStack = plan.control.nodeLoopStacks[frontier.nodeId] ?? [];
  if (canonicalJson(frontier.loopStack.map((frame) => frame?.loopId)) !== canonicalJson(expectedStack)) {
    return { ok: false, reason: "structured_frontier_loop_scope_mismatch" };
  }
  const seenActivations = new Set<string>();
  for (let index = 0; index < frontier.loopStack.length; index += 1) {
    const frame = frontier.loopStack[index] as Partial<StructuredSchedulerLoopFrame> | undefined;
    const loop = plan.control.loops.find((candidate) => candidate.loopId === frame?.loopId);
    const expectedParent = index === 0 ? undefined : frontier.loopStack[index - 1]?.loopId;
    if (!frame || !loop || loop.parentLoopId !== expectedParent) {
      return { ok: false, reason: "structured_frontier_loop_lineage_invalid" };
    }
    if (typeof frame.activationId !== "string" || !UUID.test(frame.activationId) || seenActivations.has(frame.activationId)) {
      return { ok: false, reason: "structured_frontier_activation_invalid" };
    }
    seenActivations.add(frame.activationId);
    if (typeof frame.entryId !== "string" || !loop.entries.some((entry) => entry.entryId === frame.entryId)) {
      return { ok: false, reason: "structured_frontier_entry_invalid" };
    }
    const iteration = Number(frame.iteration);
    const maxIterations = Number(frame.maxIterations);
    if (!Number.isSafeInteger(frame.iteration)
      || iteration < 1
      || !Number.isSafeInteger(frame.maxIterations)
      || maxIterations < 1
      || maxIterations > loop.maxIterations
      || iteration > maxIterations) {
      return { ok: false, reason: "structured_frontier_iteration_invalid" };
    }
    if (typeof frame.iterationId !== "string"
      || !ITERATION_ID.test(frame.iterationId)
      || frame.iterationId !== structuredSchedulerIterationId(frame.activationId, iteration)) {
      return { ok: false, reason: "structured_frontier_iteration_identity_invalid" };
    }
    if (!Number.isSafeInteger(frame.enteredAt) || Number(frame.enteredAt) < 0) {
      return { ok: false, reason: "structured_frontier_entered_at_invalid" };
    }
    if (frame.maxElapsedMs !== undefined
      && (!Number.isSafeInteger(frame.maxElapsedMs)
        || Number(frame.maxElapsedMs) < 1
        || (loop.maxElapsedMs !== undefined && Number(frame.maxElapsedMs) > loop.maxElapsedMs))) {
      return { ok: false, reason: "structured_frontier_elapsed_bound_invalid" };
    }
    if (!Array.isArray(frame.currentInputs)
      || !frame.currentInputs.every((input) => typeof input === "string")) {
      return { ok: false, reason: "structured_frontier_loop_inputs_invalid" };
    }
    if (frame.plan !== undefined) {
      if (!isRoutingLoopPlanValue(frame.plan)
        || frame.plan.targetLoopId !== frame.loopId
        || frame.plan.entryId !== frame.entryId
        || maxIterations > frame.plan.bounds.maxIterations
        || (frame.plan.bounds.maxElapsedMs !== undefined
          && (frame.maxElapsedMs === undefined || frame.maxElapsedMs > frame.plan.bounds.maxElapsedMs))) {
        return { ok: false, reason: "structured_frontier_bound_plan_invalid" };
      }
    }
  }
  let loopStateBytes = 0;
  // Pre-loop-state scheduler plans may still be present in durable journals.
  // Treat their missing manifest as an empty one so recovery fails closed on
  // any unexpected state record without throwing while validating the plan.
  const stateNodes = Array.isArray(plan.stateNodes) ? plan.stateNodes : [];
  for (const [key, rawState] of Object.entries(loopState)) {
    const state = rawState as Partial<StructuredSchedulerLoopStateRecord>;
    const owner = stateNodes.find((candidate) => candidate.nodeId === state.nodeId);
    const frame = frontier.loopStack.find((item) => item.activationId === state.activationId);
    if (!key || key.length > 256
      || !owner
      || state.loopId !== owner.loopId
      || !frame
      || frame.loopId !== state.loopId
      || key !== `${state.activationId}:${state.nodeId}`
      || canonicalJson(state.valueType) !== canonicalJson(owner.valueType)
      || !routingValueMatchesType(state.current, owner.valueType)
      || typeof state.valueId !== "string"
      || !/^state_[0-9a-f]{64}$/.test(state.valueId)
      || typeof state.valueSha256 !== "string"
      || !/^[0-9a-f]{64}$/.test(state.valueSha256)
      || !Number.isSafeInteger(state.bytes)
      || Number(state.bytes) < 0
      || Number(state.bytes) > owner.maxBytes
      || !Number.isSafeInteger(state.committedIteration)
      || Number(state.committedIteration) < 0
      || Number(state.committedIteration) > frame.iteration) {
      return { ok: false, reason: "structured_frontier_loop_state_invalid" };
    }
    let encoded: string;
    try { encoded = canonicalJson(state.current); }
    catch { return { ok: false, reason: "structured_frontier_loop_state_invalid" }; }
    const bytes = Buffer.byteLength(encoded, "utf8");
    const digest = sha256(encoded);
    if (bytes !== state.bytes || digest !== state.valueSha256 || state.valueId !== `state_${digest}`) {
      return { ok: false, reason: "structured_frontier_loop_state_hash_invalid" };
    }
    loopStateBytes += bytes;
    if (loopStateBytes > 8 * 1024 * 1024) {
      return { ok: false, reason: "structured_frontier_loop_state_too_large" };
    }
  }
  if (frontier.pendingActivationId !== undefined) {
    const nodeIsLoop = plan.control.loops.some((loop) => loop.loopId === frontier.nodeId);
    if (!nodeIsLoop
      || typeof frontier.pendingActivationId !== "string"
      || !UUID.test(frontier.pendingActivationId)
      || seenActivations.has(frontier.pendingActivationId)) {
      return { ok: false, reason: "structured_frontier_pending_activation_invalid" };
    }
  }
  return { ok: true, frontier: frontier as StructuredSchedulerFrontier };
}

/**
 * Compile the deliberately small recovery-safe scheduler subset.
 *
 * These nodes are pure and synchronous, and a single linear path has no join,
 * branch, approval, provider, memory, or external-effect state to reconstruct.
 * Everything else remains on the recursive scheduler and is explicitly not
 * advertised as recoverable.
 */
export function compileDeterministicSchedulerPlan(
  graph: unknown,
): DeterministicSchedulerPlan | UnsupportedSchedulerPlan {
  if (typeof graph !== "object" || graph === null || Array.isArray(graph)) {
    return { mode: "unsupported", reason: "graph_snapshot_invalid" };
  }
  const candidate = graph as Partial<Graph>;
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) {
    return { mode: "unsupported", reason: "graph_snapshot_invalid" };
  }
  const supported = new Set(["input", "merge", "output"]);
  if (candidate.nodes.length === 0) {
    return { mode: "unsupported", reason: "graph_has_no_nodes" };
  }
  const byId = new Map<string, Graph["nodes"][number]>();
  for (const node of candidate.nodes) {
    if (!node || typeof node.id !== "string" || !node.id || byId.has(node.id)) {
      return { mode: "unsupported", reason: "graph_node_identity_invalid" };
    }
    if (!supported.has(node.type)) {
      return { mode: "unsupported", reason: `unsupported_node:${node.type}` };
    }
    byId.set(node.id, node);
  }
  const inputs = candidate.nodes.filter((node) => node.type === "input");
  const outputs = candidate.nodes.filter((node) => node.type === "output");
  if (inputs.length !== 1 || outputs.length !== 1) {
    return { mode: "unsupported", reason: "linear_graph_requires_one_input_and_output" };
  }
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const edge of candidate.edges) {
    if (
      !edge
      || edge.channel === "data"
      || edge.kind !== "success"
      || !byId.has(edge.from)
      || !byId.has(edge.to)
    ) {
      return { mode: "unsupported", reason: "linear_graph_has_unsupported_edge" };
    }
    const targets = outgoing.get(edge.from) ?? [];
    targets.push(edge.to);
    outgoing.set(edge.from, targets);
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  const input = inputs[0];
  const output = outputs[0];
  if (!input || !output || (incoming.get(input.id) ?? 0) !== 0) {
    return { mode: "unsupported", reason: "linear_graph_input_has_predecessor" };
  }
  const nodeIds: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = input.id;
  while (current) {
    if (seen.has(current)) return { mode: "unsupported", reason: "linear_graph_cycle" };
    seen.add(current);
    nodeIds.push(current);
    const targets: string[] = outgoing.get(current) ?? [];
    if (targets.length > 1) {
      return { mode: "unsupported", reason: "linear_graph_branches" };
    }
    current = targets[0];
  }
  if (nodeIds.at(-1) !== output.id || (outgoing.get(output.id)?.length ?? 0) !== 0) {
    return { mode: "unsupported", reason: "linear_graph_does_not_end_at_output" };
  }
  if (seen.size !== candidate.nodes.length) {
    return { mode: "unsupported", reason: "linear_graph_has_unreachable_nodes" };
  }
  for (const nodeId of nodeIds.slice(1)) {
    if ((incoming.get(nodeId) ?? 0) !== 1) {
      return { mode: "unsupported", reason: "linear_graph_has_join" };
    }
  }
  return { mode: DURABLE_SCHEDULER_MODE, nodeIds };
}
