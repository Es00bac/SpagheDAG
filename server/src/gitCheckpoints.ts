import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  FileCheckpointBundle,
  FileCheckpointManifestEntry,
  FileCheckpointRecord,
  FileSnapshotLayer,
  GitStateIdentity,
  GitStatusFile,
  MutationPreviewRecord,
  ProjectRecord,
  RunRecord,
  TaskGitStatus,
} from "./types.js";
import { canonicalJson } from "./runtimeJournal.js";
import {
  assertNoConfiguredGitFilters,
  runGitSafely,
  SafeGitPolicyError,
} from "./safeGit.js";

export const MAX_GIT_PATHS = 100;
export const MAX_CHECKPOINT_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_CHECKPOINT_BLOB_BYTES = 16 * 1024 * 1024;
export const MAX_CHECKPOINT_PATCH_BYTES = 3 * 1024 * 1024;
export const PREVIEW_TTL_MS = 10 * 60 * 1_000;
export const MAX_GIT_STATUS_ENTRIES = 2_000;

const GIT_OUTPUT_LIMIT = 24 * 1024 * 1024;
const UNSAFE_GIT_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
  "index.lock",
] as const;

export class GitContractError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus = 409,
  ) {
    super(message);
  }
}

interface GitWorkspace {
  taskId: string;
  projectId: string;
  root: string;
  repositoryRoot: string;
  gitDir: string;
}

interface GitResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitDiffView {
  protocol: "spaghedag.git-diff";
  version: 1;
  taskId: string;
  projectId: string;
  path: string;
  scope: "working" | "staged" | "both";
  sections: Array<{
    scope: "working" | "staged" | "untracked";
    patch: string;
    binary: boolean;
  }>;
  patch: string;
  truncated: boolean;
  originalPath?: string;
}

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function contained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function redactGitError(workspace: GitWorkspace | undefined, value: Buffer): string {
  let message = value.toString("utf8").trim() || "Git command failed";
  if (workspace) {
    for (const absolute of [workspace.root, workspace.repositoryRoot, workspace.gitDir]) {
      message = message.split(absolute).join("[project]");
    }
  }
  return message.slice(0, 2_000);
}

function invokeGit(
  cwd: string,
  args: string[],
  input?: Buffer,
  accept: readonly number[] = [0],
): GitResult {
  try {
    return runGitSafely(cwd, args, { input, accept, maxBuffer: GIT_OUTPUT_LIMIT });
  } catch (error) {
    if (error instanceof SafeGitPolicyError) {
      throw new GitContractError(error.code, error.message);
    }
    throw error;
  }
}

function rejectConfiguredFilters(workspace: GitWorkspace, paths: string[]): void {
  try {
    assertNoConfiguredGitFilters(workspace.root, paths);
  } catch (error) {
    if (error instanceof SafeGitPolicyError) {
      throw new GitContractError(error.code, error.message);
    }
    throw error;
  }
}

function lstatMaybe(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readRegularFileBounded(target: string, limit?: number): { bytes: Buffer; stat: fs.Stats } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = fs.openSync(target, flags);
  try {
    const before = fs.fstatSync(handle);
    if (!before.isFile()) throw new GitContractError("unsupported_path", "selected path is not a regular file");
    if (limit !== undefined && before.size > limit) {
      throw new GitContractError("checkpoint_limit", `file exceeds the ${limit}-byte checkpoint limit`);
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const read = fs.readSync(handle, bytes, offset, bytes.byteLength - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const after = fs.fstatSync(handle);
    if (
      offset !== before.size
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
    ) {
      throw new GitContractError("workspace_drift", "file changed while its checkpoint content was read");
    }
    return { bytes, stat: before };
  } finally {
    fs.closeSync(handle);
  }
}

function hashRegularFile(target: string): { size: number; sha256: string; mode: number } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = fs.openSync(target, flags);
  try {
    const before = fs.fstatSync(handle);
    if (!before.isFile()) throw new GitContractError("unsupported_path", "selected path is not a regular file");
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const read = fs.readSync(handle, buffer, 0, buffer.byteLength, null);
      if (read === 0) break;
      total += read;
      digest.update(buffer.subarray(0, read));
    }
    const after = fs.fstatSync(handle);
    if (
      total !== before.size
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
    ) {
      throw new GitContractError("workspace_drift", "file changed while its identity was hashed");
    }
    return { size: total, sha256: digest.digest("hex"), mode: before.mode & 0o777 };
  } finally {
    fs.closeSync(handle);
  }
}

function gitText(cwd: string, args: string[]): string {
  return invokeGit(cwd, args).stdout.toString("utf8");
}

function canonicalSelectedPath(value: string): string {
  if (!value || value.includes("\0") || path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) {
    throw new GitContractError("invalid_path", "Git paths must be non-empty and project-relative", 400);
  }
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new GitContractError("invalid_path", "Git paths may not contain empty, dot, or parent components", 400);
  }
  return value;
}

function validatePathList(paths: string[]): string[] {
  if (paths.length < 1 || paths.length > MAX_GIT_PATHS) {
    throw new GitContractError("invalid_paths", `select between 1 and ${MAX_GIT_PATHS} exact files`, 400);
  }
  const normalized = paths.map(canonicalSelectedPath);
  if (new Set(normalized).size !== normalized.length) {
    throw new GitContractError("invalid_paths", "duplicate Git paths are not allowed", 400);
  }
  return normalized;
}

