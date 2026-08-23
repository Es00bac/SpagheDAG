import type {
  EdgeChannel,
  Graph,
  GraphEdge,
  GraphNode,
  RoutingAssessmentValue,
  RoutingDataType,
  RoutingEvidenceRef,
  RoutingModelFitSnapshot,
  RoutingModelResultValue,
  RoutingSynthesisValue,
  RoutingValueDataType,
} from "./types";
import {
  DEFAULT_EXTENSION_ARGUMENT_BYTES,
  extensionArgumentBytes,
  isCanonicalNodeExtensionId,
} from "./extensions";
import { compileStructuredControlGraph } from "./structuredControl";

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

const controlInput = (id: string | null = null, label = "in"): RoutingPort => ({ id, direction: "input", channel: "control", dataType: "control", label });
const controlOutput = (id: string | null = null, label = "next"): RoutingPort => ({ id, direction: "output", channel: "control", dataType: "control", label });
const dataInput = (id: string, label: string, dataType: RoutingDataType, required = true): RoutingPort => ({ id, direction: "input", channel: "data", dataType, label, required, maxConnections: 1 });
const dataOutput = (id: string, label: string, dataType: RoutingDataType): RoutingPort => ({ id, direction: "output", channel: "data", dataType, label });

const ROUTING_ATOMIC_TYPES = new Set([
  "text", "number", "boolean", "json", "model-candidate", "model-result", "synthesis", "work-item",
  "evidence", "assessment", "loop-condition", "loop-plan", "memory-snapshot", "model-fit", "budget-snapshot",
  "tool-result", "workspace-state", "unknown",
]);
const MCP_SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AGENT_PROFILE_ID = /^agent_[0-9a-f]{64}$/;
const AGENT_PROFILE_REVISION_ID = /^apr_[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function isRoutingValueDataType(value: unknown, depth = 0): value is RoutingValueDataType {
  if (typeof value === "string") return ROUTING_ATOMIC_TYPES.has(value);
  if (!value || typeof value !== "object" || Array.isArray(value) || depth >= 4) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "record") return record.name === undefined || (typeof record.name === "string" && record.name.length <= 64);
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
  if (source.kind === "record" && target.kind === "record") return !source.name || !target.name || source.name === target.name;
  if (source.kind === "record" || target.kind === "record") return false;
  return routingDataTypesCompatible(source.item, target.item);
}

export function routingValueMatchesType(value: unknown, type: RoutingValueDataType | "any", depth = 0): boolean {
  if (type === "any" || type === "json") return true;
  if (depth >= 6) return false;
  if (typeof type === "string") {
    if (type === "text") return typeof value === "string";
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    if (type === "boolean") return typeof value === "boolean";
    if (type === "unknown") return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as Record<string, unknown>).protocol === "spaghedag.unknown");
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
    return record.protocol === "spaghedag.typed-list" && record.version === 1 && typeof record.valueId === "string" && Boolean(record.valueId) && Array.isArray(record.items)
      && record.items.every((item) => Boolean(item && typeof item === "object" && !Array.isArray(item) && routingValueMatchesType((item as Record<string, unknown>).value, type.item, depth + 1)));
  }
  return record.protocol === "spaghedag.data-envelope" && record.version === 1 && typeof record.valueId === "string" && Boolean(record.valueId) && Array.isArray(record.entries)
    && record.entries.every((entry) => Boolean(entry && typeof entry === "object" && !Array.isArray(entry) && routingValueMatchesType((entry as Record<string, unknown>).value, type.item, depth + 1)));
}

const LOOP_CONDITION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const LOOP_FACT_OPERATORS = new Set(["equals", "not-equals", "contains", "greater-than", "at-least", "less-than", "at-most", "exists", "is-known", "is-unknown"]);

