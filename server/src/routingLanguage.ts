import type {
  EdgeChannel,
  Graph,
  GraphEdge,
  GraphNode,
  GraphNodeConfig,
  NodeType,
  RoutingAssessmentValue,
  RoutingDataType,
  RoutingEvidenceRef,
  RoutingModelFitSnapshot,
  RoutingModelResultValue,
  RoutingSynthesisValue,
  RoutingValueDataType,
} from "./types.js";
import { compileStructuredControlGraph } from "./structuredControl.js";

/** Canonical node catalog consumed by the editor, compiler-reference generator, and drift tests. */
export const ROUTING_NODE_TYPES = [
  "input", "task-profile", "provider-state", "literal", "typed-list", "list-update",
  "list-length", "list-select", "list-slice", "envelope", "envelope-get", "fact-gate",
  "verdict-router", "loop-region", "loop-state", "loop-next", "loop-break", "loop-continue",
  "loop-plan-builder", "loop-plan-gate", "compare", "logic", "branch", "switch", "monitor",
  "memory-recall", "model-fit", "model-map", "rubric-examiner", "synthesis-judge",
  "model-experiment", "memory-write", "reflection", "condition", "classify", "adaptive",
  "model", "review", "fanout", "merge", "output",
] as const satisfies readonly NodeType[];
export const ROUTING_NODE_TYPES_EXHAUSTIVE: Exclude<NodeType, typeof ROUTING_NODE_TYPES[number]> extends never ? true : never = true;

export interface RoutingConfigReferenceField {
  path: string;
  rule: string;
}

/** Type-exhaustive root schema catalog: adding a config field breaks compilation until documented. */
export const ROUTING_CONFIG_ROOT_KEYS = [
  "provider", "model", "effort", "role", "timeoutSec", "agentProfile", "runtime",
  "permissionPolicy", "sessionMode", "browserMode", "extensionIds", "extensionArgs",
  "implicitExtensions", "mcpServers", "workspaceIsolation", "classes", "classifierModel",
  "condition", "strategy", "maxParallel", "fanoutFailurePolicy", "maxWaves",
  "independentReview", "maxGoalContinuations", "literalType", "literalValue", "typedList", "listUpdate",
  "listSelect", "listSlice", "envelope", "envelopeGet", "factGate", "loopState",
  "loopPlan", "loopPlanGate", "loop", "comparison", "logic", "providerState", "cases",
  "memoryRecall", "modelFit", "modelMap", "verdictRouter", "rubricExaminer",
  "synthesisJudge", "modelExperiment", "memoryWrite", "reflection",
] as const satisfies readonly (keyof GraphNodeConfig)[];
export const ROUTING_CONFIG_ROOT_KEYS_EXHAUSTIVE: Exclude<keyof GraphNodeConfig, typeof ROUTING_CONFIG_ROOT_KEYS[number]> extends never ? true : never = true;

export const ROUTING_COMMON_CONFIG_REFERENCE: readonly RoutingConfigReferenceField[] = [
  { path: "provider/model", rule: "optional fixed lane identity; machine authors may not set or change pins" },
  { path: "effort", rule: "adapter-supported reasoning effort" },
  { path: "role", rule: "bounded lane instruction" },
  { path: "timeoutSec", rule: "positive bounded execution timeout" },
  { path: "agentProfile", rule: "immutable profile/revision/digest reference" },
  { path: "runtime", rule: "legacy|acp execution runtime; machine authors may not set or change it" },
  { path: "permissionPolicy", rule: "ask|allow|deny|auto authority ceiling; machine authors may not set or change it" },
  { path: "sessionMode", rule: "bounded adapter session mode" },
  { path: "browserMode", rule: "off|headless|headed" },
  { path: "extensionIds/extensionArgs/implicitExtensions", rule: "bounded frozen extension selection and arguments" },
  { path: "mcpServers", rule: "inherit|none|explicit with stable server IDs" },
  { path: "workspaceIsolation", rule: "shared|git-worktree where supported" },
  { path: "classes/classifierModel", rule: "bounded classifier routes and optional classifier pin" },
  { path: "condition", rule: "bounded signal/operator/value/provider predicate" },
  { path: "strategy", rule: "balanced|quality|throughput" },
  { path: "maxParallel/fanoutFailurePolicy", rule: "finite concurrency plus fail_fast|collect_all settlement" },
  { path: "maxWaves/independentReview", rule: "finite adaptive revision waves and independent-review toggle" },
  { path: "maxGoalContinuations", rule: "0..8 bounded same-session goal continuations for execute lanes" },
];

const ROUTING_CONFIG_REFERENCE: Partial<Record<NodeType, readonly RoutingConfigReferenceField[]>> = {
  literal: [{ path: "literalType", rule: "routing atomic type" }, { path: "literalValue", rule: "JSON-safe value matching literalType" }],
  "typed-list": [{ path: "typedList", rule: "itemType plus at most 256 unique items / 256 KiB" }],
  "list-update": [{ path: "listUpdate", rule: "typed append, prepend, remove-first, or remove-all" }],
  "list-select": [{ path: "listSelect", rule: "itemType, optional non-negative index, missing unknown|error" }],
  "list-slice": [{ path: "listSlice", rule: "itemType, start >= 0, count 1..256" }],
  envelope: [{ path: "envelope", rule: "itemType plus at most 256 unique entries / 256 KiB" }],
  "envelope-get": [{ path: "envelopeGet", rule: "itemType, stable key, missing unknown|error" }],
  "fact-gate": [{ path: "factGate", rule: "bounded deterministic operator, expected value, explicit missing policy" }],
  "verdict-router": [{ path: "verdictRouter.facet", rule: "verdict|completion|objective|operator-decisions" }],
  "loop-region": [{ path: "loop", rule: "finite maxIterations, optional maxElapsedMs, named entries/exits" }],
  "loop-state": [{ path: "loopState", rule: "concrete valueType and maxBytes 1 KiB..4 MiB" }],
  "loop-plan-builder": [{ path: "loopPlan", rule: "target/entry, purpose, maxIterations 1..100000, <=64 conditions" }],
  "loop-plan-gate": [{ path: "loopPlanGate.conditionId", rule: "stable condition id from the active plan" }],
  compare: [{ path: "comparison.operator", rule: "equals|not-equals|contains|greater-than|at-least|less-than|at-most" }],
  logic: [{ path: "logic.operator", rule: "and|or|xor|not" }],
  switch: [{ path: "cases", rule: "bounded unique named control outputs" }],
  "provider-state": [{ path: "providerState.provider", rule: "configured provider id" }],
  "memory-recall": [{ path: "memoryRecall", rule: "scope project|global|both with bounded optional query/taskKind" }],
  "model-fit": [{ path: "modelFit", rule: "scope/context/stage and bounded provider/model/tool allowlists" }],
  "model-map": [{ path: "modelMap", rule: "stage, maxCandidates 1..16, maxParallel 1..4; execute is exactly 1x1" }],
  "rubric-examiner": [{ path: "rubricExaminer", rule: "bounded rubric, selection policy, stage, threshold 0..1, fail-closed unknown policy" }],
  "synthesis-judge": [{ path: "synthesisJudge", rule: "bounded rubric/instruction, selection policy, threshold 0..1, fail-closed unknown policy" }],
  "model-experiment": [{ path: "modelExperiment", rule: "mode/stage, bounded candidates, value threshold, cooldown" }],
  "memory-write": [{ path: "memoryWrite", rule: "scope, kind, bounded title/tags/confidence" }],
  reflection: [{ path: "reflection", rule: "cadence, observation interval, optional fixed reviewer, bounded entries" }],
  condition: [{ path: "condition", rule: "bounded signal/operator/value/provider predicate" }],
  classify: [{ path: "classes", rule: "bounded named routes" }, { path: "classifierModel", rule: "optional explicit provider/model" }],
  adaptive: [{ path: "strategy", rule: "balanced|quality|throughput" }, { path: "maxParallel", rule: "bounded fan-out" }, { path: "maxWaves", rule: "bounded revision waves" }],
  model: [{ path: "provider/model", rule: "optional explicit pin or typed candidate input" }, { path: "runtime/permissionPolicy", rule: "explicit execution authority" }],
  review: [{ path: "provider/model", rule: "optional explicit pin or typed candidate input" }, { path: "runtime/permissionPolicy", rule: "explicit execution authority" }],
  fanout: [{ path: "maxParallel", rule: "1..16" }, { path: "fanoutFailurePolicy", rule: "fail_fast|collect_all" }],
};

export function getRoutingConfigReference(type: NodeType): readonly RoutingConfigReferenceField[] {
  return ROUTING_CONFIG_REFERENCE[type] ?? [];
}

export type PortDirection = "input" | "output";

export interface RoutingPort {
  id: string | null;
  direction: PortDirection;
  channel: EdgeChannel;
  dataType: RoutingDataType;
  label: string;
  required?: boolean;
  maxConnections?: number;
}

export interface GraphDiagnostic {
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

export interface ConnectionContract {
  valid: boolean;
  channel: EdgeChannel;
  dataType: RoutingDataType;
  reason?: string;
}

const controlInput = (id: string | null = null, label = "in"): RoutingPort => ({
  id,
  direction: "input",
  channel: "control",
  dataType: "control",
  label,
});

const controlOutput = (id: string | null = null, label = "next"): RoutingPort => ({
  id,
  direction: "output",
  channel: "control",
  dataType: "control",
  label,
});

const dataInput = (
  id: string,
  label: string,
  dataType: RoutingDataType,
  required = true,
): RoutingPort => ({
  id,
  direction: "input",
  channel: "data",
  dataType,
  label,
  required,
  maxConnections: 1,
});

const dataOutput = (id: string, label: string, dataType: RoutingDataType): RoutingPort => ({
  id,
  direction: "output",
  channel: "data",
  dataType,
  label,
});

const ROUTING_ATOMIC_TYPES = new Set([
  "text",
  "number",
  "boolean",
  "json",
  "model-candidate",
  "model-result",
  "synthesis",
  "work-item",
  "evidence",
  "assessment",
  "loop-condition",
  "loop-plan",
  "memory-snapshot",
  "model-fit",
  "budget-snapshot",
  "tool-result",
  "workspace-state",
  "unknown",
]);

export function isRoutingValueDataType(value: unknown, depth = 0): value is RoutingValueDataType {
  if (typeof value === "string") return ROUTING_ATOMIC_TYPES.has(value);
  if (!value || typeof value !== "object" || Array.isArray(value) || depth >= 4) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "record") {
    return record.name === undefined || (typeof record.name === "string" && record.name.length <= 64);
  }
  if (record.kind !== "list" && record.kind !== "envelope") return false;
  return record.item === "any" || isRoutingValueDataType(record.item, depth + 1);
}

