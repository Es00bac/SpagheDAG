import {
  getCommandMeta,
  getCommandOutbox,
  getCommandReceipt,
  listCommandOutbox,
  putCommandMeta,
  putCommandOutbox,
  settleCommandOutbox,
  updateCommandOutbox,
  type TaskCommandOutboxRecord,
} from "./commandOutbox";
import {
  TASK_COMMAND_PROTOCOL,
  TASK_COMMAND_RESULT_PROTOCOL,
  TASK_COMMAND_VERSION,
  type TaskCommandEnvelope,
  type TaskCommandIntent,
  type TaskCommandResult,
} from "./types";

const ACTOR_STORAGE_KEY = "spaghedag.task-command-actor.v1";
const ACTOR_META_KEY = "actor.v1";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTENT_TYPES = new Set<TaskCommandIntent["type"]>([
  "task.start",
  "task.rename",
  "task.pin",
  "task.archive",
  "task.restore",
  "task.stop",
  "task.recover",
  "goal.set",
  "goal.update",
  "task.fork",
  "context.compact",
  "prompt.enqueue",
  "prompt.cancel",
  "queue.pause",
  "queue.resume",
  "turn.interrupt",
  "turn.steer",
  "turn.continue",
  "approval.resolve",
  "approval.cancel",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.commit",
  "checkpoint.create",
  "checkpoint.restore-files",
]);

export type TaskCommandFailureKind =
  | "known-offline"
  | "uncertain"
  | "rejected"
  | "revision-conflict"
  | "protocol"
  | "storage";

export class TaskCommandClientError extends Error {
  readonly kind: TaskCommandFailureKind;
  readonly commandId?: string;
  readonly taskId?: string;
  readonly receipt?: TaskCommandResult;

  constructor(
    kind: TaskCommandFailureKind,
    message: string,
    details: { commandId?: string; taskId?: string; receipt?: TaskCommandResult; cause?: unknown } = {},
  ) {
    super(message);
    if (details.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = details.cause;
    }
    this.name = "TaskCommandClientError";
    this.kind = kind;
    this.commandId = details.commandId;
    this.taskId = details.taskId;
    this.receipt = details.receipt;
  }
}

export interface AppliedTaskCommand<T> {
  value: T;
  receipt: TaskCommandResult & { status: "applied" };
}

export type TaskCommandReconciliation =
  | { state: "applied"; commandId: string; taskId: string; receipt: TaskCommandResult & { status: "applied" } }
  | { state: "rejected"; commandId: string; taskId: string; receipt: TaskCommandResult & { status: "rejected" } }
  | { state: "pending" | "missing" | "unreachable"; commandId: string; taskId?: string; message: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function safeLocalActor(): string | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    const value = window.localStorage.getItem(ACTOR_STORAGE_KEY)?.trim();
    return value && value.length <= 200 ? value : undefined;
  } catch {
    return undefined;
  }
}

function rememberLocalActor(actor: string): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(ACTOR_STORAGE_KEY, actor);
  } catch {
    // IndexedDB remains the durable source when localStorage is unavailable.
  }
}

export function createTaskCommandUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let actorPromise: Promise<string> | undefined;

export function getTaskCommandActor(): Promise<string> {
  if (actorPromise) return actorPromise;
  actorPromise = (async () => {
    const local = safeLocalActor();
    if (local) {
      await putCommandMeta(ACTOR_META_KEY, local);
      return local;
    }
    const durable = (await getCommandMeta(ACTOR_META_KEY))?.trim();
    if (durable && durable.length <= 200) {
      rememberLocalActor(durable);
      return durable;
    }
    const actor = `operator:web:${createTaskCommandUuid()}`;
    await putCommandMeta(ACTOR_META_KEY, actor);
    rememberLocalActor(actor);
    return actor;
  })().catch((error) => {
    actorPromise = undefined;
    throw new TaskCommandClientError(
      "storage",
      "The durable command journal is unavailable, so this command was not sent.",
      { cause: error },
    );
  });
  return actorPromise;
}

export function createTaskCommandEnvelope(input: {
  commandId?: string;
  taskId: string;
  expectedRevision: number;
  actor: string;
  intent: TaskCommandIntent;
}): TaskCommandEnvelope {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new Error("expectedRevision must be a non-negative safe integer");
  }
  return {
    protocol: TASK_COMMAND_PROTOCOL,
    version: TASK_COMMAND_VERSION,
    commandId: input.commandId ?? createTaskCommandUuid(),
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    actor: input.actor,
    intent: input.intent,
  };
}

