import assert from "node:assert/strict";
import test from "node:test";
import { parseSynthesisJudgeResponse, selectClassificationEdge } from "./engine.js";
import { compileDurableStructuredSchedulerPlan } from "./runtimeJournal.js";
import {
  getRoutingPorts,
  isRoutingModelResultValue,
  isRoutingSynthesisValue,
  validateRoutingGraph,
} from "./routingLanguage.js";
import type {
  Graph,
  GraphEdge,
  GraphNode,
  NodeType,
  RoutingModelResultValue,
  RoutingSynthesisValue,
} from "./types.js";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const RESULT_ID_A = `modelresult_${"a".repeat(64)}`;
const RESULT_ID_B = `modelresult_${"b".repeat(64)}`;
const BATCH_ID = `modelbatch_${"c".repeat(64)}`;

function modelResult(overrides: Partial<RoutingModelResultValue> = {}): RoutingModelResultValue {
  return {
    protocol: "spaghedag.model-result",
    version: 1,
    resultId: RESULT_ID_A,
    batchId: BATCH_ID,
    sourceItemId: "candidate-1",
    provider: "claude",
    model: "sonnet",
    status: "ok",
    output: "the result body",
    outputTruncated: false,
    usage: { inputTokens: 10, outputTokens: 20 },
    durationMs: 100,
    ...overrides,
  };
}

function synthesisValue(overrides: Partial<RoutingSynthesisValue> = {}): RoutingSynthesisValue {
  const resultA = modelResult({ resultId: RESULT_ID_A, sourceItemId: "candidate-a" });
  const resultB = modelResult({ resultId: RESULT_ID_B, sourceItemId: "candidate-b", provider: "codex", model: "codex-x" });
  return {
    protocol: "spaghedag.synthesis",
    version: 1,
    synthesisId: `synthesis_${"d".repeat(64)}`,
    text: "A synthesized, attributed result.",
    assessment: {
      protocol: "spaghedag.assessment",
      version: 1,
      assessmentId: `assessment_${"e".repeat(64)}`,
      verdict: "pass",
      score: 0.9,
      reason: "Both sources agree on the fix.",
      evidence: [
        { evidenceId: resultA.resultId, kind: "assessment", summary: "claude/sonnet ok result" },
        { evidenceId: resultB.resultId, kind: "assessment", summary: "codex/codex-x ok result" },
      ],
    },
    sourceResultIds: [resultA.resultId, resultB.resultId],
    contributions: [
      { resultId: resultA.resultId, summary: "Supplied the root cause." },
      { resultId: resultB.resultId, summary: "Supplied the regression test." },
    ],
    judge: { provider: "claude", model: "opus", effort: "high" },
    rubricSha256: "f".repeat(64),
    ...overrides,
  };
}

function baseNode(id: string, type: NodeType, config: GraphNode["config"] = {}): GraphNode {
  return { id, type, label: id, config, position: { x: 0, y: 0 } };
}

function controlEdge(id: string, from: string, to: string, sourceHandle?: string, targetHandle?: string): GraphEdge {
  return {
    id,
    from,
    to,
    kind: "success",
    channel: "control",
    ...(sourceHandle ? { sourceHandle } : {}),
    ...(targetHandle ? { targetHandle } : {}),
  };
}

function dataEdge(
  id: string,
  from: string,
  sourceHandle: string,
  to: string,
  targetHandle: string,
  dataType: GraphEdge["dataType"],
): GraphEdge {
  return { id, from, to, kind: "success", channel: "data", sourceHandle, targetHandle, dataType };
}

test("classification routes are closed over visible labels and explicit unknown", () => {
  const routes: GraphEdge[] = [
    { ...controlEdge("bug", "classify", "bug", "bug-fix"), label: "bug-fix" },
    { ...controlEdge("feature", "classify", "feature", "feature"), label: "feature" },
    { ...controlEdge("unknown", "classify", "unknown", "unknown"), label: "unknown" },
  ];
  assert.equal(selectClassificationEdge(["bug-fix", "feature"], routes, "bug-fix")?.id, "bug");
  assert.equal(selectClassificationEdge(["bug-fix", "feature"], routes, "This is a feature request")?.id, "feature");
  assert.equal(selectClassificationEdge(["bug-fix", "feature"], routes, "invented-route")?.id, "unknown");
  assert.equal(selectClassificationEdge(["bug-fix", "feature"], routes.slice(0, 2), "invented-route"), undefined);
});