function projectPath(workspace: GitWorkspace, relative: string, allowMissing = true): string {
  canonicalSelectedPath(relative);
  const target = path.resolve(workspace.root, ...relative.split("/"));
  if (!contained(workspace.root, target)) {
    throw new GitContractError("path_outside_project", "selected path escapes the trusted project");
  }
  let cursor = workspace.root;
  const segments = relative.split("/");
  for (let index = 0; index < segments.length - 1; index += 1) {
    cursor = path.join(cursor, segments[index] as string);
    const parentStat = lstatMaybe(cursor);
    if (!parentStat) {
      if (allowMissing) continue;
      throw new GitContractError("unsupported_path", "checkpoint restore does not recreate missing directories");
    }
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new GitContractError("unsafe_symlink", "selected path crosses a symlink or non-directory parent");
    }
    const real = fs.realpathSync(cursor);
    if (!contained(workspace.root, real)) {
      throw new GitContractError("path_outside_project", "selected path resolves outside the trusted project");
    }
  }
  return target;
}

function parseBoolean(value: string): boolean {
  return /^(?:true|yes|on|1)$/i.test(value.trim());
}

/** Establish the immutable trusted-project boundary used by every task-bound route. */
export function taskGitWorkspace(
  run: RunRecord,
  project: ProjectRecord | undefined,
  opts: { mutation: boolean },
): GitWorkspace {
  if (!run.projectId || !project || project.id !== run.projectId) {
    throw new GitContractError("trusted_project_required", "Git operations require the task's bound trusted project");
  }
  if (project.trust !== "trusted" || project.archived || run.archived) {
    throw new GitContractError("project_unavailable", "the task's trusted project is archived or unavailable");
  }
  if (opts.mutation && run.status === "running") {
    throw new GitContractError("task_running", "Git mutations are disabled while the task is running");
  }
  if (opts.mutation && run.status === "interrupted") {
    throw new GitContractError(
      "task_recovery_unresolved",
      "Git mutations are disabled while an interrupted task may still have a recoverable execution frontier",
    );
  }
  if (!run.cwd) throw new GitContractError("trusted_project_required", "task has no bound workspace");
  const root = fs.realpathSync(project.root);
  if (fs.realpathSync(run.cwd) !== root) {
    throw new GitContractError("project_root_conflict", "task workspace no longer matches its immutable project root");
  }
  let repositoryRoot: string;
  let gitDir: string;
  try {
    repositoryRoot = fs.realpathSync(gitText(root, ["rev-parse", "--show-toplevel"]).trim());
    gitDir = fs.realpathSync(gitText(root, ["rev-parse", "--absolute-git-dir"]).trim());
  } catch {
    throw new GitContractError("git_repository_required", "trusted project is not inside a Git worktree");
  }
  if (!contained(repositoryRoot, root)) {
    throw new GitContractError("project_root_conflict", "trusted project is outside the detected Git worktree");
  }
  const workspace = { taskId: run.id, projectId: project.id, root, repositoryRoot, gitDir };
  if (!opts.mutation) return workspace;

  for (const marker of UNSAFE_GIT_MARKERS) {
    const markerPath = gitText(root, ["rev-parse", "--git-path", marker]).trim();
    if (lstatMaybe(path.resolve(root, markerPath))) {
      throw new GitContractError("unsafe_repository_state", `Git ${marker} state must be completed or aborted first`);
    }
  }
  const sparse = invokeGit(root, ["config", "--bool", "--get", "core.sparseCheckout"], undefined, [0, 1])
    .stdout.toString("utf8").trim();
  const sparsePath = gitText(root, ["rev-parse", "--git-path", "info/sparse-checkout"]).trim();
  if (parseBoolean(sparse) || lstatMaybe(path.resolve(root, sparsePath))) {
    throw new GitContractError("sparse_checkout_unsupported", "sparse-checkout worktrees are unsupported for Git mutations");
  }
  const index = invokeGit(root, ["ls-files", "-s", "-z", "--", "."]).stdout.toString("utf8");
  if (index.split("\0").some((entry) => entry.startsWith("160000 "))) {
    throw new GitContractError("submodule_unsupported", "projects containing Git submodules are unsupported for mutations");
  }
  const prefix = gitText(root, ["rev-parse", "--show-prefix"]).trim();
  if (prefix) {
    const globalStaged = invokeGit(repositoryRoot, [
      "diff-index", "--cached", "--name-only", "-z", "HEAD", "--",
    ])
      .stdout.toString("utf8").split("\0").filter(Boolean);
    if (globalStaged.some((relative) => !relative.startsWith(prefix))) {
      throw new GitContractError(
        "staged_outside_project",
        "the Git index contains staged paths outside this task's trusted project",
      );
    }
  }
  return workspace;
}

function projectRelativeGitPath(value: string, prefix: string): string {
  if (prefix && !value.startsWith(prefix)) {
    throw new GitContractError("path_outside_project", "Git returned a status path outside the trusted project");
  }
  return canonicalSelectedPath(prefix ? value.slice(prefix.length) : value);
}

function parsePorcelain(output: Buffer, prefix: string): GitStatusFile[] {
  const fields = output.toString("utf8").split("\0");
  const changes: GitStatusFile[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    if (field.length < 4) throw new GitContractError("git_status_invalid", "Git returned an invalid status record");
    const status = field.slice(0, 2);
    const filePath = projectRelativeGitPath(field.slice(3), prefix);
    const renamed = /[RC]/.test(status);
    const originalPath = renamed ? fields[index + 1] : undefined;
    if (renamed) {
      if (!originalPath) throw new GitContractError("git_status_invalid", "Git rename status omitted its source path");
      projectRelativeGitPath(originalPath, prefix);
      index += 1;
    }
    changes.push({
      path: filePath,
      ...(originalPath ? { originalPath: projectRelativeGitPath(originalPath, prefix) } : {}),
      status,
      indexStatus: status[0] ?? " ",
      worktreeStatus: status[1] ?? " ",
      staged: status[0] !== " " && status[0] !== "?",
      untracked: status === "??",
    });
  }
  return changes.sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
}

