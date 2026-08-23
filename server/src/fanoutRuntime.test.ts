import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { DATA_DIR, RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import { modelCompetence, recordModelObservation } from "./learning.js";
import { validateRoutingGraph } from "./routingLanguage.js";
import { installDurableStoreForTests, listModelObservations } from "./store.js";
import type { Graph, GraphNode } from "./types.js";

function node(id: string, type: GraphNode["type"]): GraphNode {
  return {
    id,
    type,
    label: id,
    config: type === "fanout" ? { maxParallel: 2, fanoutFailurePolicy: "collect_all" } : {},
    position: { x: 0, y: 0 },
  };
}

function nestedFanoutGraph(id: string): Graph {
  return {
    id,
    name: "Nested Fan-out convergence",
    nodes: [
      node("input", "input"), node("outer", "fanout"), node("inner", "fanout"),
      node("inner-a", "memory-write"), node("inner-b", "memory-write"), node("inner-merge", "merge"),
      node("post-inner", "memory-write"), node("outer-b", "memory-write"), node("outer-merge", "merge"),
      node("output", "output"),
    ],
    edges: [
      { id: "enter", from: "input", to: "outer", kind: "success" },
      { id: "outer-a", from: "outer", to: "inner", kind: "success" },
      { id: "outer-b", from: "outer", to: "outer-b", kind: "success" },
      { id: "inner-a", from: "inner", to: "inner-a", kind: "success" },
      { id: "inner-b", from: "inner", to: "inner-b", kind: "success" },
      { id: "inner-a-merge", from: "inner-a", to: "inner-merge", kind: "success" },
      { id: "inner-b-merge", from: "inner-b", to: "inner-merge", kind: "success" },
      { id: "after-inner", from: "inner-merge", to: "post-inner", kind: "success" },
      { id: "post-inner-merge", from: "post-inner", to: "outer-merge", kind: "success" },
      { id: "outer-b-merge", from: "outer-b", to: "outer-merge", kind: "success" },
      { id: "finish", from: "outer-merge", to: "output", kind: "success" },
    ],
  };
}

function learningFanoutGraph(id: string): Graph {
  const model = (nodeId: string): GraphNode => ({
    ...node(nodeId, "model"),
    config: {
      runtime: "acp",
      provider: "codex",
      model: "gpt-5.6-sol",
      permissionPolicy: "deny",
    },
  });
  return {
    id,
    name: "Stable learning identity across Fan-out worktrees",
    nodes: [
      node("input", "input"), model("parent-model"),
      { ...node("fanout", "fanout"), config: {
        workspaceIsolation: "git-worktree", maxParallel: 2, fanoutFailurePolicy: "collect_all",
      } },
      model("branch-a"), model("branch-b"), node("merge", "merge"), node("output", "output"),
    ],
    edges: [
      { id: "parent", from: "input", to: "parent-model", kind: "success" },
      { id: "fan", from: "parent-model", to: "fanout", kind: "success" },
      { id: "a", from: "fanout", to: "branch-a", kind: "success" },
      { id: "b", from: "fanout", to: "branch-b", kind: "success" },
      { id: "am", from: "branch-a", to: "merge", kind: "success" },
      { id: "bm", from: "branch-b", to: "merge", kind: "success" },
      { id: "done", from: "merge", to: "output", kind: "success" },
    ],
  };
}

function singleModelGraph(id: string): Graph {
  return {
    id,
    name: "Single ACP model",
    nodes: [
      node("input", "input"),
      {
        ...node("agent", "model"),
        config: { runtime: "acp", provider: "codex", model: "gpt-5.6-sol", permissionPolicy: "deny" },
      },
      node("output", "output"),
    ],
    edges: [
      { id: "agent", from: "input", to: "agent", kind: "success" },
      { id: "output", from: "agent", to: "output", kind: "success" },
    ],
  };
}

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("nested Fan-out task did not settle");
}