// ---------------------------------------------------------------------------
// Exact ports
// ---------------------------------------------------------------------------

test("model-map exposes exact typed ports", () => {
  const node = baseNode("map", "model-map");
  assert.deepEqual(getRoutingPorts(node), [
    { id: null, direction: "input", channel: "control", dataType: "control", label: "in" },
    { id: "subject", direction: "input", channel: "data", dataType: "any", label: "work subject", required: true, maxConnections: 1 },
    {
      id: "candidates",
      direction: "input",
      channel: "data",
      dataType: { kind: "list", item: "model-candidate" },
      label: "candidate models",
      required: true,
      maxConnections: 1,
    },
    { id: "complete", direction: "output", channel: "control", dataType: "control", label: "all lanes completed" },
    { id: "partial", direction: "output", channel: "control", dataType: "control", label: "some lanes completed" },
    { id: "failed", direction: "output", channel: "control", dataType: "control", label: "no lane completed" },
    {
      id: "results",
      direction: "output",
      channel: "data",
      dataType: { kind: "list", item: "model-result" },
      label: "model results",
    },
    { id: "successfulCount", direction: "output", channel: "data", dataType: "number", label: "successful lanes" },
    { id: "failedCount", direction: "output", channel: "data", dataType: "number", label: "failed lanes" },
  ]);
});

test("synthesis-judge exposes exact typed ports", () => {
  const node = baseNode("judge", "synthesis-judge");
  assert.deepEqual(getRoutingPorts(node), [
    { id: null, direction: "input", channel: "control", dataType: "control", label: "in" },
    {
      id: "subject",
      direction: "input",
      channel: "data",
      dataType: { kind: "list", item: "model-result" },
      label: "model results",
      required: true,
      maxConnections: 1,
    },
    { id: "modelFit", direction: "input", channel: "data", dataType: "model-fit", label: "judge model fit", required: false, maxConnections: 1 },
    {
      id: "candidates",
      direction: "input",
      channel: "data",
      dataType: { kind: "list", item: "model-candidate" },
      label: "judge candidates",
      required: false,
      maxConnections: 1,
    },
    { id: "evaluated", direction: "output", channel: "control", dataType: "control", label: "synthesis ready" },
    { id: "synthesis", direction: "output", channel: "data", dataType: "synthesis", label: "synthesis" },
    { id: "text", direction: "output", channel: "data", dataType: "text", label: "synthesized text" },
    { id: "assessment", direction: "output", channel: "data", dataType: "assessment", label: "assessment" },
    {
      id: "workItems",
      direction: "output",
      channel: "data",
      dataType: { kind: "list", item: "text" },
      label: "decomposed work items",
    },
    { id: "selectedModel", direction: "output", channel: "data", dataType: "model-candidate", label: "selected judge" },
  ]);
});

test("list-slice exposes an explicit, typed bounded range", () => {
  const node = baseNode("take", "list-slice", { listSlice: { itemType: "model-candidate", start: 0, count: 2 } });
  assert.deepEqual(getRoutingPorts(node), [
    { id: "list", direction: "input", channel: "data", dataType: { kind: "list", item: "model-candidate" }, label: "list", required: true, maxConnections: 1 },
    { id: "start", direction: "input", channel: "data", dataType: "number", label: "start index", required: false, maxConnections: 1 },
    { id: "count", direction: "input", channel: "data", dataType: "number", label: "maximum items", required: false, maxConnections: 1 },
    { id: "list", direction: "output", channel: "data", dataType: { kind: "list", item: "model-candidate" }, label: "selected range" },
    { id: "length", direction: "output", channel: "data", dataType: "number", label: "selected length" },
    { id: "sourceLength", direction: "output", channel: "data", dataType: "number", label: "source length" },
    { id: "hasMore", direction: "output", channel: "data", dataType: "boolean", label: "more after range" },
  ]);
});

test("list-slice requires an explicit safe 1-256 item bound", () => {
  for (const count of [0, 257, 1.5, Number.POSITIVE_INFINITY]) {
    const graph = pureControlGraph();
    graph.nodes.push(baseNode("take", "list-slice", { listSlice: { itemType: "model-candidate", start: 0, count } }));
    assert.ok(validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "data-collection-config" && diagnostic.nodeId === "take"));
  }
});

