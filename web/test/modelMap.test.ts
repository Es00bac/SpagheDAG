import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider } from "@xyflow/react";
import { Inspector } from "../src/components/Inspector";
import { nodeTypes } from "../src/components/nodes";
import { RuntimeNodeInspector } from "../src/components/RuntimeNodeInspector";
import { defaultConfig, NODE_TYPE_META, toFlowNode } from "../src/graph";
import {
  getRoutingPorts,
  isRoutingModelResultValue,
  isRoutingSynthesisValue,
  validateRoutingGraph,
} from "../src/routingLanguage";
import { deriveRunView } from "../src/runView";
import { deriveRuntimeGraphProjection } from "../src/runtimeGraph";
import type { Graph, GraphNode, RoutingSynthesisValue, WsEvent } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const hex = (char: string): string => char.repeat(64);
const batchId = `modelbatch_${hex("0")}`;
const sourceA = `modelresult_${hex("a")}`;
const sourceB = `modelresult_${hex("b")}`;

const validModelResult = {
  protocol: "spaghedag.model-result",
  version: 1,
  resultId: sourceA,
  batchId,
  sourceItemId: "candidate-1",
  provider: "glm",
  model: "glm-5.3",
  effort: "high",
  status: "ok",
  output: "lane output",
  outputTruncated: false,
  usage: { inputTokens: 10, outputTokens: 4 },
  durationMs: 12,
};

const validSynthesis: RoutingSynthesisValue = {
  protocol: "spaghedag.synthesis",
  version: 1,
  synthesisId: `synthesis_${hex("c")}`,
  text: "Combined answer from both lanes.",
  assessment: {
    protocol: "spaghedag.assessment",
    version: 1,
    assessmentId: `assessment_${hex("d")}`,
    verdict: "pass",
    score: 0.9,
    reason: "Both lane results agree on the answer.",
    evidence: [
      { evidenceId: sourceA, kind: "artifact", summary: "First lane output." },
      { evidenceId: sourceB, kind: "artifact", summary: "Second lane output." },
    ],
  },
  sourceResultIds: [sourceA, sourceB],
  contributions: [
    { resultId: sourceA, summary: "Provided the structure." },
    { resultId: sourceB, summary: "Provided the details." },
  ],
  judge: { provider: "claude", model: "opus", effort: "high" },
  rubricSha256: hex("e"),
};

function node(id: string, type: GraphNode["type"], label: string, config: GraphNode["config"]): GraphNode {
  return { id, type, label, config, position: { x: 0, y: 0 } };
}

function baseGraph(): Graph {
  return {
    id: "model-map-synthesis",
    name: "Model map with synthesis",
    languageVersion: 2,
    nodes: [
      node("in", "input", "Input", {}),
      node("subject", "literal", "Subject", { literalType: "text", literalValue: "map this work" }),
      node("candidates", "typed-list", "Candidates", { typedList: { itemType: "model-candidate", items: [] } }),
      node("fit", "model-fit", "Model Fit", defaultConfig("model-fit")),
      node("map", "model-map", "Model Map", defaultConfig("model-map")),
      node("synth", "synthesis-judge", "Synthesis Judge", defaultConfig("synthesis-judge")),
      node("out", "output", "Output", {}),
    ],
    edges: [
      { id: "c1", from: "in", to: "map", kind: "success", channel: "control" },
      { id: "c2", from: "map", sourceHandle: "complete", to: "synth", kind: "success", channel: "control" },
      { id: "c3", from: "synth", sourceHandle: "evaluated", to: "out", kind: "success", channel: "control" },
      { id: "d1", from: "subject", sourceHandle: "value", to: "map", targetHandle: "subject", kind: "success", channel: "data", dataType: "text" },
      { id: "d2", from: "candidates", sourceHandle: "list", to: "map", targetHandle: "candidates", kind: "success", channel: "data", dataType: { kind: "list", item: "model-candidate" } },
      { id: "d3", from: "map", sourceHandle: "results", to: "synth", targetHandle: "subject", kind: "success", channel: "data", dataType: { kind: "list", item: "model-result" } },
      { id: "d4", from: "fit", sourceHandle: "snapshot", to: "synth", targetHandle: "modelFit", kind: "success", channel: "data", dataType: "model-fit" },
    ],
  };
}