export function routingDataTypeKey(type: RoutingDataType): string {
  if (typeof type === "string") return type;
  if (type.kind === "record") return type.name ? `record<${type.name}>` : "record";
  return `${type.kind}<${type.item === "any" ? "any" : routingDataTypeKey(type.item)}>`;
}

export function routingDataTypesCompatible(source: RoutingDataType, target: RoutingDataType): boolean {
  if (source === "any" || target === "any") return true;
  if (typeof source === "string" || typeof target === "string") return source === target;
  if (source.kind !== target.kind) return false;
  if (source.kind === "record" && target.kind === "record") {
    return !source.name || !target.name || source.name === target.name;
  }
  if (source.kind === "record" || target.kind === "record") return false;
  return routingDataTypesCompatible(source.item, target.item);
}

export function routingValueMatchesType(
  value: unknown,
  type: RoutingValueDataType | "any",
  depth = 0,
): boolean {
  if (type === "any" || type === "json") return true;
  if (depth >= 6) return false;
  if (typeof type === "string") {
    if (type === "text") return typeof value === "string";
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    if (type === "boolean") return typeof value === "boolean";
    if (type === "unknown") {
      return Boolean(value && typeof value === "object" && !Array.isArray(value)
        && (value as Record<string, unknown>).protocol === "spaghedag.unknown");
    }
    if (type === "loop-condition") return isRoutingLoopConditionValue(value);
    if (type === "loop-plan") return isRoutingLoopPlanValue(value);
    if (type === "model-fit") return isRoutingModelFitSnapshot(value);
    if (type === "model-result") return isRoutingModelResultValue(value);
    if (type === "synthesis") return isRoutingSynthesisValue(value);
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  }
  if (type.kind === "record") return Boolean(value && typeof value === "object" && !Array.isArray(value));
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (type.kind === "list") {
    if (record.protocol !== "spaghedag.typed-list" || record.version !== 1 || typeof record.valueId !== "string" || !record.valueId || !Array.isArray(record.items)) return false;
    return record.items.every((item) => Boolean(item && typeof item === "object" && !Array.isArray(item)
      && routingValueMatchesType((item as Record<string, unknown>).value, type.item, depth + 1)));
  }
  if (record.protocol !== "spaghedag.data-envelope" || record.version !== 1 || typeof record.valueId !== "string" || !record.valueId || !Array.isArray(record.entries)) return false;
  return record.entries.every((entry) => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)
    && routingValueMatchesType((entry as Record<string, unknown>).value, type.item, depth + 1)));
}

const LOOP_CONDITION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const LOOP_FACT_OPERATORS = new Set([
  "equals", "not-equals", "contains", "greater-than", "at-least",
  "less-than", "at-most", "exists", "is-known", "is-unknown",
]);

export function isRoutingLoopConditionValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const condition = value as Record<string, unknown>;
  return condition.protocol === "spaghedag.loop-condition"
    && condition.version === 1
    && typeof condition.conditionId === "string" && LOOP_CONDITION_ID.test(condition.conditionId)
    && typeof condition.label === "string" && condition.label.trim().length > 0 && condition.label.length <= 160
    && typeof condition.operator === "string" && LOOP_FACT_OPERATORS.has(condition.operator)
    && (condition.missing === "unknown" || condition.missing === "error")
    && (condition.reason === undefined || (typeof condition.reason === "string" && condition.reason.length <= 1_000));
}

export function isRoutingLoopPlanValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  const bounds = plan.bounds as Record<string, unknown> | undefined;
  const conditions = Array.isArray(plan.conditions) ? plan.conditions : undefined;
  return plan.protocol === "spaghedag.loop-plan"
    && plan.version === 1
    && typeof plan.planId === "string" && /^loopplan_[0-9a-f]{64}$/.test(plan.planId)
    && typeof plan.purpose === "string" && plan.purpose.trim().length > 0 && plan.purpose.length <= 2_000
    && typeof plan.targetLoopId === "string" && LOOP_CONDITION_ID.test(plan.targetLoopId)
    && typeof plan.entryId === "string" && LOOP_CONDITION_ID.test(plan.entryId)
    && Boolean(bounds)
    && Number.isSafeInteger(bounds?.maxIterations) && Number(bounds?.maxIterations) >= 1 && Number(bounds?.maxIterations) <= 100_000
    && (bounds?.maxElapsedMs === undefined || (Number.isSafeInteger(bounds.maxElapsedMs) && Number(bounds.maxElapsedMs) >= 1 && Number(bounds.maxElapsedMs) <= 2_592_000_000))
    && Boolean(conditions) && conditions!.length <= 64
    && new Set(conditions!.map((candidate) => (candidate as Record<string, unknown>)?.conditionId)).size === conditions!.length
    && conditions!.every(isRoutingLoopConditionValue)
    && (plan.workItems === undefined || routingValueMatchesType(plan.workItems, { kind: "list", item: "work-item" }, 1))
    && (plan.modelCandidates === undefined || routingValueMatchesType(plan.modelCandidates, { kind: "list", item: "model-candidate" }, 1))
    && (plan.bindings === undefined || routingValueMatchesType(plan.bindings, { kind: "envelope", item: "any" }, 1));
}

export function isRoutingModelFitSnapshot(value: unknown): value is RoutingModelFitSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  if (snapshot.protocol !== "spaghedag.model-fit" || snapshot.version !== 1
    || typeof snapshot.snapshotId !== "string" || !/^modelfit_[0-9a-f]{64}$/.test(snapshot.snapshotId)
    || typeof snapshot.digest !== "string" || !/^[0-9a-f]{64}$/.test(snapshot.digest)
    || !Number.isSafeInteger(snapshot.asOf) || Number(snapshot.asOf) < 0
    || typeof snapshot.projectKey !== "string"
    || typeof snapshot.taskKind !== "string" || !snapshot.taskKind
    || typeof snapshot.taskCategory !== "string" || !snapshot.taskCategory
    || typeof snapshot.projectArea !== "string" || !snapshot.projectArea
    || !(new Set(["route", "plan", "propose", "judge", "execute", "verify"])).has(String(snapshot.stage))
    || !(new Set(["project", "global", "both"])).has(String(snapshot.scope))
    || !(snapshot.costBasis === "unavailable" || snapshot.costBasis === "time-token-proxy")
    || !Array.isArray(snapshot.warnings) || snapshot.warnings.length > 64 || !snapshot.warnings.every((item) => typeof item === "string" && item.length <= 1_000)
    || !Array.isArray(snapshot.candidates) || snapshot.candidates.length > 128) return false;
  const candidates = snapshot.candidates as Array<Record<string, unknown>>;
  const keys = new Set<string>();
  const providers = new Set(["claude", "codex", "kimi", "kimi-api", "glm"]);
  const optionalRatio = (item: unknown): boolean => item === undefined || (typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= 1);
  const optionalNonnegative = (item: unknown): boolean => item === undefined || (typeof item === "number" && Number.isFinite(item) && item >= 0);
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)
      || typeof candidate.provider !== "string" || !providers.has(candidate.provider)
      || typeof candidate.model !== "string" || !candidate.model || candidate.model.length > 256
      || (candidate.effort !== undefined && (typeof candidate.effort !== "string" || candidate.effort.length > 80))
      || typeof candidate.adjustment !== "number" || !Number.isFinite(candidate.adjustment)
      || typeof candidate.confidence !== "number" || candidate.confidence < 0 || candidate.confidence > 1
      || typeof candidate.effectiveSamples !== "number" || !Number.isFinite(candidate.effectiveSamples) || candidate.effectiveSamples < 0
      || typeof candidate.exactSamples !== "number" || !Number.isFinite(candidate.exactSamples) || candidate.exactSamples < 0
      || typeof candidate.judgedSamples !== "number" || !Number.isFinite(candidate.judgedSamples) || candidate.judgedSamples < 0
      || typeof candidate.projectSamples !== "number" || !Number.isFinite(candidate.projectSamples) || candidate.projectSamples < 0
      || typeof candidate.crossProjectSamples !== "number" || !Number.isFinite(candidate.crossProjectSamples) || candidate.crossProjectSamples < 0
      || !optionalRatio(candidate.successRate) || !optionalRatio(candidate.successLow) || !optionalRatio(candidate.successHigh) || !optionalRatio(candidate.quality)
      || !optionalNonnegative(candidate.averageDurationMs) || !optionalNonnegative(candidate.averageTokens)
      || typeof candidate.known !== "boolean"
      || !Array.isArray(candidate.reasons) || candidate.reasons.length > 64 || !candidate.reasons.every((item) => typeof item === "string" && item.length <= 1_000)) return false;
    const key = `${candidate.provider}/${candidate.model}/${candidate.effort ?? ""}`;
    if (keys.has(key)) return false;
    keys.add(key);
  }
  if (snapshot.preferred !== undefined) {
    const preferred = snapshot.preferred as Record<string, unknown>;
    if (!preferred || typeof preferred !== "object" || Array.isArray(preferred)
      || typeof preferred.provider !== "string" || !providers.has(preferred.provider)
      || typeof preferred.model !== "string" || !preferred.model || preferred.model.length > 256
      || (preferred.effort !== undefined && typeof preferred.effort !== "string")) return false;
  }
  return true;
}

export function isRoutingModelResultValue(value: unknown): value is RoutingModelResultValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  const usage = result.usage as Record<string, unknown> | undefined;
  const allowedKeys = new Set([
    "protocol", "version", "resultId", "batchId", "sourceItemId", "provider", "model",
    "effort", "status", "output", "outputTruncated", "usage", "durationMs", "error",
  ]);
  return Object.keys(result).every((key) => allowedKeys.has(key))
    && result.protocol === "spaghedag.model-result"
    && result.version === 1
    && typeof result.resultId === "string" && /^modelresult_[0-9a-f]{64}$/.test(result.resultId)
    && typeof result.batchId === "string" && /^modelbatch_[0-9a-f]{64}$/.test(result.batchId)
    && typeof result.sourceItemId === "string" && Boolean(result.sourceItemId) && Buffer.byteLength(result.sourceItemId) <= 512
    && typeof result.provider === "string" && ["claude", "codex", "kimi", "kimi-api", "glm"].includes(result.provider)
    && typeof result.model === "string" && Boolean(result.model) && Buffer.byteLength(result.model) <= 256
    && (result.effort === undefined || (typeof result.effort === "string" && Boolean(result.effort) && Buffer.byteLength(result.effort) <= 80))
    && (result.status === "ok" || result.status === "limit" || result.status === "error")
    && typeof result.output === "string" && Buffer.byteLength(result.output) <= 128 * 1024
    && typeof result.outputTruncated === "boolean"
    && Boolean(usage) && !Array.isArray(usage) && Object.keys(usage!).every((key) => key === "inputTokens" || key === "outputTokens")
    && Number.isSafeInteger(usage?.inputTokens) && Number(usage?.inputTokens) >= 0
    && Number.isSafeInteger(usage?.outputTokens) && Number(usage?.outputTokens) >= 0
    && typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0
    && (result.error === undefined || (typeof result.error === "string" && Buffer.byteLength(result.error) <= 4_000));
}

