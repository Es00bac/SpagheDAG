import {
  AGENT_PROFILE_COMMAND_PROTOCOL,
  AGENT_PROFILE_VERSION,
  parseAgentProfileRegistryCommandResult,
  parseAgentProfileRegistryIntent,
} from "./agentProfiles";
import { createTaskCommandUuid, getTaskCommandActor } from "./taskCommands";
import type {
  AgentProfileLimits,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandIntent,
  AgentProfileRegistryCommandResult,
} from "./types";

const DATABASE_NAME = "spaghedag-agent-profile-commands";
const DATABASE_VERSION = 1;
const OUTBOX_STORE = "outbox";
const RECEIPT_STORE = "receipts";
const META_STORE = "meta";
const GLOBAL_LOCK_KEY = "agent-profile-mutation";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNSAFE_SINGLE_LINE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

export type AgentProfileCommandOutboxState = "prepared" | "dispatching" | "uncertain";

export interface AgentProfileCommandOutboxRecord {
  commandId: string;
  envelope: AgentProfileRegistryCommandEnvelope;
  state: AgentProfileCommandOutboxState;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

interface AgentProfileCommandReceiptRecord {
  commandId: string;
  envelope: AgentProfileRegistryCommandEnvelope;
  receipt: AgentProfileRegistryCommandResult;
  createdAt: number;
  completedAt: number;
}

interface LockRecord {
  key: typeof GLOBAL_LOCK_KEY;
  commandId: string;
  createdAt: number;
}

export type AgentProfileCommandFailureKind = "known-offline" | "global-lock" | "uncertain" | "rejected" | "revision-conflict" | "storage";

export class AgentProfileCommandClientError extends Error {
  constructor(
    readonly kind: AgentProfileCommandFailureKind,
    message: string,
    readonly details: { commandId?: string; receipt?: AgentProfileRegistryCommandResult; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "AgentProfileCommandClientError";
    if (details.cause !== undefined) (this as Error & { cause?: unknown }).cause = details.cause;
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(row: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(row).find((key) => !keys.includes(key));
  if (extra) throw new Error(`${label} contains unsupported field ${extra}`);
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new Error(`${label} must be a canonical lowercase UUID`);
  return value;
}

function actor(value: unknown): string {
  if (typeof value !== "string" || !value || UNSAFE_SINGLE_LINE.test(value) || new TextEncoder().encode(value).byteLength > 256) throw new Error("Agent profile actor must be 1..256 safe single-line bytes");
  return value;
}

function safeError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)) throw new Error("Agent profile outbox error text is invalid");
  return value.slice(0, 8_192);
}

export function createAgentProfileRegistryCommandEnvelope(input: {
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: AgentProfileRegistryCommandIntent;
  limits?: AgentProfileLimits;
}): AgentProfileRegistryCommandEnvelope {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("Agent profile expectedRevision must be a non-negative safe integer");
  return {
    protocol: AGENT_PROFILE_COMMAND_PROTOCOL,
    version: AGENT_PROFILE_VERSION,
    commandId: uuid(input.commandId, "Agent profile commandId"),
    expectedRevision: input.expectedRevision,
    actor: actor(input.actor),
    intent: parseAgentProfileRegistryIntent(input.intent, input.limits),
  };
}

export function parseAgentProfileCommandOutboxRecord(value: unknown): AgentProfileCommandOutboxRecord {
  const row = record(value, "Agent profile command outbox record");
  exact(row, ["commandId", "envelope", "state", "createdAt", "updatedAt", "lastError"], "Agent profile command outbox record");
  const envelopeRow = record(row.envelope, "Agent profile command envelope");
  exact(envelopeRow, ["protocol", "version", "commandId", "expectedRevision", "actor", "intent"], "Agent profile command envelope");
  if (envelopeRow.protocol !== AGENT_PROFILE_COMMAND_PROTOCOL || envelopeRow.version !== AGENT_PROFILE_VERSION) throw new Error("Agent profile command envelope protocol is invalid");
  const envelope = createAgentProfileRegistryCommandEnvelope({
    commandId: uuid(envelopeRow.commandId, "Agent profile commandId"),
    expectedRevision: Number(envelopeRow.expectedRevision),
    actor: actor(envelopeRow.actor),
    intent: envelopeRow.intent as AgentProfileRegistryCommandIntent,
  });
  if (JSON.stringify(envelope.intent) !== JSON.stringify(envelopeRow.intent)) throw new Error("Agent profile outbox intent is not canonical");
  const commandId = uuid(row.commandId, "Agent profile outbox commandId");
  if (commandId !== envelope.commandId) throw new Error("Agent profile outbox identity does not match its envelope");
  if (row.state !== "prepared" && row.state !== "dispatching" && row.state !== "uncertain") throw new Error("Agent profile outbox state is invalid");
  if (!Number.isSafeInteger(row.createdAt) || Number(row.createdAt) < 0 || !Number.isSafeInteger(row.updatedAt) || Number(row.updatedAt) < Number(row.createdAt)) throw new Error("Agent profile outbox timestamps are invalid");
  const lastError = safeError(row.lastError);
  return { commandId, envelope, state: row.state, createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), ...(lastError ? { lastError } : {}) };
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; agent profile mutations cannot be journaled safely"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(OUTBOX_STORE)) request.result.createObjectStore(OUTBOX_STORE, { keyPath: "commandId" });
      if (!request.result.objectStoreNames.contains(RECEIPT_STORE)) request.result.createObjectStore(RECEIPT_STORE, { keyPath: "commandId" });
      if (!request.result.objectStoreNames.contains(META_STORE)) request.result.createObjectStore(META_STORE, { keyPath: "key" });
    };
    request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
    request.onerror = () => reject(request.error ?? new Error("Could not open the agent profile command journal"));
    request.onblocked = () => reject(new Error("The agent profile command journal is blocked by another tab"));
  }).catch((error) => { databasePromise = undefined; throw error; });
  return databasePromise;
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Agent profile command journal transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Agent profile command journal transaction aborted"));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Agent profile command journal request failed"));
  });
}

