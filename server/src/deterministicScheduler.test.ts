import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, GraphNode } from "./types.js";

function node(id: string, type: GraphNode["type"]): GraphNode {
  return { id, type, label: id, config: {}, position: { x: 0, y: 0 } };
}

function pureLinearGraph(id: string): Graph {
  return {
    id,
    name: "Pure linear prompt passthrough",
    // Language-v2 defines Merge as an ordinary pure host passthrough. Legacy
    // graphs reserve Merge for proven Fan-out convergence.
    languageVersion: 2,
    nodes: [node("input", "input"), node("merge", "merge"), node("output", "output")],
    edges: [
      { id: "input-merge", from: "input", to: "merge", kind: "success" },
      { id: "merge-output", from: "merge", to: "output", kind: "success" },
    ],
  };
}

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("deterministic task did not settle");
}

test("durable pure scheduler propagates the exact task prompt to final output", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-prompt-seed-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph = pureLinearGraph(`prompt-seed-${taskId}`);
  const prompt = "Release smoke: durable command and pure scheduler";
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);

  try {
    startRun({ taskId, graph, graphId: graph.id, prompt, cwd: "/tmp" });
    await waitForTerminal(store, taskId);

    const run = store.getRun(taskId);
    assert.equal(run?.status, "ok");
    assert.equal(run?.finalOutput, prompt);

    const events = store.listRunEvents(taskId);
    assert.equal(events.length, 12);
    assert.deepEqual(
      events.filter((event) => event.type === "text"),
      [{ type: "text", nodeId: "output", delta: prompt }],
    );
    assert.deepEqual(
      events.filter((event) => event.type === "run-end"),
      [{ type: "run-end", status: "ok", finalOutput: prompt, totalUsage: run?.totalUsage }],
    );
    assert.equal(events.filter((event) => event.type === "turn-end").length, 1);

    const workItems = store.listSchedulerWorkItems(taskId);
    assert.deepEqual(workItems.map((item) => item.inputs), [[prompt], [prompt], [prompt]]);
    assert.deepEqual(workItems.map((item) => item.outputs), [[prompt], [prompt], [prompt]]);
    assert.equal(store.getSchedulerGeneration(taskId)?.finalOutput, prompt);
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});
