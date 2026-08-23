import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ReactFlowProvider } from "@xyflow/react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inspector } from "../src/components/Inspector";
import { nodeTypes } from "../src/components/nodes";
import { defaultConfig, NODE_TYPE_META, toFlowNode } from "../src/graph";
import { describeNodeLegibility, NODE_LEGIBILITY_TYPES } from "../src/nodeLegibility";
import {
  authoredFlowNodes,
  authoredPosition,
  displayFlowNodes,
  displayPosition,
  NODE_LEGIBILITY_LAYOUT,
} from "../src/nodeDisplayLayout";
import { validateRoutingGraph } from "../src/routingLanguage";
import type { Graph, GraphNode, NodeType } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function node(id: string, type: NodeType, config: GraphNode["config"] = defaultConfig(type), parentLoopId?: string): GraphNode {
  return { id, type, label: id, config, position: { x: 0, y: 0 }, ...(parentLoopId ? { parentLoopId } : {}) };
}

const REQUIRED_PRIMARY_LABELS = {
  input: ["boundary"],
  "task-profile": ["source", "outputs"],
  "provider-state": ["provider", "sampling"],
  literal: ["value type", "constant"],
  "typed-list": ["element type", "seed"],
  "list-update": ["mutation", "element type", "inputs"],
  "list-length": ["input", "outputs"],
  "list-select": ["element type", "index", "missing"],
  "list-slice": ["element type", "range"],
  envelope: ["value type", "seed"],
  "envelope-get": ["value type", "key", "missing"],
  "fact-gate": ["source", "predicate", "missing"],
  "verdict-router": ["input", "routes"],
  "loop-region": ["bounds", "entries", "exits", "safety", "members"],
  "loop-state": ["owner", "value type", "mutation", "state bound"],
  "loop-next": ["transfer", "unwind", "reason"],
  "loop-break": ["transfer", "unwind", "reason"],
  "loop-continue": ["transfer", "unwind", "reason"],
  "loop-plan-builder": ["template", "bounds", "inputs", "predicate"],
  "loop-plan-gate": ["source", "predicate", "unknown policy"],
  compare: ["predicate", "output"],
  logic: ["operator", "inputs"],
  branch: ["input", "routes"],
  switch: ["cases", "fallback"],
  monitor: ["mutation"],
  "memory-recall": ["memory scope", "as-of", "task kind", "query"],
  "model-fit": ["memory scope", "as-of", "work context", "allowlist"],
  "model-map": ["inputs", "lanes", "execution", "authority", "tools"],
  "rubric-examiner": ["selection", "qualification", "cost truth", "execution", "authority", "tools", "gate + inputs"],
  "synthesis-judge": ["selection", "qualification", "cost truth", "execution", "authority", "tools", "gate + inputs"],
  "model-experiment": ["policy", "threshold", "bound", "authority", "runtime", "tools"],
  "memory-write": ["memory scope", "record", "tags"],
  reflection: ["cadence", "route", "execution", "tools"],
  condition: ["source", "predicate", "unknown policy"],
  classify: ["route", "execution", "authority", "classes", "tools"],
  adaptive: ["selection", "bounds", "experiment", "execution", "tools"],
  model: ["route", "execution", "authority", "tools"],
  review: ["route", "execution", "authority", "tools"],
  fanout: ["fan-out", "parallel bound", "settlement", "workspace"],
  merge: ["merge", "bound"],
  output: ["boundary"],
} as const satisfies Record<NodeType, readonly string[]>;