export function isRoutingLoopConditionValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const condition = value as Record<string, unknown>;
  return condition.protocol === "spaghedag.loop-condition" && condition.version === 1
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
  return plan.protocol === "spaghedag.loop-plan" && plan.version === 1
    && typeof plan.planId === "string" && /^loopplan_[0-9a-f]{64}$/.test(plan.planId)
    && typeof plan.purpose === "string" && plan.purpose.trim().length > 0 && plan.purpose.length <= 2_000
    && typeof plan.targetLoopId === "string" && LOOP_CONDITION_ID.test(plan.targetLoopId)
    && typeof plan.entryId === "string" && LOOP_CONDITION_ID.test(plan.entryId)
    && Boolean(bounds) && Number.isSafeInteger(bounds?.maxIterations) && Number(bounds?.maxIterations) >= 1 && Number(bounds?.maxIterations) <= 100_000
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
    || typeof snapshot.projectKey !== "string" || typeof snapshot.taskKind !== "string"
    || typeof snapshot.taskCategory !== "string" || typeof snapshot.projectArea !== "string"
    || !["route", "plan", "propose", "judge", "execute", "verify"].includes(String(snapshot.stage))
    || !["project", "global", "both"].includes(String(snapshot.scope))
    || !["unavailable", "time-token-proxy"].includes(String(snapshot.costBasis))
    || !Array.isArray(snapshot.warnings) || snapshot.warnings.length > 64 || !snapshot.warnings.every((item) => typeof item === "string" && item.length <= 1_000)
    || !Array.isArray(snapshot.candidates) || snapshot.candidates.length > 128) return false;
  const keys = new Set<string>();
  const providers = new Set(["claude", "codex", "kimi", "kimi-api", "glm"]);
  const optionalRatio = (item: unknown): boolean => item === undefined || (typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= 1);
  const optionalNonnegative = (item: unknown): boolean => item === undefined || (typeof item === "number" && Number.isFinite(item) && item >= 0);
  for (const raw of snapshot.candidates as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)
      || typeof raw.provider !== "string" || !providers.has(raw.provider)
      || typeof raw.model !== "string" || !raw.model || raw.model.length > 256
      || (raw.effort !== undefined && (typeof raw.effort !== "string" || raw.effort.length > 80))
      || typeof raw.adjustment !== "number" || !Number.isFinite(raw.adjustment)
      || typeof raw.confidence !== "number" || raw.confidence < 0 || raw.confidence > 1
      || typeof raw.effectiveSamples !== "number" || !Number.isFinite(raw.effectiveSamples) || raw.effectiveSamples < 0
      || typeof raw.exactSamples !== "number" || !Number.isFinite(raw.exactSamples) || raw.exactSamples < 0
      || typeof raw.judgedSamples !== "number" || !Number.isFinite(raw.judgedSamples) || raw.judgedSamples < 0
      || typeof raw.projectSamples !== "number" || !Number.isFinite(raw.projectSamples) || raw.projectSamples < 0
      || typeof raw.crossProjectSamples !== "number" || !Number.isFinite(raw.crossProjectSamples) || raw.crossProjectSamples < 0
      || !optionalRatio(raw.successRate) || !optionalRatio(raw.successLow) || !optionalRatio(raw.successHigh) || !optionalRatio(raw.quality)
      || !optionalNonnegative(raw.averageDurationMs) || !optionalNonnegative(raw.averageTokens)
      || typeof raw.known !== "boolean"
      || !Array.isArray(raw.reasons) || raw.reasons.length > 64 || !raw.reasons.every((item) => typeof item === "string" && item.length <= 1_000)) return false;
    const key = `${raw.provider}/${raw.model}/${raw.effort ?? ""}`;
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
    && typeof result.sourceItemId === "string" && Boolean(result.sourceItemId) && new TextEncoder().encode(result.sourceItemId).byteLength <= 512
    && typeof result.provider === "string" && ["claude", "codex", "kimi", "kimi-api", "glm"].includes(result.provider)
    && typeof result.model === "string" && Boolean(result.model) && new TextEncoder().encode(result.model).byteLength <= 256
    && (result.effort === undefined || (typeof result.effort === "string" && Boolean(result.effort) && new TextEncoder().encode(result.effort).byteLength <= 80))
    && (result.status === "ok" || result.status === "limit" || result.status === "error")
    && typeof result.output === "string" && new TextEncoder().encode(result.output).byteLength <= 128 * 1024
    && typeof result.outputTruncated === "boolean"
    && Boolean(usage) && !Array.isArray(usage) && Object.keys(usage!).every((key) => key === "inputTokens" || key === "outputTokens")
    && Number.isSafeInteger(usage?.inputTokens) && Number(usage?.inputTokens) >= 0
    && Number.isSafeInteger(usage?.outputTokens) && Number(usage?.outputTokens) >= 0
    && typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0
    && (result.error === undefined || (typeof result.error === "string" && new TextEncoder().encode(result.error).byteLength <= 4_000));
}

export function isRoutingEvidenceRef(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  const allowedKeys = new Set(["evidenceId", "kind", "summary", "eventSeq", "artifactId"]);
  return Object.keys(evidence).every((key) => allowedKeys.has(key))
    && typeof evidence.evidenceId === "string" && Boolean(evidence.evidenceId) && new TextEncoder().encode(evidence.evidenceId).byteLength <= 512
    && typeof evidence.kind === "string" && ["event", "test", "artifact", "assessment", "operator"].includes(evidence.kind)
    && typeof evidence.summary === "string" && Boolean(evidence.summary.trim()) && new TextEncoder().encode(evidence.summary).byteLength <= 2_000
    && (evidence.eventSeq === undefined || (Number.isSafeInteger(evidence.eventSeq) && Number(evidence.eventSeq) > 0))
    && (evidence.artifactId === undefined || (typeof evidence.artifactId === "string" && Boolean(evidence.artifactId) && new TextEncoder().encode(evidence.artifactId).byteLength <= 512));
}

function isRoutingOperatorDecision(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = value as Record<string, unknown>;
  const bytes = (text: string): number => new TextEncoder().encode(text).byteLength;
  return Object.keys(decision).every((key) => key === "id" || key === "title" || key === "detail" || key === "blocking")
    && typeof decision.id === "string" && Boolean(decision.id.trim()) && bytes(decision.id) <= 200
    && typeof decision.title === "string" && Boolean(decision.title.trim()) && bytes(decision.title) <= 240
    && typeof decision.detail === "string" && Boolean(decision.detail.trim()) && bytes(decision.detail) <= 2_000
    && (decision.blocking === undefined || typeof decision.blocking === "boolean");
}

export function isRoutingAssessmentValue(value: unknown): value is RoutingAssessmentValue {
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
        && workItems.every((item) => typeof item === "string" && Boolean(item.trim()) && new TextEncoder().encode(item).byteLength <= 2_000)
        && new Set(workItems).size === workItems.length))
    && typeof assessment.reason === "string" && Boolean(assessment.reason.trim()) && new TextEncoder().encode(assessment.reason).byteLength <= 4_000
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
    && typeof synthesis.text === "string" && Boolean(synthesis.text.trim()) && new TextEncoder().encode(synthesis.text).byteLength <= 256 * 1024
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
      && new TextEncoder().encode(String((item as Record<string, unknown>).summary)).byteLength <= 2_000))
    && new Set(contributionIds).size === contributionIds?.length
    && contributionIds!.every((id) => sourceSet!.has(id))
    && Boolean(judge) && !Array.isArray(judge) && Object.keys(judge!).every((key) => key === "provider" || key === "model" || key === "effort")
    && typeof judge?.provider === "string" && ["claude", "codex", "kimi", "kimi-api", "glm"].includes(String(judge.provider))
    && typeof judge?.model === "string" && Boolean(judge.model) && new TextEncoder().encode(String(judge.model)).byteLength <= 256
    && (judge?.effort === undefined || (typeof judge.effort === "string" && Boolean(judge.effort) && new TextEncoder().encode(judge.effort).byteLength <= 80))
    && typeof synthesis.rubricSha256 === "string" && /^[0-9a-f]{64}$/.test(synthesis.rubricSha256);
}