function isRoutingEvidenceRef(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  const allowedKeys = new Set(["evidenceId", "kind", "summary", "eventSeq", "artifactId"]);
  return Object.keys(evidence).every((key) => allowedKeys.has(key))
    && typeof evidence.evidenceId === "string" && Boolean(evidence.evidenceId) && Buffer.byteLength(evidence.evidenceId) <= 512
    && typeof evidence.kind === "string" && ["event", "test", "artifact", "assessment", "operator"].includes(evidence.kind)
    && typeof evidence.summary === "string" && Boolean(evidence.summary.trim()) && Buffer.byteLength(evidence.summary) <= 2_000
    && (evidence.eventSeq === undefined || (Number.isSafeInteger(evidence.eventSeq) && Number(evidence.eventSeq) > 0))
    && (evidence.artifactId === undefined || (typeof evidence.artifactId === "string" && Boolean(evidence.artifactId) && Buffer.byteLength(evidence.artifactId) <= 512));
}

function isRoutingOperatorDecision(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = value as Record<string, unknown>;
  return Object.keys(decision).every((key) => key === "id" || key === "title" || key === "detail" || key === "blocking")
    && typeof decision.id === "string" && Boolean(decision.id.trim()) && Buffer.byteLength(decision.id) <= 200
    && typeof decision.title === "string" && Boolean(decision.title.trim()) && Buffer.byteLength(decision.title) <= 240
    && typeof decision.detail === "string" && Boolean(decision.detail.trim()) && Buffer.byteLength(decision.detail) <= 2_000
    && (decision.blocking === undefined || typeof decision.blocking === "boolean");
}

function isRoutingAssessmentValue(value: unknown): value is RoutingAssessmentValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const assessment = value as Record<string, unknown>;
  const allowedKeys = new Set([
    "protocol", "version", "assessmentId", "verdict", "score", "reason", "evidence",
    "objective", "completion", "operatorDecisions", "workItems",
  ]);
  const operatorDecisions = Array.isArray(assessment.operatorDecisions)
    ? assessment.operatorDecisions
    : undefined;
  const workItems = Array.isArray(assessment.workItems)
    ? assessment.workItems as unknown[]
    : undefined;
  return Object.keys(assessment).every((key) => allowedKeys.has(key))
    && assessment.protocol === "spaghedag.assessment"
    && assessment.version === 1
    && typeof assessment.assessmentId === "string" && /^assessment_[0-9a-f]{64}$/.test(assessment.assessmentId)
    && (assessment.verdict === "pass" || assessment.verdict === "fail" || assessment.verdict === "unknown")
    && (assessment.score === undefined || (typeof assessment.score === "number" && Number.isFinite(assessment.score) && assessment.score >= 0 && assessment.score <= 1))
    && (assessment.objective === undefined || assessment.objective === "artifact" || assessment.objective === "informational")
    && (assessment.completion === undefined || assessment.completion === "delivered" || assessment.completion === "advisory")
    && (operatorDecisions === undefined
      || (operatorDecisions.length <= 32
        && operatorDecisions.every(isRoutingOperatorDecision)
        && new Set(operatorDecisions.map((item) => (item as { id: string }).id)).size === operatorDecisions.length))
    && (workItems === undefined
      || (workItems.length <= 16
        && workItems.every((item) => typeof item === "string" && Boolean(item.trim()) && Buffer.byteLength(item) <= 2_000)
        && new Set(workItems).size === workItems.length))
    && typeof assessment.reason === "string" && Boolean(assessment.reason.trim()) && Buffer.byteLength(assessment.reason) <= 4_000
    && Array.isArray(assessment.evidence) && assessment.evidence.length <= 64
    && assessment.evidence.every(isRoutingEvidenceRef)
    && new Set(assessment.evidence.map((item) => (item as RoutingEvidenceRef).evidenceId)).size === assessment.evidence.length;
}

export function isRoutingSynthesisValue(value: unknown): value is RoutingSynthesisValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const synthesis = value as Record<string, unknown>;
  const assessment = synthesis.assessment;
  const judge = synthesis.judge as Record<string, unknown> | undefined;
  const sourceResultIds = Array.isArray(synthesis.sourceResultIds) ? synthesis.sourceResultIds : undefined;
  const contributions = Array.isArray(synthesis.contributions) ? synthesis.contributions : undefined;
  const allowedKeys = new Set([
    "protocol", "version", "synthesisId", "text", "assessment", "sourceResultIds",
    "contributions", "judge", "rubricSha256",
  ]);
  const sourceSet = sourceResultIds ? new Set(sourceResultIds) : undefined;
  const contributionIds = contributions?.map((item) => (item as Record<string, unknown>)?.resultId);
  return Object.keys(synthesis).every((key) => allowedKeys.has(key))
    && synthesis.protocol === "spaghedag.synthesis"
    && synthesis.version === 1
    && typeof synthesis.synthesisId === "string" && /^synthesis_[0-9a-f]{64}$/.test(synthesis.synthesisId)
    && typeof synthesis.text === "string" && Boolean(synthesis.text.trim()) && Buffer.byteLength(synthesis.text) <= 256 * 1024
    && isRoutingAssessmentValue(assessment)
    && Boolean(sourceResultIds) && sourceResultIds!.length <= 32
    && sourceResultIds!.every((id) => typeof id === "string" && /^modelresult_[0-9a-f]{64}$/.test(id))
    && new Set(sourceResultIds!).size === sourceResultIds!.length
    && (assessment as RoutingAssessmentValue).evidence.length === sourceResultIds!.length
    && (assessment as RoutingAssessmentValue).evidence.every((item) => sourceSet!.has(item.evidenceId))
    && (sourceResultIds!.length > 0 || (assessment as RoutingAssessmentValue).verdict === "unknown")
    && Boolean(contributions) && contributions!.length === sourceResultIds!.length
    && contributions!.every((item) => Boolean(item && typeof item === "object" && !Array.isArray(item)
      && Object.keys(item as Record<string, unknown>).every((key) => key === "resultId" || key === "summary")
      && typeof (item as Record<string, unknown>).resultId === "string"
      && sourceSet!.has((item as Record<string, unknown>).resultId)
      && typeof (item as Record<string, unknown>).summary === "string"
      && Boolean(String((item as Record<string, unknown>).summary).trim())
      && Buffer.byteLength(String((item as Record<string, unknown>).summary)) <= 2_000))
    && new Set(contributionIds).size === contributionIds?.length
    && contributionIds!.every((id) => sourceSet!.has(id))
    && Boolean(judge) && !Array.isArray(judge) && Object.keys(judge!).every((key) => key === "provider" || key === "model" || key === "effort")
    && typeof judge?.provider === "string" && ["claude", "codex", "kimi", "kimi-api", "glm"].includes(String(judge.provider))
    && typeof judge?.model === "string" && Boolean(judge.model) && Buffer.byteLength(String(judge.model)) <= 256
    && (judge?.effort === undefined || (typeof judge.effort === "string" && Boolean(judge.effort) && Buffer.byteLength(judge.effort) <= 80))
    && typeof synthesis.rubricSha256 === "string" && /^[0-9a-f]{64}$/.test(synthesis.rubricSha256);
}

function configuredItemType(value: unknown): RoutingValueDataType | "any" {
  return value === "any" || isRoutingValueDataType(value) ? value : "any";
}

function listType(item: unknown): RoutingDataType {
  return { kind: "list", item: configuredItemType(item) };
}

function envelopeType(item: unknown): RoutingDataType {
  return { kind: "envelope", item: configuredItemType(item) };
}

/**
 * The routing language deliberately gives control and values different ports.
 * Control travels vertically through agent stages; typed values travel across
 * the canvas into comparisons, Boolean operators and routers.
 */
