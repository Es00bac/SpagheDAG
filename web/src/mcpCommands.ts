import { getTaskCommandActor, createTaskCommandUuid } from "./taskCommands";
import {
  MCP_COMMAND_PROTOCOL,
  MCP_VERSION,
  parseMcpRegistryCommandResult,
  parseMcpServerInput,
} from "./mcp";
import type {
  McpRegistryCommandEnvelope,
  McpRegistryCommandIntent,
  McpRegistryCommandResult,
} from "./types";

const DATABASE_NAME = "spaghedag-mcp-commands";
const DATABASE_VERSION = 1;
const OUTBOX_STORE = "outbox";
const RECEIPT_STORE = "receipts";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UNSAFE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) throw new Error(`${label} contains unsupported field ${extra}`);
}

function safeText(value: unknown, label: string, maxBytes = 4_096): string {
  if (typeof value !== "string" || !value.trim() || UNSAFE_CONTROL.test(value) || new TextEncoder().encode(value).byteLength > maxBytes) {
    throw new Error(`${label} exceeds its safe text bounds`);
  }
  return value.trim();
}

export type McpCommandOutboxState = "prepared" | "dispatching" | "uncertain";

export interface McpCommandOutboxRecord {
  commandId: string;
  envelope: McpRegistryCommandEnvelope;
  state: McpCommandOutboxState;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

interface McpCommandReceiptRecord {
  commandId: string;
  envelope: McpRegistryCommandEnvelope;
  receipt: McpRegistryCommandResult;
  createdAt: number;
  completedAt: number;
}

export type McpCommandFailureKind = "known-offline" | "uncertain" | "rejected" | "revision-conflict" | "storage";

export class McpCommandClientError extends Error {
  constructor(
    readonly kind: McpCommandFailureKind,
    message: string,
    readonly details: { commandId?: string; receipt?: McpRegistryCommandResult; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "McpCommandClientError";
    if (details.cause !== undefined) (this as Error & { cause?: unknown }).cause = details.cause;
  }
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; MCP mutations cannot be recorded safely"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(OUTBOX_STORE)) {
        request.result.createObjectStore(OUTBOX_STORE, { keyPath: "commandId" });
      }
      if (!request.result.objectStoreNames.contains(RECEIPT_STORE)) {
        request.result.createObjectStore(RECEIPT_STORE, { keyPath: "commandId" });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open MCP command journal"));
    request.onblocked = () => reject(new Error("MCP command journal is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("MCP command journal transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("MCP command journal transaction aborted"));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("MCP command journal request failed"));
  });
}

async function putOutbox(record: McpCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(OUTBOX_STORE).put(record);
  await completed;
}

async function getOutbox(commandId: string): Promise<McpCommandOutboxRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [record] = await Promise.all([
    requestResult(transaction.objectStore(OUTBOX_STORE).get(commandId) as IDBRequest<unknown>),
    completed,
  ]);
  return record === undefined ? undefined : parseMcpCommandOutboxRecord(record);
}

async function updateOutbox(record: McpCommandOutboxRecord, patch: Partial<Pick<McpCommandOutboxRecord, "state" | "updatedAt" | "lastError">>): Promise<McpCommandOutboxRecord> {
  const next = { ...record, ...patch };
  await putOutbox(next);
  return next;
}

async function settle(record: McpCommandOutboxRecord, receipt: McpRegistryCommandResult): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction([OUTBOX_STORE, RECEIPT_STORE], "readwrite");
  const completed = transactionComplete(transaction);
  const stored: McpCommandReceiptRecord = {
    commandId: record.commandId,
    envelope: record.envelope,
    receipt,
    createdAt: record.createdAt,
    completedAt: Date.now(),
  };
  transaction.objectStore(RECEIPT_STORE).put(stored);
  transaction.objectStore(OUTBOX_STORE).delete(record.commandId);
  await completed;
}

export async function listUncertainMcpCommands(): Promise<McpCommandOutboxRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [records] = await Promise.all([
    requestResult(transaction.objectStore(OUTBOX_STORE).getAll() as IDBRequest<unknown[]>),
    completed,
  ]);
  return records.map(parseMcpCommandOutboxRecord).sort((left, right) => left.createdAt - right.createdAt);
}