const errors = (graph: Graph) => validateRoutingGraph(graph).filter((item) => item.severity === "error");

test("model-result validator accepts a fully valid lane result", () => {
  assert.equal(isRoutingModelResultValue(validModelResult), true);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, error: "rate limited", status: "limit" }), true);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, effort: undefined }), true);
});

test("model-result validator fails closed on contract violations", () => {
  assert.equal(isRoutingModelResultValue({ ...validModelResult, extra: true }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, resultId: `modelresult_${hex("A")}` }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, batchId: `batch_${hex("2")}` }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, sourceItemId: "x".repeat(513) }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, provider: "openai" }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, output: "x".repeat(128 * 1024 + 1) }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, usage: { inputTokens: 1, outputTokens: 2, other: 3 } }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, usage: { inputTokens: -1, outputTokens: 2 } }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, usage: { inputTokens: 1.5, outputTokens: 2 } }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, durationMs: -1 }), false);
  assert.equal(isRoutingModelResultValue({ ...validModelResult, error: "x".repeat(4001) }), false);
});

test("synthesis validator accepts a valid attributed synthesis", () => {
  assert.equal(isRoutingSynthesisValue(validSynthesis), true);
  const unknown = {
    ...validSynthesis,
    assessment: { ...validSynthesis.assessment, verdict: "unknown" as const, score: undefined, evidence: [] },
    sourceResultIds: [],
    contributions: [],
  };
  assert.equal(isRoutingSynthesisValue(unknown), true);
});

test("synthesis validator fails closed on contract violations", () => {
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, extra: true }), false);
  assert.equal(isRoutingSynthesisValue({
    ...validSynthesis,
    assessment: { ...validSynthesis.assessment, evidence: validSynthesis.assessment.evidence.slice(0, 1) },
  }), false);
  assert.equal(isRoutingSynthesisValue({
    ...validSynthesis,
    assessment: { ...validSynthesis.assessment, evidence: [{ evidenceId: sourceA, kind: "artifact", summary: "Only one." }] },
    sourceResultIds: [sourceB],
    contributions: [{ resultId: sourceB, summary: "Details." }],
  }), false);
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, sourceResultIds: [], contributions: [], assessment: { ...validSynthesis.assessment, evidence: [] } }), false);
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, sourceResultIds: [sourceA, sourceA] }), false);
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, contributions: [validSynthesis.contributions[0]!, validSynthesis.contributions[0]!] }), false);
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, contributions: [{ resultId: sourceA, summary: "x".repeat(2001) }, validSynthesis.contributions[1]!] }), false);
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, judge: { ...validSynthesis.judge, score: 3 } }), false);
  assert.equal(isRoutingSynthesisValue({ ...validSynthesis, rubricSha256: "not-a-sha" }), false);
});

