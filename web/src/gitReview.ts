import type { GitChange, GitMutationEffect, GitMutationPreview } from "./types";

export type GitReviewScope = "staged" | "working" | "untracked";

export interface GitReviewItem {
  id: string;
  scope: GitReviewScope;
  path: string;
  originalPath?: string;
  status: string;
  change: GitChange;
}

export interface GitReviewGroups {
  staged: GitReviewItem[];
  working: GitReviewItem[];
  untracked: GitReviewItem[];
}

export function gitReviewItemId(scope: GitReviewScope, path: string): string {
  return `${scope}:${path}`;
}

function scopeItem(change: GitChange, scope: GitReviewScope, status: string): GitReviewItem {
  return {
    id: gitReviewItemId(scope, change.path),
    scope,
    path: change.path,
    ...(change.originalPath ? { originalPath: change.originalPath } : {}),
    status,
    change,
  };
}

/** A partially staged path intentionally appears in both staged and working. */
export function groupGitChanges(files: GitChange[]): GitReviewGroups {
  const groups: GitReviewGroups = { staged: [], working: [], untracked: [] };
  for (const change of files) {
    if (change.untracked || change.status === "??") {
      groups.untracked.push(scopeItem(change, "untracked", "?"));
      continue;
    }
    const indexStatus = change.indexStatus.trim();
    const worktreeStatus = change.worktreeStatus.trim();
    if (indexStatus && indexStatus !== "?") groups.staged.push(scopeItem(change, "staged", indexStatus));
    if (worktreeStatus && worktreeStatus !== "?") groups.working.push(scopeItem(change, "working", worktreeStatus));
  }
  for (const group of Object.values(groups) as GitReviewItem[][]) {
    group.sort((left: GitReviewItem, right: GitReviewItem) => left.path.localeCompare(right.path));
  }
  return groups;
}

export function reconcileGitSelection(selection: ReadonlySet<string>, groups: GitReviewGroups): Set<string> {
  const available = new Set(Object.values(groups).flat().map((item) => item.id));
  return new Set([...selection].filter((id) => available.has(id)));
}

export function selectedGitPaths(selection: ReadonlySet<string>, scope: GitReviewScope): string[] {
  const prefix = `${scope}:`;
  return [...selection]
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length))
    .sort();
}

export function selectedGitPathUnion(
  selection: ReadonlySet<string>,
  scopes: readonly GitReviewScope[],
): string[] {
  return [...new Set(scopes.flatMap((scope) => selectedGitPaths(selection, scope)))].sort();
}

/** Only a manual whole-project checkpoint may ask the server to expand full coverage. */
export function checkpointRestoreRequest(
  coverage: "project_delta" | "selected_paths",
  fullCoverage: boolean,
  selectedPaths: readonly string[],
): { paths?: string[]; fullCoverage: boolean } {
  if (coverage === "project_delta" && fullCoverage) return { fullCoverage: true };
  return { paths: sorted(selectedPaths), fullCoverage: false };
}