export function getRoutingPorts(node: GraphNode): RoutingPort[] {
  switch (node.type) {
    case "input":
      return [controlOutput()];
    case "task-profile":
      return [
        dataOutput("prompt", "prompt", "text"),
        dataOutput("complexity", "complexity", "number"),
        dataOutput("taskKind", "task kind", "text"),
        dataOutput("requiresBrowser", "needs browser", "boolean"),
        dataOutput("requiresVision", "needs vision", "boolean"),
        dataOutput("parallelBeneficial", "parallel useful", "boolean"),
        dataOutput("profile", "full profile", "json"),
      ];
    case "provider-state":
      return [
        dataOutput("provider", "provider", "text"),
        dataOutput("available", "available", "boolean"),
        dataOutput("active", "active", "number"),
        dataOutput("queued", "queued", "number"),
        dataOutput("capacity", "capacity", "number"),
        dataOutput("coolingDown", "cooldown", "boolean"),
        dataOutput("state", "full state", "json"),
      ];
    case "literal":
      return [dataOutput("value", "value", node.config.literalType ?? "text")];
    case "typed-list": {
      const itemType = configuredItemType(node.config.typedList?.itemType);
      return [
        dataOutput("list", "typed list", listType(itemType)),
        dataOutput("length", "length", "number"),
      ];
    }
    case "list-update": {
      const itemType = configuredItemType(node.config.listUpdate?.itemType);
      // `append-all` consumes a whole typed list on the item port so a queue
      // can grow by an entire decomposition in one committed version.
      const appendAll = node.config.listUpdate?.operation === "append-all";
      return [
        dataInput("list", "list", listType(itemType)),
        dataInput("item", appendAll ? "items" : "item", appendAll ? listType(itemType) : itemType),
        dataInput("condition", "when", "boolean", false),
        dataOutput("list", "updated list", listType(itemType)),
        dataOutput("changed", "changed", "boolean"),
        dataOutput("length", "length", "number"),
      ];
    }
    case "list-length":
      return [
        dataInput("list", "list", listType("any")),
        dataOutput("length", "length", "number"),
        dataOutput("empty", "empty", "boolean"),
      ];
    case "list-select": {
      const itemType = configuredItemType(node.config.listSelect?.itemType);
      return [
        dataInput("list", "list", listType(itemType)),
        dataInput("index", "index", "number", false),
        dataOutput("item", "selected item", itemType),
        dataOutput("itemId", "item id", "text"),
        dataOutput("found", "found", "boolean"),
      ];
    }
    case "list-slice": {
      const itemType = configuredItemType(node.config.listSlice?.itemType);
      return [
        dataInput("list", "list", listType(itemType)),
        dataInput("start", "start index", "number", false),
        dataInput("count", "maximum items", "number", false),
        dataOutput("list", "selected range", listType(itemType)),
        dataOutput("length", "selected length", "number"),
        dataOutput("sourceLength", "source length", "number"),
        dataOutput("hasMore", "more after range", "boolean"),
      ];
    }
    case "envelope": {
      const itemType = configuredItemType(node.config.envelope?.itemType);
      return [
        dataOutput("envelope", "envelope", envelopeType(itemType)),
        dataOutput("keys", "keys", listType("text")),
        dataOutput("length", "length", "number"),
      ];
    }
    case "envelope-get": {
      const itemType = configuredItemType(node.config.envelopeGet?.itemType);
      return [
        dataInput("envelope", "envelope", envelopeType(itemType)),
        dataInput("key", "key", "text", false),
        dataOutput("item", "selected item", itemType),
        dataOutput("itemId", "item id", "text"),
        dataOutput("found", "found", "boolean"),
      ];
    }
    case "fact-gate":
      return [
        dataInput("actual", "observed fact", "any"),
        dataInput("expected", "expected", "any", false),
        dataInput("evidence", "evidence", listType("evidence"), false),
        dataOutput("assessment", "assessment", "assessment"),
        dataOutput("verdict", "verdict", "text"),
      ];
    case "loop-state": {
      const valueType = isRoutingValueDataType(node.config.loopState?.valueType)
        ? node.config.loopState!.valueType
        : "text";
      return [
        dataInput("initial", "activation initial", valueType),
        dataInput("next", "next iteration", valueType),
        dataOutput("current", "current iteration", valueType),
        dataOutput("iteration", "committed iteration", "number"),
        dataOutput("hasPrevious", "has previous value", "boolean"),
      ];
    }
    case "loop-plan-builder":
      return [
        dataInput("purpose", "purpose", "text", false),
        dataInput("workItems", "work items", listType("work-item"), false),
        dataInput("modelCandidates", "model candidates", listType("model-candidate"), false),
        dataInput("bindings", "typed bindings", envelopeType("any"), false),
        dataInput("conditions", "conditions", listType("loop-condition"), false),
        dataOutput("plan", "loop plan", "loop-plan"),
        dataOutput("planId", "plan id", "text"),
      ];
    case "loop-plan-gate":
      return [
        dataInput("plan", "active loop plan", "loop-plan"),
        dataInput("actual", "observed fact", "any"),
        dataInput("evidence", "evidence", listType("evidence"), false),
        dataOutput("assessment", "assessment", "assessment"),
        dataOutput("verdict", "verdict", "text"),
      ];
    case "verdict-router": {
      const facet = node.config.verdictRouter?.facet ?? "verdict";
      const branches =
        facet === "completion"
          ? [["delivered", "delivered"], ["advisory", "advisory"], ["unknown", "unknown"]]
          : facet === "objective"
            ? [["artifact", "artifact"], ["informational", "informational"], ["unknown", "unknown"]]
            : facet === "operator-decisions"
              ? [["present", "decisions present"], ["none", "no deferred decisions"]]
              : [["pass", "pass"], ["fail", "fail"], ["unknown", "unknown"]];
      return [
        controlInput(),
        dataInput("assessment", "assessment", "assessment"),
        ...branches.map(([id, label]) => controlOutput(id!, label!)),
      ];
    }
    case "loop-region": {
      const entries = node.config.loop?.entries ?? [];
      const exits = node.config.loop?.exits ?? [];
      return [
        dataInput("plan", "purpose-specific plan", "loop-plan", false),
        ...entries.map((entry) => controlInput(`enter:${entry.id}`, entry.label)),
        controlInput("next", "next iteration"),
        controlInput("continue", "continue"),
        ...exits.map((exit) => controlInput(`exit:${exit.id}`, `break · ${exit.label}`)),
        ...entries.map((entry) => controlOutput(`body:${entry.id}`, `body · ${entry.label}`)),
        ...exits.map((exit) => controlOutput(`exit:${exit.id}`, exit.label)),
        dataOutput("activePlan", "active plan", "loop-plan"),
      ];
    }
    case "loop-next":
      return [
        controlInput(),
        dataInput("assessment", "cause", "assessment", false),
        controlOutput("next", "next iteration"),
      ];
    case "loop-break":
      return [
        controlInput(),
        dataInput("assessment", "cause", "assessment", false),
        controlOutput("break", "break loop"),
      ];
    case "loop-continue":
      return [
        controlInput(),
        dataInput("assessment", "cause", "assessment", false),
        controlOutput("continue", "continue loop"),
      ];
    case "compare":
      return [
        dataInput("a", "A", "any"),
        dataInput("b", "B", "any"),
        dataOutput("result", "result", "boolean"),
      ];
    case "logic":
      return [
        dataInput("a", "A", "boolean"),
        dataInput("b", "B", "boolean", node.config.logic?.operator !== "not"),
        dataOutput("result", "result", "boolean"),
      ];
    case "branch":
      return [
        controlInput(),
        dataInput("condition", "condition", "boolean"),
        controlOutput("true", "true"),
        controlOutput("false", "false"),
      ];
    case "switch":
      return [
        controlInput(),
        dataInput("value", "value", "any"),
        ...(node.config.cases ?? ["case-a", "case-b"]).map((name) =>
          controlOutput(name, name),
        ),
        controlOutput("default", "default"),
      ];
    case "monitor":
      return [
        dataInput("value", "value", "any"),
        dataOutput("value", "value", "any"),
      ];
    case "memory-recall":
      return [
        dataOutput("preferredModel", "preferred model", "text"),
        dataOutput("confidence", "confidence", "number"),
        dataOutput("comparisonRecommended", "compare useful", "boolean"),
        dataOutput("memory", "evidence", "json"),
      ];
    case "model-fit":
      return [
        dataOutput("snapshot", "frozen model fit", "model-fit"),
        dataOutput("candidates", "candidate models", listType("model-candidate")),
        dataOutput("preferred", "preferred model", "model-candidate"),
        dataOutput("known", "evidence known", "boolean"),
      ];
    case "model-map":
      return [
        controlInput(),
        dataInput("subject", "work subject", "any"),
        dataInput("candidates", "candidate models", listType("model-candidate")),
        controlOutput("complete", "all lanes completed"),
        controlOutput("partial", "some lanes completed"),
        controlOutput("failed", "no lane completed"),
        dataOutput("results", "model results", listType("model-result")),
        dataOutput("successfulCount", "successful lanes", "number"),
        dataOutput("failedCount", "failed lanes", "number"),
      ];
    case "rubric-examiner":
      return [
        controlInput(),
        dataInput("subject", "subject", "any"),
        dataInput("evidence", "evidence", listType("evidence"), false),
        dataInput("modelFit", "model fit", "model-fit", false),
        dataInput("candidates", "candidate models", listType("model-candidate"), false),
        controlOutput("evaluated", "evaluated"),
        dataOutput("assessment", "assessment", "assessment"),
        dataOutput("verdict", "verdict", "text"),
        dataOutput("selectedModel", "selected model", "model-candidate"),
      ];
    case "synthesis-judge":
      return [
        controlInput(),
        dataInput("subject", "model results", listType("model-result")),
        dataInput("modelFit", "judge model fit", "model-fit", false),
        dataInput("candidates", "judge candidates", listType("model-candidate"), false),
        controlOutput("evaluated", "synthesis ready"),
        dataOutput("synthesis", "synthesis", "synthesis"),
        dataOutput("text", "synthesized text", "text"),
        dataOutput("assessment", "assessment", "assessment"),
        dataOutput("workItems", "decomposed work items", listType("text")),
        dataOutput("selectedModel", "selected judge", "model-candidate"),
      ];
    case "condition":
      return [controlInput(), controlOutput("true", "true"), controlOutput("false", "false")];
    case "classify":
      return [
        controlInput(),
        dataInput("context", "visible context", "any", false),
        ...(node.config.classes ?? []).map((name) => controlOutput(name, name)),
      ];
    case "output":
      return [controlInput()];
    case "model-experiment":
      return [controlInput(), dataInput("recommendation", "compare useful", "boolean", false), controlOutput()];
    case "adaptive":
      return [
        controlInput(),
        dataInput("context", "visible context", "any", false),
        controlOutput(),
        dataOutput("result", "execution report", "text"),
      ];
    case "model":
    case "review":
      return [
        controlInput(),
        dataInput("context", "visible context", "any", false),
        dataInput("candidate", "selected model", "model-candidate", false),
        controlOutput(),
        dataOutput("result", "model result", "text"),
        dataOutput("selectedModel", "selected model", "model-candidate"),
      ];
    case "memory-write":
    case "reflection":
    case "fanout":
    case "merge":
      return [controlInput(), controlOutput()];
  }
}

export function edgeChannel(edge: Pick<GraphEdge, "channel">): EdgeChannel {
  return edge.channel ?? "control";
}

export function findRoutingPort(
  node: GraphNode,
  direction: PortDirection,
  channel: EdgeChannel,
  handle: string | null | undefined,
): RoutingPort | undefined {
  const normalized = handle ?? null;
  return getRoutingPorts(node).find(
    (port) =>
      port.direction === direction &&
      port.channel === channel &&
      port.id === normalized,
  );
}

export function inferConnectionChannel(
  source: GraphNode,
  sourceHandle: string | null | undefined,
  target: GraphNode,
  targetHandle: string | null | undefined,
): EdgeChannel | undefined {
  for (const channel of ["data", "control"] as const) {
    if (
      findRoutingPort(source, "output", channel, sourceHandle) &&
      findRoutingPort(target, "input", channel, targetHandle)
    ) {
      return channel;
    }
  }
  return undefined;
}

export function inferOutputDataType(
  graph: Graph,
  nodeId: string,
  handle: string | null | undefined,
  visiting = new Set<string>(),
): RoutingDataType {
  const key = `${nodeId}:${handle ?? ""}`;
  if (visiting.has(key)) return "any";
  visiting.add(key);
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return "any";
  if (node.type === "monitor" && (handle ?? "value") === "value") {
    const incoming = graph.edges.find(
      (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "value",
    );
    if (incoming) return inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting);
  }
  if (node.type === "list-update" && (handle ?? "list") === "list") {
    const incoming = graph.edges.find(
      (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "list",
    );
    if (incoming) return inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting);
  }
  if (node.type === "list-select" && (handle ?? "item") === "item") {
    const incoming = graph.edges.find(
      (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "list",
    );
    const incomingType = incoming
      ? inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting)
      : undefined;
    if (typeof incomingType === "object" && incomingType.kind === "list") return incomingType.item;
  }
  if (node.type === "list-slice" && (handle ?? "list") === "list") {
    const incoming = graph.edges.find(
      (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "list",
    );
    if (incoming) return inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting);
  }
  if (node.type === "envelope-get" && (handle ?? "item") === "item") {
    const incoming = graph.edges.find(
      (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "envelope",
    );
    const incomingType = incoming
      ? inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting)
      : undefined;
    if (typeof incomingType === "object" && incomingType.kind === "envelope") return incomingType.item;
  }
  return findRoutingPort(node, "output", "data", handle)?.dataType ?? "any";
}

