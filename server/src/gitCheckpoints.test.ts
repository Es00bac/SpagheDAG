import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyCheckpointRestore,
  applyCommit,
  applyDiscard,
  applyStage,
  captureFileCheckpoint,
  createRestorePreview,
  gitWorkspaceForMutation,
  materializeRestoreTarget,
  readTaskGitDiff,
  readTaskGitStatus,
} from "./gitCheckpoints.js";
import type { GitStatusFile, Graph, ProjectRecord, RunRecord } from "./types.js";

const graph: Graph = { id: "git-test", name: "Git test", nodes: [], edges: [] };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function initialise(root: string): void {
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "SpagheDAG Test"]);
}

function project(root: string): ProjectRecord {
  return {
    id: "project-1",
    name: "Project",
    root: fs.realpathSync(root),
    trust: "trusted",
    trustedAt: 1,
    isolation: "shared",
    color: "#fff",
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
}

function run(root: string): RunRecord {
  return {
    id: "task-1",
    graphId: graph.id,
    graph,
    prompt: "test Git",
    projectId: "project-1",
    cwd: fs.realpathSync(root),
    revision: 3,
    status: "ok",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

test("task Git reads preserve literal unusual filenames inside a nested project and reject outside staged state", () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-nested-git-"));
  const root = path.join(repository, "project");
  fs.mkdirSync(root);
  const names = ["space name.txt", "-leading.txt", "tab\tname.txt", "line\nbreak.txt"];
  try {
    initialise(repository);
    fs.writeFileSync(path.join(repository, "outside.txt"), "outside\n");
    for (const name of names) fs.writeFileSync(path.join(root, name), "before\n");
    git(repository, ["add", "--", "."]);
    git(repository, ["commit", "-qm", "initial"]);
    for (const name of names) fs.writeFileSync(path.join(root, name), "after\n");

    const task = run(root);
    const bound = project(root);
    const status = readTaskGitStatus(task, bound);
    assert.deepEqual(status.files.map((file) => file.path).sort(), [...names].sort());
    const diff = readTaskGitDiff(task, bound, "-leading.txt", "working");
    assert.match(diff.patch, /\+after/);
    assert.equal(diff.path, "-leading.txt");

    fs.writeFileSync(path.join(repository, "outside.txt"), "staged outside\n");
    git(repository, ["add", "--", "outside.txt"]);
    assert.throws(
      () => gitWorkspaceForMutation(task, bound),
      (error: unknown) => (error as { code?: string }).code === "staged_outside_project",
    );
    assert.equal(fs.readFileSync(path.join(repository, "outside.txt"), "utf8"), "staged outside\n");
    assert.match(git(repository, ["diff", "--cached", "--", "outside.txt"]), /staged outside/);
  } finally {
    fs.rmSync(repository, { recursive: true, force: true });
  }
});

test("layered checkpoints restore partial staging, untracked bytes, and post-checkpoint paths without rewinding anything else", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-layered-checkpoint-"));
  try {
    initialise(root);
    fs.writeFileSync(path.join(root, "partial.txt"), "base\n");
    fs.writeFileSync(path.join(root, "stable.txt"), "stable\n");
    git(root, ["add", "--", "."]);
    git(root, ["commit", "-qm", "initial"]);

    fs.writeFileSync(path.join(root, "partial.txt"), "staged\n");
    git(root, ["add", "--", "partial.txt"]);
    fs.writeFileSync(path.join(root, "partial.txt"), "working\n");
    fs.writeFileSync(path.join(root, "saved.bin"), Buffer.from([0, 1, 2, 3]));

    const task = run(root);
    const bound = project(root);
    const checkpoint = captureFileCheckpoint(task, bound, {
      automatic: false,
      commandId: "checkpoint-command",
      taskRevision: 3,
      eventSeq: 0,
    });
    assert.equal(checkpoint.checkpoint.coverage, "project_delta");
    assert.equal(checkpoint.payload.manifest.find((entry) => entry.path === "partial.txt")?.index.sha256
      === checkpoint.payload.manifest.find((entry) => entry.path === "partial.txt")?.worktree.sha256, false);

    fs.writeFileSync(path.join(root, "partial.txt"), "later\n");
    fs.writeFileSync(path.join(root, "saved.bin"), Buffer.from([9, 9]));
    fs.writeFileSync(path.join(root, "post-checkpoint.txt"), "remove me\n");
    const preview = createRestorePreview(task, bound, checkpoint, undefined, 100);
    assert.equal(preview.selection.mode, "full_coverage");
    assert.deepEqual(preview.effects.find((effect) => effect.path === "post-checkpoint.txt"), {
      path: "post-checkpoint.txt",
      operation: "delete",
      tracked: false,
    });

    const target = materializeRestoreTarget(task, bound, checkpoint);
    applyCheckpointRestore(gitWorkspaceForMutation(task, bound), target, preview.paths);
    assert.equal(git(root, ["show", ":partial.txt"]), "staged\n");
    assert.equal(fs.readFileSync(path.join(root, "partial.txt"), "utf8"), "working\n");
    assert.deepEqual(fs.readFileSync(path.join(root, "saved.bin")), Buffer.from([0, 1, 2, 3]));
    assert.equal(fs.existsSync(path.join(root, "post-checkpoint.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "stable.txt"), "utf8"), "stable\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("checkpoint capture fails closed on a mid-snapshot mutation and broken symlink", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-checkpoint-race-"));
  try {
    initialise(root);
    fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
    git(root, ["add", "--", "tracked.txt"]);
    git(root, ["commit", "-qm", "initial"]);
    fs.writeFileSync(path.join(root, "tracked.txt"), "changed\n");
    const task = run(root);
    const bound = project(root);
    assert.throws(
      () => captureFileCheckpoint(task, bound, {
        automatic: false,
        commandId: "race",
        taskRevision: 3,
        eventSeq: 0,
        afterLayerCapture: () => fs.writeFileSync(path.join(root, "tracked.txt"), "raced\n"),
      }),
      (error: unknown) => (error as { code?: string }).code === "workspace_drift",
    );

    fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
    fs.symlinkSync("missing-target", path.join(root, "broken-link"));
    assert.throws(
      () => captureFileCheckpoint(task, bound, {
        automatic: false,
        commandId: "symlink",
        taskRevision: 3,
        eventSeq: 0,
      }),
      (error: unknown) => (error as { code?: string }).code === "unsupported_path",
    );
    fs.unlinkSync(path.join(root, "broken-link"));
    fs.unlinkSync(path.join(root, "tracked.txt"));
    fs.symlinkSync("elsewhere", path.join(root, "tracked.txt"));
    git(root, ["add", "--", "tracked.txt"]);
    fs.unlinkSync(path.join(root, "tracked.txt"));
    fs.writeFileSync(path.join(root, "tracked.txt"), "regular worktree\n");
    assert.throws(
      () => captureFileCheckpoint(task, bound, {
        automatic: false,
        commandId: "staged-symlink",
        taskRevision: 3,
        eventSeq: 0,
      }),
      (error: unknown) => (error as { code?: string }).code === "index_state_unsupported",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("commit disables pre/post hooks and signing while returning a verified receipt", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-commit-hooks-"));
  const hookMarker = path.join(root, "hook-ran");
  const filterMarker = path.join(root, "filter-ran");
  const filterDriver = path.join(root, "filter-driver.sh");
  try {
    initialise(root);
    fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
    git(root, ["add", "--", "tracked.txt"]);
    git(root, ["commit", "-qm", "initial"]);
    const hooks = path.join(root, ".git", "hooks");
    for (const hook of ["pre-commit", "post-commit"]) {
      const script = path.join(hooks, hook);
      fs.writeFileSync(script, `#!/bin/sh\nprintf ran >> '${hookMarker}'\n`);
      fs.chmodSync(script, 0o755);
    }
    fs.writeFileSync(path.join(root, "tracked.txt"), "commit me\n");
    git(root, ["add", "--", "tracked.txt"]);
    const task = run(root);
    const bound = project(root);
    const inspected = readTaskGitStatus(task, bound);
    // Simulate an adversarial filter becoming visible after the task's earlier
    // status/filter inspection. The plumbing commit must never inspect the
    // worktree or launch it.
    fs.writeFileSync(filterDriver, "#!/bin/sh\nprintf ran > \"$1\"\ncat\n");
    fs.chmodSync(filterDriver, 0o755);
    fs.writeFileSync(path.join(root, ".gitattributes"), "tracked.txt filter=late\n");
    git(root, ["config", "filter.late.clean", `${filterDriver} ${filterMarker}`]);
    git(root, ["config", "filter.late.smudge", `${filterDriver} ${filterMarker}`]);
    const receipt = applyCommit(gitWorkspaceForMutation(task, bound), "safe commit", {
      parentOid: inspected.headOid,
      indexTree: inspected.indexTree,
    });
    assert.equal(receipt.parentOid.length, 40);
    assert.equal(receipt.commitOid.length, 40);
    assert.equal(receipt.treeOid, inspected.indexTree);
    assert.equal(fs.existsSync(hookMarker), false);
    assert.equal(fs.existsSync(filterMarker), false);
    assert.equal(git(root, ["log", "-1", "--pretty=%B"]).trim(), "safe commit");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stage and discard fail closed without executing configured clean or smudge filters", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-filter-guard-"));
  const cleanMarker = path.join(root, "clean-filter-ran");
  const smudgeMarker = path.join(root, "smudge-filter-ran");
  const driver = path.join(root, "filter-driver.sh");
  try {
    initialise(root);
    fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
    git(root, ["add", "--", "tracked.txt"]);
    git(root, ["commit", "-qm", "initial"]);
    fs.writeFileSync(driver, "#!/bin/sh\nprintf ran > \"$1\"\ncat\n");
    fs.chmodSync(driver, 0o755);
    fs.writeFileSync(path.join(root, ".gitattributes"), "tracked.txt filter=adversarial\n");
    git(root, ["config", "filter.adversarial.clean", `${driver} ${cleanMarker}`]);
    git(root, ["config", "filter.adversarial.smudge", `${driver} ${smudgeMarker}`]);
    fs.writeFileSync(path.join(root, "tracked.txt"), "changed\n");

    const workspace = gitWorkspaceForMutation(run(root), project(root));
    assert.throws(
      () => applyStage(workspace, ["tracked.txt"]),
      (error: unknown) => (error as { code?: string }).code === "git_filter_unsupported",
    );
    const selected: GitStatusFile[] = [{
      path: "tracked.txt",
      status: " M",
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      untracked: false,
    }];
    assert.throws(
      () => applyDiscard(workspace, selected, "working"),
      (error: unknown) => (error as { code?: string }).code === "git_filter_unsupported",
    );
    assert.equal(fs.existsSync(cleanMarker), false);
    assert.equal(fs.existsSync(smudgeMarker), false);
    assert.equal(fs.readFileSync(path.join(root, "tracked.txt"), "utf8"), "changed\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
