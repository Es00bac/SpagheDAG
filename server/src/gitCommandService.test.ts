import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { executeGitMutation, taskDiscardPreview } from "./gitCommandService.js";
import { readTaskGitStatus } from "./gitCheckpoints.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, ProjectRecord, RunRecord, TaskCommandEnvelope } from "./types.js";

const graph: Graph = { id: "service", name: "Service", nodes: [], edges: [] };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

test("command service stages once, replays the applied receipt, and rejects drift before a second dispatch", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-git-service-"));
  const repository = path.join(directory, "repo");
  fs.mkdirSync(repository);
  const durable = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(durable);
  try {
    git(repository, ["init", "-q"]);
    git(repository, ["config", "user.email", "test@example.invalid"]);
    git(repository, ["config", "user.name", "SpagheDAG Test"]);
    fs.writeFileSync(path.join(repository, "file.txt"), "base\n");
    git(repository, ["add", "--", "file.txt"]);
    git(repository, ["commit", "-qm", "initial"]);
    fs.writeFileSync(path.join(repository, "file.txt"), "changed\n");

    const project: ProjectRecord = {
      id: "project-service",
      name: "Service project",
      root: fs.realpathSync(repository),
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
    const run: RunRecord = {
      id: "service-task",
      graphId: graph.id,
      graph,
      prompt: "stage once",
      projectId: project.id,
      cwd: project.root,
      revision: 0,
      status: "stopped",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
      endedAt: 2,
    };
    durable.saveProject(project);
    durable.saveRun(run);
    durable.beginExecutionGeneration({ taskId: run.id, graph });
    const other: RunRecord = {
      ...run,
      id: "other-live-task",
      prompt: "share the same project",
      status: "running",
      revision: 0,
      endedAt: undefined,
    };
    durable.saveRun(other);
    durable.beginExecutionGeneration({ taskId: other.id, graph });
    const status = readTaskGitStatus(run, project);
    const command: TaskCommandEnvelope = {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: "99999999-9999-4999-8999-999999999999",
      taskId: run.id,
      expectedRevision: 0,
      actor: "test",
      intent: { type: "git.stage", paths: ["file.txt"], expectedWorkspaceHash: status.workspaceHash },
    };
    durable.claimCommand(command);
    assert.throws(
      () => executeGitMutation({ envelope: command, run, revisionBefore: 0 }, project),
      (error: unknown) => (error as { code?: string }).code === "project_mutation_busy",
    );
    assert.equal(durable.listEffects(run.id).length, 0);
    other.status = "ok";
    other.endedAt = 3;
    durable.saveRun(other);
    const receipt = executeGitMutation({ envelope: command, run, revisionBefore: 0 }, project);
    assert.equal(receipt.status, "applied");
    assert.equal(durable.listEffects(run.id).length, 1);
    assert.match(git(repository, ["diff", "--cached", "--", "file.txt"]), /\+changed/);
    const replay = durable.claimCommand(command);
    assert.equal(replay.created, false);
    assert.equal(replay.record.status, "applied");
    assert.equal(durable.listEffects(run.id).length, 1, "exact replay cannot duplicate the Git dispatch");

    fs.writeFileSync(path.join(repository, "file.txt"), "changed again\n");
    const current = durable.getRun(run.id) as RunRecord;
    const driftedCommand: TaskCommandEnvelope = {
      ...command,
      commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expectedRevision: 1,
      intent: { type: "git.stage", paths: ["file.txt"], expectedWorkspaceHash: "0".repeat(64) },
    };
    durable.claimCommand(driftedCommand);
    assert.throws(
      () => executeGitMutation({ envelope: driftedCommand, run: current, revisionBefore: 1 }, project),
      (error: unknown) => (error as { code?: string }).code === "workspace_drift",
    );
    assert.equal(durable.listEffects(run.id).length, 1, "pre-dispatch rejection creates no effect");
  } finally {
    restoreStore();
    durable.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("discard rechecks workspace identity after its safety checkpoint and before prepare", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-git-preprepare-"));
  const repository = path.join(directory, "repo");
  fs.mkdirSync(repository);
  const durable = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(durable);
  try {
    git(repository, ["init", "-q"]);
    git(repository, ["config", "user.email", "test@example.invalid"]);
    git(repository, ["config", "user.name", "SpagheDAG Test"]);
    fs.writeFileSync(path.join(repository, "file.txt"), "base\n");
    git(repository, ["add", "--", "file.txt"]);
    git(repository, ["commit", "-qm", "initial"]);
    fs.writeFileSync(path.join(repository, "file.txt"), "first change\n");

    const project: ProjectRecord = {
      id: "project-preprepare",
      name: "Pre-prepare project",
      root: fs.realpathSync(repository),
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
    const run: RunRecord = {
      id: "preprepare-task",
      graphId: graph.id,
      graph,
      prompt: "discard safely",
      projectId: project.id,
      cwd: project.root,
      revision: 0,
      status: "stopped",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
      endedAt: 2,
    };
    durable.saveProject(project);
    durable.saveRun(run);
    durable.beginExecutionGeneration({ taskId: run.id, graph });
    const preview = taskDiscardPreview(run, project, ["file.txt"], "working");
    const command: TaskCommandEnvelope = {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      taskId: run.id,
      expectedRevision: 0,
      actor: "test",
      intent: {
        type: "git.discard",
        paths: ["file.txt"],
        scope: "working",
        previewToken: preview.previewToken,
        confirmation: preview.confirmationText,
      },
    };
    durable.claimCommand(command);
    assert.throws(
      () => executeGitMutation(
        { envelope: command, run, revisionBefore: 0 },
        project,
        { beforePrepare: () => fs.writeFileSync(path.join(repository, "file.txt"), "late change\n") },
      ),
      (error: unknown) => (error as { code?: string }).code === "workspace_drift",
    );
    assert.equal(durable.listEffects(run.id).length, 0, "drift is rejected before effect preparation");
    assert.equal(durable.getMutationPreview(preview.previewToken)?.consumedByCommandId, undefined);
    assert.equal(durable.listFileCheckpoints(run.id).length, 0, "the uncommitted safety snapshot remains an orphan only in memory");
    assert.equal(fs.readFileSync(path.join(repository, "file.txt"), "utf8"), "late change\n");
  } finally {
    restoreStore();
    durable.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("working-tree discard succeeds when its tracked path becomes clean beside an unrelated staged path", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-discard-clean-path-"));
  const repository = path.join(directory, "repo");
  fs.mkdirSync(repository);
  const durable = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(durable);
  try {
    git(repository, ["init", "-q"]);
    git(repository, ["config", "user.email", "test@example.invalid"]);
    git(repository, ["config", "user.name", "SpagheDAG Test"]);
    fs.writeFileSync(path.join(repository, "app.txt"), "app base\n");
    fs.writeFileSync(path.join(repository, "notes.txt"), "notes base\n");
    git(repository, ["add", "--", "app.txt", "notes.txt"]);
    git(repository, ["commit", "-qm", "initial"]);
    fs.writeFileSync(path.join(repository, "app.txt"), "staged app change\n");
    git(repository, ["add", "--", "app.txt"]);
    fs.writeFileSync(path.join(repository, "notes.txt"), "working notes change\n");

    const project: ProjectRecord = {
      id: "project-discard-clean-path",
      name: "Discard clean path project",
      root: fs.realpathSync(repository),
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
    const run: RunRecord = {
      id: "discard-clean-path-task",
      graphId: graph.id,
      graph,
      prompt: "discard only the working notes change",
      projectId: project.id,
      cwd: project.root,
      revision: 0,
      status: "stopped",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
      endedAt: 2,
    };
    durable.saveProject(project);
    durable.saveRun(run);
    durable.beginExecutionGeneration({ taskId: run.id, graph });

    const preview = taskDiscardPreview(run, project, ["notes.txt"], "working");
    const command: TaskCommandEnvelope = {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      taskId: run.id,
      expectedRevision: 0,
      actor: "test",
      intent: {
        type: "git.discard",
        paths: ["notes.txt"],
        scope: "working",
        previewToken: preview.previewToken,
        confirmation: preview.confirmationText,
      },
    };
    durable.claimCommand(command);

    const receipt = executeGitMutation({ envelope: command, run, revisionBefore: 0 }, project);

    assert.equal(receipt.status, "applied");
    assert.equal(fs.readFileSync(path.join(repository, "notes.txt"), "utf8"), "notes base\n");
    assert.equal(git(repository, ["status", "--short"]), "M  app.txt\n");
    assert.equal(durable.listEffects(run.id)[0]?.state, "succeeded");
    assert.equal(durable.hasProjectMutationLease(project.id), false);
  } finally {
    restoreStore();
    durable.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("commit HEAD compare-and-swap conflict is uncertain and exact replay never retries", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-commit-cas-"));
  const repository = path.join(directory, "repo");
  fs.mkdirSync(repository);
  const durable = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(durable);
  try {
    git(repository, ["init", "-q"]);
    git(repository, ["config", "user.email", "test@example.invalid"]);
    git(repository, ["config", "user.name", "SpagheDAG Test"]);
    fs.writeFileSync(path.join(repository, "file.txt"), "base\n");
    git(repository, ["add", "--", "file.txt"]);
    git(repository, ["commit", "-qm", "initial"]);
    fs.writeFileSync(path.join(repository, "file.txt"), "intended\n");
    git(repository, ["add", "--", "file.txt"]);
    const project: ProjectRecord = {
      id: "project-commit-cas",
      name: "Commit CAS project",
      root: fs.realpathSync(repository),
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
    const run: RunRecord = {
      id: "commit-cas-task",
      graphId: graph.id,
      graph,
      prompt: "commit safely",
      projectId: project.id,
      cwd: project.root,
      revision: 0,
      status: "stopped",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
      endedAt: 2,
    };
    durable.saveProject(project);
    durable.saveRun(run);
    durable.beginExecutionGeneration({ taskId: run.id, graph });
    const status = readTaskGitStatus(run, project);
    const command: TaskCommandEnvelope = {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      taskId: run.id,
      expectedRevision: 0,
      actor: "test",
      intent: { type: "git.commit", message: "SpagheDAG intended", expectedIndexTree: status.indexTree },
    };
    durable.claimCommand(command);
    const record = executeGitMutation(
      { envelope: command, run, revisionBefore: 0 },
      project,
      { beforeCommitUpdateRef: () => git(repository, ["commit", "-qm", "external winner"]) },
    );
    assert.equal(record.status, "pending");
    assert.equal(durable.listEffects(run.id)[0]?.state, "uncertain");
    assert.equal(durable.hasProjectMutationLease(project.id), true);
    assert.equal(git(repository, ["log", "-1", "--pretty=%s"]).trim(), "external winner");
    const replay = durable.claimCommand(command);
    assert.equal(replay.created, false);
    assert.equal(replay.record.status, "pending");
    assert.equal(durable.listEffects(run.id).length, 1, "the conflicted commit is never dispatched again");
  } finally {
    restoreStore();
    durable.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