test("model-map and synthesis-judge ports match the server contract exactly", () => {
  const mapPorts = getRoutingPorts(node("map", "model-map", "Model Map", defaultConfig("model-map")));
  assert.deepEqual(mapPorts, [
    { id: null, direction: "input", channel: "control", dataType: "control", label: "in" },
    { id: "subject", direction: "input", channel: "data", dataType: "any", label: "work subject", required: true, maxConnections: 1 },
    { id: "candidates", direction: "input", channel: "data", dataType: { kind: "list", item: "model-candidate" }, label: "candidate models", required: true, maxConnections: 1 },
    { id: "complete", direction: "output", channel: "control", dataType: "control", label: "all lanes completed" },
    { id: "partial", direction: "output", channel: "control", dataType: "control", label: "some lanes completed" },
    { id: "failed", direction: "output", channel: "control", dataType: "control", label: "no lane completed" },
    { id: "results", direction: "output", channel: "data", dataType: { kind: "list", item: "model-result" }, label: "model results" },
    { id: "successfulCount", direction: "output", channel: "data", dataType: "number", label: "successful lanes" },
    { id: "failedCount", direction: "output", channel: "data", dataType: "number", label: "failed lanes" },
  ]);
  const synthPorts = getRoutingPorts(node("synth", "synthesis-judge", "Synthesis Judge", defaultConfig("synthesis-judge")));
  assert.deepEqual(synthPorts, [
    { id: null, direction: "input", channel: "control", dataType: "control", label: "in" },
    { id: "subject", direction: "input", channel: "data", dataType: { kind: "list", item: "model-result" }, label: "model results", required: true, maxConnections: 1 },
    { id: "modelFit", direction: "input", channel: "data", dataType: "model-fit", label: "judge model fit", required: false, maxConnections: 1 },
    { id: "candidates", direction: "input", channel: "data", dataType: { kind: "list", item: "model-candidate" }, label: "judge candidates", required: false, maxConnections: 1 },
    { id: "evaluated", direction: "output", channel: "control", dataType: "control", label: "synthesis ready" },
    { id: "synthesis", direction: "output", channel: "data", dataType: "synthesis", label: "synthesis" },
    { id: "text", direction: "output", channel: "data", dataType: "text", label: "synthesized text" },
    { id: "assessment", direction: "output", channel: "data", dataType: "assessment", label: "assessment" },
    // Lane A queue-growth contract (plan §5.3): accepted synthesis workItems
    // append to the typed work queue.
    { id: "workItems", direction: "output", channel: "data", dataType: { kind: "list", item: "text" }, label: "decomposed work items" },
    { id: "selectedModel", direction: "output", channel: "data", dataType: "model-candidate", label: "selected judge" },
  ]);
});

test("list-slice and visible context ports mirror the server language", () => {
  const slice = node("slice", "list-slice", "Take candidates", defaultConfig("list-slice"));
  assert.deepEqual(getRoutingPorts(slice), [
    { id: "list", direction: "input", channel: "data", dataType: { kind: "list", item: "work-item" }, label: "list", required: true, maxConnections: 1 },
    { id: "start", direction: "input", channel: "data", dataType: "number", label: "start index", required: false, maxConnections: 1 },
    { id: "count", direction: "input", channel: "data", dataType: "number", label: "maximum items", required: false, maxConnections: 1 },
    { id: "list", direction: "output", channel: "data", dataType: { kind: "list", item: "work-item" }, label: "selected range" },
    { id: "length", direction: "output", channel: "data", dataType: "number", label: "selected length" },
    { id: "sourceLength", direction: "output", channel: "data", dataType: "number", label: "source length" },
    { id: "hasMore", direction: "output", channel: "data", dataType: "boolean", label: "more after range" },
  ]);
  for (const type of ["model", "review", "adaptive", "classify"] as const) {
    const ports = getRoutingPorts(node(type, type, type, defaultConfig(type)));
    assert.ok(ports.some((port) => port.id === "context" && port.channel === "data" && port.direction === "input" && port.required === false));
  }

  const markup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(slice), edge: null, graphNodes: [slice], providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(markup, /default start index/);
  assert.match(markup, /maximum items/);
  assert.match(markup, /preserves stable item identities/);
  assert.match(NODE_TYPE_META["list-slice"].hint, /bounded range/);
});

test("list-slice bounds and model allowlists fail closed at runtime", () => {
  const graph = baseGraph();
  graph.nodes.push(node("slice", "list-slice", "Take candidates", {
    listSlice: { itemType: "model-candidate", start: -1, count: 257 },
  }));
  assert.equal(
    errors(graph).find((item) => item.nodeId === "slice")?.message,
    "Take candidates: configure a typed range with a non-negative start and 1-256 maximum items.",
  );

  const fit = graph.nodes.find((candidate) => candidate.id === "fit")!;
  fit.config.modelFit!.allowedProviders = ["not-a-provider" as never];
  assert.match(errors(graph).find((item) => item.nodeId === "fit")?.message ?? "", /candidate allowlist/);

  fit.config.modelFit!.allowedProviders = ["glm"];
  const synth = graph.nodes.find((candidate) => candidate.id === "synth")!;
  synth.config.synthesisJudge!.allowedModels = [42 as never];
  assert.match(errors(graph).find((item) => item.nodeId === "synth")?.message ?? "", /judge selection policy/);
});

