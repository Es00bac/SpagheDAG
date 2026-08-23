import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import {
  commandMatches,
  commandResult,
  taskRevision,
} from "./taskCommands.js";
import type { Graph, GraphNode, RunRecord, TaskCommandEnvelope, WsEvent } from "./types.js";

function node(id: string, type: GraphNode["type"]): GraphNode {
  return { id, type, label: id, config: {}, position: { x: 0, y: 0 } };
}

function linearGraph(middle: GraphNode["type"] = "merge"): Graph {
  return {
    id: `linear-${middle}`,
    name: `Linear ${middle}`,
    nodes: [node("input", "input"), node("middle", middle), node("output", "output")],
    edges: [
      { id: "input-middle", from: "input", to: "middle", kind: "success" },
      { id: "middle-output", from: "middle", to: "output", kind: "success" },
    ],
  };
}

function runRecord(id: string, graph: Graph, revision = 0): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt: "recover deterministic work",
    revision,
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

function nodeEnd(nodeId: string): WsEvent {
  return {
    type: "node-end",
    nodeId,
    status: "ok",
    usage: { inputTokens: 0, outputTokens: 0 },
    durationMs: 1,
  };
}

test("observational-only checkpoint databases migrate before a restorable frontier is inserted", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-checkpoint-migration-"));
  const database = path.join(directory, "state.sqlite");
  const legacy = new DatabaseSync(database);
  legacy.exec(`
    CREATE TABLE execution_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      scheduler_revision INTEGER NOT NULL,
      schema_version INTEGER NOT NULL CHECK (schema_version = 1),
      reason TEXT NOT NULL,
      restorable INTEGER NOT NULL CHECK (restorable = 0),
      coverage_json TEXT NOT NULL,
      state_json TEXT NOT NULL,
      state_hash TEXT NOT NULL,
      last_event_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (task_id, generation, ordinal)
    );
  `);
  legacy.close();
  const store = new DurableStore(database);
  try {
    const taskId = randomUUID();
    const graph = linearGraph();
    store.saveRun(runRecord(taskId, graph));
    const begun = store.beginExecutionGeneration({
      taskId,
      graph,
      scheduler: { mode: "graph" },
    });
    assert.equal(begun.checkpoint.restorable, true);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("kill/reopen resumes the verified frontier without repeating completed deterministic nodes", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-worklist-recovery-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = randomUUID();
  const graph = linearGraph();
  const first = new DurableStore(database);
  first.saveRun(runRecord(taskId, graph));
  const begun = first.beginExecutionGeneration({
    taskId,
    graph,
    scheduler: { mode: "graph" },
    at: 100,
  });
  assert.equal(begun.checkpoint.restorable, true);
  assert.equal(first.assessSchedulerRecovery(taskId).reason, "task_not_interrupted");

  const input = first.beginSchedulerWorkItem(taskId, 101);
  assert.equal(input.item.nodeId, "input");
  assert.deepEqual(input.item.inputs, ["recover deterministic work"]);
  first.commitSchedulerWorkItem({
    taskId,
    ordinal: input.item.ordinal,
    nodeId: "input",
    outputs: input.item.inputs,
    nextNodeId: "middle",
    events: [nodeEnd("input")],
    at: 102,
  });
  const middle = first.beginSchedulerWorkItem(taskId, 103);
  assert.equal(middle.item.nodeId, "middle");
  assert.deepEqual(middle.item.inputs, ["recover deterministic work"]);
  assert.equal(middle.events.length, 1);
  first.close(); // process dies after dispatch boundary, before pure node completion

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.markRunningRunsInterrupted(), [taskId]);
    const interrupted = reopened.getRun(taskId);
    assert.equal(interrupted?.status, "interrupted");
    const assessment = reopened.assessSchedulerRecovery(taskId);
    assert.equal(assessment.state, "recoverable");
    assert.equal(assessment.frontier?.nodeId, "middle");
    assert.equal(assessment.frontier?.status, "running");
    assert.equal(reopened.getTaskRuntime(taskId)?.recoveryState, "recoverable");
    assert.equal(reopened.listExecutionCheckpoints(taskId).at(-1)?.restorable, true);

    const recovery = reopened.beginSchedulerRecovery(taskId, interrupted!, { at: 200 });
    assert.equal(recovery.assessment.state, "recoverable");
    const resumedMiddle = reopened.beginSchedulerWorkItem(taskId, 201);
    assert.equal(resumedMiddle.item.nodeId, "middle");
    assert.deepEqual(resumedMiddle.events, []); // its durable node-start is reused
    reopened.commitSchedulerWorkItem({
      taskId,
      ordinal: resumedMiddle.item.ordinal,
      nodeId: "middle",
      outputs: [resumedMiddle.item.inputs.join("\n\n")],
      nextNodeId: "output",
      events: [nodeEnd("middle")],
      at: 202,
    });
    const output = reopened.beginSchedulerWorkItem(taskId, 203);
    assert.deepEqual(output.item.inputs, ["recover deterministic work"]);
    const terminal = interrupted!;
    terminal.status = "ok";
    terminal.finalOutput = "recover deterministic work";
    terminal.endedAt = 204;
    reopened.commitSchedulerWorkItem({
      taskId,
      ordinal: output.item.ordinal,
      nodeId: "output",
      outputs: output.item.inputs,
      events: [
        { type: "text", nodeId: "output", delta: "recover deterministic work" },
        nodeEnd("output"),
        {
          type: "run-end",
          status: "ok",
          finalOutput: "recover deterministic work",
          totalUsage: terminal.totalUsage,
        },
      ],
      terminalRun: terminal,
      at: 204,
    });

    const events = reopened.listRunEvents(taskId);
    const count = (type: WsEvent["type"], nodeId: string): number => events.filter(
      (event) => event.type === type && "nodeId" in event && event.nodeId === nodeId,
    ).length;
    assert.equal(count("node-start", "input"), 1);
    assert.equal(count("node-end", "input"), 1);
    assert.equal(count("node-start", "middle"), 1);
    assert.equal(count("node-end", "middle"), 1);
    assert.equal(reopened.getRun(taskId)?.status, "ok");
    assert.equal(reopened.getRun(taskId)?.finalOutput, "recover deterministic work");
    assert.equal(reopened.getSchedulerGeneration(taskId)?.finalOutput, "recover deterministic work");
    assert.equal(reopened.getTaskRuntime(taskId)?.executionState, "succeeded");
    assert.equal(reopened.assessSchedulerRecovery(taskId).reason, "task_not_interrupted");
  } finally {
    reopened.close();
  }

  const cleanReopen = new DurableStore(database);
  try {
    assert.deepEqual(cleanReopen.markRunningRunsInterrupted(), []);
    assert.equal(cleanReopen.assessSchedulerRecovery(taskId).state, "unavailable");
  } finally {
    cleanReopen.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup repairs both legacy interruption kill points without duplicate recovery events", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-startup-admission-"));
  const database = path.join(directory, "state.sqlite");
  const graph = linearGraph();
  const beforeEventTask = randomUUID();
  const afterEventTask = randomUUID();
  const first = new DurableStore(database);
  for (const taskId of [beforeEventTask, afterEventTask]) {
    first.saveRun(runRecord(taskId, graph));
    first.beginExecutionGeneration({ taskId, graph, scheduler: { mode: "graph" } });
    const interrupted = first.getRun(taskId)!;
    interrupted.status = "interrupted";
    interrupted.error = "server restarted while run was active";
    interrupted.endedAt = 50;
    first.saveRun(interrupted); // old kill point: run row committed first
  }
  first.appendTaskEvent(afterEventTask, {
    type: "recovery",
    runId: afterEventTask,
    action: "interrupted",
    message: "server restarted while run was active",
    ts: 51,
  }); // old second kill point: event committed, runtime still running
  first.close();

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(
      reopened.markRunningRunsInterrupted().sort(),
      [afterEventTask, beforeEventTask].sort(),
    );
    for (const taskId of [beforeEventTask, afterEventTask]) {
      assert.equal(reopened.getRun(taskId)?.status, "interrupted");
      assert.equal(reopened.getTaskRuntime(taskId)?.executionState, "interrupted");
      assert.equal(reopened.assessSchedulerRecovery(taskId).state, "recoverable");
      assert.equal(
        reopened.listRunEvents(taskId).filter(
          (event) => event.type === "recovery" && event.action === "interrupted",
        ).length,
        1,
      );
      const checkpoint = reopened.listExecutionCheckpoints(taskId).at(-1)!;
      assert.equal(checkpoint.lastEventSeq, reopened.listRunEvents(taskId).length);
      assert.equal(checkpoint.restorable, true);
    }
    assert.deepEqual(reopened.markRunningRunsInterrupted(), []);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unsupported graph families, approvals, and effects never advertise recovery", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-recovery-boundary-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  try {
    for (const type of ["model", "adaptive", "fanout"] as const) {
      const taskId = `${type}-${randomUUID()}`;
      const graph = linearGraph(type);
      store.saveRun(runRecord(taskId, graph));
      const begun = store.beginExecutionGeneration({
        taskId,
        graph,
        scheduler: { mode: "graph" },
      });
      assert.equal(begun.checkpoint.restorable, false);
      store.markRunningRunsInterrupted();
      const assessment = store.assessSchedulerRecovery(taskId);
      assert.equal(assessment.state, "unavailable");
      assert.equal(assessment.reason, `unsupported_node:${type}`);
    }

    const approvalTask = randomUUID();
    const deterministic = linearGraph();
    store.saveRun(runRecord(approvalTask, deterministic));
    store.beginExecutionGeneration({
      taskId: approvalTask,
      graph: deterministic,
      scheduler: { mode: "graph" },
    });
    store.appendTaskEvent(approvalTask, {
      type: "approval-request",
      nodeId: "unexpected",
      sessionId: "session",
      requestId: "approval-1",
      toolCall: {},
      options: [],
    });
    store.markRunningRunsInterrupted();
    assert.equal(store.assessSchedulerRecovery(approvalTask).state, "needs_operator");
    assert.equal(store.assessSchedulerRecovery(approvalTask).reason, "approval_state_not_captured");
    assert.equal(store.listExecutionCheckpoints(approvalTask).at(-1)?.restorable, false);

    const effectTask = randomUUID();
    store.saveRun(runRecord(effectTask, deterministic));
    store.beginExecutionGeneration({
      taskId: effectTask,
      graph: deterministic,
      scheduler: { mode: "graph" },
    });
    store.prepareEffect({
      taskId: effectTask,
      generation: 1,
      attemptId: "attempt",
      sourceKind: "test",
      sourceCallId: "call",
      operation: "external.write",
      recoveryClass: "manual",
      intent: { value: "secret" },
      redactedIntent: { valueHash: "redacted" },
    });
    store.markRunningRunsInterrupted();
    assert.equal(store.assessSchedulerRecovery(effectTask).state, "needs_operator");
    assert.equal(store.assessSchedulerRecovery(effectTask).reason, "unsettled_effects");
    assert.equal(store.listExecutionCheckpoints(effectTask).at(-1)?.restorable, false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("task.recover command receipts replay exact IDs and stale revisions reject durably", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-recover-command-"));
  const database = path.join(directory, "state.sqlite");
  const store = new DurableStore(database);
  const taskId = randomUUID();
  const graph = linearGraph();
  try {
    store.saveRun(runRecord(taskId, graph, 4));
    store.beginExecutionGeneration({ taskId, graph, scheduler: { mode: "graph" } });
    store.markRunningRunsInterrupted();
    assert.equal(store.assessSchedulerRecovery(taskId).state, "recoverable");

    const envelope: TaskCommandEnvelope = {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: randomUUID(),
      taskId,
      expectedRevision: 4,
      actor: "operator:test",
      intent: { type: "task.recover" },
    };
    const claim = store.claimCommand(envelope, 100);
    assert.equal(claim.created, true);
    const run = store.getRun(taskId)!;
    assert.equal(taskRevision(run), envelope.expectedRevision);
    const recovery = store.beginSchedulerRecovery(taskId, run, {
      commandId: envelope.commandId,
      at: 101,
    });
    const applied = recovery.command!;
    assert.equal(applied.status, "applied");
    assert.equal(applied.revisionBefore, 4);
    assert.equal(applied.revisionAfter, 5);
    assert.equal(taskRevision(store.getRun(taskId)!), 5);
    assert.deepEqual(
      (applied.result as { frontier: unknown }).frontier,
      recovery.assessment.frontier,
    );
    assert.deepEqual(Object.keys(
      (applied.result as { frontier: Record<string, unknown> }).frontier,
    ).sort(), [
      "generation",
      "inputs",
      "nodeId",
      "ordinal",
      "status",
      "taskId",
    ]);

    // Simulate process death immediately after the recovery-start transaction:
    // the revision and receipt must already be durable and replayable.
    store.close();
    const reopened = new DurableStore(database);
    reopened.markRunningRunsInterrupted();
    const replay = reopened.claimCommand(envelope, 103);
    assert.equal(replay.created, false);
    assert.equal(commandMatches(replay.record, envelope), true);
    assert.equal(commandResult(replay.record, true).replayed, true);
    assert.deepEqual(replay.record, applied);

    const stale: TaskCommandEnvelope = {
      ...envelope,
      commandId: randomUUID(),
      expectedRevision: 4,
    };
    const staleClaim = reopened.claimCommand(stale, 104);
    assert.equal(staleClaim.created, true);
    const revisionNow = taskRevision(reopened.getRun(taskId)!);
    assert.equal(revisionNow, 5);
    const rejected = reopened.settleCommand(stale.commandId, {
      status: "rejected",
      revisionBefore: revisionNow,
      revisionAfter: revisionNow,
      httpStatus: 409,
      error: { code: "revision_conflict", message: "stale recovery revision" },
    }, 105);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.revisionAfter, 5);
    assert.equal(reopened.claimCommand(stale, 106).record.error?.code, "revision_conflict");
    reopened.close();
  } finally {
    try {
      store.close();
    } catch {
      /* already closed at the simulated kill point */
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
