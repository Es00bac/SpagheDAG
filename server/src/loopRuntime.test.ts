import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import { providers } from "./providers/index.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, GraphNode } from "./types.js";

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("structured loop task did not settle");
}

function node(
  id: string,
  type: GraphNode["type"],
  parentLoopId?: string,
  config: GraphNode["config"] = {},
): GraphNode {
  return {
    id,
    type,
    label: id,
    config,
    position: { x: 0, y: 0 },
    ...(parentLoopId ? { parentLoopId } : {}),
  };
}

function boundedLoopGraph(id: string): Graph {
  return {
    id,
    name: "Bounded agent work loop",
    languageVersion: 2,
    limits: { maxControlSteps: 100, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("agent-loop", "loop-region", undefined, {
        loop: {
          maxIterations: 3,
          entries: [{ id: "task", label: "Task intake" }],
          exits: [
            { id: "done", label: "Completed", kind: "complete" },
            { id: "exhausted", label: "Iteration guard", kind: "exhausted" },
          ],
          exhaustedExitId: "exhausted",
        },
      }),
      node("work", "merge", "agent-loop"),
      node("again", "loop-next", "agent-loop"),
      node("output", "output"),
    ],
    edges: [
      { id: "enter", from: "input", to: "agent-loop", targetHandle: "enter:task", kind: "success", channel: "control", dataType: "control" },
      { id: "body", from: "agent-loop", sourceHandle: "body:task", to: "work", kind: "success", channel: "control", dataType: "control" },
      { id: "work-next", from: "work", to: "again", kind: "success", channel: "control", dataType: "control" },
      { id: "again-loop", from: "again", sourceHandle: "next", to: "agent-loop", targetHandle: "next", kind: "success", channel: "control", dataType: "control" },
      { id: "done", from: "agent-loop", sourceHandle: "exit:done", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "exhausted", from: "agent-loop", sourceHandle: "exit:exhausted", to: "output", kind: "success", channel: "control", dataType: "control" },
    ],
  };
}

