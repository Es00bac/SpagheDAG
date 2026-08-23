import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import {
  checkpointStateHash,
  contentSha256,
  runtimeEffectId,
} from "./runtimeJournal.js";
import type { Graph, RunRecord } from "./types.js";

const graph: Graph = { id: "journal", name: "Journal", nodes: [], edges: [] };

function runRecord(id: string): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt: "journal the work",
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

test("observational checkpoints are immutable, hashed, and explicitly non-restorable", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-checkpoints-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "checkpoint-task";
  try {
    store.saveRun(runRecord(taskId));
    const begun = store.beginExecutionGeneration({
      taskId,
      graph,
      lastEventSeq: 0,
      observed: { boundary: "task-started" },
      at: 100,
    });
    assert.equal(begun.runtime.generation, 1);
    assert.equal(begun.runtime.recoveryState, "none");
    assert.equal(begun.checkpoint.restorable, false);
    assert.equal(begun.checkpoint.stateHash, checkpointStateHash(begun.checkpoint.state));
    assert.equal(begun.checkpoint.coverage.durableWorklist, false);

    const boundary = store.recordObservationalCheckpoint({
      taskId,
      reason: "node-end",
      lastEventSeq: 3,
      observed: { boundary: "node-end", nodeId: "agent", status: "ok" },
      at: 110,
    });
    assert.equal(boundary.ordinal, 2);
    assert.equal(boundary.lastEventSeq, 3);
    assert.equal(boundary.stateHash, checkpointStateHash(boundary.state));
    assert.deepEqual(store.listExecutionCheckpoints(taskId), [begun.checkpoint, boundary]);

    const next = store.beginExecutionGeneration({
      taskId,
      graph,
      lastEventSeq: 3,
      observed: { boundary: "turn-continued" },
      at: 120,
    });
    assert.equal(next.runtime.generation, 2);
    assert.deepEqual(store.listExecutionGenerations(taskId).map((item) => item.generation), [1, 2]);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("effect identity deduplicates exact intent and fails closed on changed intent", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-effects-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "effect-task";
  const base = {
    taskId,
    generation: 1,
    attemptId: "attempt-1",
    sourceKind: "acp-client",
    sourceCallId: "native:17",
    operation: "fs.writeTextFile",
    recoveryClass: "probeable" as const,
    intent: { path: "src/a.ts", content: "private source" },
    redactedIntent: {
      path: "src/a.ts",
      desiredSha256: contentSha256("private source"),
    },
  };
  try {
    store.saveRun(runRecord(taskId));
    store.beginExecutionGeneration({ taskId, graph });
    const first = store.prepareEffect(base, 200);
    assert.equal(first.created, true);
    assert.equal(first.record.effectId, runtimeEffectId(base));
    assert.equal(JSON.stringify(first.record.redactedIntent).includes("private source"), false);

    const replay = store.prepareEffect({
      ...base,
      intent: { content: "private source", path: "src/a.ts" },
    }, 201);
    assert.equal(replay.created, false);
    assert.equal(replay.record.effectId, first.record.effectId);
    assert.throws(
      () => store.prepareEffect({
        ...base,
        intent: { path: "src/a.ts", content: "different source" },
      }),
      /different intent/,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup makes only dispatched unsettled effects uncertain and blocks automatic recovery", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-effect-recovery-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = "uncertain-task";
  const first = new DurableStore(database);
  first.saveRun(runRecord(taskId));
  first.beginExecutionGeneration({ taskId, graph });
  const dispatched = first.prepareEffect({
    taskId,
    generation: 1,
    attemptId: "attempt-a",
    sourceKind: "acp-client",
    sourceCallId: "native:1",
    operation: "terminal.create",
    recoveryClass: "manual",
    intent: { command: "touch", args: ["marker"] },
    redactedIntent: { command: "touch", argCount: 1 },
  }, 300).record;
  const prepared = first.prepareEffect({
    taskId,
    generation: 1,
    attemptId: "attempt-a",
    sourceKind: "acp-client",
    sourceCallId: "native:2",
    operation: "fs.writeTextFile",
    recoveryClass: "probeable",
    intent: { path: "marker", content: "x" },
    redactedIntent: { path: "marker", desiredSha256: contentSha256("x") },
  }, 301).record;
  first.transitionEffect(dispatched.effectId, "in_flight", {
    reason: "dispatch",
    at: 302,
  });
  first.close();

  const reopened = new DurableStore(database);
  try {
    const runtime = reopened.markTaskRuntimeInterrupted(taskId, 9, 400);
    assert.equal(runtime?.executionState, "interrupted");
    assert.equal(runtime?.recoveryState, "needs_operator");
    assert.equal(runtime?.recoveryReason, "unsettled_effects");
    assert.equal(reopened.getEffect(dispatched.effectId)?.state, "uncertain");
    assert.equal(reopened.getEffect(prepared.effectId)?.state, "prepared");
    assert.deepEqual(
      reopened.listEffectTransitions(dispatched.effectId).map((item) => item.toState),
      ["prepared", "in_flight", "uncertain"],
    );
    const checkpoint = reopened.listExecutionCheckpoints(taskId).at(-1);
    assert.equal(checkpoint?.reason, "process-interrupted");
    assert.equal(checkpoint?.restorable, false);
    assert.deepEqual(checkpoint?.state.unsettledEffectIds.sort(),
      [dispatched.effectId, prepared.effectId].sort());
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a terminal checkpoint cannot hide an ambiguous external effect", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-terminal-effect-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "terminal-effect-task";
  try {
    store.saveRun(runRecord(taskId));
    store.beginExecutionGeneration({ taskId, graph });
    const effect = store.prepareEffect({
      taskId,
      generation: 1,
      attemptId: "attempt-terminal",
      sourceKind: "acp-client",
      sourceCallId: "native:terminal",
      operation: "terminal.create",
      recoveryClass: "manual",
      intent: { command: "sh", args: ["-c", "touch marker"] },
      redactedIntent: { command: "sh", argCount: 2 },
    }, 500).record;
    store.transitionEffect(effect.effectId, "in_flight", { reason: "dispatch", at: 501 });
    store.transitionEffect(effect.effectId, "uncertain", {
      reason: "transport failed after dispatch",
      at: 502,
    });

    store.recordObservationalCheckpoint({
      taskId,
      reason: "task-terminal",
      lastEventSeq: 12,
      observed: { boundary: "task-terminal", status: "ok" },
      executionState: "succeeded",
      recoveryState: "none",
      terminal: true,
      at: 503,
    });

    const runtime = store.getTaskRuntime(taskId);
    assert.equal(runtime?.executionState, "succeeded");
    assert.equal(runtime?.recoveryState, "needs_operator");
    assert.equal(runtime?.recoveryReason, "unsettled_effects");
    assert.deepEqual(
      store.listExecutionCheckpoints(taskId).at(-1)?.state.unsettledEffectIds,
      [effect.effectId],
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