test("every NodeType has a non-generic collapsed operational contract", () => {
  const canonical = Object.keys(NODE_TYPE_META).sort();
  assert.deepEqual([...NODE_LEGIBILITY_TYPES].sort(), canonical);
  assert.deepEqual(Object.keys(nodeTypes).sort(), canonical);
  assert.deepEqual(Object.keys(REQUIRED_PRIMARY_LABELS).sort(), canonical);

  for (const type of NODE_LEGIBILITY_TYPES) {
    const contract = describeNodeLegibility(node(type, type));
    assert.ok(contract.headline.trim(), `${type} needs a headline`);
    assert.ok(contract.rows.length > 0, `${type} needs visible rows`);
    const labels = new Set(contract.rows.map((item) => item.label));
    for (const required of REQUIRED_PRIMARY_LABELS[type]) {
      assert.ok(labels.has(required), `${type} must visibly disclose ${required}`);
    }
    assert.equal(contract.rows.some((item) => item.value.trim() === ""), false, `${type} emitted an opaque empty value`);
  }
});

test("loop transfer cards derive exact ancestor, named exit, and unwind path from visible edges", () => {
  const graph: Graph = {
    id: "nested",
    name: "Nested",
    languageVersion: 2,
    nodes: [
      node("outer", "loop-region", { loop: { maxIterations: 5, maxElapsedMs: 60_000, entries: [{ id: "start", label: "Start" }], exits: [{ id: "done", label: "Done", kind: "complete" }, { id: "spent", label: "Spent", kind: "exhausted" }], exhaustedExitId: "spent" } }),
      node("inner", "loop-region", { loop: { maxIterations: 3, entries: [{ id: "inspect", label: "Inspect" }], exits: [{ id: "done", label: "Done", kind: "complete" }, { id: "spent", label: "Spent", kind: "exhausted" }], exhaustedExitId: "spent" } }, "outer"),
      node("break", "loop-break", {}, "inner"),
      node("continue", "loop-continue", {}, "inner"),
    ],
    edges: [
      { id: "break-edge", from: "break", sourceHandle: "break", to: "outer", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
      { id: "continue-edge", from: "continue", sourceHandle: "continue", to: "outer", targetHandle: "continue", kind: "success", channel: "control", dataType: "control" },
    ],
  };
  const breaking = describeNodeLegibility(graph.nodes[2]!, graph);
  assert.equal(breaking.rows.find((item) => item.label === "transfer")?.value, "break → outer / Done [complete]");
  assert.equal(breaking.rows.find((item) => item.label === "unwind")?.value, "inner › outer");
  const continuing = describeNodeLegibility(graph.nodes[3]!, graph);
  assert.equal(continuing.rows.find((item) => item.label === "transfer")?.value, "continue → outer");
  assert.equal(continuing.rows.find((item) => item.label === "unwind")?.value, "inner");
});

test("model policy cards keep routing, authority, tools, thresholds, and bounds visible while prose expands", () => {
  const modelNode = node("implement", "model", {
    provider: "glm", model: "glm-5.3", effort: "high", runtime: "acp", permissionPolicy: "ask", browserMode: "headed",
    timeoutSec: 900, role: "Implement carefully.", extensionIds: ["skill:one"], implicitExtensions: "deny",
    mcpServers: { mode: "explicit", serverIds: ["11111111-1111-4111-8111-111111111111"] },
  });
  const contract = describeNodeLegibility(modelNode);
  assert.match(contract.rows.find((item) => item.label === "route")?.value ?? "", /glm\/glm-5\.3 · effort high · candidate input overrides/);
  assert.equal(contract.rows.find((item) => item.label === "authority")?.value, "ask · browser headed");
  assert.match(contract.rows.find((item) => item.label === "tools")?.value ?? "", /MCP explicit 1/);
  assert.match(contract.rows.find((item) => item.label === "tools")?.value ?? "", /extensions explicit 1: skill:one · implicit deny/);
  assert.equal(contract.details[0]?.label, "Node system role");

  const examiner = node("judge", "rubric-examiner", {
    timeoutSec: 600,
    rubricExaminer: { selection: "least-cost-qualified", stage: "verify", rubric: "Check the exact evidence.", passThreshold: .84, unknownPolicy: "error", minConfidence: .6, minSuccessLow: .7, maxCandidates: 5, allowedProviders: ["glm", "codex"], allowedModels: ["glm-5.3"] },
  });
  const judged = describeNodeLegibility(examiner);
  assert.match(judged.rows.find((item) => item.label === "selection")?.value ?? "", /model-fit input required/);
  assert.match(judged.rows.find((item) => item.label === "qualification")?.value ?? "", /^confidence ≥ 60% · outcome lower bound ≥ 70%/);
  assert.match(judged.rows.find((item) => item.label === "qualification")?.value ?? "", /consider ≤5 · providers glm, codex · models glm-5\.3/);
  assert.match(judged.rows.find((item) => item.label === "gate \+ inputs")?.value ?? "", /pass ≥ 84% · malformed\/unavailable → error/);
  assert.equal(judged.details[0]?.label, "Rubric");
});

test("fan-out and merge cards disclose visible branch counts and unavailable node-level bounds honestly", () => {
  const fanout = node("parallel", "fanout", { workspaceIsolation: "git-worktree", maxParallel: 2, fanoutFailurePolicy: "collect_all" });
  const merge = node("join", "merge");
  const graph: Graph = {
    id: "parallel",
    name: "Parallel",
    nodes: [fanout, node("a", "model"), node("b", "review"), merge],
    edges: [
      { id: "a", from: "parallel", to: "a", kind: "success", channel: "control", dataType: "control" },
      { id: "b", from: "parallel", to: "b", kind: "success", channel: "control", dataType: "control" },
      { id: "am", from: "a", to: "join", kind: "success", channel: "control", dataType: "control" },
      { id: "bm", from: "b", to: "join", kind: "success", channel: "control", dataType: "control" },
    ],
  };
  const split = describeNodeLegibility(fanout, graph);
  assert.match(split.rows.find((item) => item.label === "fan-out")?.value ?? "", /2 visible control branches · scheduled under one explicit bound/);
  assert.match(split.rows.find((item) => item.label === "workspace")?.value ?? "", /creation failure stops that branch; no shared fallback/);
  assert.match(split.rows.find((item) => item.label === "parallel bound")?.value ?? "", /at most 2 branches executing concurrently/);
  assert.match(split.rows.find((item) => item.label === "settlement")?.value ?? "", /collect all branch outcomes/);
  const joined = describeNodeLegibility(merge, graph);
  assert.match(joined.rows.find((item) => item.label === "merge")?.value ?? "", /2 visible incoming/);
  assert.match(joined.rows.find((item) => item.label === "bound")?.value ?? "", /no node-level/);
});

test("Fanout defaults, Inspector, and compiler require bounded concurrency and explicit settlement", () => {
  assert.deepEqual(defaultConfig("fanout"), { workspaceIsolation: "git-worktree", maxParallel: 2, fanoutFailurePolicy: "collect_all" });
  const fanout = node("parallel", "fanout", defaultConfig("fanout"));
  const graph: Graph = {
    id: "bounded-fanout", name: "Bounded fanout",
    nodes: [node("input", "input"), fanout, node("output", "output")],
    edges: [
      { id: "in", from: "input", to: "parallel", kind: "success", channel: "control" },
      { id: "out", from: "parallel", to: "output", kind: "success", channel: "control" },
    ],
  };
  assert.equal(validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "fanout-policy-required"), false);
  const missing = structuredClone(graph);
  delete missing.nodes[1]!.config.maxParallel;
  assert.ok(validateRoutingGraph(missing).some((diagnostic) => diagnostic.code === "fanout-policy-required"));
  const excessive = structuredClone(graph);
  excessive.nodes[1]!.config.maxParallel = 17;
  assert.ok(validateRoutingGraph(excessive).some((diagnostic) => diagnostic.code === "fanout-policy-required"));
  const implicit = structuredClone(graph);
  delete implicit.nodes[1]!.config.fanoutFailurePolicy;
  assert.ok(validateRoutingGraph(implicit).some((diagnostic) => diagnostic.code === "fanout-policy-required"));

  const inspector = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(fanout), edge: null, graph, providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(inspector, /maximum concurrent branches/);
  assert.match(inspector, /branch failure settlement/);
  assert.match(inspector, /collect all outcomes/);
  assert.match(inspector, /fails closed/);
  assert.match(inspector, /never silently falls back/);
  assert.doesNotMatch(inspector, /safely fall/);
});

