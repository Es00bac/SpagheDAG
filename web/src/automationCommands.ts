import {
  AUTOMATION_COMMAND_PROTOCOL,
  AUTOMATION_VERSION,
  parseAutomationCommandEnvelope,
  parseAutomationCommandRecord,
  parseAutomationCommandResult,
} from "./automations";
import { createTaskCommandUuid, getTaskCommandActor } from "./taskCommands";
import type {
  AutomationCommandEnvelope,
  AutomationCommandIntent,
  AutomationCommandRecord,
  AutomationCommandResult,
} from "./types";

const DATABASE_NAME = "spaghedag-automation-commands";
const DATABASE_VERSION = 1;
const OUTBOX_STORE = "outbox";
const RECEIPT_STORE = "receipts";

export type AutomationCommandOutboxState = "prepared" | "dispatching" | "uncertain";

export interface AutomationCommandOutboxRecord {
  commandId: string;
  envelope: AutomationCommandEnvelope;
  state: AutomationCommandOutboxState;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

interface AutomationCommandReceiptRecord {
  commandId: string;
  envelope: AutomationCommandEnvelope;
  receipt: AutomationCommandResult | AutomationCommandRecord;
  createdAt: number;
  completedAt: number;
}

export type AutomationCommandFailureKind = "known-offline" | "uncertain" | "rejected" | "revision-conflict" | "storage";

export class AutomationCommandClientError extends Error {
  constructor(
    readonly kind: AutomationCommandFailureKind,
    message: string,
    readonly details: { commandId?: string; receipt?: AutomationCommandResult | AutomationCommandRecord; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "AutomationCommandClientError";
    if (details.cause !== undefined) (this as Error & { cause?: unknown }).cause = details.cause;
  }
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; automation mutations cannot be journaled safely"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(OUTBOX_STORE)) request.result.createObjectStore(OUTBOX_STORE, { keyPath: "commandId" });
      if (!request.result.objectStoreNames.contains(RECEIPT_STORE)) request.result.createObjectStore(RECEIPT_STORE, { keyPath: "commandId" });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open the automation command journal"));
    request.onblocked = () => reject(new Error("The automation command journal is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Automation command journal transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Automation command journal transaction aborted"));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Automation command journal request failed"));
  });
}

function safeLastError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)) {
    throw new Error("Automation command outbox error text is invalid");
  }
  return value.slice(0, 8_192);
}

export function createAutomationCommandEnvelope(input: {
  commandId: string;
  automationId: string;
  expectedRevision: number;
  actor: string;
  intent: AutomationCommandIntent;
}): AutomationCommandEnvelope {
  return parseAutomationCommandEnvelope({
    protocol: AUTOMATION_COMMAND_PROTOCOL,
    version: AUTOMATION_VERSION,
    ...input,
  });
}

export function parseAutomationCommandOutboxRecord(value: unknown): AutomationCommandOutboxRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Automation command outbox record must be an object");
  const row = value as Record<string, unknown>;
  const extra = Object.keys(row).find((key) => !["commandId", "envelope", "state", "createdAt", "updatedAt", "lastError"].includes(key));
  if (extra) throw new Error(`Automation command outbox record contains unsupported field ${extra}`);
  const envelope = parseAutomationCommandEnvelope(row.envelope);
  if (row.commandId !== envelope.commandId) throw new Error("Automation command outbox identity does not match its envelope");
  if (row.state !== "prepared" && row.state !== "dispatching" && row.state !== "uncertain") throw new Error("Automation command outbox state is invalid");
  if (!Number.isSafeInteger(row.createdAt) || Number(row.createdAt) < 0 || !Number.isSafeInteger(row.updatedAt) || Number(row.updatedAt) < Number(row.createdAt)) {
    throw new Error("Automation command outbox timestamps are invalid");
  }
  const lastError = safeLastError(row.lastError);
  return { commandId: envelope.commandId, envelope, state: row.state, createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), ...(lastError ? { lastError } : {}) };
}

async function putOutbox(record: AutomationCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(OUTBOX_STORE).put(record);
  await completed;
}

async function getOutbox(commandId: string): Promise<AutomationCommandOutboxRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [value] = await Promise.all([requestResult(transaction.objectStore(OUTBOX_STORE).get(commandId) as IDBRequest<unknown>), completed]);
  return value === undefined ? undefined : parseAutomationCommandOutboxRecord(value);
}

async function updateOutbox(record: AutomationCommandOutboxRecord, patch: Partial<Pick<AutomationCommandOutboxRecord, "state" | "updatedAt" | "lastError">>): Promise<AutomationCommandOutboxRecord> {
  const next = { ...record, ...patch };
  await putOutbox(next);
  return next;
}

async function settle(record: AutomationCommandOutboxRecord, receipt: AutomationCommandResult | AutomationCommandRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction([OUTBOX_STORE, RECEIPT_STORE], "readwrite");
  const completed = transactionComplete(transaction);
  const stored: AutomationCommandReceiptRecord = { commandId: record.commandId, envelope: record.envelope, receipt, createdAt: record.createdAt, completedAt: Date.now() };
  transaction.objectStore(RECEIPT_STORE).put(stored);
  transaction.objectStore(OUTBOX_STORE).delete(record.commandId);
  await completed;
}

