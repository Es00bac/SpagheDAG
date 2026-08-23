import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inspector } from "../src/components/Inspector";
import { defaultConfig, NODE_TYPE_META, toFlowNode } from "../src/graph";
import { getRoutingPorts, isRoutingModelFitSnapshot, routingDataTypeKey, validateRoutingGraph } from "../src/routingLanguage";
import { deriveRunView } from "../src/runView";
import { deriveRuntimeGraphProjection } from "../src/runtimeGraph";
import type { Graph, RoutingAssessmentValue, RoutingModelFitSnapshot, WsEvent } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const snapshot: RoutingModelFitSnapshot = {
  protocol: "spaghedag.model-fit",
  version: 1,
  snapshotId: `modelfit_${"a".repeat(64)}`,
  digest: "a".repeat(64),
  asOf: 1_800_000_000_000,
  projectKey: "project-1",
  taskKind: "text-code",
  taskCategory: "bug-fix",
  projectArea: "web/editor",
  stage: "verify",
  scope: "both",
  candidates: [{
    provider: "glm",
    model: "glm-5.3",
    effort: "high",
    adjustment: 1.2,
    confidence: 0.74,
    effectiveSamples: 8.4,
    exactSamples: 6,
    judgedSamples: 3,
    projectSamples: 7,
    crossProjectSamples: 2,
    successRate: 0.82,
    successLow: 0.64,
    successHigh: 0.96,
    quality: 0.78,
    averageDurationMs: 12_000,
    averageTokens: 2_400,
    known: true,
    reasons: ["6 exact samples"],
  }],
  preferred: { provider: "glm", model: "glm-5.3", effort: "high" },
  costBasis: "time-token-proxy",
  warnings: ["Monetary cost is unknown."],
};

function graph(): Graph {
  return {
    id: "visible-examiner",
    name: "Visible examiner",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "subject", type: "literal", label: "Subject", config: { literalType: "text", literalValue: "candidate result" }, position: { x: 0, y: 0 } },
      { id: "fit", type: "model-fit", label: "Model fit", config: { ...defaultConfig("model-fit"), modelFit: { ...defaultConfig("model-fit").modelFit!, stage: "verify" } }, position: { x: 0, y: 0 } },
      { id: "examiner", type: "rubric-examiner", label: "Verify behavior", config: { ...defaultConfig("rubric-examiner"), rubricExaminer: { ...defaultConfig("rubric-examiner").rubricExaminer!, stage: "verify" } }, position: { x: 0, y: 0 } },
      { id: "router", type: "verdict-router", label: "Verdict", config: {}, position: { x: 0, y: 0 } },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "start", from: "in", to: "examiner", kind: "success", channel: "control" },
      { id: "evaluated", from: "examiner", sourceHandle: "evaluated", to: "router", kind: "success", channel: "control" },
      { id: "pass", from: "router", sourceHandle: "pass", to: "out", kind: "success", channel: "control" },
      { id: "fail", from: "router", sourceHandle: "fail", to: "out", kind: "success", channel: "control" },
      { id: "unknown", from: "router", sourceHandle: "unknown", to: "out", kind: "success", channel: "control" },
      { id: "subject-data", from: "subject", sourceHandle: "value", to: "examiner", targetHandle: "subject", kind: "success", channel: "data", dataType: "text" },
      { id: "fit-data", from: "fit", sourceHandle: "snapshot", to: "examiner", targetHandle: "modelFit", kind: "success", channel: "data", dataType: "model-fit" },
      { id: "assessment", from: "examiner", sourceHandle: "assessment", to: "router", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
    ],
  };
}

test("model fit and rubric examiner are visible typed graph primitives", () => {
  assert.equal(isRoutingModelFitSnapshot(snapshot), true);
  assert.match(NODE_TYPE_META["rubric-examiner"].hint, /typed rubric/);
  assert.deepEqual(getRoutingPorts(graph().nodes[3]!).map((port) => [port.id, routingDataTypeKey(port.dataType)]), [
    [null, "control"], ["subject", "any"], ["evidence", "list<evidence>"], ["modelFit", "model-fit"],
    ["candidates", "list<model-candidate>"], ["evaluated", "control"], ["assessment", "assessment"],
    ["verdict", "text"], ["selectedModel", "model-candidate"],
  ]);
  assert.deepEqual(validateRoutingGraph(graph()).filter((item) => item.severity === "error"), []);
  const mismatched = graph();
  mismatched.nodes.find((node) => node.id === "fit")!.config.modelFit!.stage = "plan";
  assert.ok(validateRoutingGraph(mismatched).some((item) => item.code === "examiner-model-fit-stage"));
});

test("examiner inspector exposes selection, rubric, thresholds, unknown policy, and cost truth", () => {
  const value = graph();
  const node = value.nodes.find((candidate) => candidate.id === "examiner")!;
  const markup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(node), edge: null, graphNodes: value.nodes, providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(markup, /MODEL-BACKED, TYPED RESULT/);
  assert.match(markup, /least-cost qualified/);
  assert.match(markup, /pass threshold/);
  assert.match(markup, /emit typed unknown/);
  assert.match(markup, /unknown monetary cost is never treated as zero/i);
  assert.match(markup, /separate Verdict Router/i);
});

test("runtime timeline and canvas show frozen fit, chosen examiner, and typed verdict", () => {
  const assessment: RoutingAssessmentValue = {
    protocol: "spaghedag.assessment", version: 1, assessmentId: `assessment_${"b".repeat(64)}`,
    verdict: "pass", score: 0.88, reason: "The requested behavior and tests are satisfied.",
    evidence: [{ evidenceId: "test-1", kind: "test", summary: "Focused tests passed." }],
  };
  const events: WsEvent[] = [
    { type: "model-fit-bound", nodeId: "fit", snapshot, ts: 1 },
    { type: "node-start", nodeId: "examiner", provider: "glm", model: "glm-5.3", effort: "high", ts: 2 },
    { type: "examiner-selected", nodeId: "examiner", selection: "least-cost-qualified", stage: "verify", provider: "glm", model: "glm-5.3", effort: "high", modelFitSnapshotId: snapshot.snapshotId, score: 44, reasons: ["text-code fit"], alternatives: [{ provider: "glm", model: "glm-5.3", effort: "high", score: 44, qualified: true, reason: "qualified" }], costBasis: "time-token-proxy", costComparable: true, ts: 3 },
    { type: "examiner-evaluated", nodeId: "examiner", provider: "glm", model: "glm-5.3", effort: "high", rubricSha256: "c".repeat(64), passThreshold: 0.8, assessment, ts: 4 },
    { type: "node-end", nodeId: "examiner", status: "ok", usage: { inputTokens: 10, outputTokens: 3 }, durationMs: 5 },
  ];
  const notices = deriveRunView(graph(), events, "running").timeline.filter((item) => item.kind === "notice");
  assert.ok(notices.some((item) => item.kind === "notice" && /Frozen model fit/.test(item.title) && /monetary cost unknown/.test(item.detail ?? "")));
  assert.ok(notices.some((item) => item.kind === "notice" && /verify examiner/.test(item.title) && /qualified/.test(item.detail ?? "")));
  assert.ok(notices.some((item) => item.kind === "notice" && /Rubric assessment → pass/.test(item.title) && /88%/.test(item.title)));
  const projection = deriveRuntimeGraphProjection("task", graph(), events);
  assert.equal(projection.nodes.examiner?.provider, "glm");
  assert.equal(projection.nodes.examiner?.verdict, "pass");
  assert.ok(projection.path.some((item) => item.kind === "examiner-evaluated" && /88%/.test(item.detail ?? "")));
});