export function routingDataTypeColor(type: RoutingDataType): string {
  const key = typeof type === "string" ? type : type.kind;
  return ROUTING_TYPE_COLOR[key];
}

const configuredItemType = (value: unknown): RoutingValueDataType | "any" => value === "any" || isRoutingValueDataType(value) ? value : "any";
const listType = (item: unknown): RoutingDataType => ({ kind: "list", item: configuredItemType(item) });
const envelopeType = (item: unknown): RoutingDataType => ({ kind: "envelope", item: configuredItemType(item) });

export function getRoutingPorts(node: GraphNode): RoutingPort[] {
  switch (node.type) {
    case "input": return [controlOutput()];
    case "task-profile": return [
      dataOutput("prompt", "prompt", "text"),
      dataOutput("complexity", "complexity", "number"),
      dataOutput("taskKind", "task kind", "text"),
      dataOutput("requiresBrowser", "needs browser", "boolean"),
      dataOutput("requiresVision", "needs vision", "boolean"),
      dataOutput("parallelBeneficial", "parallel useful", "boolean"),
      dataOutput("profile", "full profile", "json"),
    ];
    case "provider-state": return [
      dataOutput("provider", "provider", "text"),
      dataOutput("available", "available", "boolean"),
      dataOutput("active", "active", "number"),
      dataOutput("queued", "queued", "number"),
      dataOutput("capacity", "capacity", "number"),
      dataOutput("coolingDown", "cooldown", "boolean"),
      dataOutput("state", "full state", "json"),
    ];
    case "literal": return [dataOutput("value", "value", node.config.literalType ?? "text")];
    case "typed-list": {
      const itemType = configuredItemType(node.config.typedList?.itemType);
      return [dataOutput("list", "typed list", listType(itemType)), dataOutput("length", "length", "number")];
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
    case "list-length": return [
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
    case "fact-gate": return [
      dataInput("actual", "observed fact", "any"),
      dataInput("expected", "expected", "any", false),
      dataInput("evidence", "evidence", listType("evidence"), false),
      dataOutput("assessment", "assessment", "assessment"),
      dataOutput("verdict", "verdict", "text"),
    ];
    case "loop-state": {
      const valueType = isRoutingValueDataType(node.config.loopState?.valueType) ? node.config.loopState!.valueType : "text";
      return [
        dataInput("initial", "activation initial", valueType),
        dataInput("next", "next iteration", valueType),
        dataOutput("current", "current iteration", valueType),
        dataOutput("iteration", "committed iteration", "number"),
        dataOutput("hasPrevious", "has previous value", "boolean"),
      ];
    }
    case "loop-plan-builder": return [
      dataInput("purpose", "purpose", "text", false),
      dataInput("workItems", "work items", listType("work-item"), false),
      dataInput("modelCandidates", "model candidates", listType("model-candidate"), false),
      dataInput("bindings", "typed bindings", envelopeType("any"), false),
      dataInput("conditions", "conditions", listType("loop-condition"), false),
      dataOutput("plan", "loop plan", "loop-plan"),
      dataOutput("planId", "plan id", "text"),
    ];
    case "loop-plan-gate": return [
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
    case "loop-next": return [controlInput(), dataInput("assessment", "cause", "assessment", false), controlOutput("next", "next iteration")];
    case "loop-break": return [controlInput(), dataInput("assessment", "cause", "assessment", false), controlOutput("break", "break loop")];
    case "loop-continue": return [controlInput(), dataInput("assessment", "cause", "assessment", false), controlOutput("continue", "continue loop")];
    case "compare": return [dataInput("a", "A", "any"), dataInput("b", "B", "any"), dataOutput("result", "result", "boolean")];
    case "logic": return [
      dataInput("a", "A", "boolean"),
      dataInput("b", "B", "boolean", node.config.logic?.operator !== "not"),
      dataOutput("result", "result", "boolean"),
    ];
    case "branch": return [controlInput(), dataInput("condition", "condition", "boolean"), controlOutput("true", "true"), controlOutput("false", "false")];
    case "switch": return [
      controlInput(),
      dataInput("value", "value", "any"),
      ...(node.config.cases ?? ["case-a", "case-b"]).map((name) => controlOutput(name, name)),
      controlOutput("default", "default"),
    ];
    case "monitor": return [dataInput("value", "value", "any"), dataOutput("value", "value", "any")];
    case "memory-recall": return [
      dataOutput("preferredModel", "preferred model", "text"),
      dataOutput("confidence", "confidence", "number"),
      dataOutput("comparisonRecommended", "compare useful", "boolean"),
      dataOutput("memory", "evidence", "json"),
    ];
    case "model-fit": return [
      dataOutput("snapshot", "frozen model fit", "model-fit"),
      dataOutput("candidates", "candidate models", listType("model-candidate")),
      dataOutput("preferred", "preferred model", "model-candidate"),
      dataOutput("known", "evidence known", "boolean"),
    ];
    case "model-map": return [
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
    case "rubric-examiner": return [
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
    case "synthesis-judge": return [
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
    case "condition": return [controlInput(), controlOutput("true", "true"), controlOutput("false", "false")];
    case "classify": return [
      controlInput(),
      dataInput("context", "visible context", "any", false),
      ...(node.config.classes ?? []).map((name) => controlOutput(name, name)),
    ];
    case "output": return [controlInput()];
    case "model-experiment": return [controlInput(), dataInput("recommendation", "compare useful", "boolean", false), controlOutput()];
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
    case "merge": return [controlInput(), controlOutput()];
  }
}

export function edgeChannel(edge: Pick<GraphEdge, "channel">): EdgeChannel {
  return edge.channel ?? "control";
}

export function findRoutingPort(node: GraphNode, direction: PortDirection, channel: EdgeChannel, handle: string | null | undefined): RoutingPort | undefined {
  const normalized = handle ?? null;
  return getRoutingPorts(node).find((port) => port.direction === direction && port.channel === channel && port.id === normalized);
}

export function inferConnectionChannel(source: GraphNode, sourceHandle: string | null | undefined, target: GraphNode, targetHandle: string | null | undefined): EdgeChannel | undefined {
  for (const channel of ["data", "control"] as const) {
    if (findRoutingPort(source, "output", channel, sourceHandle) && findRoutingPort(target, "input", channel, targetHandle)) return channel;
  }
  return undefined;
}

export function inferOutputDataType(graph: Graph, nodeId: string, handle: string | null | undefined, visiting = new Set<string>()): RoutingDataType {
  const key = `${nodeId}:${handle ?? ""}`;
  if (visiting.has(key)) return "any";
  visiting.add(key);
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return "any";
  if (node.type === "monitor" && (handle ?? "value") === "value") {
    const incoming = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "value");
    if (incoming) return inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting);
  }
  if (node.type === "list-update" && (handle ?? "list") === "list") {
    const incoming = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "list");
    if (incoming) return inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting);
  }
  if (node.type === "list-select" && (handle ?? "item") === "item") {
    const incoming = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "list");
    const incomingType = incoming ? inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting) : undefined;
    if (typeof incomingType === "object" && incomingType.kind === "list") return incomingType.item;
  }
  if (node.type === "list-slice" && (handle ?? "list") === "list") {
    const incoming = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "list");
    if (incoming) return inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting);
  }
  if (node.type === "envelope-get" && (handle ?? "item") === "item") {
    const incoming = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "envelope");
    const incomingType = incoming ? inferOutputDataType(graph, incoming.from, incoming.sourceHandle, visiting) : undefined;
    if (typeof incomingType === "object" && incomingType.kind === "envelope") return incomingType.item;
  }
  return findRoutingPort(node, "output", "data", handle)?.dataType ?? "any";
}