function worktreeIdentity(workspace: GitWorkspace, relative: string): Record<string, unknown> {
  const target = projectPath(workspace, relative);
  const stat = lstatMaybe(target);
  if (!stat) return { type: "absent" };
  if (stat.isSymbolicLink()) {
    return { type: "symlink", target: fs.readlinkSync(target), mode: stat.mode & 0o777 };
  }
  if (!stat.isFile()) return { type: stat.isDirectory() ? "directory" : "other", mode: stat.mode & 0o777 };
  const identity = hashRegularFile(target);
  return { type: "file", ...identity };
}

export function readTaskGitStatus(run: RunRecord, project: ProjectRecord): TaskGitStatus {
  const workspace = taskGitWorkspace(run, project, { mutation: false });
  rejectConfiguredFilters(workspace, ["."]);
  let headOid: string;
  try {
    headOid = gitText(workspace.root, ["rev-parse", "--verify", "HEAD"]).trim();
  } catch {
    throw new GitContractError("unborn_repository_unsupported", "repositories without an initial commit are unsupported");
  }
  const indexTree = gitText(workspace.root, ["write-tree"]).trim();
  const prefix = gitText(workspace.root, ["rev-parse", "--show-prefix"]).trim();
  const files = parsePorcelain(invokeGit(workspace.root, [
    "-c", "status.relativePaths=true", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".",
  ]).stdout, prefix);
  if (files.length > MAX_GIT_STATUS_ENTRIES) {
    throw new GitContractError(
      "status_limit",
      `project has ${files.length} changed paths; the fail-closed limit is ${MAX_GIT_STATUS_ENTRIES}`,
    );
  }
  const branch = gitText(workspace.root, ["branch", "--show-current"]).trim();
  const identities = files.map((file) => ({
    path: file.path,
    status: file.status,
    ...(file.originalPath ? { originalPath: file.originalPath } : {}),
    worktree: worktreeIdentity(workspace, file.path),
  }));
  const workspaceHash = sha256(canonicalJson({ headOid, indexTree, files: identities }));
  return {
    protocol: "spaghedag.git-status",
    version: 1,
    taskId: run.id,
    projectId: project.id,
    ...(branch ? { branch } : {}),
    headOid,
    indexTree,
    workspaceHash,
    files,
  };
}

function exactStatusSelection(status: TaskGitStatus, paths: string[]): GitStatusFile[] {
  const selected = validatePathList(paths);
  const byPath = new Map(status.files.map((file) => [file.path, file]));
  return selected.map((item) => {
    const file = byPath.get(item);
    if (!file) throw new GitContractError("selection_drift", `selected path is not an exact current Git status entry: ${item}`);
    if (/[RCU]/.test(file.status)) {
      throw new GitContractError("status_unsupported", `rename, copy, and unmerged status is unsupported: ${item}`);
    }
    return file;
  });
}

function selectedArgs(paths: string[]): string[] {
  return ["--", ...paths];
}

function appendWithinLimit(chunks: Buffer[], value: Buffer): boolean {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  if (size + value.byteLength > MAX_CHECKPOINT_PATCH_BYTES) return false;
  chunks.push(value);
  return true;
}

function untrackedDisplayPatch(workspace: GitWorkspace, relative: string): Buffer {
  const target = projectPath(workspace, relative);
  const stat = lstatMaybe(target);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new GitContractError("unsafe_untracked", `untracked path is not a regular file: ${relative}`);
  }
  if (stat.size > MAX_CHECKPOINT_FILE_BYTES) {
    throw new GitContractError("checkpoint_limit", `file exceeds the ${MAX_CHECKPOINT_FILE_BYTES}-byte checkpoint limit: ${relative}`);
  }
  const { bytes } = readRegularFileBounded(target, MAX_CHECKPOINT_FILE_BYTES);
  if (bytes.includes(0)) {
    return Buffer.from(`diff --git a/${relative} b/${relative}\nBinary untracked file ${relative} (sha256 ${sha256(bytes)}, ${bytes.byteLength} bytes)\n`);
  }
  const text = bytes.toString("utf8");
  const lines = text.split("\n");
  return Buffer.from([
    `diff --git a/${relative} b/${relative}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relative}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n"));
}

function diffParts(
  workspace: GitWorkspace,
  selected: GitStatusFile[],
  scope: "working" | "staged" | "both",
): Array<{ scope: "working" | "staged" | "untracked"; bytes: Buffer; binary: boolean }> {
  const paths = selected.map((file) => file.path);
  rejectConfiguredFilters(workspace, paths);
  const parts: Array<{ scope: "working" | "staged" | "untracked"; bytes: Buffer; binary: boolean }> = [];
  if (scope === "staged" || scope === "both") {
    const bytes = invokeGit(workspace.root, ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", ...selectedArgs(paths)]).stdout;
    if (bytes.byteLength) parts.push({ scope: "staged", bytes, binary: bytes.includes(Buffer.from("GIT binary patch")) });
  }
  if (scope === "working" || scope === "both") {
    const tracked = selected.filter((file) => !file.untracked).map((file) => file.path);
    if (tracked.length) {
      const bytes = invokeGit(workspace.root, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", ...selectedArgs(tracked)]).stdout;
      if (bytes.byteLength) parts.push({ scope: "working", bytes, binary: bytes.includes(Buffer.from("GIT binary patch")) });
    }
    for (const file of selected.filter((candidate) => candidate.untracked)) {
      const bytes = untrackedDisplayPatch(workspace, file.path);
      parts.push({ scope: "untracked", bytes, binary: bytes.includes(Buffer.from("Binary untracked")) });
    }
  }
  return parts;
}

export function readTaskGitDiff(
  run: RunRecord,
  project: ProjectRecord,
  requestedPath: string,
  scope: "working" | "staged" | "both",
): GitDiffView {
  const workspace = taskGitWorkspace(run, project, { mutation: false });
  const status = readTaskGitStatus(run, project);
  const [pathValue] = validatePathList([requestedPath]);
  const selected = status.files.find((file) => file.path === pathValue);
  if (!selected) throw new GitContractError("selection_drift", "selected path is not a current change");
  const parts = diffParts(workspace, [selected], scope);
  const chunks: Buffer[] = [];
  let truncated = false;
  for (const part of parts) {
    const labeled = Buffer.concat([Buffer.from(`# ${part.scope}\n`), part.bytes]);
    if (!appendWithinLimit(chunks, labeled)) {
      truncated = true;
      break;
    }
  }
  return {
    protocol: "spaghedag.git-diff",
    version: 1,
    taskId: run.id,
    projectId: project.id,
    path: selected.path,
    scope,
    sections: parts.map((part) => ({
      scope: part.scope,
      patch: part.bytes.byteLength <= MAX_CHECKPOINT_PATCH_BYTES
        ? part.bytes.toString("utf8")
        : part.bytes.subarray(0, MAX_CHECKPOINT_PATCH_BYTES).toString("utf8"),
      binary: part.binary,
    })),
    patch: chunks.length ? Buffer.concat(chunks).toString("utf8") : "No patch for this file.",
    truncated,
    ...(selected.originalPath ? { originalPath: selected.originalPath } : {}),
  };
}

