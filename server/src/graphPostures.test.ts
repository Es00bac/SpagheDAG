import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { applyTaskPermissionMode, startRun } from "./engine.js";
import { applyGraphPosture, validateGraphPostures } from "./graphPostures.js";
import { TEMPLATES } from "./templates.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, GraphNode } from "./types.js";

function postureGraph(postures: unknown, nodes: string[] = ["work"]): Graph {
  return {
    id: "posture-fixture",
    name: "Posture fixture",
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      ...nodes.map((id) => ({ id, type: "model" as const, label: id, config: {}, position: { x: 0, y: 0 } }) satisfies GraphNode),
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "e1", from: "in", to: "work", kind: "success", channel: "control", dataType: "control" },
      { id: "e2", from: "work", to: "out", kind: "success", channel: "control", dataType: "control" },
    ],
    ...(postures ? { postures: postures as Graph["postures"] } : {}),
  };
}

test("posture validation rejects duplicate ids, unknown nodes, disallowed keys, and oversized sets", () => {
  const duplicate = postureGraph([
    { id: "swift", label: "Swift", patches: [{ nodeId: "work", config: { timeoutSec: 900 } }] },
    { id: "swift", label: "Swift again", patches: [] },
  ]);
  assert.ok(validateGraphPostures(duplicate).some((problem) => /duplicate posture id/.test(problem)));

  const unknownNode = postureGraph([
    { id: "swift", label: "Swift", patches: [{ nodeId: "ghost", config: { timeoutSec: 900 } }] },
  ]);
  assert.ok(validateGraphPostures(unknownNode).some((problem) => /unknown node "ghost"/.test(problem)));

  for (const key of ["provider", "model", "permissionPolicy", "runtime", "sessionMode"]) {
    const disallowed = postureGraph([
      { id: "swift", label: "Swift", patches: [{ nodeId: "work", config: { [key]: "value" } }] },
    ]);
    assert.ok(
      validateGraphPostures(disallowed).some((problem) => /disallowed key/.test(problem)),
      `patching ${key} must be rejected`,
    );
  }

  const oversized = postureGraph(
    Array.from({ length: 9 }, (_, index) => ({
      id: `posture-${index}`,
      label: `Posture ${index}`,
      patches: [],
    })),
  );
  assert.ok(validateGraphPostures(oversized).some((problem) => /at most 8 postures/.test(problem)));

  assert.deepEqual(validateGraphPostures(postureGraph(undefined)), []);
  const valid = postureGraph([
    { id: "swift", label: "Swift", description: "Fast.", patches: [{ nodeId: "work", config: { timeoutSec: 900, "modelExperiment.minValue": 0.8, "loop.maxIterations": 2 } }] },
  ]);
  assert.deepEqual(validateGraphPostures(valid), []);
});

test("builtin template postures satisfy the validator", () => {
  for (const template of TEMPLATES) {
    const problems = validateGraphPostures(template);
    assert.deepEqual(problems, [], `${template.id} postures must validate cleanly`);
  }
  const whiffletree = TEMPLATES.find((template) => template.id === "adaptive-whiffletree")!;
  assert.deepEqual(
    whiffletree.postures?.map((posture) => posture.id),
    ["swift", "standard", "deep", "exhaustive"],
  );
  const balanced = TEMPLATES.find((template) => template.id === "balanced-production")!;
  assert.deepEqual(
    balanced.postures?.map((posture) => posture.id),
    ["swift", "standard", "deep"],
  );
  const direct = TEMPLATES.find((template) => template.id === "direct")!;
  assert.equal(direct.postures, undefined);
});

