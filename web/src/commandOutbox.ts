import type { TaskCommandEnvelope, TaskCommandResult } from "./types";

const DATABASE_NAME = "spaghedag-task-commands";
const DATABASE_VERSION = 1;
const OUTBOX_STORE = "outbox";
const RECEIPT_STORE = "receipts";
const META_STORE = "meta";

export type TaskCommandOutboxState = "prepared" | "dispatching" | "uncertain";

export interface TaskCommandOutboxRecord {
  commandId: string;
  envelope: TaskCommandEnvelope;
  route: string;
  expensive: boolean;
  state: TaskCommandOutboxState;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
  lastReceipt?: TaskCommandResult;
}

export interface TaskCommandReceiptRecord {
  commandId: string;
  envelope: TaskCommandEnvelope;
  route: string;
  receipt: TaskCommandResult;
  createdAt: number;
  completedAt: number;
}

interface MetaRecord {
  key: string;
  value: string;
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; commands cannot be recorded safely"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
        const outbox = database.createObjectStore(OUTBOX_STORE, { keyPath: "commandId" });
        outbox.createIndex("state", "state", { unique: false });
        outbox.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      if (!database.objectStoreNames.contains(RECEIPT_STORE)) {
        const receipts = database.createObjectStore(RECEIPT_STORE, { keyPath: "commandId" });
        receipts.createIndex("completedAt", "completedAt", { unique: false });
      }
      if (!database.objectStoreNames.contains(META_STORE)) {
        database.createObjectStore(META_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open command journal"));
    request.onblocked = () => reject(new Error("Command journal upgrade is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Command journal request failed"));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Command journal transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Command journal transaction aborted"));
  });
}

export async function putCommandOutbox(record: TaskCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(OUTBOX_STORE).put(record);
  await completed;
}

export async function getCommandOutbox(commandId: string): Promise<TaskCommandOutboxRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [result] = await Promise.all([
    requestResult(
      transaction.objectStore(OUTBOX_STORE).get(commandId) as IDBRequest<TaskCommandOutboxRecord | undefined>,
    ),
    completed,
  ]);
  return result;
}

export async function listCommandOutbox(): Promise<TaskCommandOutboxRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [result] = await Promise.all([
    requestResult(
      transaction.objectStore(OUTBOX_STORE).getAll() as IDBRequest<TaskCommandOutboxRecord[]>,
    ),
    completed,
  ]);
  return result.sort((left, right) => left.createdAt - right.createdAt);
}

export async function updateCommandOutbox(
  commandId: string,
  patch: Partial<Pick<TaskCommandOutboxRecord, "state" | "updatedAt" | "lastError" | "lastReceipt">>,
): Promise<TaskCommandOutboxRecord | undefined> {
  const current = await getCommandOutbox(commandId);
  if (!current) return undefined;
  const next: TaskCommandOutboxRecord = { ...current, ...patch };
  await putCommandOutbox(next);
  return next;
}

export async function settleCommandOutbox(
  record: TaskCommandOutboxRecord,
  receipt: TaskCommandResult,
): Promise<TaskCommandReceiptRecord> {
  const database = await openDatabase();
  const completedAt = Date.now();
  const settled: TaskCommandReceiptRecord = {
    commandId: record.commandId,
    envelope: record.envelope,
    route: record.route,
    receipt,
    createdAt: record.createdAt,
    completedAt,
  };
  const transaction = database.transaction([OUTBOX_STORE, RECEIPT_STORE], "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(RECEIPT_STORE).put(settled);
  transaction.objectStore(OUTBOX_STORE).delete(record.commandId);
  await completed;
  return settled;
}

export async function getCommandReceipt(commandId: string): Promise<TaskCommandReceiptRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(RECEIPT_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [result] = await Promise.all([
    requestResult(
      transaction.objectStore(RECEIPT_STORE).get(commandId) as IDBRequest<TaskCommandReceiptRecord | undefined>,
    ),
    completed,
  ]);
  return result;
}

export async function getCommandMeta(key: string): Promise<string | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(META_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [record] = await Promise.all([
    requestResult(
      transaction.objectStore(META_STORE).get(key) as IDBRequest<MetaRecord | undefined>,
    ),
    completed,
  ]);
  return record?.value;
}

export async function putCommandMeta(key: string, value: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(META_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(META_STORE).put({ key, value } satisfies MetaRecord);
  await completed;
}
