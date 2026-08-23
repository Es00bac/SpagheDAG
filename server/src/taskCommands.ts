import type {
  Graph,
  RunRecord,
  TaskPermissionMode,
  TaskReferenceInput,
  TaskCommandEnvelope,
  TaskCommandIntent,
  TaskCommandRecord,
  TaskCommandResult,
} from "./types.js";
import { TASK_TITLE_MAX_LENGTH } from "./taskLifecycle.js";
import { parseExtensionSelection } from "./extensions.js";
import { parseMcpSelection } from "./mcpRegistry.js";
import { parsePluginSelection } from "./pluginRegistry.js";
import { parseAgentProfileSelection } from "./agentProfiles.js";

export const TASK_COMMAND_PROTOCOL = "spaghedag.task-commands" as const;
export const TASK_COMMAND_RESULT_PROTOCOL = "spaghedag.task-command-results" as const;
export const TASK_COMMAND_VERSION = 1 as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const GIT_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const COMMAND_KEYS = new Set([
  "protocol",
  "version",
  "commandId",
  "taskId",
  "expectedRevision",
  "actor",
  "intent",
]);

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(source).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    throw new Error(`unknown ${label} field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
  }
  const missing = allowed.filter((key) => !Object.hasOwn(source, key));
  if (missing.length > 0) {
    throw new Error(`missing ${label} field${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
  }
}

function constrainedKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(source).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    throw new Error(`unknown ${label} field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
  }
  const missing = required.filter((key) => !Object.hasOwn(source, key));
  if (missing.length > 0) {
    throw new Error(`missing ${label} field${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
  }
}

function stringField(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  const normalized = value.trim();
  const length = Array.from(normalized).length;
  if (length < 1 || length > maxLength) {
    throw new Error(`${label} must be between 1 and ${maxLength} characters`);
  }
  return normalized;
}

/** Preserve the exact UTF-8 text sent to a live adapter while excluding
 * terminal/control injection. Steering is deliberately text-only. */
function steerPromptField(value: unknown): string {
  if (typeof value !== "string") throw new Error("intent.prompt must be a string");
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < 1 || bytes > 100_000 || value.trim().length < 1) {
    throw new Error("intent.prompt must contain between 1 and 100000 UTF-8 bytes");
  }
  if (
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)
  ) {
    throw new Error("intent.prompt contains a forbidden control character");
  }
  return value;
}

function optionalLabel(value: unknown): string | undefined {
  return value === undefined ? undefined : stringField(value, "reference.label", 200);
}

function referencePath(value: unknown, label: string): string {
  const parsed = stringField(value, label, 4_096).replaceAll("\\", "/");
  if (parsed.includes("\0")) throw new Error(`${label} contains a NUL byte`);
  if (parsed.startsWith("/") || /^[a-zA-Z]:\//.test(parsed)) {
    throw new Error(`${label} must be project-relative`);
  }
  return parsed;
}

function commandPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error("intent.paths must contain between 1 and 100 paths");
  }
  const paths = value.map((item, index) => {
    const label = `intent.paths[${index}]`;
    if (typeof item !== "string") throw new Error(`${label} must be a string`);
    const length = Array.from(item).length;
    if (length < 1 || length > 4_096) {
      throw new Error(`${label} must be between 1 and 4096 characters`);
    }
    if (item.includes("\0")) throw new Error(`${label} contains a NUL byte`);
    if (item.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(item)) {
      throw new Error(`${label} must be project-relative`);
    }
    if (item.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`${label} may not contain empty, dot, or parent components`);
    }
    return item;
  });
  if (new Set(paths).size !== paths.length) throw new Error("intent.paths must not contain duplicates");
  return paths;
}