function indexLayer(workspace: GitWorkspace, relative: string): { layer: FileSnapshotLayer; bytes?: Buffer } {
  const output = invokeGit(workspace.root, ["ls-files", "-s", "-z", "--", relative]).stdout.toString("utf8");
  const entries = output.split("\0").filter(Boolean);
  if (entries.length === 0) return { layer: { exists: false } };
  if (entries.length !== 1) throw new GitContractError("unmerged_unsupported", `unmerged index entry is unsupported: ${relative}`);
  const match = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t([\s\S]+)$/.exec(entries[0] as string);
  const prefix = gitText(workspace.root, ["rev-parse", "--show-prefix"]).trim();
  if (
    !match
    || match[3] !== "0"
    || match[4] !== `${prefix}${relative}`
    || (match[1] !== "100644" && match[1] !== "100755")
  ) {
    throw new GitContractError("index_state_unsupported", `unsupported index entry: ${relative}`);
  }
  const size = Number(gitText(workspace.root, ["cat-file", "-s", match[2] as string]).trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_CHECKPOINT_FILE_BYTES) {
    throw new GitContractError("checkpoint_limit", `index blob exceeds the checkpoint file limit: ${relative}`);
  }
  const bytes = invokeGit(workspace.root, ["cat-file", "blob", match[2] as string]).stdout;
  return {
    layer: {
      exists: true,
      mode: match[1],
      gitOid: match[2],
      size: bytes.byteLength,
      sha256: sha256(bytes),
    },
    bytes,
  };
}

function worktreeLayer(workspace: GitWorkspace, relative: string): { layer: FileSnapshotLayer; bytes?: Buffer } {
  const target = projectPath(workspace, relative);
  const stat = lstatMaybe(target);
  if (!stat) return { layer: { exists: false } };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GitContractError("unsupported_path", `checkpoints support only regular files: ${relative}`);
  }
  if (stat.size > MAX_CHECKPOINT_FILE_BYTES) {
    throw new GitContractError("checkpoint_limit", `file exceeds the ${MAX_CHECKPOINT_FILE_BYTES}-byte checkpoint limit: ${relative}`);
  }
  const { bytes } = readRegularFileBounded(target, MAX_CHECKPOINT_FILE_BYTES);
  return {
    layer: {
      exists: true,
      mode: stat.mode & 0o111 ? "100755" : "100644",
      size: bytes.byteLength,
      sha256: sha256(bytes),
    },
    bytes,
  };
}

export interface CheckpointCaptureOptions {
  checkpointId?: string;
  label?: string;
  automatic: boolean;
  commandId: string;
  taskRevision: number;
  eventSeq: number;
  turnId?: string;
  paths?: string[];
  now?: number;
  /** Focused-test seam for proving mid-capture state changes fail closed. */
  afterLayerCapture?: () => void;
}

