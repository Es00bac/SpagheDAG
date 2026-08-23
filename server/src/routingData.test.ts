import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import {
  inferOutputDataType,
  routingDataTypeKey,
  routingDataTypesCompatible,
  validateGraphConnection,
  validateRoutingGraph,
} from "./routingLanguage.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph } from "./types.js";

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("typed data task did not settle");
}

function typedListProgram(id: string): Graph {
  return {
    id,
    name: "Conditional typed working set",
    nodes: [
      { id: "input", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "candidates",
        type: "typed-list",
        label: "Candidate models",
        config: { typedList: { itemType: "text", items: [] } },
        position: { x: -500, y: 0 },
      },
      {
        id: "candidate",
        type: "literal",
        label: "Candidate",
        config: { literalType: "text", literalValue: "claude-sonnet" },
        position: { x: -500, y: 180 },
      },
      {
        id: "qualified",
        type: "literal",
        label: "Qualified?",
        config: { literalType: "boolean", literalValue: true },
        position: { x: -500, y: 360 },
      },
      {
        id: "add",
        type: "list-update",
        label: "Add qualified candidate",
        config: { listUpdate: { itemType: "text", operation: "append", match: "deep-equal" } },
        position: { x: -180, y: 150 },
      },
      { id: "inspect", type: "monitor", label: "Inspect candidate set", config: {}, position: { x: 160, y: -60 } },
      { id: "route", type: "branch", label: "Working set changed?", config: {}, position: { x: 180, y: 150 } },
      { id: "output", type: "output", label: "Result", config: {}, position: { x: 520, y: 150 } },
    ],
    edges: [
      { id: "control-in", from: "input", to: "route", kind: "success", channel: "control", dataType: "control" },
      { id: "control-true", from: "route", sourceHandle: "true", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "control-false", from: "route", sourceHandle: "false", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "list", from: "candidates", sourceHandle: "list", to: "add", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "item", from: "candidate", sourceHandle: "value", to: "add", targetHandle: "item", kind: "success", channel: "data", dataType: "text" },
      { id: "condition", from: "qualified", sourceHandle: "value", to: "add", targetHandle: "condition", kind: "success", channel: "data", dataType: "boolean" },
      { id: "inspect-list", from: "add", sourceHandle: "list", to: "inspect", targetHandle: "value", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "changed", from: "add", sourceHandle: "changed", to: "route", targetHandle: "condition", kind: "success", channel: "data", dataType: "boolean" },
    ],
  };
}

test("recursive list and envelope contracts are structural and readable", () => {
  const candidates = { kind: "list", item: "model-candidate" } as const;
  const nested = { kind: "envelope", item: candidates } as const;
  assert.equal(routingDataTypeKey(nested), "envelope<list<model-candidate>>");
  assert.equal(routingDataTypesCompatible(candidates, { kind: "list", item: "any" }), true);
  assert.equal(routingDataTypesCompatible(candidates, { kind: "list", item: "work-item" }), false);
  assert.equal(routingDataTypesCompatible(candidates, { kind: "envelope", item: "model-candidate" }), false);
});

test("compiler enforces configured collection item types", () => {
  const graph = typedListProgram("typed-list-compile");
  assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);
  assert.deepEqual(inferOutputDataType(graph, "add", "list"), { kind: "list", item: "text" });

  const badEdge = {
    ...graph.edges.find((edge) => edge.id === "item")!,
    id: "wrong-item",
    from: "qualified",
  };
  const result = validateGraphConnection(graph, badEdge);
  assert.equal(result.valid, false);
  assert.match(result.reason ?? "", /boolean cannot connect to text/);

  const invalid = structuredClone(graph);
  const list = invalid.nodes.find((node) => node.id === "candidates")!;
  list.config.typedList = {
    itemType: "work-item",
    items: [{ id: "not-work", value: "plain text" }],
  };
  assert.ok(validateRoutingGraph(invalid).some((item) => item.code === "data-collection-config" && item.nodeId === "candidates"));
});

test("conditional list update creates a stable typed working-set version and routes on changed", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-routing-data-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph = typedListProgram(`typed-list-runtime-${taskId}`);
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Select a qualified model", cwd: "/tmp" });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    const events = store.listRunEvents(taskId);
    assert.ok(events.some((event) => event.type === "route-decision" && event.nodeId === "route" && event.branch === "true"));
    assert.ok(events.some((event) => event.type === "routing-value" && event.nodeId === "add" && event.port === "changed" && event.value === true));
    const listEvent = events.find((event) => event.type === "routing-value" && event.nodeId === "add" && event.port === "list");
    assert.ok(listEvent && listEvent.type === "routing-value");
    if (listEvent && listEvent.type === "routing-value") {
      assert.deepEqual(listEvent.dataType, { kind: "list", item: "text" });
      const value = listEvent.value as { valueId: string; parentValueId: string; items: Array<{ id: string; value: unknown }> };
      assert.match(value.valueId, /^data_[0-9a-f]{64}$/);
      assert.match(value.parentValueId, /^data_[0-9a-f]{64}$/);
      assert.notEqual(value.valueId, value.parentValueId);
      assert.equal(value.items.length, 1);
      assert.equal(value.items[0]?.value, "claude-sonnet");
      assert.match(value.items[0]?.id ?? "", /^item_[0-9a-f]{24}$/);
    }
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});
