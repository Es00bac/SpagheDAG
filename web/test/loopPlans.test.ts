import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inspector } from "../src/components/Inspector";
import { RuntimeNodeInspector } from "../src/components/RuntimeNodeInspector";
import { WorkflowBrief, workflowStageNodeIds } from "../src/components/WorkflowBrief";
import { defaultConfig, makeNode, NODE_TYPE_META, toFlowNode } from "../src/graph";
import {
  getRoutingPorts,
  isRoutingLoopConditionValue,
  isRoutingLoopPlanValue,
  routingDataTypeKey,
  validateRoutingGraph,
} from "../src/routingLanguage";
import { deriveRunView } from "../src/runView";
import { deriveRuntimeGraphProjection } from "../src/runtimeGraph";
import type { Graph, GraphNode, RoutingLoopConditionValue, RoutingLoopPlanValue, WsEvent } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const condition: RoutingLoopConditionValue = {
  protocol: "spaghedag.loop-condition",
  version: 1,
  conditionId: "queue-empty",
  label: "Working set is empty",
  operator: "equals",
  expected: 0,
  missing: "unknown",
  reason: "All purpose-specific work has been handled.",
};

function node(id: string, type: GraphNode["type"], parentLoopId?: string, config: GraphNode["config"] = {}): GraphNode {
  return { id, type, label: id, config, position: { x: 0, y: 0 }, ...(parentLoopId ? { parentLoopId } : {}) };
}

function purposeSpecificLoopGraph(): Graph {
  return {
    id: "purpose-specific-loop",
    name: "Purpose-specific loop",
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
}

test("purpose-specific loop plans are typed data, not hidden control programs", () => {
  assert.equal(isRoutingLoopConditionValue(condition), true);
  assert.equal(isRoutingLoopPlanValue({
    protocol: "spaghedag.loop-plan",
    version: 1,
    planId: `loopplan_${"a".repeat(64)}`,
    purpose: "Drain a situational queue",
    targetLoopId: "agent-loop",
    entryId: "task",
    bounds: { maxIterations: 2 },
    conditions: [condition],
  }), true);
  assert.equal(isRoutingLoopPlanValue({ ...condition, protocol: "spaghedag.loop-plan" }), false);
});

test("workflow stages focus real visible nodes without becoming hidden execution logic", () => {
  const graph = purposeSpecificLoopGraph();
  graph.preset = {
    intent: "adaptive",
    summary: "A visible structured loop used to exercise presentation-only stage focus metadata.",
    recommendedFor: "Testing that canvas navigation points at executable nodes and never changes the program.",
    cost: "adaptive",
    latency: "adaptive",
    learning: "selective",
    stages: ["Build plan", "Execute loop"],
    stageNodeIds: [["input", "plan-builder", "missing-node"], ["agent-loop", "plan-gate", "route"]],
  };
  assert.deepEqual(workflowStageNodeIds(graph, 0), ["input", "plan-builder"]);
  assert.deepEqual(workflowStageNodeIds(graph, 1), ["agent-loop", "plan-gate", "route"]);
  const markup = renderToStaticMarkup(React.createElement(WorkflowBrief, {
    graph,
    activeStage: 1,
    onFocusStage: () => undefined,
  }));
  assert.match(markup, /Focus stage 1: Build plan/);
  assert.match(markup, /Focus stage 2: Execute loop/);
  assert.match(markup, /aria-pressed="true"/);
  assert.match(markup, /⌖/);
});

test("loop-plan nodes expose visible templates, typed ports, and safe defaults", () => {
  assert.match(NODE_TYPE_META["loop-plan-builder"].hint, /purpose-specific/);
  assert.equal(defaultConfig("loop-plan-builder").loopPlan?.conditions[0]?.conditionId, "work-complete");
  const builder = makeNode("loop-plan-builder", { x: 20, y: 40 });
  assert.deepEqual(getRoutingPorts(builder).map((port) => [port.id, routingDataTypeKey(port.dataType)]), [
    ["purpose", "text"],
    ["workItems", "list<work-item>"],
    ["modelCandidates", "list<model-candidate>"],
    ["bindings", "envelope<any>"],
    ["conditions", "list<loop-condition>"],
    ["plan", "loop-plan"],
    ["planId", "text"],
  ]);
});

test("the web compiler permits plan binding only through visible loop interfaces", () => {
  const graph = purposeSpecificLoopGraph();
  const diagnostics = validateRoutingGraph(graph);
  assert.deepEqual(diagnostics.filter((item) => item.severity === "error"), []);

  const widened = structuredClone(graph);
  const builder = widened.nodes.find((candidate) => candidate.id === "plan-builder")!;
  builder.config.loopPlan = { ...builder.config.loopPlan!, maxIterations: 7 };
  assert.ok(validateRoutingGraph(widened).some((item) => item.code === "loop-plan-bounds" && item.nodeId === "plan-builder"));
});

test("loop-plan inspector explains the data/control boundary and exposes every condition", () => {
  const graph = purposeSpecificLoopGraph();
  const builder = graph.nodes.find((candidate) => candidate.id === "plan-builder")!;
  const markup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(builder),
    edge: null,
    graphNodes: graph.nodes,
    providers: [],
    onUpdateNode: () => undefined,
    onUpdateConfig: () => undefined,
    onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined,
    onDeleteNode: () => undefined,
  }));
  assert.match(markup, /DATA, NOT HIDDEN CODE/);
  assert.match(markup, /Drain the situational work queue/);
  assert.match(markup, /Working set is empty/);
  assert.match(markup, /only narrow its template’s hard limits/i);
});

