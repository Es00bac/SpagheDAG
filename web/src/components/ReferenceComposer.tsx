import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import * as api from "../api";
import {
  filterExtensionEntries,
  extensionStageBlockReason,
  findExtensionTrigger,
  removeExtensionTrigger,
  type ExtensionComposerTrigger,
  type StagedExtension,
} from "../extensions";
import {
  createReferenceId,
  eventSuggestion,
  filterReferenceSuggestions,
  findReferenceTrigger,
  mergeComposerReference,
  readableReferenceSize,
  referenceKindLabel,
  removeReferenceTrigger,
  taskSuggestion,
  workspaceEntrySuggestion,
  type ComposerReference,
  type ReferenceSuggestion,
  type ReferenceTrigger,
} from "../references";
import type {
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionSelection,
  RunSummary,
  TaskReferenceInput,
  UploadReferenceMetadata,
  WorkspaceEntry,
  WsEvent,
} from "../types";

const MAX_REFERENCES = 20;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const INDEX_MAX_DIRECTORIES = 120;
const INDEX_MAX_ENTRIES = 8_000;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".turbo",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
]);

interface WorkspaceIndex {
  entries: WorkspaceEntry[];
  limited: boolean;
}

const workspaceIndexes = new Map<string, { createdAt: number; value: Promise<WorkspaceIndex> }>();

async function buildWorkspaceIndex(cwd: string): Promise<WorkspaceIndex> {
  const queue = [""];
  const visited = new Set<string>();
  const entries: WorkspaceEntry[] = [];
  let limited = false;
  while (queue.length && visited.size < INDEX_MAX_DIRECTORIES && entries.length < INDEX_MAX_ENTRIES) {
    const batch = queue.splice(0, 6).filter((path) => !visited.has(path));
    batch.forEach((path) => visited.add(path));
    const results = await Promise.allSettled(batch.map((path) => api.getWorkspaceTree(cwd, path)));
    for (const result of results) {
      if (result.status === "rejected") {
        if (visited.size === batch.length && entries.length === 0) throw result.reason;
        continue;
      }
      for (const entry of result.value.entries) {
        if (entry.type !== "file" && entry.type !== "directory") continue;
        entries.push(entry);
        if (
          entry.type === "directory"
          && !SKIPPED_DIRECTORIES.has(entry.name)
          && !entry.path.split("/").some((part) => SKIPPED_DIRECTORIES.has(part))
        ) queue.push(entry.path);
        if (entries.length >= INDEX_MAX_ENTRIES) break;
      }
      if (result.value.truncated) limited = true;
    }
  }
  if (queue.length || visited.size >= INDEX_MAX_DIRECTORIES || entries.length >= INDEX_MAX_ENTRIES) limited = true;
  return { entries, limited };
}

function workspaceIndex(cwd: string): Promise<WorkspaceIndex> {
  const existing = workspaceIndexes.get(cwd);
  if (existing && Date.now() - existing.createdAt < 30_000) return existing.value;
  const pending = buildWorkspaceIndex(cwd).catch((error) => {
    workspaceIndexes.delete(cwd);
    throw error;
  });
  workspaceIndexes.set(cwd, { createdAt: Date.now(), value: pending });
  return pending;
}

function referenceIcon(kind: TaskReferenceInput["type"]): string {
  switch (kind) {
    case "project_file": return "#";
    case "project_folder": return "▱";
    case "upload": return "↑";
    case "git_diff": return "±";
    case "task_event": return "↺";
  }
}

function uploadIssue(error: unknown): string {
  const message = (error as Error).message || "Upload failed.";
  if (/404|not found/i.test(message)) {
    return "This server does not support durable reference uploads yet. The file was not attached.";
  }
  return message;
}

function uploadConfirmedMissing(error: unknown): boolean {
  return /^404\b/.test((error as Error).message.trim());
}