export function validateGraphConnection(graph: Graph, edge: GraphEdge): ConnectionContract {
  const source = graph.nodes.find((node) => node.id === edge.from);
  const target = graph.nodes.find((node) => node.id === edge.to);
  const channel = edgeChannel(edge);
  if (!source || !target) return { valid: false, channel, dataType: channel === "data" ? "any" : "control", reason: "endpoint does not exist" };
  const visibleStateFeedback = channel === "data" && source.id === target.id && source.type === "loop-state" && edge.sourceHandle === "current" && edge.targetHandle === "next";
  if (source.id === target.id && !visibleStateFeedback) return { valid: false, channel, dataType: channel === "data" ? "any" : "control", reason: "a node cannot connect to itself" };
  const sourcePort = findRoutingPort(source, "output", channel, edge.sourceHandle);
  const targetPort = findRoutingPort(target, "input", channel, edge.targetHandle);
  if (!sourcePort) return { valid: false, channel, dataType: channel === "data" ? "any" : "control", reason: `source port ${edge.sourceHandle ?? "default"} is not a ${channel} output` };
  if (!targetPort) return { valid: false, channel, dataType: sourcePort.dataType, reason: `target port ${edge.targetHandle ?? "default"} is not a ${channel} input` };
  const sourceType = channel === "data" ? inferOutputDataType(graph, source.id, edge.sourceHandle) : "control";
  if (!routingDataTypesCompatible(sourceType, targetPort.dataType)) return { valid: false, channel, dataType: sourceType, reason: `${routingDataTypeKey(sourceType)} cannot connect to ${routingDataTypeKey(targetPort.dataType)}` };
  if (targetPort.maxConnections === 1 && graph.edges.some((candidate) => candidate.id !== edge.id && edgeChannel(candidate) === channel && candidate.to === target.id && (candidate.targetHandle ?? null) === targetPort.id)) {
    return { valid: false, channel, dataType: sourceType, reason: `${targetPort.label} accepts one connection` };
  }
  const duplicate = graph.edges.some((candidate) => candidate.id !== edge.id && candidate.from === edge.from && candidate.to === edge.to && edgeChannel(candidate) === channel && (candidate.sourceHandle ?? null) === (edge.sourceHandle ?? null) && (candidate.targetHandle ?? null) === (edge.targetHandle ?? null) && candidate.kind === edge.kind);
  if (duplicate) return { valid: false, channel, dataType: sourceType, reason: "duplicate connection" };
  return { valid: true, channel, dataType: sourceType };
}

