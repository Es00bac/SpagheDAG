import { parseMcpSelection } from "./mcp";
import { parsePluginSelection } from "./plugins";
import type {
  AutomationCommandEnvelope,
  AutomationCommandAppliedResult,
  AutomationCommandIntent,
  AutomationCommandRecord,
  AutomationCommandResult,
  AutomationConcurrencyPolicy,
  AutomationDefinition,
  AutomationDefinitionInput,
  AutomationEventEnvelope,
  AutomationEventPayload,
  AutomationFrozenDigests,
  AutomationListView,
  AutomationMisfirePolicy,
  AutomationNotificationListView,
  AutomationNotificationPolicy,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationOccurrenceListView,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationReferenceInput,
  AutomationRevisionView,
  AutomationSchedule,
  AutomationScheduleInput,
  AutomationSchedulePreviewItem,
  AutomationSchedulePreviewView,
  AutomationSafetyProof,
  AutomationTarget,
  AutomationTargetInput,
  AutomationTaskProvenance,
  AutomationUnattendedPolicy,
  ExtensionSelection,
  Graph,
  GraphEdge,
  GraphNode,
  NodeType,
  TaskReferenceInput,
} from "./types";

export const AUTOMATION_PROTOCOL = "spaghedag.automation" as const;
export const AUTOMATION_LIST_PROTOCOL = "spaghedag.automations" as const;
export const AUTOMATION_OCCURRENCE_PROTOCOL = "spaghedag.automation-occurrence" as const;
export const AUTOMATION_OCCURRENCE_LIST_PROTOCOL = "spaghedag.automation-occurrences" as const;
export const AUTOMATION_REVISION_PROTOCOL = "spaghedag.automation-revision" as const;
export const AUTOMATION_PREVIEW_PROTOCOL = "spaghedag.automation-schedule-preview" as const;
export const AUTOMATION_EVENT_PROTOCOL = "spaghedag.automation-events" as const;
export const AUTOMATION_NOTIFICATION_PROTOCOL = "spaghedag.automation-notifications" as const;
export const AUTOMATION_COMMAND_PROTOCOL = "spaghedag.automation-commands" as const;
export const AUTOMATION_COMMAND_RESULT_PROTOCOL = "spaghedag.automation-command-results" as const;
export const AUTOMATION_NOTIFICATION_COMMAND_PROTOCOL = "spaghedag.automation-notification-commands" as const;
export const AUTOMATION_NOTIFICATION_RESULT_PROTOCOL = "spaghedag.automation-notification-results" as const;
export const AUTOMATION_VERSION = 1 as const;
export const AUTOMATION_LIMITS = Object.freeze({
  maxAutomations: 1_000,
  maxNameChars: 200,
  maxActorChars: 200,
  maxPromptChars: 100_000,
  maxReferences: 20,
  maxCronChars: 120,
  maxTimezoneChars: 128,
  maxNotifications: 4,
  maxActive: 4,
  maxPending: 100,
  maxCatchUpOccurrences: 10,
  maxPreviewOccurrences: 20,
  maxManagedWorktrees: 128,
  minMisfireGraceMs: 60_000,
  maxMisfireGraceMs: 604_800_000,
} as const);

const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_INLINE = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_MULTILINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const NODE_TYPES = new Set<NodeType>([
  "input", "task-profile", "provider-state", "literal", "typed-list", "list-update", "list-length",
  "list-select", "list-slice", "envelope", "envelope-get", "fact-gate", "verdict-router", "loop-region",
  "loop-state", "loop-next", "loop-break", "loop-continue", "loop-plan-builder", "loop-plan-gate", "compare",
  "logic", "branch", "switch", "monitor", "memory-recall", "model-fit", "model-map", "rubric-examiner",
  "synthesis-judge", "model-experiment", "memory-write", "reflection", "condition", "classify", "adaptive",
  "model", "review", "fanout", "merge", "output",
]);
const AUTOMATION_STATUSES = new Set(["active", "paused", "completed", "deleted"]);
const OCCURRENCE_STATUSES = new Set([
  "queued", "preparing", "admitted", "running", "cancelling", "succeeded", "failed", "interrupted",
  "needs_attention", "skipped", "cancelled",
]);
const NOTIFICATION_REASONS = new Set(["success", "failure", "needs_attention", "skipped"]);
const COMMAND_INTENTS = new Set<AutomationCommandIntent["type"]>([
  "automation.create", "automation.update", "automation.pause", "automation.resume", "automation.delete",
  "automation.trigger", "occurrence.cancel",
]);

function invalid(detail: string): never {
  throw new Error(`server returned invalid automation data: ${detail}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) invalid(`${label} contains unsupported field ${extra}`);
}

function inlineText(value: unknown, label: string, maxBytes = 8_192): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${label} must be non-empty text`);
  const normalized = value.trim();
  if (UNSAFE_INLINE.test(normalized) || new TextEncoder().encode(normalized).byteLength > maxBytes) {
    invalid(`${label} exceeds its safe text bounds`);
  }
  return normalized;
}