export function captureFileCheckpoint(
  run: RunRecord,
  project: ProjectRecord,
  options: CheckpointCaptureOptions,
): FileCheckpointBundle {
  const workspace = taskGitWorkspace(run, project, { mutation: true });
  const status = readTaskGitStatus(run, project);
  const paths = options.paths ? validatePathList(options.paths) : status.files.map((file) => file.path);
  if (paths.length === 0) throw new GitContractError("no_changes", "there are no changed files to checkpoint");
  const byPath = new Map(status.files.map((file) => [file.path, file]));
  if (!options.paths) exactStatusSelection(status, paths);
  const blobs = new Map<string, Buffer>();
  const manifest: FileCheckpointManifestEntry[] = [];
  let bytesTotal = 0;
  for (const relative of paths) {
    canonicalSelectedPath(relative);
    const statusFile = byPath.get(relative);
    if (statusFile && /[RCU]/.test(statusFile.status)) {
      throw new GitContractError("status_unsupported", `rename, copy, and unmerged status is unsupported: ${relative}`);
    }
    const index = indexLayer(workspace, relative);
    const worktree = worktreeLayer(workspace, relative);
    for (const content of [index.bytes, worktree.bytes]) {
      if (!content) continue;
      const digest = sha256(content);
      if (!blobs.has(digest)) {
        bytesTotal += content.byteLength;
        if (bytesTotal > MAX_CHECKPOINT_BLOB_BYTES) {
          throw new GitContractError("checkpoint_limit", `checkpoint exceeds the ${MAX_CHECKPOINT_BLOB_BYTES}-byte aggregate blob limit`);
        }
        blobs.set(digest, content);
      }
    }
    manifest.push({
      path: relative,
      status: statusFile?.status ?? "  ",
      index: index.layer,
      worktree: worktree.layer,
    });
  }
  options.afterLayerCapture?.();
  const selectedStatus = paths.flatMap((relative) => {
    const file = byPath.get(relative);
    return file ? [file] : [];
  });
  const staged = diffParts(workspace, selectedStatus, "staged").find((part) => part.scope === "staged")?.bytes ?? Buffer.alloc(0);
  const workingParts = diffParts(workspace, selectedStatus, "working");
  const working = Buffer.concat(workingParts.map((part) => part.bytes));
  const patchTruncated = staged.byteLength > MAX_CHECKPOINT_PATCH_BYTES || working.byteLength > MAX_CHECKPOINT_PATCH_BYTES;
  const finalStatus = readTaskGitStatus(run, project);
  if (canonicalJson(stateIdentity(finalStatus)) !== canonicalJson(stateIdentity(status))) {
    throw new GitContractError("workspace_drift", "Git/worktree state changed while the checkpoint was captured");
  }
  const createdAt = options.now ?? Date.now();
  const record: FileCheckpointRecord = {
    protocol: "spaghedag.file-checkpoint",
    version: 1,
    checkpointId: options.checkpointId ?? randomUUID(),
    taskId: run.id,
    projectId: project.id,
    ...(options.label ? { label: options.label } : {}),
    automatic: options.automatic,
    coverage: options.paths ? "selected_paths" : "project_delta",
    association: {
      taskRevision: options.taskRevision,
      eventSeq: options.eventSeq,
      ...(options.turnId ? { turnId: options.turnId } : {}),
    },
    source: {
      headOid: status.headOid,
      indexTree: status.indexTree,
      workspaceHash: status.workspaceHash,
    },
    counts: {
      paths: paths.length,
      staged: selectedStatus.filter((file) => file.staged).length,
      working: selectedStatus.filter((file) => file.worktreeStatus !== " " || file.untracked).length,
      untracked: selectedStatus.filter((file) => file.untracked).length,
      bytes: bytesTotal,
    },
    paths,
    restorable: true,
    createdByCommandId: options.commandId,
    createdAt,
  };
  return {
    checkpoint: record,
    payload: {
      manifest,
      stagedPatch: staged.subarray(0, MAX_CHECKPOINT_PATCH_BYTES).toString("utf8"),
      workingPatch: working.subarray(0, MAX_CHECKPOINT_PATCH_BYTES).toString("utf8"),
      patchTruncated,
    },
    blobs: [...blobs].map(([digest, bytes]) => ({ sha256: digest, bytes })),
  };
}

function effectForDiscard(file: GitStatusFile, scope: "working" | "all"): MutationPreviewRecord["effects"][number] | undefined {
  if (file.untracked) return { path: file.path, operation: "delete", tracked: false };
  if (scope === "working" && file.worktreeStatus === " ") return undefined;
  if (scope === "all" && file.indexStatus === "A") return { path: file.path, operation: "delete", tracked: true };
  if (scope === "all" && file.indexStatus === "D") return { path: file.path, operation: "create", tracked: true };
  if (file.worktreeStatus === "D") return { path: file.path, operation: "create", tracked: true };
  return { path: file.path, operation: "modify", tracked: true };
}

function previewSelectionHash(input: Omit<MutationPreviewRecord, "selectionHash" | "consumedByCommandId">): string {
  return sha256(canonicalJson(input));
}

export function createDiscardPreview(
  run: RunRecord,
  project: ProjectRecord,
  paths: string[],
  scope: "working" | "all",
  now = Date.now(),
): MutationPreviewRecord {
  const workspace = taskGitWorkspace(run, project, { mutation: true });
  const status = readTaskGitStatus(run, project);
  const selected = exactStatusSelection(status, paths);
  const effects = selected.flatMap((file) => {
    const effect = effectForDiscard(file, scope);
    return effect ? [effect] : [];
  });
  if (effects.length !== selected.length) {
    throw new GitContractError("selection_not_applicable", "every selected path must have a change affected by the discard scope");
  }
  // This also rejects directories, symlinks, and oversize untracked files.
  for (const file of selected.filter((candidate) => candidate.untracked)) untrackedDisplayPatch(workspace, file.path);
  const parts = diffParts(workspace, selected, scope === "all" ? "both" : "working");
  const labeled = parts.map((part) => Buffer.concat([Buffer.from(`# ${part.scope}\n`), part.bytes]));
  const patch = Buffer.concat(labeled);
  if (patch.byteLength > MAX_CHECKPOINT_PATCH_BYTES) {
    throw new GitContractError("preview_unavailable", "discard patch exceeds the complete preview limit");
  }
  const finalStatus = readTaskGitStatus(run, project);
  if (canonicalJson(stateIdentity(finalStatus)) !== canonicalJson(stateIdentity(status))) {
    throw new GitContractError("workspace_drift", "Git/worktree state changed while the discard preview was captured");
  }
  const base = {
    protocol: "spaghedag.mutation-preview" as const,
    version: 1 as const,
    previewToken: randomUUID(),
    action: "git.discard" as const,
    taskId: run.id,
    projectId: project.id,
    taskRevision: run.revision ?? 0,
    createdAt: now,
    expiresAt: now + PREVIEW_TTL_MS,
    workspaceHash: status.workspaceHash,
    confirmationText: `DISCARD ${effects.length} FILES`,
    selection: { mode: "explicit" as const, requestedPaths: selected.map((file) => file.path) },
    paths: selected.map((file) => file.path),
    effects,
    patch: patch.toString("utf8") || "No content change would be discarded.",
    truncated: false as const,
    scope,
  };
  return { ...base, selectionHash: previewSelectionHash(base) };
}