test("runtime projection keeps plan, condition, iteration, transfer, and exit decisions human-readable", () => {
  const graph = purposeSpecificLoopGraph();
  const plan: RoutingLoopPlanValue = {
    protocol: "spaghedag.loop-plan",
    version: 1,
    planId: `loopplan_${"b".repeat(64)}`,
    purpose: "Drain the situational queue",
    targetLoopId: "agent-loop",
    entryId: "task",
    bounds: { maxIterations: 2 },
    conditions: [condition],
  };
  const stack = [{ loopId: "agent-loop", iteration: 1, iterationId: `iteration_${"c".repeat(64)}` }];
  const assessment = { protocol: "spaghedag.assessment" as const, version: 1 as const, assessmentId: `assessment_${"d".repeat(64)}`, verdict: "pass" as const, reason: "The situational queue reached zero.", evidence: [] };
  const events: WsEvent[] = [
    { type: "loop-plan-created", nodeId: "plan-builder", activationId: "outer-activation", iterationId: `iteration_${"8".repeat(64)}`, loopStack: [{ loopId: "outer-loop", iteration: 3, iterationId: `iteration_${"8".repeat(64)}` }], plan, ts: 1 },
    { type: "loop-plan-bound", nodeId: "agent-loop", loopId: "agent-loop", activationId: "activation-1", planId: plan.planId, purpose: plan.purpose, entryId: "task", maxIterations: 2, conditionIds: ["queue-empty"], workItemCount: 0, modelCandidateCount: 0, ts: 2 },
    { type: "loop-enter", nodeId: "agent-loop", loopId: "agent-loop", entryId: "task", activationId: "activation-1", iteration: 1, iterationId: stack[0]!.iterationId, loopStack: stack, maxIterations: 2, ts: 3 },
    { type: "gate-evaluated", nodeId: "plan-gate", planId: plan.planId, conditionId: "queue-empty", activationId: "activation-1", iterationId: stack[0]!.iterationId, loopStack: stack, assessment, ts: 4 },
    { type: "loop-control", nodeId: "complete-work", action: "break", targetLoopId: "agent-loop", activationId: "activation-1", iterationId: stack[0]!.iterationId, loopStack: stack, unwindLoopIds: ["agent-loop"], assessmentId: assessment.assessmentId, reason: assessment.reason, ts: 5 },
    { type: "loop-exit", nodeId: "agent-loop", loopId: "agent-loop", activationId: "activation-1", exitId: "done", exitLabel: "Done", outcome: "complete", completedIterations: 1, elapsedMs: 12, loopStack: stack, reason: assessment.reason, ts: 6 },
  ];
  const notices = deriveRunView(graph, events, "running").timeline.filter((item) => item.kind === "notice");
  assert.deepEqual(notices.map((item) => item.kind === "notice" ? item.accent : undefined), ["data", "loop", "loop", "assessment", "loop", "loop"]);
  assert.ok(notices.some((item) => item.kind === "notice" && /Condition queue-empty → pass/.test(item.title) && /queue reached zero/.test(item.detail ?? "")));
  assert.ok(notices.some((item) => item.kind === "notice" && /Purpose-specific loop plan/.test(item.title) && /created in outer-loop 3/.test(item.detail ?? "")));
  assert.ok(notices.some((item) => item.kind === "notice" && /Break → agent-loop/.test(item.title) && /unwind/.test(item.detail ?? "")));
  assert.ok(notices.some((item) => item.kind === "notice" && /Exit agent-loop · Done/.test(item.title) && /1 completed iteration/.test(item.detail ?? "")));
});