export function routeForTaskCommand(intent: TaskCommandIntent, taskId: string): string {
  switch (intent.type) {
    case "task.start":
      return "/api/runs";
    case "task.rename":
    case "task.pin":
    case "task.archive":
    case "task.restore":
      return `/api/runs/${encodeURIComponent(taskId)}`;
    case "task.stop":
      return `/api/runs/${encodeURIComponent(taskId)}/stop`;
    case "task.recover":
      return `/api/runs/${encodeURIComponent(taskId)}/recover`;
    case "goal.set":
      return `/api/runs/${encodeURIComponent(taskId)}/goals`;
    case "goal.update":
      return `/api/runs/${encodeURIComponent(taskId)}/goals/${encodeURIComponent(intent.goalId)}`;
    case "task.fork":
      return `/api/runs/${encodeURIComponent(taskId)}/forks`;
    case "context.compact":
      return `/api/runs/${encodeURIComponent(taskId)}/context/compact`;
    case "prompt.enqueue":
      return `/api/runs/${encodeURIComponent(taskId)}/prompts`;
    case "prompt.cancel":
      return `/api/runs/${encodeURIComponent(taskId)}/prompts/${encodeURIComponent(intent.queueItemId)}/cancel`;
    case "queue.pause":
      return `/api/runs/${encodeURIComponent(taskId)}/queue/pause`;
    case "queue.resume":
      return `/api/runs/${encodeURIComponent(taskId)}/queue/resume`;
    case "turn.interrupt":
      return `/api/runs/${encodeURIComponent(taskId)}/turns/${encodeURIComponent(intent.turnId)}/interrupt`;
    case "turn.steer":
      return `/api/runs/${encodeURIComponent(taskId)}/turns/${encodeURIComponent(intent.turnId)}/steer`;
    case "turn.continue":
      return `/api/runs/${encodeURIComponent(taskId)}/nodes/${encodeURIComponent(intent.nodeId)}/turns`;
    case "approval.resolve":
      return `/api/approvals/${encodeURIComponent(intent.requestId)}/resolve`;
    case "approval.cancel":
      return `/api/approvals/${encodeURIComponent(intent.requestId)}/cancel`;
    case "git.stage":
      return `/api/runs/${encodeURIComponent(taskId)}/git/stage`;
    case "git.unstage":
      return `/api/runs/${encodeURIComponent(taskId)}/git/unstage`;
    case "git.discard":
      return `/api/runs/${encodeURIComponent(taskId)}/git/discard`;
    case "git.commit":
      return `/api/runs/${encodeURIComponent(taskId)}/git/commit`;
    case "checkpoint.create":
      return `/api/runs/${encodeURIComponent(taskId)}/file-checkpoints`;
    case "checkpoint.restore-files":
      return `/api/runs/${encodeURIComponent(taskId)}/file-checkpoints/${encodeURIComponent(intent.checkpointId)}/restore`;
  }
}

export function isExpensiveTaskCommand(intent: TaskCommandIntent): boolean {
  return intent.type === "task.start"
    || intent.type === "task.recover"
    || intent.type === "task.fork"
    || intent.type === "context.compact"
    || intent.type === "prompt.enqueue"
    || intent.type === "turn.steer"
    || intent.type === "turn.continue"
    || intent.type === "approval.resolve";
}

export function parseTaskCommandResult(value: unknown, expectedCommandId?: string): TaskCommandResult {
  const source = record(value);
  if (!source) throw new Error("response is not an object");
  if (source.protocol !== TASK_COMMAND_RESULT_PROTOCOL || source.version !== TASK_COMMAND_VERSION) {
    throw new Error("response is not a SpagheDAG task-command v1 receipt");
  }
  if (typeof source.commandId !== "string" || !UUID_PATTERN.test(source.commandId)) {
    throw new Error("receipt commandId is invalid");
  }
  if (expectedCommandId && source.commandId.toLowerCase() !== expectedCommandId.toLowerCase()) {
    throw new Error("receipt commandId does not match the dispatched command");
  }
  if (typeof source.taskId !== "string" || !source.taskId.trim()) throw new Error("receipt taskId is invalid");
  if (typeof source.intentType !== "string" || !INTENT_TYPES.has(source.intentType as TaskCommandIntent["type"])) {
    throw new Error("receipt intentType is invalid");
  }
  if (source.status !== "pending" && source.status !== "applied" && source.status !== "rejected") {
    throw new Error("receipt status is invalid");
  }
  if (typeof source.replayed !== "boolean") throw new Error("receipt replayed is invalid");
  const revisionBefore = source.revisionBefore;
  const revisionAfter = source.revisionAfter;
  if (revisionBefore !== undefined && (!Number.isSafeInteger(revisionBefore) || (revisionBefore as number) < 0)) {
    throw new Error("receipt revisionBefore is invalid");
  }
  if (revisionAfter !== undefined && (!Number.isSafeInteger(revisionAfter) || (revisionAfter as number) < 0)) {
    throw new Error("receipt revisionAfter is invalid");
  }
  let error;
  if (source.error !== undefined) {
    const detail = record(source.error);
    if (!detail || typeof detail.code !== "string" || typeof detail.message !== "string") {
      throw new Error("receipt error is invalid");
    }
    error = { code: detail.code, message: detail.message };
  }
  return {
    protocol: TASK_COMMAND_RESULT_PROTOCOL,
    version: TASK_COMMAND_VERSION,
    commandId: source.commandId.toLowerCase(),
    taskId: source.taskId,
    intentType: source.intentType as TaskCommandIntent["type"],
    status: source.status,
    replayed: source.replayed,
    ...(revisionBefore !== undefined ? { revisionBefore: revisionBefore as number } : {}),
    ...(revisionAfter !== undefined ? { revisionAfter: revisionAfter as number } : {}),
    ...(Object.prototype.hasOwnProperty.call(source, "result") ? { result: source.result } : {}),
    ...(error ? { error } : {}),
  };
}

function knownOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    return undefined;
  }
}

function rejectedError(receipt: TaskCommandResult): TaskCommandClientError {
  const conflict = receipt.error?.code === "revision_conflict";
  return new TaskCommandClientError(
    conflict ? "revision-conflict" : "rejected",
    receipt.error?.message ?? "The server rejected this command.",
    { commandId: receipt.commandId, taskId: receipt.taskId, receipt },
  );
}

async function recordUncertainty(
  outbox: TaskCommandOutboxRecord,
  message: string,
  lastReceipt?: TaskCommandResult,
): Promise<void> {
  try {
    await updateCommandOutbox(outbox.commandId, {
      state: "uncertain",
      updatedAt: Date.now(),
      lastError: message,
      ...(lastReceipt ? { lastReceipt } : {}),
    });
  } catch {
    // The durable dispatching entry already proves a send may have occurred.
  }
}

export function taskCommandReconciliationRequest(commandId: string): { url: string; init: RequestInit } {
  return {
    url: `/api/commands/${encodeURIComponent(commandId)}`,
    init: {
      method: "GET",
      headers: { Accept: "application/json" },
    },
  };
}

export async function reconcileTaskCommand(commandId: string): Promise<TaskCommandReconciliation> {
  const localReceipt = await getCommandReceipt(commandId);
  if (localReceipt) {
    const receipt = localReceipt.receipt;
    return receipt.status === "applied"
      ? { state: "applied", commandId, taskId: receipt.taskId, receipt: receipt as TaskCommandResult & { status: "applied" } }
      : { state: "rejected", commandId, taskId: receipt.taskId, receipt: receipt as TaskCommandResult & { status: "rejected" } };
  }
  const outbox = await getCommandOutbox(commandId);
  if (knownOffline()) {
    return {
      state: "unreachable",
      commandId,
      taskId: outbox?.envelope.taskId,
      message: "The browser is offline; the command is still awaiting reconciliation.",
    };
  }
  let response: Response;
  try {
    const lookup = taskCommandReconciliationRequest(commandId);
    response = await fetch(lookup.url, lookup.init);
  } catch {
    return {
      state: "unreachable",
      commandId,
      taskId: outbox?.envelope.taskId,
      message: "The server is unreachable; the command is still awaiting reconciliation.",
    };
  }
  if (response.status === 404) {
    if (outbox) await recordUncertainty(outbox, "The command has not appeared in the server journal yet.");
    return {
      state: "missing",
      commandId,
      taskId: outbox?.envelope.taskId,
      message: "The server has no receipt yet. Delivery remains uncertain; this command was not re-sent.",
    };
  }
  const body = await responseJson(response);
  let receipt: TaskCommandResult;
  try {
    receipt = parseTaskCommandResult(body, commandId);
  } catch (error) {
    if (outbox) await recordUncertainty(outbox, "The command lookup returned an invalid receipt.");
    return {
      state: "unreachable",
      commandId,
      taskId: outbox?.envelope.taskId,
      message: `The command receipt could not be verified: ${(error as Error).message}`,
    };
  }
  if (receipt.status === "pending") {
    if (outbox) await recordUncertainty(outbox, "The server has a pending command claim.", receipt);
    return {
      state: "pending",
      commandId,
      taskId: receipt.taskId,
      message: "The server recorded this command but its outcome is still pending. It was not re-sent.",
    };
  }
  if (outbox) await settleCommandOutbox(outbox, receipt);
  return receipt.status === "applied"
    ? { state: "applied", commandId, taskId: receipt.taskId, receipt: receipt as TaskCommandResult & { status: "applied" } }
    : { state: "rejected", commandId, taskId: receipt.taskId, receipt: receipt as TaskCommandResult & { status: "rejected" } };
}

export async function listUncertainTaskCommands(): Promise<TaskCommandOutboxRecord[]> {
  const records = await listCommandOutbox();
  return records.filter((item) => item.state === "dispatching" || item.state === "uncertain");
}