test("model allowlists reject malformed provider and model values at runtime", () => {
  const cases: GraphNode[] = [
    baseNode("fit", "model-fit", { modelFit: { allowedProviders: ["not-a-provider" as never] } }),
    baseNode("examiner", "rubric-examiner", {
      rubricExaminer: {
        selection: "least-cost-qualified",
        stage: "judge",
        rubric: "Judge the result.",
        passThreshold: 0.8,
        unknownPolicy: "route-unknown",
        allowedModels: [42 as never],
      },
    }),
    baseNode("synthesis", "synthesis-judge", {
      synthesisJudge: {
        selection: "least-cost-qualified",
        rubric: "Judge the synthesis.",
        instruction: "Synthesize the results.",
        passThreshold: 0.8,
        unknownPolicy: "route-unknown",
        allowedProviders: ["glm", "glm"],
      },
    }),
  ];
  for (const candidate of cases) {
    const graph = pureControlGraph();
    graph.nodes.push(candidate);
    assert.ok(
      validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "data-collection-config" && diagnostic.nodeId === candidate.id),
      `${candidate.type} must reject its malformed allowlist`,
    );
  }
});

// ---------------------------------------------------------------------------
// Graph validation: modelMap.maxCandidates 1..16, maxParallel 1..4
// ---------------------------------------------------------------------------

function modelMapGraph(modelMap: NonNullable<GraphNode["config"]["modelMap"]>): Graph {
  return {
    id: "model-map-graph",
    name: "model map",
    languageVersion: 2,
    nodes: [
      baseNode("in", "input"),
      baseNode("subject", "literal", { literalType: "text", literalValue: "task" }),
      baseNode("candidates", "typed-list", {
        typedList: { itemType: "model-candidate", items: [{ id: "c1", value: { provider: "claude", model: "sonnet" } }] },
      }),
      baseNode("map", "model-map", { modelMap }),
      baseNode("complete", "output"),
      baseNode("partial", "output"),
      baseNode("failed", "output"),
    ],
    edges: [
      controlEdge("e1", "in", "map"),
      controlEdge("e2", "map", "complete", "complete"),
      controlEdge("e3", "map", "partial", "partial"),
      controlEdge("e4", "map", "failed", "failed"),
      dataEdge("d1", "subject", "value", "map", "subject", "text"),
      dataEdge("d2", "candidates", "list", "map", "candidates", { kind: "list", item: "model-candidate" }),
    ],
  };
}

test("model-map accepts every bounded maxCandidates from 1 to 16", () => {
  for (let maxCandidates = 1; maxCandidates <= 16; maxCandidates += 1) {
    const graph = modelMapGraph({ stage: "propose", maxCandidates, maxParallel: 2, failurePolicy: "allow-partial" });
    const errors = validateRoutingGraph(graph).filter((diagnostic) => diagnostic.severity === "error");
    assert.deepEqual(errors, [], `maxCandidates ${maxCandidates} must be accepted`);
  }
});

test("model-map accepts every bounded maxParallel from 1 to 4", () => {
  for (let maxParallel = 1; maxParallel <= 4; maxParallel += 1) {
    const graph = modelMapGraph({ stage: "judge", maxCandidates: 8, maxParallel, failurePolicy: "require-all" });
    const errors = validateRoutingGraph(graph).filter((diagnostic) => diagnostic.severity === "error");
    assert.deepEqual(errors, [], `maxParallel ${maxParallel} must be accepted`);
  }
});

test("model-map rejects maxCandidates and maxParallel outside their bounds", () => {
  for (const maxCandidates of [0, 17, 1.5, Number.POSITIVE_INFINITY]) {
    const graph = modelMapGraph({ stage: "plan", maxCandidates, maxParallel: 1, failurePolicy: "allow-partial" });
    assert.ok(
      validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "data-collection-config" && diagnostic.nodeId === "map"),
      `maxCandidates ${maxCandidates} must be rejected`,
    );
  }
  for (const maxParallel of [0, 5, 2.5, Number.POSITIVE_INFINITY]) {
    const graph = modelMapGraph({ stage: "plan", maxCandidates: 4, maxParallel, failurePolicy: "allow-partial" });
    assert.ok(
      validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "data-collection-config" && diagnostic.nodeId === "map"),
      `maxParallel ${maxParallel} must be rejected`,
    );
  }
});