function sha256Field(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} must be a lowercase or uppercase SHA-256 hex value`);
  }
  return value.toLowerCase();
}

function gitOidField(value: unknown, label: string): string {
  if (typeof value !== "string" || !GIT_OID_PATTERN.test(value)) {
    throw new Error(`${label} must be a 40- or 64-character Git object id`);
  }
  return value.toLowerCase();
}

function uuidField(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error(`${label} must be a UUID`);
  }
  return value.toLowerCase();
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value as number;
}

function stringList(value: unknown, label: string, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(`${label} must be an array with at most ${maxItems} items`);
  }
  const items = value.map((item, index) => stringField(item, `${label}[${index}]`, maxLength));
  if (new Set(items).size !== items.length) throw new Error(`${label} must not contain duplicates`);
  return items;
}

function goalBudget(value: unknown, label: string): {
  maxTurns?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxElapsedMs?: number;
} {
  const source = object(value, label);
  constrainedKeys(
    source,
    ["maxTurns", "maxInputTokens", "maxOutputTokens", "maxElapsedMs"],
    [],
    label,
  );
  return {
    ...(source.maxTurns !== undefined
      ? { maxTurns: positiveSafeInteger(source.maxTurns, `${label}.maxTurns`) }
      : {}),
    ...(source.maxInputTokens !== undefined
      ? { maxInputTokens: positiveSafeInteger(source.maxInputTokens, `${label}.maxInputTokens`) }
      : {}),
    ...(source.maxOutputTokens !== undefined
      ? { maxOutputTokens: positiveSafeInteger(source.maxOutputTokens, `${label}.maxOutputTokens`) }
      : {}),
    ...(source.maxElapsedMs !== undefined
      ? { maxElapsedMs: positiveSafeInteger(source.maxElapsedMs, `${label}.maxElapsedMs`) }
      : {}),
  };
}

function parseReferences(value: unknown): TaskReferenceInput[] {
  if (!Array.isArray(value)) throw new Error("intent.references must be an array");
  if (value.length > 20) throw new Error("intent.references may contain at most 20 references");
  const ids = new Set<string>();
  return value.map((candidate, index): TaskReferenceInput => {
    const source = object(candidate, `intent.references[${index}]`);
    const type = source.type;
    if (typeof type !== "string") throw new Error(`intent.references[${index}].type must be a string`);
    if (typeof source.id !== "string" || !UUID_PATTERN.test(source.id)) {
      throw new Error(`intent.references[${index}].id must be a UUID`);
    }
    const id = source.id.toLowerCase();
    if (ids.has(id)) throw new Error(`duplicate reference id: ${id}`);
    ids.add(id);
    const label = optionalLabel(source.label);
    if (type === "project_file" || type === "project_folder") {
      constrainedKeys(source, ["id", "type", "projectId", "path", "label"], ["id", "type", "path"], "reference");
      return {
        id,
        type,
        path: referencePath(source.path, `intent.references[${index}].path`),
        ...(source.projectId !== undefined
          ? { projectId: stringField(source.projectId, `intent.references[${index}].projectId`, 300) }
          : {}),
        ...(label ? { label } : {}),
      };
    }
    if (type === "upload") {
      constrainedKeys(source, ["id", "type", "uploadId", "label"], ["id", "type", "uploadId"], "reference");
      if (typeof source.uploadId !== "string" || !UUID_PATTERN.test(source.uploadId)) {
        throw new Error(`intent.references[${index}].uploadId must be a UUID`);
      }
      return { id, type, uploadId: source.uploadId.toLowerCase(), ...(label ? { label } : {}) };
    }
    if (type === "git_diff") {
      constrainedKeys(source, ["id", "type", "projectId", "mode", "paths", "label"], ["id", "type", "mode"], "reference");
      if (!(["working", "staged", "both"] as const).includes(source.mode as "working" | "staged" | "both")) {
        throw new Error(`intent.references[${index}].mode must be working, staged, or both`);
      }
      let paths: string[] | undefined;
      if (source.paths !== undefined) {
        if (!Array.isArray(source.paths) || source.paths.length > 20) {
          throw new Error(`intent.references[${index}].paths must contain at most 20 paths`);
        }
        paths = source.paths.map((item, pathIndex) =>
          referencePath(item, `intent.references[${index}].paths[${pathIndex}]`));
      }
      return {
        id,
        type,
        mode: source.mode as "working" | "staged" | "both",
        ...(source.projectId !== undefined
          ? { projectId: stringField(source.projectId, `intent.references[${index}].projectId`, 300) }
          : {}),
        ...(paths ? { paths } : {}),
        ...(label ? { label } : {}),
      };
    }
    if (type === "task_event") {
      constrainedKeys(source, ["id", "type", "taskId", "eventSeq", "label"], ["id", "type", "taskId"], "reference");
      let eventSeq: number | undefined;
      if (source.eventSeq !== undefined) {
        if (!Number.isSafeInteger(source.eventSeq) || (source.eventSeq as number) < 1) {
          throw new Error(`intent.references[${index}].eventSeq must be a positive safe integer`);
        }
        eventSeq = source.eventSeq as number;
      }
      return {
        id,
        type,
        taskId: stringField(source.taskId, `intent.references[${index}].taskId`, 300),
        ...(eventSeq !== undefined ? { eventSeq } : {}),
        ...(label ? { label } : {}),
      };
    }
    throw new Error(`unsupported reference type: ${type}`);
  });
}

/** Strict parser reused by backward-compatible legacy REST bodies. */
export function parseTaskReferenceInputs(value: unknown): TaskReferenceInput[] {
  return parseReferences(value);
}

function parseIntent(value: unknown): TaskCommandIntent {
  const source = object(value, "intent");
  const type = source.type;
  if (typeof type !== "string") throw new Error("intent.type must be a string");
  switch (type) {
    case "task.start": {
      constrainedKeys(
        source,
        ["type", "prompt", "graphId", "graph", "cwd", "projectId", "permissionMode", "postureId", "references", "extensions", "mcp", "plugins", "agentProfiles"],
        ["type", "prompt"],
        "intent",
      );
      if (
        source.graph !== undefined
        && (typeof source.graph !== "object" || source.graph === null || Array.isArray(source.graph))
      ) {
        throw new Error("intent.graph must be a graph object");
      }
      if (
        source.permissionMode !== undefined
        && !["plan", "ask", "auto", "full"].includes(source.permissionMode as string)
      ) {
        throw new Error("intent.permissionMode must be plan, ask, auto, or full");
      }
      return {
        type,
        prompt: stringField(source.prompt, "intent.prompt", 100_000),
        ...(source.graphId !== undefined
          ? { graphId: stringField(source.graphId, "intent.graphId", 300) }
          : {}),
        ...(source.graph !== undefined ? { graph: source.graph as Graph } : {}),
        ...(source.cwd !== undefined
          ? { cwd: stringField(source.cwd, "intent.cwd", 4_096) }
          : {}),
        ...(source.projectId !== undefined
          ? { projectId: stringField(source.projectId, "intent.projectId", 300) }
          : {}),
        ...(source.permissionMode !== undefined
          ? { permissionMode: source.permissionMode as TaskPermissionMode }
          : {}),
        ...(source.postureId !== undefined
          ? { postureId: stringField(source.postureId, "intent.postureId", 200) }
          : {}),
        ...(source.references !== undefined ? { references: parseReferences(source.references) } : {}),
        ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions) } : {}),
        ...(source.mcp !== undefined ? { mcp: parseMcpSelection(source.mcp) } : {}),
        ...(source.plugins !== undefined ? { plugins: parsePluginSelection(source.plugins) } : {}),
        ...(source.agentProfiles !== undefined
          ? { agentProfiles: parseAgentProfileSelection(source.agentProfiles) }
          : {}),
      };
    }
    case "task.rename":
      exactKeys(source, ["type", "title"], "intent");
      return {
        type,
        title: stringField(source.title, "intent.title", TASK_TITLE_MAX_LENGTH),
      };
    case "task.pin":
      exactKeys(source, ["type", "pinned"], "intent");
      if (typeof source.pinned !== "boolean") throw new Error("intent.pinned must be a boolean");
      return { type, pinned: source.pinned };
    case "task.archive":
    case "task.restore":
    case "task.stop":
    case "task.recover":
      exactKeys(source, ["type"], "intent");
      return { type };
    case "goal.set": {
      exactKeys(source, ["type", "goalId", "objective", "budget", "verification"], "intent");
      const verification = object(source.verification, "intent.verification");
      exactKeys(verification, ["required", "criteria"], "intent.verification");
      if (typeof verification.required !== "boolean") {
        throw new Error("intent.verification.required must be a boolean");
      }
      return {
        type,
        goalId: uuidField(source.goalId, "intent.goalId"),
        objective: stringField(source.objective, "intent.objective", 20_000),
        budget: goalBudget(source.budget, "intent.budget"),
        verification: {
          required: verification.required,
          criteria: stringList(verification.criteria, "intent.verification.criteria", 50, 1_000),
        },
      };
    }
    case "goal.update": {
      constrainedKeys(
        source,
        ["type", "goalId", "state", "reason", "budget", "evidence", "verification"],
        ["type", "goalId"],
        "intent",
      );
      if (!["state", "reason", "budget", "evidence", "verification"].some((key) => source[key] !== undefined)) {
        throw new Error("goal.update must include at least one mutation");
      }
      const state = source.state;
      if (
        state !== undefined
        && !["active", "paused", "blocked", "complete", "cancelled"].includes(state as string)
      ) throw new Error("intent.state is invalid");
      let budget: { mode: "replace"; limits: ReturnType<typeof goalBudget> } | undefined;
      if (source.budget !== undefined) {
        const parsed = object(source.budget, "intent.budget");
        exactKeys(parsed, ["mode", "limits"], "intent.budget");
        if (parsed.mode !== "replace") throw new Error("intent.budget.mode must be replace");
        budget = { mode: "replace", limits: goalBudget(parsed.limits, "intent.budget.limits") };
      }
      let evidence: Extract<TaskCommandIntent, { type: "goal.update" }>["evidence"];
      if (source.evidence !== undefined) {
        const parsed = object(source.evidence, "intent.evidence");
        constrainedKeys(
          parsed,
          ["evidenceId", "kind", "summary", "outcome", "eventSeq", "artifactId"],
          ["evidenceId", "kind", "summary", "outcome"],
          "intent.evidence",
        );
        if (!["event", "test", "artifact", "operator_note"].includes(parsed.kind as string)) {
          throw new Error("intent.evidence.kind is invalid");
        }
        if (!["supports", "contradicts", "neutral"].includes(parsed.outcome as string)) {
          throw new Error("intent.evidence.outcome is invalid");
        }
        if (parsed.kind === "event") {
          if (parsed.eventSeq === undefined || parsed.artifactId !== undefined) {
            throw new Error("event evidence requires eventSeq and forbids artifactId");
          }
        } else if (parsed.kind === "artifact") {
          if (parsed.artifactId === undefined || parsed.eventSeq !== undefined) {
            throw new Error("artifact evidence requires artifactId and forbids eventSeq");
          }
        } else if (parsed.eventSeq !== undefined || parsed.artifactId !== undefined) {
          throw new Error("test and operator_note evidence forbid eventSeq and artifactId");
        }
        evidence = {
          evidenceId: uuidField(parsed.evidenceId, "intent.evidence.evidenceId"),
          kind: parsed.kind as "event" | "test" | "artifact" | "operator_note",
          summary: stringField(parsed.summary, "intent.evidence.summary", 20_000),
          outcome: parsed.outcome as "supports" | "contradicts" | "neutral",
          ...(parsed.eventSeq !== undefined
            ? { eventSeq: positiveSafeInteger(parsed.eventSeq, "intent.evidence.eventSeq") }
            : {}),
          ...(parsed.artifactId !== undefined
            ? { artifactId: stringField(parsed.artifactId, "intent.evidence.artifactId", 500) }
            : {}),
        };
      }
      let verification: Extract<TaskCommandIntent, { type: "goal.update" }>["verification"];
      if (source.verification !== undefined) {
        const parsed = object(source.verification, "intent.verification");
        constrainedKeys(parsed, ["status", "summary", "evidenceIds"], ["status", "evidenceIds"], "intent.verification");
        if (!["pending", "verified", "failed"].includes(parsed.status as string)) {
          throw new Error("intent.verification.status is invalid");
        }
        verification = {
          status: parsed.status as "pending" | "verified" | "failed",
          evidenceIds: stringList(parsed.evidenceIds, "intent.verification.evidenceIds", 500, 100),
          ...(parsed.summary !== undefined
            ? { summary: stringField(parsed.summary, "intent.verification.summary", 20_000) }
            : {}),
        };
      }
      return {
        type,
        goalId: uuidField(source.goalId, "intent.goalId"),
        ...(state !== undefined ? { state: state as "active" | "paused" | "blocked" | "complete" | "cancelled" } : {}),
        ...(source.reason !== undefined ? { reason: stringField(source.reason, "intent.reason", 2_000) } : {}),
        ...(budget ? { budget } : {}),
        ...(evidence ? { evidence } : {}),
        ...(verification ? { verification } : {}),
      };
    }
    case "task.fork":
      constrainedKeys(
        source,
        ["type", "childTaskId", "baseTurnId", "expectedHeadSeq", "goalInheritance", "isolation"],
        ["type", "childTaskId", "baseTurnId", "expectedHeadSeq", "goalInheritance"],
        "intent",
      );
      if (!["none", "active", "all"].includes(source.goalInheritance as string)) {
        throw new Error("intent.goalInheritance must be none, active, or all");
      }
      if (source.isolation !== undefined && source.isolation !== "isolated_git_worktree") {
        throw new Error("intent.isolation must be isolated_git_worktree");
      }
      return {
        type,
        childTaskId: uuidField(source.childTaskId, "intent.childTaskId"),
        baseTurnId: uuidField(source.baseTurnId, "intent.baseTurnId"),
        expectedHeadSeq: positiveSafeInteger(source.expectedHeadSeq, "intent.expectedHeadSeq"),
        goalInheritance: source.goalInheritance as "none" | "active" | "all",
        ...(source.isolation ? { isolation: "isolated_git_worktree" as const } : {}),
      };
    case "context.compact":
      constrainedKeys(
        source,
        ["type", "contextRevisionId", "baseContextRevisionId", "expectedHeadSeq", "summary", "reason", "summarySourceEventSeq"],
        ["type", "contextRevisionId", "baseContextRevisionId", "expectedHeadSeq", "summary"],
        "intent",
      );
      return {
        type,
        contextRevisionId: uuidField(source.contextRevisionId, "intent.contextRevisionId"),
        baseContextRevisionId: uuidField(source.baseContextRevisionId, "intent.baseContextRevisionId"),
        expectedHeadSeq: positiveSafeInteger(source.expectedHeadSeq, "intent.expectedHeadSeq"),
        summary: stringField(source.summary, "intent.summary", 500_000),
        ...(source.reason !== undefined ? { reason: stringField(source.reason, "intent.reason", 2_000) } : {}),
        ...(source.summarySourceEventSeq !== undefined
          ? { summarySourceEventSeq: positiveSafeInteger(source.summarySourceEventSeq, "intent.summarySourceEventSeq") }
          : {}),
      };
    case "prompt.enqueue":
      constrainedKeys(
        source,
        ["type", "nodeId", "prompt", "references", "extensions"],
        ["type", "nodeId", "prompt"],
        "intent",
      );
      return {
        type,
        nodeId: stringField(source.nodeId, "intent.nodeId", 300),
        prompt: stringField(source.prompt, "intent.prompt", 100_000),
        ...(source.references !== undefined ? { references: parseReferences(source.references) } : {}),
        ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions) } : {}),
      };
    case "prompt.cancel":
      exactKeys(source, ["type", "queueItemId"], "intent");
      return { type, queueItemId: uuidField(source.queueItemId, "intent.queueItemId") };
    case "queue.pause":
    case "queue.resume":
      exactKeys(source, ["type"], "intent");
      return { type };
    case "turn.interrupt":
      exactKeys(source, ["type", "turnId"], "intent");
      return { type, turnId: uuidField(source.turnId, "intent.turnId") };
    case "turn.steer":
      exactKeys(source, ["type", "turnId", "nodeId", "prompt"], "intent");
      return {
        type,
        turnId: uuidField(source.turnId, "intent.turnId"),
        nodeId: stringField(source.nodeId, "intent.nodeId", 300),
        prompt: steerPromptField(source.prompt),
      };
    case "turn.continue":
      constrainedKeys(source, ["type", "nodeId", "prompt", "references", "extensions"], ["type", "nodeId", "prompt"], "intent");
      return {
        type,
        nodeId: stringField(source.nodeId, "intent.nodeId", 300),
        prompt: stringField(source.prompt, "intent.prompt", 100_000),
        ...(source.references !== undefined ? { references: parseReferences(source.references) } : {}),
        ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions) } : {}),
      };
    case "approval.resolve":
      exactKeys(source, ["type", "requestId", "optionId"], "intent");
      return {
        type,
        requestId: stringField(source.requestId, "intent.requestId", 300),
        optionId: stringField(source.optionId, "intent.optionId", 300),
      };
    case "approval.cancel":
      exactKeys(source, ["type", "requestId"], "intent");
      return {
        type,
        requestId: stringField(source.requestId, "intent.requestId", 300),
      };
    case "git.stage":
    case "git.unstage":
      exactKeys(source, ["type", "paths", "expectedWorkspaceHash"], "intent");
      return {
        type,
        paths: commandPaths(source.paths),
        expectedWorkspaceHash: sha256Field(source.expectedWorkspaceHash, "intent.expectedWorkspaceHash"),
      };
    case "git.discard":
      exactKeys(source, ["type", "paths", "scope", "previewToken", "confirmation"], "intent");
      if (source.scope !== "working" && source.scope !== "all") {
        throw new Error("intent.scope must be working or all");
      }
      return {
        type,
        paths: commandPaths(source.paths),
        scope: source.scope,
        previewToken: uuidField(source.previewToken, "intent.previewToken"),
        confirmation: stringField(source.confirmation, "intent.confirmation", 200),
      };
    case "git.commit":
      exactKeys(source, ["type", "message", "expectedIndexTree"], "intent");
      return {
        type,
        message: stringField(source.message, "intent.message", 20_000),
        expectedIndexTree: gitOidField(source.expectedIndexTree, "intent.expectedIndexTree"),
      };
    case "checkpoint.create": {
      constrainedKeys(source, ["type", "label"], ["type"], "intent");
      return {
        type,
        ...(source.label !== undefined
          ? { label: stringField(source.label, "intent.label", 200) }
          : {}),
      };
    }
    case "checkpoint.restore-files":
      exactKeys(source, ["type", "checkpointId", "previewToken", "confirmation"], "intent");
      return {
        type,
        checkpointId: uuidField(source.checkpointId, "intent.checkpointId"),
        previewToken: uuidField(source.previewToken, "intent.previewToken"),
        confirmation: stringField(source.confirmation, "intent.confirmation", 200),
      };
    default:
      throw new Error(`unsupported command intent: ${type}`);
  }
}

/** Detect command-shaped bodies without letting malformed commands fall through to legacy mutation paths. */
export function isTaskCommandRequest(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.keys(value as Record<string, unknown>).some((key) => COMMAND_KEYS.has(key));
}

export function parseTaskCommandEnvelope(value: unknown): TaskCommandEnvelope {
  const source = object(value, "command body");
  exactKeys(source, [...COMMAND_KEYS], "command");
  if (source.protocol !== TASK_COMMAND_PROTOCOL) {
    throw new Error(`protocol must be ${TASK_COMMAND_PROTOCOL}`);
  }
  if (source.version !== TASK_COMMAND_VERSION) {
    throw new Error(`unsupported command protocol version: ${String(source.version)}`);
  }
  if (typeof source.commandId !== "string" || !UUID_PATTERN.test(source.commandId)) {
    throw new Error("commandId must be a UUID");
  }
  if (!Number.isSafeInteger(source.expectedRevision) || (source.expectedRevision as number) < 0) {
    throw new Error("expectedRevision must be a non-negative safe integer");
  }
  return {
    protocol: TASK_COMMAND_PROTOCOL,
    version: TASK_COMMAND_VERSION,
    commandId: source.commandId.toLocaleLowerCase(),
    taskId: stringField(source.taskId, "taskId", 300),
    expectedRevision: source.expectedRevision as number,
    actor: stringField(source.actor, "actor", 200),
    intent: parseIntent(source.intent),
  };
}

export function isTaskCommandUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function taskRevision(run: RunRecord): number {
  return Number.isSafeInteger(run.revision) && (run.revision ?? -1) >= 0
    ? run.revision as number
    : 0;
}

/** Task revision is an operator-command cursor; background events/saves never advance it. */
export function advanceTaskRevision(run: RunRecord): number {
  const revision = taskRevision(run) + 1;
  run.revision = revision;
  return revision;
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value !== "object" || value === null) return value;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(source)
      .sort()
      .map((key) => [key, canonicalJson(source[key])]),
  );
}

export function commandMatches(
  record: TaskCommandRecord,
  envelope: TaskCommandEnvelope,
): boolean {
  return record.taskId === envelope.taskId
    && record.actor === envelope.actor
    && record.expectedRevision === envelope.expectedRevision
    && JSON.stringify(canonicalJson(record.intent)) === JSON.stringify(canonicalJson(envelope.intent));
}

export function commandResult(
  record: TaskCommandRecord,
  replayed: boolean,
): TaskCommandResult {
  return {
    protocol: TASK_COMMAND_RESULT_PROTOCOL,
    version: TASK_COMMAND_VERSION,
    commandId: record.commandId,
    taskId: record.taskId,
    intentType: record.intentType,
    status: record.status,
    replayed,
    ...(record.revisionBefore !== undefined ? { revisionBefore: record.revisionBefore } : {}),
    ...(record.revisionAfter !== undefined ? { revisionAfter: record.revisionAfter } : {}),
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}
