import type { ExtensionSelection, McpSelection, PluginSelection, TaskPermissionMode } from "./types";
import type { StagedExtension } from "./extensions";
import type { ComposerReference } from "./references";

const DATABASE_NAME = "spaghedag-composer-drafts";
const DATABASE_VERSION = 1;
const STORE_NAME = "drafts";

interface ComposerDraftCommandLockBase {
  commandId: string;
  taskId: string;
  createdAt: number;
}

export type ComposerDraftCommandLock =
  | (ComposerDraftCommandLockBase & { intentType: "prompt.enqueue" | "task.start" })
  | (ComposerDraftCommandLockBase & {
      intentType: "turn.steer";
      turnId: string;
      nodeId: string;
    });

export type ComposerDelivery =
  | { mode: "queue"; steerTarget?: { turnId: string; nodeId: string } }
  | { mode: "steer"; turnId: string; nodeId: string };

export interface ComposerDraftState {
  text: string;
  references: ComposerReference[];
  extensions: StagedExtension[];
  implicitPolicy: ExtensionSelection["implicit"];
  mcpSelection: McpSelection;
  pluginSelection: PluginSelection;
  delivery: ComposerDelivery;
  permissionMode?: TaskPermissionMode;
  postureId?: string;
  lock?: ComposerDraftCommandLock;
}

export interface ComposerDraftRecord extends ComposerDraftState {
  key: string;
  version: 1;
  updatedAt: number;
}

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; composer drafts cannot be persisted safely"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open composer draft storage"));
    request.onblocked = () => reject(new Error("Composer draft storage upgrade is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Composer draft storage request failed"));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Composer draft transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Composer draft transaction aborted"));
  });
}

function normalizedReference(reference: ComposerReference): ComposerReference {
  const copy = { ...reference };
  delete copy.retryFile;
  if (copy.state === "uploading") {
    copy.state = "error";
    copy.uncertain = false;
    copy.error = "Attach this local file again; its unfinished upload did not survive the page session.";
  }
  return copy;
}

export function prepareComposerDraftState(state: ComposerDraftState): ComposerDraftState {
  const mcpSelection = state.mcpSelection ?? { mode: "enabled" as const };
  const pluginSelection = state.pluginSelection ?? { mode: "none" as const };
  const delivery = state.delivery?.mode === "steer" && state.delivery.turnId && state.delivery.nodeId
    ? { mode: "steer" as const, turnId: state.delivery.turnId, nodeId: state.delivery.nodeId }
    : state.delivery?.mode === "queue" && state.delivery.steerTarget?.turnId && state.delivery.steerTarget.nodeId
      ? { mode: "queue" as const, steerTarget: { ...state.delivery.steerTarget } }
      : { mode: "queue" as const };
  return {
    text: state.text,
    references: state.references.map(normalizedReference),
    extensions: state.extensions.map((extension) => ({ ...extension })),
    implicitPolicy: state.implicitPolicy,
    mcpSelection: {
      ...mcpSelection,
      ...(mcpSelection.serverIds ? { serverIds: [...mcpSelection.serverIds] } : {}),
    },
    pluginSelection: {
      ...pluginSelection,
      ...(pluginSelection.mode === "explicit" ? { pluginIds: [...pluginSelection.pluginIds] } : {}),
    },
    delivery,
    ...(state.permissionMode ? { permissionMode: state.permissionMode } : {}),
    ...(state.postureId ? { postureId: state.postureId } : {}),
    ...(state.lock ? { lock: { ...state.lock } } : {}),
  };
}

export function emptyComposerDraftState(): ComposerDraftState {
  return { text: "", references: [], extensions: [], implicitPolicy: "allow", mcpSelection: { mode: "enabled" }, pluginSelection: { mode: "none" }, delivery: { mode: "queue" } };
}

export function taskDraftKey(taskId: string): string {
  return `task:${taskId}`;
}

export function freshDraftKey(projectId?: string, cwd?: string): string {
  if (projectId?.trim()) return `fresh:project:${projectId.trim()}`;
  if (cwd?.trim()) return `fresh:workspace:${cwd.trim()}`;
  return "fresh:unbound";
}

