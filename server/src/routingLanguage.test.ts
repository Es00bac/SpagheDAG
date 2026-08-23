import assert from "node:assert/strict";
import test from "node:test";
import { TEMPLATES } from "./templates.js";
import {
  analyzeLegacyMergeConvergence,
  inferOutputDataType,
  isRoutingModelResultValue,
  isRoutingSynthesisValue,
  validateGraphConnection,
  validateRoutingGraph,
} from "./routingLanguage.js";
import type { Graph, GraphEdge, RoutingModelResultValue, RoutingSynthesisValue } from "./types.js";

test("every built-in workflow is described and compiles", () => {
  assert.ok(TEMPLATES.length >= 7);
  for (const graph of TEMPLATES) {
    assert.ok(graph.preset, `${graph.name} needs operator-facing policy metadata`);
    assert.ok(graph.preset.summary.length >= 40, `${graph.name} needs a useful summary`);
    assert.ok(graph.preset.recommendedFor.length >= 40, `${graph.name} needs selection guidance`);
    assert.ok(graph.preset.stages.length >= 2, `${graph.name} needs a stage preview`);
    if (graph.preset.stageNodeIds) {
      assert.equal(graph.preset.stageNodeIds.length, graph.preset.stages.length, `${graph.name} focus groups must parallel its stages`);
      const knownNodeIds = new Set(graph.nodes.map((node) => node.id));
      for (const [index, ids] of graph.preset.stageNodeIds.entries()) {
        assert.ok(ids.length > 0, `${graph.name} stage ${index + 1} needs a visible focus target`);
        assert.equal(new Set(ids).size, ids.length, `${graph.name} stage ${index + 1} focus IDs must be unique`);
        assert.ok(ids.every((id) => knownNodeIds.has(id)), `${graph.name} stage ${index + 1} must focus real graph nodes`);
      }
    }
    assert.deepEqual(
      validateRoutingGraph(graph).filter((diagnostic) => diagnostic.severity === "error"),
      [],
      `${graph.name} must compile`,
    );
  }
});

test("reusable profile mounts and Fan-out concurrency are explicit compile-time contracts", () => {
  const reference = {
    profileId: `agent_${"a".repeat(64)}`,
    revisionId: `apr_${"b".repeat(64)}`,
    definitionDigest: "c".repeat(64),
  };
  const graph: Graph = {
    id: "profile-fanout-contract",
    name: "Profile and Fan-out contract",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "model",
        type: "model",
        label: "Model",
        config: { provider: "codex", model: "gpt-5.6-sol", agentProfile: reference },
        position: { x: 100, y: 0 },
      },
      {
        id: "fanout",
        type: "fanout",
        label: "Fan-out",
        config: { maxParallel: 4, fanoutFailurePolicy: "fail_fast" },
        position: { x: 200, y: 0 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 300, y: 0 } },
    ],
    edges: [
      { id: "model", from: "input", to: "model", kind: "success" },
      { id: "fanout", from: "model", to: "fanout", kind: "success" },
      { id: "output", from: "fanout", to: "output", kind: "success" },
    ],
  };
  assert.equal(validateRoutingGraph(graph).some((item) => item.code === "agent-profile-reference-invalid"), false);
  assert.equal(validateRoutingGraph(graph).some((item) => item.code === "fanout-policy-required"), false);

  const hiddenMount = structuredClone(graph);
  hiddenMount.nodes.find((node) => node.id === "fanout")!.config.agentProfile = reference;
  assert.ok(validateRoutingGraph(hiddenMount).some((item) => item.code === "agent-profile-reference-invalid"));

  const unbounded = structuredClone(graph);
  delete unbounded.nodes.find((node) => node.id === "fanout")!.config.maxParallel;
  assert.ok(validateRoutingGraph(unbounded).some((item) => item.code === "fanout-policy-required"));
  const excessive = structuredClone(graph);
  excessive.nodes.find((node) => node.id === "fanout")!.config.maxParallel = 17;
  assert.ok(validateRoutingGraph(excessive).some((item) => item.code === "fanout-policy-required"));
});