// ---------------------------------------------------------------------------
// isRoutingModelResultValue / isRoutingSynthesisValue
// ---------------------------------------------------------------------------

test("isRoutingModelResultValue accepts the canonical shape and rejects tampered variants", () => {
  const canonical = modelResult();
  assert.equal(isRoutingModelResultValue(canonical), true);

  // extra fields
  assert.equal(isRoutingModelResultValue({ ...canonical, cost: 0.01 }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, usage: { ...canonical.usage, price: 0 } }), false);

  // malformed identities
  assert.equal(isRoutingModelResultValue({ ...canonical, resultId: "modelresult_not-hex" }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, resultId: `modelresult_${"a".repeat(63)}` }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, batchId: `modelresult_${"a".repeat(64)}` }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, provider: "unknown-provider" }), false);

  // oversized values
  assert.equal(isRoutingModelResultValue({ ...canonical, model: "m".repeat(257) }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, output: "x".repeat(128 * 1024 + 1) }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, sourceItemId: "s".repeat(513) }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, error: "e".repeat(4_001) }), false);
  assert.equal(isRoutingModelResultValue({ ...canonical, effort: "e".repeat(81) }), false);
});

test("isRoutingSynthesisValue accepts the canonical shape and rejects tampered variants", () => {
  const canonical = synthesisValue();
  assert.equal(isRoutingSynthesisValue(canonical), true);

  // extra fields
  assert.equal(isRoutingSynthesisValue({ ...canonical, confidence: 0.5 }), false);

  // malformed identities
  assert.equal(isRoutingSynthesisValue({ ...canonical, synthesisId: "synthesis_not-hex" }), false);
  assert.equal(isRoutingSynthesisValue({ ...canonical, rubricSha256: "not-hex" }), false);
  assert.equal(
    isRoutingSynthesisValue({ ...canonical, sourceResultIds: [...canonical.sourceResultIds, "modelresult_not-supplied"] }),
    false,
  );

  // duplicate contribution attribution
  assert.equal(
    isRoutingSynthesisValue({ ...canonical, contributions: [canonical.contributions[0], canonical.contributions[0]] }),
    false,
  );

  // missing contribution attribution
  assert.equal(isRoutingSynthesisValue({ ...canonical, contributions: [canonical.contributions[0]] }), false);

  // mismatched evidence: fewer evidence entries than sources
  assert.equal(
    isRoutingSynthesisValue({
      ...canonical,
      assessment: { ...canonical.assessment, evidence: [canonical.assessment.evidence[0]] },
    }),
    false,
  );

  // mismatched evidence: evidence citing a result outside the declared sources
  assert.equal(
    isRoutingSynthesisValue({
      ...canonical,
      assessment: {
        ...canonical.assessment,
        evidence: [canonical.assessment.evidence[0], { evidenceId: `modelresult_${"9".repeat(64)}`, kind: "assessment", summary: "ghost" }],
      },
    }),
    false,
  );

  // oversized values
  assert.equal(isRoutingSynthesisValue({ ...canonical, text: "x".repeat(256 * 1024 + 1) }), false);
  assert.equal(
    isRoutingSynthesisValue({
      ...canonical,
      contributions: [canonical.contributions[0], { ...canonical.contributions[1], summary: "y".repeat(2_001) }],
    }),
    false,
  );
});

// ---------------------------------------------------------------------------
// parseSynthesisJudgeResponse
// ---------------------------------------------------------------------------

const RESULTS: RoutingModelResultValue[] = [
  modelResult({ resultId: RESULT_ID_A, sourceItemId: "candidate-a" }),
  modelResult({ resultId: RESULT_ID_B, sourceItemId: "candidate-b", provider: "codex", model: "codex-x" }),
];

const baseSynthesisOptions = {
  nodeId: "judge",
  passThreshold: 0.8,
  results: RESULTS,
  provider: "claude" as const,
  model: "opus",
  rubric: "Prefer the result that resolves the regression with a passing test.",
};

