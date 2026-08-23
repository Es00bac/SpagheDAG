import type {
  AutomationCommandAppliedResult,
  AutomationCommandEnvelope,
  AutomationCommandRecord,
  AutomationCommandResult,
  AutomationConcurrencyPolicy,
  AutomationDefinition,
  AutomationDefinitionInput,
  AutomationMisfirePolicy,
  AutomationNotificationPolicy,
  AutomationNotificationReadCommand,
  AutomationReferenceInput,
  AutomationSchedulePreviewRequest,
  AutomationTargetInput,
  AutomationUnattendedPolicy,
  Graph,
} from "./types.js";
import { AUTOMATION_LIMITS } from "./types.js";
import { normalizeAutomationSchedule } from "./automationSchedule.js";
import { parseExtensionSelection } from "./extensions.js";
import { parseMcpSelection } from "./mcpRegistry.js";
import { parsePluginSelection } from "./pluginRegistry.js";
import { parseTaskReferenceInputs } from "./taskCommands.js";
import { canonicalJson } from "./runtimeJournal.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ParsedAutomationDefinition = Omit<AutomationDefinition, "target"> & {
  target: AutomationTargetInput;
};

export class AutomationContractError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = "AutomationContractError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface AutomationPublicError {
  code: string;
  message: string;
  httpStatus: number;
}

/**
 * Converts internal preparation/runtime failures to a path- and secret-safe
 * public error. Contract errors keep their reviewed copy; all other errors
 * expose only a stable machine code and generic message.
 */
export function automationPublicError(error: unknown): AutomationPublicError {
  if (error instanceof AutomationContractError) {
    return { code: error.code, message: error.message, httpStatus: error.httpStatus };
  }
  const raw = error instanceof Error ? error.message : String(error);
  const candidate = raw.split(":", 1)[0] ?? "";
  const code = /^automation_[a-z0-9_]+$/u.test(candidate)
    ? candidate
    : "automation_request_failed";
  const conflict = code.includes("conflict") || code.includes("changed") || code.includes("unavailable");
  return {
    code,
    message: "automation request could not be completed",
    httpStatus: conflict ? 409 : 400,
  };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AutomationContractError("automation_input_invalid", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new AutomationContractError("automation_input_invalid", `${label}.${key} is not supported`);
    }
  }
  for (const key of required) {
    if (!(key in value)) {
      throw new AutomationContractError("automation_input_invalid", `${label}.${key} is required`);
    }
  }
}

function stringField(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") {
    throw new AutomationContractError("automation_input_invalid", `${label} must be a string`);
  }
  const normalized = value.trim();
  if (!normalized
    || normalized.length > max
    || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(normalized)) {
    throw new AutomationContractError(
      "automation_input_invalid",
      `${label} must contain 1..${max} printable characters`,
    );
  }
  return normalized;
}

function promptField(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new AutomationContractError("automation_input_invalid", `${label} must be a string`);
  }
  if (!value.trim()
    || value.length > AUTOMATION_LIMITS.maxPromptChars
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new AutomationContractError(
      "automation_input_invalid",
      `${label} must contain non-whitespace text and at most ${AUTOMATION_LIMITS.maxPromptChars} characters`,
    );
  }
  return value;
}

function uuidField(value: unknown, label: string): string {
  const result = stringField(value, label, 64).toLowerCase();
  if (!UUID_RE.test(result)) {
    throw new AutomationContractError("automation_input_invalid", `${label} must be an RFC 4122 UUID`);
  }
  return result;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new AutomationContractError("automation_input_invalid", `${label} must be an integer from ${min} through ${max}`);
  }
  return value as number;
}