function multilineText(value: unknown, label: string, maxBytes = 256 * 1024): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${label} must be non-empty text`);
  if (UNSAFE_MULTILINE.test(value) || new TextEncoder().encode(value).byteLength > maxBytes) {
    invalid(`${label} exceeds its safe text bounds`);
  }
  return value;
}

function stableId(value: unknown, label: string): string {
  return inlineText(value, label, 512);
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) invalid(`${label} must be a canonical UUID`);
  return value.toLowerCase();
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) invalid(`${label} must be a lowercase SHA-256 digest`);
  return value;
}

function natural(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(`${label} must be a non-negative safe integer`);
  return Number(value);
}

function positive(value: unknown, label: string): number {
  const result = natural(value, label);
  if (result < 1) invalid(`${label} must be positive`);
  return result;
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(`${label} must be epoch milliseconds`);
  return value;
}

function optionalTimestamp(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : timestamp(value, label);
}

function isoTimestamp(value: unknown, label: string): string {
  const text = inlineText(value, label, 128);
  if (!ISO_TIMESTAMP.test(text) || !Number.isFinite(Date.parse(text))) invalid(`${label} must be an ISO-8601 date-time`);
  return text;
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) invalid(`${label} must not contain duplicates`);
}

export interface AutomationCursorExpectation {
  order: "ascending" | "descending";
  afterCursor?: number;
  beforeCursor?: number;
}

function validateCursorPage(cursors: number[], expectation: AutomationCursorExpectation, label: string): void {
  if (expectation.afterCursor !== undefined && expectation.beforeCursor !== undefined) invalid(`${label} cannot have both cursor boundaries`);
  for (let index = 0; index < cursors.length; index += 1) {
    const cursor = cursors[index]!;
    if (expectation.afterCursor !== undefined && cursor <= expectation.afterCursor) invalid(`${label} contains an item at or before afterCursor`);
    if (expectation.beforeCursor !== undefined && cursor >= expectation.beforeCursor) invalid(`${label} contains an item at or after beforeCursor`);
    if (index === 0) continue;
    const previous = cursors[index - 1]!;
    if (expectation.order === "ascending" ? cursor <= previous : cursor >= previous) invalid(`${label} is not strictly ${expectation.order}`);
  }
}

function safeJson(value: unknown, label: string, depth = 0): unknown {
  if (depth > 32) invalid(`${label} exceeds the supported nesting depth`);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid(`${label} contains a non-finite number`);
    return value;
  }
  if (typeof value === "string") {
    if (UNSAFE_MULTILINE.test(value)) invalid(`${label} contains unsafe control characters`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => safeJson(item, `${label}[${index}]`, depth + 1));
  const row = object(value, label);
  return Object.fromEntries(Object.entries(row).map(([key, item]) => {
    if (!key || UNSAFE_INLINE.test(key)) invalid(`${label} contains an unsafe property name`);
    return [key, safeJson(item, `${label}.${key}`, depth + 1)];
  }));
}

function parseGraph(value: unknown, label: string): Graph {
  const row = object(value, label);
  exact(row, ["id", "name", "languageVersion", "limits", "builtin", "preset", "nodes", "edges"], label);
  if (!Array.isArray(row.nodes) || !Array.isArray(row.edges)) invalid(`${label} nodes and edges must be arrays`);
  const nodes: GraphNode[] = row.nodes.map((value, index) => {
    const node = object(value, `${label}.nodes[${index}]`);
    exact(node, ["id", "type", "label", "config", "position", "parentLoopId", "size"], `${label}.nodes[${index}]`);
    if (!NODE_TYPES.has(node.type as NodeType)) invalid(`${label}.nodes[${index}].type is unsupported`);
    const position = object(node.position, `${label}.nodes[${index}].position`);
    exact(position, ["x", "y"], `${label}.nodes[${index}].position`);
    if (typeof position.x !== "number" || !Number.isFinite(position.x) || typeof position.y !== "number" || !Number.isFinite(position.y)) {
      invalid(`${label}.nodes[${index}].position is invalid`);
    }
    const config = safeJson(node.config, `${label}.nodes[${index}].config`) as GraphNode["config"];
    let size: GraphNode["size"];
    if (node.size !== undefined) {
      const dimensions = object(node.size, `${label}.nodes[${index}].size`);
      exact(dimensions, ["width", "height"], `${label}.nodes[${index}].size`);
      if (typeof dimensions.width !== "number" || !Number.isFinite(dimensions.width) || dimensions.width <= 0
        || typeof dimensions.height !== "number" || !Number.isFinite(dimensions.height) || dimensions.height <= 0) invalid(`${label}.nodes[${index}].size is invalid`);
      size = { width: dimensions.width, height: dimensions.height };
    }
    return {
      id: stableId(node.id, `${label}.nodes[${index}].id`),
      type: node.type as NodeType,
      label: inlineText(node.label, `${label}.nodes[${index}].label`, 1_024),
      config,
      position: { x: position.x, y: position.y },
      ...(node.parentLoopId !== undefined ? { parentLoopId: stableId(node.parentLoopId, `${label}.nodes[${index}].parentLoopId`) } : {}),
      ...(size ? { size } : {}),
    };
  });
  unique(nodes.map((node) => node.id), `${label} node IDs`);
  const edges: GraphEdge[] = row.edges.map((value, index) => {
    const edge = object(value, `${label}.edges[${index}]`);
    exact(edge, ["id", "from", "to", "kind", "label", "sourceHandle", "targetHandle", "channel", "dataType"], `${label}.edges[${index}]`);
    if (edge.kind !== "success" && edge.kind !== "limit" && edge.kind !== "fail") invalid(`${label}.edges[${index}].kind is invalid`);
    if (edge.channel !== undefined && edge.channel !== "control" && edge.channel !== "data") invalid(`${label}.edges[${index}].channel is invalid`);
    return {
      id: stableId(edge.id, `${label}.edges[${index}].id`),
      from: stableId(edge.from, `${label}.edges[${index}].from`),
      to: stableId(edge.to, `${label}.edges[${index}].to`),
      kind: edge.kind,
      ...(edge.label !== undefined ? { label: inlineText(edge.label, `${label}.edges[${index}].label`, 1_024) } : {}),
      ...(edge.sourceHandle !== undefined ? { sourceHandle: inlineText(edge.sourceHandle, `${label}.edges[${index}].sourceHandle`, 512) } : {}),
      ...(edge.targetHandle !== undefined ? { targetHandle: inlineText(edge.targetHandle, `${label}.edges[${index}].targetHandle`, 512) } : {}),
      ...(edge.channel !== undefined ? { channel: edge.channel } : {}),
      ...(edge.dataType !== undefined ? { dataType: inlineText(edge.dataType, `${label}.edges[${index}].dataType`, 128) as GraphEdge["dataType"] } : {}),
    };
  });
  unique(edges.map((edge) => edge.id), `${label} edge IDs`);
  let limits: Graph["limits"];
  if (row.limits !== undefined) {
    const value = object(row.limits, `${label}.limits`);
    exact(value, ["maxControlSteps", "maxLoopDepth"], `${label}.limits`);
    limits = { maxControlSteps: positive(value.maxControlSteps, `${label}.limits.maxControlSteps`), maxLoopDepth: positive(value.maxLoopDepth, `${label}.limits.maxLoopDepth`) };
  }
  if (row.languageVersion !== undefined && row.languageVersion !== 1 && row.languageVersion !== 2) invalid(`${label}.languageVersion is invalid`);
  if (row.builtin !== undefined && typeof row.builtin !== "boolean") invalid(`${label}.builtin must be boolean`);
  const preset = row.preset === undefined ? undefined : safeJson(row.preset, `${label}.preset`) as Graph["preset"];
  return {
    id: stableId(row.id, `${label}.id`),
    name: inlineText(row.name, `${label}.name`, 1_024),
    ...(row.languageVersion !== undefined ? { languageVersion: row.languageVersion } : {}),
    ...(limits ? { limits } : {}),
    ...(row.builtin !== undefined ? { builtin: row.builtin } : {}),
    ...(preset ? { preset } : {}),
    nodes,
    edges,
  };
}

function parseReference(value: unknown, label: string, capture: "automation" | "task"): TaskReferenceInput | AutomationReferenceInput {
  const row = object(value, label);
  const base = ["id", "type", "label"];
  const id = stableId(row.id, `${label}.id`);
  const extraCapture = capture === "automation" ? ["capture"] : [];
  const common = { id, ...(row.label !== undefined ? { label: inlineText(row.label, `${label}.label`, 1_024) } : {}) };
  if (row.type === "project_file" || row.type === "project_folder") {
    exact(row, [...base, "projectId", "path", ...extraCapture], label);
    const referenceType = row.type as "project_file" | "project_folder";
    const result = { ...common, type: referenceType, ...(row.projectId !== undefined ? { projectId: stableId(row.projectId, `${label}.projectId`) } : {}), path: inlineText(row.path, `${label}.path`, 8_192) } as Extract<TaskReferenceInput, { type: "project_file" | "project_folder" }>;
    if (capture === "automation") {
      if (row.capture !== "at_occurrence") invalid(`${label}.capture must be at_occurrence`);
      return { ...result, capture: "at_occurrence" };
    }
    return result;
  }
  if (row.type === "upload") {
    exact(row, [...base, "uploadId", ...extraCapture], label);
    const result = { ...common, type: "upload" as const, uploadId: stableId(row.uploadId, `${label}.uploadId`) };
    if (capture === "automation") {
      if (row.capture !== "at_definition") invalid(`${label}.capture must be at_definition`);
      return { ...result, capture: "at_definition" };
    }
    return result;
  }
  if (row.type === "git_diff") {
    exact(row, [...base, "projectId", "mode", "paths", ...extraCapture], label);
    if (row.mode !== "working" && row.mode !== "staged" && row.mode !== "both") invalid(`${label}.mode is invalid`);
    if (row.paths !== undefined && !Array.isArray(row.paths)) invalid(`${label}.paths must be an array`);
    const paths = (row.paths ?? []).map((path, index) => inlineText(path, `${label}.paths[${index}]`, 8_192));
    unique(paths, `${label}.paths`);
    const mode = row.mode as "working" | "staged" | "both";
    const result = { ...common, type: "git_diff" as const, ...(row.projectId !== undefined ? { projectId: stableId(row.projectId, `${label}.projectId`) } : {}), mode, ...(paths.length ? { paths } : {}) };
    if (capture === "automation") {
      if (row.capture !== "at_occurrence") invalid(`${label}.capture must be at_occurrence`);
      return { ...result, capture: "at_occurrence" };
    }
    return result;
  }
  if (row.type === "task_event") {
    exact(row, [...base, "taskId", "eventSeq", ...extraCapture], label);
    const result = { ...common, type: "task_event" as const, taskId: stableId(row.taskId, `${label}.taskId`), ...(row.eventSeq !== undefined ? { eventSeq: positive(row.eventSeq, `${label}.eventSeq`) } : {}) };
    if (capture === "automation") {
      if (row.capture !== "at_definition") invalid(`${label}.capture must be at_definition`);
      return { ...result, capture: "at_definition" };
    }
    return result;
  }
  invalid(`${label}.type is unsupported`);
}

function parseExtensionSelection(value: unknown, label: string): ExtensionSelection {
  const row = object(value, label);
  exact(row, ["explicit", "implicit", "expectedCatalogDigest"], label);
  if (!Array.isArray(row.explicit) || row.explicit.length > 128) invalid(`${label}.explicit must be a bounded array`);
  if (row.implicit !== "allow" && row.implicit !== "deny") invalid(`${label}.implicit is invalid`);
  const explicit = row.explicit.map((value, index) => {
    const entry = object(value, `${label}.explicit[${index}]`);
    exact(entry, ["extensionId", "argsRaw"], `${label}.explicit[${index}]`);
    return {
      extensionId: stableId(entry.extensionId, `${label}.explicit[${index}].extensionId`),
      ...(entry.argsRaw !== undefined ? { argsRaw: multilineText(entry.argsRaw, `${label}.explicit[${index}].argsRaw`, 64 * 1024) } : {}),
    };
  });
  unique(explicit.map((entry) => entry.extensionId), `${label}.explicit extension IDs`);
  return { explicit, implicit: row.implicit, ...(row.expectedCatalogDigest !== undefined ? { expectedCatalogDigest: digest(row.expectedCatalogDigest, `${label}.expectedCatalogDigest`) } : {}) };
}

export function parseAutomationScheduleInput(value: unknown): AutomationScheduleInput {
  const row = object(value, "automation schedule input");
  if (row.kind === "at") {
    exact(row, ["kind", "at"], "automation schedule input");
    if (typeof row.at === "number") return { kind: "at", at: timestamp(row.at, "automation schedule input.at") };
    return { kind: "at", at: inlineText(row.at, "automation schedule input.at", 128) };
  }
  if (row.kind !== "cron") invalid("automation schedule input.kind is unsupported");
  exact(row, ["kind", "expression", "timezone", "dialect", "dstPolicy"], "automation schedule input");
  if (row.dialect !== undefined && row.dialect !== "numeric-vixie-5") invalid("automation schedule input.dialect is invalid");
  let dstPolicy: { gap: "skip"; overlap: "first" } | undefined;
  if (row.dstPolicy !== undefined) {
    const policy = object(row.dstPolicy, "automation schedule input.dstPolicy");
    exact(policy, ["gap", "overlap"], "automation schedule input.dstPolicy");
    if (policy.gap !== "skip" || policy.overlap !== "first") invalid("automation schedule input.dstPolicy is invalid");
    dstPolicy = { gap: "skip", overlap: "first" };
  }
  const expression = inlineText(row.expression, "automation schedule input.expression", AUTOMATION_LIMITS.maxCronChars * 4);
  const timezone = inlineText(row.timezone, "automation schedule input.timezone", AUTOMATION_LIMITS.maxTimezoneChars * 4);
  if (expression.length > AUTOMATION_LIMITS.maxCronChars || timezone.length > AUTOMATION_LIMITS.maxTimezoneChars) invalid("automation schedule input exceeds its declared character limit");
  return { kind: "cron", expression, timezone, ...(row.dialect ? { dialect: "numeric-vixie-5" } : {}), ...(dstPolicy ? { dstPolicy } : {}) };
}

export function parseAutomationSchedule(value: unknown): AutomationSchedule {
  const input = parseAutomationScheduleInput(value);
  if (input.kind === "at") {
    const at = input.at;
    if (typeof at !== "number") invalid("normalized at schedule must use epoch milliseconds");
    return { kind: "at", at };
  }
  if (input.dialect !== "numeric-vixie-5" || input.dstPolicy?.gap !== "skip" || input.dstPolicy.overlap !== "first") invalid("normalized cron schedule lacks fixed dialect or DST policy");
  return { ...input, dialect: "numeric-vixie-5", dstPolicy: { gap: "skip", overlap: "first" } };
}

function parseMisfire(value: unknown, label: string): AutomationMisfirePolicy {
  const row = object(value, label);
  if (row.mode === "skip") {
    exact(row, ["mode"], label);
    return { mode: "skip" };
  }
  if (row.mode === "fire_once") {
    exact(row, ["mode", "graceMs"], label);
    const graceMs = natural(row.graceMs, `${label}.graceMs`);
    if (graceMs < AUTOMATION_LIMITS.minMisfireGraceMs || graceMs > AUTOMATION_LIMITS.maxMisfireGraceMs) invalid(`${label}.graceMs exceeds its declared range`);
    return { mode: "fire_once", graceMs };
  }
  if (row.mode === "catch_up") {
    exact(row, ["mode", "graceMs", "maxOccurrences"], label);
    const graceMs = natural(row.graceMs, `${label}.graceMs`);
    const maxOccurrences = positive(row.maxOccurrences, `${label}.maxOccurrences`);
    if (graceMs < AUTOMATION_LIMITS.minMisfireGraceMs || graceMs > AUTOMATION_LIMITS.maxMisfireGraceMs || maxOccurrences > AUTOMATION_LIMITS.maxCatchUpOccurrences) invalid(`${label} exceeds its declared limits`);
    return { mode: "catch_up", graceMs, maxOccurrences };
  }
  invalid(`${label}.mode is unsupported`);
}

function parseConcurrency(value: unknown, label: string): AutomationConcurrencyPolicy {
  const row = object(value, label);
  exact(row, ["maxActive", "overlap", "maxPending"], label);
  if (row.overlap !== "skip" && row.overlap !== "queue" && row.overlap !== "coalesce_latest") invalid(`${label}.overlap is invalid`);
  const maxActive = positive(row.maxActive, `${label}.maxActive`);
  const maxPending = natural(row.maxPending, `${label}.maxPending`);
  if (maxActive > AUTOMATION_LIMITS.maxActive || maxPending > AUTOMATION_LIMITS.maxPending) invalid(`${label} exceeds its declared limits`);
  return { maxActive, overlap: row.overlap, maxPending };
}

function parseUnattended(value: unknown, label: string): AutomationUnattendedPolicy {
  const row = object(value, label);
  exact(row, ["approvalPolicy", "uncertainEffect"], label);
  if (row.approvalPolicy !== "deny" || row.uncertainEffect !== "needs_attention") invalid(`${label} overclaims unsupported unattended authority`);
  return { approvalPolicy: "deny", uncertainEffect: "needs_attention" };
}

function parseNotifications(value: unknown, label: string): AutomationNotificationPolicy {
  const row = object(value, label);
  exact(row, ["notifyOn"], label);
  if (!Array.isArray(row.notifyOn) || row.notifyOn.length > AUTOMATION_LIMITS.maxNotifications) invalid(`${label}.notifyOn must be a bounded array`);
  const notifyOn = row.notifyOn.map((item, index) => {
    if (!NOTIFICATION_REASONS.has(String(item))) invalid(`${label}.notifyOn[${index}] is unsupported`);
    return item as AutomationNotificationPolicy["notifyOn"][number];
  });
  unique(notifyOn, `${label}.notifyOn`);
  return { notifyOn };
}

function parseTarget(value: unknown, label: string, normalized = false): AutomationTargetInput | AutomationTarget {
  const row = object(value, label);
  if (row.kind === "fresh_task") {
    exact(row, ["kind", "projectId", "prompt", "graphId", "graph", "references", "extensions", "mcp", "plugins", "workspace"], label);
    if (row.references !== undefined && (!Array.isArray(row.references) || row.references.length > AUTOMATION_LIMITS.maxReferences)) invalid(`${label}.references must be a bounded array`);
    let workspace: { mode: "isolated_git_worktree" | "shared_read_only" } | undefined;
    if (row.workspace !== undefined) {
      const workspaceRow = object(row.workspace, `${label}.workspace`);
      exact(workspaceRow, ["mode"], `${label}.workspace`);
      if (workspaceRow.mode !== "isolated_git_worktree" && workspaceRow.mode !== "shared_read_only") invalid(`${label}.workspace.mode is unsupported`);
      workspace = { mode: workspaceRow.mode };
    } else if (normalized) {
      invalid(`${label}.workspace is required in normalized automation data`);
    }
    const prompt = multilineText(row.prompt, `${label}.prompt`, AUTOMATION_LIMITS.maxPromptChars * 4);
    if (prompt.length > AUTOMATION_LIMITS.maxPromptChars) invalid(`${label}.prompt exceeds its declared character limit`);
    return {
      kind: "fresh_task",
      projectId: stableId(row.projectId, `${label}.projectId`),
      prompt,
      ...(row.graphId !== undefined ? { graphId: stableId(row.graphId, `${label}.graphId`) } : {}),
      ...(row.graph !== undefined ? { graph: parseGraph(row.graph, `${label}.graph`) } : {}),
      ...(row.references !== undefined ? { references: row.references.map((reference, index) => parseReference(reference, `${label}.references[${index}]`, "automation") as AutomationReferenceInput) } : {}),
      ...(row.extensions !== undefined ? { extensions: parseExtensionSelection(row.extensions, `${label}.extensions`) } : {}),
      ...(row.mcp !== undefined ? { mcp: parseMcpSelection(row.mcp) } : {}),
      ...(row.plugins !== undefined ? { plugins: parsePluginSelection(row.plugins) } : {}),
      ...(workspace ? { workspace } : {}),
    };
  }
  if (row.kind !== "existing_task") invalid(`${label}.kind is unsupported`);
  exact(row, ["kind", "taskId", "projectId", "nodeId", "prompt", "references", "extensions"], label);
  if (normalized && row.projectId === undefined) invalid(`${label}.projectId is required in normalized automation data`);
  if (!normalized && row.projectId !== undefined) invalid(`${label}.projectId is server-owned normalized evidence`);
  if (row.references !== undefined && (!Array.isArray(row.references) || row.references.length > AUTOMATION_LIMITS.maxReferences)) invalid(`${label}.references must be a bounded array`);
  const prompt = multilineText(row.prompt, `${label}.prompt`, AUTOMATION_LIMITS.maxPromptChars * 4);
  if (prompt.length > AUTOMATION_LIMITS.maxPromptChars) invalid(`${label}.prompt exceeds its declared character limit`);
  return {
    kind: "existing_task",
    taskId: stableId(row.taskId, `${label}.taskId`),
    ...(row.projectId !== undefined ? { projectId: stableId(row.projectId, `${label}.projectId`) } : {}),
    nodeId: stableId(row.nodeId, `${label}.nodeId`),
    prompt,
    ...(row.references !== undefined ? { references: row.references.map((reference, index) => parseReference(reference, `${label}.references[${index}]`, "automation") as AutomationReferenceInput) } : {}),
    ...(row.extensions !== undefined ? { extensions: parseExtensionSelection(row.extensions, `${label}.extensions`) } : {}),
  } as AutomationTargetInput | AutomationTarget;
}

export function parseAutomationDefinitionInput(value: unknown): AutomationDefinitionInput {
  const row = object(value, "automation definition input");
  exact(row, ["name", "schedule", "target", "misfirePolicy", "concurrencyPolicy", "unattendedPolicy", "notifications"], "automation definition input");
  const name = inlineText(row.name, "automation definition input.name", AUTOMATION_LIMITS.maxNameChars * 4);
  if (name.length > AUTOMATION_LIMITS.maxNameChars) invalid("automation definition input.name exceeds its declared character limit");
  return {
    name,
    schedule: parseAutomationScheduleInput(row.schedule),
    target: parseTarget(row.target, "automation definition input.target") as AutomationTargetInput,
    ...(row.misfirePolicy !== undefined ? { misfirePolicy: parseMisfire(row.misfirePolicy, "automation definition input.misfirePolicy") } : {}),
    ...(row.concurrencyPolicy !== undefined ? { concurrencyPolicy: parseConcurrency(row.concurrencyPolicy, "automation definition input.concurrencyPolicy") } : {}),
    ...(row.unattendedPolicy !== undefined ? { unattendedPolicy: parseUnattended(row.unattendedPolicy, "automation definition input.unattendedPolicy") } : {}),
    ...(row.notifications !== undefined ? { notifications: parseNotifications(row.notifications, "automation definition input.notifications") } : {}),
  };
}

function parseDefinition(value: unknown): AutomationDefinition {
  const row = object(value, "automation definition");
  exact(row, ["name", "schedule", "target", "misfirePolicy", "concurrencyPolicy", "unattendedPolicy", "notifications"], "automation definition");
  const name = inlineText(row.name, "automation definition.name", AUTOMATION_LIMITS.maxNameChars * 4);
  if (name.length > AUTOMATION_LIMITS.maxNameChars) invalid("automation definition.name exceeds its declared character limit");
  return {
    name,
    schedule: parseAutomationSchedule(row.schedule),
    target: parseTarget(row.target, "automation definition.target", true) as AutomationTarget,
    misfirePolicy: parseMisfire(row.misfirePolicy, "automation definition.misfirePolicy"),
    concurrencyPolicy: parseConcurrency(row.concurrencyPolicy, "automation definition.concurrencyPolicy"),
    unattendedPolicy: parseUnattended(row.unattendedPolicy, "automation definition.unattendedPolicy"),
    notifications: parseNotifications(row.notifications, "automation definition.notifications"),
  };
}

function parseFrozen(value: unknown, label: string): AutomationFrozenDigests {
  const row = object(value, label);
  exact(row, ["templateDigest", "projectBindingDigest", "graphDigest", "instructionDigest", "extensionDigest", "mcpDigest", "pluginDigest", "staticReferenceDigest", "mutableReferencePolicyDigest", "effectFreeProofDigest"], label);
  const optional = (key: "projectBindingDigest" | "graphDigest" | "instructionDigest" | "extensionDigest" | "mcpDigest" | "pluginDigest" | "effectFreeProofDigest") => row[key] === undefined ? {} : { [key]: digest(row[key], `${label}.${key}`) };
  return {
    templateDigest: digest(row.templateDigest, `${label}.templateDigest`),
    ...optional("projectBindingDigest"),
    ...optional("graphDigest"),
    ...optional("instructionDigest"),
    ...optional("extensionDigest"),
    ...optional("mcpDigest"),
    ...optional("pluginDigest"),
    staticReferenceDigest: digest(row.staticReferenceDigest, `${label}.staticReferenceDigest`),
    mutableReferencePolicyDigest: digest(row.mutableReferencePolicyDigest, `${label}.mutableReferencePolicyDigest`),
    ...optional("effectFreeProofDigest"),
  } as AutomationFrozenDigests;
}

function parseSafetyProof(value: unknown, label: string): AutomationSafetyProof {
  const row = object(value, label);
  exact(row, ["verdict", "policyVersion", "graphDigest", "forbiddenCapabilities", "reasons"], label);
  if (row.verdict !== "effect_free_read_only" || row.policyVersion !== "automation-v1") invalid(`${label} capability verdict is invalid`);
  if (!Array.isArray(row.forbiddenCapabilities) || !Array.isArray(row.reasons)) invalid(`${label} lists are invalid`);
  const allowed = new Set(["browser", "mcp", "terminal", "write", "approval", "unknown_runtime"]);
  const forbiddenCapabilities = row.forbiddenCapabilities.map((item, index) => {
    if (!allowed.has(String(item))) invalid(`${label}.forbiddenCapabilities[${index}] is invalid`);
    return item as AutomationSafetyProof["forbiddenCapabilities"][number];
  });
  unique(forbiddenCapabilities, `${label}.forbiddenCapabilities`);
  const reasons = row.reasons.map((item, index) => inlineText(item, `${label}.reasons[${index}]`, 8_192));
  return { verdict: "effect_free_read_only", policyVersion: "automation-v1", graphDigest: digest(row.graphDigest, `${label}.graphDigest`), forbiddenCapabilities, reasons };
}

export function parseAutomationRecord(value: unknown, expectedAutomationId?: string): AutomationRecord {
  const row = object(value, "automation record");
  exact(row, ["protocol", "version", "cursor", "automationId", "revision", "definitionRevision", "status", "definition", "frozen", "safetyProof", "nextFireAt", "nextFireDefinitionRevision", "pausedAt", "pauseReason", "createdByCommandId", "createdAt", "updatedAt", "capabilities"], "automation record");
  if (row.protocol !== AUTOMATION_PROTOCOL || row.version !== AUTOMATION_VERSION) invalid("automation record protocol is invalid");
  const automationId = stableId(row.automationId, "automation record.automationId");
  if (expectedAutomationId !== undefined && automationId !== expectedAutomationId) invalid("automation record identity does not match the requested automation");
  if (!AUTOMATION_STATUSES.has(String(row.status))) invalid("automation record.status is unsupported");
  if (row.pauseReason !== undefined && row.pauseReason !== "operator" && row.pauseReason !== "system_attention") invalid("automation record.pauseReason is unsupported");
  const capabilities = object(row.capabilities, "automation record.capabilities");
  exact(capabilities, ["executionHost", "requiresServerRunning", "providerNativeSchedule", "unattendedWrite", "externalNotifications", "approvalPolicy", "sharedWritableWorkspace", "successSemantics"], "automation record.capabilities");
  if (capabilities.executionHost !== "local_host" || capabilities.requiresServerRunning !== true || capabilities.providerNativeSchedule !== false
    || capabilities.unattendedWrite !== "unsupported" || capabilities.externalNotifications !== false
    || capabilities.approvalPolicy !== "deny_only" || capabilities.sharedWritableWorkspace !== false
    || capabilities.successSemantics !== "execution_completed_unverified") invalid("automation capability truth is invalid");
  return {
    protocol: AUTOMATION_PROTOCOL,
    version: AUTOMATION_VERSION,
    cursor: natural(row.cursor, "automation record.cursor"),
    automationId,
    revision: natural(row.revision, "automation record.revision"),
    definitionRevision: positive(row.definitionRevision, "automation record.definitionRevision"),
    status: row.status as AutomationRecord["status"],
    definition: parseDefinition(row.definition),
    frozen: parseFrozen(row.frozen, "automation record.frozen"),
    ...(row.safetyProof !== undefined ? { safetyProof: parseSafetyProof(row.safetyProof, "automation record.safetyProof") } : {}),
    ...(row.nextFireAt !== undefined ? { nextFireAt: timestamp(row.nextFireAt, "automation record.nextFireAt") } : {}),
    ...(row.nextFireDefinitionRevision !== undefined ? { nextFireDefinitionRevision: positive(row.nextFireDefinitionRevision, "automation record.nextFireDefinitionRevision") } : {}),
    ...(row.pausedAt !== undefined ? { pausedAt: timestamp(row.pausedAt, "automation record.pausedAt") } : {}),
    ...(row.pauseReason !== undefined ? { pauseReason: row.pauseReason } : {}),
    createdByCommandId: uuid(row.createdByCommandId, "automation record.createdByCommandId"),
    createdAt: timestamp(row.createdAt, "automation record.createdAt"),
    updatedAt: timestamp(row.updatedAt, "automation record.updatedAt"),
    capabilities: { executionHost: "local_host", requiresServerRunning: true, providerNativeSchedule: false, unattendedWrite: "unsupported", externalNotifications: false, approvalPolicy: "deny_only", sharedWritableWorkspace: false, successSemantics: "execution_completed_unverified" },
  };
}

export function parseAutomationList(
  value: unknown,
  expectation: AutomationCursorExpectation = { order: "descending" },
): AutomationListView {
  const row = object(value, "automation list");
  exact(row, ["protocol", "version", "items", "nextCursor", "previousCursor", "limits"], "automation list");
  if (row.protocol !== AUTOMATION_LIST_PROTOCOL || row.version !== AUTOMATION_VERSION || !Array.isArray(row.items) || row.items.length > 100) invalid("automation list protocol or item bound is invalid");
  const items = row.items.map((item) => parseAutomationRecord(item));
  unique(items.map((item) => item.automationId), "automation list IDs");
  validateCursorPage(items.map((item) => item.cursor), expectation, "automation list cursors");
  const limits = object(row.limits, "automation list.limits");
  exact(limits, ["maxAutomations", "maxPendingOccurrences", "maxCatchUpOccurrences", "maxManagedWorktrees", "occurrenceHistoryRetention", "eventHistoryRetention"], "automation list.limits");
  if (limits.occurrenceHistoryRetention !== "durable_unbounded_v1" || limits.eventHistoryRetention !== "durable_unbounded_v1") invalid("automation list retention truth is invalid");
  return { protocol: AUTOMATION_LIST_PROTOCOL, version: AUTOMATION_VERSION, items, ...(row.nextCursor !== undefined ? { nextCursor: natural(row.nextCursor, "automation list.nextCursor") } : {}), ...(row.previousCursor !== undefined ? { previousCursor: natural(row.previousCursor, "automation list.previousCursor") } : {}), limits: { maxAutomations: positive(limits.maxAutomations, "automation list.limits.maxAutomations"), maxPendingOccurrences: positive(limits.maxPendingOccurrences, "automation list.limits.maxPendingOccurrences"), maxCatchUpOccurrences: positive(limits.maxCatchUpOccurrences, "automation list.limits.maxCatchUpOccurrences"), maxManagedWorktrees: positive(limits.maxManagedWorktrees, "automation list.limits.maxManagedWorktrees"), occurrenceHistoryRetention: "durable_unbounded_v1", eventHistoryRetention: "durable_unbounded_v1" } };
}

export function parseAutomationRevision(value: unknown, expectedAutomationId?: string, expectedDefinitionRevision?: number): AutomationRevisionView {
  const row = object(value, "automation revision");
  exact(row, ["protocol", "version", "automationId", "definitionRevision", "definition", "frozen", "safetyProof", "capturedAt", "componentCounts", "createdByCommandId", "createdAt"], "automation revision");
  if (row.protocol !== AUTOMATION_REVISION_PROTOCOL || row.version !== AUTOMATION_VERSION) invalid("automation revision protocol is invalid");
  const automationId = stableId(row.automationId, "automation revision.automationId");
  const definitionRevision = positive(row.definitionRevision, "automation revision.definitionRevision");
  if (expectedAutomationId !== undefined && automationId !== expectedAutomationId) invalid("automation revision identity mismatch");
  if (expectedDefinitionRevision !== undefined && definitionRevision !== expectedDefinitionRevision) invalid("automation revision number mismatch");
  const counts = object(row.componentCounts, "automation revision.componentCounts");
  exact(counts, ["staticReferences", "mutableReferences", "extensions", "mcpServers", "plugins"], "automation revision.componentCounts");
  return {
    protocol: AUTOMATION_REVISION_PROTOCOL, version: AUTOMATION_VERSION, automationId, definitionRevision,
    definition: parseDefinition(row.definition), frozen: parseFrozen(row.frozen, "automation revision.frozen"),
    ...(row.safetyProof !== undefined ? { safetyProof: parseSafetyProof(row.safetyProof, "automation revision.safetyProof") } : {}),
    capturedAt: timestamp(row.capturedAt, "automation revision.capturedAt"),
    componentCounts: {
      staticReferences: natural(counts.staticReferences, "automation revision.componentCounts.staticReferences"),
      mutableReferences: natural(counts.mutableReferences, "automation revision.componentCounts.mutableReferences"),
      extensions: natural(counts.extensions, "automation revision.componentCounts.extensions"),
      mcpServers: natural(counts.mcpServers, "automation revision.componentCounts.mcpServers"),
      plugins: natural(counts.plugins, "automation revision.componentCounts.plugins"),
    },
    createdByCommandId: uuid(row.createdByCommandId, "automation revision.createdByCommandId"),
    createdAt: timestamp(row.createdAt, "automation revision.createdAt"),
  };
}

export function parseAutomationOccurrence(value: unknown, expectedOccurrenceId?: string, expectedAutomationId?: string): AutomationOccurrenceRecord {
  const row = object(value, "automation occurrence");
  exact(row, ["protocol", "version", "cursor", "occurrenceId", "automationId", "definitionRevision", "trigger", "targetKind", "scheduledFor", "scheduledUtc", "status", "dispatchState", "templateDigest", "selectorDigest", "taskSnapshotDigest", "taskId", "taskCommandId", "queueItemId", "turnId", "reason", "recoveryState", "coalescedCount", "leaseOwner", "leaseExpiresAt", "schedulerOwnerId", "schedulerGeneration", "createdAt", "capturedAt", "dispatchedAt", "updatedAt", "startedAt", "endedAt", "outcome"], "automation occurrence");
  if (row.protocol !== AUTOMATION_OCCURRENCE_PROTOCOL || row.version !== AUTOMATION_VERSION) invalid("automation occurrence protocol is invalid");
  const occurrenceId = stableId(row.occurrenceId, "automation occurrence.occurrenceId");
  const automationId = stableId(row.automationId, "automation occurrence.automationId");
  if (expectedOccurrenceId !== undefined && occurrenceId !== expectedOccurrenceId) invalid("automation occurrence identity mismatch");
  if (expectedAutomationId !== undefined && automationId !== expectedAutomationId) invalid("automation occurrence owner mismatch");
  if (row.trigger !== "scheduled" && row.trigger !== "manual") invalid("automation occurrence.trigger is invalid");
  if (row.targetKind !== "fresh_task" && row.targetKind !== "existing_task") invalid("automation occurrence.targetKind is invalid");
  if (!OCCURRENCE_STATUSES.has(String(row.status))) invalid("automation occurrence.status is invalid");
  if (row.dispatchState !== "not_dispatched" && row.dispatchState !== "in_flight" && row.dispatchState !== "settled" && row.dispatchState !== "uncertain") invalid("automation occurrence.dispatchState is invalid");
  if (row.recoveryState !== undefined && row.recoveryState !== "none" && row.recoveryState !== "unavailable" && row.recoveryState !== "recoverable" && row.recoveryState !== "needs_operator") invalid("automation occurrence.recoveryState is invalid");
  const scheduledFor = timestamp(row.scheduledFor, "automation occurrence.scheduledFor");
  const scheduledUtc = timestamp(row.scheduledUtc, "automation occurrence.scheduledUtc");
  if (scheduledUtc !== scheduledFor) invalid("automation occurrence UTC slot does not match scheduledFor in V1");
  if ((row.schedulerOwnerId === undefined) !== (row.schedulerGeneration === undefined)) {
    invalid("automation occurrence scheduler fence must include owner and generation together");
  }
  const optionalId = (key: "taskId" | "taskCommandId" | "queueItemId" | "turnId" | "leaseOwner") => row[key] === undefined ? {} : { [key]: stableId(row[key], `automation occurrence.${key}`) };
  let outcome: AutomationOccurrenceRecord["outcome"];
  if (row.outcome !== undefined) {
    const value = object(row.outcome, "automation occurrence.outcome");
    exact(value, ["executionStatus", "verificationStatus"], "automation occurrence.outcome");
    if (!["completed", "failed", "interrupted", "cancelled", "skipped", "needs_attention"].includes(String(value.executionStatus))
      || !["not_configured", "unverified", "verified", "failed", "unknown"].includes(String(value.verificationStatus))) invalid("automation occurrence.outcome is invalid");
    outcome = { executionStatus: value.executionStatus as NonNullable<AutomationOccurrenceRecord["outcome"]>["executionStatus"], verificationStatus: value.verificationStatus as NonNullable<AutomationOccurrenceRecord["outcome"]>["verificationStatus"] };
  }
  return {
    protocol: AUTOMATION_OCCURRENCE_PROTOCOL, version: AUTOMATION_VERSION,
    cursor: natural(row.cursor, "automation occurrence.cursor"), occurrenceId, automationId,
    definitionRevision: positive(row.definitionRevision, "automation occurrence.definitionRevision"), trigger: row.trigger, targetKind: row.targetKind,
    scheduledFor, scheduledUtc, status: row.status as AutomationOccurrenceRecord["status"], dispatchState: row.dispatchState,
    templateDigest: digest(row.templateDigest, "automation occurrence.templateDigest"),
    selectorDigest: digest(row.selectorDigest, "automation occurrence.selectorDigest"),
    ...(row.taskSnapshotDigest !== undefined ? { taskSnapshotDigest: digest(row.taskSnapshotDigest, "automation occurrence.taskSnapshotDigest") } : {}),
    ...optionalId("taskId"), ...optionalId("taskCommandId"), ...optionalId("queueItemId"), ...optionalId("turnId"),
    ...(row.reason !== undefined ? { reason: inlineText(row.reason, "automation occurrence.reason", 8_192) } : {}),
    ...(row.recoveryState !== undefined ? { recoveryState: row.recoveryState } : {}),
    ...(row.coalescedCount !== undefined ? { coalescedCount: positive(row.coalescedCount, "automation occurrence.coalescedCount") } : {}),
    ...optionalId("leaseOwner"),
    ...(row.leaseExpiresAt !== undefined ? { leaseExpiresAt: timestamp(row.leaseExpiresAt, "automation occurrence.leaseExpiresAt") } : {}),
    ...(row.schedulerOwnerId !== undefined ? { schedulerOwnerId: stableId(row.schedulerOwnerId, "automation occurrence.schedulerOwnerId") } : {}),
    ...(row.schedulerGeneration !== undefined ? { schedulerGeneration: natural(row.schedulerGeneration, "automation occurrence.schedulerGeneration") } : {}),
    createdAt: timestamp(row.createdAt, "automation occurrence.createdAt"),
    ...(row.capturedAt !== undefined ? { capturedAt: timestamp(row.capturedAt, "automation occurrence.capturedAt") } : {}),
    ...(row.dispatchedAt !== undefined ? { dispatchedAt: timestamp(row.dispatchedAt, "automation occurrence.dispatchedAt") } : {}),
    updatedAt: timestamp(row.updatedAt, "automation occurrence.updatedAt"),
    ...(row.startedAt !== undefined ? { startedAt: timestamp(row.startedAt, "automation occurrence.startedAt") } : {}),
    ...(row.endedAt !== undefined ? { endedAt: timestamp(row.endedAt, "automation occurrence.endedAt") } : {}),
    ...(outcome ? { outcome } : {}),
  } as AutomationOccurrenceRecord;
}

export function parseAutomationOccurrenceList(
  value: unknown,
  expectedAutomationId: string,
  expectation: AutomationCursorExpectation = { order: "descending" },
): AutomationOccurrenceListView {
  const row = object(value, "automation occurrence list");
  exact(row, ["protocol", "version", "automationId", "items", "nextCursor", "previousCursor"], "automation occurrence list");
  if (row.protocol !== AUTOMATION_OCCURRENCE_LIST_PROTOCOL || row.version !== AUTOMATION_VERSION || !Array.isArray(row.items) || row.items.length > 100) invalid("automation occurrence list protocol or item bound is invalid");
  const automationId = stableId(row.automationId, "automation occurrence list.automationId");
  if (automationId !== expectedAutomationId) invalid("automation occurrence list owner mismatch");
  const items = row.items.map((item) => parseAutomationOccurrence(item, undefined, automationId));
  unique(items.map((item) => item.occurrenceId), "automation occurrence list IDs");
  validateCursorPage(items.map((item) => item.cursor), expectation, "automation occurrence list cursors");
  return { protocol: AUTOMATION_OCCURRENCE_LIST_PROTOCOL, version: AUTOMATION_VERSION, automationId, items, ...(row.nextCursor !== undefined ? { nextCursor: natural(row.nextCursor, "automation occurrence list.nextCursor") } : {}), ...(row.previousCursor !== undefined ? { previousCursor: natural(row.previousCursor, "automation occurrence list.previousCursor") } : {}) };
}

function parsePreviewItem(value: unknown, label: string): AutomationSchedulePreviewItem {
  const row = object(value, label);
  exact(row, ["scheduledFor", "localDateTime", "timezone", "utcOffsetMinutes"], label);
  if (!Number.isSafeInteger(row.utcOffsetMinutes) || Number(row.utcOffsetMinutes) < -1_440 || Number(row.utcOffsetMinutes) > 1_440) invalid(`${label}.utcOffsetMinutes is invalid`);
  return { scheduledFor: timestamp(row.scheduledFor, `${label}.scheduledFor`), localDateTime: inlineText(row.localDateTime, `${label}.localDateTime`, 256), timezone: inlineText(row.timezone, `${label}.timezone`, 256), utcOffsetMinutes: Number(row.utcOffsetMinutes) };
}

export function parseAutomationSchedulePreview(value: unknown): AutomationSchedulePreviewView {
  const row = object(value, "automation schedule preview");
  exact(row, ["protocol", "version", "schedule", "after", "occurrences"], "automation schedule preview");
  if (row.protocol !== AUTOMATION_PREVIEW_PROTOCOL || row.version !== AUTOMATION_VERSION || !Array.isArray(row.occurrences) || row.occurrences.length > 20) invalid("automation schedule preview protocol or occurrence bound is invalid");
  const occurrences = row.occurrences.map((item, index) => parsePreviewItem(item, `automation schedule preview.occurrences[${index}]`));
  for (let index = 1; index < occurrences.length; index += 1) if (occurrences[index]!.scheduledFor <= occurrences[index - 1]!.scheduledFor) invalid("automation schedule preview must be strictly chronological");
  return { protocol: AUTOMATION_PREVIEW_PROTOCOL, version: AUTOMATION_VERSION, schedule: parseAutomationSchedule(row.schedule), after: timestamp(row.after, "automation schedule preview.after"), occurrences };
}

function parseEventPayload(value: unknown): AutomationEventPayload {
  const row = object(value, "automation event payload");
  if (row.type === "automation-state") {
    exact(row, ["type", "action", "status", "definitionRevision", "nextFireAt", "reason", "commandId", "ts"], "automation-state payload");
    if (!["created", "updated", "paused", "resumed", "completed", "deleted", "system-paused"].includes(String(row.action)) || !AUTOMATION_STATUSES.has(String(row.status))) invalid("automation-state action or status is invalid");
    return { type: "automation-state", action: row.action as Extract<AutomationEventPayload, { type: "automation-state" }>["action"], status: row.status as AutomationRecord["status"], definitionRevision: positive(row.definitionRevision, "automation-state.definitionRevision"), ...(row.nextFireAt !== undefined ? { nextFireAt: timestamp(row.nextFireAt, "automation-state.nextFireAt") } : {}), ...(row.reason !== undefined ? { reason: inlineText(row.reason, "automation-state.reason", 8_192) } : {}), ...(row.commandId !== undefined ? { commandId: uuid(row.commandId, "automation-state.commandId") } : {}), ts: timestamp(row.ts, "automation-state.ts") };
  }
  if (row.type === "occurrence-state") {
    exact(row, ["type", "occurrenceId", "definitionRevision", "trigger", "scheduledFor", "status", "taskId", "queueItemId", "turnId", "reason", "ts"], "occurrence-state payload");
    if (row.trigger !== "scheduled" && row.trigger !== "manual") invalid("occurrence-state.trigger is invalid");
    if (!OCCURRENCE_STATUSES.has(String(row.status))) invalid("occurrence-state.status is invalid");
    return { type: "occurrence-state", occurrenceId: stableId(row.occurrenceId, "occurrence-state.occurrenceId"), definitionRevision: positive(row.definitionRevision, "occurrence-state.definitionRevision"), trigger: row.trigger, scheduledFor: timestamp(row.scheduledFor, "occurrence-state.scheduledFor"), status: row.status as AutomationOccurrenceRecord["status"], ...(row.taskId !== undefined ? { taskId: stableId(row.taskId, "occurrence-state.taskId") } : {}), ...(row.queueItemId !== undefined ? { queueItemId: stableId(row.queueItemId, "occurrence-state.queueItemId") } : {}), ...(row.turnId !== undefined ? { turnId: stableId(row.turnId, "occurrence-state.turnId") } : {}), ...(row.reason !== undefined ? { reason: inlineText(row.reason, "occurrence-state.reason", 8_192) } : {}), ts: timestamp(row.ts, "occurrence-state.ts") };
  }
  if (row.type === "automation-misfire") {
    exact(row, ["type", "policy", "missedFrom", "missedThrough", "missedCount", "materializedCount", "ts"], "automation-misfire payload");
    if (row.policy !== "skip" && row.policy !== "fire_once" && row.policy !== "catch_up") invalid("automation-misfire.policy is invalid");
    return { type: "automation-misfire", policy: row.policy, missedFrom: timestamp(row.missedFrom, "automation-misfire.missedFrom"), missedThrough: timestamp(row.missedThrough, "automation-misfire.missedThrough"), missedCount: positive(row.missedCount, "automation-misfire.missedCount"), materializedCount: natural(row.materializedCount, "automation-misfire.materializedCount"), ts: timestamp(row.ts, "automation-misfire.ts") };
  }
  invalid("automation event payload type is unsupported");
}

export function parseAutomationEventEnvelope(value: unknown, expectedAutomationId?: string): AutomationEventEnvelope {
  const row = object(value, "automation event envelope");
  exact(row, ["protocol", "version", "cursor", "seq", "eventId", "automationId", "occurrenceId", "timestamp", "type", "payload", "notification", "schema"], "automation event envelope");
  if (row.protocol !== AUTOMATION_EVENT_PROTOCOL || row.version !== AUTOMATION_VERSION || typeof row.notification !== "boolean") invalid("automation event envelope protocol is invalid");
  const payload = parseEventPayload(row.payload);
  if (row.type !== payload.type || row.schema !== `${AUTOMATION_EVENT_PROTOCOL}/${payload.type}@1`) invalid("automation event envelope type or schema mismatch");
  const automationId = stableId(row.automationId, "automation event envelope.automationId");
  if (expectedAutomationId !== undefined && automationId !== expectedAutomationId) invalid("automation event envelope owner mismatch");
  const occurrenceId = row.occurrenceId === undefined ? undefined : stableId(row.occurrenceId, "automation event envelope.occurrenceId");
  if (payload.type === "occurrence-state" && occurrenceId !== payload.occurrenceId) invalid("automation event envelope occurrence identity mismatch");
  if (payload.type !== "occurrence-state" && occurrenceId !== undefined) invalid("non-occurrence event cannot carry occurrenceId");
  return { protocol: AUTOMATION_EVENT_PROTOCOL, version: AUTOMATION_VERSION, cursor: positive(row.cursor, "automation event envelope.cursor"), seq: positive(row.seq, "automation event envelope.seq"), eventId: stableId(row.eventId, "automation event envelope.eventId"), automationId, ...(occurrenceId ? { occurrenceId } : {}), timestamp: isoTimestamp(row.timestamp, "automation event envelope.timestamp"), type: payload.type, payload, notification: row.notification, schema: `${AUTOMATION_EVENT_PROTOCOL}/${payload.type}@1` };
}

export function parseAutomationNotificationList(
  value: unknown,
  expectedActor: string,
  expectation: AutomationCursorExpectation = { order: "descending" },
): AutomationNotificationListView {
  const row = object(value, "automation notification list");
  exact(row, ["protocol", "version", "actor", "readThroughCursor", "items", "nextCursor", "previousCursor"], "automation notification list");
  if (row.protocol !== AUTOMATION_NOTIFICATION_PROTOCOL || row.version !== AUTOMATION_VERSION || !Array.isArray(row.items) || row.items.length > 100) invalid("automation notification list protocol or item bound is invalid");
  const actor = inlineText(row.actor, "automation notification list.actor", AUTOMATION_LIMITS.maxActorChars * 4);
  if (actor.length > AUTOMATION_LIMITS.maxActorChars) invalid("automation notification list.actor exceeds its declared character limit");
  if (actor !== expectedActor) invalid("automation notification actor mismatch");
  const items = row.items.map((item) => parseAutomationEventEnvelope(item));
  if (items.some((item) => !item.notification)) invalid("automation notification list contains a non-notification event");
  unique(items.map((item) => item.eventId), "automation notification event IDs");
  validateCursorPage(items.map((item) => item.cursor), expectation, "automation notification list cursors");
  return { protocol: AUTOMATION_NOTIFICATION_PROTOCOL, version: AUTOMATION_VERSION, actor, readThroughCursor: natural(row.readThroughCursor, "automation notification list.readThroughCursor"), items, ...(row.nextCursor !== undefined ? { nextCursor: natural(row.nextCursor, "automation notification list.nextCursor") } : {}), ...(row.previousCursor !== undefined ? { previousCursor: natural(row.previousCursor, "automation notification list.previousCursor") } : {}) };
}

export function parseAutomationTaskProvenance(value: unknown): AutomationTaskProvenance {
  const row = object(value, "automation task provenance");
  exact(row, ["automationId", "definitionRevision", "occurrenceId", "trigger", "scheduledFor", "scheduledUtc", "capturedAt", "dispatchedAt", "targetKind", "templateDigest", "selectorDigest", "taskSnapshotDigest"], "automation task provenance");
  if (row.trigger !== "scheduled" && row.trigger !== "manual") invalid("automation task provenance.trigger is invalid");
  if (row.targetKind !== "fresh_task" && row.targetKind !== "existing_task") invalid("automation task provenance.targetKind is invalid");
  const scheduledFor = timestamp(row.scheduledFor, "automation task provenance.scheduledFor");
  const scheduledUtc = timestamp(row.scheduledUtc, "automation task provenance.scheduledUtc");
  if (scheduledUtc !== scheduledFor) invalid("automation task provenance UTC slot does not match scheduledFor in V1");
  return { automationId: stableId(row.automationId, "automation task provenance.automationId"), definitionRevision: positive(row.definitionRevision, "automation task provenance.definitionRevision"), occurrenceId: stableId(row.occurrenceId, "automation task provenance.occurrenceId"), trigger: row.trigger, scheduledFor, scheduledUtc, capturedAt: timestamp(row.capturedAt, "automation task provenance.capturedAt"), ...(row.dispatchedAt !== undefined ? { dispatchedAt: timestamp(row.dispatchedAt, "automation task provenance.dispatchedAt") } : {}), targetKind: row.targetKind, templateDigest: digest(row.templateDigest, "automation task provenance.templateDigest"), selectorDigest: digest(row.selectorDigest, "automation task provenance.selectorDigest"), taskSnapshotDigest: digest(row.taskSnapshotDigest, "automation task provenance.taskSnapshotDigest") };
}

export function parseAutomationCommandIntent(value: unknown): AutomationCommandIntent {
  const row = object(value, "automation command intent");
  if (!COMMAND_INTENTS.has(row.type as AutomationCommandIntent["type"])) invalid("automation command intent type is unsupported");
  if (row.type === "automation.create" || row.type === "automation.update") {
    exact(row, ["type", "definition"], "automation command intent");
    return { type: row.type, definition: parseAutomationDefinitionInput(row.definition) };
  }
  if (row.type === "occurrence.cancel") {
    exact(row, ["type", "occurrenceId"], "automation command intent");
    return { type: "occurrence.cancel", occurrenceId: stableId(row.occurrenceId, "automation command intent.occurrenceId") };
  }
  exact(row, ["type"], "automation command intent");
  return { type: row.type as "automation.pause" | "automation.resume" | "automation.delete" | "automation.trigger" };
}

export function parseAutomationCommandEnvelope(value: unknown): AutomationCommandEnvelope {
  const row = object(value, "automation command envelope");
  exact(row, ["protocol", "version", "commandId", "automationId", "expectedRevision", "actor", "intent"], "automation command envelope");
  if (row.protocol !== AUTOMATION_COMMAND_PROTOCOL || row.version !== AUTOMATION_VERSION) invalid("automation command envelope protocol is invalid");
  const actor = inlineText(row.actor, "automation command envelope.actor", AUTOMATION_LIMITS.maxActorChars * 4);
  if (actor.length > AUTOMATION_LIMITS.maxActorChars) invalid("automation command envelope.actor exceeds its declared character limit");
  return { protocol: AUTOMATION_COMMAND_PROTOCOL, version: AUTOMATION_VERSION, commandId: uuid(row.commandId, "automation command envelope.commandId"), automationId: stableId(row.automationId, "automation command envelope.automationId"), expectedRevision: natural(row.expectedRevision, "automation command envelope.expectedRevision"), actor, intent: parseAutomationCommandIntent(row.intent) };
}

function parseCommandError(value: unknown): { code: string; message: string } {
  const row = object(value, "automation command error");
  exact(row, ["code", "message"], "automation command error");
  return { code: inlineText(row.code, "automation command error.code", 256), message: inlineText(row.message, "automation command error.message", 8_192) };
}

function parseAppliedResult(value: unknown, intent: AutomationCommandIntent["type"], automationId: string): AutomationCommandAppliedResult {
  const row = object(value, "automation command applied result");
  if (row.type === "automation.created" || row.type === "automation.updated") {
    exact(row, ["type", "automationId", "definitionRevision", "templateDigest"], "automation command applied result");
    if ((intent === "automation.create" ? row.type !== "automation.created" : intent === "automation.update" ? row.type !== "automation.updated" : true)) invalid("automation command applied result does not match its intent");
    if (stableId(row.automationId, "automation command applied result.automationId") !== automationId) invalid("automation command applied result owner mismatch");
    return { type: row.type, automationId, definitionRevision: positive(row.definitionRevision, "automation command applied result.definitionRevision"), templateDigest: digest(row.templateDigest, "automation command applied result.templateDigest") };
  }
  if (row.type === "automation.state_changed") {
    exact(row, ["type", "automationId", "status"], "automation command applied result");
    if (intent !== "automation.pause" && intent !== "automation.resume" && intent !== "automation.delete") invalid("automation state result does not match its intent");
    if (stableId(row.automationId, "automation command applied result.automationId") !== automationId || !AUTOMATION_STATUSES.has(String(row.status))) invalid("automation state result is invalid");
    return { type: "automation.state_changed", automationId, status: row.status as AutomationRecord["status"] };
  }
  if (row.type === "automation.triggered") {
    exact(row, ["type", "automationId", "occurrenceId", "status"], "automation command applied result");
    if (intent !== "automation.trigger" || stableId(row.automationId, "automation command applied result.automationId") !== automationId || !OCCURRENCE_STATUSES.has(String(row.status))) invalid("automation trigger result is invalid");
    return { type: "automation.triggered", automationId, occurrenceId: stableId(row.occurrenceId, "automation command applied result.occurrenceId"), status: row.status as AutomationOccurrenceRecord["status"] };
  }
  if (row.type === "occurrence.cancelled") {
    exact(row, ["type", "automationId", "occurrenceId", "status", "noOp", "interruptPending"], "automation command applied result");
    if (intent !== "occurrence.cancel" || stableId(row.automationId, "automation command applied result.automationId") !== automationId || !OCCURRENCE_STATUSES.has(String(row.status)) || typeof row.noOp !== "boolean" || typeof row.interruptPending !== "boolean") invalid("occurrence cancel result is invalid");
    return { type: "occurrence.cancelled", automationId, occurrenceId: stableId(row.occurrenceId, "automation command applied result.occurrenceId"), status: row.status as AutomationOccurrenceRecord["status"], noOp: row.noOp, interruptPending: row.interruptPending };
  }
  invalid("automation command applied result type is unsupported");
}

export function parseAutomationCommandResult(value: unknown, expectedCommandId?: string, expectedIntent?: AutomationCommandIntent["type"]): AutomationCommandResult {
  const row = object(value, "automation command result");
  exact(row, ["protocol", "version", "commandId", "automationId", "intentType", "status", "replayed", "revisionBefore", "revisionAfter", "result", "error"], "automation command result");
  if (row.protocol !== AUTOMATION_COMMAND_RESULT_PROTOCOL || row.version !== AUTOMATION_VERSION || typeof row.replayed !== "boolean") invalid("automation command result protocol is invalid");
  const commandId = uuid(row.commandId, "automation command result.commandId");
  if (expectedCommandId !== undefined && commandId !== expectedCommandId.toLowerCase()) invalid("automation command result command identity mismatch");
  if (!COMMAND_INTENTS.has(row.intentType as AutomationCommandIntent["type"]) || (expectedIntent !== undefined && row.intentType !== expectedIntent)) invalid("automation command result intent mismatch");
  if (row.status !== "pending" && row.status !== "applied" && row.status !== "rejected") invalid("automation command result status is invalid");
  if (row.status === "rejected" && row.error === undefined) invalid("rejected automation command result must include an error");
  if (row.status !== "rejected" && row.error !== undefined) invalid("non-rejected automation command result cannot include an error");
  const automationId = stableId(row.automationId, "automation command result.automationId");
  const intentType = row.intentType as AutomationCommandIntent["type"];
  if (row.status === "applied" && row.result === undefined) invalid("applied automation command result must include its typed result");
  if (row.status !== "applied" && row.result !== undefined) invalid("non-applied automation command result cannot include an applied result");
  return { protocol: AUTOMATION_COMMAND_RESULT_PROTOCOL, version: AUTOMATION_VERSION, commandId, automationId, intentType, status: row.status, replayed: row.replayed, ...(row.revisionBefore !== undefined ? { revisionBefore: natural(row.revisionBefore, "automation command result.revisionBefore") } : {}), ...(row.revisionAfter !== undefined ? { revisionAfter: natural(row.revisionAfter, "automation command result.revisionAfter") } : {}), ...(row.result !== undefined ? { result: parseAppliedResult(row.result, intentType, automationId) } : {}), ...(row.error !== undefined ? { error: parseCommandError(row.error) } : {}) };
}

export function parseAutomationCommandRecord(value: unknown, expectedCommandId?: string): AutomationCommandRecord {
  const row = object(value, "automation command record");
  exact(row, ["protocol", "version", "commandId", "automationId", "expectedRevision", "actor", "intent", "status", "revisionBefore", "revisionAfter", "httpStatus", "result", "error", "createdAt", "completedAt"], "automation command record");
  const envelope = parseAutomationCommandEnvelope(Object.fromEntries(["protocol", "version", "commandId", "automationId", "expectedRevision", "actor", "intent"].map((key) => [key, row[key]])));
  if (expectedCommandId !== undefined && envelope.commandId !== expectedCommandId.toLowerCase()) invalid("automation command record command identity mismatch");
  if (row.status !== "pending" && row.status !== "applied" && row.status !== "rejected") invalid("automation command record.status is invalid");
  if (row.status === "applied" && row.result === undefined) invalid("applied automation command record must include its typed result");
  if (row.status !== "applied" && row.result !== undefined) invalid("non-applied automation command record cannot include an applied result");
  if (row.status === "rejected" && row.error === undefined) invalid("rejected automation command record must include an error");
  return { ...envelope, status: row.status, ...(row.revisionBefore !== undefined ? { revisionBefore: natural(row.revisionBefore, "automation command record.revisionBefore") } : {}), ...(row.revisionAfter !== undefined ? { revisionAfter: natural(row.revisionAfter, "automation command record.revisionAfter") } : {}), ...(row.httpStatus !== undefined ? { httpStatus: positive(row.httpStatus, "automation command record.httpStatus") } : {}), ...(row.result !== undefined ? { result: parseAppliedResult(row.result, envelope.intent.type, envelope.automationId) } : {}), ...(row.error !== undefined ? { error: parseCommandError(row.error) } : {}), createdAt: timestamp(row.createdAt, "automation command record.createdAt"), ...(row.completedAt !== undefined ? { completedAt: timestamp(row.completedAt, "automation command record.completedAt") } : {}) };
}

export function parseNotificationReadCommand(value: unknown): AutomationNotificationReadCommand {
  const row = object(value, "automation notification read command");
  exact(row, ["protocol", "version", "commandId", "actor", "throughCursor"], "automation notification read command");
  if (row.protocol !== AUTOMATION_NOTIFICATION_COMMAND_PROTOCOL || row.version !== AUTOMATION_VERSION) invalid("automation notification read command protocol is invalid");
  const actor = inlineText(row.actor, "automation notification read command.actor", AUTOMATION_LIMITS.maxActorChars * 4);
  if (actor.length > AUTOMATION_LIMITS.maxActorChars) invalid("automation notification read command.actor exceeds its declared character limit");
  return { protocol: AUTOMATION_NOTIFICATION_COMMAND_PROTOCOL, version: AUTOMATION_VERSION, commandId: uuid(row.commandId, "automation notification read command.commandId"), actor, throughCursor: natural(row.throughCursor, "automation notification read command.throughCursor") };
}

export function parseNotificationReadResult(value: unknown, expectedCommandId?: string, expectedActor?: string): AutomationNotificationReadResult {
  const row = object(value, "automation notification read result");
  exact(row, ["protocol", "version", "commandId", "actor", "previousCursor", "throughCursor", "replayed"], "automation notification read result");
  if (row.protocol !== AUTOMATION_NOTIFICATION_RESULT_PROTOCOL || row.version !== AUTOMATION_VERSION || typeof row.replayed !== "boolean") invalid("automation notification read result protocol is invalid");
  const commandId = uuid(row.commandId, "automation notification read result.commandId");
  const actor = inlineText(row.actor, "automation notification read result.actor", AUTOMATION_LIMITS.maxActorChars * 4);
  if (actor.length > AUTOMATION_LIMITS.maxActorChars) invalid("automation notification read result.actor exceeds its declared character limit");
  if (expectedCommandId !== undefined && commandId !== expectedCommandId.toLowerCase()) invalid("automation notification read result command mismatch");
  if (expectedActor !== undefined && actor !== expectedActor) invalid("automation notification read result actor mismatch");
  const previousCursor = natural(row.previousCursor, "automation notification read result.previousCursor");
  const throughCursor = natural(row.throughCursor, "automation notification read result.throughCursor");
  if (throughCursor < previousCursor) invalid("automation notification cursor cannot move backwards");
  return { protocol: AUTOMATION_NOTIFICATION_RESULT_PROTOCOL, version: AUTOMATION_VERSION, commandId, actor, previousCursor, throughCursor, replayed: row.replayed };
}

export function mergeGlobalAutomationEvents(current: AutomationEventEnvelope[], incoming: AutomationEventEnvelope[]): AutomationEventEnvelope[] {
  const merged = [...current];
  let cursor = merged.at(-1)?.cursor ?? 0;
  const eventIds = new Set(merged.map((event) => event.eventId));
  for (const event of incoming) {
    if (event.cursor <= cursor) {
      if (!eventIds.has(event.eventId)) invalid("automation event cursor replay changed identity");
      continue;
    }
    if (event.cursor !== cursor + 1) invalid(`automation event cursor gap: expected ${cursor + 1}, received ${event.cursor}`);
    if (eventIds.has(event.eventId)) invalid("automation event ID repeated at a new cursor");
    merged.push(event);
    eventIds.add(event.eventId);
    cursor = event.cursor;
  }
  return merged;
}

export function mergeAutomationScopedEvents(current: AutomationEventEnvelope[], incoming: AutomationEventEnvelope[], automationId: string): AutomationEventEnvelope[] {
  const merged = [...current];
  let seq = merged.at(-1)?.seq ?? 0;
  const eventIds = new Set(merged.map((event) => event.eventId));
  for (const event of incoming) {
    if (event.automationId !== automationId) invalid("automation-scoped event owner mismatch");
    if (event.seq <= seq) {
      if (!eventIds.has(event.eventId)) invalid("automation event sequence replay changed identity");
      continue;
    }
    if (event.seq !== seq + 1) invalid(`automation event sequence gap: expected ${seq + 1}, received ${event.seq}`);
    if (eventIds.has(event.eventId)) invalid("automation event ID repeated at a new sequence");
    merged.push(event);
    eventIds.add(event.eventId);
    seq = event.seq;
  }
  return merged;
}

export function readableAutomationSchedule(schedule: AutomationSchedule): string {
  if (schedule.kind === "at") return `Once · ${new Date(schedule.at).toLocaleString()}`;
  return `${schedule.expression} · ${schedule.timezone}`;
}

export function automationOccurrenceTerminal(status: AutomationOccurrenceRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "interrupted" || status === "needs_attention" || status === "skipped" || status === "cancelled";
}

export function automationStatusLabel(status: AutomationRecord["status"] | AutomationOccurrenceRecord["status"]): string {
  return status.replace(/_/g, " ");
}

export function browserNotificationSummary(event: AutomationEventEnvelope, automationName?: string): { title: string; body: string } {
  const title = automationName ? `SpagheDAG · ${automationName}` : "SpagheDAG automation";
  if (event.payload.type === "occurrence-state") {
    const task = event.payload.taskId ? ` Task ${event.payload.taskId.slice(0, 8)}.` : "";
    const state = event.payload.status === "succeeded" ? "execution completed; objective verification not configured" : automationStatusLabel(event.payload.status);
    return { title, body: `${state}.${task}${event.payload.reason ? ` ${event.payload.reason}` : ""}` };
  }
  if (event.payload.type === "automation-misfire") return { title, body: `${event.payload.missedCount} scheduled occurrence${event.payload.missedCount === 1 ? "" : "s"} missed; ${event.payload.materializedCount} materialized.` };
  return { title, body: `${event.payload.action.replace(/-/g, " ")} · ${automationStatusLabel(event.payload.status)}.` };
}

export const _automationParserInternals = { optionalTimestamp };