export function createComposerDraftRecord(
  key: string,
  state: ComposerDraftState,
  updatedAt = Date.now(),
): ComposerDraftRecord {
  if (!key.trim()) throw new Error("Composer draft key must not be empty");
  return {
    key,
    version: 1,
    updatedAt,
    ...prepareComposerDraftState(state),
  };
}

export async function putComposerDraft(key: string, state: ComposerDraftState): Promise<ComposerDraftRecord> {
  const database = await openDatabase();
  const record = createComposerDraftRecord(key, state);
  const transaction = database.transaction(STORE_NAME, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(STORE_NAME).put(record);
  await completed;
  return record;
}

export async function getComposerDraft(key: string): Promise<ComposerDraftRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE_NAME, "readonly");
  const completed = transactionComplete(transaction);
  const [value] = await Promise.all([
    requestResult(
      transaction.objectStore(STORE_NAME).get(key) as IDBRequest<ComposerDraftRecord | undefined>,
    ),
    completed,
  ]);
  if (!value || value.version !== 1 || value.key !== key) return undefined;
  return createComposerDraftRecord(key, value, value.updatedAt);
}

export async function deleteComposerDraft(key: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE_NAME, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(STORE_NAME).delete(key);
  await completed;
}

export async function settleComposerDraftLock(
  key: string,
  commandId: string,
  outcome: "applied" | "rejected",
): Promise<ComposerDraftRecord | undefined> {
  const current = await getComposerDraft(key);
  if (!current || current.lock?.commandId !== commandId) return current;
  if (outcome === "applied") {
    await deleteComposerDraft(key);
    return undefined;
  }
  const next: ComposerDraftState = { ...current };
  delete next.lock;
  return putComposerDraft(key, next);
}

export function settleComposerSteerDraftState(
  state: ComposerDraftState,
  commandId: string,
  outcome: "applied" | "rejected",
): ComposerDraftState {
  if (state.lock?.commandId !== commandId || state.lock.intentType !== "turn.steer") return prepareComposerDraftState(state);
  const next: ComposerDraftState = {
    ...prepareComposerDraftState(state),
    text: outcome === "applied" ? "" : state.text,
  };
  delete next.lock;
  return next;
}

/**
 * A same-turn steer consumes only its raw text. Context references and
 * extension policy belong to the queued-turn draft and were never part of the
 * steer envelope, so an applied receipt must preserve them in the same task
 * scope. A definitive rejection only removes the exact-command lock.
 */
export async function settleComposerSteerDraftLock(
  key: string,
  commandId: string,
  outcome: "applied" | "rejected",
): Promise<ComposerDraftRecord | undefined> {
  const current = await getComposerDraft(key);
  if (!current || current.lock?.commandId !== commandId || current.lock.intentType !== "turn.steer") return current;
  return putComposerDraft(key, settleComposerSteerDraftState(current, commandId, outcome));
}

/**
 * A task.start lock belongs to the fresh project/workspace draft that produced
 * it, not the newly created task. Reconcile by exact command identity without
 * touching whichever task draft the operator has since selected.
 */
export async function settleComposerDraftLockByCommand(
  commandId: string,
  outcome: "applied" | "rejected",
): Promise<{ key: string; record?: ComposerDraftRecord } | undefined> {
  const database = await openDatabase();
  const read = database.transaction(STORE_NAME, "readonly");
  const readComplete = transactionComplete(read);
  const [values] = await Promise.all([
    requestResult(read.objectStore(STORE_NAME).getAll() as IDBRequest<ComposerDraftRecord[]>),
    readComplete,
  ]);
  const matches = values.filter((value) => value?.version === 1 && value.lock?.commandId === commandId);
  if (matches.length > 1) throw new Error("Composer draft command identity is duplicated across draft scopes");
  const current = matches[0];
  if (!current) return undefined;
  if (outcome === "applied") {
    await deleteComposerDraft(current.key);
    return { key: current.key };
  }
  const unlocked: ComposerDraftState = prepareComposerDraftState(current);
  delete unlocked.lock;
  return { key: current.key, record: await putComposerDraft(current.key, unlocked) };
}