export function validateGraphConnection(graph: Graph, edge: GraphEdge): ConnectionContract {
  const source = graph.nodes.find((node) => node.id === edge.from);
  const target = graph.nodes.find((node) => node.id === edge.to);
  const channel = edgeChannel(edge);
  if (!source || !target) {
    return { valid: false, channel, dataType: channel === "data" ? "any" : "control", reason: "endpoint does not exist" };
  }
  const visibleStateFeedback = channel === "data"
    && source.id === target.id
    && source.type === "loop-state"
    && edge.sourceHandle === "current"
    && edge.targetHandle === "next";
  if (source.id === target.id && !visibleStateFeedback) {
    return { valid: false, channel, dataType: channel === "data" ? "any" : "control", reason: "a node cannot connect to itself" };
  }
  const sourcePort = findRoutingPort(source, "output", channel, edge.sourceHandle);
  const targetPort = findRoutingPort(target, "input", channel, edge.targetHandle);
  if (!sourcePort) {
    return { valid: false, channel, dataType: channel === "data" ? "any" : "control", reason: `source port ${edge.sourceHandle ?? "default"} is not a ${channel} output` };
  }
  if (!targetPort) {
    return { valid: false, channel, dataType: sourcePort.dataType, reason: `target port ${edge.targetHandle ?? "default"} is not a ${channel} input` };
  }
  const sourceType = channel === "data"
    ? inferOutputDataType(graph, source.id, edge.sourceHandle)
    : "control";
  if (!routingDataTypesCompatible(sourceType, targetPort.dataType)) {
    return {
      valid: false,
      channel,
      dataType: sourceType,
      reason: `${routingDataTypeKey(sourceType)} cannot connect to ${routingDataTypeKey(targetPort.dataType)}`,
    };
  }
  if (targetPort.maxConnections === 1) {
    const occupied = graph.edges.some(
      (candidate) =>
        candidate.id !== edge.id &&
        edgeChannel(candidate) === channel &&
        candidate.to === target.id &&
        (candidate.targetHandle ?? null) === targetPort.id,
    );
    if (occupied) {
      return { valid: false, channel, dataType: sourceType, reason: `${targetPort.label} accepts one connection` };
    }
  }
  const duplicate = graph.edges.some(
    (candidate) =>
      candidate.id !== edge.id &&
      candidate.from === edge.from &&
      candidate.to === edge.to &&
      edgeChannel(candidate) === channel &&
      (candidate.sourceHandle ?? null) === (edge.sourceHandle ?? null) &&
      (candidate.targetHandle ?? null) === (edge.targetHandle ?? null) &&
      candidate.kind === edge.kind,
  );
  if (duplicate) {
    return { valid: false, channel, dataType: sourceType, reason: "duplicate connection" };
  }
  return { valid: true, channel, dataType: sourceType };
}

const DATA_ONLY_TYPES = new Set([
  "task-profile",
  "provider-state",
  "literal",
  "typed-list",
  "list-update",
  "list-length",
  "list-select",
  "list-slice",
  "envelope",
  "envelope-get",
  "fact-gate",
  "loop-state",
  "loop-plan-builder",
  "loop-plan-gate",
  "compare",
  "logic",
  "monitor",
  "memory-recall",
  "model-fit",
]);

const DATA_ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const MAX_CONFIGURED_DATA_ITEMS = 256;
const MAX_CONFIGURED_DATA_BYTES = 256 * 1024;
const ROUTING_PROVIDER_IDS = new Set(["claude", "codex", "kimi", "kimi-api", "glm"]);

function validProviderAllowlist(value: unknown): boolean {
  return Array.isArray(value)
    && value.length <= 16
    && new Set(value).size === value.length
    && value.every((item) => typeof item === "string" && ROUTING_PROVIDER_IDS.has(item));
}

function validModelAllowlist(value: unknown): boolean {
  return Array.isArray(value)
    && value.length <= 128
    && new Set(value).size === value.length
    && value.every((item) => typeof item === "string" && Boolean(item) && item.length <= 256);
}

function validConfiguredItemType(value: unknown): boolean {
  return value === "any" || isRoutingValueDataType(value);
}

function collectionConfigIssue(node: GraphNode): string | undefined {
  const serializableWithinLimit = (value: unknown): boolean => {
    try {
      const encoded = JSON.stringify(value);
      return encoded !== undefined && Buffer.byteLength(encoded) <= MAX_CONFIGURED_DATA_BYTES;
    } catch {
      return false;
    }
  };
  const validItems = (items: unknown, envelope: boolean, itemType: RoutingValueDataType | "any"): boolean => {
    if (!Array.isArray(items) || items.length > MAX_CONFIGURED_DATA_ITEMS) return false;
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (const candidate of items) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const item = candidate as Record<string, unknown>;
      if (typeof item.id !== "string" || !DATA_ITEM_ID.test(item.id) || ids.has(item.id)) return false;
      ids.add(item.id);
      if (item.label !== undefined && (typeof item.label !== "string" || item.label.length > 160)) return false;
      if (!("value" in item) || !serializableWithinLimit(item.value) || !routingValueMatchesType(item.value, itemType)) return false;
      if (envelope) {
        if (typeof item.key !== "string" || !DATA_ITEM_ID.test(item.key) || keys.has(item.key)) return false;
        keys.add(item.key);
      }
    }
    return serializableWithinLimit(items);
  };
  switch (node.type) {
    case "typed-list":
      if (!node.config.typedList
        || !validConfiguredItemType(node.config.typedList.itemType)
        || !validItems(node.config.typedList.items, false, node.config.typedList.itemType)) {
        return "configure an item type and at most 256 unique, JSON-safe list items (256 KiB total)";
      }
      break;
    case "list-update":
      if (!node.config.listUpdate
        || !validConfiguredItemType(node.config.listUpdate.itemType)
        || !(["append", "prepend", "append-all", "remove-first", "remove-all"] as const).includes(node.config.listUpdate.operation)
        || (node.config.listUpdate.match !== undefined
          && !(["deep-equal", "text-case-insensitive"] as const).includes(node.config.listUpdate.match))) {
        return "configure a typed append, prepend, append-all, remove-first, or remove-all operation";
      }
      break;
    case "list-select":
      if (!node.config.listSelect
        || !validConfiguredItemType(node.config.listSelect.itemType)
        || (node.config.listSelect.index !== undefined
          && (!Number.isSafeInteger(node.config.listSelect.index) || node.config.listSelect.index < 0))
        || (node.config.listSelect.missing !== undefined
          && !(["unknown", "error"] as const).includes(node.config.listSelect.missing))) {
        return "configure a non-negative list index and explicit missing-item policy";
      }
      break;
    case "list-slice":
      if (!node.config.listSlice
        || !validConfiguredItemType(node.config.listSlice.itemType)
        || (node.config.listSlice.start !== undefined
          && (!Number.isSafeInteger(node.config.listSlice.start) || node.config.listSlice.start < 0))
        || !Number.isSafeInteger(node.config.listSlice.count)
        || node.config.listSlice.count < 1
        || node.config.listSlice.count > MAX_CONFIGURED_DATA_ITEMS) {
        return "configure a typed range with a non-negative start and 1-256 maximum items";
      }
      break;
    case "envelope":
      if (!node.config.envelope
        || !validConfiguredItemType(node.config.envelope.itemType)
        || !validItems(node.config.envelope.entries, true, node.config.envelope.itemType)) {
        return "configure an item type and at most 256 uniquely keyed, JSON-safe envelope entries (256 KiB total)";
      }
      break;
    case "envelope-get":
      if (!node.config.envelopeGet
        || !validConfiguredItemType(node.config.envelopeGet.itemType)
        || (node.config.envelopeGet.key !== undefined
          && (typeof node.config.envelopeGet.key !== "string" || !DATA_ITEM_ID.test(node.config.envelopeGet.key)))
        || (node.config.envelopeGet.missing !== undefined
          && !(["unknown", "error"] as const).includes(node.config.envelopeGet.missing))) {
        return "configure a safe envelope key and explicit missing-entry policy";
      }
      break;
    case "fact-gate": {
      const config = node.config.factGate;
      const operators = [
        "equals", "not-equals", "contains", "greater-than", "at-least",
        "less-than", "at-most", "exists", "is-known", "is-unknown",
      ] as const;
      if (!config
        || !operators.includes(config.operator)
        || !(["unknown", "error"] as const).includes(config.missing)
        || (config.reason !== undefined && (typeof config.reason !== "string" || config.reason.length > 1_000))) {
        return "configure a deterministic fact operator and explicit missing-data policy";
      }
      break;
    }
    case "loop-state": {
      const config = node.config.loopState;
      if (!config
        || !isRoutingValueDataType(config.valueType)
        || !Number.isSafeInteger(config.maxBytes)
        || config.maxBytes < 1_024
        || config.maxBytes > 4 * 1024 * 1024) {
        return "configure one concrete typed value and a 1 KiB–4 MiB per-activation state limit";
      }
      break;
    }
    case "loop-plan-builder": {
      const config = node.config.loopPlan;
      const conditions = config?.conditions ?? [];
      if (!config
        || !LOOP_CONDITION_ID.test(config.targetLoopId)
        || !LOOP_CONDITION_ID.test(config.entryId)
        || typeof config.purpose !== "string" || !config.purpose.trim() || config.purpose.length > 2_000
        || !Number.isSafeInteger(config.maxIterations) || config.maxIterations < 1 || config.maxIterations > 100_000
        || (config.maxElapsedMs !== undefined && (!Number.isSafeInteger(config.maxElapsedMs) || config.maxElapsedMs < 1 || config.maxElapsedMs > 2_592_000_000))
        || !Array.isArray(conditions) || conditions.length > 64
        || new Set(conditions.map((condition) => condition.conditionId)).size !== conditions.length
        || !conditions.every(isRoutingLoopConditionValue)) {
        return "configure a target Loop Region, named entry, finite per-instance bounds, purpose, and at most 64 typed conditions";
      }
      break;
    }
    case "loop-plan-gate":
      if (!node.config.loopPlanGate || !LOOP_CONDITION_ID.test(node.config.loopPlanGate.conditionId)) {
        return "choose one stable condition ID from the active loop plan";
      }
      break;
    case "model-fit": {
      const config = node.config.modelFit ?? {};
      if ((config.scope !== undefined && !(new Set(["project", "global", "both"])).has(config.scope))
        || (config.stage !== undefined && !(new Set(["route", "plan", "propose", "judge", "execute", "verify"])).has(config.stage))
        || (config.taskKind !== undefined && (typeof config.taskKind !== "string" || !config.taskKind.trim() || config.taskKind.length > 80))
        || (config.taskCategory !== undefined && (typeof config.taskCategory !== "string" || !config.taskCategory.trim() || config.taskCategory.length > 120))
        || (config.projectArea !== undefined && (typeof config.projectArea !== "string" || !config.projectArea.trim() || config.projectArea.length > 512))
        || (config.allowedProviders !== undefined && !validProviderAllowlist(config.allowedProviders))
        || (config.allowedModels !== undefined && !validModelAllowlist(config.allowedModels))
        || (config.mcpServerId !== undefined && (typeof config.mcpServerId !== "string" || !config.mcpServerId.trim() || Buffer.byteLength(config.mcpServerId) > 128))) {
        return "configure a bounded model-fit scope, context, stage, and optional candidate allowlist";
      }
      break;
    }
    case "model-map": {
      const config = node.config.modelMap;
      if (!config
        || !(new Set(["plan", "propose", "judge", "verify", "execute"])).has(config.stage)
        || !Number.isSafeInteger(config.maxCandidates) || config.maxCandidates < 1 || config.maxCandidates > 16
        || !Number.isSafeInteger(config.maxParallel) || config.maxParallel < 1 || config.maxParallel > 4
        || !(config.failurePolicy === "allow-partial" || config.failurePolicy === "require-all")) {
        return "configure a bounded stage, one to 16 candidates, one to four parallel lanes, and an explicit partial-failure policy";
      }
      // Parallel lanes must never hold write authority over one workspace:
      // the execute stage is admitted only as exactly one lane.
      if (config.stage === "execute" && (config.maxCandidates !== 1 || config.maxParallel !== 1)) {
        return "an execute-stage model map must declare exactly one candidate and one lane";
      }
      break;
    }
    case "verdict-router": {
      const config = node.config.verdictRouter;
      if (config !== undefined
        && !(new Set(["verdict", "completion", "objective", "operator-decisions"])).has(config.facet)) {
        return "configure the router facet as verdict, completion, objective, or operator-decisions";
      }
      break;
    }
    case "rubric-examiner": {
      const config = node.config.rubricExaminer;
      if (!config
        || !(config.selection === "fixed" || config.selection === "least-cost-qualified")
        || !(new Set(["route", "plan", "propose", "judge", "execute", "verify"])).has(config.stage)
        || typeof config.rubric !== "string" || !config.rubric.trim() || Buffer.byteLength(config.rubric) > 32 * 1024
        || typeof config.passThreshold !== "number" || !Number.isFinite(config.passThreshold) || config.passThreshold < 0 || config.passThreshold > 1
        || !(config.unknownPolicy === "route-unknown" || config.unknownPolicy === "error")
        || (config.minConfidence !== undefined && (typeof config.minConfidence !== "number" || !Number.isFinite(config.minConfidence) || config.minConfidence < 0 || config.minConfidence > 1))
        || (config.minSuccessLow !== undefined && (typeof config.minSuccessLow !== "number" || !Number.isFinite(config.minSuccessLow) || config.minSuccessLow < 0 || config.minSuccessLow > 1))
        || (config.maxCandidates !== undefined && (!Number.isSafeInteger(config.maxCandidates) || config.maxCandidates < 1 || config.maxCandidates > 32))
        || (config.allowedProviders !== undefined && !validProviderAllowlist(config.allowedProviders))
        || (config.allowedModels !== undefined && !validModelAllowlist(config.allowedModels))) {
        return "configure a bounded rubric, explicit selection policy, threshold, stage, and unknown route";
      }
      break;
    }
    case "synthesis-judge": {
      const config = node.config.synthesisJudge;
      if (!config
        || !(config.selection === "fixed" || config.selection === "least-cost-qualified")
        || typeof config.rubric !== "string" || !config.rubric.trim() || Buffer.byteLength(config.rubric) > 32 * 1024
        || typeof config.instruction !== "string" || !config.instruction.trim() || Buffer.byteLength(config.instruction) > 32 * 1024
        || typeof config.passThreshold !== "number" || !Number.isFinite(config.passThreshold) || config.passThreshold < 0 || config.passThreshold > 1
        || !(config.unknownPolicy === "route-unknown" || config.unknownPolicy === "error")
        || (config.minConfidence !== undefined && (typeof config.minConfidence !== "number" || !Number.isFinite(config.minConfidence) || config.minConfidence < 0 || config.minConfidence > 1))
        || (config.minSuccessLow !== undefined && (typeof config.minSuccessLow !== "number" || !Number.isFinite(config.minSuccessLow) || config.minSuccessLow < 0 || config.minSuccessLow > 1))
        || (config.maxCandidates !== undefined && (!Number.isSafeInteger(config.maxCandidates) || config.maxCandidates < 1 || config.maxCandidates > 32))
        || (config.allowedProviders !== undefined && !validProviderAllowlist(config.allowedProviders))
        || (config.allowedModels !== undefined && !validModelAllowlist(config.allowedModels))) {
        return "configure a bounded synthesis instruction, rubric, judge selection policy, threshold, and unknown route";
      }
      break;
    }
  }
  return undefined;
}