export function gitMutationGate(input: {
  taskId?: string;
  taskBoundStatus: boolean;
  taskStatus?: string;
  archived?: boolean;
}): { allowed: boolean; reason: string } {
  if (!input.taskId) return { allowed: false, reason: "Start or open a task to use durable Git actions." };
  if (!input.taskBoundStatus) return { allowed: false, reason: "Task-bound Git controls are unavailable; review remains read-only." };
  if (input.archived) return { allowed: false, reason: "Restore this archived task before changing project files." };
  if (input.taskStatus === "running") return { allowed: false, reason: "Stop the running task before changing project files." };
  if (input.taskStatus === "interrupted") {
    return { allowed: false, reason: "Recover or resolve this interrupted task first, or open a new terminal task for project mutations; its verified scheduler frontier must remain valid." };
  }
  if (!input.taskStatus || !["ok", "error", "stopped"].includes(input.taskStatus)) {
    return { allowed: false, reason: "This task is not in a state that permits project file changes." };
  }
  return { allowed: true, reason: "" };
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

export function validateMutationPreview(
  preview: GitMutationPreview,
  expected: {
    taskId: string;
    action: GitMutationPreview["action"];
    paths?: readonly string[];
    checkpointId?: string;
    scope?: "working" | "all";
    now?: number;
  },
): string | undefined {
  if (preview.protocol !== "spaghedag.mutation-preview" || preview.version !== 1) return "The server returned an unsupported preview.";
  if (preview.taskId !== expected.taskId || preview.action !== expected.action) return "The preview does not match this task or action.";
  if (typeof preview.projectId !== "string" || !preview.projectId.trim()) return "The preview is missing its bound project identity.";
  if ((preview.checkpointId ?? undefined) !== (expected.checkpointId ?? undefined)) return "The preview does not match the selected checkpoint.";
  if (preview.action === "git.discard" && (preview.scope !== "working" && preview.scope !== "all")) return "The discard preview is missing its Git layer scope.";
  if (preview.action === "git.discard" && expected.scope && preview.scope !== expected.scope) return "The preview does not match the requested Git layer scope.";
  if (preview.action === "checkpoint.restore-files" && preview.scope !== undefined) return "The restore preview contains an invalid Git layer scope.";
  if (preview.truncated !== false) return "The preview is incomplete. This action is blocked.";
  if (
    typeof preview.previewToken !== "string"
    || !preview.previewToken.trim()
    || typeof preview.workspaceHash !== "string"
    || !preview.workspaceHash.trim()
    || typeof preview.confirmationText !== "string"
    || !preview.confirmationText.trim()
    || typeof preview.patch !== "string"
  ) return "The preview is missing its immutable safety evidence.";
  if (!Number.isSafeInteger(preview.taskRevision) || preview.taskRevision < 0) return "The preview has an invalid task revision.";
  if (!Number.isFinite(preview.createdAt) || !Number.isFinite(preview.expiresAt) || preview.createdAt >= preview.expiresAt || preview.expiresAt <= (expected.now ?? Date.now())) return "The preview has expired or has invalid timestamps. Generate a fresh preview.";
  if (!preview.selection || (preview.selection.mode !== "explicit" && preview.selection.mode !== "full_coverage") || !Array.isArray(preview.selection.requestedPaths)) {
    return "The preview is missing its token-bound selection.";
  }
  if (
    preview.selection.requestedPaths.some((path) => typeof path !== "string" || !path.trim())
    || new Set(preview.selection.requestedPaths).size !== preview.selection.requestedPaths.length
    || !Array.isArray(preview.paths)
    || preview.paths.some((path) => typeof path !== "string" || !path.trim())
    || new Set(preview.paths).size !== preview.paths.length
  ) return "The preview contains an invalid or duplicate path.";
  if (expected.paths) {
    if (preview.selection.mode !== "explicit" || JSON.stringify(sorted(preview.selection.requestedPaths)) !== JSON.stringify(sorted(expected.paths))) {
      return "The preview selection differs from the requested paths.";
    }
    const requested = new Set(expected.paths);
    if (preview.paths.some((path) => !requested.has(path))) return "The preview affects a path outside the requested selection.";
    if (preview.action === "git.discard" && JSON.stringify(sorted(preview.paths)) !== JSON.stringify(sorted(expected.paths))) {
      return "The discard preview paths differ from the requested selection.";
    }
  } else if (preview.selection.mode !== "full_coverage") {
    return "The preview is not bound to the requested full checkpoint coverage.";
  }
  if (!Array.isArray(preview.effects) || preview.effects.length !== preview.paths.length) return "The preview does not describe every file effect. This action is blocked.";
  if (preview.effects.some((effect) => (
    !effect
    || typeof effect.path !== "string"
    || !effect.path.trim()
    || !["create", "modify", "delete"].includes(effect.operation)
    || typeof effect.tracked !== "boolean"
  ))) return "The preview contains an invalid file effect. This action is blocked.";
  const effectPaths = preview.effects.map((effect) => effect.path);
  if (new Set(effectPaths).size !== effectPaths.length || JSON.stringify(sorted(effectPaths)) !== JSON.stringify(sorted(preview.paths))) {
    return "The preview file effects do not match its paths. This action is blocked.";
  }
  return undefined;
}

export function gitEffectPresentation(effect: GitMutationEffect): { title: string; detail: string; tone: "create" | "modify" | "delete" } {
  if (effect.operation === "delete") {
    return {
      title: effect.tracked ? "Delete tracked file" : "Delete untracked file",
      detail: effect.tracked
        ? "The file will no longer exist in the resulting working tree."
        : "The untracked file will be removed after a restorable safety checkpoint is captured.",
      tone: "delete",
    };
  }
  if (effect.operation === "create") {
    return {
      title: effect.tracked ? "Recreate tracked file" : "Recreate untracked file",
      detail: effect.tracked
        ? "The file will be restored into the working tree."
        : "The checkpoint will recreate this file outside the Git index.",
      tone: "create",
    };
  }
  return {
    title: effect.tracked ? "Replace tracked file" : "Replace untracked file",
    detail: "The file contents and metadata will be restored to the previewed state.",
    tone: "modify",
  };
}