const DATA_ONLY_TYPES = new Set(["task-profile", "provider-state", "literal", "typed-list", "list-update", "list-length", "list-select", "list-slice", "envelope", "envelope-get", "fact-gate", "loop-state", "loop-plan-builder", "loop-plan-gate", "compare", "logic", "monitor", "memory-recall", "model-fit"]);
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
      return encoded !== undefined && new TextEncoder().encode(encoded).byteLength <= MAX_CONFIGURED_DATA_BYTES;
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
      return node.config.typedList && validConfiguredItemType(node.config.typedList.itemType) && validItems(node.config.typedList.items, false, node.config.typedList.itemType)
        ? undefined : "configure an item type and at most 256 unique, JSON-safe list items (256 KiB total)";
    case "list-update":
      return node.config.listUpdate
        && validConfiguredItemType(node.config.listUpdate.itemType)
        && (["append", "prepend", "append-all", "remove-first", "remove-all"] as const).includes(node.config.listUpdate.operation)
        && (node.config.listUpdate.match === undefined || (["deep-equal", "text-case-insensitive"] as const).includes(node.config.listUpdate.match))
        ? undefined : "configure a typed append, prepend, append-all, remove-first, or remove-all operation";
    case "list-select":
      return node.config.listSelect
        && validConfiguredItemType(node.config.listSelect.itemType)
        && (node.config.listSelect.index === undefined || (Number.isSafeInteger(node.config.listSelect.index) && node.config.listSelect.index >= 0))
        && (node.config.listSelect.missing === undefined || (["unknown", "error"] as const).includes(node.config.listSelect.missing))
        ? undefined : "configure a non-negative list index and explicit missing-item policy";
    case "list-slice":
      return node.config.listSlice
        && validConfiguredItemType(node.config.listSlice.itemType)
        && (node.config.listSlice.start === undefined || (Number.isSafeInteger(node.config.listSlice.start) && node.config.listSlice.start >= 0))
        && Number.isSafeInteger(node.config.listSlice.count)
        && node.config.listSlice.count >= 1
        && node.config.listSlice.count <= MAX_CONFIGURED_DATA_ITEMS
        ? undefined : "configure a typed range with a non-negative start and 1-256 maximum items";
    case "envelope":
      return node.config.envelope && validConfiguredItemType(node.config.envelope.itemType) && validItems(node.config.envelope.entries, true, node.config.envelope.itemType)
        ? undefined : "configure an item type and at most 256 uniquely keyed, JSON-safe envelope entries (256 KiB total)";
    case "envelope-get":
      return node.config.envelopeGet
        && validConfiguredItemType(node.config.envelopeGet.itemType)
        && (node.config.envelopeGet.key === undefined || DATA_ITEM_ID.test(node.config.envelopeGet.key))
        && (node.config.envelopeGet.missing === undefined || (["unknown", "error"] as const).includes(node.config.envelopeGet.missing))
        ? undefined : "configure a safe envelope key and explicit missing-entry policy";
    case "fact-gate": {
      const config = node.config.factGate;
      const operators = ["equals", "not-equals", "contains", "greater-than", "at-least", "less-than", "at-most", "exists", "is-known", "is-unknown"] as const;
      return config
        && operators.includes(config.operator)
        && (["unknown", "error"] as const).includes(config.missing)
        && (config.reason === undefined || (typeof config.reason === "string" && config.reason.length <= 1_000))
        ? undefined : "configure a deterministic fact operator and explicit missing-data policy";
    }
    case "loop-state": {
      const config = node.config.loopState;
      return config
        && isRoutingValueDataType(config.valueType)
        && Number.isSafeInteger(config.maxBytes)
        && config.maxBytes >= 1_024
        && config.maxBytes <= 4 * 1024 * 1024
        ? undefined : "configure one concrete typed value and a 1 KiB–4 MiB per-activation state limit";
    }
    case "loop-plan-builder": {
      const config = node.config.loopPlan;
      const conditions = config?.conditions ?? [];
      return config
        && LOOP_CONDITION_ID.test(config.targetLoopId)
        && LOOP_CONDITION_ID.test(config.entryId)
        && typeof config.purpose === "string" && Boolean(config.purpose.trim()) && config.purpose.length <= 2_000
        && Number.isSafeInteger(config.maxIterations) && config.maxIterations >= 1 && config.maxIterations <= 100_000
        && (config.maxElapsedMs === undefined || (Number.isSafeInteger(config.maxElapsedMs) && config.maxElapsedMs >= 1 && config.maxElapsedMs <= 2_592_000_000))
        && conditions.length <= 64
        && new Set(conditions.map((condition) => condition.conditionId)).size === conditions.length
        && conditions.every(isRoutingLoopConditionValue)
        ? undefined : "configure a target Loop Region, named entry, finite per-instance bounds, purpose, and at most 64 typed conditions";
    }
    case "loop-plan-gate":
      return node.config.loopPlanGate && LOOP_CONDITION_ID.test(node.config.loopPlanGate.conditionId)
        ? undefined : "choose one stable condition ID from the active loop plan";
    case "model-fit": {
      const config = node.config.modelFit ?? {};
      return (config.scope === undefined || ["project", "global", "both"].includes(config.scope))
        && (config.stage === undefined || ["route", "plan", "propose", "judge", "execute", "verify"].includes(config.stage))
        && (config.taskKind === undefined || (typeof config.taskKind === "string" && Boolean(config.taskKind.trim()) && config.taskKind.length <= 80))
        && (config.taskCategory === undefined || (typeof config.taskCategory === "string" && Boolean(config.taskCategory.trim()) && config.taskCategory.length <= 120))
        && (config.projectArea === undefined || (typeof config.projectArea === "string" && Boolean(config.projectArea.trim()) && config.projectArea.length <= 512))
        && (config.allowedProviders === undefined || validProviderAllowlist(config.allowedProviders))
        && (config.allowedModels === undefined || validModelAllowlist(config.allowedModels))
        ? undefined : "configure a bounded model-fit scope, context, stage, and optional candidate allowlist";
    }
    case "model-map": {
      const config = node.config.modelMap;
      if (!config
        || !["plan", "propose", "judge", "verify", "execute"].includes(config.stage)
        || !Number.isSafeInteger(config.maxCandidates) || config.maxCandidates < 1 || config.maxCandidates > 16
        || !Number.isSafeInteger(config.maxParallel) || config.maxParallel < 1 || config.maxParallel > 4
        || !(config.failurePolicy === "allow-partial" || config.failurePolicy === "require-all")) {
        return "configure a bounded stage, one to 16 candidates, one to four parallel lanes, and an explicit partial-failure policy";
      }
      if (config.stage === "execute" && (config.maxCandidates !== 1 || config.maxParallel !== 1)) {
        return "an execute-stage model map must declare exactly one candidate and one lane";
      }
      return undefined;
    }
    case "rubric-examiner": {
      const config = node.config.rubricExaminer;
      return config
        && ["fixed", "least-cost-qualified"].includes(config.selection)
        && ["route", "plan", "propose", "judge", "execute", "verify"].includes(config.stage)
        && typeof config.rubric === "string" && Boolean(config.rubric.trim()) && new TextEncoder().encode(config.rubric).byteLength <= 32 * 1024
        && Number.isFinite(config.passThreshold) && config.passThreshold >= 0 && config.passThreshold <= 1
        && ["route-unknown", "error"].includes(config.unknownPolicy)
        && (config.minConfidence === undefined || (Number.isFinite(config.minConfidence) && config.minConfidence >= 0 && config.minConfidence <= 1))
        && (config.minSuccessLow === undefined || (Number.isFinite(config.minSuccessLow) && config.minSuccessLow >= 0 && config.minSuccessLow <= 1))
        && (config.maxCandidates === undefined || (Number.isSafeInteger(config.maxCandidates) && config.maxCandidates >= 1 && config.maxCandidates <= 32))
        && (config.allowedProviders === undefined || validProviderAllowlist(config.allowedProviders))
        && (config.allowedModels === undefined || validModelAllowlist(config.allowedModels))
        ? undefined : "configure a bounded rubric, explicit selection policy, threshold, stage, and unknown route";
    }
    case "synthesis-judge": {
      const config = node.config.synthesisJudge;
      return config
        && ["fixed", "least-cost-qualified"].includes(config.selection)
        && typeof config.rubric === "string" && Boolean(config.rubric.trim()) && new TextEncoder().encode(config.rubric).byteLength <= 32 * 1024
        && typeof config.instruction === "string" && Boolean(config.instruction.trim()) && new TextEncoder().encode(config.instruction).byteLength <= 32 * 1024
        && Number.isFinite(config.passThreshold) && config.passThreshold >= 0 && config.passThreshold <= 1
        && ["route-unknown", "error"].includes(config.unknownPolicy)
        && (config.minConfidence === undefined || (Number.isFinite(config.minConfidence) && config.minConfidence >= 0 && config.minConfidence <= 1))
        && (config.minSuccessLow === undefined || (Number.isFinite(config.minSuccessLow) && config.minSuccessLow >= 0 && config.minSuccessLow <= 1))
        && (config.maxCandidates === undefined || (Number.isSafeInteger(config.maxCandidates) && config.maxCandidates >= 1 && config.maxCandidates <= 32))
        && (config.allowedProviders === undefined || validProviderAllowlist(config.allowedProviders))
        && (config.allowedModels === undefined || validModelAllowlist(config.allowedModels))
        ? undefined : "configure a bounded synthesis instruction, rubric, judge selection policy, threshold, and unknown route";
    }
    default:
      return undefined;
  }
}