test("built-in presets implement materially different routing policies", () => {
  const byId = (id: string): Graph => {
    const graph = TEMPLATES.find((candidate) => candidate.id === id);
    assert.ok(graph, `missing ${id}`);
    return graph;
  };

  const whiffletree = byId("adaptive-whiffletree");
  assert.equal(whiffletree.languageVersion, 2);
  assert.equal(whiffletree.nodes.filter((node) => node.type === "loop-region").length, 3);
  assert.equal(whiffletree.nodes.filter((node) => node.type === "loop-state").length, 2);
  assert.equal(whiffletree.nodes.some((node) => node.type === "model-fit"), true);
  assert.equal(whiffletree.nodes.some((node) => node.type === "model-map"), true);
  assert.equal(whiffletree.nodes.some((node) => node.type === "synthesis-judge"), true);
  assert.equal(whiffletree.nodes.some((node) => node.type === "rubric-examiner"), true);
  assert.equal(whiffletree.edges.some((candidate) => candidate.channel === "data" && candidate.to === "work-state" && candidate.targetHandle === "next"), true);
  assert.deepEqual(whiffletree.preset?.stageNodeIds?.[3], ["proposal-map", "map-failed"]);
  assert.ok(whiffletree.preset?.stageNodeIds?.[5]?.includes("review-examiner"));
  assert.deepEqual(whiffletree.preset?.stageNodeIds?.[6], ["accept-review", "repeat-review", "unresolved-review"]);

  const longHorizon = byId("adaptive-long-horizon");
  assert.equal(longHorizon.nodes.some((node) => node.type === "provider-state"), false);
  assert.deepEqual(
    longHorizon.nodes.filter((node) => node.type === "adaptive").map((node) => node.config.strategy).sort(),
    ["balanced", "quality"],
  );

  const balanced = byId("balanced-production");
  assert.equal(balanced.nodes.filter((node) => node.type === "adaptive").length, 1);
  assert.equal(balanced.nodes.find((node) => node.type === "model-experiment")?.config.modelExperiment?.mode, "auto");

  const deliberation = byId("parallel-deliberation");
  assert.equal(deliberation.nodes.find((node) => node.type === "model-map")?.config.modelMap?.maxCandidates, 3);
  assert.equal(deliberation.nodes.find((node) => node.type === "list-slice")?.config.listSlice?.count, 3);
  assert.equal(deliberation.nodes.some((node) => node.type === "synthesis-judge"), true);
  assert.equal(deliberation.nodes.some((node) => node.type === "verdict-router"), true);

  const confidence = byId("max-quality");
  assert.deepEqual(
    confidence.nodes.filter((node) => node.type === "model-experiment").map((node) => node.config.modelExperiment?.stage).sort(),
    ["plan", "verify"],
  );
  assert.equal(confidence.nodes.find((node) => node.type === "reflection")?.config.reflection?.cadence, "always");

  const throughput = byId("budget-grind");
  assert.ok(throughput.nodes.filter((node) => node.type === "adaptive").every((node) =>
    node.config.strategy === "throughput" && node.config.maxParallel === 1,
  ));
  assert.equal(throughput.nodes.some((node) => node.type === "model-experiment"), false);

  const resilience = byId("claude-down");
  assert.equal(resilience.nodes.some((node) => node.type === "model" || node.type === "review"), false);
  assert.ok(resilience.nodes.filter((node) => node.type === "adaptive").every((node) => node.config.maxWaves === 3));

  const direct = byId("direct");
  assert.equal(direct.nodes.filter((node) => node.type === "model").length, 1);
  assert.equal(direct.nodes.some((node) => node.type === "adaptive" || node.type === "reflection"), false);

  const signatures = TEMPLATES.map((graph) => JSON.stringify({
    nodes: graph.nodes.map((node) => ({ type: node.type, config: node.config })),
    edges: graph.edges.map((edge) => ({ from: edge.from, to: edge.to, channel: edge.channel, handle: edge.sourceHandle })),
  }));
  assert.equal(new Set(signatures).size, TEMPLATES.length);
});

test("typed connections reject incompatible ports", () => {
  const graph: Graph = {
    id: "types",
    name: "types",
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "value", type: "literal", label: "Text", config: { literalType: "text", literalValue: "yes" }, position: { x: 0, y: 0 } },
      { id: "branch", type: "branch", label: "Branch", config: {}, position: { x: 0, y: 0 } },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [],
  };
  const edge: GraphEdge = {
    id: "bad",
    from: "value",
    sourceHandle: "value",
    to: "branch",
    targetHandle: "condition",
    kind: "success",
    channel: "data",
  };
  const result = validateGraphConnection(graph, edge);
  assert.equal(result.valid, false);
  assert.match(result.reason ?? "", /text cannot connect to boolean/);
});

test("monitor ports preserve their incoming type", () => {
  const graph: Graph = {
    id: "monitor",
    name: "monitor",
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "value", type: "literal", label: "Threshold", config: { literalType: "number", literalValue: 4 }, position: { x: 0, y: 0 } },
      { id: "monitor", type: "monitor", label: "Inspect", config: {}, position: { x: 0, y: 0 } },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "data", from: "value", sourceHandle: "value", to: "monitor", targetHandle: "value", kind: "success", channel: "data", dataType: "number" },
      { id: "control", from: "in", to: "out", kind: "success", channel: "control", dataType: "control" },
    ],
  };
  assert.equal(inferOutputDataType(graph, "monitor", "value"), "number");
});

test("list-slice preserves its connected list item type", () => {
  const graph: Graph = {
    id: "slice",
    name: "slice",
    nodes: [
      { id: "list", type: "typed-list", label: "Candidates", config: { typedList: { itemType: "model-candidate", items: [] } }, position: { x: 0, y: 0 } },
      { id: "slice", type: "list-slice", label: "Take two", config: { listSlice: { itemType: "model-candidate", start: 0, count: 2 } }, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "data", from: "list", sourceHandle: "list", to: "slice", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "model-candidate" } },
    ],
  };
  assert.deepEqual(inferOutputDataType(graph, "slice", "list"), { kind: "list", item: "model-candidate" });
});