test("canvas cards render readable collapsed rows, named typed ports, and a native keyboard disclosure", () => {
  const modelNode = node("agent", "model", { ...defaultConfig("model"), role: "Long secondary system role" });
  const markup = renderToStaticMarkup(React.createElement(ReactFlowProvider, null,
    React.createElement(nodeTypes.model, { id: modelNode.id, type: modelNode.type, data: { node: modelNode }, selected: false } as never)));
  assert.match(markup, /aria-label="Operational contract"/);
  assert.match(markup, /data-tone="route"/);
  assert.match(markup, /More context · 1/);
  assert.match(markup, /<details class="node-contract-details nodrag nopan">/);
  assert.match(markup, /aria-label="Typed data ports"/);
  assert.match(markup, /visible context/);
  assert.match(markup, /selected model/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.node-operational-contract dd[^}]*font-size:\s*11px/);
  assert.match(css, /\.node-contract-details > summary[^}]*min-height:\s*32px/);
  assert.match(css, /\.node-port \.port-label[^}]*font-size:\s*10px/);
  assert.match(css, /\.control-port-input > span,[^{]+\{[^}]*font:\s*10px/);
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.editor \.node-structure-legend > div/);

  const editor = readFileSync(new URL("../src/components/GraphEditor.tsx", import.meta.url), "utf8");
  assert.match(editor, /Card key/);
  assert.match(editor, /maxControlSteps/);
  assert.match(editor, /Collapsed rows are the operational contract/);
});