function parseReferences(value: unknown, label: string): AutomationReferenceInput[] {
  if (!Array.isArray(value) || value.length > AUTOMATION_LIMITS.maxReferences) {
    throw new AutomationContractError(
      "automation_input_invalid",
      `${label} must contain at most ${AUTOMATION_LIMITS.maxReferences} references`,
    );
  }
  const ids = new Set<string>();
  return value.map((raw, index) => {
    const source = object(raw, `${label}[${index}]`);
    const capture = source.capture;
    const { capture: _capture, ...taskReference } = source;
    let parsed;
    try {
      [parsed] = parseTaskReferenceInputs([taskReference]);
    } catch (error) {
      throw new AutomationContractError(
        "automation_reference_invalid",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!parsed) throw new AutomationContractError("automation_reference_invalid", `${label}[${index}] is invalid`);
    const requiredCapture = ["project_file", "project_folder", "git_diff"].includes(parsed.type)
      ? "at_occurrence"
      : "at_definition";
    if (capture !== requiredCapture) {
      throw new AutomationContractError(
        "automation_reference_capture_invalid",
        `${label}[${index}].capture must be ${requiredCapture} for ${parsed.type}`,
      );
    }
    if (ids.has(parsed.id)) {
      throw new AutomationContractError("automation_reference_invalid", `${label} reference ids must be unique`);
    }
    ids.add(parsed.id);
    return { ...parsed, capture } as AutomationReferenceInput;
  });
}

function parseMisfire(value: unknown): AutomationMisfirePolicy {
  if (value === undefined) return { mode: "fire_once", graceMs: 86_400_000 };
  const source = object(value, "definition.misfirePolicy");
  if (source.mode === "skip") {
    exactKeys(source, ["mode"], ["mode"], "definition.misfirePolicy");
    return { mode: "skip" };
  }
  if (source.mode === "fire_once") {
    exactKeys(source, ["mode", "graceMs"], ["mode", "graceMs"], "definition.misfirePolicy");
    return {
      mode: "fire_once",
      graceMs: integer(
        source.graceMs,
        "definition.misfirePolicy.graceMs",
        AUTOMATION_LIMITS.minMisfireGraceMs,
        AUTOMATION_LIMITS.maxMisfireGraceMs,
      ),
    };
  }
  if (source.mode === "catch_up") {
    exactKeys(source, ["mode", "graceMs", "maxOccurrences"], ["mode", "graceMs", "maxOccurrences"], "definition.misfirePolicy");
    return {
      mode: "catch_up",
      graceMs: integer(
        source.graceMs,
        "definition.misfirePolicy.graceMs",
        AUTOMATION_LIMITS.minMisfireGraceMs,
        AUTOMATION_LIMITS.maxMisfireGraceMs,
      ),
      maxOccurrences: integer(
        source.maxOccurrences,
        "definition.misfirePolicy.maxOccurrences",
        1,
        AUTOMATION_LIMITS.maxCatchUpOccurrences,
      ),
    };
  }
  throw new AutomationContractError("automation_input_invalid", "definition.misfirePolicy.mode is invalid");
}

function parseConcurrency(value: unknown): AutomationConcurrencyPolicy {
  if (value === undefined) return { maxActive: 1, overlap: "coalesce_latest", maxPending: 1 };
  const source = object(value, "definition.concurrencyPolicy");
  exactKeys(source, ["maxActive", "overlap", "maxPending"], ["maxActive", "overlap", "maxPending"], "definition.concurrencyPolicy");
  if (!(["skip", "queue", "coalesce_latest"] as unknown[]).includes(source.overlap)) {
    throw new AutomationContractError("automation_input_invalid", "definition.concurrencyPolicy.overlap is invalid");
  }
  return {
    maxActive: integer(source.maxActive, "definition.concurrencyPolicy.maxActive", 1, AUTOMATION_LIMITS.maxActive),
    overlap: source.overlap as AutomationConcurrencyPolicy["overlap"],
    maxPending: integer(source.maxPending, "definition.concurrencyPolicy.maxPending", 1, AUTOMATION_LIMITS.maxPending),
  };
}

function parseUnattended(value: unknown): AutomationUnattendedPolicy {
  if (value === undefined) return { approvalPolicy: "deny", uncertainEffect: "needs_attention" };
  const source = object(value, "definition.unattendedPolicy");
  exactKeys(source, ["approvalPolicy", "uncertainEffect"], ["approvalPolicy", "uncertainEffect"], "definition.unattendedPolicy");
  if (source.approvalPolicy !== "deny" || source.uncertainEffect !== "needs_attention") {
    throw new AutomationContractError(
      "automation_unattended_policy_unsupported",
      "Automation V1 requires approvalPolicy=deny and uncertainEffect=needs_attention",
    );
  }
  return { approvalPolicy: "deny", uncertainEffect: "needs_attention" };
}

function parseNotifications(value: unknown): AutomationNotificationPolicy {
  if (value === undefined) return { notifyOn: ["failure", "needs_attention"] };
  const source = object(value, "definition.notifications");
  exactKeys(source, ["notifyOn"], ["notifyOn"], "definition.notifications");
  if (!Array.isArray(source.notifyOn) || source.notifyOn.length > AUTOMATION_LIMITS.maxNotifications) {
    throw new AutomationContractError("automation_input_invalid", "definition.notifications.notifyOn is invalid");
  }
  const allowed = new Set(["success", "failure", "needs_attention", "skipped"] as const);
  const notifyOn = source.notifyOn.map((entry) => {
    if (typeof entry !== "string" || !allowed.has(entry as never)) {
      throw new AutomationContractError("automation_input_invalid", "definition.notifications.notifyOn contains an invalid status");
    }
    return entry as AutomationNotificationPolicy["notifyOn"][number];
  });
  if (new Set(notifyOn).size !== notifyOn.length) {
    throw new AutomationContractError("automation_input_invalid", "definition.notifications.notifyOn must be unique");
  }
  return { notifyOn };
}

function parseTarget(value: unknown): AutomationTargetInput {
  const source = object(value, "definition.target");
  if (source.kind === "fresh_task") {
    exactKeys(
      source,
      ["kind", "projectId", "prompt", "graphId", "graph", "references", "extensions", "mcp", "plugins", "workspace"],
      ["kind", "projectId", "prompt"],
      "definition.target",
    );
    if (source.graph !== undefined && (!source.graph || typeof source.graph !== "object" || Array.isArray(source.graph))) {
      throw new AutomationContractError("automation_input_invalid", "definition.target.graph must be a graph object");
    }
    // V1 has no resumable-worktree retention manager. Defaulting recurring
    // definitions to one permanent worktree per occurrence would inevitably
    // exhaust the bounded managed set, so omission means the proven read-only
    // shared workspace. Isolation remains an explicit opt-in collision guard.
    let workspace: { mode: "isolated_git_worktree" | "shared_read_only" } = { mode: "shared_read_only" };
    if (source.workspace !== undefined) {
      const rawWorkspace = object(source.workspace, "definition.target.workspace");
      exactKeys(rawWorkspace, ["mode"], ["mode"], "definition.target.workspace");
      if (rawWorkspace.mode !== "isolated_git_worktree" && rawWorkspace.mode !== "shared_read_only") {
        throw new AutomationContractError("automation_workspace_unsupported", "workspace mode is not supported in Automation V1");
      }
      workspace = { mode: rawWorkspace.mode };
    }
    return {
      kind: "fresh_task",
      projectId: stringField(source.projectId, "definition.target.projectId", 300),
      prompt: promptField(source.prompt, "definition.target.prompt"),
      ...(source.graphId !== undefined ? { graphId: stringField(source.graphId, "definition.target.graphId", 300) } : {}),
      ...(source.graph !== undefined ? { graph: source.graph as Graph } : {}),
      ...(source.references !== undefined ? { references: parseReferences(source.references, "definition.target.references") } : {}),
      ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions) } : {}),
      ...(source.mcp !== undefined ? { mcp: parseMcpSelection(source.mcp) } : {}),
      ...(source.plugins !== undefined ? { plugins: parsePluginSelection(source.plugins) } : {}),
      workspace,
    };
  }
  if (source.kind === "existing_task") {
    exactKeys(
      source,
      ["kind", "taskId", "nodeId", "prompt", "references", "extensions"],
      ["kind", "taskId", "nodeId", "prompt"],
      "definition.target",
    );
    return {
      kind: "existing_task",
      taskId: uuidField(source.taskId, "definition.target.taskId"),
      nodeId: stringField(source.nodeId, "definition.target.nodeId", 300),
      prompt: promptField(source.prompt, "definition.target.prompt"),
      ...(source.references !== undefined ? { references: parseReferences(source.references, "definition.target.references") } : {}),
      ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions) } : {}),
    };
  }
  throw new AutomationContractError("automation_input_invalid", "definition.target.kind must be fresh_task or existing_task");
}