async function claimGlobalOutbox(outbox: AgentProfileCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction([OUTBOX_STORE, META_STORE], "readwrite");
  const completed = transactionComplete(transaction);
  const lockStore = transaction.objectStore(META_STORE);
  const existing = await requestResult(lockStore.get(GLOBAL_LOCK_KEY) as IDBRequest<LockRecord | undefined>);
  if (existing && existing.commandId !== outbox.commandId) {
    transaction.abort();
    try { await completed; } catch { /* expected abort */ }
    throw new AgentProfileCommandClientError("global-lock", `Agent profile mutation ${existing.commandId} still requires exact receipt reconciliation.`, { commandId: existing.commandId });
  }
  transaction.objectStore(OUTBOX_STORE).put(outbox);
  lockStore.put({ key: GLOBAL_LOCK_KEY, commandId: outbox.commandId, createdAt: outbox.createdAt } satisfies LockRecord);
  await completed;
}

async function putOutbox(outbox: AgentProfileCommandOutboxRecord): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(OUTBOX_STORE).put(outbox);
  await completed;
}

async function getOutbox(commandId: string): Promise<AgentProfileCommandOutboxRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [value] = await Promise.all([requestResult(transaction.objectStore(OUTBOX_STORE).get(commandId) as IDBRequest<unknown>), completed]);
  return value === undefined ? undefined : parseAgentProfileCommandOutboxRecord(value);
}

async function updateOutbox(outbox: AgentProfileCommandOutboxRecord, patch: Partial<Pick<AgentProfileCommandOutboxRecord, "state" | "updatedAt" | "lastError">>): Promise<AgentProfileCommandOutboxRecord> {
  const next = { ...outbox, ...patch };
  await putOutbox(next);
  return next;
}

async function settle(outbox: AgentProfileCommandOutboxRecord, receipt: AgentProfileRegistryCommandResult): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction([OUTBOX_STORE, RECEIPT_STORE, META_STORE], "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(RECEIPT_STORE).put({ commandId: outbox.commandId, envelope: outbox.envelope, receipt, createdAt: outbox.createdAt, completedAt: Date.now() } satisfies AgentProfileCommandReceiptRecord);
  transaction.objectStore(OUTBOX_STORE).delete(outbox.commandId);
  const lockStore = transaction.objectStore(META_STORE);
  const existing = await requestResult(lockStore.get(GLOBAL_LOCK_KEY) as IDBRequest<LockRecord | undefined>);
  if (existing?.commandId === outbox.commandId) lockStore.delete(GLOBAL_LOCK_KEY);
  await completed;
}