test("language-v2 executes a bounded loop through its named exhausted exit", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-loop-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph = boundedLoopGraph(`bounded-loop-${taskId}`);
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Iterate until the guard", cwd: "/tmp" });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    const events = store.listRunEvents(taskId);
    const starts = events.filter((event) => event.type === "loop-iteration" && event.phase === "started");
    const completed = events.filter((event) => event.type === "loop-iteration" && event.phase === "completed");
    assert.equal(starts.length, 3);
    assert.equal(completed.length, 3);
    assert.deepEqual(starts.map((event) => event.type === "loop-iteration" ? event.iteration : -1), [1, 2, 3]);
    assert.equal(new Set(starts.map((event) => event.type === "loop-iteration" ? event.iterationId : "")).size, 3);
    const exit = events.find((event) => event.type === "loop-exit");
    assert.ok(exit && exit.type === "loop-exit");
    if (exit && exit.type === "loop-exit") {
      assert.equal(exit.exitId, "exhausted");
      assert.equal(exit.outcome, "exhausted");
      assert.equal(exit.completedIterations, 3);
      assert.match(exit.reason, /maximum iterations/);
    }
    assert.equal(events.filter((event) => event.type === "loop-control" && event.action === "next").length, 3);
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("loop state atomically carries a typed work list across visible iterations", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-loop-state-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const listType = { kind: "list" as const, item: "text" as const };
  const graph: Graph = {
    id: `loop-state-${taskId}`,
    name: "Drain a loop-carried work list",
    languageVersion: 2,
    limits: { maxControlSteps: 100, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("seed", "typed-list", undefined, {
        typedList: {
          itemType: "text",
          items: [
            { id: "work-a", label: "First task", value: "alpha" },
            { id: "work-b", label: "Second task", value: "beta" },
          ],
        },
      }),
      node("work-loop", "loop-region", undefined, {
        loop: {
          maxIterations: 4,
          entries: [{ id: "work", label: "Drain work" }],
          exits: [
            { id: "done", label: "List empty", kind: "complete" },
            { id: "exhausted", label: "Iteration guard", kind: "exhausted" },
            { id: "error", label: "State error", kind: "error" },
          ],
          exhaustedExitId: "exhausted",
          errorExitId: "error",
        },
      }),
      node("remaining", "loop-state", "work-loop", {
        loopState: { valueType: listType, maxBytes: 16 * 1024 },
      }),
      node("length", "list-length", "work-loop"),
      node("first", "list-select", "work-loop", {
        listSelect: { itemType: "text", index: 0, missing: "unknown" },
      }),
      node("remove", "list-update", "work-loop", {
        listUpdate: { itemType: "text", operation: "remove-first", match: "deep-equal" },
      }),
      node("empty", "branch", "work-loop"),
      node("finish", "loop-break", "work-loop"),
      node("again", "loop-next", "work-loop"),
      node("output", "output"),
    ],
    edges: [
      { id: "enter", from: "input", to: "work-loop", targetHandle: "enter:work", kind: "success", channel: "control", dataType: "control" },
      { id: "body", from: "work-loop", sourceHandle: "body:work", to: "empty", kind: "success", channel: "control", dataType: "control" },
      { id: "pass", from: "empty", sourceHandle: "true", to: "finish", kind: "success", channel: "control", dataType: "control" },
      { id: "fail", from: "empty", sourceHandle: "false", to: "again", kind: "success", channel: "control", dataType: "control" },
      { id: "break", from: "finish", sourceHandle: "break", to: "work-loop", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
      { id: "next", from: "again", sourceHandle: "next", to: "work-loop", targetHandle: "next", kind: "success", channel: "control", dataType: "control" },
      { id: "done", from: "work-loop", sourceHandle: "exit:done", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "exhausted", from: "work-loop", sourceHandle: "exit:exhausted", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "error", from: "work-loop", sourceHandle: "exit:error", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "initial", from: "seed", sourceHandle: "list", to: "remaining", targetHandle: "initial", kind: "success", channel: "data", dataType: listType },
      { id: "state-length", from: "remaining", sourceHandle: "current", to: "length", targetHandle: "list", kind: "success", channel: "data", dataType: listType },
      { id: "is-empty", from: "length", sourceHandle: "empty", to: "empty", targetHandle: "condition", kind: "success", channel: "data", dataType: "boolean" },
      { id: "state-first", from: "remaining", sourceHandle: "current", to: "first", targetHandle: "list", kind: "success", channel: "data", dataType: listType },
      { id: "state-remove", from: "remaining", sourceHandle: "current", to: "remove", targetHandle: "list", kind: "success", channel: "data", dataType: listType },
      { id: "selected-remove", from: "first", sourceHandle: "item", to: "remove", targetHandle: "item", kind: "success", channel: "data", dataType: "text" },
      { id: "proposal", from: "remove", sourceHandle: "list", to: "remaining", targetHandle: "next", kind: "success", channel: "data", dataType: listType },
    ],
  };
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Drain both visible work items", cwd: "/tmp" });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    const events = store.listRunEvents(taskId);
    const stateEvents = events.filter((event) => event.type === "loop-state");
    assert.deepEqual(
      stateEvents.map((event) => event.type === "loop-state" ? event.phase : ""),
      ["initialized", "committed", "committed", "finalized"],
    );
    assert.deepEqual(
      stateEvents.filter((event) => event.type === "loop-state" && event.phase === "committed")
        .map((event) => event.type === "loop-state" ? event.toIteration : undefined),
      [2, 3],
    );
    assert.equal(new Set(stateEvents.map((event) => event.type === "loop-state" ? event.activationId : "")).size, 1);
    assert.ok(stateEvents.every((event) => event.type === "loop-state"
      && /^state_[0-9a-f]{64}$/.test(event.valueId)
      && event.valueSha256 === event.valueId.slice("state_".length)));
    const exit = events.find((event) => event.type === "loop-exit" && event.loopId === "work-loop");
    assert.ok(exit && exit.type === "loop-exit" && exit.exitId === "done" && exit.completedIterations === 3);
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fact gates produce a typed three-state assessment without Boolean coercion", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-gate-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph: Graph = {
    id: `fact-gate-${taskId}`,
    name: "Typed fact gate",
    languageVersion: 2,
    nodes: [
      node("input", "input"),
      node("actual", "literal", undefined, { literalType: "number", literalValue: 0 }),
      node("expected", "literal", undefined, { literalType: "number", literalValue: 0 }),
      node("gate", "fact-gate", undefined, { factGate: { operator: "equals", missing: "unknown", reason: "Task queue is empty." } }),
      node("route", "verdict-router"),
      node("output", "output"),
    ],
    edges: [
      { id: "control", from: "input", to: "route", kind: "success", channel: "control", dataType: "control" },
      { id: "actual-gate", from: "actual", sourceHandle: "value", to: "gate", targetHandle: "actual", kind: "success", channel: "data", dataType: "number" },
      { id: "expected-gate", from: "expected", sourceHandle: "value", to: "gate", targetHandle: "expected", kind: "success", channel: "data", dataType: "number" },
      { id: "assessment-route", from: "gate", sourceHandle: "assessment", to: "route", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
      { id: "pass", from: "route", sourceHandle: "pass", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "fail", from: "route", sourceHandle: "fail", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "unknown", from: "route", sourceHandle: "unknown", to: "output", kind: "success", channel: "control", dataType: "control" },
    ],
  };
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Check the queue", cwd: "/tmp" });
    await waitForTerminal(store, taskId);
    const events = store.listRunEvents(taskId);
    const gate = events.find((event) => event.type === "gate-evaluated");
    assert.ok(gate && gate.type === "gate-evaluated");
    if (gate && gate.type === "gate-evaluated") {
      assert.equal(gate.assessment.verdict, "pass");
      assert.equal(gate.assessment.reason, "Task queue is empty.");
      assert.match(gate.assessment.assessmentId, /^assessment_[0-9a-f]{64}$/);
    }
    assert.ok(events.some((event) => event.type === "route-decision" && event.nodeId === "route" && event.branch === "pass"));
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a typed purpose-specific loop plan narrows an authored loop and exposes its condition inside", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-loop-plan-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const condition = {
    protocol: "spaghedag.loop-condition" as const,
    version: 1 as const,
    conditionId: "queue-empty",
    label: "Working set is empty",
    operator: "equals" as const,
    expected: 0,
    missing: "unknown" as const,
    reason: "The purpose-specific work queue reached zero.",
  };
  const graph: Graph = {
    id: `loop-plan-${taskId}`,
    name: "Purpose-specific micro-loop",
    languageVersion: 2,
    limits: { maxControlSteps: 100, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("plan-builder", "loop-plan-builder", undefined, { loopPlan: { targetLoopId: "agent-loop", entryId: "task", purpose: "Drain the situational work queue", maxIterations: 2, conditions: [condition] } }),
      node("agent-loop", "loop-region", undefined, { loop: { maxIterations: 6, entries: [{ id: "task", label: "Task" }], exits: [{ id: "done", label: "Done", kind: "complete" }, { id: "exhausted", label: "Exhausted", kind: "exhausted" }], exhaustedExitId: "exhausted" } }),
      node("queue-length", "literal", "agent-loop", { literalType: "number", literalValue: 0 }),
      node("plan-gate", "loop-plan-gate", "agent-loop", { loopPlanGate: { conditionId: "queue-empty" } }),
      node("route", "verdict-router", "agent-loop"),
      node("complete-work", "loop-break", "agent-loop"),
      node("again", "loop-next", "agent-loop"),
      node("output", "output"),
    ],
    edges: [
      { id: "enter", from: "input", to: "agent-loop", targetHandle: "enter:task", kind: "success", channel: "control", dataType: "control" },
      { id: "plan-input", from: "plan-builder", sourceHandle: "plan", to: "agent-loop", targetHandle: "plan", kind: "success", channel: "data", dataType: "loop-plan" },
      { id: "body", from: "agent-loop", sourceHandle: "body:task", to: "route", kind: "success", channel: "control", dataType: "control" },
      { id: "active-plan", from: "agent-loop", sourceHandle: "activePlan", to: "plan-gate", targetHandle: "plan", kind: "success", channel: "data", dataType: "loop-plan" },
      { id: "actual", from: "queue-length", sourceHandle: "value", to: "plan-gate", targetHandle: "actual", kind: "success", channel: "data", dataType: "number" },
      { id: "assessment", from: "plan-gate", sourceHandle: "assessment", to: "route", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
      { id: "break-cause", from: "plan-gate", sourceHandle: "assessment", to: "complete-work", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
      { id: "pass", from: "route", sourceHandle: "pass", to: "complete-work", kind: "success", channel: "control", dataType: "control" },
      { id: "fail", from: "route", sourceHandle: "fail", to: "again", kind: "success", channel: "control", dataType: "control" },
      { id: "unknown", from: "route", sourceHandle: "unknown", to: "again", kind: "success", channel: "control", dataType: "control" },
      { id: "complete-loop", from: "complete-work", sourceHandle: "break", to: "agent-loop", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
      { id: "again-loop", from: "again", sourceHandle: "next", to: "agent-loop", targetHandle: "next", kind: "success", channel: "control", dataType: "control" },
      { id: "done", from: "agent-loop", sourceHandle: "exit:done", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "exhausted", from: "agent-loop", sourceHandle: "exit:exhausted", to: "output", kind: "success", channel: "control", dataType: "control" },
    ],
  };
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Build and execute one bounded situational plan", cwd: "/tmp" });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    const events = store.listRunEvents(taskId);
    const created = events.find((event) => event.type === "loop-plan-created");
    assert.ok(created && created.type === "loop-plan-created");
    if (created && created.type === "loop-plan-created") {
      assert.match(created.plan.planId, /^loopplan_[0-9a-f]{64}$/);
      assert.equal(created.plan.purpose, "Drain the situational work queue");
    }
    const bound = events.find((event) => event.type === "loop-plan-bound");
    assert.ok(bound && bound.type === "loop-plan-bound");
    if (bound && bound.type === "loop-plan-bound") {
      assert.equal(bound.maxIterations, 2);
      assert.deepEqual(bound.conditionIds, ["queue-empty"]);
    }
    const entered = events.find((event) => event.type === "loop-enter");
    assert.ok(entered && entered.type === "loop-enter" && entered.entryId === "task");
    const gates = events.filter((event) => event.type === "gate-evaluated" && event.conditionId === "queue-empty");
    assert.equal(gates.length, 1);
    assert.ok(gates.every((event) => event.type === "gate-evaluated" && event.planId === (created?.type === "loop-plan-created" ? created.plan.planId : "")));
    const exit = events.find((event) => event.type === "loop-exit");
    assert.ok(exit && exit.type === "loop-exit" && exit.exitId === "done" && exit.completedIterations === 1);
    const transfer = events.find((event) => event.type === "loop-control" && event.action === "break");
    assert.ok(transfer && transfer.type === "loop-control" && transfer.assessmentId === (gates[0]?.type === "gate-evaluated" ? gates[0].assessment.assessmentId : ""));
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an outer loop can construct, list, select, and execute a bounded child loop plan", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-nested-loop-plan-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const condition = {
    protocol: "spaghedag.loop-condition" as const,
    version: 1 as const,
    conditionId: "situational-work-complete",
    label: "Situational work is complete",
    operator: "equals" as const,
    expected: 0,
    missing: "unknown" as const,
    reason: "The purpose-specific child queue reached zero.",
  };
  const graph: Graph = {
    id: `nested-loop-plan-${taskId}`,
    name: "Outer loop constructs a listed child plan",
    languageVersion: 2,
    limits: { maxControlSteps: 160, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("outer-loop", "loop-region", undefined, { loop: { maxIterations: 2, entries: [{ id: "task", label: "Task" }], exits: [{ id: "done", label: "Done", kind: "complete" }, { id: "exhausted", label: "Exhausted", kind: "exhausted" }], exhaustedExitId: "exhausted" } }),
      node("plan-builder", "loop-plan-builder", "outer-loop", { loopPlan: { targetLoopId: "child-loop", entryId: "situational", purpose: "Handle one situationally discovered work set", maxIterations: 2, conditions: [condition] } }),
      node("plan-list", "typed-list", "outer-loop", { typedList: { itemType: "loop-plan", items: [] } }),
      node("add-plan", "list-update", "outer-loop", { listUpdate: { itemType: "loop-plan", operation: "append", match: "deep-equal" } }),
      node("select-plan", "list-select", "outer-loop", { listSelect: { itemType: "loop-plan", index: 0, missing: "error" } }),
      node("outer-dispatch", "merge", "outer-loop"),
      node("child-loop", "loop-region", "outer-loop", { loop: { maxIterations: 5, entries: [{ id: "situational", label: "Situational plan" }], exits: [{ id: "done", label: "Child done", kind: "complete" }, { id: "exhausted", label: "Child exhausted", kind: "exhausted" }], exhaustedExitId: "exhausted" } }),
      node("queue-length", "literal", "child-loop", { literalType: "number", literalValue: 0 }),
      node("plan-gate", "loop-plan-gate", "child-loop", { loopPlanGate: { conditionId: "situational-work-complete" } }),
      node("route", "verdict-router", "child-loop"),
      node("finish-child", "loop-break", "child-loop"),
      node("repeat-child", "loop-next", "child-loop"),
      node("finish-outer", "loop-break", "outer-loop"),
      node("output", "output"),
    ],
    edges: [
      { id: "enter-outer", from: "input", to: "outer-loop", targetHandle: "enter:task", kind: "success", channel: "control", dataType: "control" },
      { id: "outer-body", from: "outer-loop", sourceHandle: "body:task", to: "outer-dispatch", kind: "success", channel: "control", dataType: "control" },
      { id: "enter-child", from: "outer-dispatch", to: "child-loop", targetHandle: "enter:situational", kind: "success", channel: "control", dataType: "control" },
      { id: "empty-plan-list", from: "plan-list", sourceHandle: "list", to: "add-plan", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "loop-plan" } },
      { id: "created-plan", from: "plan-builder", sourceHandle: "plan", to: "add-plan", targetHandle: "item", kind: "success", channel: "data", dataType: "loop-plan" },
      { id: "updated-plans", from: "add-plan", sourceHandle: "list", to: "select-plan", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "loop-plan" } },
      { id: "selected-plan", from: "select-plan", sourceHandle: "item", to: "child-loop", targetHandle: "plan", kind: "success", channel: "data", dataType: "loop-plan" },
      { id: "child-body", from: "child-loop", sourceHandle: "body:situational", to: "route", kind: "success", channel: "control", dataType: "control" },
      { id: "active-plan", from: "child-loop", sourceHandle: "activePlan", to: "plan-gate", targetHandle: "plan", kind: "success", channel: "data", dataType: "loop-plan" },
      { id: "actual", from: "queue-length", sourceHandle: "value", to: "plan-gate", targetHandle: "actual", kind: "success", channel: "data", dataType: "number" },
      { id: "assessment", from: "plan-gate", sourceHandle: "assessment", to: "route", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
      { id: "break-cause", from: "plan-gate", sourceHandle: "assessment", to: "finish-child", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
      { id: "child-pass", from: "route", sourceHandle: "pass", to: "finish-child", kind: "success", channel: "control", dataType: "control" },
      { id: "child-fail", from: "route", sourceHandle: "fail", to: "repeat-child", kind: "success", channel: "control", dataType: "control" },
      { id: "child-unknown", from: "route", sourceHandle: "unknown", to: "repeat-child", kind: "success", channel: "control", dataType: "control" },
      { id: "child-break", from: "finish-child", sourceHandle: "break", to: "child-loop", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
      { id: "child-next", from: "repeat-child", sourceHandle: "next", to: "child-loop", targetHandle: "next", kind: "success", channel: "control", dataType: "control" },
      { id: "child-done", from: "child-loop", sourceHandle: "exit:done", to: "finish-outer", kind: "success", channel: "control", dataType: "control" },
      { id: "child-exhausted", from: "child-loop", sourceHandle: "exit:exhausted", to: "finish-outer", kind: "success", channel: "control", dataType: "control" },
      { id: "outer-break", from: "finish-outer", sourceHandle: "break", to: "outer-loop", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
      { id: "outer-done", from: "outer-loop", sourceHandle: "exit:done", to: "output", kind: "success", channel: "control", dataType: "control" },
      { id: "outer-exhausted", from: "outer-loop", sourceHandle: "exit:exhausted", to: "output", kind: "success", channel: "control", dataType: "control" },
    ],
  };
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Construct and execute one situational child plan", cwd: "/tmp" });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    const events = store.listRunEvents(taskId);
    const created = events.find((event) => event.type === "loop-plan-created");
    assert.ok(created && created.type === "loop-plan-created");
    if (created && created.type === "loop-plan-created") {
      assert.equal(created.loopStack?.length, 1);
      assert.equal(created.loopStack?.[0]?.loopId, "outer-loop");
      assert.equal(created.loopStack?.[0]?.iteration, 1);
      assert.equal(created.iterationId, created.loopStack?.[0]?.iterationId);
      assert.equal(created.plan.targetLoopId, "child-loop");
    }
    const listed = events.find((event) => event.type === "routing-value" && event.nodeId === "add-plan" && event.port === "list");
    assert.ok(listed && listed.type === "routing-value");
    if (listed && listed.type === "routing-value") {
      const value = listed.value as { itemType?: string; items?: Array<{ value?: { planId?: string } }> };
      assert.equal(value.itemType, "loop-plan");
      assert.equal(value.items?.length, 1);
      assert.equal(value.items?.[0]?.value?.planId, created?.type === "loop-plan-created" ? created.plan.planId : undefined);
      assert.deepEqual(listed.loopStack?.map((frame) => frame.loopId), ["outer-loop"]);
    }
    const bound = events.find((event) => event.type === "loop-plan-bound" && event.loopId === "child-loop");
    assert.ok(bound && bound.type === "loop-plan-bound" && bound.entryId === "situational" && bound.maxIterations === 2);
    const childEnter = events.find((event) => event.type === "loop-enter" && event.loopId === "child-loop");
    assert.ok(childEnter && childEnter.type === "loop-enter" && childEnter.entryId === "situational");
    if (childEnter && childEnter.type === "loop-enter") {
      assert.deepEqual(childEnter.loopStack.map((frame) => frame.loopId), ["outer-loop", "child-loop"]);
    }
    assert.ok(events.some((event) => event.type === "loop-exit" && event.loopId === "child-loop" && event.exitId === "done"));
    assert.ok(events.some((event) => event.type === "loop-exit" && event.loopId === "outer-loop" && event.exitId === "done"));
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("model values from root and an outer activation remain visible in nested descendants", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-control-value-prefix-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRun = providers["kimi-api"].run;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  const prompts: string[] = [];
  providers["kimi-api"].run = async (request) => {
    prompts.push(request.prompt);
    return {
      status: "ok",
      text: prompts.length === 1 ? "root-visible-value" : "outer-visible-value",
      usage: { inputTokens: 1, outputTokens: 1 },
      usageKnown: { inputTokens: true, outputTokens: true },
    };
  };
  providerScheduler.clear("kimi-api");
  const graph: Graph = {
    id: `control-value-prefix-${taskId}`,
    name: "Nested model value visibility",
    languageVersion: 2,
    limits: { maxControlSteps: 80, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("root-model", "model", undefined, { provider: "kimi-api", model: "scope-test", runtime: "legacy" }),
      node("outer", "loop-region", undefined, { loop: {
        maxIterations: 1,
        entries: [{ id: "start", label: "Start" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("outer-review", "review", "outer", { provider: "kimi-api", model: "scope-test", runtime: "legacy" }),
      node("inner", "loop-region", "outer", { loop: {
        maxIterations: 1,
        entries: [{ id: "check", label: "Check" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("expected", "literal", "inner", { literalType: "text", literalValue: "outer-visible-value" }),
      node("compare", "compare", "inner", { comparison: { operator: "equals" } }),
      node("branch", "branch", "inner"),
      node("inner-break", "loop-break", "inner"),
      node("outer-break", "loop-break", "outer"),
      node("output", "output"),
    ],
    edges: [
      { id: "input-root", from: "input", to: "root-model", kind: "success" },
      { id: "enter-outer", from: "root-model", to: "outer", targetHandle: "enter:start", kind: "success" },
      { id: "outer-body", from: "outer", sourceHandle: "body:start", to: "outer-review", kind: "success" },
      { id: "enter-inner", from: "outer-review", to: "inner", targetHandle: "enter:check", kind: "success" },
      { id: "inner-body", from: "inner", sourceHandle: "body:check", to: "branch", kind: "success" },
      { id: "true", from: "branch", sourceHandle: "true", to: "inner-break", kind: "success" },
      { id: "false", from: "branch", sourceHandle: "false", to: "inner-break", kind: "success" },
      { id: "break-inner", from: "inner-break", sourceHandle: "break", to: "inner", targetHandle: "exit:done", kind: "success" },
      { id: "inner-done", from: "inner", sourceHandle: "exit:done", to: "outer-break", kind: "success" },
      { id: "inner-exhausted", from: "inner", sourceHandle: "exit:exhausted", to: "outer-break", kind: "success" },
      { id: "break-outer", from: "outer-break", sourceHandle: "break", to: "outer", targetHandle: "exit:done", kind: "success" },
      { id: "outer-done", from: "outer", sourceHandle: "exit:done", to: "output", kind: "success" },
      { id: "outer-exhausted", from: "outer", sourceHandle: "exit:exhausted", to: "output", kind: "success" },
      { id: "root-context", from: "root-model", sourceHandle: "result", to: "outer-review", targetHandle: "context", kind: "success", channel: "data" },
      { id: "outer-required", from: "outer-review", sourceHandle: "result", to: "compare", targetHandle: "a", kind: "success", channel: "data" },
      { id: "expected", from: "expected", sourceHandle: "value", to: "compare", targetHandle: "b", kind: "success", channel: "data" },
      { id: "condition", from: "compare", sourceHandle: "result", to: "branch", targetHandle: "condition", kind: "success", channel: "data" },
    ],
  };
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Prove nested model value visibility", cwd: directory });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /root-visible-value/);
    const events = store.listRunEvents(taskId);
    assert.ok(events.some((event) => event.type === "route-decision"
      && event.nodeId === "branch"
      && event.branch === "true"));
    const rootValue = events.find((event) => event.type === "routing-value"
      && event.nodeId === "root-model"
      && event.port === "result");
    const outerValue = events.find((event) => event.type === "routing-value"
      && event.nodeId === "outer-review"
      && event.port === "result");
    assert.ok(rootValue && rootValue.type === "routing-value" && rootValue.loopStack === undefined);
    assert.ok(outerValue && outerValue.type === "routing-value"
      && outerValue.loopStack?.map((frame) => frame.loopId).join("/") === "outer");
  } finally {
    providers["kimi-api"].run = originalRun;
    providerScheduler.clear("kimi-api");
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a cached model value from a prior loop iteration is rejected before provider dispatch", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-control-value-stale-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRun = providers["kimi-api"].run;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  let providerCalls = 0;
  providers["kimi-api"].run = async () => {
    providerCalls += 1;
    return {
      status: "ok",
      text: "iteration-one-value",
      usage: { inputTokens: 1, outputTokens: 1 },
      usageKnown: { inputTokens: true, outputTokens: true },
    };
  };
  providerScheduler.clear("kimi-api");
  const graph: Graph = {
    id: `control-value-stale-${taskId}`,
    name: "Stale model value rejection",
    languageVersion: 2,
    limits: { maxControlSteps: 80, maxLoopDepth: 3 },
    nodes: [
      node("input", "input"),
      node("initial", "literal", undefined, { literalType: "number", literalValue: 0 }),
      node("loop", "loop-region", undefined, { loop: {
        maxIterations: 3,
        entries: [{ id: "start", label: "Start" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("state", "loop-state", "loop", { loopState: { valueType: "number", maxBytes: 1_024 } }),
      node("first", "literal", "loop", { literalType: "number", literalValue: 1 }),
      node("compare", "compare", "loop", { comparison: { operator: "equals" } }),
      node("branch", "branch", "loop"),
      node("producer", "review", "loop", { provider: "kimi-api", model: "scope-test", runtime: "legacy" }),
      node("consumer", "model", "loop", { provider: "kimi-api", model: "scope-test", runtime: "legacy" }),
      node("next", "loop-next", "loop"),
      node("break", "loop-break", "loop"),
      node("output", "output"),
    ],
    edges: [
      { id: "enter", from: "input", to: "loop", targetHandle: "enter:start", kind: "success" },
      { id: "body", from: "loop", sourceHandle: "body:start", to: "branch", kind: "success" },
      { id: "produce", from: "branch", sourceHandle: "true", to: "producer", kind: "success" },
      { id: "consume", from: "branch", sourceHandle: "false", to: "consumer", kind: "success" },
      { id: "produced-next", from: "producer", to: "next", kind: "success" },
      { id: "consumed-break", from: "consumer", to: "break", kind: "success" },
      { id: "next-loop", from: "next", sourceHandle: "next", to: "loop", targetHandle: "next", kind: "success" },
      { id: "break-loop", from: "break", sourceHandle: "break", to: "loop", targetHandle: "exit:done", kind: "success" },
      { id: "done", from: "loop", sourceHandle: "exit:done", to: "output", kind: "success" },
      { id: "exhausted", from: "loop", sourceHandle: "exit:exhausted", to: "output", kind: "success" },
      { id: "initial-state", from: "initial", sourceHandle: "value", to: "state", targetHandle: "initial", kind: "success", channel: "data" },
      { id: "state-feedback", from: "state", sourceHandle: "current", to: "state", targetHandle: "next", kind: "success", channel: "data" },
      { id: "iteration", from: "state", sourceHandle: "iteration", to: "compare", targetHandle: "a", kind: "success", channel: "data" },
      { id: "first-value", from: "first", sourceHandle: "value", to: "compare", targetHandle: "b", kind: "success", channel: "data" },
      { id: "condition", from: "compare", sourceHandle: "result", to: "branch", targetHandle: "condition", kind: "success", channel: "data" },
      { id: "stale-context", from: "producer", sourceHandle: "result", to: "consumer", targetHandle: "context", kind: "success", channel: "data" },
    ],
  };
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Reject a prior-iteration model value", cwd: directory });
    await waitForTerminal(store, taskId);
    const run = store.getRun(taskId);
    assert.equal(run?.status, "error");
    assert.match(run?.error ?? "", /outside the current loop activation or iteration/);
    assert.equal(providerCalls, 1, "the stale consumer must fail before its provider dispatch");
    const events = store.listRunEvents(taskId);
    assert.ok(events.some((event) => event.type === "loop-exit"
      && event.loopId === "loop"
      && event.outcome === "error"
      && /outside the current loop activation or iteration/.test(event.reason)));
    assert.equal(events.some((event) => event.type === "node-start" && event.nodeId === "consumer"), false);
  } finally {
    providers["kimi-api"].run = originalRun;
    providerScheduler.clear("kimi-api");
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});