function normalizeIntent(value: unknown): McpRegistryCommandIntent {
  const intent = record(value, "MCP intent");
  if (intent.type === "mcp.put") {
    exact(intent, ["type", "server"], "mcp.put intent");
    return { type: "mcp.put", server: parseMcpServerInput(intent.server) };
  }
  if (intent.type === "mcp.set-enabled") {
    exact(intent, ["type", "serverId", "enabled"], "mcp.set-enabled intent");
    if (typeof intent.serverId !== "string" || !UUID.test(intent.serverId)) throw new Error("MCP serverId must be a canonical UUID");
    if (typeof intent.enabled !== "boolean") throw new Error("MCP enabled state must be boolean");
    return { type: "mcp.set-enabled", serverId: intent.serverId.toLowerCase(), enabled: intent.enabled };
  }
  if (intent.type === "mcp.delete") {
    exact(intent, ["type", "serverId"], "mcp.delete intent");
    if (typeof intent.serverId !== "string" || !UUID.test(intent.serverId)) throw new Error("MCP serverId must be a canonical UUID");
    return { type: "mcp.delete", serverId: intent.serverId.toLowerCase() };
  }
  throw new Error("MCP intent type is unsupported");
}

export function createMcpRegistryCommandEnvelope(input: {
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: McpRegistryCommandIntent;
}): McpRegistryCommandEnvelope {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("MCP expectedRevision must be a non-negative safe integer");
  if (!UUID.test(input.commandId)) throw new Error("MCP commandId must be a canonical UUID");
  const actor = input.actor.trim();
  if (!actor || UNSAFE_CONTROL.test(actor) || new TextEncoder().encode(actor).byteLength > 256) throw new Error("MCP actor exceeds its safe text bounds");
  return {
    protocol: MCP_COMMAND_PROTOCOL,
    version: MCP_VERSION,
    commandId: input.commandId.toLowerCase(),
    expectedRevision: input.expectedRevision,
    actor,
    intent: normalizeIntent(input.intent),
  };
}

export function parseMcpCommandOutboxRecord(value: unknown): McpCommandOutboxRecord {
  const stored = record(value, "MCP command outbox record");
  exact(stored, ["commandId", "envelope", "state", "createdAt", "updatedAt", "lastError"], "MCP command outbox record");
  const envelope = record(stored.envelope, "MCP command envelope");
  exact(envelope, ["protocol", "version", "commandId", "expectedRevision", "actor", "intent"], "MCP command envelope");
  if (envelope.protocol !== MCP_COMMAND_PROTOCOL || envelope.version !== MCP_VERSION) throw new Error("MCP command envelope protocol is invalid");
  if (!Number.isSafeInteger(envelope.expectedRevision) || Number(envelope.expectedRevision) < 0) throw new Error("MCP command envelope revision is invalid");
  const rawCommandId = safeText(envelope.commandId, "MCP commandId", 64);
  const rawActor = safeText(envelope.actor, "MCP actor", 256);
  const parsedEnvelope = createMcpRegistryCommandEnvelope({
    commandId: rawCommandId,
    expectedRevision: Number(envelope.expectedRevision),
    actor: rawActor,
    intent: envelope.intent as McpRegistryCommandIntent,
  });
  if (rawCommandId !== parsedEnvelope.commandId || rawActor !== envelope.actor
    || JSON.stringify(parsedEnvelope.intent) !== JSON.stringify(envelope.intent)) {
    throw new Error("MCP outbox envelope is not in canonical dispatch form");
  }
  const commandId = safeText(stored.commandId, "MCP outbox commandId", 64);
  if (commandId !== parsedEnvelope.commandId) throw new Error("MCP outbox identity does not match its envelope");
  if (stored.state !== "prepared" && stored.state !== "dispatching" && stored.state !== "uncertain") throw new Error("MCP outbox state is invalid");
  if (!Number.isSafeInteger(stored.createdAt) || Number(stored.createdAt) < 0
    || !Number.isSafeInteger(stored.updatedAt) || Number(stored.updatedAt) < Number(stored.createdAt)) {
    throw new Error("MCP outbox timestamps are invalid");
  }
  const lastError = stored.lastError === undefined ? undefined : safeText(stored.lastError, "MCP outbox last error");
  return {
    commandId,
    envelope: parsedEnvelope,
    state: stored.state,
    createdAt: Number(stored.createdAt),
    updatedAt: Number(stored.updatedAt),
    ...(lastError ? { lastError } : {}),
  };
}