test("live graph projection preserves repeated activations and lights only explicit routes", () => {
  const graph = purposeSpecificLoopGraph();
  const iterationId = `iteration_${"e".repeat(64)}`;
  const stack = [{ loopId: "agent-loop", iteration: 1, iterationId }];
  const assessment = { protocol: "spaghedag.assessment" as const, version: 1 as const, assessmentId: `assessment_${"f".repeat(64)}`, verdict: "pass" as const, reason: "Queue is empty.", evidence: [] };
  const events: WsEvent[] = [
    { type: "node-start", nodeId: "plan-gate", activationId: "activation-1", iterationId, loopStack: stack, ts: 1 },
    { type: "gate-evaluated", nodeId: "plan-gate", planId: `loopplan_${"a".repeat(64)}`, conditionId: "queue-empty", activationId: "activation-1", iterationId, loopStack: stack, assessment, ts: 2 },
    { type: "node-end", nodeId: "plan-gate", activationId: "activation-1", iterationId, loopStack: stack, status: "ok", usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 1 },
    { type: "node-start", nodeId: "complete-work", activationId: "activation-1", iterationId, loopStack: stack, ts: 4 },
    { type: "loop-control", nodeId: "complete-work", action: "break", targetLoopId: "agent-loop", activationId: "activation-1", iterationId, loopStack: stack, unwindLoopIds: ["agent-loop"], assessmentId: assessment.assessmentId, reason: assessment.reason, ts: 5 },
    { type: "node-end", nodeId: "complete-work", activationId: "activation-1", iterationId, loopStack: stack, status: "ok", usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 1 },
    { type: "loop-exit", nodeId: "agent-loop", loopId: "agent-loop", activationId: "activation-1", exitId: "done", exitLabel: "Done", outcome: "complete", completedIterations: 1, elapsedMs: 9, loopStack: stack, reason: assessment.reason, ts: 7 },
  ];
  const projection = deriveRuntimeGraphProjection("task-live", graph, events);
  assert.equal(projection.nodes["plan-gate"]?.executions, 1);
  assert.equal(projection.nodes["plan-gate"]?.verdict, "pass");
  assert.equal(projection.nodes["agent-loop"]?.status, "ok");
  assert.equal(projection.edges["complete-loop"]?.state, "traversed");
  assert.equal(projection.edges.done?.state, "traversed");
  assert.equal(projection.edges.fail?.state, "idle");
  assert.deepEqual(projection.path.map((entry) => entry.kind), ["node-start", "gate-evaluated", "node-end", "node-start", "loop-control", "node-end", "loop-exit"]);
  assert.match(projection.path.find((entry) => entry.kind === "loop-control")?.detail ?? "", /Queue is empty/);
});

test("loop-carried state stays visible in the timeline, canvas, and exact node inspector", () => {
  const graph = purposeSpecificLoopGraph();
  const stateNode = node("work-state", "loop-state", "agent-loop", {
    loopState: { valueType: { kind: "list", item: "text" }, maxBytes: 4096 },
  });
  graph.nodes.push(stateNode);
  const iterationId = `iteration_${"1".repeat(64)}`;
  const stack = [{ loopId: "agent-loop", iteration: 1, iterationId }];
  const valueSha256 = "2".repeat(64);
  const event: WsEvent = {
    type: "loop-state",
    nodeId: stateNode.id,
    loopId: "agent-loop",
    activationId: "activation-state",
    iterationId,
    loopStack: stack,
    phase: "committed",
    valueType: { kind: "list", item: "text" },
    valueId: `state_${valueSha256}`,
    valueSha256,
    bytes: 312,
    fromIteration: 1,
    toIteration: 2,
    reason: "Next/Continue committed the proposal atomically",
    ts: 7,
  };
  const projection = deriveRuntimeGraphProjection("task-state", graph, [event]);
  assert.equal(projection.nodes[stateNode.id]?.loopState?.phase, "committed");
  assert.equal(projection.nodes[stateNode.id]?.loopState?.toIteration, 2);
  assert.match(projection.nodes[stateNode.id]?.lastDetail ?? "", /iteration 1 → 2 · 312 B/);
  assert.match(projection.path[0]?.detail ?? "", /committed the proposal atomically/);

  const notice = deriveRunView(graph, [event], "running").timeline.find((item) => item.kind === "notice");
  assert.ok(notice?.kind === "notice");
  assert.match(notice?.title ?? "", /Loop state committed/);
  assert.match(notice?.detail ?? "", /list&lt;text&gt;|list<text>/);

  const markup = renderToStaticMarkup(React.createElement(RuntimeNodeInspector, {
    node: stateNode,
    runtime: projection.nodes[stateNode.id],
    projection,
  }));
  assert.match(markup, /Loop-carried state · committed/);
  assert.match(markup, /iteration 1 → 2/);
  assert.match(markup, new RegExp(`state_${valueSha256}`));
  assert.match(markup, /committed the proposal atomically/);
});

