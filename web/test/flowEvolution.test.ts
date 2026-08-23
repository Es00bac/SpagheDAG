import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyFlowProposal, saveGraph } from "../src/api";
import { FlowEvolutionPanel, FlowRevisionTimeline } from "../src/components/FlowEvolutionPanel";
import { MissionView } from "../src/components/MissionView";
import { ComposerModeRow, FlowRecommendationSlot, shouldOfferFlowRecommendation } from "../src/components/TaskOutcomeCards";
import type { FlowRevision, Graph, RankedFlowFit } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const graph: Graph = {
  id: "project-writing",
  name: "Project Writing",
  projectId: "project-1",
  preset: {
    intent: "balanced",
    summary: "Writing stages",
    recommendedFor: "Project writing",
    cost: "moderate",
    latency: "moderate",
    learning: "selective",
    stages: ["Draft"],
    stageNodeIds: [["work"]],
  },
  nodes: [{ id: "work", type: "adaptive", label: "Draft with evidence", config: { maxWaves: 2 }, position: { x: 0, y: 0 } }],
  edges: [],
};

const recommendation: RankedFlowFit = {
  graphId: graph.id,
  name: graph.name,
  scope: "project",
  projectId: "project-1",
  score: 0.81,
  confidence: 0.72,
  interval: { low: 0.61, high: 0.91 },
  samples: 9,
  delivered: 8,
  advisory: 1,
  needsOperator: 0,
  evidence: "8/9 delivered writing tasks here",
  metadataMatch: true,
};

test("recommendation slot renders evidence and manual selection permanently suppresses draft ranking", () => {
  const markup = renderToStaticMarkup(React.createElement(FlowRecommendationSlot, {
    recommendation,
    offerDesigner: false,
    onAccept: () => undefined,
    onDesign: () => undefined,
  }));
  assert.match(markup, /Recommended: Project Writing/);
  assert.match(markup, /8\/9 delivered writing tasks here/);
  assert.match(markup, /Use this flow/);
  assert.equal(shouldOfferFlowRecommendation({ prompt: "Draft the opening chapter", manualChoice: false, hasTask: false }), true);
  assert.equal(shouldOfferFlowRecommendation({ prompt: "Draft the opening chapter", manualChoice: true, hasTask: false }), false);
  assert.equal(shouldOfferFlowRecommendation({ prompt: "Draft the opening chapter", manualChoice: false, hasTask: true }), false);

  const lowConfidence = renderToStaticMarkup(React.createElement(FlowRecommendationSlot, {
    offerDesigner: true,
    canDesign: true,
    onAccept: () => undefined,
    onDesign: () => undefined,
  }));
  assert.match(lowConfidence, /Design a flow for this task/);
});

test("composer groups project, global, and builtin flows in scope order", () => {
  const markup = renderToStaticMarkup(React.createElement(ComposerModeRow, {
    flows: [
      { id: "builtin", name: "Builtin flow", scope: "builtin" },
      { id: "global", name: "Global flow", scope: "global" },
      { id: "project", name: "Project flow", scope: "project" },
    ],
    selectedFlowId: "project",
    onSelectFlow: () => undefined,
    postures: [],
    selectedPostureId: "",
    onSelectPosture: () => undefined,
    permissionMode: "ask",
    onPermissionChange: () => undefined,
  }));
  const project = markup.indexOf("This project");
  const global = markup.indexOf("Global");
  const builtin = markup.indexOf("Builtin");
  assert.ok(project >= 0 && project < global && global < builtin);
});

test("revision timeline exposes provenance, evidence, subsequent outcomes, and rollback", () => {
  const revisions: FlowRevision[] = [
    {
      revisionId: "flowrev_latest",
      graphId: graph.id,
      scope: "project",
      projectId: "project-1",
      authoredBy: { kind: "steward", taskId: "12345678-aaaa" },
      reason: "Five delivery outcomes justified a bounded timeout increase.",
      evidenceDigest: "e".repeat(64),
      patchSummary: "1 admitted knob patch",
      graphSha256: "a".repeat(64),
      graph,
      createdAt: Date.UTC(2026, 7, 22),
      subsequent: { runs: 4, deliveredRate: 0.75, beforeRuns: 4, beforeDeliveredRate: 0.5 },
    },
    {
      revisionId: "flowrev_initial",
      graphId: graph.id,
      scope: "project",
      projectId: "project-1",
      authoredBy: { kind: "operator" },
      patchSummary: "created 3 nodes",
      graphSha256: "b".repeat(64),
      graph,
      createdAt: Date.UTC(2026, 7, 1),
    },
    {
      revisionId: "flowrev_builtin",
      graphId: graph.id,
      scope: "global",
      authoredBy: { kind: "deploy" },
      reason: "builtin updated in release",
      patchSummary: "release boundary",
      graphSha256: "c".repeat(64),
      graph,
      createdAt: Date.UTC(2026, 6, 1),
    },
  ];
  const markup = renderToStaticMarkup(React.createElement(FlowRevisionTimeline, { revisions, onRollback: () => undefined }));
  assert.match(markup, /Flow Steward · task 12345678/);
  assert.match(markup, /4 subsequent runs · 50% → 75% delivered/);
  assert.match(markup, /evidence eeeeeeeeeeee…/);
  assert.match(markup, /Built-in release/);
  assert.match(markup, /Roll back to this revision/);
});

test("mission cards reuse compact knob-diff chips for pending tuning proposals", () => {
  const markup = renderToStaticMarkup(React.createElement(MissionView, {
    graph,
    pendingKnobPatches: [{ nodeId: "work", config: { maxWaves: 3, independentReview: true } }],
  }));
  assert.match(markup, /Pending tuning changes/);
  assert.match(markup, /maxWaves → 3/);
  assert.match(markup, /independentReview → true/);
});

test("proposal Apply and manual Save both dispatch one host-owned POST mutation", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method?: string; body?: BodyInit | null }> = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body });
    const payload = String(input).includes("flow-proposals")
      ? { proposal: {}, revision: {}, graph }
      : graph;
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await applyFlowProposal("flowprop_123");
    await saveGraph(graph);
    assert.deepEqual(calls.map((call) => [call.url, call.method]), [
      ["/api/flow-proposals/flowprop_123/apply", "POST"],
      ["/api/graphs", "POST"],
    ]);
    assert.equal(calls[0]?.body, undefined, "proposal graph payload stays server-side and is re-admitted there");
    assert.equal(JSON.parse(String(calls[1]?.body)).id, graph.id);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Compile-time prop contract: the full panel accepts the same graph/launch callbacks used by GraphEditor.
void FlowEvolutionPanel;
