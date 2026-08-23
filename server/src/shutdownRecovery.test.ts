import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import {
  getActiveRun,
  shutdownActiveRuns,
  startRun,
  stopRun,
} from "./engine.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, GraphNode } from "./types.js";

function node(id: string, type: GraphNode["type"]): GraphNode {
  return { id, type, label: id, config: {}, position: { x: 0, y: 0 } };
}

function longPureGraph(id: string): Graph {
  const nodes: GraphNode[] = [node("input", "input")];
  for (let index = 0; index < 24; index += 1) nodes.push(node(`merge-${index}`, "merge"));
  nodes.push(node("output", "output"));
  return {
    id,
    name: "Long pure graph",
    // Language-v2 gives these pure Merge stages explicit passthrough
    // semantics; legacy Merge is reserved for proven Fan-out convergence.
    languageVersion: 2,
    nodes,
    edges: nodes.slice(0, -1).map((from, index) => ({
      id: `edge-${index}`,
      from: from!.id,
      to: nodes[index + 1]!.id,
      kind: "success",
    })),
  };
}

async function waitForSettled(taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (getActiveRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("task did not settle");
}

test("server shutdown remains recoverable while explicit task.stop remains terminal stopped", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-shutdown-recovery-"));
  const database = path.join(directory, "state.sqlite");
  const store = new DurableStore(database);
  const restoreStore = installDurableStoreForTests(store);
  const shutdownTask = randomUUID();
  const stoppedTask = randomUUID();
  const runFiles = [shutdownTask, stoppedTask].map((id) => path.join(RUNS_DIR, `${id}.json`));
  try {
    startRun({
      taskId: shutdownTask,
      graph: longPureGraph(`shutdown-${shutdownTask}`),
      graphId: `shutdown-${shutdownTask}`,
      prompt: "survive a server restart",
      cwd: "/tmp",
    });
    await shutdownActiveRuns();
    assert.equal(store.getRun(shutdownTask)?.status, "running");
    assert.equal(
      store.listRunEvents(shutdownTask).some((event) => event.type === "run-end"),
      false,
    );

    startRun({
      taskId: stoppedTask,
      graph: longPureGraph(`stop-${stoppedTask}`),
      graphId: `stop-${stoppedTask}`,
      prompt: "stop by operator request",
      cwd: "/tmp",
    });
    assert.equal(stopRun(stoppedTask), true);
    await waitForSettled(stoppedTask);
    assert.equal(store.getRun(stoppedTask)?.status, "stopped");
    assert.equal(store.getTaskRuntime(stoppedTask)?.executionState, "stopped");
    assert.equal(
      store.listRunEvents(stoppedTask).some((event) => event.type === "run-end"),
      true,
    );
  } finally {
    restoreStore();
    store.close();
  }

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.markRunningRunsInterrupted(), [shutdownTask]);
    assert.equal(reopened.assessSchedulerRecovery(shutdownTask).state, "recoverable");
    assert.equal(reopened.getRun(stoppedTask)?.status, "stopped");
    assert.equal(reopened.assessSchedulerRecovery(stoppedTask).state, "unavailable");
  } finally {
    reopened.close();
    for (const runFile of runFiles) rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});
