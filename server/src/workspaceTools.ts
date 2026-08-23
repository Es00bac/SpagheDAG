import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config.js";
import { workspacePath } from "./acp/clientResources.js";
import { assertNoConfiguredGitFilters, safeGitText } from "./safeGit.js";

const MAX_TREE_ENTRIES = 1_000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_DIFF_BYTES = 3 * 1024 * 1024;

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number;
  modifiedAt?: number;
}

export interface WorkspaceTree {
  root: string;
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export interface WorkspaceFile {
  root: string;
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  mimeType: string;
  binary: boolean;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
}

export interface GitChange {
  path: string;
  originalPath?: string;
  status: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  untracked: boolean;
}

export interface WorkspaceChanges {
  root: string;
  repositoryRoot?: string;
  branch?: string;
  files: GitChange[];
  error?: string;
}

export interface WorkspaceDiff {
  root: string;
  repositoryRoot: string;
  path: string;
  patch: string;
  truncated: boolean;
}

/** Resolve an operator-selected workspace. Child requests are confined to this root. */
export function resolveWorkspaceRoot(cwd?: string): string {
  const requested = path.resolve(ROOT_DIR, cwd?.trim() || ".");
  const real = fs.realpathSync(requested);
  if (!fs.statSync(real).isDirectory()) throw new Error(`Workspace is not a directory: ${requested}`);
  return real;
}

function relativeWorkspacePath(root: string, target: string): string {
  const relative = path.relative(root, target);
  return relative === "" ? "" : relative.split(path.sep).join("/");
}

function entryType(entry: fs.Dirent): WorkspaceEntry["type"] {
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  if (entry.isSymbolicLink()) return "symlink";
  return "other";
}

export function listWorkspace(cwd?: string, requestedPath = ""): WorkspaceTree {
  const root = resolveWorkspaceRoot(cwd);
  const target = workspacePath(root, requestedPath || ".");
  if (!fs.statSync(target).isDirectory()) throw new Error(`Not a directory: ${requestedPath || "."}`);
  const all = fs.readdirSync(target, { withFileTypes: true });
  const entries = all.slice(0, MAX_TREE_ENTRIES).map((entry): WorkspaceEntry => {
    const absolute = path.join(target, entry.name);
    let size: number | undefined;
    let modifiedAt: number | undefined;
    try {
      const stat = fs.lstatSync(absolute);
      size = stat.size;
      modifiedAt = stat.mtimeMs;
    } catch {
      // A file may disappear while the directory is being read.
    }
    return {
      name: entry.name,
      path: relativeWorkspacePath(root, absolute),
      type: entryType(entry),
      ...(size === undefined ? {} : { size }),
      ...(modifiedAt === undefined ? {} : { modifiedAt }),
    };
  });
  entries.sort((left, right) => {
    const leftRank = left.type === "directory" ? 0 : left.type === "file" ? 1 : 2;
    const rightRank = right.type === "directory" ? 0 : right.type === "file" ? 1 : 2;
    return leftRank - rightRank || left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  });
  return {
    root,
    path: relativeWorkspacePath(root, target),
    entries,
    truncated: all.length > MAX_TREE_ENTRIES,
  };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".json": "application/json",
  ".md": "text/markdown",
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".sh": "text/x-shellscript",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
};

export function readWorkspaceFile(cwd: string | undefined, requestedPath: string): WorkspaceFile {
  if (!requestedPath.trim()) throw new Error("File path is required");
  const root = resolveWorkspaceRoot(cwd);
  const target = workspacePath(root, requestedPath);
  const stat = fs.statSync(target);
  if (!stat.isFile()) throw new Error(`Not a file: ${requestedPath}`);
  const relative = relativeWorkspacePath(root, target);
  const extension = path.extname(target).toLowerCase();
  const mimeType = MIME_BY_EXTENSION[extension] ?? "text/plain";
  const isImage = mimeType.startsWith("image/");
  const limit = isImage ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
  const handle = fs.openSync(target, "r");
  try {
    const bytesToRead = Math.min(stat.size, limit + 1);
    const buffer = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(handle, buffer, 0, bytesToRead, 0);
    const payload = buffer.subarray(0, bytesRead);
    const truncated = stat.size > limit;
    const retained = truncated ? payload.subarray(0, limit) : payload;
    if (isImage && !truncated) {
      return {
        root,
        path: relative,
        name: path.basename(target),
        size: stat.size,
        modifiedAt: stat.mtimeMs,
        mimeType,
        binary: true,
        truncated: false,
        dataUrl: `data:${mimeType};base64,${retained.toString("base64")}`,
      };
    }
    const binary = retained.includes(0);
    return {
      root,
      path: relative,
      name: path.basename(target),
      size: stat.size,
      modifiedAt: stat.mtimeMs,
      mimeType,
      binary,
      truncated,
      ...(binary ? {} : { content: retained.toString("utf8") }),
    };
  } finally {
    fs.closeSync(handle);
  }
}

async function git(root: string, args: string[]): Promise<string> {
  return safeGitText(root, args, { maxBuffer: MAX_DIFF_BYTES + 1024 * 1024 });
}

function parsePorcelain(output: string): GitChange[] {
  const fields = output.split("\0");
  const changes: GitChange[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    const status = field.slice(0, 2);
    const filePath = field.slice(3);
    const renamed = /[RC]/.test(status);
    const originalPath = renamed ? fields[index + 1] : undefined;
    if (renamed) index += 1;
    changes.push({
      path: filePath,
      ...(originalPath ? { originalPath } : {}),
      status,
      indexStatus: status[0] ?? " ",
      worktreeStatus: status[1] ?? " ",
      staged: status[0] !== " " && status[0] !== "?",
      untracked: status === "??",
    });
  }
  return changes;
}

export async function getWorkspaceChanges(cwd?: string): Promise<WorkspaceChanges> {
  const root = resolveWorkspaceRoot(cwd);
  let repositoryRoot: string;
  try {
    repositoryRoot = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return { root, files: [], error: "This workspace is not inside a Git repository." };
  }
  try {
    assertNoConfiguredGitFilters(repositoryRoot, ["."]);
  } catch (error) {
    return {
      root,
      repositoryRoot,
      files: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const [status, branch] = await Promise.all([
    git(repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    git(repositoryRoot, ["branch", "--show-current"]).catch(() => ""),
  ]);
  return {
    root,
    repositoryRoot,
    ...(branch.trim() ? { branch: branch.trim() } : {}),
    files: parsePorcelain(status),
  };
}

function truncateDiff(value: string): { patch: string; truncated: boolean } {
  const bytes = Buffer.from(value);
  if (bytes.byteLength <= MAX_DIFF_BYTES) return { patch: value, truncated: false };
  return {
    patch: bytes.subarray(0, MAX_DIFF_BYTES).toString("utf8") + "\n\n… diff truncated …\n",
    truncated: true,
  };
}

function untrackedPatch(repositoryRoot: string, relative: string): string {
  const target = workspacePath(repositoryRoot, relative);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return "";
  const file = readWorkspaceFile(repositoryRoot, relative);
  if (file.binary || file.content === undefined) return `Binary file ${relative} is untracked.\n`;
  const additions = file.content.split("\n").map((line) => `+${line}`).join("\n");
  return `diff --git a/${relative} b/${relative}\nnew file mode 100644\n--- /dev/null\n+++ b/${relative}\n@@ -0,0 +1,${file.content.split("\n").length} @@\n${additions}\n`;
}

export async function getWorkspaceDiff(cwd: string | undefined, requestedPath: string): Promise<WorkspaceDiff> {
  if (!requestedPath.trim()) throw new Error("Diff path is required");
  const root = resolveWorkspaceRoot(cwd);
  const repositoryRoot = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  const target = workspacePath(repositoryRoot, requestedPath);
  const relative = relativeWorkspacePath(repositoryRoot, target);
  assertNoConfiguredGitFilters(repositoryRoot, [relative]);
  const [staged, working, untracked] = await Promise.all([
    git(repositoryRoot, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--", relative]),
    git(repositoryRoot, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--", relative]),
    git(repositoryRoot, ["ls-files", "--others", "--exclude-standard", "--", relative]),
  ]);
  const sections = [
    staged ? `# Staged changes\n${staged}` : "",
    working ? `# Working tree changes\n${working}` : "",
    untracked.trim() ? `# Untracked file\n${untrackedPatch(repositoryRoot, relative)}` : "",
  ].filter(Boolean);
  const result = truncateDiff(sections.join("\n"));
  return {
    root,
    repositoryRoot,
    path: relative,
    patch: result.patch || "No patch for this file.",
    truncated: result.truncated,
  };
}
