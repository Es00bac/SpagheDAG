import { useCallback, useEffect, useMemo, useState } from "react";
import * as api from "../api";
import { assessSideBySideDiff, sideBySideRows } from "../diffPresentation";
import {
  checkpointRestoreRequest,
  gitEffectPresentation,
  gitMutationGate,
  groupGitChanges,
  reconcileGitSelection,
  selectedGitPathUnion,
  selectedGitPaths,
  validateMutationPreview,
  type GitReviewItem,
  type GitReviewScope,
} from "../gitReview";
import { createReferenceId } from "../references";
import {
  reconcileTaskCommand,
  TaskCommandClientError,
  type AppliedTaskCommand,
} from "../taskCommands";
import type {
  FileCheckpointDetail,
  FileCheckpointList,
  FileCheckpointView,
  GitCommitMutationResult,
  GitDiscardMutationResult,
  GitIndexMutationResult,
  GitMutationPreview,
  RunRecord,
  TaskCommandResult,
  TaskGitDiff,
  TaskGitStatus,
  TaskReferenceInput,
  WorkspaceChanges,
  WorkspaceDiff,
} from "../types";

type DiffViewMode = "unified" | "side-by-side";
type WorkbenchMode = "review" | "checkpoints";
type StatusSnapshot = TaskGitStatus | WorkspaceChanges;
type DiffSnapshot = TaskGitDiff | WorkspaceDiff;

export interface GitWorkbenchProps {
  active: boolean;
  cwd?: string;
  projectId?: string;
  taskId?: string;
  taskRevision?: number;
  taskStatus?: RunRecord["status"] | "idle";
  taskArchived?: boolean;
  onTaskRevision?: (revision: number) => void;
  onTaskReload?: () => Promise<void>;
  onAddReference?: (
    reference: TaskReferenceInput,
    presentation: { label: string; provenance: string; size?: number },
  ) => void;
}

interface OperationNotice {
  tone: "success" | "error" | "conflict" | "uncertain" | "offline";
  title: string;
  detail: string;
  commandId?: string;
  effectId?: string;
}

interface DestructiveState {
  kind: "discard" | "restore";
  preview: GitMutationPreview;
  selectionPaths?: string[];
  scope?: "working" | "all";
  checkpoint?: FileCheckpointView;
  confirmation: string;
  validationError?: string;
  locked?: boolean;
}

const GIT_SCOPE_LABELS: Record<GitReviewScope, { title: string; detail: string }> = {
  staged: { title: "Staged", detail: "Included in the next commit" },
  working: { title: "Working tree", detail: "Tracked changes not staged" },
  untracked: { title: "Untracked", detail: "New files outside the index" },
};

function basename(value: string): string {
  return value.split("/").filter(Boolean).at(-1) ?? value;
}

function readableBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function shortOid(value?: string): string {
  return value ? value.slice(0, 10) : "—";
}

function isTaskStatus(value?: StatusSnapshot): value is TaskGitStatus {
  return Boolean(value && "protocol" in value && value.protocol === "spaghedag.git-status" && value.version === 1);
}

function isTaskDiff(value?: DiffSnapshot): value is TaskGitDiff {
  return Boolean(value && "protocol" in value && value.protocol === "spaghedag.git-diff" && value.version === 1);
}

function gitItemLabel(item: GitReviewItem): string {
  if (item.status.includes("R")) return "R";
  if (item.status.includes("A") || item.scope === "untracked") return item.scope === "untracked" ? "U" : "A";
  if (item.status.includes("D")) return "D";
  return "M";
}

function effectId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || !("effectId" in value)) return undefined;
  return typeof value.effectId === "string" ? value.effectId : undefined;
}

function UnifiedDiff({ patch }: { patch: string }) {
  return (
    <pre className="diff-source">
      {patch.split("\n").map((line, index) => {
        const tone = line.startsWith("+") && !line.startsWith("+++")
          ? "add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "remove"
            : line.startsWith("@@")
              ? "hunk"
              : line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("# ")
                ? "meta"
                : "plain";
        return <span className={`diff-line diff-line-${tone}`} key={`${index}:${line.slice(0, 20)}`}>{line || " "}{"\n"}</span>;
      })}
    </pre>
  );
}

function SideBySideDiff({ patch }: { patch: string }) {
  return (
    <div className="side-diff" role="table" aria-label="Side-by-side file diff">
      <div className="side-diff-head" role="row"><span role="columnheader">Before</span><span role="columnheader">After</span></div>
      {sideBySideRows(patch).map((row) => row.kind === "meta" ? (
        <div className="side-diff-meta" role="row" key={row.id}><code>{row.meta}</code></div>
      ) : (
        <div className="side-diff-row" role="row" key={row.id}>
          <div className={`side-diff-cell tone-${row.oldTone}`} role="cell"><b>{row.oldLine ?? ""}</b><code>{row.oldText ?? ""}</code></div>
          <div className={`side-diff-cell tone-${row.newTone}`} role="cell"><b>{row.newLine ?? ""}</b><code>{row.newText ?? ""}</code></div>
        </div>
      ))}
    </div>
  );
}

function DiffViewer({ diff, mode }: { diff: DiffSnapshot; mode: DiffViewMode }) {
  const binary = isTaskDiff(diff) && diff.sections.some((section) => section.binary);
  const assessment = binary
    ? { supported: false as const, reason: "Binary content has no line-level split projection." }
    : assessSideBySideDiff(diff.patch, diff.truncated);
  if (mode === "side-by-side" && assessment.supported) return <SideBySideDiff patch={diff.patch} />;
  return (
    <>
      {mode === "side-by-side" && !assessment.supported && <div className="diff-view-warning">{assessment.reason} Showing unified view.</div>}
      <UnifiedDiff patch={diff.patch} />
    </>
  );
}

