import { createTaskCommandUuid, getTaskCommandActor } from "./taskCommands";
import {
  PLUGIN_COMMAND_PROTOCOL,
  PLUGIN_VERSION,
  parsePluginRegistryCommandResult,
} from "./plugins";
import type {
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandIntent,
  PluginRegistryCommandResult,
} from "./types";

const DATABASE_NAME = "spaghedag-plugin-commands";
const DATABASE_VERSION = 1;
const OUTBOX_STORE = "outbox";
const RECEIPT_STORE = "receipts";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const REVISION_ID = /^plugrev_[0-9a-f]{64}$/;
const HOOK_ID = /^hook_[0-9a-f]{64}$/;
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

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new Error(`${label} must be a canonical UUID`);
  return value.toLowerCase();
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${label} must be a lowercase SHA-256 digest`);
  return value;
}

function normalizeIntent(value: unknown): PluginRegistryCommandIntent {
  const intent = record(value, "plugin intent");
  if (intent.type === "plugin.put") {
    exact(intent, ["type", "pluginId", "inspectionId", "expectedBundleSha256", "enabled"], "plugin.put intent");
    if (typeof intent.enabled !== "boolean") throw new Error("plugin.put enabled state must be boolean");
    return { type: "plugin.put", pluginId: uuid(intent.pluginId, "plugin.put pluginId"), inspectionId: uuid(intent.inspectionId, "plugin.put inspectionId"), expectedBundleSha256: digest(intent.expectedBundleSha256, "plugin.put expectedBundleSha256"), enabled: intent.enabled };
  }
  if (intent.type === "plugin.set-enabled") {
    exact(intent, ["type", "pluginId", "enabled"], "plugin.set-enabled intent");
    if (typeof intent.enabled !== "boolean") throw new Error("plugin enabled state must be boolean");
    return { type: "plugin.set-enabled", pluginId: uuid(intent.pluginId, "plugin.set-enabled pluginId"), enabled: intent.enabled };
  }
  if (intent.type === "plugin.set-hook-trust") {
    exact(intent, ["type", "pluginId", "revisionId", "trusted", "hooks"], "plugin.set-hook-trust intent");
    if (typeof intent.revisionId !== "string" || !REVISION_ID.test(intent.revisionId) || typeof intent.trusted !== "boolean" || !Array.isArray(intent.hooks) || intent.hooks.length < 1 || intent.hooks.length > 128) {
      throw new Error("plugin hook trust requires an exact revision, trust state, and bounded reviewed hook set");
    }
    const hooks = intent.hooks.map((value, index) => {
      const hook = record(value, `plugin hook trust item ${index + 1}`);
      exact(hook, ["hookId", "hookDefinitionDigest"], `plugin hook trust item ${index + 1}`);
      if (typeof hook.hookId !== "string" || !HOOK_ID.test(hook.hookId)) throw new Error(`plugin hook trust item ${index + 1} has an invalid hookId`);
      return { hookId: hook.hookId, hookDefinitionDigest: digest(hook.hookDefinitionDigest, `plugin hook trust item ${index + 1} digest`) };
    });
    if (new Set(hooks.map((hook) => hook.hookId)).size !== hooks.length) throw new Error("plugin hook trust set contains duplicate hook IDs");
    return { type: "plugin.set-hook-trust", pluginId: uuid(intent.pluginId, "plugin.set-hook-trust pluginId"), revisionId: intent.revisionId, trusted: intent.trusted, hooks };
  }
  if (intent.type === "plugin.delete") {
    exact(intent, ["type", "pluginId"], "plugin.delete intent");
    return { type: "plugin.delete", pluginId: uuid(intent.pluginId, "plugin.delete pluginId") };
  }
  throw new Error("plugin intent type is unsupported");
}

export type PluginCommandOutboxState = "prepared" | "dispatching" | "uncertain";

export interface PluginCommandOutboxRecord {
  commandId: string;
  envelope: PluginRegistryCommandEnvelope;
  state: PluginCommandOutboxState;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

interface PluginCommandReceiptRecord {
  commandId: string;
  envelope: PluginRegistryCommandEnvelope;
  receipt: PluginRegistryCommandResult;
  createdAt: number;
  completedAt: number;
}

export type PluginCommandFailureKind = "known-offline" | "uncertain" | "rejected" | "revision-conflict" | "storage";

export class PluginCommandClientError extends Error {
  constructor(
    readonly kind: PluginCommandFailureKind,
    message: string,
    readonly details: { commandId?: string; receipt?: PluginRegistryCommandResult; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "PluginCommandClientError";
    if (details.cause !== undefined) (this as Error & { cause?: unknown }).cause = details.cause;
  }
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; plugin mutations cannot be recorded safely"));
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
    request.onerror = () => reject(request.error ?? new Error("Could not open plugin command journal"));
    request.onblocked = () => reject(new Error("Plugin command journal is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Plugin command journal transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Plugin command journal transaction aborted"));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Plugin command journal request failed"));
  });
}

async function putOutbox(value: PluginCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(OUTBOX_STORE).put(value);
  await completed;
}

async function getOutbox(commandId: string): Promise<PluginCommandOutboxRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [value] = await Promise.all([requestResult(transaction.objectStore(OUTBOX_STORE).get(commandId) as IDBRequest<unknown>), completed]);
  return value === undefined ? undefined : parsePluginCommandOutboxRecord(value);
}

async function updateOutbox(value: PluginCommandOutboxRecord, patch: Partial<Pick<PluginCommandOutboxRecord, "state" | "updatedAt" | "lastError">>): Promise<PluginCommandOutboxRecord> {
  const next = { ...value, ...patch };
  await putOutbox(next);
  return next;
}

async function settle(value: PluginCommandOutboxRecord, receipt: PluginRegistryCommandResult): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction([OUTBOX_STORE, RECEIPT_STORE], "readwrite");
  const completed = transactionComplete(transaction);
  const stored: PluginCommandReceiptRecord = { commandId: value.commandId, envelope: value.envelope, receipt, createdAt: value.createdAt, completedAt: Date.now() };
  transaction.objectStore(RECEIPT_STORE).put(stored);
  transaction.objectStore(OUTBOX_STORE).delete(value.commandId);
  await completed;
}

export function createPluginRegistryCommandEnvelope(input: {
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: PluginRegistryCommandIntent;
}): PluginRegistryCommandEnvelope {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("Plugin expectedRevision must be a non-negative safe integer");
  const actor = safeText(input.actor, "Plugin actor", 256);
  return {
    protocol: PLUGIN_COMMAND_PROTOCOL,
    version: PLUGIN_VERSION,
    commandId: uuid(input.commandId, "Plugin commandId"),
    expectedRevision: input.expectedRevision,
    actor,
    intent: normalizeIntent(input.intent),
  };
}

export function parsePluginCommandOutboxRecord(value: unknown): PluginCommandOutboxRecord {
  const stored = record(value, "Plugin command outbox record");
  exact(stored, ["commandId", "envelope", "state", "createdAt", "updatedAt", "lastError"], "Plugin command outbox record");
  const envelope = record(stored.envelope, "Plugin command envelope");
  exact(envelope, ["protocol", "version", "commandId", "expectedRevision", "actor", "intent"], "Plugin command envelope");
  if (envelope.protocol !== PLUGIN_COMMAND_PROTOCOL || envelope.version !== PLUGIN_VERSION || !Number.isSafeInteger(envelope.expectedRevision) || Number(envelope.expectedRevision) < 0) throw new Error("Plugin command envelope protocol or revision is invalid");
  const rawCommandId = safeText(envelope.commandId, "Plugin commandId", 64);
  const rawActor = safeText(envelope.actor, "Plugin actor", 256);
  const parsedEnvelope = createPluginRegistryCommandEnvelope({ commandId: rawCommandId, expectedRevision: Number(envelope.expectedRevision), actor: rawActor, intent: envelope.intent as PluginRegistryCommandIntent });
  if (rawCommandId !== parsedEnvelope.commandId || rawActor !== envelope.actor || JSON.stringify(parsedEnvelope.intent) !== JSON.stringify(envelope.intent)) throw new Error("Plugin outbox envelope is not in canonical dispatch form");
  const commandId = safeText(stored.commandId, "Plugin outbox commandId", 64);
  if (commandId !== parsedEnvelope.commandId) throw new Error("Plugin outbox identity does not match its envelope");
  if (stored.state !== "prepared" && stored.state !== "dispatching" && stored.state !== "uncertain") throw new Error("Plugin outbox state is invalid");
  if (!Number.isSafeInteger(stored.createdAt) || Number(stored.createdAt) < 0 || !Number.isSafeInteger(stored.updatedAt) || Number(stored.updatedAt) < Number(stored.createdAt)) throw new Error("Plugin outbox timestamps are invalid");
  const lastError = stored.lastError === undefined ? undefined : safeText(stored.lastError, "Plugin outbox last error");
  return { commandId, envelope: parsedEnvelope, state: stored.state, createdAt: Number(stored.createdAt), updatedAt: Number(stored.updatedAt), ...(lastError ? { lastError } : {}) };
}

export async function listUncertainPluginCommands(): Promise<PluginCommandOutboxRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [values] = await Promise.all([requestResult(transaction.objectStore(OUTBOX_STORE).getAll() as IDBRequest<unknown[]>), completed]);
  return values.map(parsePluginCommandOutboxRecord).sort((left, right) => left.createdAt - right.createdAt);
}

async function createPluginRegistryCommand(input: { commandId?: string; expectedRevision: number; intent: PluginRegistryCommandIntent }): Promise<PluginRegistryCommandEnvelope> {
  return createPluginRegistryCommandEnvelope({ commandId: input.commandId ?? createTaskCommandUuid(), expectedRevision: input.expectedRevision, actor: await getTaskCommandActor(), intent: input.intent });
}

async function responseBody(response: Response): Promise<unknown> {
  try { return await response.json() as unknown; } catch { return undefined; }
}

async function dispatchRecord(value: PluginCommandOutboxRecord): Promise<PluginRegistryCommandResult & { status: "applied" }> {
  let dispatching = await updateOutbox(value, { state: "dispatching", updatedAt: Date.now(), lastError: undefined });
  let response: Response;
  try {
    response = await fetch("/api/plugins/commands", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(dispatching.envelope) });
  } catch (error) {
    dispatching = await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: (error as Error).message });
    throw new PluginCommandClientError("uncertain", "Plugin mutation dispatch began, but no authoritative receipt was received.", { commandId: dispatching.commandId, cause: error });
  }
  const body = await responseBody(response);
  let receipt: PluginRegistryCommandResult;
  try {
    receipt = parsePluginRegistryCommandResult(body, dispatching.commandId, dispatching.envelope.intent.type);
  } catch (error) {
    await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: `HTTP ${response.status}: ${(error as Error).message}` });
    throw new PluginCommandClientError("uncertain", `The plugin server returned HTTP ${response.status} without a valid authoritative receipt. The original command remains locked for exact-ID replay.`, { commandId: dispatching.commandId, cause: error });
  }
  await settle(dispatching, receipt);
  if (receipt.status === "rejected") {
    throw new PluginCommandClientError(receipt.error?.code === "plugin_revision_conflict" ? "revision-conflict" : "rejected", receipt.error?.message ?? "Plugin mutation rejected.", { commandId: receipt.commandId, receipt });
  }
  return { ...receipt, status: "applied" };
}

export async function dispatchPluginRegistryCommand(input: { expectedRevision: number; intent: PluginRegistryCommandIntent }): Promise<PluginRegistryCommandResult & { status: "applied" }> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new PluginCommandClientError("known-offline", "The browser is offline; the plugin mutation was not sent.");
  let envelope: PluginRegistryCommandEnvelope;
  try { envelope = await createPluginRegistryCommand(input); }
  catch (error) { throw new PluginCommandClientError("storage", "The plugin mutation could not be prepared safely.", { cause: error }); }
  const now = Date.now();
  const outbox: PluginCommandOutboxRecord = { commandId: envelope.commandId, envelope, state: "prepared", createdAt: now, updatedAt: now };
  try { await putOutbox(outbox); }
  catch (error) { throw new PluginCommandClientError("storage", "The plugin mutation was not sent because its durable journal record failed.", { commandId: envelope.commandId, cause: error }); }
  return dispatchRecord(outbox);
}

export async function reconcilePluginRegistryCommand(commandId: string): Promise<PluginRegistryCommandResult & { status: "applied" }> {
  const outbox = await getOutbox(commandId);
  if (!outbox) throw new PluginCommandClientError("rejected", "The original plugin command is no longer in the uncertain outbox.", { commandId });
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new PluginCommandClientError("known-offline", "The browser is offline; the original plugin command remains locked.", { commandId });
  return dispatchRecord(outbox);
}