export async function listUncertainAgentProfileCommands(): Promise<AgentProfileCommandOutboxRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const [values] = await Promise.all([requestResult(transaction.objectStore(OUTBOX_STORE).getAll() as IDBRequest<unknown[]>), completed]);
  return values.map(parseAgentProfileCommandOutboxRecord).sort((left, right) => left.createdAt - right.createdAt);
}

async function responseBody(response: Response): Promise<unknown> {
  try { return await response.json() as unknown; } catch { return undefined; }
}

function receiptFailure(receipt: AgentProfileRegistryCommandResult, responseStatus: number): AgentProfileCommandClientError {
  const conflict = responseStatus === 409 || /(?:revision|stale|conflict)/i.test(receipt.error?.code ?? "");
  return new AgentProfileCommandClientError(conflict ? "revision-conflict" : "rejected", receipt.error?.message ?? "Agent profile mutation was rejected.", { commandId: receipt.commandId, receipt });
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  const row = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(row).sort().map((key) => [key, canonical(row[key])]));
}

function sameDefinition(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

/** Bind a parsed terminal receipt back to the exact durable envelope before
 * removing its global lock. A contradiction is ambiguous evidence, not a
 * successful mutation and never permission to submit a replacement command. */
export function assertAgentProfileRegistryReceiptMatchesEnvelope(
  envelope: AgentProfileRegistryCommandEnvelope,
  receipt: AgentProfileRegistryCommandResult,
): void {
  if (receipt.commandId !== envelope.commandId || receipt.intentType !== envelope.intent.type) throw new Error("Agent profile receipt identifies a different persisted command");
  if (receipt.status !== "applied") return;
  if (receipt.revisionBefore !== envelope.expectedRevision || receipt.revisionAfter !== envelope.expectedRevision + 1) throw new Error("Agent profile applied receipt contradicts the persisted registry revision");
  const intent = envelope.intent;
  if (intent.type === "agent-profile.delete") {
    if (receipt.result?.deletedProfileId !== intent.profileId) throw new Error("Agent profile delete receipt identifies a different profile");
    return;
  }
  const entry = receipt.result?.entry;
  if (!entry) throw new Error("Agent profile applied receipt omits the exact profile entry");
  if (intent.type === "agent-profile.create") {
    if (entry.sourceType !== "native" || entry.scope !== intent.scope || entry.projectId !== intent.projectId || entry.enabled !== intent.enabled || !sameDefinition(entry.revision.definition, intent.definition)) throw new Error("Agent profile create receipt contradicts the exact persisted definition, scope, or enabled state");
    return;
  }
  if (entry.profileId !== intent.profileId) throw new Error("Agent profile receipt identifies a different profile");
  if (intent.type === "agent-profile.update" && !sameDefinition(entry.revision.definition, intent.definition)) throw new Error("Agent profile update receipt contradicts the exact persisted definition");
  if (intent.type === "agent-profile.set-enabled" && (entry.currentRevisionId !== intent.expectedProfileRevisionId || entry.enabled !== intent.enabled)) throw new Error("Agent profile enablement receipt contradicts the exact persisted revision or state");
}

async function dispatchRecord(outbox: AgentProfileCommandOutboxRecord): Promise<AgentProfileRegistryCommandResult & { status: "applied" }> {
  let dispatching = await updateOutbox(outbox, { state: "dispatching", updatedAt: Date.now(), lastError: undefined });
  let response: Response;
  try {
    response = await fetch("/api/agent-profiles/commands", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(dispatching.envelope) });
  } catch (error) {
    dispatching = await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: (error as Error).message });
    throw new AgentProfileCommandClientError("uncertain", "Agent profile dispatch began, but no authoritative receipt was received.", { commandId: dispatching.commandId, cause: error });
  }
  const body = await responseBody(response);
  let receipt: AgentProfileRegistryCommandResult;
  try {
    receipt = parseAgentProfileRegistryCommandResult(body, dispatching.commandId, dispatching.envelope.intent.type);
    assertAgentProfileRegistryReceiptMatchesEnvelope(dispatching.envelope, receipt);
  }
  catch (error) {
    await updateOutbox(dispatching, { state: "uncertain", updatedAt: Date.now(), lastError: `HTTP ${response.status}: ${(error as Error).message}` });
    throw new AgentProfileCommandClientError("uncertain", `The server returned HTTP ${response.status} without a valid profile receipt. The exact command remains locked.`, { commandId: dispatching.commandId, cause: error });
  }
  await settle(dispatching, receipt);
  if (receipt.status === "rejected") throw receiptFailure(receipt, response.status);
  return { ...receipt, status: "applied" };
}

