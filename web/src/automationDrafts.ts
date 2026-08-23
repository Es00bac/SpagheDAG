import type {
  AutomationCommandIntent,
  AutomationReferenceInput,
  AutomationTargetInput,
  ExtensionSelection,
  McpSelection,
  PluginSelection,
} from "./types";

const DATABASE_NAME = "spaghedag-automation-drafts";
const DATABASE_VERSION = 1;
const STORE_NAME = "drafts";

export interface AutomationDraftLock {
  commandId: string;
  automationId: string;
  intentType: Extract<AutomationCommandIntent["type"], "automation.create" | "automation.update">;
  expectedRevision: number;
}

export interface AutomationEditorDraft {
  name: string;
  scheduleKind: "at" | "cron";
  atLocal: string;
  cronExpression: string;
  timezone: string;
  targetKind: "fresh_task" | "existing_task";
  projectId: string;
  graphId: string;
  existingTaskId: string;
  nodeId: string;
  prompt: string;
  workspaceMode: "isolated_git_worktree" | "shared_read_only";
  misfireMode: "skip" | "fire_once" | "catch_up";
  graceMs: string;
  maxOccurrences: string;
  maxActive: string;
  overlap: "skip" | "queue" | "coalesce_latest";
  maxPending: string;
  notifyOn: Array<"success" | "failure" | "needs_attention" | "skipped">;
  references: AutomationReferenceInput[];
  extensions?: ExtensionSelection;
  mcp?: McpSelection;
  plugins?: PluginSelection;
  lock?: AutomationDraftLock;
}

export interface AutomationDraftRecord extends AutomationEditorDraft {
  key: string;
  version: 1;
  updatedAt: number;
}

export const EMPTY_AUTOMATION_DRAFT: AutomationEditorDraft = {
  name: "",
  scheduleKind: "cron",
  atLocal: "",
  cronExpression: "0 9 * * 1-5",
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  targetKind: "fresh_task",
  projectId: "",
  graphId: "",
  existingTaskId: "",
  nodeId: "",
  prompt: "",
  workspaceMode: "shared_read_only",
  misfireMode: "fire_once",
  graceMs: "3600000",
  maxOccurrences: "3",
  maxActive: "1",
  overlap: "coalesce_latest",
  maxPending: "1",
  notifyOn: ["failure", "needs_attention", "skipped"],
  references: [],
};

let databasePromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable; automation drafts cannot be persisted safely"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open automation draft storage"));
    request.onblocked = () => reject(new Error("Automation draft storage is blocked by another tab"));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Automation draft transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Automation draft transaction aborted"));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Automation draft request failed"));
  });
}

function copySelection<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : structuredClone(value);
}

export function prepareAutomationDraft(value: Partial<AutomationEditorDraft> | undefined): AutomationEditorDraft {
  const source = value ?? {};
  return {
    ...EMPTY_AUTOMATION_DRAFT,
    ...source,
    notifyOn: [...(source.notifyOn ?? EMPTY_AUTOMATION_DRAFT.notifyOn)],
    references: structuredClone(source.references ?? []),
    ...(source.extensions ? { extensions: copySelection(source.extensions) } : {}),
    ...(source.mcp ? { mcp: copySelection(source.mcp) } : {}),
    ...(source.plugins ? { plugins: copySelection(source.plugins) } : {}),
    ...(source.lock ? { lock: { ...source.lock } } : {}),
  };
}

export function newAutomationDraftKey(projectId?: string): string {
  return `new:${projectId?.trim() ? `project:${projectId.trim()}` : "unbound"}`;
}

export function automationDraftKey(automationId: string): string {
  if (!automationId.trim()) throw new Error("Automation draft identity must not be empty");
  return `automation:${automationId.trim()}`;
}

export function createAutomationDraftRecord(key: string, state: AutomationEditorDraft, updatedAt = Date.now()): AutomationDraftRecord {
  if (!key.trim()) throw new Error("Automation draft key must not be empty");
  return { key, version: 1, updatedAt, ...prepareAutomationDraft(state) };
}

export async function putAutomationDraft(key: string, state: AutomationEditorDraft): Promise<AutomationDraftRecord> {
  const database = await openDatabase();
  const record = createAutomationDraftRecord(key, state);
  const transaction = database.transaction(STORE_NAME, "readwrite");
  const done = complete(transaction);
  transaction.objectStore(STORE_NAME).put(record);
  await done;
  return record;
}

export async function getAutomationDraft(key: string): Promise<AutomationDraftRecord | undefined> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE_NAME, "readonly");
  const done = complete(transaction);
  const [value] = await Promise.all([result(transaction.objectStore(STORE_NAME).get(key) as IDBRequest<AutomationDraftRecord | undefined>), done]);
  if (!value || value.version !== 1 || value.key !== key) return undefined;
  return createAutomationDraftRecord(key, value, value.updatedAt);
}

export async function deleteAutomationDraft(key: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE_NAME, "readwrite");
  const done = complete(transaction);
  transaction.objectStore(STORE_NAME).delete(key);
  await done;
}

export async function listAutomationDrafts(): Promise<AutomationDraftRecord[]> {
  const database = await openDatabase();
  const transaction = database.transaction(STORE_NAME, "readonly");
  const done = complete(transaction);
  const [values] = await Promise.all([result(transaction.objectStore(STORE_NAME).getAll() as IDBRequest<AutomationDraftRecord[]>), done]);
  return values.filter((value) => value?.version === 1 && typeof value.key === "string").map((value) => createAutomationDraftRecord(value.key, value, value.updatedAt));
}

export async function settleAutomationDraftLockByCommand(
  commandId: string,
  outcome: "applied" | "rejected",
): Promise<{ key: string; record?: AutomationDraftRecord } | undefined> {
  const drafts = await listAutomationDrafts();
  const matches = drafts.filter((draft) => draft.lock?.commandId === commandId);
  if (matches.length > 1) throw new Error("Automation draft command identity appears in multiple scopes");
  const current = matches[0];
  if (!current) return undefined;
  if (outcome === "applied") {
    await deleteAutomationDraft(current.key);
    return { key: current.key };
  }
  const next = prepareAutomationDraft(current);
  delete next.lock;
  return { key: current.key, record: await putAutomationDraft(current.key, next) };
}

export function targetSelectionsFromDraft(draft: AutomationEditorDraft): Pick<AutomationTargetInput, "references" | "extensions"> & {
  mcp?: McpSelection;
  plugins?: PluginSelection;
} {
  return {
    ...(draft.references.length ? { references: structuredClone(draft.references) as never } : {}),
    ...(draft.extensions ? { extensions: structuredClone(draft.extensions) } : {}),
    ...(draft.mcp ? { mcp: structuredClone(draft.mcp) } : {}),
    ...(draft.plugins ? { plugins: structuredClone(draft.plugins) } : {}),
  };
}