function layerSame(left: FileSnapshotLayer, right: FileSnapshotLayer): boolean {
  return left.exists === right.exists
    && left.mode === right.mode
    && left.size === right.size
    && left.sha256 === right.sha256;
}

function restoreEffect(
  current: FileCheckpointManifestEntry,
  target: FileCheckpointManifestEntry,
): MutationPreviewRecord["effects"][number] {
  const beforeExists = current.index.exists || current.worktree.exists;
  const afterExists = target.index.exists || target.worktree.exists;
  return {
    path: target.path,
    operation: beforeExists && !afterExists ? "delete" : !beforeExists && afterExists ? "create" : "modify",
    tracked: target.index.exists || current.index.exists,
  };
}

function layerPreviewLine(label: string, layer: FileSnapshotLayer): string {
  return layer.exists
    ? `${label}: sha256=${layer.sha256} size=${layer.size} mode=${layer.mode}`
    : `${label}: absent`;
}

function cleanHeadEntry(
  workspace: GitWorkspace,
  headOid: string,
  relative: string,
): { entry: FileCheckpointManifestEntry; blob?: { sha256: string; bytes: Buffer } } {
  const prefix = gitText(workspace.root, ["rev-parse", "--show-prefix"]).trim();
  const repositoryPath = `${prefix}${relative}`;
  const output = invokeGit(workspace.repositoryRoot, ["ls-tree", "-z", headOid, "--", repositoryPath])
    .stdout.toString("utf8");
  if (!output) {
    return {
      entry: { path: relative, status: "  ", index: { exists: false }, worktree: { exists: false } },
    };
  }
  const match = /^(\d{6}) (blob) ([0-9a-f]{40,64})\t([\s\S]+)\0$/.exec(output);
  if (!match || match[4] !== repositoryPath || (match[1] !== "100644" && match[1] !== "100755")) {
    throw new GitContractError("checkpoint_unavailable", `checkpoint baseline is not a regular file: ${relative}`);
  }
  const size = Number(gitText(workspace.repositoryRoot, ["cat-file", "-s", match[3] as string]).trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_CHECKPOINT_FILE_BYTES) {
    throw new GitContractError("checkpoint_limit", `baseline file exceeds the restore limit: ${relative}`);
  }
  const bytes = invokeGit(workspace.repositoryRoot, ["cat-file", "blob", match[3] as string]).stdout;
  const digest = sha256(bytes);
  const layer: FileSnapshotLayer = {
    exists: true,
    mode: match[1],
    gitOid: match[3],
    size: bytes.byteLength,
    sha256: digest,
  };
  return {
    entry: { path: relative, status: "  ", index: layer, worktree: { ...layer } },
    blob: { sha256: digest, bytes },
  };
}

/** Expand whole-project coverage with changes that appeared after capture. */
export function materializeRestoreTarget(
  run: RunRecord,
  project: ProjectRecord,
  target: FileCheckpointBundle,
  requestedPaths?: string[],
): FileCheckpointBundle {
  const workspace = taskGitWorkspace(run, project, { mutation: true });
  if (!target.checkpoint.restorable || target.checkpoint.taskId !== run.id || target.checkpoint.projectId !== project.id) {
    throw new GitContractError("checkpoint_unavailable", "checkpoint is not a restorable file snapshot for this task and project");
  }
  const status = readTaskGitStatus(run, project);
  if (status.headOid !== target.checkpoint.source.headOid) {
    throw new GitContractError("workspace_drift", "checkpoint HEAD differs from the current repository HEAD");
  }
  const targetByPath = new Map(target.payload.manifest.map((entry) => [entry.path, entry]));
  let paths: string[];
  if (requestedPaths) {
    paths = validatePathList(requestedPaths);
    for (const relative of paths) {
      if (!targetByPath.has(relative)) {
        throw new GitContractError("invalid_paths", `path is not part of this checkpoint: ${relative}`, 400);
      }
    }
  } else if (target.checkpoint.coverage === "project_delta") {
    paths = [...new Set([...target.checkpoint.paths, ...status.files.map((file) => file.path)])]
      .sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
  } else {
    paths = [...target.checkpoint.paths];
  }
  if (paths.length < 1 || paths.length > MAX_GIT_PATHS) {
    throw new GitContractError(
      "checkpoint_limit",
      `restore coverage contains ${paths.length} paths; the fail-closed limit is ${MAX_GIT_PATHS}`,
    );
  }
  const blobs = new Map(target.blobs.map((blob) => [blob.sha256, blob.bytes]));
  const manifest = paths.map((relative) => {
    const existing = targetByPath.get(relative);
    if (existing) return existing;
    if (target.checkpoint.coverage !== "project_delta") {
      throw new GitContractError("checkpoint_corrupt", `selected checkpoint path is missing: ${relative}`);
    }
    const clean = cleanHeadEntry(workspace, target.checkpoint.source.headOid, relative);
    if (clean.blob) blobs.set(clean.blob.sha256, clean.blob.bytes);
    return clean.entry;
  });
  for (const entry of manifest) {
    if (entry.worktree.exists) projectPath(workspace, entry.path, false);
  }
  return {
    checkpoint: { ...target.checkpoint, paths },
    payload: { ...target.payload, manifest },
    blobs: [...blobs].map(([digest, bytes]) => ({ sha256: digest, bytes })),
  };
}