export function parseAutomationDefinitionInput(value: unknown, at = Date.now()): ParsedAutomationDefinition {
  const source = object(value, "definition");
  exactKeys(
    source,
    ["name", "schedule", "target", "misfirePolicy", "concurrencyPolicy", "unattendedPolicy", "notifications"],
    ["name", "schedule", "target"],
    "definition",
  );
  if (source.schedule && typeof source.schedule === "object" && !Array.isArray(source.schedule)) {
    const scheduleSource = source.schedule as Record<string, unknown>;
    if (typeof scheduleSource.expression === "string" && scheduleSource.expression.length > AUTOMATION_LIMITS.maxCronChars) {
      throw new AutomationContractError("schedule_cron_invalid", "cron expression is too long");
    }
    if (typeof scheduleSource.timezone === "string" && scheduleSource.timezone.length > AUTOMATION_LIMITS.maxTimezoneChars) {
      throw new AutomationContractError("schedule_timezone_invalid", "timezone is too long");
    }
  }
  let schedule;
  try {
    schedule = normalizeAutomationSchedule(source.schedule as AutomationDefinitionInput["schedule"]);
  } catch (error) {
    throw new AutomationContractError(
      error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "schedule_invalid",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (schedule.kind === "at" && schedule.at <= at) {
    throw new AutomationContractError("schedule_at_not_future", "one-shot schedules must be strictly in the future");
  }
  const target = parseTarget(source.target);
  const concurrencyPolicy = parseConcurrency(source.concurrencyPolicy);
  if (target.kind === "existing_task" && concurrencyPolicy.maxActive !== 1) {
    throw new AutomationContractError(
      "automation_existing_task_concurrency_invalid",
      "existing_task automations require concurrencyPolicy.maxActive=1 because one durable task queue owns the session",
    );
  }
  return {
    name: stringField(source.name, "definition.name", AUTOMATION_LIMITS.maxNameChars),
    schedule,
    target,
    misfirePolicy: parseMisfire(source.misfirePolicy),
    concurrencyPolicy,
    unattendedPolicy: parseUnattended(source.unattendedPolicy),
    notifications: parseNotifications(source.notifications),
  };
}

export function parseAutomationCommandEnvelope(value: unknown): AutomationCommandEnvelope {
  const source = object(value, "command");
  exactKeys(source, ["protocol", "version", "commandId", "automationId", "expectedRevision", "actor", "intent"],
    ["protocol", "version", "commandId", "automationId", "expectedRevision", "actor", "intent"], "command");
  if (source.protocol !== "spaghedag.automation-commands" || source.version !== 1) {
    throw new AutomationContractError("automation_protocol_invalid", "unsupported automation command protocol/version");
  }
  const intent = object(source.intent, "command.intent");
  if (intent.type === "automation.create" || intent.type === "automation.update") {
    exactKeys(intent, ["type", "definition"], ["type", "definition"], "command.intent");
  } else if (["automation.pause", "automation.resume", "automation.delete", "automation.trigger"].includes(String(intent.type))) {
    exactKeys(intent, ["type"], ["type"], "command.intent");
  } else if (intent.type === "occurrence.cancel") {
    exactKeys(intent, ["type", "occurrenceId"], ["type", "occurrenceId"], "command.intent");
  } else {
    throw new AutomationContractError("automation_intent_invalid", "unsupported automation command intent");
  }
  const expectedRevision = integer(source.expectedRevision, "command.expectedRevision", 0, Number.MAX_SAFE_INTEGER);
  const type = intent.type as AutomationCommandEnvelope["intent"]["type"];
  return {
    protocol: "spaghedag.automation-commands",
    version: 1,
    commandId: uuidField(source.commandId, "command.commandId"),
    automationId: uuidField(source.automationId, "command.automationId"),
    expectedRevision,
    actor: stringField(source.actor, "command.actor", AUTOMATION_LIMITS.maxActorChars),
    intent: type === "automation.create" || type === "automation.update"
      ? { type, definition: intent.definition as AutomationDefinitionInput }
      : type === "occurrence.cancel"
        ? { type, occurrenceId: uuidField(intent.occurrenceId, "command.intent.occurrenceId") }
        : { type } as AutomationCommandEnvelope["intent"],
  };
}

export function parseAutomationSchedulePreviewRequest(value: unknown): Required<AutomationSchedulePreviewRequest> {
  const source = object(value, "preview");
  exactKeys(source, ["schedule", "after", "count"], ["schedule"], "preview");
  const after = source.after === undefined
    ? Date.now()
    : integer(source.after, "preview.after", 0, Number.MAX_SAFE_INTEGER);
  const count = source.count === undefined
    ? 5
    : integer(source.count, "preview.count", 1, AUTOMATION_LIMITS.maxPreviewOccurrences);
  return { schedule: source.schedule as AutomationDefinitionInput["schedule"], after, count };
}

export function parseAutomationNotificationReadCommand(value: unknown): AutomationNotificationReadCommand {
  const source = object(value, "notification command");
  exactKeys(source, ["protocol", "version", "commandId", "actor", "throughCursor"],
    ["protocol", "version", "commandId", "actor", "throughCursor"], "notification command");
  if (source.protocol !== "spaghedag.automation-notification-commands" || source.version !== 1) {
    throw new AutomationContractError("automation_protocol_invalid", "unsupported notification command protocol/version");
  }
  return {
    protocol: "spaghedag.automation-notification-commands",
    version: 1,
    commandId: uuidField(source.commandId, "notification command.commandId"),
    actor: stringField(source.actor, "notification command.actor", AUTOMATION_LIMITS.maxActorChars),
    throughCursor: integer(source.throughCursor, "notification command.throughCursor", 0, Number.MAX_SAFE_INTEGER),
  };
}

export function automationCommandMatches(record: AutomationCommandRecord, envelope: AutomationCommandEnvelope): boolean {
  return record.commandId === envelope.commandId
    && record.automationId === envelope.automationId
    && record.actor === envelope.actor
    && record.expectedRevision === envelope.expectedRevision
    && canonicalJson(record.intent) === canonicalJson(envelope.intent);
}

export function automationCommandResult(record: AutomationCommandRecord, replayed: boolean): AutomationCommandResult {
  return {
    protocol: "spaghedag.automation-command-results",
    version: 1,
    commandId: record.commandId,
    automationId: record.automationId,
    intentType: record.intent.type,
    status: record.status,
    replayed,
    ...(record.revisionBefore !== undefined ? { revisionBefore: record.revisionBefore } : {}),
    ...(record.revisionAfter !== undefined ? { revisionAfter: record.revisionAfter } : {}),
    ...(record.result !== undefined ? { result: record.result as AutomationCommandAppliedResult } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}
