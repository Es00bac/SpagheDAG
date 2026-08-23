import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DATA_DIR } from "./config.js";

const execFileAsync = promisify(execFile);

export type WorkspaceResult =
  | { ok: true; path: string; repositoryRoot: string }
  | { ok: false; reason: string };

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Creates retained, detached Git worktrees for Fan-out branches. Isolation is
 * fail-closed: a dirty source would make a HEAD-based worktree omit operator
 * changes, so the branch is not started and never falls back to shared CWD.
 */
export async function createFanoutWorktree(options: {
  cwd: string | undefined;
  runId: string;
  fanoutNodeId: string;
  branchNodeId: string;
}): Promise<WorkspaceResult> {
  if (!options.cwd) return { ok: false, reason: "task has no working directory" };
  let repositoryRoot: string;
  try {
    const root = await execFileAsync(
      "git",
      ["-C", path.resolve(options.cwd), "rev-parse", "--show-toplevel"],
      { encoding: "utf8" },
    );
    repositoryRoot = root.stdout.trim();
  } catch {
    return { ok: false, reason: "working directory is not a git repository" };
  }

  const dirty = await execFileAsync(
    "git",
    ["-C", repositoryRoot, "status", "--porcelain", "--untracked-files=normal"],
    { encoding: "utf8" },
  );
  if (dirty.stdout.trim()) {
    return {
      ok: false,
      reason: "repository has uncommitted changes; isolated branch was not started",
    };
  }

  const worktreePath = path.join(
    DATA_DIR,
    "worktrees",
    safeSegment(options.runId),
    safeSegment(options.fanoutNodeId),
    safeSegment(options.branchNodeId),
  );
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  if (fs.existsSync(worktreePath)) {
    return { ok: true, path: worktreePath, repositoryRoot };
  }
  try {
    await execFileAsync(
      "git",
      ["-C", repositoryRoot, "worktree", "add", "--detach", worktreePath, "HEAD"],
      { encoding: "utf8" },
    );
    return { ok: true, path: worktreePath, repositoryRoot };
  } catch (error) {
    // Git errors include absolute repository/worktree paths. The public
    // workspace event needs only stable failure truth, not host path text.
    void error;
    return { ok: false, reason: "git worktree creation failed" };
  }
}
