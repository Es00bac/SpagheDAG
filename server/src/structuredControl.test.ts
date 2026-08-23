import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileStructuredControlGraph } from "./structuredControl.js";
import type { Graph, GraphEdge, GraphNode, NodeType } from "./types.js";

function node(
  id: string,
  type: NodeType,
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

function control(
  id: string,
  from: string,
  to: string,
  sourceHandle?: string,
  targetHandle?: string,
): GraphEdge {
  return {
    id,
    from,
    to,
    kind: "success",
    channel: "control",
    dataType: "control",
    ...(sourceHandle ? { sourceHandle } : {}),
    ...(targetHandle ? { targetHandle } : {}),
  };
}

function nestedLoopGraph(): Graph {
  return {
    id: "nested-loops",
    name: "Nested loops",
    languageVersion: 2,
    limits: { maxControlSteps: 500, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("outer", "loop-region", undefined, { loop: {
        maxIterations: 3,
        entries: [{ id: "task", label: "Task intake" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("outer-work", "merge", "outer"),
      node("inner", "loop-region", "outer", { loop: {
        maxIterations: 4,
        maxElapsedMs: 60_000,
        entries: [{ id: "work", label: "Work queue" }],
        exits: [
          { id: "empty", label: "Queue empty", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("inner-work", "merge", "inner"),
      node("inner-next", "loop-next", "inner"),
      node("after-inner", "merge", "outer"),
      node("break-outer", "loop-break", "outer"),
      node("output", "output"),
    ],
    edges: [
      control("e-input", "input", "outer", undefined, "enter:task"),
      control("e-outer-body", "outer", "outer-work", "body:task"),
      control("e-enter-inner", "outer-work", "inner", undefined, "enter:work"),
      control("e-inner-body", "inner", "inner-work", "body:work"),
      control("e-inner-next-node", "inner-work", "inner-next"),
      control("e-inner-next", "inner-next", "inner", "next", "next"),
      control("e-inner-complete", "inner", "after-inner", "exit:empty"),
      control("e-inner-exhausted", "inner", "after-inner", "exit:exhausted"),
      control("e-break-node", "after-inner", "break-outer"),
      control("e-break-outer", "break-outer", "outer", "break", "exit:done"),
      control("e-outer-complete", "outer", "output", "exit:done"),
      control("e-outer-exhausted", "outer", "output", "exit:exhausted"),
    ],
  };
}

describe("structured agent control compiler", () => {
  it("compiles nested lexical loops and explicit escape targets", () => {
    const result = compileStructuredControlGraph(nestedLoopGraph());
    assert.deepEqual(result.diagnostics.filter((item) => item.severity === "error"), []);
    assert.ok(result.plan);
    assert.deepEqual(result.plan.nodeLoopStacks["inner-work"], ["outer", "inner"]);
    assert.deepEqual(result.plan.loops.map((loop) => [loop.loopId, loop.depth, loop.maxIterations]), [
      ["outer", 1, 3],
      ["inner", 2, 4],
    ]);
    assert.deepEqual(result.plan.transfers, [
      { nodeId: "break-outer", action: "break", targetLoopId: "outer", exitId: "done", unwindLoopIds: ["outer"] },
      { nodeId: "inner-next", action: "next", targetLoopId: "inner", unwindLoopIds: [] },
    ]);
  });

  it("rejects an ordinary back-edge instead of treating it as a hidden loop", () => {
    const graph: Graph = {
      id: "raw-cycle",
      name: "Raw cycle",
      languageVersion: 2,
      nodes: [node("input", "input"), node("a", "merge"), node("b", "merge"), node("output", "output")],
      edges: [
        control("e1", "input", "a"),
        control("e2", "a", "b"),
        control("e3", "b", "a"),
        control("e4", "b", "output"),
      ],
    };
    const result = compileStructuredControlGraph(graph);
    const diagnostic = result.diagnostics.find((item) => item.code === "unstructured-control-cycle");
    assert.ok(diagnostic);
    assert.match(diagnostic.message, /Loop Region/);
    assert.equal(result.plan, undefined);
  });

  it("rejects implicit scope crossings and break targets outside the lexical stack", () => {
    const graph = nestedLoopGraph();
    graph.nodes.push(node("root-work", "merge"));
    graph.edges.push(control("crossing", "inner-work", "root-work"));
    graph.edges = graph.edges.map((edge) => edge.id === "e-break-outer"
      ? { ...edge, to: "inner", targetHandle: "exit:empty" }
      : edge);
    const codes = new Set(compileStructuredControlGraph(graph).diagnostics.map((item) => item.code));
    assert.ok(codes.has("loop-boundary-crossing"));
    assert.ok(codes.has("loop-transfer-target"));
  });

  it("requires an explicit language upgrade for structured nodes", () => {
    const graph = nestedLoopGraph();
    delete graph.languageVersion;
    const result = compileStructuredControlGraph(graph);
    assert.ok(result.diagnostics.some((item) => item.code === "structured-language-version"));
    assert.equal(result.plan, undefined);
  });
});