test("nested Fan-out drivers execute only their owned Merge exactly once", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-nested-fanout-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  const graph = nestedFanoutGraph(`nested-fanout-${taskId}`);
  try {
    assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);
    startRun({ taskId, graph, graphId: graph.id, prompt: "Converge nested branches", cwd: directory });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    const events = store.listRunEvents(taskId);
    const starts = (nodeId: string): number => events.filter(
      (event) => event.type === "node-start" && event.nodeId === nodeId,
    ).length;
    assert.equal(starts("inner-merge"), 1);
    assert.equal(starts("post-inner"), 1);
    assert.equal(starts("outer-merge"), 1, "the inner driver must pass the outer merge hit upward");
    assert.equal(starts("output"), 1);
  } finally {
    restoreStore();
    store.close();
    rmSync(runFile, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("parent and Fan-out worktree observations share one learning project while paths use each physical root", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-learning-fanout-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph = learningFanoutGraph(`learning-fanout-${taskId}`);
  const worktreeParent = path.join(DATA_DIR, "worktrees", taskId, "fanout");
  const branchWorktrees = [path.join(worktreeParent, "branch-a"), path.join(worktreeParent, "branch-b")];
  const originalRunTurn = acpRuntime.runTurn;
  const physicalRoots: string[] = [];
  try {
    execFileSync("git", ["init", "-q"], { cwd: directory });
    writeFileSync(path.join(directory, "seed.txt"), "seed\n");
    writeFileSync(path.join(directory, ".gitignore"), "state.sqlite*\n");
    execFileSync("git", ["add", "seed.txt", ".gitignore"], { cwd: directory });
    execFileSync("git", ["-c", "user.name=SpagheDAG Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed"], { cwd: directory });
    mkdirSync(worktreeParent, { recursive: true });
    for (const worktree of branchWorktrees) {
      execFileSync("git", ["-C", directory, "worktree", "add", "--detach", worktree, "HEAD"]);
    }

    acpRuntime.runTurn = async (options) => {
      const physicalRoot = path.resolve(options.cwd ?? directory);
      physicalRoots.push(physicalRoot);
      options.emit({
        type: "tool-call",
        nodeId: options.nodeId,
        sessionId: `test-${options.nodeId}`,
        toolCall: { path: path.join(physicalRoot, "server", "src", `${options.nodeId}.ts`) },
      });
      return {
        status: "ok",
        text: `${options.nodeId} complete`,
        usage: { inputTokens: 2, outputTokens: 3 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    };

    assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);
    const started = startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: `Refactor ${path.join(directory, "server", "src", "shared.ts")}`,
      cwd: directory,
    });
    assert.equal(started.learningProjectKey, directory);
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");

    const observations = listModelObservations().filter((item) => item.runId === taskId);
    assert.equal(observations.length, 3);
    assert.ok(observations.every((item) => item.projectKey === directory));
    assert.ok(observations.every((item) => item.projectArea === "server"));
    assert.deepEqual(new Set(physicalRoots), new Set([directory, ...branchWorktrees]));

    const sample = observations[0]!;
    recordModelObservation({
      runId: "unrelated-project",
      nodeId: "branch-a",
      projectKey: path.join(directory, "unrelated"),
      provider: sample.provider,
      model: sample.model,
      taskKind: sample.taskKind,
      taskCategory: sample.taskCategory,
      taskCategories: sample.taskCategories,
      projectArea: sample.projectArea,
      projectAreaSource: sample.projectAreaSource,
      stage: sample.stage,
      status: "ok",
      durationMs: 1,
      inputTokens: 1,
      outputTokens: 1,
    });
    const competence = modelCompetence({
      projectKey: directory,
      taskKind: sample.taskKind,
      taskCategory: sample.taskCategory,
      taskCategories: sample.taskCategories,
      projectArea: sample.projectArea,
      stage: sample.stage,
    }).find((item) => item.provider === sample.provider && item.model === sample.model);
    assert.ok(competence);
    assert.equal(competence.projectSamples, 3);
    assert.equal(competence.crossProjectSamples, 1, "unrelated project evidence remains discounted, not merged as exact");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    for (const worktree of branchWorktrees) {
      try {
        execFileSync("git", ["-C", directory, "worktree", "remove", "--force", worktree]);
      } catch {
        // Exact test-owned paths are removed below if Git no longer knows them.
      }
    }
    rmSync(path.join(DATA_DIR, "worktrees", taskId), { recursive: true, force: true });
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("new tasks freeze a canonical learning root and ACP protocol faults never become competence failures", async () => {
  const container = mkdtempSync(path.join(tmpdir(), "spaghedag-learning-canonical-"));
  const project = path.join(container, "project");
  const projectLink = path.join(container, "project-link");
  mkdirSync(project);
  symlinkSync(project, projectLink, "dir");
  const store = new DurableStore(path.join(container, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const graph = singleModelGraph(`protocol-learning-${taskId}`);
  try {
    acpRuntime.runTurn = async () => ({
      status: "error",
      text: "partial provider text",
      usage: { inputTokens: 3, outputTokens: 4 },
      usageKnown: { inputTokens: true, outputTokens: true },
      outcomeCause: "harness-config",
      error: "acp_tool_calls_unresolved: adapter ended before terminal tool state",
    });
    const started = startRun({ taskId, graph, graphId: graph.id, prompt: "Use the tool", cwd: projectLink });
    assert.equal(started.cwd, project);
    assert.equal(started.learningProjectKey, project);
    await waitForTerminal(store, taskId);

    const observation = listModelObservations().find((item) => item.runId === taskId);
    assert.ok(observation);
    assert.equal(observation.projectKey, project);
    assert.equal(observation.outcomeCause, "harness-config");
    const competence = modelCompetence({
      projectKey: project,
      taskKind: observation.taskKind,
      taskCategory: observation.taskCategory,
      projectArea: observation.projectArea,
      stage: observation.stage,
    }).find((item) => item.provider === observation.provider && item.model === observation.model);
    assert.ok(competence);
    assert.equal(competence.samples, 0);
    assert.equal(competence.failures, 0);
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    rmSync(container, { recursive: true, force: true });
  }
});

test("Fan-out requested worktree isolation fails closed without executing a branch in the shared workspace", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-fanout-no-fallback-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph: Graph = {
    id: `fanout-no-fallback-${taskId}`,
    name: "Fan-out no shared fallback",
    nodes: [
      node("input", "input"),
      {
        ...node("fanout", "fanout"),
        config: { workspaceIsolation: "git-worktree", maxParallel: 2, fanoutFailurePolicy: "collect_all" },
      },
      node("branch-a", "memory-write"),
      node("branch-b", "memory-write"),
      node("merge", "merge"),
      node("output", "output"),
    ],
    edges: [
      { id: "start", from: "input", to: "fanout", kind: "success" },
      { id: "a", from: "fanout", to: "branch-a", kind: "success" },
      { id: "b", from: "fanout", to: "branch-b", kind: "success" },
      { id: "am", from: "branch-a", to: "merge", kind: "success" },
      { id: "bm", from: "branch-b", to: "merge", kind: "success" },
      { id: "done", from: "merge", to: "output", kind: "success" },
    ],
  };
  try {
    execFileSync("git", ["init", "-q"], { cwd: directory });
    writeFileSync(path.join(directory, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "seed.txt"], { cwd: directory });
    execFileSync("git", ["-c", "user.name=SpagheDAG Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed"], { cwd: directory });
    writeFileSync(path.join(directory, "dirty.txt"), "operator work\n");
    assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);
    startRun({ taskId, graph, graphId: graph.id, prompt: "Do not share the workspace", cwd: directory });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "error");
    const events = store.listRunEvents(taskId);
    assert.equal(events.some((event) => event.type === "node-start" && event.nodeId === "branch-a"), false);
    assert.equal(events.some((event) => event.type === "node-start" && event.nodeId === "branch-b"), false);
    const failures = events.filter((event) => event.type === "workspace"
      && event.nodeId === "fanout" && event.isolation === "git-worktree" && event.reason);
    assert.equal(failures.length, 2);
    assert.ok(failures.every((event) => event.type === "workspace"
      && event.reason === "repository has uncommitted changes; isolated branch was not started"));
    assert.equal(events.some((event) => event.type === "workspace" && event.isolation === "shared"), false);
  } finally {
    restoreStore();
    store.close();
    rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Fan-out worker admission never exceeds its visible maxParallel bound", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-fanout-bound-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const branchIds = Array.from({ length: 5 }, (_, index) => `branch-${index + 1}`);
  const graph: Graph = {
    id: `fanout-bound-${taskId}`,
    name: "Fan-out bounded workers",
    nodes: [
      node("input", "input"),
      { ...node("fanout", "fanout"), config: { maxParallel: 2, fanoutFailurePolicy: "collect_all" } },
      ...branchIds.map((id) => ({
        ...node(id, "model"),
        config: { runtime: "acp" as const, provider: "codex" as const, model: "gpt-5.6-sol" },
      })),
      node("merge", "merge"),
      node("output", "output"),
    ],
    edges: [
      { id: "start", from: "input", to: "fanout", kind: "success" },
      ...branchIds.flatMap((id) => [
        { id: `start-${id}`, from: "fanout", to: id, kind: "success" as const },
        { id: `merge-${id}`, from: id, to: "merge", kind: "success" as const },
      ]),
      { id: "done", from: "merge", to: "output", kind: "success" },
    ],
  };
  let activeCount = 0;
  let maximumActive = 0;
  let calls = 0;
  try {
    acpRuntime.runTurn = async (options) => {
      calls += 1;
      activeCount += 1;
      maximumActive = Math.max(maximumActive, activeCount);
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      activeCount -= 1;
      return {
        status: "ok",
        text: `${options.nodeId} result`,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    };
    assert.deepEqual(validateRoutingGraph(graph).filter((item) => item.severity === "error"), []);
    startRun({ taskId, graph, graphId: graph.id, prompt: "Bound all branches", cwd: directory });
    await waitForTerminal(store, taskId);
    assert.equal(calls, branchIds.length);
    assert.equal(maximumActive, 2);
    assert.equal(store.getRun(taskId)?.status, "ok");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});