export function createRestorePreview(
  run: RunRecord,
  project: ProjectRecord,
  target: FileCheckpointBundle,
  requestedPaths: string[] | undefined,
  now = Date.now(),
): MutationPreviewRecord {
  target = materializeRestoreTarget(run, project, target, requestedPaths);
  const paths = target.checkpoint.paths;
  const targetByPath = new Map(target.payload.manifest.map((entry) => [entry.path, entry]));
  const status = readTaskGitStatus(run, project);
  if (status.headOid !== target.checkpoint.source.headOid) {
    throw new GitContractError("workspace_drift", "checkpoint HEAD differs from the current repository HEAD");
  }
  const current = captureFileCheckpoint(run, project, {
    automatic: true,
    commandId: "preview-only",
    taskRevision: run.revision ?? 0,
    eventSeq: 0,
    paths,
    now,
  });
  const currentByPath = new Map(current.payload.manifest.map((entry) => [entry.path, entry]));
  const effects: MutationPreviewRecord["effects"] = [];
  const lines: string[] = ["# File checkpoint restore plan"];
  for (const relative of paths) {
    const before = currentByPath.get(relative) as FileCheckpointManifestEntry;
    const after = targetByPath.get(relative) as FileCheckpointManifestEntry;
    if (layerSame(before.index, after.index) && layerSame(before.worktree, after.worktree)) continue;
    effects.push(restoreEffect(before, after));
    lines.push(
      `## ${relative}`,
      layerPreviewLine("current index", before.index),
      layerPreviewLine("target index", after.index),
      layerPreviewLine("current worktree", before.worktree),
      layerPreviewLine("target worktree", after.worktree),
    );
  }
  if (effects.length === 0) throw new GitContractError("no_changes", "workspace already matches the selected checkpoint files");
  const patch = lines.join("\n") + "\n";
  if (Buffer.byteLength(patch) > MAX_CHECKPOINT_PATCH_BYTES) {
    throw new GitContractError("preview_unavailable", "restore plan exceeds the complete preview limit");
  }
  const base = {
    protocol: "spaghedag.mutation-preview" as const,
    version: 1 as const,
    previewToken: randomUUID(),
    action: "checkpoint.restore-files" as const,
    taskId: run.id,
    projectId: project.id,
    taskRevision: run.revision ?? 0,
    createdAt: now,
    expiresAt: now + PREVIEW_TTL_MS,
    workspaceHash: status.workspaceHash,
    confirmationText: `RESTORE ${effects.length} FILES`,
    selection: {
      mode: requestedPaths ? "explicit" as const : "full_coverage" as const,
      requestedPaths: paths,
    },
    paths: effects.map((effect) => effect.path),
    effects,
    patch,
    truncated: false as const,
    checkpointId: target.checkpoint.checkpointId,
  };
  const finalStatus = readTaskGitStatus(run, project);
  if (canonicalJson(stateIdentity(finalStatus)) !== canonicalJson(stateIdentity(status))) {
    throw new GitContractError("workspace_drift", "Git/worktree state changed while the restore preview was captured");
  }
  return { ...base, selectionHash: previewSelectionHash(base) };
}

export function verifyPreviewRecord(preview: MutationPreviewRecord): boolean {
  const { selectionHash, consumedByCommandId: _consumed, ...base } = preview;
  return selectionHash === previewSelectionHash(base);
}

export function applyStage(workspace: GitWorkspace, paths: string[]): void {
  rejectConfiguredFilters(workspace, paths);
  invokeGit(workspace.root, ["add", ...selectedArgs(paths)]);
}

export function applyUnstage(workspace: GitWorkspace, paths: string[]): void {
  rejectConfiguredFilters(workspace, paths);
  invokeGit(workspace.root, ["restore", "--staged", ...selectedArgs(paths)]);
}

export function applyDiscard(
  workspace: GitWorkspace,
  selected: GitStatusFile[],
  scope: "working" | "all",
): void {
  const tracked = selected.filter((file) => !file.untracked).map((file) => file.path);
  const untracked = selected.filter((file) => file.untracked).map((file) => file.path);
  rejectConfiguredFilters(workspace, selected.map((file) => file.path));
  if (tracked.length) {
    if (scope === "all") {
      invokeGit(workspace.root, ["restore", "--source=HEAD", "--staged", "--worktree", ...selectedArgs(tracked)]);
    } else {
      invokeGit(workspace.root, ["restore", "--worktree", ...selectedArgs(tracked)]);
    }
  }
  for (const relative of untracked) {
    const target = projectPath(workspace, relative, false);
    const stat = lstatMaybe(target);
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CHECKPOINT_FILE_BYTES) {
      throw new GitContractError("unsafe_untracked", `refusing to delete unsafe untracked path: ${relative}`);
    }
    fs.unlinkSync(target);
  }
}