export async function listUncertainAutomationCommands(): Promise<AutomationCommandOutboxRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [values] = await Promise.all([requestResult(transaction.objectStore(OUTBOX_STORE).getAll() as IDBRequest<unknown[]>), completed]);
  return values.map(parseAutomationCommandOutboxRecord).sort((left, right) => left.createdAt - right.createdAt);
}

async function responseBody(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    return undefined;
  }
}

async function dispatchRecord(record: AutomationCommandOutboxRecord): Promise<AutomationCommandResult & { status: "applied" }> {
  let dispatching = await updateOutbox(record, { state: "dispatching", updatedAt: Date.now(), lastError: undefined });
  let response: Response;
  try {
    response = await fetch("/api/automations/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dispatching.envelope),
    });
  } catch (error) {
    dispatching = await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: (error as Error).message });
    throw new AutomationCommandClientError("uncertain", "Automation command dispatch began, but no authoritative receipt was received.", { commandId: dispatching.commandId, cause: error });
  }
  const body = await responseBody(response);
  let receipt: AutomationCommandResult;
  try {
    receipt = parseAutomationCommandResult(body, dispatching.commandId, dispatching.envelope.intent.type);
    if (receipt.automationId !== dispatching.envelope.automationId) throw new Error("receipt automation identity mismatch");
  } catch (error) {
    await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: `HTTP ${response.status}: ${(error as Error).message}` });
    throw new AutomationCommandClientError("uncertain", `The server returned HTTP ${response.status} without a valid automation receipt. The exact command remains locked.`, { commandId: dispatching.commandId, cause: error });
  }
  await settle(dispatching, receipt);
  if (receipt.status !== "applied") {
    const conflict = receipt.error?.code.includes("revision") || response.status === 409;
    throw new AutomationCommandClientError(conflict ? "revision-conflict" : "rejected", receipt.error?.message ?? "Automation command was rejected.", { commandId: receipt.commandId, receipt });
  }
  return { ...receipt, status: "applied" };
}

export async function dispatchAutomationCommand(input: {
  automationId: string;
  expectedRevision: number;
  intent: AutomationCommandIntent;
  onPrepared?: (envelope: AutomationCommandEnvelope) => Promise<void>;
}): Promise<AutomationCommandResult & { status: "applied" }> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new AutomationCommandClientError("known-offline", "The browser is offline; the automation command was not sent.");
  let envelope: AutomationCommandEnvelope;
  try {
    envelope = createAutomationCommandEnvelope({ commandId: createTaskCommandUuid(), automationId: input.automationId, expectedRevision: input.expectedRevision, actor: await getTaskCommandActor(), intent: input.intent });
  } catch (error) {
    throw new AutomationCommandClientError("storage", "The automation command could not be prepared safely.", { cause: error });
  }
  const now = Date.now();
  const outbox: AutomationCommandOutboxRecord = { commandId: envelope.commandId, envelope, state: "prepared", createdAt: now, updatedAt: now };
  try {
    await putOutbox(outbox);
  } catch (error) {
    throw new AutomationCommandClientError("storage", "The automation command was not sent because its durable journal record failed.", { commandId: envelope.commandId, cause: error });
  }
  if (input.onPrepared) {
    try {
      await input.onPrepared(envelope);
    } catch (error) {
      await updateOutbox(outbox, { state: "uncertain", updatedAt: Date.now(), lastError: `Draft lock failed: ${(error as Error).message}` });
      throw new AutomationCommandClientError("storage", "The automation command was not sent because its exact draft lock could not be persisted. Its prepared command remains in the journal.", { commandId: envelope.commandId, cause: error });
    }
  }
  return dispatchRecord(outbox);
}

export async function retryAutomationCommand(commandId: string): Promise<AutomationCommandResult & { status: "applied" }> {
  const outbox = await getOutbox(commandId);
  if (!outbox) throw new AutomationCommandClientError("rejected", "The original automation command is no longer in the uncertain outbox.", { commandId });
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new AutomationCommandClientError("known-offline", "The browser is offline; the original automation command remains locked.", { commandId });
  return dispatchRecord(outbox);
}

export async function inspectAutomationCommand(commandId: string): Promise<AutomationCommandRecord> {
  const outbox = await getOutbox(commandId);
  if (!outbox) throw new AutomationCommandClientError("rejected", "The original automation command is no longer in the uncertain outbox.", { commandId });
  let response: Response;
  try {
    response = await fetch(`/api/automations/commands/${encodeURIComponent(commandId)}`);
  } catch (error) {
    throw new AutomationCommandClientError("uncertain", "The automation receipt could not be checked; the exact command remains locked.", { commandId, cause: error });
  }
  const body = await responseBody(response);
  if (!response.ok) {
    throw new AutomationCommandClientError(response.status === 404 ? "uncertain" : "rejected", `Automation receipt lookup returned HTTP ${response.status}; the exact command remains locked.`, { commandId });
  }
  let receipt: AutomationCommandRecord;
  try {
    receipt = parseAutomationCommandRecord(body, commandId);
    if (receipt.automationId !== outbox.envelope.automationId || JSON.stringify(receipt.intent) !== JSON.stringify(outbox.envelope.intent)) {
      throw new Error("stored receipt is bound to a different envelope");
    }
  } catch (error) {
    throw new AutomationCommandClientError("uncertain", "The automation receipt was malformed; the exact command remains locked.", { commandId, cause: error });
  }
  if (receipt.status !== "pending") await settle(outbox, receipt);
  return receipt;
}