function synthesisEnvelope(body: Record<string, unknown>): string {
  return `<synthesis>${JSON.stringify(body)}</synthesis>`;
}

test("parseSynthesisJudgeResponse accepts one exact threshold-consistent envelope", () => {
  const response = synthesisEnvelope({
    text: "Combine the root-cause fix with the regression test.",
    verdict: "pass",
    score: 0.9,
    reason: "Both sources agree and together satisfy the rubric.",
    sourceResultIds: [RESULT_ID_A, RESULT_ID_B],
    contributions: [
      { resultId: RESULT_ID_A, summary: "Supplied the root cause." },
      { resultId: RESULT_ID_B, summary: "Supplied the regression test." },
    ],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.synthesis.assessment.verdict, "pass");
  assert.equal(parsed.synthesis.assessment.score, 0.9);
  assert.deepEqual(parsed.synthesis.sourceResultIds, [RESULT_ID_A, RESULT_ID_B]);
  assert.equal(isRoutingSynthesisValue(parsed.synthesis), true);
});

test("parseSynthesisJudgeResponse rejects prose that is not exactly one envelope", () => {
  const validBody = synthesisEnvelope({
    text: "ok",
    verdict: "unknown",
    reason: "unsure",
    sourceResultIds: [RESULT_ID_A],
    contributions: [{ resultId: RESULT_ID_A, summary: "x" }],
  });
  for (const response of ["I believe this passes.", `${validBody} trailing prose`, `prefix ${validBody}`]) {
    assert.equal(parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response }).ok, false);
  }
});

