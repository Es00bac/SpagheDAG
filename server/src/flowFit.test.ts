import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { TaskProfile } from "./capabilities.js";
import { DurableStore } from "./durableStore.js";
import { rankFlowsForTask } from "./flowFit.js";
import { saveGraphRevision } from "./flowSteward.js";
import { projectKeyFor } from "./learning.js";
import { deleteGraph, installDurableStoreForTests } from "./store.js";
import { TEMPLATES } from "./templates.js";
import type { Graph, RunOutcome, RunRecord } from "./types.js";

const DAY = 24 * 60 * 60 * 1_000;

function run(id: string, graph: Graph, outcome: RunOutcome, endedAt: number): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt: "Refactor the TypeScript service into smaller modules with tests",
    status: "ok",
    outcome,
    events: [],
    finalOutput: "done",
    totalUsage: { inputTokens: 10, outputTokens: 10 },
    startedAt: endedAt - 100,
    endedAt,
  };
}

test("flow-fit weights outcomes and recent evidence more heavily", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-fit-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const oldDelivered = TEMPLATES.find((item) => item.id === "balanced-production")!;
    const recentDelivered = TEMPLATES.find((item) => item.id === "budget-grind")!;
    const recentFailed = TEMPLATES.find((item) => item.id === "max-quality")!;
    const now = 200 * DAY;
    for (let index = 0; index < 6; index += 1) {
      store.saveRun(run(`old-${index}`, oldDelivered, "delivered", now - 84 * DAY));
      store.saveRun(run(`recent-${index}`, recentDelivered, "delivered", now - index * 1_000));
      store.saveRun(run(`failed-${index}`, recentFailed, "needs_operator", now - index * 1_000));
    }
    const result = rankFlowsForTask({ prompt: "Refactor the TypeScript service into smaller modules with tests", at: now });
    const scores = new Map(result.ranked.map((item) => [item.graphId, item.score]));
    assert.ok(scores.get(recentDelivered.id)! > scores.get(oldDelivered.id)!, "21-day decay should reduce old evidence");
    assert.ok(scores.get(recentDelivered.id)! > scores.get(recentFailed.id)!, "delivered outcomes should outrank needs-operator outcomes");
    assert.equal(result.recommended?.graphId, recentDelivered.id);
    assert.match(result.recommended?.evidence ?? "", /delivered/);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("flow-fit uses metadata under thin evidence and offers genesis below the floor", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-fit-metadata-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const metadata = rankFlowsForTask({ prompt: "Review the architecture for security boundaries" });
    assert.equal(metadata.offerDesigner, false);
    assert.equal(metadata.recommended?.metadataMatch, true);
    assert.equal(metadata.recommended?.confidence, 0.08);

    const unmatched: TaskProfile = {
      kind: "multimodal",
      primaryCategory: "frontend-ui",
      categories: ["frontend-ui"],
      complexity: 2,
      needsBrowser: false,
      needsVision: false,
      longHorizon: false,
      parallelBeneficial: false,
      highRisk: false,
      signals: [],
    };
    const genesis = rankFlowsForTask({ prompt: "layout", promptProfile: unmatched });
    assert.equal(genesis.recommended, undefined);
    assert.equal(genesis.offerDesigner, true);
    assert.ok(genesis.ranked.every((item) => item.score < genesis.floor));

    const writingGenesis = rankFlowsForTask({ prompt: "Draft the opening chapter of a historical novel" });
    assert.equal(writingGenesis.profile.primaryCategory, "writing");
    assert.equal(writingGenesis.recommended, undefined);
    assert.equal(writingGenesis.offerDesigner, true);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("flow-fit keeps project flows and their evidence inside the selected project", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-fit-scope-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const projectA = `project-a-${randomUUID().slice(0, 8)}`;
  const projectB = `project-b-${randomUUID().slice(0, 8)}`;
  const graphAId = `flow-a-${randomUUID().slice(0, 8)}`;
  const graphBId = `flow-b-${randomUUID().slice(0, 8)}`;
  try {
    const record = (id: string, root: string) => ({
      id, name: id, root, trust: "trusted" as const, trustedAt: 1, isolation: "shared" as const,
      color: "#123456", pinned: false, archived: false, createdAt: 1, updatedAt: 1, lastOpenedAt: 1,
    });
    store.saveProject(record(projectA, path.join(directory, "a")));
    store.saveProject(record(projectB, path.join(directory, "b")));
    const base = TEMPLATES.find((item) => item.id === "balanced-production")!;
    const graphA: Graph = { ...structuredClone(base), id: graphAId, name: "A refactor flow", builtin: false, projectId: projectA, evolutionStatus: "active" };
    const graphB: Graph = { ...structuredClone(base), id: graphBId, name: "B refactor flow", builtin: false, projectId: projectB, evolutionStatus: "active" };
    saveGraphRevision({ graph: graphA, authoredBy: { kind: "operator" } });
    saveGraphRevision({ graph: graphB, authoredBy: { kind: "operator" } });
    for (let index = 0; index < 5; index += 1) {
      store.saveRun({
        ...run(`scoped-${index}`, graphA, "delivered", Date.now() - index * 1_000),
        learningProjectKey: projectKeyFor(path.join(directory, "a")),
      });
    }
    const result = rankFlowsForTask({ prompt: "Refactor the TypeScript service", projectId: projectA, projectKey: path.join(directory, "a") });
    assert.ok(result.ranked.some((item) => item.graphId === graphAId));
    assert.ok(!result.ranked.some((item) => item.graphId === graphBId));
    assert.equal(result.recommended?.graphId, graphAId);
    assert.equal(result.recommended?.scope, "project");
  } finally {
    deleteGraph(graphAId);
    deleteGraph(graphBId);
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