test("default configs produce a fully valid model-map → synthesis-judge graph", () => {
  assert.match(NODE_TYPE_META["model-map"].hint, /read-only lanes/);
  assert.match(NODE_TYPE_META["synthesis-judge"].hint, /synthesis/);
  assert.deepEqual(errors(baseGraph()), []);
});

test("model-map config bounds fail with the exact server message", () => {
  const message = "Model Map: configure a bounded stage, one to 16 candidates, one to four parallel lanes, and an explicit partial-failure policy.";
  for (const mutate of [
    (graph: Graph) => { graph.nodes.find((candidate) => candidate.id === "map")!.config.modelMap!.maxCandidates = 17; },
    (graph: Graph) => { graph.nodes.find((candidate) => candidate.id === "map")!.config.modelMap!.maxParallel = 5; },
    (graph: Graph) => { graph.nodes.find((candidate) => candidate.id === "map")!.config = {}; },
  ]) {
    const graph = baseGraph();
    mutate(graph);
    const issue = errors(graph).find((item) => item.code === "data-collection-config" && item.nodeId === "map");
    assert.equal(issue?.message, message);
  }
});

test("synthesis-judge graph diagnostics mirror the server codes and messages", () => {
  const fixed = baseGraph();
  const synth = fixed.nodes.find((candidate) => candidate.id === "synth")!;
  synth.config.synthesisJudge!.selection = "fixed";
  const fixedIssue = errors(fixed).find((item) => item.code === "synthesis-model");
  assert.equal(fixedIssue?.message, "Synthesis Judge: fixed synthesis requires an explicit provider and model.");
  assert.equal(fixedIssue?.nodeId, "synth");

  const noFit = baseGraph();
  noFit.edges = noFit.edges.filter((edge) => edge.id !== "d4");
  const noFitIssue = errors(noFit).find((item) => item.code === "synthesis-model-fit");
  assert.equal(noFitIssue?.message, "Synthesis Judge: least-cost-qualified synthesis requires a visible judge-stage Model Fit connection.");

  const wrongSource = baseGraph();
  wrongSource.nodes.push(node("fake", "literal", "Fake fit", { literalType: "model-fit", literalValue: {} }));
  wrongSource.edges = wrongSource.edges.filter((edge) => edge.id !== "d4");
  wrongSource.edges.push({ id: "d4b", from: "fake", sourceHandle: "value", to: "synth", targetHandle: "modelFit", kind: "success", channel: "data", dataType: "model-fit" });
  const sourceIssue = errors(wrongSource).find((item) => item.code === "synthesis-model-fit-source");
  assert.equal(sourceIssue?.message, "Synthesis Judge: modelFit must come directly from a visible Model Fit node.");
  assert.equal(sourceIssue?.edgeId, "d4b");

  const wrongStage = baseGraph();
  wrongStage.nodes.find((candidate) => candidate.id === "fit")!.config.modelFit!.stage = "verify";
  const stageIssue = errors(wrongStage).find((item) => item.code === "synthesis-model-fit-stage");
  assert.equal(stageIssue?.message, "Synthesis Judge: its Model Fit stage must be judge.");
  assert.deepEqual(stageIssue?.relatedNodeIds, ["fit"]);
  assert.equal(stageIssue?.edgeId, "d4");
});

test("node cards summarize bounds, judge selection, threshold, and unknown policy", () => {
  const graph = baseGraph();
  const mapNode = graph.nodes.find((candidate) => candidate.id === "map")!;
  const mapMarkup = renderToStaticMarkup(React.createElement(ReactFlowProvider, null,
    React.createElement(nodeTypes["model-map"], { id: "map", type: "model-map", data: { node: mapNode }, selected: false } as never)));
  assert.match(mapMarkup, /propose · ≤4 candidates · 2 parallel · allow-partial/);

  const synthNode = graph.nodes.find((candidate) => candidate.id === "synth")!;
  const synthMarkup = renderToStaticMarkup(React.createElement(ReactFlowProvider, null,
    React.createElement(nodeTypes["synthesis-judge"], { id: "synth", type: "synthesis-judge", data: { node: synthNode }, selected: false } as never)));
  assert.match(synthMarkup, /least-cost-qualified · pass ≥ 80% · route-unknown/);

  const fixedNode: GraphNode = { ...synthNode, config: { ...synthNode.config, provider: "claude", model: "opus", synthesisJudge: { ...synthNode.config.synthesisJudge!, selection: "fixed" } } };
  const fixedMarkup = renderToStaticMarkup(React.createElement(ReactFlowProvider, null,
    React.createElement(nodeTypes["synthesis-judge"], { id: "synth", type: "synthesis-judge", data: { node: fixedNode }, selected: false } as never)));
  assert.match(fixedMarkup, /fixed · claude\/opus · pass ≥ 80% · route-unknown/);
});

