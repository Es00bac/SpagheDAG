import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ReactFlowProvider } from "@xyflow/react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { nodeTypes } from "../src/components/nodes";
import { RuntimePathPanel } from "../src/components/RuntimePathPanel";
import { RuntimeNodeInspector } from "../src/components/RuntimeNodeInspector";
import { toFlowNode } from "../src/graph";
import { deriveRuntimeComprehension, deriveRuntimeGraphProjection } from "../src/runtimeGraph";
import type { Graph, GraphNode, WsEvent } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function node(id: string, type: GraphNode["type"], parentLoopId?: string, config: GraphNode["config"] = {}): GraphNode {
  return { id, type, label: id.replaceAll("-", " "), config, position: { x: 0, y: 0 }, ...(parentLoopId ? { parentLoopId } : {}) };
}

function nestedGraph(effectful = false): Graph {
  return {
    id: "nested-live-loop",
    name: "Nested live loop",
    languageVersion: 2,
    nodes: [
      node("input", "input"),
      node("outer", "loop-region", undefined, { loop: { maxIterations: 5, entries: [{ id: "start", label: "Start" }], exits: [{ id: "done", label: "Done", kind: "complete" }], exhaustedExitId: "done" } }),
      node("outer-state", "loop-state", "outer", { loopState: { valueType: { kind: "list", item: "text" }, maxBytes: 4096 } }),
      node("inner", "loop-region", "outer", { loop: { maxIterations: 3, entries: [{ id: "inspect", label: "Inspect" }], exits: [{ id: "done", label: "Done", kind: "complete" }], exhaustedExitId: "done" } }),
      node("inner-state", "loop-state", "inner", { loopState: { valueType: "json", maxBytes: 4096 } }),
      node("escape", "loop-break", "inner"),
      ...(effectful ? [node("examiner", "rubric-examiner", "inner", { provider: "codex", model: "gpt-5", rubricExaminer: { selection: "fixed", stage: "verify", rubric: "Verify", passThreshold: .8, unknownPolicy: "route-unknown" } })] : []),
      node("output", "output"),
    ],
    edges: [
      { id: "escape-outer", from: "escape", to: "outer", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
    ],
  };
}

const outerIterationId = `iteration_${"1".repeat(64)}`;
const innerIterationOneId = `iteration_${"2".repeat(64)}`;
const innerIterationTwoId = `iteration_${"3".repeat(64)}`;
const activationId = "activation-inner";
const valueSha256 = "4".repeat(64);

function stateEvents(): WsEvent[] {
  const firstStack = [
    { loopId: "outer", iteration: 2, iterationId: outerIterationId },
    { loopId: "inner", iteration: 1, iterationId: innerIterationOneId },
  ];
  const secondStack = [
    { loopId: "outer", iteration: 2, iterationId: outerIterationId },
    { loopId: "inner", iteration: 2, iterationId: innerIterationTwoId },
  ];
  return [
    { type: "loop-enter", nodeId: "outer", loopId: "outer", entryId: "start", activationId: "activation-outer", iteration: 2, iterationId: outerIterationId, loopStack: firstStack.slice(0, 1), maxIterations: 5, ts: 1 },
    { type: "loop-enter", nodeId: "inner", loopId: "inner", entryId: "inspect", activationId, iteration: 1, iterationId: innerIterationOneId, loopStack: firstStack, maxIterations: 3, ts: 2 },
    { type: "loop-state", nodeId: "inner-state", loopId: "inner", activationId, iterationId: innerIterationOneId, loopStack: firstStack, phase: "committed", valueType: "json", valueId: `state_${valueSha256}`, valueSha256, bytes: 27, fromIteration: 1, toIteration: 2, reason: "Next/Continue committed the proposal atomically", ts: 3 },
    { type: "loop-iteration", nodeId: "inner", loopId: "inner", activationId, phase: "started", iteration: 2, iterationId: innerIterationTwoId, loopStack: secondStack, ts: 4 },
    { type: "routing-value", nodeId: "inner-state", activationId, iterationId: innerIterationTwoId, loopStack: secondStack, port: "current", dataType: "json", value: { pending: ["visual audit"], attempts: 2 }, ts: 5 },
  ];
}

test("pure comprehension preserves exact nested iteration and correlates only a matching committed state value", () => {
  const graph = nestedGraph();
  const comprehension = deriveRuntimeComprehension(graph, stateEvents());
  assert.deepEqual(comprehension.activeLoopStack.map((frame) => [frame.loopId, frame.iteration, frame.iterationId]), [
    ["outer", 2, outerIterationId],
    ["inner", 2, innerIterationTwoId],
  ]);
  const state = comprehension.loopStates["inner-state"];
  assert.equal(state?.valueId, `state_${valueSha256}`);
  assert.equal(state?.valueSha256, valueSha256);
  assert.equal(state?.valueAvailability, "available");
  assert.deepEqual(state?.value, { pending: ["visual audit"], attempts: 2 });
  assert.equal(state?.valueObservedIterationId, innerIterationTwoId);

  const withoutValue = deriveRuntimeComprehension(graph, stateEvents().slice(0, 4));
  assert.equal(withoutValue.loopStates["inner-state"]?.valueAvailability, "unavailable");
  assert.equal("value" in withoutValue.loopStates["inner-state"]!, false);

  const exitedInner = deriveRuntimeComprehension(graph, [...stateEvents(), {
    type: "loop-exit", nodeId: "inner", loopId: "inner", activationId, outcome: "unwound",
    completedIterations: 2, elapsedMs: 20, loopStack: stateEvents().at(-1)!.type === "routing-value" ? stateEvents().at(-1)!.loopStack! : [],
    reason: "continue targets outer", ts: 6,
  }]);
  assert.deepEqual(exitedInner.activeLoopStack.map((frame) => frame.loopId), ["outer"]);
});

test("outward loop transfers retain the named exit, exact unwind order, and explicit missing-reason truth", () => {
  const graph = nestedGraph();
  const stack = stateEvents().at(-1)!.type === "routing-value" ? stateEvents().at(-1)!.loopStack! : [];
  const transfer: WsEvent = { type: "loop-control", nodeId: "escape", action: "break", targetLoopId: "outer", activationId: "activation-outer", iterationId: innerIterationTwoId, loopStack: stack, unwindLoopIds: ["inner", "outer"], assessmentId: `assessment_${"5".repeat(64)}`, reason: "All required review evidence passed.", ts: 6 };
  const projection = deriveRuntimeGraphProjection("task-nested", graph, [...stateEvents(), transfer]);
  assert.equal(projection.lastLoopTransfer?.exitId, "done");
  assert.equal(projection.lastLoopTransfer?.exitLabel, "Done");
  assert.deepEqual(projection.lastLoopTransfer?.unwindLoopIds, ["inner", "outer"]);
  assert.equal(projection.transfersByNodeId.inner?.reason, "All required review evidence passed.");
  assert.equal(projection.transfersByNodeId.outer?.sourceNodeId, "escape");
  assert.equal(projection.nodes.outer?.status, "running", "the durable active stack remains authoritative until loop-exit");

  const unnamed = deriveRuntimeComprehension(graph, [{ ...transfer, reason: undefined } as WsEvent]);
  assert.equal(unnamed.lastLoopTransfer?.reasonAvailability, "unavailable");
  assert.equal(unnamed.lastLoopTransfer?.reason, undefined);
});

test("recovery classification is conservative and never fabricates a restorable checkpoint", () => {
  const pure = deriveRuntimeComprehension(nestedGraph(), stateEvents());
  assert.equal(pure.recoveryByNodeId.outer?.classification, "pure-host-recoverable");
  assert.equal(pure.recoveryByNodeId.outer?.checkpointAvailability, "unavailable-in-events");

  const effectful = deriveRuntimeComprehension(nestedGraph(true), stateEvents());
  assert.equal(effectful.recoveryByNodeId.inner?.classification, "effectful-needs-operator");
  assert.match(effectful.recoveryByNodeId.inner?.evidence.join(" ") ?? "", /rubric-examiner/);

  const legacy = nestedGraph();
  legacy.languageVersion = 1;
  assert.equal(deriveRuntimeComprehension(legacy, []).recoveryByNodeId["inner-state"]?.classification, "unknown");
});

test("outline, canvas, and inspector expose reciprocal focus targets and unavailable evidence accessibly", () => {
  const graph = nestedGraph();
  const transfer: WsEvent = { type: "loop-control", nodeId: "escape", action: "break", targetLoopId: "outer", activationId: "activation-outer", iterationId: innerIterationTwoId, loopStack: stateEvents().at(-1)!.type === "routing-value" ? stateEvents().at(-1)!.loopStack! : [], unwindLoopIds: ["inner", "outer"], ts: 6 };
  const projection = deriveRuntimeGraphProjection("task-nested", graph, [...stateEvents().slice(0, 4), transfer]);
  const outline = renderToStaticMarkup(React.createElement(RuntimePathPanel, { projection, selectedNodeId: "inner-state", onSelect: () => undefined }));
  assert.match(outline, /aria-label="Active loop stack"/);
  assert.match(outline, new RegExp(innerIterationTwoId));
  assert.match(outline, /LAST TRANSFER/);
  assert.match(outline, /reason unavailable in event/);
  assert.match(outline, /COMMITTED STATE/);
  assert.match(outline, /value unavailable/);
  assert.match(outline, /data-runtime-path-node-id="inner-state"/);
  assert.match(outline, /aria-current="true"/);
  assert.match(outline, /aria-controls="runtime-live-node-inspector"/);

  const selected = graph.nodes.find((candidate) => candidate.id === "inner-state")!;
  const inspector = renderToStaticMarkup(React.createElement(RuntimeNodeInspector, {
    node: selected,
    runtime: projection.nodes[selected.id],
    projection,
    onFocusCanvas: () => undefined,
    onFocusPath: () => undefined,
    onSelectNode: () => undefined,
  }));
  assert.match(inspector, /Focus in canvas/);
  assert.match(inspector, /Find in live path/);
  assert.doesNotMatch(inspector, /Focus in canvas<\/button><button type="button" disabled/);
  assert.match(inspector, /Committed value unavailable/);
  assert.match(inspector, /Exact checkpoint status unavailable/);
  assert.match(inspector, /Current graph events do not carry a scheduler checkpoint ID/);

  const canvas = renderToStaticMarkup(React.createElement(ReactFlowProvider, null,
    React.createElement(nodeTypes["loop-state"], { id: selected.id, type: selected.type, data: { node: selected, runtime: projection.nodes[selected.id] }, selected: true } as never)));
  assert.match(canvas, /data-runtime-node-id="inner-state"/);
  assert.match(canvas, /tabindex="0"/);
  assert.match(canvas, /state committed/);
  assert.match(canvas, /pure-host class/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.runtime-flow-path > header span[^}]*font-size:\s*11px/);
  assert.match(css, /\.runtime-node-inspector > section p[^}]*font-size:\s*12px/);
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.editor \.runtime-flow-path[^}]*display:\s*flex/);
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.editor \.inspector[^}]*display:\s*flex/);
  assert.match(css, /\.runtime-focus-actions button[^}]*min-height:\s*34px/);
});