const MERGE_DEFER_SOURCE_TYPES = new Set<GraphNode["type"]>([
  "input",
  "merge",
  "memory-write",
  "model-experiment",
  "reflection",
  "adaptive",
  "model",
  "review",
  "rubric-examiner",
  "synthesis-judge",
]);

export interface LegacyMergeConvergence {
  mergeNodeId: string;
  fanoutNodeId: string;
  /** Direct success branch at the owning Fan-out for every incoming source. */
  sourceBranchEdgeIds: Record<string, string>;
}

function controlReachability(
  outgoing: ReadonlyMap<string, readonly GraphEdge[]>,
  starts: readonly string[],
  options: { stopNodeId?: string; skipFanoutSuccessId?: string } = {},
): Map<string, number> {
  const distance = new Map<string, number>();
  const queue = starts.map((nodeId) => ({ nodeId, distance: 0 }));
  while (queue.length > 0) {
    const current = queue.shift()!;
    const known = distance.get(current.nodeId);
    if (known !== undefined && known <= current.distance) continue;
    distance.set(current.nodeId, current.distance);
    if (current.nodeId === options.stopNodeId) continue;
    for (const edge of outgoing.get(current.nodeId) ?? []) {
      if (current.nodeId === options.skipFanoutSuccessId && edge.kind === "success") continue;
      queue.push({ nodeId: edge.to, distance: current.distance + 1 });
    }
  }
  return distance;
}

/**
 * Prove which Fan-out, if any, owns a legacy Merge. Every incoming edge must
 * be a deferred ordinary success completion; all sources must be dominated by
 * one Fan-out and attributable to exactly one of at least two direct success
 * branches at that boundary. The nearest qualifying Fan-out wins. Ambiguous
 * equally-near proofs fail closed.
 */