test("loop-state is the only explicit typed feedback boundary and enforces lexical scope", () => {
  const graph: Graph = {
    id: "loop-state-feedback",
    name: "Visible loop-carried text",
    languageVersion: 2,
    limits: { maxControlSteps: 40, maxLoopDepth: 2 },
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "initial", type: "literal", label: "Initial", config: { literalType: "text", literalValue: "seed" }, position: { x: 0, y: 80 } },
      { id: "loop", type: "loop-region", label: "Loop", config: { loop: { maxIterations: 2, entries: [{ id: "start", label: "Start" }], exits: [{ id: "done", label: "Done", kind: "complete" }, { id: "exhausted", label: "Exhausted", kind: "exhausted" }], exhaustedExitId: "exhausted" } }, position: { x: 240, y: 0 }, size: { width: 480, height: 360 } },
      { id: "state", type: "loop-state", label: "Carried value", parentLoopId: "loop", config: { loopState: { valueType: "text", maxBytes: 4096 } }, position: { x: 320, y: 100 } },
      { id: "break", type: "loop-break", label: "Finish", parentLoopId: "loop", config: {}, position: { x: 520, y: 200 } },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 800, y: 0 } },
    ],
    edges: [
      { id: "enter", from: "in", to: "loop", targetHandle: "enter:start", kind: "success", channel: "control", dataType: "control" },
      { id: "body", from: "loop", sourceHandle: "body:start", to: "break", kind: "success", channel: "control", dataType: "control" },
      { id: "break", from: "break", sourceHandle: "break", to: "loop", targetHandle: "exit:done", kind: "success", channel: "control", dataType: "control" },
      { id: "done", from: "loop", sourceHandle: "exit:done", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "exhausted", from: "loop", sourceHandle: "exit:exhausted", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "initial-state", from: "initial", sourceHandle: "value", to: "state", targetHandle: "initial", kind: "success", channel: "data", dataType: "text" },
      { id: "feedback", from: "state", sourceHandle: "current", to: "state", targetHandle: "next", kind: "success", channel: "data", dataType: "text" },
    ],
  };
  assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);

  const outside = structuredClone(graph);
  delete outside.nodes.find((item) => item.id === "state")!.parentLoopId;
  assert.ok(validateRoutingGraph(outside).some((item) => item.code === "loop-state-scope"));

  const badInitial = structuredClone(graph);
  badInitial.nodes.find((item) => item.id === "initial")!.parentLoopId = "loop";
  assert.ok(validateRoutingGraph(badInitial).some((item) => item.code === "loop-state-initial-scope"));

  const badNext = structuredClone(graph);
  badNext.nodes.push({ id: "external-next", type: "literal", label: "External next", config: { literalType: "text", literalValue: "next" }, position: { x: 0, y: 160 } });
  badNext.edges = badNext.edges.filter((item) => item.id !== "feedback");
  badNext.edges.push({ id: "bad-next", from: "external-next", sourceHandle: "value", to: "state", targetHandle: "next", kind: "success", channel: "data", dataType: "text" });
  assert.ok(validateRoutingGraph(badNext).some((item) => item.code === "loop-state-next-scope"));

  const hiddenCycle = structuredClone(graph);
  hiddenCycle.nodes.push(
    { id: "cycle-a", type: "monitor", label: "Cycle A", parentLoopId: "loop", config: {}, position: { x: 350, y: 260 } },
    { id: "cycle-b", type: "monitor", label: "Cycle B", parentLoopId: "loop", config: {}, position: { x: 500, y: 260 } },
  );
  hiddenCycle.edges.push(
    { id: "cycle-a-b", from: "cycle-a", sourceHandle: "value", to: "cycle-b", targetHandle: "value", kind: "success", channel: "data", dataType: "text" },
    { id: "cycle-b-a", from: "cycle-b", sourceHandle: "value", to: "cycle-a", targetHandle: "value", kind: "success", channel: "data", dataType: "text" },
  );
  assert.ok(validateRoutingGraph(hiddenCycle).some((item) => item.code === "data-cycle"));
});

test("compiler reports missing required data inputs", () => {
  const graph: Graph = {
    id: "missing",
    name: "missing",
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "branch", type: "branch", label: "Decision", config: {}, position: { x: 0, y: 0 } },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "one", from: "in", to: "branch", kind: "success", channel: "control" },
      { id: "two", from: "branch", sourceHandle: "true", to: "out", kind: "success", channel: "control" },
    ],
  };
  assert.ok(validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "required-port" && diagnostic.nodeId === "branch"));
});

test("compiler rejects malformed graph-local extension mounts before task admission", () => {
  const graph: Graph = {
    id: "bad-extensions",
    name: "bad extensions",
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "model",
        type: "model",
        label: "Model",
        config: {
          provider: "codex",
          model: "test",
          extensionIds: ["not-a-stable-id"],
          extensionArgs: { orphan: "value" },
          implicitExtensions: "sometimes",
        } as unknown as Graph["nodes"][number]["config"],
        position: { x: 0, y: 0 },
      },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "one", from: "in", to: "model", kind: "success" },
      { id: "two", from: "model", to: "out", kind: "success" },
    ],
  };
  const codes = new Set(validateRoutingGraph(graph).map((diagnostic) => diagnostic.code));
  assert.ok(codes.has("extension-selection"));
  assert.ok(codes.has("extension-arguments"));
  assert.ok(codes.has("extension-implicit-policy"));
});