export async function createMcpRegistryCommand(input: {
  commandId?: string;
  expectedRevision: number;
  intent: McpRegistryCommandIntent;
}): Promise<McpRegistryCommandEnvelope> {
  return createMcpRegistryCommandEnvelope({
    commandId: input.commandId ?? createTaskCommandUuid(),
    expectedRevision: input.expectedRevision,
    actor: await getTaskCommandActor(),
    intent: input.intent,
  });
}

async function responseBody(response: Response): Promise<unknown> {
  try { return await response.json() as unknown; } catch { return undefined; }
}

async function dispatchRecord(record: McpCommandOutboxRecord): Promise<McpRegistryCommandResult & { status: "applied" }> {
  let dispatching = await updateOutbox(record, { state: "dispatching", updatedAt: Date.now(), lastError: undefined });
  let response: Response;
  try {
    response = await fetch("/api/mcp/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dispatching.envelope),
    });
  } catch (error) {
    dispatching = await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: (error as Error).message });
    throw new McpCommandClientError("uncertain", "MCP mutation dispatch began, but no authoritative receipt was received.", { commandId: dispatching.commandId, cause: error });
  }
  const body = await responseBody(response);
  let receipt: McpRegistryCommandResult;
  try {
    receipt = parseMcpRegistryCommandResult(body, dispatching.commandId, dispatching.envelope.intent.type);
  } catch (error) {
    await updateOutbox(dispatching, {
      state: "uncertain",
      updatedAt: Date.now(),
      lastError: `HTTP ${response.status}: ${(error as Error).message}`,
    });
    throw new McpCommandClientError(
      "uncertain",
      `The MCP server returned HTTP ${response.status} without a valid authoritative receipt. The original command remains locked for exact-ID reconciliation.`,
      { commandId: dispatching.commandId, cause: error },
    );
  }
  await settle(dispatching, receipt);
  if (receipt.status === "rejected") {
    throw new McpCommandClientError(
      receipt.error?.code === "mcp_revision_conflict" ? "revision-conflict" : "rejected",
      receipt.error?.message ?? "MCP mutation rejected.",
      { commandId: receipt.commandId, receipt },
    );
  }
  return { ...receipt, status: "applied" };
}

export async function dispatchMcpRegistryCommand(input: {
  expectedRevision: number;
  intent: McpRegistryCommandIntent;
}): Promise<McpRegistryCommandResult & { status: "applied" }> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new McpCommandClientError("known-offline", "The browser is offline; the MCP mutation was not sent.");
  }
  let envelope: McpRegistryCommandEnvelope;
  try {
    envelope = await createMcpRegistryCommand(input);
  } catch (error) {
    if (error instanceof McpCommandClientError) throw error;
    throw new McpCommandClientError("storage", "The MCP mutation could not be prepared safely.", { cause: error });
  }
  const now = Date.now();
  const record: McpCommandOutboxRecord = {
    commandId: envelope.commandId,
    envelope,
    state: "prepared",
    createdAt: now,
    updatedAt: now,
  };
  try { await putOutbox(record); }
  catch (error) { throw new McpCommandClientError("storage", "The MCP mutation was not sent because its durable journal record failed.", { commandId: envelope.commandId, cause: error }); }
  return dispatchRecord(record);
}

export async function reconcileMcpRegistryCommand(commandId: string): Promise<McpRegistryCommandResult & { status: "applied" }> {
  const record = await getOutbox(commandId);
  if (!record) throw new McpCommandClientError("rejected", "The original MCP command is no longer in the uncertain outbox.", { commandId });
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new McpCommandClientError("known-offline", "The browser is offline; the original MCP command remains locked.", { commandId });
  }
  return dispatchRecord(record);
}