export function analyzeLegacyMergeConvergence(
  graph: Graph,
  mergeNodeId: string,
): LegacyMergeConvergence | undefined {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  if (nodeById.get(mergeNodeId)?.type !== "merge") return undefined;
  const controlEdges = graph.edges.filter((edge) => edgeChannel(edge) === "control");
  const outgoing = new Map<string, GraphEdge[]>();
  for (const edge of controlEdges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  const incoming = controlEdges.filter((edge) => edge.to === mergeNodeId);
  const sourceIds = [...new Set(incoming.map((edge) => edge.from))];
  if (incoming.length < 2 || sourceIds.length < 2
    || incoming.some((edge) => edge.kind !== "success"
      || !MERGE_DEFER_SOURCE_TYPES.has(nodeById.get(edge.from)?.type as GraphNode["type"]))) {
    return undefined;
  }

  const roots = graph.nodes.filter((node) => node.type === "input").map((node) => node.id);
  const globallyReachable = controlReachability(outgoing, roots);
  const candidates: Array<LegacyMergeConvergence & { score: number; depth: number }> = [];
  for (const fanout of graph.nodes.filter((node) => node.type === "fanout")) {
    if (!globallyReachable.has(fanout.id)) continue;
    const branches = (outgoing.get(fanout.id) ?? []).filter((edge) => edge.kind === "success");
    if (branches.length < 2) continue;
    const withoutFanout = controlReachability(outgoing, roots, { skipFanoutSuccessId: fanout.id });
    if (sourceIds.some((sourceId) => withoutFanout.has(sourceId))) continue;
    const branchReachability = branches.map((edge) => ({
      edge,
      distance: controlReachability(outgoing, [edge.to], { stopNodeId: mergeNodeId }),
    }));
    const sourceBranchEdgeIds: Record<string, string> = {};
    let score = 0;
    let valid = true;
    for (const sourceId of sourceIds) {
      const memberships = branchReachability.filter((branch) => branch.distance.has(sourceId));
      if (memberships.length !== 1) {
        valid = false;
        break;
      }
      sourceBranchEdgeIds[sourceId] = memberships[0]!.edge.id;
      score = Math.max(score, memberships[0]!.distance.get(sourceId)!);
    }
    if (!valid || new Set(Object.values(sourceBranchEdgeIds)).size < 2) continue;
    candidates.push({
      mergeNodeId,
      fanoutNodeId: fanout.id,
      sourceBranchEdgeIds,
      score,
      depth: globallyReachable.get(fanout.id) ?? 0,
    });
  }
  candidates.sort((left, right) => left.score - right.score || right.depth - left.depth || left.fanoutNodeId.localeCompare(right.fanoutNodeId));
  const selected = candidates[0];
  if (!selected) return undefined;
  const tied = candidates[1];
  if (tied && tied.score === selected.score && tied.depth === selected.depth) return undefined;
  return {
    mergeNodeId: selected.mergeNodeId,
    fanoutNodeId: selected.fanoutNodeId,
    sourceBranchEdgeIds: selected.sourceBranchEdgeIds,
  };
}

export function legacyMergeOwnerFanout(graph: Graph, mergeNodeId: string): string | undefined {
  return analyzeLegacyMergeConvergence(graph, mergeNodeId)?.fanoutNodeId;
}

function controlShapeDiagnostics(graph: Graph): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const controlEdges = graph.edges.filter((edge) => edgeChannel(edge) === "control");
  const outgoing = new Map<string, GraphEdge[]>();
  for (const edge of controlEdges) {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  }

  // Every ordinary executor path selects at most one edge for a given outcome
  // and visible output handle. Fan-out's default success output is the sole
  // construct that deliberately starts every connected route.
  for (const node of graph.nodes) {
    const groups = new Map<string, GraphEdge[]>();
    for (const edge of outgoing.get(node.id) ?? []) {
      if (node.type === "fanout"
        && edge.kind === "success"
        && (edge.sourceHandle ?? null) === null) continue;
      const key = `${edge.kind}\0${edge.sourceHandle ?? ""}`;
      groups.set(key, [...(groups.get(key) ?? []), edge]);
    }
    for (const edges of groups.values()) {
      if (edges.length <= 1) continue;
      const sample = edges[0]!;
      diagnostics.push({
        severity: "error",
        code: "ambiguous-control-output",
        message: `${node.label}: ${sample.kind} control output “${sample.sourceHandle ?? "default"}” has ${edges.length} routes, but this node can execute only one.`,
        nodeId: node.id,
        edgeId: sample.id,
        relatedEdgeIds: edges.map((edge) => edge.id),
        suggestion: "Use distinct named router outputs, or place intentional parallel routes behind a Fan-out node.",
      });
    }
  }

  if (graph.languageVersion === 2) return diagnostics;

  // Legacy cycles are guarded only by a hop limit at runtime. Report every
  // strongly connected control component instead of pretending that limit is
  // a loop construct.
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const visit = (nodeId: string): void => {
    indices.set(nodeId, nextIndex);
    lowlinks.set(nodeId, nextIndex);
    nextIndex += 1;
    stack.push(nodeId);
    onStack.add(nodeId);
    for (const edge of outgoing.get(nodeId) ?? []) {
      if (!nodeById.has(edge.to)) continue;
      if (!indices.has(edge.to)) {
        visit(edge.to);
        lowlinks.set(nodeId, Math.min(lowlinks.get(nodeId)!, lowlinks.get(edge.to)!));
      } else if (onStack.has(edge.to)) {
        lowlinks.set(nodeId, Math.min(lowlinks.get(nodeId)!, indices.get(edge.to)!));
      }
    }
    if (lowlinks.get(nodeId) !== indices.get(nodeId)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== nodeId);
    const componentIds = new Set(component);
    const componentEdges = controlEdges.filter((edge) => componentIds.has(edge.from) && componentIds.has(edge.to));
    if (component.length === 1 && !componentEdges.some((edge) => edge.from === edge.to)) return;
    const orderedNodes = graph.nodes.map((node) => node.id).filter((id) => componentIds.has(id));
    const orderedEdges = graph.edges.filter((edge) => componentEdges.includes(edge));
    diagnostics.push({
      severity: "error",
      code: "unstructured-control-cycle",
      message: "Legacy control cycles are unsupported; the hop guard is not a durable loop boundary.",
      nodeId: orderedNodes[0],
      edgeId: orderedEdges[0]?.id,
      relatedNodeIds: orderedNodes,
      relatedEdgeIds: orderedEdges.map((edge) => edge.id),
      suggestion: "Upgrade to languageVersion 2 and express repetition with a Loop Region and explicit loop-control nodes.",
    });
  };
  for (const node of graph.nodes) if (!indices.has(node.id)) visit(node.id);

  // In the legacy executor, Merge is sound only when one nearest common
  // Fan-out can prove that two or more distinct direct branches contribute.
  for (const target of graph.nodes.filter((node) => node.type === "merge")) {
    const incoming = controlEdges.filter((edge) => edge.to === target.id);
    if (incoming.length === 0 || analyzeLegacyMergeConvergence(graph, target.id)) continue;
    for (const edge of incoming) {
      const source = nodeById.get(edge.from);
      diagnostics.push({
        severity: "error",
        code: "merge-input-invalid",
        message: `${target.label}: its incoming routes do not prove convergence of at least two distinct branches from one common Fan-out.`,
        nodeId: target.id,
        edgeId: edge.id,
        relatedNodeIds: source ? [source.id, target.id] : [target.id],
        relatedEdgeIds: incoming.map((candidate) => candidate.id),
        suggestion: "Route two or more distinct branches of one Fan-out through ordinary success-completing stages into this Merge.",
      });
    }
  }
  return diagnostics;
}