export async function dispatchAgentProfileRegistryCommand(input: { expectedRevision: number; intent: AgentProfileRegistryCommandIntent; limits?: AgentProfileLimits }): Promise<AgentProfileRegistryCommandResult & { status: "applied" }> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new AgentProfileCommandClientError("known-offline", "The browser is offline; the agent profile mutation was not sent.");
  const commandId = createTaskCommandUuid();
  let envelope: AgentProfileRegistryCommandEnvelope;
  try { envelope = createAgentProfileRegistryCommandEnvelope({ commandId, expectedRevision: input.expectedRevision, actor: await getTaskCommandActor(), intent: input.intent, limits: input.limits }); }
  catch (error) { throw new AgentProfileCommandClientError("storage", "The agent profile mutation could not be prepared safely.", { commandId, cause: error }); }
  const now = Date.now();
  const outbox: AgentProfileCommandOutboxRecord = { commandId, envelope, state: "prepared", createdAt: now, updatedAt: now };
  try { await claimGlobalOutbox(outbox); }
  catch (error) {
    if (error instanceof AgentProfileCommandClientError) throw error;
    throw new AgentProfileCommandClientError("storage", "The agent profile mutation was not sent because its exact global lock could not be persisted.", { commandId, cause: error });
  }
  return dispatchRecord(outbox);
}

export async function reconcileAgentProfileRegistryCommand(commandId: string): Promise<AgentProfileRegistryCommandResult & { status: "applied" }> {
  const canonicalId = uuid(commandId, "Agent profile reconciliation commandId");
  const outbox = await getOutbox(canonicalId);
  if (!outbox) throw new AgentProfileCommandClientError("rejected", "The original agent profile command is no longer in the uncertain outbox.", { commandId: canonicalId });
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new AgentProfileCommandClientError("known-offline", "The browser is offline; the exact agent profile command remains locked.", { commandId: canonicalId });
  let response: Response;
  try { response = await fetch(`/api/agent-profiles/commands/${encodeURIComponent(canonicalId)}`); }
  catch (error) { throw new AgentProfileCommandClientError("uncertain", "The agent profile receipt could not be checked; the exact command remains locked.", { commandId: canonicalId, cause: error }); }
  if (response.status === 404) {
    await updateOutbox(outbox, { state: "uncertain", updatedAt: Date.now(), lastError: "Receipt not found yet" });
    throw new AgentProfileCommandClientError("uncertain", "No authoritative receipt exists yet. The exact profile command and draft remain locked; it was not resent.", { commandId: canonicalId });
  }
  const body = await responseBody(response);
  let receipt: AgentProfileRegistryCommandResult;
  try {
    receipt = parseAgentProfileRegistryCommandResult(body, canonicalId, outbox.envelope.intent.type);
    assertAgentProfileRegistryReceiptMatchesEnvelope(outbox.envelope, receipt);
  }
  catch (error) {
    await updateOutbox(outbox, { state: "uncertain", updatedAt: Date.now(), lastError: `HTTP ${response.status}: ${(error as Error).message}` });
    throw new AgentProfileCommandClientError("uncertain", "The profile receipt lookup was malformed; the exact command remains locked.", { commandId: canonicalId, cause: error });
  }
  await settle(outbox, receipt);
  if (receipt.status === "rejected") throw receiptFailure(receipt, response.status);
  return { ...receipt, status: "applied" };
}
