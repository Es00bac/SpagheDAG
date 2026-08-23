import {
  AUTOMATION_NOTIFICATION_COMMAND_PROTOCOL,
  AUTOMATION_VERSION,
  parseNotificationReadCommand,
  parseNotificationReadResult,
} from "./automations";
import { createTaskCommandUuid, getTaskCommandActor } from "./taskCommands";
import type { AutomationNotificationReadCommand, AutomationNotificationReadResult } from "./types";

const DATABASE_NAME = "spaghedag-automation-notification-commands";
const DATABASE_VERSION = 1;
const OUTBOX_STORE = "outbox";
const RECEIPT_STORE = "receipts";

export interface NotificationCommandOutboxRecord {
  commandId: string;
  command: AutomationNotificationReadCommand;
  state: "prepared" | "dispatching" | "uncertain";
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

export class NotificationCommandClientError extends Error {
  constructor(
    readonly kind: "known-offline" | "uncertain" | "rejected" | "storage",
    message: string,
    readonly details: { commandId?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "NotificationCommandClientError";
    if (details.cause !== undefined) (this as Error & { cause?: unknown }).cause = details.cause;
  }
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; notification acknowledgement cannot be journaled safely"));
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
    request.onerror = () => reject(request.error ?? new Error("Could not open notification command journal"));
    request.onblocked = () => reject(new Error("Notification command journal is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Notification command transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Notification command transaction aborted"));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Notification command request failed"));
  });
}

export function parseNotificationCommandOutboxRecord(value: unknown): NotificationCommandOutboxRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Notification command outbox record must be an object");
  const row = value as Record<string, unknown>;
  const extra = Object.keys(row).find((key) => !["commandId", "command", "state", "createdAt", "updatedAt", "lastError"].includes(key));
  if (extra) throw new Error(`Notification command outbox contains unsupported field ${extra}`);
  const command = parseNotificationReadCommand(row.command);
  if (row.commandId !== command.commandId) throw new Error("Notification outbox identity does not match its command");
  if (row.state !== "prepared" && row.state !== "dispatching" && row.state !== "uncertain") throw new Error("Notification outbox state is invalid");
  if (!Number.isSafeInteger(row.createdAt) || Number(row.createdAt) < 0 || !Number.isSafeInteger(row.updatedAt) || Number(row.updatedAt) < Number(row.createdAt)) throw new Error("Notification outbox timestamps are invalid");
  if (row.lastError !== undefined && (typeof row.lastError !== "string" || !row.lastError.trim())) throw new Error("Notification outbox error is invalid");
  return { commandId: command.commandId, command, state: row.state, createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), ...(row.lastError !== undefined ? { lastError: String(row.lastError).slice(0, 8_192) } : {}) };
}

async function put(record: NotificationCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const done = complete(transaction);
  transaction.objectStore(OUTBOX_STORE).put(record);
  await done;
}

async function get(commandId: string): Promise<NotificationCommandOutboxRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const done = complete(transaction);
  const [value] = await Promise.all([result(transaction.objectStore(OUTBOX_STORE).get(commandId) as IDBRequest<unknown>), done]);
  return value === undefined ? undefined : parseNotificationCommandOutboxRecord(value);
}

async function settle(record: NotificationCommandOutboxRecord, receipt: AutomationNotificationReadResult): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction([OUTBOX_STORE, RECEIPT_STORE], "readwrite");
  const done = complete(transaction);
  transaction.objectStore(RECEIPT_STORE).put({ commandId: record.commandId, command: record.command, receipt, createdAt: record.createdAt, completedAt: Date.now() });
  transaction.objectStore(OUTBOX_STORE).delete(record.commandId);
  await done;
}

export async function listUncertainNotificationCommands(): Promise<NotificationCommandOutboxRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const done = complete(transaction);
  const [values] = await Promise.all([result(transaction.objectStore(OUTBOX_STORE).getAll() as IDBRequest<unknown[]>), done]);
  return values.map(parseNotificationCommandOutboxRecord).sort((left, right) => left.createdAt - right.createdAt);
}

async function responseBody(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    return undefined;
  }
}

async function dispatchRecord(record: NotificationCommandOutboxRecord): Promise<AutomationNotificationReadResult> {
  const dispatching = { ...record, state: "dispatching" as const, updatedAt: Date.now(), lastError: undefined };
  await put(dispatching);
  let response: Response;
  try {
    response = await fetch("/api/automation-notifications/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(dispatching.command) });
  } catch (error) {
    await put({ ...dispatching, state: "uncertain", updatedAt: Date.now(), lastError: (error as Error).message });
    throw new NotificationCommandClientError("uncertain", "Notification acknowledgement dispatch began, but no authoritative receipt was received.", { commandId: record.commandId, cause: error });
  }
  const body = await responseBody(response);
  let receipt: AutomationNotificationReadResult;
  try {
    receipt = parseNotificationReadResult(body, record.commandId, record.command.actor);
  } catch (error) {
    await put({ ...dispatching, state: "uncertain", updatedAt: Date.now(), lastError: `HTTP ${response.status}: ${(error as Error).message}` });
    throw new NotificationCommandClientError("uncertain", `Notification acknowledgement returned HTTP ${response.status} without a valid receipt; the exact command remains locked.`, { commandId: record.commandId, cause: error });
  }
  await settle(dispatching, receipt);
  if (!response.ok) throw new NotificationCommandClientError("rejected", `Notification acknowledgement was rejected with HTTP ${response.status}.`, { commandId: record.commandId });
  return receipt;
}

export async function markAutomationNotificationsRead(throughCursor: number): Promise<AutomationNotificationReadResult> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new NotificationCommandClientError("known-offline", "The browser is offline; notifications were not marked read.");
  let command: AutomationNotificationReadCommand;
  try {
    command = parseNotificationReadCommand({ protocol: AUTOMATION_NOTIFICATION_COMMAND_PROTOCOL, version: AUTOMATION_VERSION, commandId: createTaskCommandUuid(), actor: await getTaskCommandActor(), throughCursor });
  } catch (error) {
    throw new NotificationCommandClientError("storage", "The notification acknowledgement could not be prepared safely.", { cause: error });
  }
  const now = Date.now();
  const record: NotificationCommandOutboxRecord = { commandId: command.commandId, command, state: "prepared", createdAt: now, updatedAt: now };
  try {
    await put(record);
  } catch (error) {
    throw new NotificationCommandClientError("storage", "Notifications were not marked read because the durable journal record failed.", { commandId: command.commandId, cause: error });
  }
  return dispatchRecord(record);
}

export async function retryNotificationCommand(commandId: string): Promise<AutomationNotificationReadResult> {
  const record = await get(commandId);
  if (!record) throw new NotificationCommandClientError("rejected", "The exact notification command is no longer in the uncertain outbox.", { commandId });
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new NotificationCommandClientError("known-offline", "The browser is offline; the exact notification command remains locked.", { commandId });
  return dispatchRecord(record);
}
