import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  forkWorkspacePlan,
  inspectForkWorkspace,
  materializeForkWorkspace,
  type ForkWorkspacePlan,
} from "./taskFork.js";
import type { Graph, ProjectRecord, RunRecord } from "./types.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      GIT_PAGER: "cat",
    },
  }).trim();
}

function fixture(prefix: string): {
  directory: string;
  sourceRoot: string;
  projectRoot: string;
  project: ProjectRecord;
  run: RunRecord;
} {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sourceRoot = path.join(directory, "source");
  const projectRoot = path.join(sourceRoot, "packages", "app");
  fs.mkdirSync(projectRoot, { recursive: true });
  git(directory, "init", "-q", sourceRoot);
  git(sourceRoot, "config", "user.email", "spaghedag@example.invalid");
  git(sourceRoot, "config", "user.name", "SpagheDAG test");
  fs.writeFileSync(path.join(projectRoot, "tracked.txt"), "frozen worktree content\n");
  git(sourceRoot, "add", "--", ".");
  git(sourceRoot, "commit", "-qm", "fixture");
  const graph: Graph = { id: "fork", name: "Fork", nodes: [], edges: [] };
  const project: ProjectRecord = {
    id: "project", name: "Project", root: projectRoot, trust: "trusted", trustedAt: 1,
    isolation: "shared", color: "#fff", pinned: false, archived: false,
    createdAt: 1, updatedAt: 1, lastOpenedAt: 1,
  };
  const run: RunRecord = {
    id: "parent-task", graphId: graph.id, graph, prompt: "parent", projectId: project.id,
    cwd: projectRoot, status: "stopped", events: [], finalOutput: "done",
    totalUsage: { inputTokens: 0, outputTokens: 0 }, startedAt: 1, endedAt: 2,
  };
  return { directory, sourceRoot, projectRoot, project, run };
}

function externalPlan(
  inspected: ForkWorkspacePlan,
  directory: string,
  childTaskId = "child-task",
): ForkWorkspacePlan {
  const worktreePath = path.join(directory, "isolated-worktree");
  return {
    ...inspected,
    childTaskId,
    childProjectId: `fork-${childTaskId}`,
    worktreePath,
    childRoot: path.join(worktreePath, "packages", "app"),
  };
}

test("fork creates an exact isolated worktree for a trusted subdirectory and suppresses checkout hooks", () => {
  const value = fixture("spaghedag-fork-worktree-");
  try {
    const marker = path.join(value.directory, "post-checkout-ran");
    const hook = path.join(value.sourceRoot, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hook, `#!/bin/sh\nprintf ran > '${marker}'\n`);
    fs.chmodSync(hook, 0o755);

    const inspected = inspectForkWorkspace(value.run, value.project);
    const plan = externalPlan(inspected, value.directory);
    materializeForkWorkspace(plan);

    assert.equal(fs.realpathSync(plan.childRoot), fs.realpathSync(path.join(plan.worktreePath, "packages", "app")));
    assert.equal(fs.readFileSync(path.join(plan.childRoot, "tracked.txt"), "utf8"), "frozen worktree content\n");
    assert.equal(fs.statSync(path.join(plan.worktreePath, ".git")).isFile(), true);
    assert.equal(git(plan.worktreePath, "rev-parse", "HEAD"), plan.headOid);
    assert.equal(fs.existsSync(marker), false, "post-checkout hook must not execute");

    const deterministic = forkWorkspacePlan(value.run, value.project, "stable-child");
    assert.match(deterministic.worktreePath, /worktrees\/forks\/parent-task\/stable-child$/);
    assert.equal(path.relative(deterministic.worktreePath, deterministic.childRoot), "packages/app");
  } finally {
    fs.rmSync(value.directory, { recursive: true, force: true });
  }
});

test("fork rejects a precreated ordinary directory instead of accepting ancestor Git discovery", () => {
  const value = fixture("spaghedag-fork-precreated-");
  try {
    const inspected = inspectForkWorkspace(value.run, value.project);
    const worktreePath = path.join(value.sourceRoot, "precreated", "not-a-worktree");
    fs.mkdirSync(path.join(worktreePath, "packages", "app"), { recursive: true });
    const plan: ForkWorkspacePlan = {
      ...externalPlan(inspected, value.directory),
      worktreePath,
      childRoot: path.join(worktreePath, "packages", "app"),
    };
    assert.throws(() => materializeForkWorkspace(plan), /fork_worktree_identity_invalid/);
  } finally {
    fs.rmSync(value.directory, { recursive: true, force: true });
  }
});

test("fork rejects configured content filters before checkout can execute their driver", () => {
  const value = fixture("spaghedag-fork-filter-");
  try {
    const marker = path.join(value.directory, "filter-ran");
    fs.writeFileSync(path.join(value.sourceRoot, ".gitattributes"), "*.txt filter=hostile\n");
    git(value.sourceRoot, "add", "--", ".gitattributes");
    git(value.sourceRoot, "commit", "-qm", "declare hostile filter");
    git(value.sourceRoot, "config", "filter.hostile.smudge", `sh -c 'printf ran > "${marker}"; cat'`);

    assert.throws(
      () => inspectForkWorkspace(value.run, value.project),
      (error: unknown) => error instanceof Error
        && "code" in error
        && error.code === "git_filter_unsupported",
    );
    assert.equal(fs.existsSync(marker), false, "filter driver must not execute during preflight");
  } finally {
    fs.rmSync(value.directory, { recursive: true, force: true });
  }
});