test("model-bearing examination requires visible subject and model-fit evidence", () => {
  const graph: Graph = {
    id: "examiner",
    name: "examiner",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "subject", type: "literal", label: "Subject", config: { literalType: "text", literalValue: "implementation" }, position: { x: 0, y: 0 } },
      { id: "fit", type: "model-fit", label: "Contextual model fit", config: { modelFit: { scope: "both", stage: "verify" } }, position: { x: 0, y: 0 } },
      {
        id: "examiner",
        type: "rubric-examiner",
        label: "Verify result",
        config: {
          runtime: "acp",
          rubricExaminer: {
            selection: "least-cost-qualified",
            stage: "verify",
            rubric: "The implementation must satisfy the requested behavior and its tests.",
            passThreshold: 0.8,
            unknownPolicy: "route-unknown",
            minConfidence: 0.1,
          },
        },
        position: { x: 0, y: 0 },
      },
      { id: "router", type: "verdict-router", label: "Assessment route", config: {}, position: { x: 0, y: 0 } },
      { id: "pass", type: "output", label: "Pass", config: {}, position: { x: 0, y: 0 } },
      { id: "fail", type: "output", label: "Fail", config: {}, position: { x: 0, y: 0 } },
      { id: "unknown", type: "output", label: "Unknown", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "control-1", from: "in", to: "examiner", kind: "success", channel: "control" },
      { id: "control-2", from: "examiner", sourceHandle: "evaluated", to: "router", kind: "success", channel: "control" },
      { id: "pass", from: "router", sourceHandle: "pass", to: "pass", kind: "success", channel: "control" },
      { id: "fail", from: "router", sourceHandle: "fail", to: "fail", kind: "success", channel: "control" },
      { id: "unknown", from: "router", sourceHandle: "unknown", to: "unknown", kind: "success", channel: "control" },
      { id: "subject", from: "subject", sourceHandle: "value", to: "examiner", targetHandle: "subject", kind: "success", channel: "data", dataType: "text" },
      { id: "fit", from: "fit", sourceHandle: "snapshot", to: "examiner", targetHandle: "modelFit", kind: "success", channel: "data", dataType: "model-fit" },
      { id: "assessment", from: "examiner", sourceHandle: "assessment", to: "router", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
    ],
  };
  assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);

  const hiddenMemory = { ...graph, edges: graph.edges.filter((edge) => edge.id !== "fit") };
  assert.ok(validateRoutingGraph(hiddenMemory).some((item) => item.code === "examiner-model-fit"));

  const mismatchedStage = structuredClone(graph);
  mismatchedStage.nodes.find((node) => node.id === "fit")!.config.modelFit!.stage = "plan";
  assert.ok(validateRoutingGraph(mismatchedStage).some((item) => item.code === "examiner-model-fit-stage"));
});

test("model-map values and synthesis attribution fail closed", () => {
  const result: RoutingModelResultValue = {
    protocol: "spaghedag.model-result",
    version: 1,
    resultId: `modelresult_${"1".repeat(64)}`,
    batchId: `modelbatch_${"2".repeat(64)}`,
    sourceItemId: "candidate-1",
    provider: "kimi",
    model: "kimi-code/k3-256k",
    effort: "high",
    status: "ok",
    output: "bounded result",
    outputTruncated: false,
    usage: { inputTokens: 10, outputTokens: 20 },
    durationMs: 30,
  };
  assert.equal(isRoutingModelResultValue(result), true);
  assert.equal(isRoutingModelResultValue({ ...result, hidden: true }), false);
  assert.equal(isRoutingModelResultValue({ ...result, usage: { ...result.usage, price: 0 } }), false);
  assert.equal(isRoutingModelResultValue({ ...result, model: "x".repeat(257) }), false);

  const synthesis: RoutingSynthesisValue = {
    protocol: "spaghedag.synthesis",
    version: 1,
    synthesisId: `synthesis_${"3".repeat(64)}`,
    text: "A third, attributed result.",
    assessment: {
      protocol: "spaghedag.assessment",
      version: 1,
      assessmentId: `assessment_${"4".repeat(64)}`,
      verdict: "pass",
      score: 0.9,
      reason: "The selected evidence satisfies the visible rubric.",
      evidence: [{ evidenceId: result.resultId, kind: "assessment", summary: "Kimi result" }],
    },
    sourceResultIds: [result.resultId],
    contributions: [{ resultId: result.resultId, summary: "Supplied the implementation detail." }],
    judge: { provider: "claude", model: "sonnet", effort: "high" },
    rubricSha256: "5".repeat(64),
  };
  assert.equal(isRoutingSynthesisValue(synthesis), true);
  assert.equal(isRoutingSynthesisValue({ ...synthesis, hidden: true }), false);
  assert.equal(isRoutingSynthesisValue({
    ...synthesis,
    contributions: [synthesis.contributions[0], synthesis.contributions[0]],
  }), false);
  assert.equal(isRoutingSynthesisValue({
    ...synthesis,
    assessment: { ...synthesis.assessment, evidence: [{ ...synthesis.assessment.evidence[0], summary: "" }] },
  }), false);

  const explicitUnknown: RoutingSynthesisValue = {
    ...synthesis,
    text: "No validated synthesis was produced.",
    assessment: {
      ...synthesis.assessment,
      verdict: "unknown",
      score: undefined,
      reason: "The judge response was malformed.",
      evidence: [],
    },
    sourceResultIds: [],
    contributions: [],
  };
  assert.equal(isRoutingSynthesisValue(explicitUnknown), true);
  assert.equal(isRoutingSynthesisValue({
    ...explicitUnknown,
    assessment: { ...explicitUnknown.assessment, verdict: "pass", score: 0.9 },
  }), false);
});

