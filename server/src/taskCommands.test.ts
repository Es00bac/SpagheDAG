import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { McpContractError } from "./mcpRegistry.js";
import { PluginContractError } from "./pluginRegistry.js";
import {
  advanceTaskRevision,
  commandMatches,
  commandResult,
  isTaskCommandRequest,
  parseTaskCommandEnvelope,
  taskRevision,
} from "./taskCommands.js";
import type { RunRecord, TaskCommandEnvelope } from "./types.js";

function envelope(
  overrides: Partial<TaskCommandEnvelope> = {},
): TaskCommandEnvelope {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId: randomUUID(),
    taskId: randomUUID(),
    expectedRevision: 0,
    actor: "operator:test",
    intent: { type: "task.rename", title: "Renamed task" },
    ...overrides,
  };
}

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: randomUUID(),
    graphId: "direct",
    graph: { id: "direct", name: "Direct", nodes: [], edges: [] },
    prompt: "test commands",
    status: "ok",
    events: [],
    finalOutput: "done",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
    ...overrides,
  };
}

test("task command envelopes are strict, normalized, typed, and distinguishable from legacy bodies", () => {
  const commandId = randomUUID();
  const taskId = randomUUID();
  const parsed = parseTaskCommandEnvelope({
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId: commandId.toLocaleUpperCase(),
    taskId,
    expectedRevision: 3,
    actor: "  operator:web  ",
    intent: { type: "task.rename", title: "  Better title  " },
  });
  assert.equal(parsed.commandId, commandId);
  assert.equal(parsed.actor, "operator:web");
  assert.deepEqual(parsed.intent, { type: "task.rename", title: "Better title" });
  assert.equal(isTaskCommandRequest({ title: "legacy" }), false);
  assert.equal(isTaskCommandRequest({ prompt: "legacy continuation" }), false);
  assert.equal(isTaskCommandRequest({ commandId }), true);

  const start = parseTaskCommandEnvelope({
    ...envelope({ commandId, taskId }),
    intent: {
      type: "task.start",
      prompt: "Ship safely",
      graphId: "direct",
      cwd: "/tmp/project",
      plugins: { mode: "none" },
      references: [{
        id: randomUUID(),
        type: "git_diff",
        mode: "both",
        paths: ["src/index.ts"],
      }],
    },
  });
  assert.equal(start.intent.type, "task.start");
  assert.equal(start.intent.type === "task.start" ? start.intent.cwd : undefined, "/tmp/project");
  assert.equal(start.intent.type === "task.start" ? start.intent.references?.[0]?.type : undefined, "git_diff");
  assert.deepEqual(start.intent.type === "task.start" ? start.intent.plugins : undefined, { mode: "none" });
  assert.throws(
    () => parseTaskCommandEnvelope({
      ...envelope({ commandId: randomUUID(), taskId }),
      intent: {
        type: "task.start",
        prompt: "MCP must be CAS-bound",
        cwd: "/tmp/project",
        mcp: { mode: "explicit", serverIds: [randomUUID()] },
      },
    }),
    (error) => error instanceof McpContractError && error.code === "mcp_catalog_digest_required",
  );
  assert.throws(
    () => parseTaskCommandEnvelope({
      ...envelope({ commandId: randomUUID(), taskId }),
      intent: {
        type: "task.start",
        prompt: "Plugin selection must be CAS-bound",
        cwd: "/tmp/project",
        plugins: { mode: "enabled" },
      },
    }),
    (error) => error instanceof PluginContractError && error.code === "plugin_catalog_digest_required",
  );

  const recover = parseTaskCommandEnvelope({
    ...envelope({ commandId: randomUUID(), taskId }),
    intent: { type: "task.recover" },
  });
  assert.deepEqual(recover.intent, { type: "task.recover" });

  const unusualPath = "folder/line\nbreak\t-leading.txt";
  const stage = parseTaskCommandEnvelope({
    ...envelope({ commandId: randomUUID(), taskId }),
    intent: { type: "git.stage", paths: [unusualPath], expectedWorkspaceHash: "a".repeat(64) },
  });
  assert.deepEqual(stage.intent, {
    type: "git.stage",
    paths: [unusualPath],
    expectedWorkspaceHash: "a".repeat(64),
  });
  const discard = parseTaskCommandEnvelope({
    ...envelope({ commandId: randomUUID(), taskId }),
    intent: {
      type: "git.discard",
      paths: ["file.txt"],
      scope: "all",
      previewToken: randomUUID(),
      confirmation: "DISCARD 1 FILES",
    },
  });
  assert.equal(discard.intent.type, "git.discard");
  const commit = parseTaskCommandEnvelope({
    ...envelope({ commandId: randomUUID(), taskId }),
    intent: { type: "git.commit", message: "safe commit", expectedIndexTree: "b".repeat(40) },
  });
  assert.equal(commit.intent.type === "git.commit" ? commit.intent.expectedIndexTree.length : 0, 40);
  const restore = parseTaskCommandEnvelope({
    ...envelope({ commandId: randomUUID(), taskId }),
    intent: {
      type: "checkpoint.restore-files",
      checkpointId: randomUUID(),
      previewToken: randomUUID(),
      confirmation: "RESTORE 2 FILES",
    },
  });
  assert.equal(restore.intent.type, "checkpoint.restore-files");

  const reorderedGraphCommand = envelope({
    intent: {
      type: "task.start",
      prompt: "Stable comparison",
      graph: { id: "g", name: "Graph", nodes: [], edges: [] },
    },
  });
  const sameGraphDifferentKeyOrder = parseTaskCommandEnvelope({
    ...reorderedGraphCommand,
    intent: {
      graph: { edges: [], nodes: [], name: "Graph", id: "g" },
      prompt: "Stable comparison",
      type: "task.start",
    },
  });
  assert.equal(commandMatches({
    ...reorderedGraphCommand,
    intentType: "task.start",
    status: "pending",
    createdAt: 1,
  }, sameGraphDifferentKeyOrder), true);

  assert.throws(
    () => parseTaskCommandEnvelope({ ...envelope(), surprise: true }),
    /unknown command field/,
  );
  assert.throws(
    () => parseTaskCommandEnvelope({ ...envelope(), commandId: "not-a-uuid" }),
    /must be a UUID/,
  );
  assert.throws(
    () => parseTaskCommandEnvelope({ ...envelope(), expectedRevision: -1 }),
    /non-negative safe integer/,
  );
  assert.throws(
    () => parseTaskCommandEnvelope({ ...envelope(), intent: { type: "task.stop", extra: 1 } }),
    /unknown intent field/,
  );
  assert.throws(
    () => parseTaskCommandEnvelope({ ...envelope(), intent: { type: "task.pause" } }),
    /unsupported command intent/,
  );
  assert.throws(
    () => parseTaskCommandEnvelope({
      ...envelope(),
      intent: {
        type: "turn.continue",
        nodeId: "agent",
        prompt: "continue",
        references: [{ id: randomUUID(), type: "project_file", path: "/etc/passwd" }],
      },
    }),
    /project-relative/,
  );
  assert.throws(
    () => parseTaskCommandEnvelope({
      ...envelope(),
      intent: { type: "git.stage", paths: ["../escape"], expectedWorkspaceHash: "a".repeat(64) },
    }),
    /parent|project-relative|dot/,
  );
});