test("live node inspection exposes the exact purpose-specific plan list, not only a truncated label", () => {
  const graph = purposeSpecificLoopGraph();
  const listNode = node("plan-list", "list-update", undefined, { listUpdate: { itemType: "loop-plan", operation: "append", match: "deep-equal" } });
  graph.nodes.push(listNode);
  const firstPlan: RoutingLoopPlanValue = {
    protocol: "spaghedag.loop-plan", version: 1, planId: `loopplan_${"1".repeat(64)}`,
    purpose: "Inspect the failing visual route", targetLoopId: "agent-loop", entryId: "task",
    bounds: { maxIterations: 2 }, conditions: [condition],
  };
  const secondPlan: RoutingLoopPlanValue = {
    ...firstPlan, planId: `loopplan_${"2".repeat(64)}`, purpose: "Verify the repaired route",
  };
  const value = {
    protocol: "spaghedag.typed-list" as const,
    version: 1 as const,
    valueId: `data_${"3".repeat(64)}`,
    itemType: "loop-plan" as const,
    items: [
      { id: "plan_one", value: firstPlan },
      { id: "plan_two", value: secondPlan },
    ],
  };
  const projection = deriveRuntimeGraphProjection("task-plans", graph, [{
    type: "routing-value", nodeId: listNode.id, port: "list", dataType: { kind: "list", item: "loop-plan" }, value, ts: 1,
  }]);
  assert.match(projection.nodes[listNode.id]?.lastDetail ?? "", /2 loop-plan items/);
  assert.deepEqual(projection.nodes[listNode.id]?.dataValue?.value, value);

  const markup = renderToStaticMarkup(React.createElement(RuntimeNodeInspector, {
    node: listNode,
    runtime: projection.nodes[listNode.id],
    projection,
  }));
  assert.match(markup, /Current runtime value/);
  assert.match(markup, /list&lt;loop-plan&gt;/);
  assert.match(markup, /Inspect the failing visual route/);
  assert.match(markup, /Verify the repaired route/);
  assert.match(markup, /queue-empty/);
});

test("live graph highlights the exact named loop entry when a region has multiple entrances", () => {
  const graph = purposeSpecificLoopGraph();
  const loop = graph.nodes.find((candidate) => candidate.id === "agent-loop")!;
  loop.config.loop = {
    ...loop.config.loop!,
    entries: [...loop.config.loop!.entries, { id: "recovery", label: "Recovery" }],
  };
  graph.nodes.push(node("recovery-input", "input"));
  graph.edges.push({
    id: "recovery-enter",
    from: "recovery-input",
    to: "agent-loop",
    targetHandle: "enter:recovery",
    kind: "success",
    channel: "control",
    dataType: "control",
  });
  const iterationId = `iteration_${"9".repeat(64)}`;
  const projection = deriveRuntimeGraphProjection("task-live", graph, [{
    type: "loop-enter",
    nodeId: "agent-loop",
    loopId: "agent-loop",
    entryId: "recovery",
    activationId: "activation-recovery",
    iteration: 1,
    iterationId,
    loopStack: [{ loopId: "agent-loop", iteration: 1, iterationId }],
    maxIterations: 2,
    ts: 1,
  }]);
  assert.equal(projection.edges.enter?.state, "idle");
  assert.equal(projection.edges["recovery-enter"]?.state, "active");
  assert.match(projection.nodes["agent-loop"]?.lastDetail ?? "", /recovery entry/);
  assert.match(projection.path[0]?.label ?? "", /via recovery/);
});