test("inspectors expose the model-map and synthesis-judge configuration fields", () => {
  const graph = baseGraph();
  const mapMarkup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(graph.nodes.find((candidate) => candidate.id === "map")!), edge: null, graphNodes: graph.nodes, providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(mapMarkup, /lane stage/);
  assert.match(mapMarkup, /maximum candidates/);
  assert.match(mapMarkup, /parallel lanes/);
  assert.match(mapMarkup, /lane failure policy/);

  const synthMarkup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(graph.nodes.find((candidate) => candidate.id === "synth")!), edge: null, graphNodes: graph.nodes, providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(synthMarkup, /judge selection/);
  assert.match(synthMarkup, /synthesis instruction/);
  assert.match(synthMarkup, /rubric/);
  assert.match(synthMarkup, /pass threshold/);
  assert.match(synthMarkup, /emit typed unknown/);
});

const loopStack = [{ loopId: "loop", iteration: 2, iterationId: "iter-2" }];

function runtimeEvents(): WsEvent[] {
  return [
    { type: "node-start", nodeId: "map", ts: 1 },
    {
      type: "model-map-started", nodeId: "map", batchId, stage: "propose",
      activationId: "act-1", iterationId: "iter-2", loopStack,
      candidates: [
        { sourceItemId: "cand-1", provider: "glm", model: "glm-5.3", effort: "high" },
        { sourceItemId: "cand-2", provider: "claude", model: "opus" },
      ],
      maxParallel: 2, ts: 2,
    },
    {
      type: "model-map-result", nodeId: "map", batchId, resultId: sourceA, sourceItemId: "cand-1", lane: 1,
      activationId: "act-1", iterationId: "iter-2", loopStack,
      provider: "glm", model: "glm-5.3", effort: "high", status: "ok", outputTruncated: false, durationMs: 120, ts: 3,
    },
    {
      type: "model-map-result", nodeId: "map", batchId, resultId: sourceB, sourceItemId: "cand-2", lane: 2,
      activationId: "act-1", iterationId: "iter-2", loopStack,
      provider: "claude", model: "opus", status: "error", outputTruncated: false, durationMs: 40, error: "model claude/opus is not configured", ts: 4,
    },
    { type: "node-start", nodeId: "synth", provider: "claude", model: "opus", effort: "high", ts: 5 },
    { type: "synthesis-evaluated", nodeId: "synth", activationId: "act-2", provider: "claude", model: "opus", effort: "high", synthesis: validSynthesis, ts: 6 },
    { type: "node-end", nodeId: "map", status: "ok", ts: 7 },
    { type: "node-end", nodeId: "synth", status: "ok", ts: 8 },
  ];
}