export function validateRoutingGraph(
  graph: Graph,
  options: { maxExtensionArgumentBytes?: number } = {},
): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const maxExtensionArgumentBytes = options.maxExtensionArgumentBytes ?? DEFAULT_EXTENSION_ARGUMENT_BYTES;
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
  if (!inputs.length) diagnostics.push({ severity: "error", code: "missing-input", message: "The control program needs an Input node." });
  if (inputs.length > 1) diagnostics.push({ severity: "error", code: "multiple-inputs", message: "The control program can have only one Input node." });
  if (!graph.nodes.some((node) => node.type === "output")) diagnostics.push({ severity: "warning", code: "missing-output", message: "No Output node is present; the last stage becomes the result." });
  for (const node of graph.nodes) {
    const collectionIssue = collectionConfigIssue(node);
    if (collectionIssue) diagnostics.push({ severity: "error", code: "data-collection-config", message: `${node.label}: ${collectionIssue}.`, nodeId: node.id });
    if (node.config.agentProfile) {
      const reference = node.config.agentProfile;
      if (node.type !== "model" && node.type !== "review") diagnostics.push({ severity: "error", code: "agent-profile-node-type", message: `${node.label}: reusable profiles may be mounted only on visible Model or Review lanes.`, nodeId: node.id });
      if (!AGENT_PROFILE_ID.test(reference.profileId) || !AGENT_PROFILE_REVISION_ID.test(reference.revisionId) || !SHA256.test(reference.definitionDigest)) diagnostics.push({ severity: "error", code: "agent-profile-reference", message: `${node.label}: profile binding must pin one canonical profile, revision, and definition digest.`, nodeId: node.id });
    }
    if (node.type === "fanout" && (
      !Number.isSafeInteger(node.config.maxParallel)
      || (node.config.maxParallel ?? 0) < 1
      || (node.config.maxParallel ?? 0) > 16
      || (node.config.fanoutFailurePolicy !== "fail_fast" && node.config.fanoutFailurePolicy !== "collect_all")
    )) diagnostics.push({ severity: "error", code: "fanout-policy-required", message: `${node.label}: Fan-out requires maxParallel 1-16 and an explicit fail_fast or collect_all policy.`, nodeId: node.id });
    if (node.type === "loop-plan-builder" && node.config.loopPlan) {
      const target = graph.nodes.find((candidate) => candidate.id === node.config.loopPlan?.targetLoopId);
      if (!target || target.type !== "loop-region" || !target.config.loop) diagnostics.push({ severity: "error", code: "loop-plan-target", message: `${node.label}: targetLoopId must name an authored Loop Region.`, nodeId: node.id });
      else {
        if (!target.config.loop.entries.some((entry) => entry.id === node.config.loopPlan?.entryId)) diagnostics.push({ severity: "error", code: "loop-plan-entry", message: `${node.label}: entryId must name a visible entry on ${target.label}.`, nodeId: node.id, relatedNodeIds: [target.id] });
        if (node.config.loopPlan.maxIterations > target.config.loop.maxIterations || (target.config.loop.maxElapsedMs !== undefined && node.config.loopPlan.maxElapsedMs !== undefined && node.config.loopPlan.maxElapsedMs > target.config.loop.maxElapsedMs)) diagnostics.push({ severity: "error", code: "loop-plan-bounds", message: `${node.label}: a runtime plan may narrow, never widen, its template bounds.`, nodeId: node.id, relatedNodeIds: [target.id] });
      }
    }
    if (node.type === "loop-plan-gate" && !node.parentLoopId) diagnostics.push({ severity: "error", code: "loop-plan-gate-scope", message: `${node.label}: a plan condition gate must be an explicit member of a Loop Region.`, nodeId: node.id });
    if (node.type === "loop-state") {
      const owner = node.parentLoopId ? graph.nodes.find((candidate) => candidate.id === node.parentLoopId && candidate.type === "loop-region") : undefined;
      if (!owner) diagnostics.push({ severity: "error", code: "loop-state-scope", message: `${node.label}: Loop State must be an explicit member of one Loop Region.`, nodeId: node.id });
      else {
        const initial = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "initial");
        const next = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "next");
        const initialSource = initial ? graph.nodes.find((candidate) => candidate.id === initial.from) : undefined;
        const nextSource = next ? graph.nodes.find((candidate) => candidate.id === next.from) : undefined;
        if (initialSource?.parentLoopId !== owner.parentLoopId) diagnostics.push({ severity: "error", code: "loop-state-initial-scope", message: `${node.label}: initial must come from the owning loop's parent scope so it is frozen once per activation.`, nodeId: node.id, edgeId: initial?.id, relatedNodeIds: initialSource ? [owner.id, initialSource.id] : [owner.id] });
        if (nextSource?.parentLoopId !== owner.id) diagnostics.push({ severity: "error", code: "loop-state-next-scope", message: `${node.label}: next must be computed inside its owning loop.`, nodeId: node.id, edgeId: next?.id, relatedNodeIds: nextSource ? [owner.id, nextSource.id] : [owner.id] });
      }
    }
    for (const port of getRoutingPorts(node)) {
      if (port.direction !== "input" || port.channel !== "data" || !port.required) continue;
      if (!graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.to === node.id && (edge.targetHandle ?? null) === port.id)) diagnostics.push({ severity: "error", code: "required-port", message: `${node.label}: connect ${port.label}.`, nodeId: node.id });
    }
    const hasVisibleModelCandidate = graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "candidate");
    if ((node.type === "model" || node.type === "review") && (!node.config.provider || !node.config.model) && !hasVisibleModelCandidate) diagnostics.push({ severity: "warning", code: "unconfigured-model", message: `${node.label}: choose a provider/model or connect a visible model-candidate selection.`, nodeId: node.id });
    if (node.type === "rubric-examiner" && node.config.rubricExaminer?.selection === "fixed" && (!node.config.provider || !node.config.model)) diagnostics.push({ severity: "error", code: "examiner-model", message: `${node.label}: fixed examination requires an explicit provider and model.`, nodeId: node.id });
    if (node.type === "rubric-examiner" && node.config.rubricExaminer?.selection === "least-cost-qualified" && !graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit")) diagnostics.push({ severity: "error", code: "examiner-model-fit", message: `${node.label}: least-cost-qualified selection requires a visible Model Fit connection.`, nodeId: node.id });
    if (node.type === "rubric-examiner") {
      const fitEdge = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit");
      const fitNode = fitEdge ? graph.nodes.find((candidate) => candidate.id === fitEdge.from) : undefined;
      if (fitEdge && fitNode?.type !== "model-fit") diagnostics.push({ severity: "error", code: "examiner-model-fit-source", message: `${node.label}: modelFit must come directly from a visible Model Fit node, not a configured literal or opaque record.`, nodeId: node.id, edgeId: fitEdge.id });
      if (fitNode?.type === "model-fit" && (fitNode.config.modelFit?.stage ?? "judge") !== node.config.rubricExaminer?.stage) diagnostics.push({ severity: "error", code: "examiner-model-fit-stage", message: `${node.label}: its Model Fit stage must match the examiner stage so contextual evidence cannot be silently reused for a different kind of work.`, nodeId: node.id, relatedNodeIds: [fitNode.id], edgeId: fitEdge?.id });
    }
    if (node.type === "synthesis-judge" && node.config.synthesisJudge?.selection === "fixed" && (!node.config.provider || !node.config.model)) diagnostics.push({ severity: "error", code: "synthesis-model", message: `${node.label}: fixed synthesis requires an explicit provider and model.`, nodeId: node.id });
    if (node.type === "synthesis-judge" && node.config.synthesisJudge?.selection === "least-cost-qualified" && !graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit")) diagnostics.push({ severity: "error", code: "synthesis-model-fit", message: `${node.label}: least-cost-qualified synthesis requires a visible judge-stage Model Fit connection.`, nodeId: node.id });
    if (node.type === "synthesis-judge") {
      const fitEdge = graph.edges.find((edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "modelFit");
      const fitNode = fitEdge ? graph.nodes.find((candidate) => candidate.id === fitEdge.from) : undefined;
      if (fitEdge && fitNode?.type !== "model-fit") diagnostics.push({ severity: "error", code: "synthesis-model-fit-source", message: `${node.label}: modelFit must come directly from a visible Model Fit node.`, nodeId: node.id, edgeId: fitEdge.id });
      if (fitNode?.type === "model-fit" && (fitNode.config.modelFit?.stage ?? "judge") !== "judge") diagnostics.push({ severity: "error", code: "synthesis-model-fit-stage", message: `${node.label}: its Model Fit stage must be judge.`, nodeId: node.id, relatedNodeIds: [fitNode.id], edgeId: fitEdge?.id });
    }
    if ((node.config.extensionIds?.length ?? 0) > 16) diagnostics.push({ severity: "error", code: "extension-limit", message: `${node.label}: a node can mount at most 16 Skills & Commands.`, nodeId: node.id });
    if (node.config.extensionIds && new Set(node.config.extensionIds).size !== node.config.extensionIds.length) diagnostics.push({ severity: "error", code: "extension-duplicate", message: `${node.label}: mounted extension IDs must be unique.`, nodeId: node.id });
    if (node.config.extensionIds?.some((id) => !isCanonicalNodeExtensionId(id))) diagnostics.push({ severity: "error", code: "extension-id", message: `${node.label}: mounted definitions must use canonical ext_<sha256> IDs.`, nodeId: node.id });
    if (node.config.mcpServers) {
      const mcp = node.config.mcpServers;
      if (!["inherit", "none", "explicit"].includes(mcp.mode) || !Array.isArray(mcp.serverIds)) diagnostics.push({ severity: "error", code: "mcp-selection-shape", message: `${node.label}: MCP selection must use inherit, none, or an explicit stable-ID subset.`, nodeId: node.id });
      else {
        if (mcp.serverIds.length > 16) diagnostics.push({ severity: "error", code: "mcp-selection-limit", message: `${node.label}: a node can narrow to at most 16 MCP servers.`, nodeId: node.id });
        if (new Set(mcp.serverIds).size !== mcp.serverIds.length) diagnostics.push({ severity: "error", code: "mcp-selection-duplicate", message: `${node.label}: MCP stable IDs must be unique.`, nodeId: node.id });
        if (mcp.serverIds.some((id) => !MCP_SERVER_ID.test(id))) diagnostics.push({ severity: "error", code: "mcp-selection-id", message: `${node.label}: MCP selections must use canonical server UUIDs.`, nodeId: node.id });
        if (mcp.mode === "explicit" && mcp.serverIds.length === 0) diagnostics.push({ severity: "error", code: "mcp-selection-empty", message: `${node.label}: explicit MCP mode requires at least one stable server ID.`, nodeId: node.id });
        if (mcp.mode !== "explicit" && mcp.serverIds.length > 0) diagnostics.push({ severity: "error", code: "mcp-selection-mode", message: `${node.label}: only explicit MCP mode accepts server IDs.`, nodeId: node.id });
      }
    }
    const rawExtensionArgs = node.config.extensionArgs as unknown;
    if (rawExtensionArgs !== undefined) {
      if (typeof rawExtensionArgs !== "object" || rawExtensionArgs === null || Array.isArray(rawExtensionArgs)) {
        diagnostics.push({ severity: "error", code: "extension-arguments-shape", message: `${node.label}: extension arguments must be an object keyed by mounted stable IDs.`, nodeId: node.id });
      } else {
        const extensionArgs = Object.entries(rawExtensionArgs as Record<string, unknown>);
        const mountedIds = new Set(node.config.extensionIds ?? []);
        if (extensionArgs.length > 16) diagnostics.push({ severity: "error", code: "extension-arguments-limit", message: `${node.label}: arguments can be configured for at most 16 mounted definitions.`, nodeId: node.id });
        for (const [id, argsRaw] of extensionArgs) {
          if (!mountedIds.has(id)) diagnostics.push({ severity: "error", code: "extension-arguments-orphan", message: `${node.label}: arguments for ${id} do not belong to a mounted definition.`, nodeId: node.id });
          if (typeof argsRaw !== "string") diagnostics.push({ severity: "error", code: "extension-arguments-type", message: `${node.label}: arguments for ${id} must be a raw string.`, nodeId: node.id });
          else if (extensionArgumentBytes(argsRaw) > maxExtensionArgumentBytes) diagnostics.push({ severity: "error", code: "extension-arguments-bytes", message: `${node.label}: arguments for ${id} exceed the ${maxExtensionArgumentBytes}-byte catalog limit.`, nodeId: node.id });
        }
      }
    }
    if (node.type === "provider-state" && !node.config.providerState?.provider) diagnostics.push({ severity: "error", code: "provider-state", message: `${node.label}: choose a provider to observe.`, nodeId: node.id });
    if (node.type === "reflection") {
      const configured = Boolean(node.config.reflection?.provider || node.config.reflection?.model);
      if (configured && (!node.config.reflection?.provider || !node.config.reflection?.model)) diagnostics.push({ severity: "error", code: "reflection-model", message: `${node.label}: configure both reflection provider and model, or leave both adaptive.`, nodeId: node.id });
    }
    if (node.type === "branch") for (const branch of ["true", "false"]) if (!graph.edges.some((edge) => edgeChannel(edge) === "control" && edge.from === node.id && edge.sourceHandle === branch)) diagnostics.push({ severity: "warning", code: "open-branch", message: `${node.label}: ${branch} has no route.`, nodeId: node.id });
  }
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges.filter((candidate) => edgeChannel(candidate) === "data")) {
    const target = graph.nodes.find((node) => node.id === edge.to);
    if (target?.type === "loop-state" && edge.targetHandle === "next") continue;
    adjacency.set(edge.from, [...(adjacency.get(edge.from) ?? []), edge.to]);
  }
  const active = new Set<string>();
  const complete = new Set<string>();
  const visit = (id: string): boolean => {
    if (active.has(id)) return true;
    if (complete.has(id)) return false;
    active.add(id);
    for (const next of adjacency.get(id) ?? []) if (visit(next)) return true;
    active.delete(id);
    complete.add(id);
    return false;
  };
  if (graph.nodes.some((node) => visit(node.id))) diagnostics.push({ severity: "error", code: "data-cycle", message: "Typed data flow contains a cycle." });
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
    for (const node of graph.nodes) if (!DATA_ONLY_TYPES.has(node.type) && !reachable.has(node.id)) diagnostics.push({ severity: "warning", code: "unreachable", message: `${node.label} is not reachable from Input.`, nodeId: node.id });
  }
  return diagnostics;
}

export const ROUTING_TYPE_COLOR: Record<string, string> = {
  control: "#d8d5cc",
  text: "#4fc3d7",
  number: "#e7a84f",
  boolean: "#ef7994",
  json: "#aa8cf2",
  list: "#44c7b0",
  envelope: "#8d9bf6",
  record: "#aa8cf2",
  "model-candidate": "#58a6ff",
  "model-result": "#79c0ff",
  synthesis: "#d2a8ff",
  "work-item": "#39c5cf",
  evidence: "#c994ff",
  assessment: "#f778ba",
  "loop-condition": "#e7a84f",
  "loop-plan": "#44c7b0",
  "memory-snapshot": "#5bd6c2",
  "model-fit": "#5bd6c2",
  "budget-snapshot": "#e3b341",
  "tool-result": "#7ee787",
  "workspace-state": "#d69df2",
  unknown: "#a09e98",
  any: "#85837d",
};