export async function dispatchTaskCommand<T>(input: {
  taskId: string;
  expectedRevision: number;
  intent: TaskCommandIntent;
}): Promise<AppliedTaskCommand<T>> {
  const expensive = isExpensiveTaskCommand(input.intent);
  if (knownOffline()) {
    throw new TaskCommandClientError(
      "known-offline",
      expensive
        ? "The browser is offline. This potentially expensive command was not queued or sent."
        : "The browser is offline. This command was not queued or sent.",
      { taskId: input.taskId },
    );
  }
  const actor = await getTaskCommandActor();
  const envelope = createTaskCommandEnvelope({ ...input, actor });
  const route = routeForTaskCommand(envelope.intent, envelope.taskId);
  const now = Date.now();
  const outbox: TaskCommandOutboxRecord = {
    commandId: envelope.commandId,
    envelope,
    route,
    expensive,
    state: "prepared",
    createdAt: now,
    updatedAt: now,
  };
  try {
    await putCommandOutbox(outbox);
    await updateCommandOutbox(envelope.commandId, { state: "dispatching", updatedAt: Date.now() });
  } catch (error) {
    throw new TaskCommandClientError(
      "storage",
      "The durable command journal could not record this command, so it was not sent.",
      { commandId: envelope.commandId, taskId: envelope.taskId, cause: error },
    );
  }

  let response: Response;
  try {
    response = await fetch(route, {
      method: envelope.intent.type === "task.rename"
        || envelope.intent.type === "task.pin"
        || envelope.intent.type === "task.archive"
        || envelope.intent.type === "task.restore"
        ? "PATCH"
        : "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(envelope),
    });
  } catch (error) {
    const message = "The connection failed after dispatch began, so delivery is uncertain.";
    await recordUncertainty(outbox, message);
    let reconciliation: TaskCommandReconciliation | undefined;
    try {
      reconciliation = await reconcileTaskCommand(envelope.commandId);
    } catch {
      // Preserve the durable uncertain record and report the original ambiguity.
    }
    if (reconciliation?.state === "applied") {
      return {
        value: reconciliation.receipt.result as T,
        receipt: reconciliation.receipt,
      };
    }
    if (reconciliation?.state === "rejected") throw rejectedError(reconciliation.receipt);
    throw new TaskCommandClientError(
      "uncertain",
      reconciliation?.message ?? `${message} The command was not re-sent; reconcile it by command ID.`,
      { commandId: envelope.commandId, taskId: envelope.taskId, cause: error },
    );
  }

  const body = await responseJson(response);
  let receipt: TaskCommandResult;
  try {
    receipt = parseTaskCommandResult(body, envelope.commandId);
  } catch (error) {
    const detail = record(body);
    const serverMessage = typeof detail?.error === "string" ? detail.error : undefined;
    if (!response.ok) {
      const rejectedReceipt: TaskCommandResult = {
        protocol: TASK_COMMAND_RESULT_PROTOCOL,
        version: TASK_COMMAND_VERSION,
        commandId: envelope.commandId,
        taskId: envelope.taskId,
        intentType: envelope.intent.type,
        status: "rejected",
        replayed: false,
        error: {
          code: typeof detail?.code === "string" ? detail.code : "http_rejected",
          message: serverMessage ?? `${response.status} ${response.statusText}`,
        },
      };
      try {
        await settleCommandOutbox(outbox, rejectedReceipt);
      } catch {
        // The HTTP response still proves this dispatch was rejected.
      }
      throw new TaskCommandClientError(
        "rejected",
        serverMessage ?? `${response.status} ${response.statusText}`,
        {
          commandId: envelope.commandId,
          taskId: envelope.taskId,
          receipt: rejectedReceipt,
          cause: error,
        },
      );
    }
    await recordUncertainty(outbox, "The server response was not a verifiable command receipt.");
    throw new TaskCommandClientError(
      "protocol",
      "The server response could not be verified, so delivery is uncertain.",
      { commandId: envelope.commandId, taskId: envelope.taskId, cause: error },
    );
  }

  if (receipt.status === "pending") {
    await recordUncertainty(outbox, "The server recorded a pending command claim.", receipt);
    throw new TaskCommandClientError(
      "uncertain",
      "The server recorded this command but has not settled its outcome. It was not re-sent.",
      { commandId: receipt.commandId, taskId: receipt.taskId, receipt },
    );
  }
  try {
    await settleCommandOutbox(outbox, receipt);
  } catch {
    // The authoritative receipt is still safe to act on in this page. The
    // dispatching journal entry remains available for later reconciliation.
  }
  if (receipt.status === "rejected") throw rejectedError(receipt);
  return { value: receipt.result as T, receipt: receipt as TaskCommandResult & { status: "applied" } };
}