test("applyGraphPosture merges nested keys deterministically without mutating the input", () => {
  const balanced = TEMPLATES.find((template) => template.id === "balanced-production")!;
  const frozen = structuredClone(balanced);
  const patched = applyGraphPosture(balanced, "deep");
  const experiment = patched.nodes.find((node) => node.id === "experiment")!;
  const work = patched.nodes.find((node) => node.id === "work")!;
  assert.equal(experiment.config.modelExperiment?.maxCandidates, 3);
  assert.equal(experiment.config.modelExperiment?.minValue, 0.55);
  assert.equal(experiment.config.modelExperiment?.mode, "auto", "nested merge must preserve sibling keys");
  assert.equal(experiment.config.modelExperiment?.stage, "execute");
  assert.equal(work.config.maxParallel, 3);
  assert.equal(work.config.independentReview, true, "unmentioned keys keep the graph's own values");
  assert.deepEqual(balanced, frozen, "the source graph is never mutated");
  assert.deepEqual(applyGraphPosture(balanced, "deep"), patched, "application is deterministic");
  const standard = applyGraphPosture(balanced, "standard");
  assert.deepEqual(standard, balanced, "standard is the shipped graph");

  const whiffletree = TEMPLATES.find((template) => template.id === "adaptive-whiffletree")!;
  const exhaustive = applyGraphPosture(whiffletree, "exhaustive");
  assert.equal(exhaustive.nodes.find((node) => node.id === "synthesis")?.config.synthesisJudge?.passThreshold, 0.86);
  assert.equal(exhaustive.nodes.find((node) => node.id === "synthesis")?.config.permissionPolicy, "deny", "postures never touch permission policy");
  assert.equal(exhaustive.nodes.find((node) => node.id === "review-loop")?.config.loop?.maxIterations, 5);
  assert.equal(exhaustive.nodes.find((node) => node.id === "review-loop")?.config.loop?.maxElapsedMs, 5_400_000, "nested merge preserves loop siblings");
  assert.throws(() => applyGraphPosture(balanced, "phantom"), /unknown posture "phantom"/);
});

test("task permission modes apply to lane nodes only and never escalate pinned judges", () => {
  const deliberation = TEMPLATES.find((template) => template.id === "parallel-deliberation")!;
  const full = applyTaskPermissionMode(deliberation, "full");
  assert.equal(full.nodes.find((node) => node.id === "work")?.config.permissionPolicy, "allow");
  assert.equal(full.nodes.find((node) => node.id === "fallback")?.config.permissionPolicy, "allow");
  assert.equal(
    full.nodes.find((node) => node.id === "judge")?.config.permissionPolicy,
    "deny",
    "a template-pinned deny synthesis judge is never escalated",
  );
  const plan = applyTaskPermissionMode(deliberation, "plan");
  assert.equal(plan.nodes.find((node) => node.id === "work")?.config.permissionPolicy, "deny");
  assert.equal(plan.nodes.find((node) => node.id === "judge")?.config.permissionPolicy, "deny");
  const auto = applyTaskPermissionMode(deliberation, "auto");
  assert.equal(auto.nodes.find((node) => node.id === "work")?.config.permissionPolicy, "auto");
  assert.notEqual(auto.nodes.find((node) => node.id === "work")?.config.permissionPolicy, "allow", "auto never maps to allow");
  assert.deepEqual(deliberation.nodes.find((node) => node.id === "work")?.config, TEMPLATES
    .find((template) => template.id === "parallel-deliberation")!
    .nodes.find((node) => node.id === "work")?.config, "input graph is never mutated");
});

test("startRun records the requested permission mode and posture id as provenance", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mode-admission-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  providerScheduler.clear("claude");
  const balanced = TEMPLATES.find((template) => template.id === "balanced-production")!;
  try {
    acpRuntime.runTurn = async () => ({
      status: "ok",
      text: "done",
      usage: { inputTokens: 1, outputTokens: 1 },
      usageKnown: { inputTokens: true, outputTokens: true },
    });
    // Admission composes exactly what POST /api/runs composes: the posture is
    // applied first, then the permission mode rewrites lane nodes.
    const graph = applyTaskPermissionMode(applyGraphPosture(balanced, "deep"), "full");
    const record = startRun({
      taskId,
      graph,
      graphId: balanced.id,
      prompt: "Ship the patch",
      cwd: directory,
      permissionMode: "full",
      postureId: "deep",
    });
    assert.equal(record.permissionMode, "full");
    assert.equal(record.postureId, "deep");
    const frozen = record.graph;
    assert.equal(frozen.nodes.find((node) => node.id === "work")?.config.permissionPolicy, "allow");
    assert.equal(frozen.nodes.find((node) => node.id === "work")?.config.maxWaves, 3, "posture knobs are frozen into the task graph");
    for (let attempt = 0; attempt < 2_000; attempt += 1) {
      if (store.getRun(taskId)?.status === "ok") break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    const settled = store.getRun(taskId);
    assert.ok(settled);
    assert.equal(settled.status, "ok");
    assert.equal(settled.permissionMode, "full");
    assert.equal(settled.postureId, "deep");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
