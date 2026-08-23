import assert from "node:assert/strict";
import test from "node:test";
import {
  checkpointRestoreRequest,
  gitEffectPresentation,
  gitMutationGate,
  groupGitChanges,
  reconcileGitSelection,
  selectedGitPaths,
  validateMutationPreview,
} from "../src/gitReview";
import type { GitChange } from "../src/types";

function change(overrides: Partial<GitChange> & Pick<GitChange, "path">): GitChange {
  return {
    status: " M",
    indexStatus: " ",
    worktreeStatus: "M",
    staged: false,
    untracked: false,
    ...overrides,
  };
}

test("partially staged paths retain distinct staged and working identities", () => {
  const groups = groupGitChanges([
    change({ path: "src/both.ts", status: "MM", indexStatus: "M", worktreeStatus: "M", staged: true }),
    change({ path: "src/new.ts", status: "??", indexStatus: "?", worktreeStatus: "?", untracked: true }),
    change({ path: "src/staged.ts", status: "A ", indexStatus: "A", worktreeStatus: " ", staged: true }),
  ]);
  assert.deepEqual(groups.staged.map((item) => item.id), ["staged:src/both.ts", "staged:src/staged.ts"]);
  assert.deepEqual(groups.working.map((item) => item.id), ["working:src/both.ts"]);
  assert.deepEqual(groups.untracked.map((item) => item.id), ["untracked:src/new.ts"]);
});

test("selection reconciliation never crosses staged and working scope", () => {
  const groups = groupGitChanges([change({ path: "src/a.ts" })]);
  const reconciled = reconcileGitSelection(new Set(["working:src/a.ts", "staged:src/a.ts", "working:gone.ts"]), groups);
  assert.deepEqual([...reconciled], ["working:src/a.ts"]);
  assert.deepEqual(selectedGitPaths(new Set(["working:b.ts", "staged:a.ts", "working:a.ts"]), "working"), ["a.ts", "b.ts"]);
});

test("Git mutations require a stopped task and a task-bound status snapshot", () => {
  assert.equal(gitMutationGate({ taskId: "task", taskBoundStatus: true, taskStatus: "stopped" }).allowed, true);
  assert.match(gitMutationGate({ taskId: "task", taskBoundStatus: true, taskStatus: "running" }).reason, /Stop/);
  assert.match(gitMutationGate({ taskId: "task", taskBoundStatus: true, taskStatus: "interrupted" }).reason, /Recover or resolve/);
  assert.match(gitMutationGate({ taskId: "task", taskBoundStatus: false, taskStatus: "stopped" }).reason, /read-only/);
  assert.match(gitMutationGate({ taskBoundStatus: false }).reason, /Start or open/);
});

test("destructive previews fail closed unless immutable effects exactly match paths", () => {
  const preview = {
    protocol: "spaghedag.mutation-preview" as const,
    version: 1 as const,
    previewToken: "token",
    action: "git.discard" as const,
    taskId: "task",
    projectId: "project",
    createdAt: 9_000,
    expiresAt: 20_000,
    workspaceHash: "hash",
    taskRevision: 4,
    confirmationText: "DISCARD 1 FILES",
    selection: { mode: "explicit" as const, requestedPaths: ["scratch.txt"] },
    paths: ["scratch.txt"],
    effects: [{ path: "scratch.txt", operation: "delete" as const, tracked: false }],
    patch: "-scratch",
    truncated: false as const,
    scope: "working" as const,
  };
  assert.equal(validateMutationPreview(preview, {
    taskId: "task",
    action: "git.discard",
    paths: ["scratch.txt"],
    now: 10_000,
  }), undefined);
  assert.match(validateMutationPreview({ ...preview, effects: [] }, {
    taskId: "task",
    action: "git.discard",
    paths: ["scratch.txt"],
    now: 10_000,
  }) ?? "", /every file effect/);
  assert.match(validateMutationPreview({ ...preview, truncated: true as never }, {
    taskId: "task",
    action: "git.discard",
    paths: ["scratch.txt"],
    now: 10_000,
  }) ?? "", /incomplete/);
  assert.match(validateMutationPreview({ ...preview, effects: [{ ...preview.effects[0]!, tracked: "yes" as never }] }, {
    taskId: "task",
    action: "git.discard",
    paths: ["scratch.txt"],
    now: 10_000,
  }) ?? "", /invalid file effect/);
  assert.equal(gitEffectPresentation(preview.effects[0]!).title, "Delete untracked file");
});

test("restore previews allow no-op subsets but never paths outside an explicit request", () => {
  const preview = {
    protocol: "spaghedag.mutation-preview" as const,
    version: 1 as const,
    previewToken: "token",
    action: "checkpoint.restore-files" as const,
    taskId: "task",
    projectId: "project",
    createdAt: 9_000,
    expiresAt: 20_000,
    workspaceHash: "hash",
    taskRevision: 4,
    confirmationText: "RESTORE 1 FILES",
    selection: { mode: "explicit" as const, requestedPaths: ["a.ts", "already-matches.ts"] },
    paths: ["a.ts"],
    effects: [{ path: "a.ts", operation: "modify" as const, tracked: true }],
    patch: "plan",
    truncated: false as const,
    checkpointId: "checkpoint",
  };
  assert.equal(validateMutationPreview(preview, {
    taskId: "task",
    action: "checkpoint.restore-files",
    checkpointId: "checkpoint",
    paths: ["a.ts", "already-matches.ts"],
    now: 10_000,
  }), undefined);
  assert.match(validateMutationPreview({ ...preview, paths: ["outside.ts"], effects: [{ ...preview.effects[0]!, path: "outside.ts" }] }, {
    taskId: "task",
    action: "checkpoint.restore-files",
    checkpointId: "checkpoint",
    paths: ["a.ts", "already-matches.ts"],
    now: 10_000,
  }) ?? "", /outside/);
  assert.equal(validateMutationPreview({ ...preview, selection: { mode: "full_coverage", requestedPaths: [] } }, {
    taskId: "task",
    action: "checkpoint.restore-files",
    checkpointId: "checkpoint",
    now: 10_000,
  }), undefined);
});

test("selection-scoped checkpoints always send an explicit path selection", () => {
  assert.deepEqual(
    checkpointRestoreRequest("selected_paths", true, ["src/b.ts", "src/a.ts"]),
    { paths: ["src/a.ts", "src/b.ts"], fullCoverage: false },
  );
  assert.deepEqual(
    checkpointRestoreRequest("project_delta", true, ["src/a.ts"]),
    { fullCoverage: true },
  );
  assert.deepEqual(
    checkpointRestoreRequest("project_delta", false, ["src/a.ts"]),
    { paths: ["src/a.ts"], fullCoverage: false },
  );
});