test("turn.steer is exact text-only UTF-8 and preserves whitespace", () => {
  const turnId = randomUUID();
  const prompt = "  inject 🚀\n\tkeep exact trailing space  ";
  const parsed = parseTaskCommandEnvelope(envelope({
    intent: { type: "turn.steer", turnId, nodeId: " agent ", prompt },
  }));
  assert.deepEqual(parsed.intent, {
    type: "turn.steer",
    turnId,
    nodeId: "agent",
    prompt,
  });
  assert.throws(() => parseTaskCommandEnvelope(envelope({
    intent: { type: "turn.steer", turnId, nodeId: "agent", prompt: "bad\u0001text" },
  })), /forbidden control/);
  assert.throws(() => parseTaskCommandEnvelope({
    ...envelope(),
    intent: {
      type: "turn.steer",
      turnId,
      nodeId: "agent",
      prompt: "text",
      references: [],
    },
  }), /unknown intent field/);
  assert.throws(() => parseTaskCommandEnvelope(envelope({
    intent: { type: "turn.steer", turnId, nodeId: "agent", prompt: "🚀".repeat(25_001) },
  })), /UTF-8 bytes/);
});

test("task revision advances only when an accepted operator command explicitly advances it", () => {
  const run = runRecord();
  assert.equal(taskRevision(run), 0);
  run.updatedAt = 100;
  assert.equal(taskRevision(run), 0);
  assert.equal(advanceTaskRevision(run), 1);
  run.events.push({ type: "text", nodeId: "agent", delta: "background" });
  assert.equal(taskRevision(run), 1);
  assert.equal(advanceTaskRevision(run), 2);
});