test("expanded card layout round-trips authored positions and loop sizes exactly", () => {
  const modelNode = node("model", "model", defaultConfig("model"), "loop");
  const loopNode = { ...node("loop", "loop-region"), position: { x: 200, y: 300 }, size: { width: 600, height: 420 } };
  const graphNodes = [
    { id: modelNode.id, type: modelNode.type, parentId: "loop", extent: "parent", expandParent: true, position: modelNode.position, data: { node: modelNode } },
    { id: loopNode.id, type: loopNode.type, position: loopNode.position, style: { width: 600, height: 420 }, data: { node: loopNode } },
  ] as import("../src/graph").AppNode[];

  const authored = { x: 480, y: 320 };
  const displayed = displayPosition(authored);
  assert.deepEqual(authoredPosition(displayed), authored);
  assert.ok(NODE_LEGIBILITY_LAYOUT.x > 1);
  assert.ok(NODE_LEGIBILITY_LAYOUT.y > NODE_LEGIBILITY_LAYOUT.x);

  const presented = displayFlowNodes(graphNodes);
  assert.equal(presented[0]?.parentId, "loop");
  assert.equal(presented[0]?.extent, undefined);
  assert.equal(presented[0]?.expandParent, false);
  assert.deepEqual(presented[1]?.position, displayPosition(loopNode.position));
  assert.ok(Math.abs(Number(presented[1]?.style?.width) - 672) < Number.EPSILON * 672);
  assert.equal(presented[1]?.style?.height, 714);
  const roundTrip = authoredFlowNodes(presented);
  assert.deepEqual(roundTrip[0]?.position, graphNodes[0]?.position);
  assert.deepEqual(roundTrip[1]?.position, loopNode.position);
  assert.ok(Math.abs(Number(roundTrip[1]?.style?.width) - 600) < Number.EPSILON * 600);
  assert.equal(roundTrip[1]?.style?.height, 420);
});

test("adaptive Whiffletree proposal and synthesis rows retain a collision-safe display pitch", () => {
  const proposal = displayPosition({ x: 1030, y: 440 });
  const synthesis = displayPosition({ x: 1030, y: 740 });
  assert.equal(proposal.x, synthesis.x);
  assert.equal(synthesis.y - proposal.y, 510);
  assert.ok(synthesis.y - proposal.y >= 500, "tall model-map and synthesis cards must not share a row");
});