export function validateRoutingGraph(graph: Graph): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) diagnostics.push({ severity: "error", code: "duplicate-node", message: `Duplicate node id “${node.id}”.`, nodeId: node.id });
    nodeIds.add(node.id);
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) diagnostics.push({ severity: "error", code: "duplicate-edge", message: `Duplicate edge id “${edge.id}”.`, edgeId: edge.id });
    edgeIds.add(edge.id);
    const contract = validateGraphConnection(graph, edge);
    if (!contract.valid) diagnostics.push({ severity: "error", code: "invalid-connection", message: contract.reason ?? "Invalid connection.", edgeId: edge.id });
    if (contract.channel === "data" && edge.kind !== "success") diagnostics.push({ severity: "warning", code: "data-edge-kind", message: "Data edges ignore failover kinds.", edgeId: edge.id });
  }

  const inputs = graph.nodes.filter((node) => node.type === "input");
  if (inputs.length === 0) diagnostics.push({ severity: "error", code: "missing-input", message: "The control program needs an Input node." });
  if (inputs.length > 1) diagnostics.push({ severity: "error", code: "multiple-inputs", message: "The control program can have only one Input node." });
  if (!graph.nodes.some((node) => node.type === "output")) diagnostics.push({ severity: "warning", code: "missing-output", message: "No Output node is present; the last stage becomes the result." });

  for (const node of graph.nodes) {
    if (node.config.agentProfile !== undefined) {
      const ref = node.config.agentProfile as Partial<{ profileId: unknown; revisionId: unknown; definitionDigest: unknown }>;
      const valid = (node.type === "model" || node.type === "review")
        && Boolean(ref && typeof ref === "object")
        && typeof ref.profileId === "string" && /^agent_[0-9a-f]{64}$/.test(ref.profileId)
        && typeof ref.revisionId === "string" && /^apr_[0-9a-f]{64}$/.test(ref.revisionId)
        && typeof ref.definitionDigest === "string" && /^[0-9a-f]{64}$/.test(ref.definitionDigest)
        && Object.keys(ref).every((key) => key === "profileId" || key === "revisionId" || key === "definitionDigest");
      if (!valid) diagnostics.push({
        severity: "error",
        code: "agent-profile-reference-invalid",
        message: `${node.label}: reusable agent profiles require one exact immutable reference on a model or review node.`,
        nodeId: node.id,
      });
    }
    if (node.type === "fanout" && (
      !Number.isSafeInteger(node.config.maxParallel)
      || (node.config.maxParallel ?? 0) < 1
      || (node.config.maxParallel ?? 0) > 16
      || (node.config.fanoutFailurePolicy !== "fail_fast"
        && node.config.fanoutFailurePolicy !== "collect_all")
    )) diagnostics.push({
      severity: "error",
      code: "fanout-policy-required",
      message: `${node.label}: Fan-out requires maxParallel 1-16 and an explicit fail_fast or collect_all policy.`,
      nodeId: node.id,
    });
    if (node.config.maxGoalContinuations !== undefined && (
      !Number.isSafeInteger(node.config.maxGoalContinuations)
      || node.config.maxGoalContinuations < 0
      || node.config.maxGoalContinuations > 8
    )) diagnostics.push({
      severity: "error",
      code: "goal-continuations-bounded",
      message: `${node.label}: maxGoalContinuations must be a whole number from 0 to 8.`,
      nodeId: node.id,
    });
    const collectionIssue = collectionConfigIssue(node);
    if (collectionIssue) {
      diagnostics.push({
        severity: "error",
        code: "data-collection-config",
        message: `${node.label}: ${collectionIssue}.`,
        nodeId: node.id,
      });
    }
    if (node.type === "loop-plan-builder" && node.config.loopPlan) {
      const target = graph.nodes.find((candidate) => candidate.id === node.config.loopPlan?.targetLoopId);
      if (!target || target.type !== "loop-region" || !target.config.loop) {
        diagnostics.push({ severity: "error", code: "loop-plan-target", message: `${node.label}: targetLoopId must name an authored Loop Region.`, nodeId: node.id });
      } else {
        if (!target.config.loop.entries.some((entry) => entry.id === node.config.loopPlan?.entryId)) {
          diagnostics.push({ severity: "error", code: "loop-plan-entry", message: `${node.label}: entryId must name a visible entry on ${target.label}.`, nodeId: node.id, relatedNodeIds: [target.id] });
        }
        if (node.config.loopPlan.maxIterations > target.config.loop.maxIterations
          || (target.config.loop.maxElapsedMs !== undefined
            && node.config.loopPlan.maxElapsedMs !== undefined
            && node.config.loopPlan.maxElapsedMs > target.config.loop.maxElapsedMs)) {
          diagnostics.push({ severity: "error", code: "loop-plan-bounds", message: `${node.label}: a runtime plan may narrow, never widen, its template bounds.`, nodeId: node.id, relatedNodeIds: [target.id] });
        }
      }
    }
    if (node.type === "loop-plan-gate" && !node.parentLoopId) {
      diagnostics.push({ severity: "error", code: "loop-plan-gate-scope", message: `${node.label}: a plan condition gate must be an explicit member of a Loop Region.`, nodeId: node.id });
    }
    if (node.type === "loop-state") {
      const owner = node.parentLoopId
        ? graph.nodes.find((candidate) => candidate.id === node.parentLoopId && candidate.type === "loop-region")
        : undefined;
      if (!owner) {
        diagnostics.push({ severity: "error", code: "loop-state-scope", message: `${node.label}: Loop State must be an explicit member of one Loop Region.`, nodeId: node.id });
      } else {
        const initial = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "initial");
        const next = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "next");
        const initialSource = initial ? graph.nodes.find((candidate) => candidate.id === initial.from) : undefined;
        const nextSource = next ? graph.nodes.find((candidate) => candidate.id === next.from) : undefined;
        if (initialSource?.parentLoopId !== owner.parentLoopId) {
          diagnostics.push({ severity: "error", code: "loop-state-initial-scope", message: `${node.label}: initial must come from the owning loop's parent scope so it is frozen once per activation.`, nodeId: node.id, edgeId: initial?.id, relatedNodeIds: initialSource ? [owner.id, initialSource.id] : [owner.id] });
        }
        if (nextSource?.parentLoopId !== owner.id) {
          diagnostics.push({ severity: "error", code: "loop-state-next-scope", message: `${node.label}: next must be computed inside its owning loop.`, nodeId: node.id, edgeId: next?.id, relatedNodeIds: nextSource ? [owner.id, nextSource.id] : [owner.id] });
        }
      }
    }
    const extensionIds = node.config.extensionIds;
    const extensionIdsValid = extensionIds === undefined || (
      Array.isArray(extensionIds)
      && extensionIds.length <= 16
      && new Set(extensionIds).size === extensionIds.length
      && extensionIds.every((id) => typeof id === "string" && /^ext_[0-9a-f]{64}$/.test(id))
    );
    if (!extensionIdsValid) {
      diagnostics.push({
        severity: "error",
        code: "extension-selection",
        message: `${node.label}: extensionIds must contain at most 16 unique canonical stable IDs.`,
        nodeId: node.id,
      });
    }
    const extensionArgs = node.config.extensionArgs;
    const argumentEntries = extensionArgs && typeof extensionArgs === "object" && !Array.isArray(extensionArgs)
      ? Object.entries(extensionArgs)
      : [];
    if (extensionArgs !== undefined && (
      !extensionArgs || typeof extensionArgs !== "object" || Array.isArray(extensionArgs)
      || argumentEntries.length > 16
      || argumentEntries.some(([id, value]) =>
        !Array.isArray(extensionIds)
        || !extensionIds.includes(id)
        || typeof value !== "string"
        || Buffer.byteLength(value) > 32 * 1024)
    )) {
      diagnostics.push({
        severity: "error",
        code: "extension-arguments",
        message: `${node.label}: extensionArgs must be bounded strings keyed only by mounted stable IDs.`,
        nodeId: node.id,
      });
    }
    if (node.config.implicitExtensions !== undefined
      && !(["inherit", "allow", "deny"] as const).includes(node.config.implicitExtensions)) {
      diagnostics.push({
        severity: "error",
        code: "extension-implicit-policy",
        message: `${node.label}: implicitExtensions must be inherit, allow, or deny.`,
        nodeId: node.id,
      });
    }
    const mcp = node.config.mcpServers;
    const mcpAgentTypes = new Set([
      "classify", "model", "review", "adaptive", "model-experiment",
      "model-map", "reflection", "rubric-examiner", "synthesis-judge",
    ]);
    const mcpIds = mcp && Array.isArray(mcp.serverIds) ? mcp.serverIds : [];
    const mcpValid = mcp === undefined || (
      typeof mcp === "object"
      && mcp !== null
      && !Array.isArray(mcp)
      && (["inherit", "none", "explicit"] as const).includes(mcp.mode)
      && Array.isArray(mcp.serverIds)
      && mcpIds.length <= 16
      && new Set(mcpIds).size === mcpIds.length
      && mcpIds.every((id) => typeof id === "string"
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
      && (mcp.mode === "explicit" ? mcpIds.length > 0 : mcpIds.length === 0)
    );
    if (!mcpValid) {
      diagnostics.push({
        severity: "error",
        code: "mcp-selection",
        message: `${node.label}: MCP narrowing must be inherit/none with no IDs or explicit with one to 16 unique canonical server UUIDs.`,
        nodeId: node.id,
      });
    } else if (mcp && !mcpAgentTypes.has(node.type)) {
      diagnostics.push({
        severity: "error",
        code: "mcp-node-type",
        message: `${node.label}: MCP servers can be mounted only on nodes that execute a model lane.`,
        nodeId: node.id,
      });
    } else if (mcp?.mode === "explicit") {
      const fixedMcpLane = ["classify", "model", "review", "rubric-examiner", "synthesis-judge"].includes(node.type);
      const configuredProvider = node.type === "classify"
        ? node.config.classifierModel?.provider
        : node.config.provider;
      if ((fixedMcpLane && node.config.runtime !== "acp")
        || (fixedMcpLane && configuredProvider === "kimi-api")
        || (node.type === "reflection" && node.config.reflection?.provider === "kimi-api")) {
        diagnostics.push({
          severity: "error",
          code: "mcp-runtime",
          message: `${node.label}: a nonempty MCP mount requires an ACP provider runtime.`,
          nodeId: node.id,
        });
      }
    }
    for (const port of getRoutingPorts(node)) {
      if (port.direction !== "input" || port.channel !== "data" || !port.required) continue;
      const connected = graph.edges.some(
        (edge) => edgeChannel(edge) === "data" && edge.to === node.id && (edge.targetHandle ?? null) === port.id,
      );
      if (!connected) diagnostics.push({ severity: "error", code: "required-port", message: `${node.label}: connect ${port.label}.`, nodeId: node.id });
    }
    const hasVisibleModelCandidate = graph.edges.some(
      (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "candidate",
    );
    if ((node.type === "model" || node.type === "review")
      && (!node.config.provider || !node.config.model)
      && !hasVisibleModelCandidate) {
      diagnostics.push({ severity: "warning", code: "unconfigured-model", message: `${node.label}: choose a provider and model before running this route.`, nodeId: node.id });
    }
    if (node.type === "rubric-examiner"
      && node.config.rubricExaminer?.selection === "fixed"
      && (!node.config.provider || !node.config.model)) {
      diagnostics.push({ severity: "error", code: "examiner-model", message: `${node.label}: fixed examination requires an explicit provider and model.`, nodeId: node.id });
    }
    if (node.type === "rubric-examiner"
      && node.config.rubricExaminer?.selection === "least-cost-qualified"
      && !graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit")) {
      diagnostics.push({ severity: "error", code: "examiner-model-fit", message: `${node.label}: least-cost-qualified selection requires a visible Model Fit connection.`, nodeId: node.id });
    }
    if (node.type === "rubric-examiner") {
      const fitEdge = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit");
      const fitNode = fitEdge ? graph.nodes.find((candidate) => candidate.id === fitEdge.from) : undefined;
      if (fitEdge && fitNode?.type !== "model-fit") {
        diagnostics.push({ severity: "error", code: "examiner-model-fit-source", message: `${node.label}: modelFit must come directly from a visible Model Fit node, not a configured literal or opaque record.`, nodeId: node.id, edgeId: fitEdge.id });
      }
      if (fitNode?.type === "model-fit" && (fitNode.config.modelFit?.stage ?? "judge") !== node.config.rubricExaminer?.stage) {
        diagnostics.push({ severity: "error", code: "examiner-model-fit-stage", message: `${node.label}: its Model Fit stage must match the examiner stage so contextual evidence cannot be silently reused for a different kind of work.`, nodeId: node.id, relatedNodeIds: [fitNode.id], edgeId: fitEdge?.id });
      }
    }
    if (node.type === "synthesis-judge"
      && node.config.synthesisJudge?.selection === "fixed"
      && (!node.config.provider || !node.config.model)) {
      diagnostics.push({ severity: "error", code: "synthesis-model", message: `${node.label}: fixed synthesis requires an explicit provider and model.`, nodeId: node.id });
    }
    if (node.type === "synthesis-judge"
      && node.config.synthesisJudge?.selection === "least-cost-qualified"
      && !graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit")) {
      diagnostics.push({ severity: "error", code: "synthesis-model-fit", message: `${node.label}: least-cost-qualified synthesis requires a visible judge-stage Model Fit connection.`, nodeId: node.id });
    }
    if (node.type === "synthesis-judge") {
      const fitEdge = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit");
      const fitNode = fitEdge ? graph.nodes.find((candidate) => candidate.id === fitEdge.from) : undefined;
      if (fitEdge && fitNode?.type !== "model-fit") {
        diagnostics.push({ severity: "error", code: "synthesis-model-fit-source", message: `${node.label}: modelFit must come directly from a visible Model Fit node.`, nodeId: node.id, edgeId: fitEdge.id });
      }
      if (fitNode?.type === "model-fit" && (fitNode.config.modelFit?.stage ?? "judge") !== "judge") {
        diagnostics.push({ severity: "error", code: "synthesis-model-fit-stage", message: `${node.label}: its Model Fit stage must be judge.`, nodeId: node.id, relatedNodeIds: [fitNode.id], edgeId: fitEdge?.id });
      }
    }
    if (node.type === "provider-state" && !node.config.providerState?.provider) {
      diagnostics.push({ severity: "error", code: "provider-state", message: `${node.label}: choose a provider to observe.`, nodeId: node.id });
    }
    if (node.type === "reflection") {
      const configured = Boolean(node.config.reflection?.provider || node.config.reflection?.model);
      if (configured && (!node.config.reflection?.provider || !node.config.reflection?.model)) {
        diagnostics.push({ severity: "error", code: "reflection-model", message: `${node.label}: configure both reflection provider and model, or leave both adaptive.`, nodeId: node.id });
      }
    }
    if (node.type === "branch") {
      for (const branch of ["true", "false"]) {
        const connected = graph.edges.some((edge) => edgeChannel(edge) === "control" && edge.from === node.id && edge.sourceHandle === branch);
        if (!connected) diagnostics.push({ severity: "warning", code: "open-branch", message: `${node.label}: ${branch} has no route.`, nodeId: node.id });
      }
    }
  }

  const dataAdjacency = new Map<string, string[]>();
  for (const edge of graph.edges.filter((candidate) => edgeChannel(candidate) === "data")) {
    const target = graph.nodes.find((node) => node.id === edge.to);
    // Loop State is a synchronous one-iteration delay. Its `next` sink is the
    // only legal cycle cut; removing it must leave an ordinary acyclic graph.
    if (target?.type === "loop-state" && edge.targetHandle === "next") continue;
    dataAdjacency.set(edge.from, [...(dataAdjacency.get(edge.from) ?? []), edge.to]);
  }
  const active = new Set<string>();
  const complete = new Set<string>();
  const visit = (id: string): boolean => {
    if (active.has(id)) return true;
    if (complete.has(id)) return false;
    active.add(id);
    for (const next of dataAdjacency.get(id) ?? []) if (visit(next)) return true;
    active.delete(id);
    complete.add(id);
    return false;
  };
  if (graph.nodes.some((node) => visit(node.id))) diagnostics.push({ severity: "error", code: "data-cycle", message: "Typed data flow contains a cycle." });

  diagnostics.push(...controlShapeDiagnostics(graph));
  diagnostics.push(...compileStructuredControlGraph(graph).diagnostics);

  if (inputs[0]) {
    const reachable = new Set<string>();
    const queue = [inputs[0].id];
    while (queue.length) {
      const id = queue.shift()!;
      if (reachable.has(id)) continue;
      reachable.add(id);
      for (const edge of graph.edges) if (edgeChannel(edge) === "control" && edge.from === id) queue.push(edge.to);
    }
    for (const node of graph.nodes) {
      if (!DATA_ONLY_TYPES.has(node.type) && !reachable.has(node.id)) diagnostics.push({ severity: "warning", code: "unreachable", message: `${node.label} is not reachable from Input.`, nodeId: node.id });
    }
  }
  return diagnostics;
}