test("MCP mounts are accepted only on provider-dispatch nodes and explicit selection is nonempty", () => {
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  const providerTypes = [
    "classify", "model", "review", "adaptive", "model-experiment",
    "model-map", "reflection", "rubric-examiner", "synthesis-judge",
  ] as const;

  for (const type of providerTypes) {
    const graph: Graph = {
      id: `mcp-${type}`,
      name: `MCP ${type}`,
      nodes: [
        { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
        {
          id: "lane",
          type,
          label: "Provider lane",
          config: { mcpServers: { mode: "none", serverIds: [] } },
          position: { x: 0, y: 100 },
        },
        { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
      ],
      edges: [],
    };
    const diagnostics = validateRoutingGraph(graph);
    assert.equal(diagnostics.some((item) => item.code === "mcp-node-type"), false, type);
    assert.equal(diagnostics.some((item) => item.code === "mcp-selection"), false, type);
  }

  const inert: Graph = {
    id: "mcp-inert",
    name: "MCP inert",
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "list",
        type: "typed-list",
        label: "Inert list",
        config: { mcpServers: { mode: "none", serverIds: [] } },
        position: { x: 0, y: 100 },
      },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [],
  };
  assert.ok(validateRoutingGraph(inert).some((item) => item.code === "mcp-node-type" && item.nodeId === "list"));

  const explicitEmpty = structuredClone(inert);
  explicitEmpty.nodes[1] = {
    id: "lane",
    type: "model",
    label: "Agent",
    config: {
      provider: "codex",
      model: "gpt-5.6-sol",
      runtime: "acp",
      mcpServers: { mode: "explicit", serverIds: [] },
    },
    position: { x: 0, y: 100 },
  };
  assert.ok(validateRoutingGraph(explicitEmpty).some((item) => item.code === "mcp-selection" && item.nodeId === "lane"));

  const explicit = structuredClone(explicitEmpty);
  explicit.nodes[1]!.config.mcpServers = { mode: "explicit", serverIds: [serverId] };
  assert.equal(validateRoutingGraph(explicit).some((item) => item.code === "mcp-selection"), false);

  const legacy = structuredClone(explicit);
  legacy.nodes[1]!.config.runtime = "legacy";
  assert.ok(validateRoutingGraph(legacy).some((item) => item.code === "mcp-runtime" && item.nodeId === "lane"));

  const legacyInherit = structuredClone(legacy);
  legacyInherit.nodes[1]!.config.mcpServers = { mode: "inherit", serverIds: [] };
  assert.equal(
    validateRoutingGraph(legacyInherit).some((item) => item.code === "mcp-runtime"),
    false,
    "compiler cannot call an inherited set nonempty; task admission validates the frozen effective set",
  );
});

test("compiler rejects ambiguous ordinary control outputs but preserves named routers and Fan-out", () => {
  const baseNode = (id: string, type: Graph["nodes"][number]["type"], config: Graph["nodes"][number]["config"] = type === "fanout"
    ? { maxParallel: 2, fanoutFailurePolicy: "collect_all" }
    : {}): Graph["nodes"][number] => ({
    id,
    type,
    label: id,
    config,
    position: { x: 0, y: 0 },
  });
  const ambiguous: Graph = {
    id: "ambiguous-control",
    name: "ambiguous control",
    nodes: [baseNode("in", "input"), baseNode("left", "output"), baseNode("right", "output")],
    edges: [
      { id: "left", from: "in", to: "left", kind: "success" },
      { id: "right", from: "in", to: "right", kind: "success" },
    ],
  };
  const diagnostic = validateRoutingGraph(ambiguous).find((item) => item.code === "ambiguous-control-output");
  assert.equal(diagnostic?.nodeId, "in");
  assert.deepEqual(diagnostic?.relatedEdgeIds, ["left", "right"]);

  const namedBranch: Graph = {
    id: "named-branch",
    name: "named branch",
    nodes: [
      baseNode("in", "input"),
      baseNode("truth", "literal", { literalType: "boolean", literalValue: true }),
      baseNode("branch", "branch"),
      baseNode("yes", "output"),
      baseNode("no", "output"),
    ],
    edges: [
      { id: "enter", from: "in", to: "branch", kind: "success" },
      { id: "yes", from: "branch", sourceHandle: "true", to: "yes", kind: "success" },
      { id: "no", from: "branch", sourceHandle: "false", to: "no", kind: "success" },
      { id: "truth", from: "truth", sourceHandle: "value", to: "branch", targetHandle: "condition", kind: "success", channel: "data" },
    ],
  };
  assert.equal(validateRoutingGraph(namedBranch).some((item) => item.code === "ambiguous-control-output"), false);

  const classify: Graph = {
    id: "named-classifier",
    name: "named classifier",
    nodes: [
      baseNode("in", "input"),
      baseNode("classify", "classify", {
        classes: ["simple", "complex"],
        classifierModel: { provider: "glm", model: "glm-5" },
      }),
      baseNode("simple", "output"),
      baseNode("complex", "output"),
    ],
    edges: [
      { id: "enter", from: "in", to: "classify", kind: "success" },
      { id: "simple", from: "classify", sourceHandle: "simple", label: "simple", to: "simple", kind: "success" },
      { id: "complex", from: "classify", sourceHandle: "complex", label: "complex", to: "complex", kind: "success" },
    ],
  };
  assert.equal(validateRoutingGraph(classify).some((item) => item.code === "ambiguous-control-output"), false);

  const convergentFanout: Graph = {
    id: "fanout-convergence",
    name: "fanout convergence",
    nodes: [
      baseNode("in", "input"),
      baseNode("fanout", "fanout"),
      baseNode("left", "memory-write"),
      baseNode("right", "memory-write"),
      baseNode("merge", "merge"),
      baseNode("out", "output"),
    ],
    edges: [
      { id: "enter", from: "in", to: "fanout", kind: "success" },
      { id: "fan-left", from: "fanout", to: "left", kind: "success" },
      { id: "fan-right", from: "fanout", to: "right", kind: "success" },
      { id: "left-merge", from: "left", to: "merge", kind: "success" },
      { id: "right-merge", from: "right", to: "merge", kind: "success" },
      { id: "finish", from: "merge", to: "out", kind: "success" },
    ],
  };
  const fanoutCodes = validateRoutingGraph(convergentFanout).map((item) => item.code);
  assert.equal(fanoutCodes.includes("ambiguous-control-output"), false);
  assert.equal(fanoutCodes.includes("merge-input-invalid"), false);
});

test("legacy compiler rejects Merge entries that cannot be proven as Fan-out convergence", () => {
  const node = (id: string, type: Graph["nodes"][number]["type"], config: Graph["nodes"][number]["config"] = type === "fanout"
    ? { maxParallel: 2, fanoutFailurePolicy: "collect_all" }
    : {}): Graph["nodes"][number] => ({
    id,
    type,
    label: id,
    config,
    position: { x: 0, y: 0 },
  });
  const cases: Array<{ name: string; nodes: Graph["nodes"]; edges: Graph["edges"]; edgeId: string }> = [
    {
      name: "ordinary",
      nodes: [node("in", "input"), node("merge", "merge"), node("out", "output")],
      edges: [
        { id: "bad-ordinary", from: "in", to: "merge", kind: "success" },
        { id: "finish", from: "merge", to: "out", kind: "success" },
      ],
      edgeId: "bad-ordinary",
    },
    {
      name: "direct-fanout",
      nodes: [node("in", "input"), node("fanout", "fanout"), node("merge", "merge"), node("out", "output")],
      edges: [
        { id: "enter", from: "in", to: "fanout", kind: "success" },
        { id: "bad-fanout", from: "fanout", to: "merge", kind: "success" },
        { id: "finish", from: "merge", to: "out", kind: "success" },
      ],
      edgeId: "bad-fanout",
    },
    {
      name: "router",
      nodes: [node("in", "input"), node("condition", "condition"), node("merge", "merge"), node("out", "output")],
      edges: [
        { id: "enter", from: "in", to: "condition", kind: "success" },
        { id: "bad-router", from: "condition", sourceHandle: "true", to: "merge", kind: "success" },
        { id: "false", from: "condition", sourceHandle: "false", to: "out", kind: "success" },
        { id: "finish", from: "merge", to: "out", kind: "success" },
      ],
      edgeId: "bad-router",
    },
    {
      name: "failover",
      nodes: [
        node("in", "input"),
        node("model", "model", { provider: "glm", model: "glm-5" }),
        node("merge", "merge"),
        node("out", "output"),
      ],
      edges: [
        { id: "enter", from: "in", to: "model", kind: "success" },
        { id: "bad-fail", from: "model", to: "merge", kind: "fail" },
        { id: "success", from: "model", to: "out", kind: "success" },
        { id: "finish", from: "merge", to: "out", kind: "success" },
      ],
      edgeId: "bad-fail",
    },
  ];
  for (const candidate of cases) {
    const graph: Graph = { id: candidate.name, name: candidate.name, nodes: candidate.nodes, edges: candidate.edges };
    const invalid = validateRoutingGraph(graph).find((item) => item.code === "merge-input-invalid" && item.edgeId === candidate.edgeId);
    assert.ok(invalid, candidate.name);
    assert.equal(invalid.nodeId, "merge", candidate.name);
  }
});

test("Merge proof rejects one-branch and unrelated fanouts while choosing the nearest nested owner", () => {
  const node = (id: string, type: Graph["nodes"][number]["type"]): Graph["nodes"][number] => ({
    id,
    type,
    label: id,
    config: type === "fanout" ? { maxParallel: 2, fanoutFailurePolicy: "collect_all" } : {},
    position: { x: 0, y: 0 },
  });
  const oneBranch: Graph = {
    id: "one-branch-merge",
    name: "one branch merge",
    nodes: [
      node("in", "input"), node("fan", "fanout"), node("route", "condition"),
      node("a", "memory-write"), node("b", "memory-write"), node("other", "output"),
      node("merge", "merge"), node("out", "output"),
    ],
    edges: [
      { id: "enter", from: "in", to: "fan", kind: "success" },
      { id: "one-branch", from: "fan", to: "route", kind: "success" },
      { id: "other-branch", from: "fan", to: "other", kind: "success" },
      { id: "route-a", from: "route", sourceHandle: "true", to: "a", kind: "success" },
      { id: "route-b", from: "route", sourceHandle: "false", to: "b", kind: "success" },
      { id: "a-merge", from: "a", to: "merge", kind: "success" },
      { id: "b-merge", from: "b", to: "merge", kind: "success" },
      { id: "finish", from: "merge", to: "out", kind: "success" },
    ],
  };
  assert.equal(analyzeLegacyMergeConvergence(oneBranch, "merge"), undefined);
  assert.ok(validateRoutingGraph(oneBranch).some((item) => item.code === "merge-input-invalid"));

  const unrelated: Graph = {
    id: "unrelated-fanouts",
    name: "unrelated fanouts",
    nodes: [
      node("in", "input"), node("route", "condition"),
      node("fan-a", "fanout"), node("a", "memory-write"), node("a-other", "output"),
      node("fan-b", "fanout"), node("b", "memory-write"), node("b-other", "output"),
      node("merge", "merge"), node("out", "output"),
    ],
    edges: [
      { id: "enter", from: "in", to: "route", kind: "success" },
      { id: "choose-a", from: "route", sourceHandle: "true", to: "fan-a", kind: "success" },
      { id: "choose-b", from: "route", sourceHandle: "false", to: "fan-b", kind: "success" },
      { id: "fan-a-work", from: "fan-a", to: "a", kind: "success" },
      { id: "fan-a-other", from: "fan-a", to: "a-other", kind: "success" },
      { id: "fan-b-work", from: "fan-b", to: "b", kind: "success" },
      { id: "fan-b-other", from: "fan-b", to: "b-other", kind: "success" },
      { id: "a-merge", from: "a", to: "merge", kind: "success" },
      { id: "b-merge", from: "b", to: "merge", kind: "success" },
      { id: "finish", from: "merge", to: "out", kind: "success" },
    ],
  };
  assert.equal(analyzeLegacyMergeConvergence(unrelated, "merge"), undefined);
  assert.ok(validateRoutingGraph(unrelated).some((item) => item.code === "merge-input-invalid"));

  const nested: Graph = {
    id: "nested-fanout-owners",
    name: "nested fanout owners",
    nodes: [
      node("in", "input"), node("outer", "fanout"), node("inner", "fanout"),
      node("inner-a", "memory-write"), node("inner-b", "memory-write"), node("inner-merge", "merge"),
      node("post-inner", "memory-write"), node("outer-b", "memory-write"), node("outer-merge", "merge"),
      node("out", "output"),
    ],
    edges: [
      { id: "enter", from: "in", to: "outer", kind: "success" },
      { id: "outer-a", from: "outer", to: "inner", kind: "success" },
      { id: "outer-b", from: "outer", to: "outer-b", kind: "success" },
      { id: "inner-a", from: "inner", to: "inner-a", kind: "success" },
      { id: "inner-b", from: "inner", to: "inner-b", kind: "success" },
      { id: "inner-a-merge", from: "inner-a", to: "inner-merge", kind: "success" },
      { id: "inner-b-merge", from: "inner-b", to: "inner-merge", kind: "success" },
      { id: "after-inner", from: "inner-merge", to: "post-inner", kind: "success" },
      { id: "post-inner-merge", from: "post-inner", to: "outer-merge", kind: "success" },
      { id: "outer-b-merge", from: "outer-b", to: "outer-merge", kind: "success" },
      { id: "finish", from: "outer-merge", to: "out", kind: "success" },
    ],
  };
  assert.deepEqual(analyzeLegacyMergeConvergence(nested, "inner-merge"), {
    mergeNodeId: "inner-merge",
    fanoutNodeId: "inner",
    sourceBranchEdgeIds: { "inner-a": "inner-a", "inner-b": "inner-b" },
  });
  assert.deepEqual(analyzeLegacyMergeConvergence(nested, "outer-merge"), {
    mergeNodeId: "outer-merge",
    fanoutNodeId: "outer",
    sourceBranchEdgeIds: { "post-inner": "outer-a", "outer-b": "outer-b" },
  });
  assert.deepEqual(validateRoutingGraph(nested).filter((item) => item.severity === "error"), []);
});

test("legacy compiler rejects every unstructured control cycle", () => {
  const node = (id: string, type: Graph["nodes"][number]["type"]): Graph["nodes"][number] => ({
    id,
    type,
    label: id,
    config: type === "model" ? { provider: "glm", model: "glm-5" } : {},
    position: { x: 0, y: 0 },
  });
  const graph: Graph = {
    id: "legacy-cycle",
    name: "legacy cycle",
    nodes: [node("in", "input"), node("a", "model"), node("b", "model"), node("out", "output")],
    edges: [
      { id: "enter", from: "in", to: "a", kind: "success" },
      { id: "a-b", from: "a", to: "b", kind: "success" },
      { id: "b-a", from: "b", to: "a", kind: "success" },
    ],
  };
  const diagnostic = validateRoutingGraph(graph).find((item) => item.code === "unstructured-control-cycle");
  assert.ok(diagnostic);
  assert.deepEqual(diagnostic.relatedNodeIds, ["a", "b"]);
  assert.deepEqual(diagnostic.relatedEdgeIds, ["a-b", "b-a"]);
});

test("language-v2 permits model control values into descendants but not out of their scope", () => {
  const node = (
    id: string,
    type: Graph["nodes"][number]["type"],
    parentLoopId?: string,
    config: Graph["nodes"][number]["config"] = {},
  ): Graph["nodes"][number] => ({
    id,
    type,
    label: id,
    config,
    position: { x: 0, y: 0 },
    ...(parentLoopId ? { parentLoopId } : {}),
  });
  const graph: Graph = {
    id: "model-loop-scope",
    name: "model loop scope",
    languageVersion: 2,
    nodes: [
      node("in", "input"),
      node("root-model", "model", undefined, { provider: "glm", model: "glm-5" }),
      node("loop", "loop-region", undefined, { loop: {
        maxIterations: 1,
        entries: [{ id: "start", label: "Start" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("inner-model", "model", "loop", { provider: "glm", model: "glm-5" }),
      node("break", "loop-break", "loop"),
      node("out", "output"),
    ],
    edges: [
      { id: "root", from: "in", to: "root-model", kind: "success" },
      { id: "enter", from: "root-model", to: "loop", targetHandle: "enter:start", kind: "success" },
      { id: "body", from: "loop", sourceHandle: "body:start", to: "inner-model", kind: "success" },
      { id: "inner-break", from: "inner-model", to: "break", kind: "success" },
      { id: "break", from: "break", sourceHandle: "break", to: "loop", targetHandle: "exit:done", kind: "success" },
      { id: "done", from: "loop", sourceHandle: "exit:done", to: "out", kind: "success" },
      { id: "exhausted", from: "loop", sourceHandle: "exit:exhausted", to: "out", kind: "success" },
      { id: "context", from: "root-model", sourceHandle: "result", to: "inner-model", targetHandle: "context", kind: "success", channel: "data" },
    ],
  };
  assert.equal(validateRoutingGraph(graph).some((item) => item.code === "loop-data-boundary"), false);

  const escaping = structuredClone(graph);
  escaping.edges.find((edge) => edge.id === "context")!.from = "inner-model";
  escaping.edges.find((edge) => edge.id === "context")!.to = "root-model";
  assert.ok(validateRoutingGraph(escaping).some((item) => item.code === "loop-data-boundary" && item.edgeId === "context"));
});

test("execute-stage model maps admit exactly one writing lane", () => {
  const withMap = (modelMap: { stage: "execute"; maxCandidates: number; maxParallel: number; failurePolicy: "require-all" }): Graph => ({
    id: "execute-map-contract",
    name: "Execute map contract",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "map", type: "model-map", label: "Map", config: { modelMap }, position: { x: 100, y: 0 } },
      { id: "out", type: "output", label: "Out", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "a", from: "input", to: "map", kind: "success" },
      { id: "b", from: "map", sourceHandle: "complete", to: "out", kind: "success" },
    ],
  });
  const wide = validateRoutingGraph(withMap({ stage: "execute", maxCandidates: 2, maxParallel: 2, failurePolicy: "require-all" }));
  assert.ok(wide.some((item) => item.message.includes("exactly one candidate and one lane")));
  const single = validateRoutingGraph(withMap({ stage: "execute", maxCandidates: 1, maxParallel: 1, failurePolicy: "require-all" }));
  assert.equal(single.some((item) => item.message.includes("exactly one candidate and one lane")), false);
});

test("facet routers expose delivery branches instead of pass/fail", () => {
  const withHandle = (sourceHandle: string): Graph => ({
    id: "facet-router-ports",
    name: "Facet router ports",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "route", type: "verdict-router", label: "Route", config: { verdictRouter: { facet: "completion" } }, position: { x: 100, y: 0 } },
      { id: "out", type: "output", label: "Out", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "a", from: "input", to: "route", kind: "success" },
      { id: "b", from: "route", sourceHandle, to: "out", kind: "success" },
    ],
  });
  assert.equal(
    validateRoutingGraph(withHandle("delivered")).some((item) => item.code === "invalid-connection" && item.edgeId === "b"),
    false,
  );
  assert.ok(validateRoutingGraph(withHandle("pass")).some((item) => item.code === "invalid-connection" && item.edgeId === "b"));
});