test("parseSynthesisJudgeResponse rejects unsupported fields", () => {
  const response = synthesisEnvelope({
    text: "ok",
    verdict: "unknown",
    reason: "unsure",
    sourceResultIds: [RESULT_ID_A],
    contributions: [{ resultId: RESULT_ID_A, summary: "x" }],
    confidence: 0.5,
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.reason, /unsupported fields/);
});

test("parseSynthesisJudgeResponse rejects invented result IDs", () => {
  const ghost = `modelresult_${"9".repeat(64)}`;
  const response = synthesisEnvelope({
    text: "ok",
    verdict: "unknown",
    reason: "unsure",
    sourceResultIds: [ghost],
    contributions: [{ resultId: ghost, summary: "x" }],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.reason, /was not supplied to this activation/);
});

test("parseSynthesisJudgeResponse rejects duplicate contributions", () => {
  const response = synthesisEnvelope({
    text: "ok",
    verdict: "unknown",
    reason: "unsure",
    sourceResultIds: [RESULT_ID_A, RESULT_ID_B],
    contributions: [
      { resultId: RESULT_ID_A, summary: "first" },
      { resultId: RESULT_ID_A, summary: "duplicate" },
    ],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.reason, /duplicate contribution identities/);
});

test("parseSynthesisJudgeResponse rejects incomplete attribution", () => {
  const response = synthesisEnvelope({
    text: "ok",
    verdict: "unknown",
    reason: "unsure",
    sourceResultIds: [RESULT_ID_A, RESULT_ID_B],
    contributions: [{ resultId: RESULT_ID_A, summary: "only one" }],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.reason, /one contribution for every selected source/);
});

test("parseSynthesisJudgeResponse rejects a contradictory verdict and score", () => {
  const response = synthesisEnvelope({
    text: "ok",
    verdict: "fail",
    score: 0.95,
    reason: "Contradiction: the score clears the pass threshold but the verdict says fail.",
    sourceResultIds: [RESULT_ID_A],
    contributions: [{ resultId: RESULT_ID_A, summary: "x" }],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.reason, /contradicts the configured 0\.8 threshold/);
});

// ---------------------------------------------------------------------------
// compileDurableStructuredSchedulerPlan: model-map / synthesis-judge are
// effectful and must never be treated as an observational-only recovery
// frontier alongside pure-host control nodes.
// ---------------------------------------------------------------------------

function pureControlGraph(): Graph {
  return {
    id: "pure-control",
    name: "pure control",
    languageVersion: 2,
    limits: { maxControlSteps: 50, maxLoopDepth: 2 },
    nodes: [baseNode("in", "input"), baseNode("mid", "merge"), baseNode("out", "output")],
    edges: [controlEdge("e1", "in", "mid"), controlEdge("e2", "mid", "out")],
  };
}

test("compileDurableStructuredSchedulerPlan rejects model-map as an effectful, uncaptured recovery frontier", () => {
  const graph = pureControlGraph();
  graph.nodes = graph.nodes.map((item) => (item.id === "mid" ? { ...item, type: "model-map" as const } : item));
  assert.deepEqual(compileDurableStructuredSchedulerPlan(graph), {
    mode: "unsupported",
    reason: "structured_effect_frontier_not_captured:model-map",
  });
});

test("compileDurableStructuredSchedulerPlan rejects synthesis-judge as an effectful, uncaptured recovery frontier", () => {
  const graph = pureControlGraph();
  graph.nodes = graph.nodes.map((item) => (item.id === "mid" ? { ...item, type: "synthesis-judge" as const } : item));
  assert.deepEqual(compileDurableStructuredSchedulerPlan(graph), {
    mode: "unsupported",
    reason: "structured_effect_frontier_not_captured:synthesis-judge",
  });
});

test("compileDurableStructuredSchedulerPlan still accepts the pure-host control graph unchanged", () => {
  const plan = compileDurableStructuredSchedulerPlan(pureControlGraph());
  assert.equal(plan.mode, "structured-control-v1");
  if (plan.mode !== "structured-control-v1") return;
  assert.equal(plan.recoveryClass, "pure-host");
});

// ---------------------------------------------------------------------------
// Synthesis judge rubric v2: objective completion and operator decisions
// ---------------------------------------------------------------------------

test("parseSynthesisJudgeResponse carries objective completion and operator decisions onto the assessment", () => {
  const response = synthesisEnvelope({
    text: "Advisory plan only.",
    verdict: "pass",
    score: 0.9,
    reason: "High-quality synthesis.",
    objective: "artifact",
    completion: "advisory",
    operatorDecisions: [
      { id: "license-choice", title: "Pick the license", detail: "Choose between CC-BY-4.0 and the internal default." },
      { id: "publish-window", title: "Approve the publish window", detail: "Confirm the release date before publishing." },
    ],
    sourceResultIds: [RESULT_ID_A, RESULT_ID_B],
    contributions: [
      { resultId: RESULT_ID_A, summary: "Root cause." },
      { resultId: RESULT_ID_B, summary: "Verification." },
    ],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.synthesis.assessment.objective, "artifact");
  assert.equal(parsed.synthesis.assessment.completion, "advisory");
  assert.deepEqual(
    parsed.synthesis.assessment.operatorDecisions?.map((decision) => decision.id),
    ["license-choice", "publish-window"],
  );
  assert.equal(isRoutingSynthesisValue(parsed.synthesis), true);
});

test("parseSynthesisJudgeResponse stays fail-closed when the judge omits the v2 fields", () => {
  const response = synthesisEnvelope({
    text: "ok",
    verdict: "unknown",
    reason: "unsure",
    sourceResultIds: [RESULT_ID_A],
    contributions: [{ resultId: RESULT_ID_A, summary: "x" }],
  });
  const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.synthesis.assessment.objective, undefined);
  assert.equal(parsed.synthesis.assessment.completion, undefined);
  assert.equal(parsed.synthesis.assessment.operatorDecisions, undefined);
  assert.equal(isRoutingSynthesisValue(parsed.synthesis), true);
});

test("parseSynthesisJudgeResponse rejects malformed v2 fields instead of guessing", () => {
  for (const body of [
    { objective: "side-effect" },
    { completion: "partial" },
    { operatorDecisions: "none" },
    { operatorDecisions: [{ id: "x" }] },
    { operatorDecisions: [
      { id: "dup", title: "First", detail: "One." },
      { id: "dup", title: "Second", detail: "Two." },
    ] },
  ]) {
    const response = synthesisEnvelope({
      text: "ok",
      verdict: "unknown",
      reason: "unsure",
      sourceResultIds: [RESULT_ID_A],
      contributions: [{ resultId: RESULT_ID_A, summary: "x" }],
      ...body,
    });
    const parsed = parseSynthesisJudgeResponse({ ...baseSynthesisOptions, response });
    assert.equal(parsed.ok, false, `expected rejection for ${JSON.stringify(body)}`);
  }
});