function replaceRegularFileAtomically(target: string, bytes: Buffer, mode: number): void {
  const parent = path.dirname(target);
  const temporary = path.join(parent, `.spaghedag-restore-${process.pid}-${randomUUID()}`);
  let handle: number | undefined;
  try {
    handle = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += fs.writeSync(handle, bytes, offset, bytes.byteLength - offset, offset);
    }
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    handle = undefined;
    fs.chmodSync(temporary, mode);
    const current = lstatMaybe(target);
    if (current && (current.isSymbolicLink() || !current.isFile())) {
      throw new GitContractError("unsafe_restore_target", "restore target changed into a symlink or non-file");
    }
    fs.renameSync(temporary, target);
    const directory = fs.openSync(parent, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function blobBytes(bundle: FileCheckpointBundle, layer: FileSnapshotLayer): Buffer {
  if (!layer.exists || !layer.sha256) throw new GitContractError("checkpoint_corrupt", "checkpoint layer has no content hash");
  const blob = bundle.blobs.find((candidate) => candidate.sha256 === layer.sha256);
  if (!blob || sha256(blob.bytes) !== layer.sha256 || blob.bytes.byteLength !== layer.size) {
    throw new GitContractError("checkpoint_corrupt", "checkpoint content blob is missing or corrupt");
  }
  return blob.bytes;
}

function writeGitBlob(workspace: GitWorkspace, bytes: Buffer): string {
  return invokeGit(workspace.root, ["hash-object", "-w", "--stdin"], bytes).stdout.toString("utf8").trim();
}

export function applyCheckpointRestore(
  workspace: GitWorkspace,
  bundle: FileCheckpointBundle,
  paths: string[],
): void {
  const byPath = new Map(bundle.payload.manifest.map((entry) => [entry.path, entry]));
  const preflight = paths.map((relative) => {
    const entry = byPath.get(relative);
    if (!entry) throw new GitContractError("checkpoint_corrupt", `checkpoint path is missing: ${relative}`);
    const target = projectPath(workspace, relative, false);
    const current = lstatMaybe(target);
    if (current && (current.isSymbolicLink() || !current.isFile())) {
      throw new GitContractError("unsafe_restore_target", `refusing unsafe restore target: ${relative}`);
    }
    if (entry.index.exists) blobBytes(bundle, entry.index);
    if (entry.worktree.exists) blobBytes(bundle, entry.worktree);
    return { relative, entry, target };
  });
  for (const { relative, entry } of preflight) {
    if (entry.index.exists) {
      if (entry.index.mode !== "100644" && entry.index.mode !== "100755") {
        throw new GitContractError("checkpoint_corrupt", `checkpoint has an unsafe index mode: ${relative}`);
      }
      const bytes = blobBytes(bundle, entry.index);
      const oid = writeGitBlob(workspace, bytes);
      invokeGit(workspace.root, ["update-index", "--add", "--cacheinfo", `${entry.index.mode ?? "100644"},${oid},${relative}`]);
    } else {
      invokeGit(workspace.root, ["update-index", "--force-remove", "--", relative]);
    }
  }
  for (const { relative, entry, target } of preflight) {
    if (!entry.worktree.exists) {
      const stat = lstatMaybe(target);
      if (stat) {
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new GitContractError("unsafe_restore_target", `refusing to remove unsafe restore target: ${relative}`);
        }
        fs.unlinkSync(target);
      }
      continue;
    }
    const stat = lstatMaybe(target);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new GitContractError("unsafe_restore_target", `refusing to overwrite unsafe restore target: ${relative}`);
      }
    }
    const bytes = blobBytes(bundle, entry.worktree);
    replaceRegularFileAtomically(target, bytes, entry.worktree.mode === "100755" ? 0o755 : 0o644);
  }
}

export function applyCommit(
  workspace: GitWorkspace,
  message: string,
  expected: {
    parentOid: string;
    indexTree: string;
    /** Focused-test seam for proving expected-old update-ref conflict safety. */
    beforeUpdateRef?: (commitOid: string) => void;
  },
): { commitOid: string; parentOid: string; treeOid: string } {
  if (message.includes("\0")) throw new GitContractError("invalid_commit_message", "commit message contains a NUL byte", 400);
  const parentOid = gitText(workspace.root, ["rev-parse", "--verify", "HEAD"]).trim();
  if (parentOid !== expected.parentOid) {
    throw new GitContractError("workspace_drift", "Git HEAD changed before commit dispatch");
  }
  const prefix = gitText(workspace.root, ["rev-parse", "--show-prefix"]).trim();
  const indexComparison = invokeGit(workspace.repositoryRoot, [
    "diff-index", "--cached", "--quiet", expected.indexTree, "--",
  ], undefined, [0, 1]);
  if (indexComparison.status !== 0) {
    throw new GitContractError("workspace_drift", "Git index changed before commit dispatch");
  }
  const treeOid = expected.indexTree;
  const parentTree = gitText(workspace.repositoryRoot, ["rev-parse", `${parentOid}^{tree}`]).trim();
  const staged = invokeGit(workspace.repositoryRoot, [
    "diff-tree", "--no-commit-id", "--name-only", "-z", "-r", parentTree, treeOid, "--",
  ]).stdout.toString("utf8").split("\0").filter(Boolean);
  if (staged.length === 0) throw new GitContractError("empty_index", "there are no staged changes to commit");
  if (staged.some((relative) => prefix && !relative.startsWith(prefix))) {
    throw new GitContractError("staged_outside_project", "the Git index contains staged paths outside this task's project");
  }
  // Plumbing commands do not refresh/status the worktree, run hooks, apply
  // filters, open an editor, or infer signing. update-ref is the atomic
  // expected-old compare-and-swap; a conflict is surfaced to the effect probe
  // and is never retried.
  const commitOid = invokeGit(
    workspace.repositoryRoot,
    ["-c", "commit.gpgSign=false", "commit-tree", treeOid, "-p", parentOid, "-F", "-"],
    Buffer.from(message, "utf8"),
  ).stdout.toString("utf8").trim();
  if (!/^[0-9a-f]{40,64}$/.test(commitOid)) {
    throw new GitContractError("git_commit_invalid", "Git returned an invalid commit object ID");
  }
  expected.beforeUpdateRef?.(commitOid);
  invokeGit(workspace.repositoryRoot, [
    "update-ref", "-m", "SpagheDAG commit", "HEAD", commitOid, parentOid,
  ]);
  return { commitOid, parentOid, treeOid };
}

export function statusSelection(status: TaskGitStatus, paths: string[]): GitStatusFile[] {
  return exactStatusSelection(status, paths);
}

export function gitWorkspaceForMutation(run: RunRecord, project: ProjectRecord): GitWorkspace {
  return taskGitWorkspace(run, project, { mutation: true });
}

export function stateIdentity(status: TaskGitStatus): GitStateIdentity {
  return { headOid: status.headOid, indexTree: status.indexTree, workspaceHash: status.workspaceHash };
}

export function formatGitFailure(workspace: GitWorkspace | undefined, error: unknown): string {
  const candidate = error as { gitStderr?: Buffer };
  return candidate.gitStderr
    ? redactGitError(workspace, candidate.gitStderr)
    : (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}