test("runtime projection tracks read-only lanes, activation identity, and the synthesis verdict", () => {
  const graph = baseGraph();
  const projection = deriveRuntimeGraphProjection("task", graph, runtimeEvents());
  const map = projection.nodes.map!;
  assert.equal(map.activationId, "act-1");
  assert.equal(map.iterationId, "iter-2");
  assert.deepEqual(map.loopStack, loopStack);
  assert.equal(map.modelMap?.batchId, batchId);
  assert.equal(map.modelMap?.stage, "propose");
  assert.equal(map.modelMap?.maxParallel, 2);
  assert.deepEqual(map.modelMap?.lanes.map((lane) => [lane.lane, lane.sourceItemId, lane.provider, lane.model, lane.effort, lane.status]), [
    [1, "cand-1", "glm", "glm-5.3", "high", "ok"],
    [2, "cand-2", "claude", "opus", undefined, "error"],
  ]);
  assert.equal(map.modelMap?.lanes[0]?.resultId, sourceA);
  assert.equal(map.modelMap?.lanes[1]?.resultId, sourceB);
  assert.equal(map.modelMap?.lanes[1]?.error, "model claude/opus is not configured");
  assert.equal(map.lastDetail, "2/2 lanes done");
  assert.ok(projection.path.some((item) => item.kind === "model-map-started" && item.label === "Model map started"));
  assert.ok(projection.path.some((item) => item.kind === "model-map-result" && item.label === "Lane 2 · error"));

  const synth = projection.nodes.synth!;
  assert.equal(synth.verdict, "pass");
  assert.equal(synth.provider, "claude");
  assert.equal(synth.model, "opus");
  assert.equal(synth.effort, "high");
  assert.equal(synth.activationId, "act-2");
  assert.deepEqual(synth.synthesis?.judge, { provider: "claude", model: "opus", effort: "high" });
  assert.equal(synth.synthesis?.score, 0.9);
  assert.deepEqual(synth.synthesis?.sourceResultIds, [sourceA, sourceB]);
  assert.deepEqual(synth.synthesis?.contributions, validSynthesis.contributions);
  assert.equal(synth.synthesis?.rubricSha256, hex("e"));
  assert.ok(projection.path.some((item) => item.kind === "synthesis-evaluated" && item.label === "Synthesis · pass"));

  const mapMarkup = renderToStaticMarkup(React.createElement(RuntimeNodeInspector, {
    node: graph.nodes.find((candidate) => candidate.id === "map")!, runtime: map, projection,
  }));
  assert.match(mapMarkup, /Model map · batch/);
  assert.match(mapMarkup, /1\. glm\/glm-5.3 · high/);
  assert.match(mapMarkup, /cand-1/);
  assert.match(mapMarkup, /model claude\/opus is not configured/);

  const synthMarkup = renderToStaticMarkup(React.createElement(RuntimeNodeInspector, {
    node: graph.nodes.find((candidate) => candidate.id === "synth")!, runtime: synth, projection,
  }));
  assert.match(synthMarkup, /Synthesis ·/);
  assert.match(synthMarkup, /judge claude\/opus · high/);
  assert.match(synthMarkup, /Provided the structure\./);
  assert.match(synthMarkup, /2 sources/);
});

test("run timeline truthfully reports map start, per-lane results, and synthesis", () => {
  const timeline = deriveRunView(baseGraph(), runtimeEvents(), "running").timeline.filter((item) => item.kind === "notice");
  const started = timeline.find((item) => item.kind === "notice" && /Model map · 2 candidates · ≤2 parallel/.test(item.title));
  assert.ok(started);
  assert.match(started!.detail ?? "", /stage propose/);
  assert.match(started!.detail ?? "", /\bloop 2\b/);
  assert.match(started!.detail ?? "", new RegExp(batchId));

  const okLane = timeline.find((item) => item.kind === "notice" && /Lane 1 · glm\/glm-5.3 · high → ok/.test(item.title));
  assert.ok(okLane);
  assert.equal(okLane!.tone, "success");
  assert.match(okLane!.detail ?? "", /120 ms/);
  assert.match(okLane!.detail ?? "", new RegExp(sourceA));
  assert.match(okLane!.detail ?? "", /source cand-1/);

  const errorLane = timeline.find((item) => item.kind === "notice" && /Lane 2 · claude\/opus → error/.test(item.title));
  assert.ok(errorLane);
  assert.equal(errorLane!.tone, "error");
  assert.match(errorLane!.detail ?? "", /model claude\/opus is not configured/);

  const synthesis = timeline.find((item) => item.kind === "notice" && /Synthesis → pass · 90%/.test(item.title));
  assert.ok(synthesis);
  assert.equal(synthesis!.tone, "success");
  assert.match(synthesis!.detail ?? "", /judge claude\/opus · high/);
  assert.match(synthesis!.detail ?? "", /2 source results/);
  assert.match(synthesis!.detail ?? "", new RegExp(validSynthesis.synthesisId));
  assert.match(synthesis!.detail ?? "", new RegExp(`rubric ${hex("e")}`));
});
