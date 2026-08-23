import type { RunSummary, TaskReferenceInput, WorkspaceEntry, WsEvent } from "./types";

export type ReferenceState = "ready" | "uploading" | "error";

/** UI metadata is intentionally separate from the durable wire descriptor. */
export interface ComposerReference {
  id: string;
  kind: TaskReferenceInput["type"];
  label: string;
  provenance: string;
  state: ReferenceState;
  descriptor?: TaskReferenceInput;
  size?: number;
  mimeType?: string;
  error?: string;
  /** Kept in memory only so a failed upload can be retried. */
  retryFile?: File;
  /** Stable idempotency key for upload reconciliation; never contains bytes. */
  uploadId?: string;
  uncertain?: boolean;
}

export interface ReferenceTrigger {
  start: number;
  end: number;
  query: string;
}

export type ReferenceSuggestion = Omit<ComposerReference, "state"> & {
  state?: "ready";
  keywords?: string;
  action?: "upload" | "browse_task";
  actionTaskId?: string;
};

export function findReferenceTrigger(value: string, caret: number): ReferenceTrigger | undefined {
  const prefix = value.slice(0, Math.max(0, caret));
  const match = /(^|[\s([{])@([^\s@]*)$/.exec(prefix);
  if (!match) return undefined;
  const query = match[2] ?? "";
  const start = prefix.length - query.length - 1;
  return { start, end: caret, query };
}

export function removeReferenceTrigger(value: string, trigger: ReferenceTrigger): string {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  return `${before}${after}`;
}

export function readableReferenceSize(value?: number): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function referenceKey(reference: TaskReferenceInput): string {
  switch (reference.type) {
    case "project_file":
    case "project_folder":
      return `${reference.type}:${reference.projectId ?? "bound"}:${reference.path}`;
    case "upload":
      return `${reference.type}:${reference.uploadId}`;
    case "git_diff":
      return `${reference.type}:${reference.projectId ?? "bound"}:${reference.mode}:${[...(reference.paths ?? [])].sort().join("|")}`;
    case "task_event":
      return `${reference.type}:${reference.taskId}:${reference.eventSeq ?? "all"}`;
  }
}

export function readyReferenceDescriptors(references: ComposerReference[]): TaskReferenceInput[] {
  const seen = new Set<string>();
  const result: TaskReferenceInput[] = [];
  for (const item of references) {
    if (item.state !== "ready" || !item.descriptor) continue;
    const key = referenceKey(item.descriptor);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item.descriptor);
  }
  return result;
}

export function mergeComposerReference(
  references: ComposerReference[],
  next: ComposerReference,
): ComposerReference[] {
  if (next.descriptor) {
    const key = referenceKey(next.descriptor);
    if (references.some((item) => item.descriptor && referenceKey(item.descriptor) === key)) return references;
  }
  return [...references, next];
}

export function filterReferenceSuggestions(
  suggestions: ReferenceSuggestion[],
  query: string,
  limit = 12,
): ReferenceSuggestion[] {
  const terms = query.toLocaleLowerCase().split(/[\s/]+/).filter(Boolean);
  const scored = suggestions.flatMap((suggestion, index) => {
    const haystack = `${suggestion.label} ${suggestion.provenance} ${suggestion.keywords ?? ""}`.toLocaleLowerCase();
    if (!terms.every((term) => haystack.includes(term))) return [];
    const label = suggestion.label.toLocaleLowerCase();
    const exact = query && label === query.toLocaleLowerCase() ? 0 : 1;
    const prefix = query && label.startsWith(query.toLocaleLowerCase()) ? 0 : 1;
    return [{ suggestion, score: exact * 10 + prefix * 4 + index }];
  });
  return scored.sort((left, right) => left.score - right.score).slice(0, limit).map((item) => item.suggestion);
}

export function workspaceEntrySuggestion(
  entry: WorkspaceEntry,
  projectId: string | undefined,
  provenance: string,
): ReferenceSuggestion {
  const folder = entry.type === "directory";
  const descriptor: TaskReferenceInput = folder
    ? { id: createReferenceId(), type: "project_folder", ...(projectId ? { projectId } : {}), path: entry.path, label: entry.name }
    : { id: createReferenceId(), type: "project_file", ...(projectId ? { projectId } : {}), path: entry.path, label: entry.name };
  return {
    id: referenceKey(descriptor),
    kind: descriptor.type,
    label: entry.path || entry.name,
    provenance: folder ? `${provenance} · bounded manifest` : provenance,
    descriptor,
    ...(entry.size !== undefined ? { size: entry.size } : {}),
    keywords: `${entry.name} ${entry.type}`,
  };
}

export function taskSuggestion(run: RunSummary): ReferenceSuggestion {
  const title = run.title?.trim() || run.prompt?.trim().split("\n")[0]?.slice(0, 80) || "Untitled task";
  const descriptor: TaskReferenceInput = { id: createReferenceId(), type: "task_event", taskId: run.id, label: title };
  return {
    id: referenceKey(descriptor),
    kind: descriptor.type,
    label: title,
    provenance: `Task · ${run.status ?? run.displayStatus ?? "history"}`,
    descriptor,
    keywords: `${run.id} ${run.graphName ?? ""} ${run.prompt ?? ""}`,
  };
}

export function eventSuggestion(taskId: string, event: WsEvent, eventSeq: number): ReferenceSuggestion {
  const nodeId = "nodeId" in event && typeof event.nodeId === "string" ? event.nodeId : "Runtime";
  const label = `${event.type} · ${nodeId}`;
  const descriptor: TaskReferenceInput = { id: createReferenceId(), type: "task_event", taskId, eventSeq, label };
  return {
    id: referenceKey(descriptor),
    kind: descriptor.type,
    label: `${event.type} · ${nodeId}`,
    provenance: `Current task · event ${eventSeq}`,
    descriptor,
    keywords: `${event.type} ${nodeId} ${eventSeq} ${compactEventSearchText(event)}`,
  };
}

function compactEventSearchText(event: WsEvent): string {
  try {
    return JSON.stringify(event).slice(0, 800);
  } catch {
    return "";
  }
}

export function referenceKindLabel(kind: TaskReferenceInput["type"]): string {
  switch (kind) {
    case "project_file": return "File";
    case "project_folder": return "Folder";
    case "upload": return "Upload";
    case "git_diff": return "Diff";
    case "task_event": return "Task";
  }
}

export function createReferenceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