interface ReferenceComposerProps {
  value: string;
  onChange: (value: string) => void;
  references: ComposerReference[];
  onReferencesChange: Dispatch<SetStateAction<ComposerReference[]>>;
  disabled?: boolean;
  textOnly?: boolean;
  placeholder: string;
  cwd?: string;
  projectId?: string;
  currentTaskId?: string;
  events: WsEvent[];
  history: RunSummary[];
  controls: ReactNode;
  action: ReactNode;
  onSubmit: () => void;
  onIssue?: (message: string) => void;
  extensionCatalog?: ExtensionCatalog;
  extensionCatalogLoading?: boolean;
  extensionCatalogError?: string;
  stagedExtensions: StagedExtension[];
  onStagedExtensionsChange: Dispatch<SetStateAction<StagedExtension[]>>;
  implicitExtensions: ExtensionSelection["implicit"];
  onImplicitExtensionsChange: (policy: ExtensionSelection["implicit"]) => void;
  onStageExtension: (entry: ExtensionCatalogEntry) => void;
  onOpenExtensions: () => void;
}

type ComposerSuggestion =
  | { type: "extension"; entry: ExtensionCatalogEntry }
  | { type: "reference"; suggestion: ReferenceSuggestion };

export function ReferenceComposer({
  value,
  onChange,
  references,
  onReferencesChange,
  disabled = false,
  textOnly = false,
  placeholder,
  cwd,
  projectId,
  currentTaskId,
  events,
  history,
  controls,
  action,
  onSubmit,
  onIssue,
  extensionCatalog,
  extensionCatalogLoading = false,
  extensionCatalogError = "",
  stagedExtensions,
  onStagedExtensionsChange,
  implicitExtensions,
  onImplicitExtensionsChange,
  onStageExtension,
  onOpenExtensions,
}: ReferenceComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workspaceIndexGeneration = useRef(0);
  const browseGeneration = useRef(0);
  const [trigger, setTrigger] = useState<ReferenceTrigger>();
  const [extensionTrigger, setExtensionTrigger] = useState<ExtensionComposerTrigger>();
  const [activeIndex, setActiveIndex] = useState(0);
  const [workspaceEntries, setWorkspaceEntries] = useState<WorkspaceEntry[]>([]);
  const [workspaceIndexed, setWorkspaceIndexed] = useState(false);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [workspaceLimited, setWorkspaceLimited] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const [issue, setIssue] = useState("");
  const [dragging, setDragging] = useState(false);
  const [browsingTask, setBrowsingTask] = useState<{ id: string; label: string }>();
  const [browsedEvents, setBrowsedEvents] = useState<WsEvent[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const referenceMenuOpen = trigger !== undefined || extensionTrigger !== undefined;

  const surfaceIssue = useCallback((message: string) => {
    setIssue(message);
    onIssue?.(message);
  }, [onIssue]);

  useEffect(() => {
    setWorkspaceEntries([]);
    setWorkspaceIndexed(false);
    setWorkspaceLimited(false);
    setWorkspaceError("");
  }, [cwd]);

  useEffect(() => {
    const generation = workspaceIndexGeneration.current + 1;
    workspaceIndexGeneration.current = generation;
    if (!referenceMenuOpen || !trigger || browsingTask || !cwd || workspaceIndexed) {
      setWorkspaceLoading(false);
      return;
    }
    setWorkspaceLoading(true);
    void workspaceIndex(cwd)
      .then((index) => {
        if (workspaceIndexGeneration.current !== generation) return;
        setWorkspaceEntries(index.entries);
        setWorkspaceIndexed(true);
        setWorkspaceLimited(index.limited);
        setWorkspaceError("");
        setWorkspaceLoading(false);
      })
      .catch((error) => {
        if (workspaceIndexGeneration.current !== generation) return;
        const message = (error as Error).message;
        setWorkspaceIndexed(true);
        setWorkspaceError(message);
        surfaceIssue(`Project reference search is unavailable: ${message}`);
        setWorkspaceLoading(false);
      });
  }, [browsingTask, cwd, referenceMenuOpen, surfaceIssue, workspaceIndexed]);

  useEffect(() => {
    if (referenceMenuOpen) return;
    browseGeneration.current += 1;
    setBrowsingTask(undefined);
    setBrowsedEvents([]);
    setBrowseLoading(false);
  }, [referenceMenuOpen]);

  useEffect(() => {
    if (!textOnly) return;
    browseGeneration.current += 1;
    setTrigger(undefined);
    setExtensionTrigger(undefined);
    setBrowsingTask(undefined);
    setBrowsedEvents([]);
    setBrowseLoading(false);
    setDragging(false);
  }, [textOnly]);

  const suggestions = useMemo(() => {
    if (browsingTask) {
      const offset = Math.max(0, browsedEvents.length - 100);
      return filterReferenceSuggestions(
        browsedEvents.slice(offset).map((event, index) => eventSuggestion(browsingTask.id, event, offset + index + 1)).reverse(),
        trigger?.query ?? "",
      );
    }
    const items: ReferenceSuggestion[] = [];
    items.push({
      id: "action:upload",
      kind: "upload",
      label: "Upload a local file or image",
      provenance: "Copied into managed task storage · 10 MB max",
      action: "upload",
      keywords: "attach image local upload",
    });
    if (projectId || cwd) {
      const rootDescriptor: TaskReferenceInput = {
        id: createReferenceId(),
        type: "project_folder",
        ...(projectId ? { projectId } : {}),
        path: ".",
        label: "Project root",
      };
      items.push({
        id: "context:project-root",
        kind: rootDescriptor.type,
        label: "Project root",
        provenance: "Bound project · bounded folder manifest",
        descriptor: rootDescriptor,
        keywords: "workspace repository folder all files root",
      });
      const descriptor: TaskReferenceInput = {
        id: createReferenceId(),
        type: "git_diff",
        ...(projectId ? { projectId } : {}),
        mode: "both",
        label: "Current Git diff",
      };
      items.push({
        id: "context:git-diff",
        kind: descriptor.type,
        label: "Current Git diff",
        provenance: "Bound project · staged + working tree",
        descriptor,
        keywords: "changes patch working staged repository",
      });
    }
    for (const entry of workspaceEntries) {
      items.push(workspaceEntrySuggestion(entry, projectId, "Bound project"));
    }
    for (const run of history) {
      if (run.id === currentTaskId) continue;
      const task = taskSuggestion(run);
      items.push(task, {
        id: `action:browse-task:${run.id}`,
        kind: "task_event",
        label: `Browse events · ${task.label}`,
        provenance: "Prior task · choose one durable event",
        action: "browse_task",
        actionTaskId: run.id,
        keywords: task.keywords,
      });
    }
    if (currentTaskId) {
      const offset = Math.max(0, events.length - 60);
      items.push(...events.slice(offset).map((event, index) => eventSuggestion(currentTaskId, event, offset + index + 1)).reverse());
    }
    return filterReferenceSuggestions(items, trigger?.query ?? "");
  }, [browsedEvents, browsingTask, currentTaskId, cwd, events, history, projectId, trigger?.query, workspaceEntries]);

  const extensionSuggestions = useMemo(() => {
    if (!extensionTrigger || !extensionCatalog || browsingTask) return [];
    return filterExtensionEntries(extensionCatalog.entries, extensionTrigger.query, extensionTrigger.kind);
  }, [browsingTask, extensionCatalog, extensionTrigger]);

  const menuSuggestions = useMemo<ComposerSuggestion[]>(() => {
    const extensions = extensionSuggestions.map((entry): ComposerSuggestion => ({ type: "extension", entry }));
    if (extensionTrigger?.kind === "command") return extensions;
    return [
      ...extensions,
      ...suggestions.map((suggestion): ComposerSuggestion => ({ type: "reference", suggestion })),
    ];
  }, [extensionSuggestions, extensionTrigger?.kind, suggestions]);

  useEffect(() => setActiveIndex(0), [extensionTrigger?.query, menuSuggestions.length, trigger?.query]);

  const updateTrigger = useCallback((nextValue: string, caret?: number) => {
    if (textOnly) {
      setExtensionTrigger(undefined);
      setTrigger(undefined);
      return;
    }
    const nextCaret = caret ?? nextValue.length;
    const nextExtension = findExtensionTrigger(nextValue, nextCaret);
    setExtensionTrigger(nextExtension);
    setTrigger(nextExtension?.kind === "command" ? undefined : findReferenceTrigger(nextValue, nextCaret));
  }, [textOnly]);

  const addReference = useCallback((next: ComposerReference) => {
    if (references.length >= MAX_REFERENCES) {
      surfaceIssue(`A turn can include at most ${MAX_REFERENCES} references.`);
      return false;
    }
    const merged = mergeComposerReference(references, next);
    if (merged === references) {
      surfaceIssue("That context is already staged for this turn.");
      return false;
    }
    setIssue("");
    onReferencesChange(merged);
    return true;
  }, [onReferencesChange, references, surfaceIssue]);

  const settleUpload = useCallback((referenceId: string, metadata: UploadReferenceMetadata) => {
    onReferencesChange((current) => current.map((item) => item.id === referenceId ? {
      ...item,
      state: "ready",
      label: metadata.name,
      provenance: `Managed upload · ${metadata.sha256.slice(0, 10)}`,
      size: metadata.size,
      mimeType: metadata.mimeType,
      retryFile: undefined,
      error: undefined,
      uncertain: undefined,
      descriptor: {
        id: referenceId,
        type: "upload",
        uploadId: metadata.uploadId,
        label: metadata.name,
      },
    } : item));
  }, [onReferencesChange]);

  const reconcileUpload = useCallback(async (item: ComposerReference) => {
    if (!item.uploadId) return;
    onReferencesChange((current) => current.map((candidate) => candidate.id === item.id
      ? { ...candidate, state: "uploading", error: undefined }
      : candidate));
    try {
      settleUpload(item.id, await api.getReferenceUpload(item.uploadId));
      setIssue("");
    } catch (error) {
      const missing = uploadConfirmedMissing(error);
      const message = missing
        ? `Upload ${item.uploadId.slice(0, 8)} is not stored. You can explicitly retry the same idempotent upload ID.`
        : `Upload ${item.uploadId.slice(0, 8)} is not confirmed: ${(error as Error).message}`;
      onReferencesChange((current) => current.map((candidate) => candidate.id === item.id
        ? { ...candidate, state: "error", error: message, uncertain: !missing }
        : candidate));
      surfaceIssue(message);
    }
  }, [onReferencesChange, settleUpload, surfaceIssue]);

  const dispatchUpload = useCallback(async (item: ComposerReference) => {
    if (!item.retryFile || !item.uploadId) return;
    onReferencesChange((current) => current.map((candidate) => candidate.id === item.id
      ? { ...candidate, state: "uploading", error: undefined }
      : candidate));
    try {
      settleUpload(item.id, await api.putReferenceUpload(item.uploadId, item.retryFile));
      setIssue("");
    } catch (error) {
      if (error instanceof api.ReferenceUploadError && error.kind === "uncertain") {
        try {
          settleUpload(item.id, await api.getReferenceUpload(item.uploadId));
          return;
        } catch (reconciliationError) {
          if (uploadConfirmedMissing(reconciliationError)) {
            const message = `Upload ${item.uploadId.slice(0, 8)} is not stored. Retry will reuse the same idempotent upload ID.`;
            onReferencesChange((current) => current.map((candidate) => candidate.id === item.id
              ? { ...candidate, state: "error", error: message, uncertain: false }
              : candidate));
            surfaceIssue(message);
            return;
          }
          // A network/5xx lookup cannot prove absence. Never automatically PUT again.
        }
      }
      const message = uploadIssue(error);
      onReferencesChange((current) => current.map((candidate) => candidate.id === item.id
        ? {
            ...candidate,
            state: "error",
            error: message,
            uncertain: error instanceof api.ReferenceUploadError && error.kind === "uncertain",
          }
        : candidate));
      surfaceIssue(message);
    }
  }, [onReferencesChange, settleUpload, surfaceIssue]);

  const stageFiles = useCallback((files: File[]) => {
    if (disabled || textOnly || !files.length) return;
    let nextReferences = references;
    const staged: ComposerReference[] = [];
    for (const file of files) {
      if (nextReferences.length >= MAX_REFERENCES) {
        surfaceIssue(`Only ${MAX_REFERENCES} references can be staged on one turn.`);
        break;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        surfaceIssue(`${file.name} is ${readableReferenceSize(file.size)}; uploads are limited to 10 MB.`);
        continue;
      }
      const referenceId = createReferenceId();
      const item: ComposerReference = {
        id: referenceId,
        kind: "upload",
        label: file.name,
        provenance: file.type || "Local file",
        state: "uploading",
        size: file.size,
        mimeType: file.type || "application/octet-stream",
        retryFile: file,
        uploadId: createReferenceId(),
      };
      nextReferences = [...nextReferences, item];
      staged.push(item);
    }
    if (!staged.length) return;
    setIssue("");
    onReferencesChange(nextReferences);
    // Dispatch after the staged state is visible. Each upload owns a stable ID.
    window.setTimeout(() => staged.forEach((item) => void dispatchUpload(item)), 0);
  }, [disabled, dispatchUpload, onReferencesChange, references, surfaceIssue, textOnly]);

  const browseTaskEvents = useCallback((taskId: string, label: string) => {
    if (!trigger) return;
    const generation = browseGeneration.current + 1;
    browseGeneration.current = generation;
    const next = `${value.slice(0, trigger.start)}@${value.slice(trigger.end)}`;
    onChange(next);
    const nextTrigger = { start: trigger.start, end: trigger.start + 1, query: "" };
    setTrigger(nextTrigger);
    setBrowsingTask({ id: taskId, label });
    setBrowsedEvents([]);
    setBrowseLoading(true);
    setIssue("");
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextTrigger.end, nextTrigger.end);
    });
    void api.getRun(taskId)
      .then((record) => {
        if (browseGeneration.current !== generation) return;
        setBrowsedEvents(record.events ?? []);
        setBrowseLoading(false);
      })
      .catch((error) => {
        if (browseGeneration.current !== generation) return;
        setBrowseLoading(false);
        surfaceIssue(`Could not load prior task events: ${(error as Error).message}`);
      });
  }, [onChange, surfaceIssue, trigger, value]);

  const selectSuggestion = useCallback((suggestion: ReferenceSuggestion) => {
    if (suggestion.action === "upload") {
      setTrigger(undefined);
      fileInputRef.current?.click();
      return;
    }
    if (suggestion.action === "browse_task" && suggestion.actionTaskId) {
      browseTaskEvents(suggestion.actionTaskId, suggestion.label.replace(/^Browse events · /, ""));
      return;
    }
    if (!suggestion.descriptor) return;
    const added = addReference({ ...suggestion, state: "ready" });
    if (!added) return;
    if (trigger) {
      const next = removeReferenceTrigger(value, trigger);
      onChange(next);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(trigger.start, trigger.start);
      });
    }
    setTrigger(undefined);
  }, [addReference, browseTaskEvents, onChange, trigger, value]);

  const selectExtension = useCallback((entry: ExtensionCatalogEntry) => {
    const unavailable = extensionStageBlockReason(entry);
    if (unavailable) {
      surfaceIssue(`${entry.name}: ${unavailable}`);
      return;
    }
    if (stagedExtensions.some((item) => item.extensionId === entry.id)) {
      surfaceIssue(`${entry.name} is already staged. Edit its argument field on the existing chip.`);
      return;
    }
    onStageExtension(entry);
    if (extensionTrigger) {
      const next = removeExtensionTrigger(value, extensionTrigger);
      onChange(next);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(extensionTrigger.start, extensionTrigger.start);
      });
    }
    setIssue("");
    setExtensionTrigger(undefined);
    setTrigger(undefined);
  }, [extensionTrigger, onChange, onStageExtension, stagedExtensions, surfaceIssue, value]);

  const selectMenuSuggestion = useCallback((suggestion: ComposerSuggestion) => {
    if (suggestion.type === "extension") selectExtension(suggestion.entry);
    else selectSuggestion(suggestion.suggestion);
  }, [selectExtension, selectSuggestion]);

  const keyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (referenceMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((value) => menuSuggestions.length ? (value + 1) % menuSuggestions.length : 0);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((value) => menuSuggestions.length ? (value - 1 + menuSuggestions.length) % menuSuggestions.length : 0);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && menuSuggestions[activeIndex]) {
        event.preventDefault();
        selectMenuSuggestion(menuSuggestions[activeIndex]!);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (browsingTask) {
          browseGeneration.current += 1;
          setBrowsingTask(undefined);
          setBrowsedEvents([]);
        } else {
          setTrigger(undefined);
          setExtensionTrigger(undefined);
        }
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onSubmit();
    }
  }, [activeIndex, browsingTask, menuSuggestions, onSubmit, referenceMenuOpen, selectMenuSuggestion]);

  const drop = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    stageFiles([...event.dataTransfer.files]);
  }, [disabled, stageFiles]);

  return (
    <div
      className={`composer reference-composer${disabled ? " composer-disabled" : ""}${textOnly ? " composer-text-only" : ""}${dragging ? " reference-dragging" : ""}`}
      onDragEnter={(event) => { if (!disabled && !textOnly && event.dataTransfer.types.includes("Files")) setDragging(true); }}
      onDragOver={(event) => { if (!disabled && !textOnly && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={drop}
    >
      <input
        ref={fileInputRef}
        className="reference-file-input"
        type="file"
        disabled={disabled || textOnly}
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          stageFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      {stagedExtensions.length > 0 && (
        <div className="extension-stage-tray" aria-label={`${stagedExtensions.length} explicitly staged extension${stagedExtensions.length === 1 ? "" : "s"}`}>
          {stagedExtensions.map((item) => {
            const entry = extensionCatalog?.entries.find((candidate) => candidate.id === item.extensionId);
            const blocked = entry ? extensionStageBlockReason(entry) : undefined;
            return (
              <div className={`extension-stage-chip extension-stage-${item.kind}${entry?.support === "degraded" ? " is-degraded" : ""}${entry?.trust === "untrusted" ? " is-untrusted" : ""}`} key={item.extensionId}>
                <span className="extension-stage-icon" aria-hidden="true">{item.kind === "skill" ? "@" : "/"}</span>
                <span className="extension-stage-identity">
                  <strong>{item.name}</strong>
                  <code title={item.extensionId}>{item.extensionId}</code>
                </span>
                <label>
                  <span className="sr-only">Arguments for {item.name}</span>
                  <input
                    value={item.argsRaw}
                    disabled={disabled}
                    placeholder={entry?.argumentHint || "Optional arguments"}
                    aria-label={`Arguments for ${item.name}`}
                    onChange={(event) => onStagedExtensionsChange((current) => current.map((candidate) => candidate.extensionId === item.extensionId
                      ? { ...candidate, argsRaw: event.target.value }
                      : candidate))}
                  />
                </label>
                {(entry?.support === "degraded" || blocked) && <span className="extension-stage-warning" title={blocked ?? "Degraded compatibility"}>!</span>}
                <button
                  type="button"
                  className="extension-stage-remove"
                  disabled={disabled}
                  aria-label={`Remove ${item.name}`}
                  onClick={() => onStagedExtensionsChange((current) => current.filter((candidate) => candidate.extensionId !== item.extensionId))}
                >×</button>
              </div>
            );
          })}
        </div>
      )}
      {references.length > 0 && (
        <div className="reference-tray" aria-label={`${references.length} staged context reference${references.length === 1 ? "" : "s"}`}>
          {references.map((item) => (
            <div className={`reference-chip reference-${item.kind} reference-${item.state}`} key={item.id} title={item.error ?? `${item.provenance}${item.size !== undefined ? ` · ${readableReferenceSize(item.size)}` : ""}`}>
              <span className="reference-chip-icon" aria-hidden="true">{item.state === "uploading" ? "…" : item.state === "error" ? "!" : referenceIcon(item.kind)}</span>
              <span className="reference-chip-copy">
                <strong>{item.label}</strong>
                <small>
                  {referenceKindLabel(item.kind)} · {item.state === "ready" ? "staged" : item.state}
                  {item.size !== undefined ? ` · ${readableReferenceSize(item.size)}` : ""}
                </small>
              </span>
              {item.state === "error" && item.retryFile && (
                <button
                  type="button"
                  className="reference-chip-retry"
                  disabled={disabled}
                  onClick={() => item.uncertain ? void reconcileUpload(item) : void dispatchUpload(item)}
                >{item.uncertain ? "Check" : "Retry"}</button>
              )}
              <button
                type="button"
                className="reference-chip-remove"
                disabled={disabled}
                aria-label={`Remove ${item.label}`}
                onClick={() => onReferencesChange(references.filter((candidate) => candidate.id !== item.id))}
              >×</button>
            </div>
          ))}
        </div>
      )}
      {textOnly && (
        <p className="composer-text-only-note" role="status">
          <strong>Raw text steer</strong> SpagheDAG context and extension resolution are off. This text targets the current provider turn only.
        </p>
      )}
      <div className="reference-input-wrap">
        <textarea
          ref={textareaRef}
          rows={3}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={referenceMenuOpen}
          aria-controls="composer-suggestions"
          aria-activedescendant={referenceMenuOpen && menuSuggestions[activeIndex] ? `composer-option-${activeIndex}` : undefined}
          aria-label={textOnly
            ? "Raw text to steer the exact current provider turn. Context and extension resolution are disabled."
            : "Task prompt. Type at-sign for skills or context, or slash at the start for saved commands."}
          onChange={(event) => {
            onChange(event.target.value);
            updateTrigger(event.target.value, event.target.selectionStart);
          }}
          onClick={(event) => updateTrigger(event.currentTarget.value, event.currentTarget.selectionStart)}
          onSelect={(event) => updateTrigger(event.currentTarget.value, event.currentTarget.selectionStart)}
          onPaste={(event) => {
            const directFiles = [...event.clipboardData.files];
            const itemFiles = directFiles.length ? [] : [...event.clipboardData.items]
              .filter((item) => item.kind === "file" && (item.type.startsWith("image/") || item.type.startsWith("audio/") || item.type === "application/pdf"))
              .map((item) => item.getAsFile())
              .filter((file): file is File => Boolean(file));
            const files = directFiles.length ? directFiles : itemFiles;
            if (!files.length || textOnly) return;
            event.preventDefault();
            stageFiles(files);
          }}
          onKeyDown={keyDown}
        />
        {referenceMenuOpen && (
          <div className="reference-suggestions">
            <header>
              {browsingTask && (
                <button
                  type="button"
                  className="reference-browser-back"
                  aria-label="Back to all context sources"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    browseGeneration.current += 1;
                    setBrowsingTask(undefined);
                    setBrowsedEvents([]);
                    setBrowseLoading(false);
                  }}
                >←</button>
              )}
              <div>
                <strong>{browsingTask ? browsingTask.label : extensionTrigger?.kind === "command" ? "Run a saved command" : "Add a skill or context"}</strong>
                <span>{browsingTask ? "Choose a durable event, or keep event search after @" : extensionTrigger?.kind === "command" ? "Exact stable IDs are staged; expansion happens only on the server" : "Skills are frozen with the task; files resolve inside the bound project"}</span>
              </div>
              <kbd>↑↓ choose · Enter stage · Esc close</kbd>
            </header>
            <div className="reference-suggestion-list" id="composer-suggestions" role="listbox" aria-label="Skills, commands, and context references">
              {menuSuggestions.map((menuItem, index) => menuItem.type === "extension" ? (
                <button
                  type="button"
                  id={`composer-option-${index}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  aria-disabled={Boolean(extensionStageBlockReason(menuItem.entry))}
                  className={`reference-suggestion extension-suggestion extension-suggestion-${menuItem.entry.kind}${index === activeIndex ? " active" : ""}${extensionStageBlockReason(menuItem.entry) ? " unavailable" : ""}`}
                  key={`extension:${menuItem.entry.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectExtension(menuItem.entry)}
                >
                  <span className="reference-suggestion-icon" aria-hidden="true">{menuItem.entry.kind === "skill" ? "@" : "/"}</span>
                  <span><strong>{menuItem.entry.name}</strong><small>{menuItem.entry.description || menuItem.entry.displayPath}<code>{menuItem.entry.id}</code></small></span>
                  <b>{menuItem.entry.support === "fully-supported" ? menuItem.entry.scope : menuItem.entry.support}</b>
                </button>
              ) : (
                <button
                  type="button"
                  id={`composer-option-${index}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`reference-suggestion reference-${menuItem.suggestion.kind}${index === activeIndex ? " active" : ""}`}
                  key={`reference:${menuItem.suggestion.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectSuggestion(menuItem.suggestion)}
                >
                  <span className="reference-suggestion-icon" aria-hidden="true">{referenceIcon(menuItem.suggestion.kind)}</span>
                  <span><strong>{menuItem.suggestion.label}</strong><small>{menuItem.suggestion.provenance}{menuItem.suggestion.size !== undefined ? ` · ${readableReferenceSize(menuItem.suggestion.size)}` : ""}</small></span>
                  <b>{referenceKindLabel(menuItem.suggestion.kind)}</b>
                </button>
              ))}
              {browseLoading && <div className="reference-suggestion-empty">Loading durable task events…</div>}
              {menuSuggestions.length === 0 && !workspaceLoading && !browseLoading && (
                <div className="reference-suggestion-empty">
                  {extensionCatalogLoading
                    ? "Loading Skills & Commands…"
                    : extensionCatalogError && extensionTrigger
                      ? `Skills & Commands are unavailable: ${extensionCatalogError}`
                      : browsingTask
                        ? `No events match “${trigger?.query ?? ""}”.`
                        : extensionTrigger?.kind === "command"
                          ? `No saved command matches “${extensionTrigger.query}”.`
                          : `No skill or context matches “${extensionTrigger?.query ?? trigger?.query ?? ""}”.`}
                </div>
              )}
            </div>
            {trigger && (workspaceLoading || workspaceLimited || workspaceError) && (
              <footer className={workspaceError ? "error" : ""}>
                {workspaceLoading ? "Indexing the trusted project…" : workspaceError ? "Project files unavailable; upload, diff, and task references still work." : "Search index is bounded; use a more specific path if a file is not shown."}
              </footer>
            )}
          </div>
        )}
      </div>
      {dragging && <div className="reference-drop-overlay"><strong>Attach to this turn</strong><span>Files stay staged until the server confirms durable storage.</span></div>}
      {issue && <div className="reference-issue" role="alert"><span>!</span><p>{issue}</p><button type="button" aria-label="Dismiss reference error" onClick={() => setIssue("")}>×</button></div>}
      <div className="composer-controls">
        <div className="composer-options">
          <button type="button" className="reference-add-button" disabled={disabled || textOnly || references.length >= MAX_REFERENCES} onClick={() => fileInputRef.current?.click()} title={textOnly ? "Queue next to attach context" : "Upload local files or images"}>
            <span aria-hidden="true">＋</span> Context
          </button>
          <button type="button" className="extension-open-button" disabled={disabled || textOnly} onClick={onOpenExtensions} title={textOnly ? "Queue next to invoke a Skill or command" : "Browse the full Skills & Commands catalog"}>
            <span aria-hidden="true">◇</span> Skills
            {extensionCatalog && <b>{extensionCatalog.entries.length}</b>}
          </button>
          <div className="extension-implicit-policy" role="group" aria-label="Implicit skill and command activation">
            <span>Implicit</span>
            {(["allow", "deny"] as const).map((policy) => (
              <button
                type="button"
                key={policy}
                disabled={disabled}
                aria-pressed={implicitExtensions === policy}
                className={implicitExtensions === policy ? "active" : ""}
                onClick={() => onImplicitExtensionsChange(policy)}
                title={policy === "allow" ? `Allow the router to activate up to ${extensionCatalog?.limits.maxImplicitInvocations ?? 2} eligible definitions this turn` : "Only invoke definitions you stage explicitly"}
              >{policy}</button>
            ))}
          </div>
          {controls}
        </div>
        {action}
      </div>
    </div>
  );
}
