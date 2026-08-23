import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { assertNoConfiguredGitFilters, runGitSafely, safeGitText } from "./safeGit.js";
import type { ProjectRecord, RunRecord } from "./types.js";

export interface ForkWorkspacePlan {
  parentTaskId: string;
  childTaskId: string;
  childProjectId: string;
  projectId: string;
  sourceRoot: string;
  worktreePath: string;
  childRoot: string;
  headOid: string;
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function gitText(cwd: string, args: string[], accept?: readonly number[]): string {
  return safeGitText(cwd, args, accept ? { accept } : {}).trim();
}

export function inspectForkWorkspace(run: RunRecord, project: ProjectRecord): ForkWorkspacePlan {
  if (project.trust !== "trusted" || project.archived) throw new Error("fork_project_untrusted");
  if (!run.cwd || !path.isAbsolute(run.cwd) || !fs.existsSync(run.cwd)) throw new Error("fork_workspace_missing");
  const cwd = fs.realpathSync(run.cwd);
  if (cwd !== fs.realpathSync(project.root)) throw new Error("fork_workspace_project_mismatch");
  let sourceRoot: string;
  try {
    sourceRoot = fs.realpathSync(gitText(cwd, ["rev-parse", "--show-toplevel"]));
  } catch {
    throw new Error("fork_requires_git_repository");
  }
  const projectRelative = path.relative(sourceRoot, cwd);
  if (projectRelative.startsWith("..") || path.isAbsolute(projectRelative)) {
    throw new Error("fork_workspace_project_mismatch");
  }
  if (gitText(sourceRoot, ["status", "--porcelain=v1", "--untracked-files=all"])) {
    throw new Error("fork_workspace_dirty");
  }
  if (gitText(sourceRoot, ["rev-parse", "--is-shallow-repository"]) === "true") {
    throw new Error("fork_shallow_repository_unsupported");
  }
  if (gitText(sourceRoot, ["config", "--bool", "core.sparseCheckout"], [0, 1]) === "true") {
    throw new Error("fork_sparse_checkout_unsupported");
  }
  if (fs.existsSync(path.join(sourceRoot, ".gitmodules"))) {
    throw new Error("fork_submodules_unsupported");
  }
  if (gitText(sourceRoot, ["ls-files", "-s"]).split(/\r?\n/).some((line) => line.startsWith("160000 "))) {
    throw new Error("fork_gitlinks_unsupported");
  }
  for (const marker of [
    "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-apply", "rebase-merge",
  ]) {
    const gitPath = gitText(sourceRoot, ["rev-parse", "--git-path", marker]);
    const resolved = path.isAbsolute(gitPath) ? gitPath : path.resolve(sourceRoot, gitPath);
    if (fs.existsSync(resolved)) throw new Error("fork_repository_operation_in_progress");
  }
  // Worktree checkout must never launch a repository-configured content
  // filter. This check inspects attributes without reading through filters.
  assertNoConfiguredGitFilters(sourceRoot, ["."]);
  const headOid = gitText(sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!/^[0-9a-f]{40,64}$/i.test(headOid)) throw new Error("fork_head_unverifiable");
  const childTaskId = "";
  return {
    parentTaskId: run.id,
    childTaskId,
    childProjectId: "",
    projectId: project.id,
    sourceRoot,
    worktreePath: "",
    childRoot: "",
    headOid,
  };
}

export function forkWorkspacePlan(
  run: RunRecord,
  project: ProjectRecord,
  childTaskId: string,
): ForkWorkspacePlan {
  const inspected = inspectForkWorkspace(run, project);
  const childSegment = safeSegment(childTaskId);
  return {
    ...inspected,
    childTaskId,
    childProjectId: `fork-${childSegment}`,
    worktreePath: path.join(DATA_DIR, "worktrees", "forks", safeSegment(run.id), childSegment),
    childRoot: path.join(
      DATA_DIR,
      "worktrees",
      "forks",
      safeSegment(run.id),
      childSegment,
      path.relative(inspected.sourceRoot, fs.realpathSync(project.root)),
    ),
  };
}

export function materializeForkWorkspace(plan: ForkWorkspacePlan): void {
  const parent = path.dirname(plan.worktreePath);
  fs.mkdirSync(parent, { recursive: true });
  if (!fs.existsSync(plan.worktreePath)) {
    runGitSafely(plan.sourceRoot, [
      "-c", "core.hooksPath=/dev/null",
      "worktree", "add", "--detach", plan.worktreePath, plan.headOid,
    ]);
  }
  const canonical = fs.realpathSync(plan.worktreePath);
  if (canonical !== path.resolve(plan.worktreePath)) throw new Error("fork_worktree_path_mismatch");
  const gitLink = path.join(canonical, ".git");
  if (!fs.existsSync(gitLink) || !fs.statSync(gitLink).isFile()) {
    throw new Error("fork_worktree_identity_invalid");
  }
  const topLevel = fs.realpathSync(gitText(canonical, ["rev-parse", "--show-toplevel"]));
  if (topLevel !== canonical) throw new Error("fork_worktree_identity_invalid");
  const childRoot = path.resolve(plan.childRoot);
  const relativeChild = path.relative(canonical, childRoot);
  if (relativeChild.startsWith("..") || path.isAbsolute(relativeChild) || !fs.existsSync(childRoot)) {
    throw new Error("fork_child_project_path_mismatch");
  }
  const actualHead = gitText(canonical, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (actualHead !== plan.headOid) throw new Error("fork_worktree_head_mismatch");
  const worktreeBlocks = gitText(plan.sourceRoot, ["worktree", "list", "--porcelain"])
    .split(/\n\n+/)
    .map((block) => Object.fromEntries(block.split(/\r?\n/).flatMap((line) => {
      const separator = line.indexOf(" ");
      return separator > 0 ? [[line.slice(0, separator), line.slice(separator + 1)]] : [];
    })));
  const registered = worktreeBlocks.find((block) => {
    if (typeof block.worktree !== "string") return false;
    try { return fs.realpathSync(block.worktree) === canonical; } catch { return false; }
  });
  if (registered?.HEAD !== plan.headOid) throw new Error("fork_worktree_registration_invalid");
  if (gitText(canonical, ["status", "--porcelain=v1", "--untracked-files=all"])) {
    throw new Error("fork_worktree_not_clean");
  }
  // Recheck the mutable parent after materialization. App-owned mutations are
  // additionally excluded by the durable project lease held by preparation.
  const parentHead = gitText(plan.sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (parentHead !== plan.headOid) throw new Error("fork_parent_head_changed");
  if (gitText(plan.sourceRoot, ["status", "--porcelain=v1", "--untracked-files=all"])) {
    throw new Error("fork_parent_became_dirty");
  }
}