function OperationReceipt({ notice, onDismiss, onReconcile, reconciling }: {
  notice: OperationNotice;
  onDismiss: () => void;
  onReconcile?: () => void;
  reconciling: boolean;
}) {
  return (
    <div className={`git-operation-receipt tone-${notice.tone}`} role={notice.tone === "success" ? "status" : "alert"}>
      <span aria-hidden="true">{notice.tone === "success" ? "✓" : notice.tone === "uncertain" ? "?" : notice.tone === "conflict" ? "↯" : "!"}</span>
      <div>
        <strong>{notice.title}</strong>
        <p>{notice.detail}</p>
        {(notice.commandId || notice.effectId) && (
          <small>
            {notice.commandId && <>command <code>{notice.commandId}</code></>}
            {notice.effectId && <> · effect <code>{notice.effectId}</code></>}
          </small>
        )}
      </div>
      {notice.commandId && notice.tone === "uncertain" && <button disabled={reconciling} onClick={onReconcile}>{reconciling ? "Checking…" : "Reconcile"}</button>}
      <button className="receipt-dismiss" onClick={onDismiss} aria-label="Dismiss Git operation receipt">×</button>
    </div>
  );
}

function DestructivePreview({ state, busy, onChange, onCancel, onRefresh, onConfirm }: {
  state: DestructiveState;
  busy: boolean;
  onChange: (value: string) => void;
  onCancel: () => void;
  onRefresh: () => void;
  onConfirm: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const previewError = state.validationError ?? validateMutationPreview(state.preview, {
    taskId: state.preview.taskId,
    action: state.kind === "discard" ? "git.discard" : "checkpoint.restore-files",
    ...(state.selectionPaths ? { paths: state.selectionPaths } : {}),
    ...(state.checkpoint ? { checkpointId: state.checkpoint.checkpointId } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    now,
  });
  const confirmed = state.confirmation === state.preview.confirmationText;
  const deleteCount = state.preview.effects.filter((item) => item.operation === "delete").length;
  const untrackedDeleteCount = state.preview.effects.filter((item) => item.operation === "delete" && !item.tracked).length;
  const createCount = state.preview.effects.filter((item) => item.operation === "create").length;
  return (
    <div className="git-dialog-scrim" role="presentation">
      <section className="git-dialog destructive-dialog" role="dialog" aria-modal="true" aria-labelledby="destructive-title">
        <header>
          <div>
            <span className="eyebrow">Immutable server preview</span>
            <h2 id="destructive-title">{state.kind === "discard" ? "Discard project changes" : "Restore checkpoint files"}</h2>
            <p>{state.preview.effects.length} affected path{state.preview.effects.length === 1 ? "" : "s"} · {state.preview.selection.mode === "explicit" ? `${state.preview.selection.requestedPaths.length} requested · ` : "full checkpoint coverage · "}expires {new Date(state.preview.expiresAt).toLocaleTimeString()}</p>
          </div>
          <button onClick={onCancel} aria-label="Close destructive preview">×</button>
        </header>
        <div className="destructive-safety-note">
          <strong>Files only. Conversation and agent state will not be rewound.</strong>
          <span>A restorable safety checkpoint is captured atomically before this change.</span>
        </div>
        {state.kind === "discard" && state.scope === "all" && (
          <div className="destructive-layer-warning"><strong>All layers for each staged selection</strong><span>This removes both index and worktree changes at every previewed path—not only the staged row you selected.</span></div>
        )}
        {(deleteCount > 0 || createCount > 0) && (
          <div className="destructive-impact-summary">
            {deleteCount > 0 && <span className="tone-delete">{deleteCount} delete{deleteCount === 1 ? "" : "s"}</span>}
            {untrackedDeleteCount > 0 && <strong>{untrackedDeleteCount} untracked file{untrackedDeleteCount === 1 ? "" : "s"} will be removed</strong>}
            {createCount > 0 && <span className="tone-create">{createCount} create{createCount === 1 ? "" : "s"}</span>}
          </div>
        )}
        <div className="destructive-effects" aria-label="Exact file effects">
          {state.preview.effects.map((effect) => {
            const presentation = gitEffectPresentation(effect);
            return (
              <article className={`effect-${presentation.tone}`} key={effect.path}>
                <span>{effect.operation === "delete" ? "−" : effect.operation === "create" ? "+" : "±"}</span>
                <div><strong>{presentation.title}</strong><code>{effect.path}</code><small>{presentation.detail}</small></div>
              </article>
            );
          })}
        </div>
        <details className="destructive-patch" open>
          <summary>Complete inspected patch</summary>
          <UnifiedDiff patch={state.preview.patch || "# No textual patch (binary or metadata-only effect)."} />
        </details>
        <div className="destructive-confirmation">
          <label htmlFor="destructive-confirmation">Type <code>{state.preview.confirmationText}</code> to confirm</label>
          <input
            id="destructive-confirmation"
            value={state.confirmation}
            onChange={(event) => onChange(event.target.value)}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-invalid={Boolean(state.confirmation && !confirmed)}
          />
          {previewError && <p className="git-dialog-error" role="alert">{previewError}</p>}
          {state.locked && <p className="git-dialog-error" role="alert">The command outcome is uncertain. Reconcile its original command ID before doing anything else.</p>}
        </div>
        <footer>
          <button onClick={onCancel}>Cancel</button>
          <button onClick={onRefresh} disabled={busy || state.locked}>Generate fresh preview</button>
          <button className="danger" onClick={onConfirm} disabled={busy || !confirmed || Boolean(previewError) || state.locked}>
            {busy ? "Applying…" : state.kind === "discard" ? "Discard with safety checkpoint" : "Restore files with safety checkpoint"}
          </button>
        </footer>
      </section>
    </div>
  );
}

function CommitDialog({ message, stagedCount, indexTree, busy, error, onMessage, onCancel, onCommit }: {
  message: string;
  stagedCount: number;
  indexTree: string;
  busy: boolean;
  error?: string;
  onMessage: (value: string) => void;
  onCancel: () => void;
  onCommit: () => void;
}) {
  const subject = message.trim().split("\n")[0] ?? "";
  return (
    <div className="git-dialog-scrim" role="presentation">
      <section className="git-dialog commit-dialog" role="dialog" aria-modal="true" aria-labelledby="commit-title">
        <header>
          <div><span className="eyebrow">Git commit</span><h2 id="commit-title">Commit staged files</h2><p>{stagedCount} staged path{stagedCount === 1 ? "" : "s"} · index {shortOid(indexTree)}</p></div>
          <button onClick={onCancel} aria-label="Close commit dialog">×</button>
        </header>
        <div className="commit-policy-note">
          <strong>Only the frozen staged index is committed.</strong>
          <span>Hooks and signing are disabled for this controlled operation. Working-tree changes remain untouched.</span>
        </div>
        <label htmlFor="commit-message">Commit message</label>
        <textarea id="commit-message" value={message} onChange={(event) => onMessage(event.target.value)} autoFocus rows={7} placeholder="Summarize the change\n\nOptional details" />
        <div className="commit-message-meta"><span>Subject {subject.length}/72</span><span>{message.length} characters</span></div>
        {error && <p className="git-dialog-error" role="alert">{error}</p>}
        <footer><button onClick={onCancel}>Cancel</button><button className="primary" disabled={busy || !message.trim()} onClick={onCommit}>{busy ? "Committing…" : "Commit staged files"}</button></footer>
      </section>
    </div>
  );
}

function CheckpointCard({ checkpoint, selected, onOpen }: { checkpoint: FileCheckpointView; selected: boolean; onOpen: () => void }) {
  return (
    <button className={`file-checkpoint-card${selected ? " selected" : ""}`} onClick={onOpen}>
      <span className={`checkpoint-kind ${checkpoint.automatic ? "automatic" : "manual"}`}>{checkpoint.coverage === "project_delta" ? "Full delta" : "Selected files"}</span>
      <div>
        <strong>{checkpoint.label || (checkpoint.automatic ? "Automatic safety checkpoint" : "File checkpoint")}</strong>
        <small>{new Date(checkpoint.createdAt).toLocaleString()} · task rev {checkpoint.association.taskRevision} · event {checkpoint.association.eventSeq}</small>
        <span>{checkpoint.counts.paths} paths · {readableBytes(checkpoint.counts.bytes)} · {checkpoint.counts.staged} staged · {checkpoint.counts.untracked} untracked</span>
      </div>
      <i className={checkpoint.restorable ? "restorable" : "observational"}>{checkpoint.restorable ? "Restorable" : "Inspect only"}</i>
    </button>
  );
}

export function GitWorkbench({
  active,
  cwd,
  projectId,
  taskId,
  taskRevision = 0,
  taskStatus,
  taskArchived,
  onTaskRevision,
  onTaskReload,
  onAddReference,
}: GitWorkbenchProps) {
  const [mode, setMode] = useState<WorkbenchMode>("review");
  const [changes, setChanges] = useState<StatusSnapshot>();
  const [diff, setDiff] = useState<DiffSnapshot>();
  const [activeItem, setActiveItem] = useState<GitReviewItem>();
  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const [diffMode, setDiffMode] = useState<DiffViewMode>("unified");
  const [statusLoading, setStatusLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [error, setError] = useState("");
  const [capabilityNotice, setCapabilityNotice] = useState("");
  const [actionBusy, setActionBusy] = useState("");
  const [notice, setNotice] = useState<OperationNotice>();
  const [unresolvedCommandId, setUnresolvedCommandId] = useState("");
  const [reconciling, setReconciling] = useState(false);
  const [destructive, setDestructive] = useState<DestructiveState>();
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitError, setCommitError] = useState("");
  const [checkpointList, setCheckpointList] = useState<FileCheckpointList>();
  const [checkpointsLoading, setCheckpointsLoading] = useState(false);
  const [checkpointsError, setCheckpointsError] = useState("");
  const [checkpointLabel, setCheckpointLabel] = useState("");
  const [checkpointDetail, setCheckpointDetail] = useState<FileCheckpointDetail>();
  const [checkpointDetailLoading, setCheckpointDetailLoading] = useState(false);
  const [checkpointPaths, setCheckpointPaths] = useState<Set<string>>(() => new Set());
  const [checkpointFullRestore, setCheckpointFullRestore] = useState(false);
  const [checkpointPatchLayer, setCheckpointPatchLayer] = useState<"combined" | "staged" | "working">("combined");

  const groups = useMemo(() => groupGitChanges(changes?.files ?? []), [changes?.files]);
  const taskBoundStatus = isTaskStatus(changes);
  const gate = gitMutationGate({ taskId, taskBoundStatus, taskStatus, archived: taskArchived });
  const mutationsAllowed = gate.allowed && !unresolvedCommandId;
  const stagedPaths = selectedGitPaths(selection, "staged");
  const stageablePaths = selectedGitPathUnion(selection, ["working", "untracked"]);
  const discardWorkingPaths = selectedGitPathUnion(selection, ["working", "untracked"]);
  const discardAllPaths = stagedPaths;
  const selectedCheckpointPaths = useMemo(() => [...checkpointPaths].sort(), [checkpointPaths]);

  const refresh = useCallback(async () => {
    setStatusLoading(true);
    setError("");
    try {
      let next: StatusSnapshot;
      if (taskId) {
        try {
          next = await api.getTaskGitStatus(taskId);
          setCapabilityNotice("");
        } catch (nextError) {
          if (nextError instanceof api.ApiRequestError && (nextError.status === 404 || nextError.status === 405)) {
            next = await api.getWorkspaceChanges(cwd);
            setCapabilityNotice("This server does not expose task-bound Git controls. Status and diff review remain available, but project mutations are disabled.");
          } else {
            throw nextError;
          }
        }
      } else {
        next = await api.getWorkspaceChanges(cwd);
        setCapabilityNotice("Open or start a task to enable durable Git receipts and file checkpoints. Review remains read-only.");
      }
      const nextGroups = groupGitChanges(next.files);
      setChanges(next);
      setSelection((current) => reconcileGitSelection(current, nextGroups));
      setActiveItem((current) => {
        if (!current) return undefined;
        const replacement = Object.values(nextGroups).flat().find((item) => item.id === current.id);
        if (!replacement) setDiff(undefined);
        return replacement;
      });
    } catch (nextError) {
      setError((nextError as Error).message);
    } finally {
      setStatusLoading(false);
    }
  }, [cwd, taskId]);

  const loadCheckpoints = useCallback(async () => {
    if (!taskId) {
      setCheckpointList(undefined);
      setCheckpointsError("File checkpoints belong to a durable task. Open or start a task first.");
      return;
    }
    setCheckpointsLoading(true);
    setCheckpointsError("");
    try {
      setCheckpointList(await api.listTaskFileCheckpoints(taskId));
    } catch (nextError) {
      setCheckpointsError((nextError as Error).message);
    } finally {
      setCheckpointsLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    setMode("review");
    setChanges(undefined);
    setDiff(undefined);
    setActiveItem(undefined);
    setSelection(new Set());
    setDiffMode("unified");
    setError("");
    setCapabilityNotice("");
    setNotice(undefined);
    setUnresolvedCommandId("");
    setDestructive(undefined);
    setCommitOpen(false);
    setCheckpointList(undefined);
    setCheckpointDetail(undefined);
    setCheckpointPaths(new Set());
    setCheckpointFullRestore(false);
  }, [cwd, taskId]);

  useEffect(() => {
    if (active && !changes && !statusLoading) void refresh();
  }, [active, changes, refresh, statusLoading]);

  useEffect(() => {
    if (active && mode === "checkpoints" && !checkpointList && !checkpointsLoading) void loadCheckpoints();
  }, [active, checkpointList, checkpointsLoading, loadCheckpoints, mode]);

  const openDiff = useCallback(async (item: GitReviewItem) => {
    setActiveItem(item);
    setDiffLoading(true);
    setError("");
    try {
      const scope = item.scope === "staged" ? "staged" : "working";
      setDiff(taskId && taskBoundStatus
        ? await api.getTaskGitDiff(taskId, item.path, scope)
        : await api.getWorkspaceDiff(cwd, item.path));
    } catch (nextError) {
      setError((nextError as Error).message);
    } finally {
      setDiffLoading(false);
    }
  }, [cwd, taskBoundStatus, taskId]);

  const toggleItem = useCallback((id: string) => {
    setSelection((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((scope: GitReviewScope) => {
    setSelection((current) => {
      const next = new Set(current);
      const ids = groups[scope].map((item) => item.id);
      const allSelected = ids.length > 0 && ids.every((id) => next.has(id));
      for (const id of ids) allSelected ? next.delete(id) : next.add(id);
      return next;
    });
  }, [groups]);

  const syncAfterApplied = useCallback(async (receipt: TaskCommandResult, title: string, detail: string, value?: unknown) => {
    if (receipt.revisionAfter !== undefined) onTaskRevision?.(receipt.revisionAfter);
    setNotice({ tone: "success", title, detail, commandId: receipt.commandId, effectId: effectId(value) });
    setUnresolvedCommandId("");
    await onTaskReload?.();
    await refresh();
  }, [onTaskReload, onTaskRevision, refresh]);

  const surfaceCommandError = useCallback(async (nextError: unknown, action: string): Promise<"uncertain" | "rejected" | "offline" | "error"> => {
    if (!(nextError instanceof TaskCommandClientError)) {
      setNotice({ tone: "error", title: `${action} failed`, detail: (nextError as Error).message });
      return "error";
    }
    if (nextError.kind === "revision-conflict") {
      await onTaskReload?.();
      setNotice({
        tone: "conflict",
        title: `${action} was not applied`,
        detail: "The task changed in another client. Your selection and draft were kept; refresh the immutable preview before trying again.",
        commandId: nextError.commandId,
      });
      return "rejected";
    }
    if (nextError.kind === "uncertain" || nextError.kind === "protocol") {
      if (nextError.commandId) setUnresolvedCommandId(nextError.commandId);
      setNotice({
        tone: "uncertain",
        title: `${action} outcome is uncertain`,
        detail: "Do not send another Git action. Reconcile this exact durable command to learn whether the effect applied.",
        commandId: nextError.commandId,
      });
      return "uncertain";
    }
    if (nextError.kind === "known-offline") {
      setNotice({ tone: "offline", title: `${action} was not sent`, detail: "The browser is offline. No command was queued and your selection was kept." });
      return "offline";
    }
    setNotice({
      tone: "error",
      title: `${action} was rejected`,
      detail: nextError.message,
      commandId: nextError.commandId,
    });
    return "rejected";
  }, [onTaskReload]);

  const reconcileUncertain = useCallback(async () => {
    if (!unresolvedCommandId) return;
    setReconciling(true);
    try {
      const outcome = await reconcileTaskCommand(unresolvedCommandId);
      if (outcome.state === "applied") {
        setDestructive(undefined);
        await syncAfterApplied(outcome.receipt, "Git action confirmed", "The original command was confirmed applied. Status was reloaded.", outcome.receipt.result);
      } else if (outcome.state === "rejected") {
        setUnresolvedCommandId("");
        setDestructive((current) => current ? { ...current, locked: false, validationError: "The original command was rejected. Generate a fresh preview before retrying." } : current);
        if (outcome.receipt.revisionBefore !== undefined) onTaskRevision?.(outcome.receipt.revisionBefore);
        await onTaskReload?.();
        setNotice({ tone: "error", title: "Git action confirmed rejected", detail: outcome.receipt.error?.message ?? "No project file effect was applied.", commandId: outcome.commandId });
      } else {
        setNotice({ tone: "uncertain", title: "Git action still unresolved", detail: outcome.message, commandId: outcome.commandId });
      }
    } catch (nextError) {
      setNotice({ tone: "uncertain", title: "Could not reconcile Git action", detail: (nextError as Error).message, commandId: unresolvedCommandId });
    } finally {
      setReconciling(false);
    }
  }, [onTaskReload, onTaskRevision, syncAfterApplied, unresolvedCommandId]);

  const runIndexMutation = useCallback(async (kind: "stage" | "unstage") => {
    if (!taskId || !isTaskStatus(changes) || !mutationsAllowed) return;
    const paths = kind === "stage" ? stageablePaths : stagedPaths;
    if (!paths.length) return;
    setActionBusy(kind);
    setNotice(undefined);
    try {
      const outcome: AppliedTaskCommand<GitIndexMutationResult> = kind === "stage"
        ? await api.stageTaskFiles(taskId, paths, changes.workspaceHash, taskRevision)
        : await api.unstageTaskFiles(taskId, paths, changes.workspaceHash, taskRevision);
      await syncAfterApplied(
        outcome.receipt,
        kind === "stage" ? "Files staged" : "Files unstaged",
        outcome.value.noOp ? "The index already matched the requested state." : `${outcome.value.changedPaths.length} exact path${outcome.value.changedPaths.length === 1 ? "" : "s"} changed.`,
        outcome.value,
      );
    } catch (nextError) {
      await surfaceCommandError(nextError, kind === "stage" ? "Stage" : "Unstage");
    } finally {
      setActionBusy("");
    }
  }, [changes, mutationsAllowed, stageablePaths, stagedPaths, surfaceCommandError, syncAfterApplied, taskId, taskRevision]);

  const requestDiscardPreview = useCallback(async (paths: string[], scope: "working" | "all") => {
    if (!taskId || !mutationsAllowed || !paths.length) return;
    setActionBusy("discard-preview");
    setNotice(undefined);
    try {
      const preview = await api.previewTaskGitDiscard(taskId, paths, scope);
      const validationError = validateMutationPreview(preview, { taskId, action: "git.discard", paths, scope });
      setDestructive({ kind: "discard", preview, selectionPaths: [...paths], scope, confirmation: "", ...(validationError ? { validationError } : {}) });
    } catch (nextError) {
      setNotice({ tone: "error", title: "Discard preview unavailable", detail: `${(nextError as Error).message} No files were changed.` });
    } finally {
      setActionBusy("");
    }
  }, [mutationsAllowed, taskId]);

  const commit = useCallback(async () => {
    if (!taskId || !isTaskStatus(changes) || !mutationsAllowed || !commitMessage.trim()) return;
    setActionBusy("commit");
    setCommitError("");
    setNotice(undefined);
    try {
      const outcome: AppliedTaskCommand<GitCommitMutationResult> = await api.commitTaskFiles(
        taskId,
        commitMessage.trim(),
        changes.indexTree,
        taskRevision,
      );
      await syncAfterApplied(outcome.receipt, "Commit created", `Commit ${shortOid(outcome.value.commitOid)} created with hooks and signing disabled.`, outcome.value);
      setCommitMessage("");
      setCommitOpen(false);
    } catch (nextError) {
      setCommitError((nextError as Error).message);
      await surfaceCommandError(nextError, "Commit");
    } finally {
      setActionBusy("");
    }
  }, [changes, commitMessage, mutationsAllowed, surfaceCommandError, syncAfterApplied, taskId, taskRevision]);

  const createCheckpoint = useCallback(async () => {
    if (!taskId || !mutationsAllowed) return;
    setActionBusy("checkpoint-create");
    setNotice(undefined);
    try {
      const outcome = await api.createTaskFileCheckpoint(taskId, checkpointLabel, taskRevision);
      if (outcome.receipt.revisionAfter !== undefined) onTaskRevision?.(outcome.receipt.revisionAfter);
      setNotice({
        tone: "success",
        title: "File checkpoint created",
        detail: `${outcome.value.checkpoint.counts.paths} paths captured independently of conversation state.`,
        commandId: outcome.receipt.commandId,
      });
      setCheckpointLabel("");
      await onTaskReload?.();
      await Promise.all([refresh(), loadCheckpoints()]);
    } catch (nextError) {
      await surfaceCommandError(nextError, "Create file checkpoint");
    } finally {
      setActionBusy("");
    }
  }, [checkpointLabel, loadCheckpoints, mutationsAllowed, onTaskReload, onTaskRevision, refresh, surfaceCommandError, taskId, taskRevision]);

  const openCheckpoint = useCallback(async (checkpoint: FileCheckpointView) => {
    if (!taskId) return;
    setCheckpointDetailLoading(true);
    setCheckpointsError("");
    try {
      const detail = await api.getTaskFileCheckpoint(taskId, checkpoint.checkpointId);
      setCheckpointDetail(detail);
      setCheckpointPaths(new Set(detail.manifest.map((item) => item.path)));
      setCheckpointFullRestore(detail.checkpoint.coverage === "project_delta");
      setCheckpointPatchLayer("combined");
    } catch (nextError) {
      setCheckpointsError((nextError as Error).message);
    } finally {
      setCheckpointDetailLoading(false);
    }
  }, [taskId]);

  const requestRestorePreview = useCallback(async (
    checkpoint = checkpointDetail?.checkpoint,
    paths = selectedCheckpointPaths,
    fullCoverage = checkpointFullRestore,
  ) => {
    const fullProjectDelta = checkpoint?.coverage === "project_delta" && fullCoverage;
    if (!taskId || !checkpoint || !mutationsAllowed || (!paths.length && !fullProjectDelta)) return;
    setActionBusy("restore-preview");
    setNotice(undefined);
    try {
      const exactPaths = [...paths].sort();
      const request = checkpointRestoreRequest(checkpoint.coverage, fullCoverage, exactPaths);
      const preview = await api.previewTaskFileRestore(taskId, checkpoint.checkpointId, request.paths);
      const validationError = validateMutationPreview(preview, {
        taskId,
        action: "checkpoint.restore-files",
        ...(request.fullCoverage ? {} : { paths: request.paths }),
        checkpointId: checkpoint.checkpointId,
      });
      setDestructive({ kind: "restore", preview, ...(request.fullCoverage ? {} : { selectionPaths: request.paths }), checkpoint, confirmation: "", ...(validationError ? { validationError } : {}) });
    } catch (nextError) {
      setNotice({ tone: "error", title: "Restore preview unavailable", detail: `${(nextError as Error).message} No files were changed.` });
    } finally {
      setActionBusy("");
    }
  }, [checkpointDetail, checkpointFullRestore, mutationsAllowed, selectedCheckpointPaths, taskId]);

  const confirmDestructive = useCallback(async () => {
    if (!taskId || !destructive || destructive.locked) return;
    const action = destructive.kind === "discard" ? "git.discard" : "checkpoint.restore-files";
    const validationError = validateMutationPreview(destructive.preview, {
      taskId,
      action,
      ...(destructive.selectionPaths ? { paths: destructive.selectionPaths } : {}),
      ...(destructive.checkpoint ? { checkpointId: destructive.checkpoint.checkpointId } : {}),
      ...(destructive.scope ? { scope: destructive.scope } : {}),
    });
    if (validationError || destructive.confirmation !== destructive.preview.confirmationText) {
      setDestructive((current) => current ? { ...current, validationError: validationError ?? "Type the exact confirmation phrase." } : current);
      return;
    }
    setActionBusy(action);
    setNotice(undefined);
    try {
      let outcome: AppliedTaskCommand<GitDiscardMutationResult | GitIndexMutationResult>;
      if (destructive.kind === "discard") {
        outcome = await api.discardTaskFiles(taskId, {
          paths: destructive.selectionPaths ?? [],
          scope: destructive.scope ?? "working",
          previewToken: destructive.preview.previewToken,
          confirmation: destructive.confirmation,
        }, destructive.preview.taskRevision);
      } else {
        outcome = await api.restoreTaskFiles(
          taskId,
          destructive.checkpoint!.checkpointId,
          destructive.preview.previewToken,
          destructive.confirmation,
          destructive.preview.taskRevision,
        );
      }
      const safetyCheckpointId = "safetyCheckpointId" in outcome.value ? outcome.value.safetyCheckpointId : undefined;
      await syncAfterApplied(
        outcome.receipt,
        destructive.kind === "discard" ? "Changes discarded" : "Checkpoint files restored",
        `${outcome.value.changedPaths.length} exact path${outcome.value.changedPaths.length === 1 ? "" : "s"} changed.${safetyCheckpointId ? ` Safety checkpoint ${safetyCheckpointId} is available.` : ""} Conversation state was not changed.`,
        outcome.value,
      );
      setDestructive(undefined);
      await loadCheckpoints();
    } catch (nextError) {
      const result = await surfaceCommandError(nextError, destructive.kind === "discard" ? "Discard" : "Restore files");
      setDestructive((current) => current ? {
        ...current,
        ...(result === "uncertain" ? { locked: true } : {}),
        ...(result === "rejected" ? { validationError: "The immutable preview can no longer be assumed valid. Generate a fresh preview." } : {}),
      } : current);
    } finally {
      setActionBusy("");
    }
  }, [destructive, loadCheckpoints, surfaceCommandError, syncAfterApplied, taskId]);

  const refreshDestructive = useCallback(() => {
    if (!destructive) return;
    if (destructive.kind === "discard") void requestDiscardPreview(destructive.selectionPaths ?? [], destructive.scope ?? "working");
    else void requestRestorePreview(destructive.checkpoint, destructive.selectionPaths ?? [], !destructive.selectionPaths);
  }, [destructive, requestDiscardPreview, requestRestorePreview]);

  const attachDiff = useCallback(() => {
    if (!onAddReference) return;
    const referenceMode = activeItem?.scope === "staged" ? "staged" : activeItem ? "working" : "both";
    const reference: TaskReferenceInput = {
      id: createReferenceId(),
      type: "git_diff",
      ...(projectId ? { projectId } : {}),
      mode: referenceMode,
      ...(diff?.path ? { paths: [diff.path] } : {}),
      label: diff?.path ? `${GIT_SCOPE_LABELS[activeItem?.scope ?? "working"].title} diff · ${diff.path}` : "Current Git diff",
    };
    onAddReference(reference, {
      label: diff?.path ?? "Current Git diff",
      provenance: diff?.path ? `Diff workbench · ${referenceMode}` : "Bound project · staged + working",
    });
  }, [activeItem, diff?.path, onAddReference, projectId]);

  const totalReviewItems = groups.staged.length + groups.working.length + groups.untracked.length;
  const statusTitle = isTaskStatus(changes) ? `HEAD ${shortOid(changes.headOid)} · index ${shortOid(changes.indexTree)}` : undefined;
  const patchForCheckpoint = checkpointDetail
    ? checkpointPatchLayer === "staged"
      ? checkpointDetail.stagedPatch
      : checkpointPatchLayer === "working"
        ? checkpointDetail.workingPatch
        : checkpointDetail.patch
    : "";

  return (
    <section className="operator-panel changes-panel" hidden={!active}>
      <div className="operator-toolbar">
        {diff || checkpointDetail ? (
          <button className="tool-icon-button" onClick={() => {
            if (diff) { setDiff(undefined); setActiveItem(undefined); }
            else { setCheckpointDetail(undefined); setCheckpointPaths(new Set()); }
          }} title="Back">←</button>
        ) : <span className="change-count">{mode === "review" ? totalReviewItems : checkpointList?.checkpoints.length ?? 0}</span>}
        <div className="tool-location" title={statusTitle}>
          {diff?.path ?? checkpointDetail?.checkpoint.label ?? changes?.branch ?? (mode === "review" ? "Changes" : "File checkpoints")}
          {diff && activeItem && <small className={`diff-scope diff-scope-${activeItem.scope}`}>{GIT_SCOPE_LABELS[activeItem.scope].title}</small>}
        </div>
        {!diff && !checkpointDetail && (
          <div className="git-mode-toggle" role="group" aria-label="Git workbench view">
            <button className={mode === "review" ? "active" : ""} aria-pressed={mode === "review"} onClick={() => setMode("review")}>Review</button>
            <button className={mode === "checkpoints" ? "active" : ""} aria-pressed={mode === "checkpoints"} onClick={() => setMode("checkpoints")}>Checkpoints</button>
          </div>
        )}
        {diff && (
          <div className="diff-view-toggle" role="group" aria-label="Diff layout">
            <button className={diffMode === "unified" ? "active" : ""} aria-pressed={diffMode === "unified"} onClick={() => setDiffMode("unified")}>Unified</button>
            <button className={diffMode === "side-by-side" ? "active" : ""} aria-pressed={diffMode === "side-by-side"} onClick={() => setDiffMode("side-by-side")}>Split</button>
          </div>
        )}
        {checkpointDetail && (
          <div className="diff-view-toggle checkpoint-layer-toggle" role="group" aria-label="Checkpoint patch layer">
            {(["combined", "staged", "working"] as const).map((layer) => <button key={layer} className={checkpointPatchLayer === layer ? "active" : ""} aria-pressed={checkpointPatchLayer === layer} onClick={() => setCheckpointPatchLayer(layer)}>{layer}</button>)}
          </div>
        )}
        {mode === "review" && onAddReference && <button className="tool-context-button" disabled={statusLoading || diffLoading || Boolean("error" in (changes ?? {}) && (changes as WorkspaceChanges).error) || (!diff && !changes)} onClick={attachDiff} title="Attach this frozen Git diff to the next turn">＋ Context</button>}
        <button className="tool-icon-button" disabled={statusLoading || diffLoading || checkpointsLoading} onClick={() => mode === "review" ? void refresh() : void loadCheckpoints()} title="Refresh workbench">↻</button>
      </div>

      {mode === "review" && !diff && (
        <div className="git-actionbar" aria-label="Git actions">
          <button disabled={!mutationsAllowed || !stageablePaths.length || Boolean(actionBusy)} title={!gate.allowed ? gate.reason : "Stage selected working and untracked paths"} onClick={() => void runIndexMutation("stage")}>Stage <b>{stageablePaths.length || ""}</b></button>
          <button disabled={!mutationsAllowed || !stagedPaths.length || Boolean(actionBusy)} title={!gate.allowed ? gate.reason : "Unstage selected staged paths"} onClick={() => void runIndexMutation("unstage")}>Unstage <b>{stagedPaths.length || ""}</b></button>
          <button className="danger" disabled={!mutationsAllowed || !discardWorkingPaths.length || Boolean(actionBusy)} title={!gate.allowed ? gate.reason : "Discard only selected working-tree and untracked changes"} onClick={() => void requestDiscardPreview(discardWorkingPaths, "working")}>Discard working <b>{discardWorkingPaths.length || ""}</b></button>
          <button className="danger" disabled={!mutationsAllowed || !discardAllPaths.length || Boolean(actionBusy)} title={!gate.allowed ? gate.reason : "Preview removal of both index and worktree layers for selected staged paths"} onClick={() => void requestDiscardPreview(discardAllPaths, "all")}>Discard all layers <b>{discardAllPaths.length || ""}</b></button>
          <span />
          <button disabled={!mutationsAllowed || !groups.staged.length || Boolean(actionBusy)} title={!gate.allowed ? gate.reason : "Commit the current staged index"} onClick={() => { setCommitError(""); setCommitOpen(true); }}>Commit staged</button>
        </div>
      )}

      {capabilityNotice && mode === "review" && !diff && <div className="git-capability-note"><strong>Read-only mode</strong><span>{capabilityNotice}</span></div>}
      {!gate.allowed && taskId && mode === "review" && !diff && !capabilityNotice && <div className="git-capability-note"><strong>Project actions paused</strong><span>{gate.reason}</span></div>}
      {unresolvedCommandId && <div className="git-uncertainty-lock"><strong>Git actions locked</strong><span>Command {unresolvedCommandId} must be reconciled before another project mutation.</span></div>}
      {notice && <OperationReceipt notice={notice} onDismiss={() => setNotice(undefined)} onReconcile={() => void reconcileUncertain()} reconciling={reconciling} />}
      {error && mode === "review" && <div className="tool-panel-error">{error}</div>}

      {mode === "review" && (diff ? (
        <>
          {isTaskDiff(diff) && <div className="diff-section-ledger">{diff.sections.map((section) => <span className={`scope-${section.scope}`} key={section.scope}>{section.scope}{section.binary ? " · binary" : ""}</span>)}</div>}
          <DiffViewer diff={diff} mode={diffMode} />
          {diffLoading && <div className="git-review-loading" role="status">Refreshing diff…</div>}
        </>
      ) : (
        <div className="git-review-list">
          {changes && "error" in changes && changes.error && <div className="tool-empty"><strong>Git unavailable here</strong><span>{changes.error}</span></div>}
          {changes && !("error" in changes && changes.error) && changes.files.length === 0 && <div className="tool-empty"><strong>Working tree clean</strong><span>No staged, modified, or untracked files.</span></div>}
          {(["staged", "working", "untracked"] as const).map((scope) => {
            const items = groups[scope];
            if (!items.length) return null;
            const selectedCount = items.filter((item) => selection.has(item.id)).length;
            const allSelected = selectedCount === items.length;
            return (
              <section className={`git-review-group git-review-${scope}`} key={scope}>
                <header>
                  <label title={`Select all ${GIT_SCOPE_LABELS[scope].title.toLowerCase()} changes`}>
                    <input type="checkbox" checked={allSelected} ref={(node) => { if (node) node.indeterminate = selectedCount > 0 && !allSelected; }} onChange={() => toggleGroup(scope)} aria-label={`Select all ${GIT_SCOPE_LABELS[scope].title.toLowerCase()} changes`} />
                  </label>
                  <div><strong>{GIT_SCOPE_LABELS[scope].title}</strong><small>{GIT_SCOPE_LABELS[scope].detail}</small></div>
                  <span>{selectedCount ? `${selectedCount}/` : ""}{items.length}</span>
                </header>
                <div>
                  {items.map((item) => {
                    const label = gitItemLabel(item);
                    return (
                      <div className={`change-row${activeItem?.id === item.id ? " selected" : ""}`} key={item.id}>
                        <label className="change-select" title={`Select ${item.path} (${scope})`}><input type="checkbox" checked={selection.has(item.id)} onChange={() => toggleItem(item.id)} aria-label={`Select ${item.path} in ${GIT_SCOPE_LABELS[scope].title}`} /></label>
                        <button onClick={() => void openDiff(item)} title={`Review ${GIT_SCOPE_LABELS[scope].title.toLowerCase()} diff for ${item.path}`}>
                          <span className={`change-status change-status-${label.toLowerCase()}`}>{label}</span>
                          <span title={item.path}><strong>{basename(item.path)}</strong><small>{item.originalPath ? `${item.originalPath} → ${item.path}` : item.path.includes("/") ? item.path.slice(0, -(basename(item.path).length + 1)) : ""}</small></span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
          {selection.size > 0 && <div className="git-selection-summary" role="status"><strong>{selection.size} change{selection.size === 1 ? "" : "s"} selected</strong><span>Staged and working copies of one path stay distinct.</span><button onClick={() => setSelection(new Set())}>Clear</button></div>}
          {statusLoading && !changes && <div className="tool-loading">Reading Git status…</div>}
        </div>
      ))}

      {mode === "checkpoints" && (checkpointDetail ? (
        <div className="checkpoint-detail-view">
          <div className="checkpoint-separation-note"><strong>Files only</strong><span>Restoring this checkpoint never rewinds messages, model sessions, approvals, or task events.</span></div>
          <div className="checkpoint-detail-meta">
            <div><span>Captured</span><strong>{new Date(checkpointDetail.checkpoint.createdAt).toLocaleString()}</strong></div>
            <div><span>Association</span><strong>rev {checkpointDetail.checkpoint.association.taskRevision} · event {checkpointDetail.checkpoint.association.eventSeq}{checkpointDetail.checkpoint.association.turnId ? ` · turn ${checkpointDetail.checkpoint.association.turnId}` : ""}</strong></div>
            <div><span>Source</span><strong>HEAD {shortOid(checkpointDetail.checkpoint.source.headOid)} · index {shortOid(checkpointDetail.checkpoint.source.indexTree)}</strong></div>
          </div>
          <section className="checkpoint-manifest">
            <header>
              <div>
                <strong>Layered file manifest</strong>
                <small>{checkpointDetail.checkpoint.coverage === "project_delta" ? "Full project delta · includes later-created changed paths in the immutable preview" : "Selected-file safety snapshot · never expands beyond these paths"}</small>
              </div>
              <span>{checkpointPaths.size}/{checkpointDetail.manifest.length}</span>
              {checkpointDetail.checkpoint.coverage === "project_delta" && <button className={checkpointFullRestore ? "active" : ""} onClick={() => { setCheckpointFullRestore(true); setCheckpointPaths(new Set(checkpointDetail.manifest.map((item) => item.path))); }}>Full delta</button>}
            </header>
            {checkpointDetail.manifest.map((item) => (
              <label key={item.path}>
                <input type="checkbox" checked={checkpointPaths.has(item.path)} onChange={() => { setCheckpointFullRestore(false); setCheckpointPaths((current) => { const next = new Set(current); next.has(item.path) ? next.delete(item.path) : next.add(item.path); return next; }); }} />
                <code>{item.path}</code><span>{item.status}</span>
                <small className={item.index.exists ? "exists" : "absent"}>index {item.index.exists ? `${readableBytes(item.index.size ?? 0)} · ${shortOid(item.index.sha256)}` : "absent"}</small>
                <small className={item.worktree.exists ? "exists" : "absent"}>worktree {item.worktree.exists ? `${readableBytes(item.worktree.size ?? 0)} · ${shortOid(item.worktree.sha256)}` : "absent"}</small>
              </label>
            ))}
          </section>
          {checkpointDetail.patchTruncated && <div className="diff-view-warning">This display patch is truncated. Restore remains blocked unless the server can issue a separate complete immutable preview.</div>}
          <div className="checkpoint-patch"><UnifiedDiff patch={patchForCheckpoint || "# No textual patch for this layer."} /></div>
          <div className="checkpoint-restorebar">
            <span>{checkpointDetail.checkpoint.restorable ? checkpointFullRestore ? "Full project delta: preview may include changed paths created after capture" : `${checkpointPaths.size} exact path${checkpointPaths.size === 1 ? "" : "s"} selected` : checkpointDetail.checkpoint.reason ?? "This checkpoint is inspect-only."}</span>
            <button className="danger" disabled={!mutationsAllowed || !checkpointDetail.checkpoint.restorable || (!checkpointPaths.size && !checkpointFullRestore) || Boolean(actionBusy)} onClick={() => void requestRestorePreview()}>Preview file restore</button>
          </div>
          {checkpointDetailLoading && <div className="git-review-loading">Loading checkpoint…</div>}
        </div>
      ) : (
        <div className="file-checkpoint-list">
          <div className="checkpoint-separation-note"><strong>File checkpoints are not conversation checkpoints</strong><span>They capture exact Git index and worktree layers for this task. Restoring one changes files only.</span></div>
          <form className="checkpoint-create" onSubmit={(event) => { event.preventDefault(); void createCheckpoint(); }}>
            <input value={checkpointLabel} onChange={(event) => setCheckpointLabel(event.target.value)} placeholder="Checkpoint label (optional)" aria-label="File checkpoint label" />
            <button disabled={!mutationsAllowed || Boolean(actionBusy)} title={!gate.allowed ? gate.reason : "Capture current project file layers"}>{actionBusy === "checkpoint-create" ? "Capturing…" : "Create file checkpoint"}</button>
          </form>
          {checkpointsError && <div className="tool-panel-error">{checkpointsError}</div>}
          {checkpointList?.checkpoints.map((checkpoint) => <CheckpointCard key={checkpoint.checkpointId} checkpoint={checkpoint} selected={false} onOpen={() => void openCheckpoint(checkpoint)} />)}
          {checkpointList && !checkpointList.checkpoints.length && <div className="tool-empty"><strong>No file checkpoints yet</strong><span>Create one before a risky change, or inspect automatic safety checkpoints after discard and restore operations.</span></div>}
          {checkpointsLoading && !checkpointList && <div className="tool-loading">Loading file checkpoints…</div>}
        </div>
      ))}

      {commitOpen && isTaskStatus(changes) && <CommitDialog message={commitMessage} stagedCount={groups.staged.length} indexTree={changes.indexTree} busy={actionBusy === "commit"} error={commitError} onMessage={setCommitMessage} onCancel={() => setCommitOpen(false)} onCommit={() => void commit()} />}
      {destructive && <DestructivePreview state={destructive} busy={actionBusy === "git.discard" || actionBusy === "checkpoint.restore-files"} onChange={(confirmation) => setDestructive((current) => current ? { ...current, confirmation, validationError: undefined } : current)} onCancel={() => { if (!destructive.locked) setDestructive(undefined); }} onRefresh={refreshDestructive} onConfirm={() => void confirmDestructive()} />}
    </section>
  );
}