test("V1.1 goal evidence sources, fork boundaries, and compaction provenance parse strictly", () => {
  const taskId = randomUUID();
  const goalId = randomUUID();
  const evidenceId = randomUUID();
  const valid = parseTaskCommandEnvelope({
    ...envelope({ taskId }),
    intent: {
      type: "goal.update",
      goalId,
      evidence: {
        evidenceId,
        kind: "event",
        summary: "durable turn completed",
        outcome: "supports",
        eventSeq: 7,
      },
    },
  });
  assert.equal(valid.intent.type, "goal.update");

  for (const evidence of [
    { evidenceId, kind: "event", summary: "bad", outcome: "neutral", artifactId: randomUUID() },
    { evidenceId, kind: "artifact", summary: "bad", outcome: "neutral", eventSeq: 1 },
    { evidenceId, kind: "test", summary: "bad", outcome: "neutral", eventSeq: 1 },
    { evidenceId, kind: "operator_note", summary: "bad", outcome: "neutral", artifactId: randomUUID() },
  ]) {
    assert.throws(() => parseTaskCommandEnvelope({
      ...envelope({ taskId }),
      intent: { type: "goal.update", goalId, evidence },
    }), /evidence|eventSeq|artifactId/);
  }
  assert.throws(() => parseTaskCommandEnvelope({
    ...envelope({ taskId }),
    intent: {
      type: "goal.update",
      goalId,
      evidence: {
        evidenceId,
        kind: "event",
        summary: "clients cannot forge ancestry",
        outcome: "neutral",
        eventSeq: 1,
        sourceTaskId: randomUUID(),
      },
    },
  }), /unknown intent\.evidence field/);

  const compact = parseTaskCommandEnvelope({
    ...envelope({ taskId }),
    intent: {
      type: "context.compact",
      contextRevisionId: randomUUID(),
      baseContextRevisionId: randomUUID(),
      expectedHeadSeq: 9,
      summary: "exact provider output",
      summarySourceEventSeq: 8,
    },
  });
  assert.equal(compact.intent.type, "context.compact");
  const fork = parseTaskCommandEnvelope({
    ...envelope({ taskId }),
    intent: {
      type: "task.fork",
      childTaskId: randomUUID(),
      baseTurnId: randomUUID(),
      expectedHeadSeq: 9,
      goalInheritance: "active",
      isolation: "isolated_git_worktree",
    },
  });
  assert.equal(fork.intent.type, "task.fork");
});

test("durable command claims replay one settled result and reject commandId rebinding", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-commands-"));
  const database = path.join(directory, "state.sqlite");
  const command = envelope({ expectedRevision: 7 });
  const store = new DurableStore(database);
  try {
    const first = store.claimCommand(command, 100);
    assert.equal(first.created, true);
    assert.equal(first.record.status, "pending");

    const concurrentReplay = store.claimCommand(command, 101);
    assert.equal(concurrentReplay.created, false);
    assert.equal(concurrentReplay.record.status, "pending");
    assert.equal(commandMatches(concurrentReplay.record, command), true);

    const settled = store.settleCommand(command.commandId, {
      status: "applied",
      revisionBefore: 7,
      revisionAfter: 8,
      httpStatus: 200,
      result: { ok: true },
    }, 110);
    assert.equal(settled.status, "applied");
    assert.deepEqual(commandResult(settled, false), {
      protocol: "spaghedag.task-command-results",
      version: 1,
      commandId: command.commandId,
      taskId: command.taskId,
      intentType: "task.rename",
      status: "applied",
      replayed: false,
      revisionBefore: 7,
      revisionAfter: 8,
      result: { ok: true },
    });
    assert.throws(
      () => store.settleCommand(command.commandId, {
        status: "applied",
        revisionBefore: 7,
        revisionAfter: 9,
        httpStatus: 200,
      }),
      /not pending/,
    );

    const rebound = store.claimCommand({
      ...command,
      intent: { type: "task.pin", pinned: true },
    });
    assert.equal(rebound.created, false);
    assert.equal(commandMatches(rebound.record, {
      ...command,
      intent: { type: "task.pin", pinned: true },
    }), false);
  } finally {
    store.close();
  }

  const reopened = new DurableStore(database);
  try {
    const replay = reopened.claimCommand(command);
    assert.equal(replay.created, false);
    assert.equal(replay.record.status, "applied");
    assert.equal(replay.record.httpStatus, 200);
    assert.deepEqual(replay.record.result, { ok: true });
    assert.equal(replay.record.createdAt, 100);
    assert.equal(replay.record.completedAt, 110);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a crash-left pending command stays uncertain after reopen and is never auto-reapplied", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-command-pending-"));
  const database = path.join(directory, "state.sqlite");
  const command = envelope({ intent: { type: "task.stop" } });
  const first = new DurableStore(database);
  first.claimCommand(command, 500);
  first.close();

  const reopened = new DurableStore(database);
  try {
    const lookup = reopened.getCommand(command.commandId);
    assert.equal(lookup?.status, "pending");
    assert.equal(lookup?.completedAt, undefined);
    const retry = reopened.claimCommand(command, 999);
    assert.equal(retry.created, false);
    assert.equal(retry.record.status, "pending");
    assert.equal(retry.record.createdAt, 500);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejected command outcomes are durable and replay their conflict details", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-command-rejected-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const command = envelope({ expectedRevision: 2 });
  try {
    store.claimCommand(command);
    const rejected = store.settleCommand(command.commandId, {
      status: "rejected",
      revisionBefore: 4,
      revisionAfter: 4,
      httpStatus: 409,
      error: {
        code: "revision_conflict",
        message: "expected task revision 2, but current revision is 4",
      },
    });
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.httpStatus, 409);
    assert.equal(rejected.error?.code, "revision_conflict");
    assert.equal(store.claimCommand(command).record.error?.message, rejected.error?.message);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
