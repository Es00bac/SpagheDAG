import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAmbientMcpCandidates, registerAmbientCandidates, resolveCommandPath } from "./ambientMcp.js";
import { acpRuntime } from "./acp/runtime.js";
import { capabilitiesFor, classifyTask } from "./capabilities.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import {
  COMPETENCE_HALF_LIFE_DAYS,
  STALE_LEADER_DAYS,
  comparisonRecommendation,
  createKnowledgeEntry,
  modelCompetence,
} from "./learning.js";
import { unknownModelFitMcpServer } from "./mcpRegistry.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests, listMcpServers, listModelObservations, saveModelObservation } from "./store.js";
import type { Graph, McpCatalog, McpServerEntry, ModelObservation } from "./types.js";

const DAY = 24 * 60 * 60 * 1_000;

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("tool-competence test did not settle");
}

function mcpCatalogFixture(taskId: string): { catalog: McpCatalog; blender: McpServerEntry; fetcher: McpServerEntry } {
  const now = Date.now();
  const entry = (serverId: string, name: string): McpServerEntry => ({
    serverId,
    name,
    scope: "user",
    enabled: true,
    transport: { type: "stdio", command: process.execPath, args: [], env: [] },
    timeoutMs: 5_000,
    source: "configured",
    serverRevision: 1,
    configDigest: serverId.padEnd(64, "0").slice(0, 64),
    readiness: { state: "ready", missingEnvironmentVariables: [], evidence: "static_validation", checkedAt: now },
    createdAt: now,
    updatedAt: now,
  });
  const blender = entry(randomUUID(), "blender");
  const fetcher = entry(randomUUID(), "fetch");
  const catalog: McpCatalog = {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: true,
    taskId,
    revision: 1,
    capturedAt: now,
    digest: "a".repeat(64),
    entries: [blender, fetcher],
    selectedServerIds: [blender.serverId, fetcher.serverId],
    conflicts: [],
    warnings: [],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: { maxServers: 128, maxSelectedServers: 16, maxNameBytes: 64, maxArgs: 64, maxArgBytes: 4096, maxBindings: 64, maxUrlBytes: 4096 },
  };
  return { catalog, blender, fetcher };
}

function modelGraph(taskId: string, narrowed: string[] | "none" | "unset"): Graph {
  return {
    id: `tool-lane-${taskId}`,
    name: "Tool lane fixture",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "lane",
        type: "model",
        label: "Lane",
        config: {
          provider: "claude",
          model: "sonnet",
          runtime: "acp",
          ...(narrowed === "none"
            ? { mcpServers: { mode: "none" as const, serverIds: [] } }
            : narrowed !== "unset"
              ? { mcpServers: { mode: "explicit" as const, serverIds: narrowed } }
              : {}),
        },
        position: { x: 0, y: 0 },
      },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "e1", from: "in", to: "lane", kind: "success", channel: "control", dataType: "control" },
      { id: "e2", from: "lane", to: "out", kind: "success", channel: "control", dataType: "control" },
    ],
  };
}

async function runToolLane(options: { graph: Graph; mcp?: McpCatalog }): Promise<ModelObservation[]> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-tool-lane-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  providerScheduler.clear("claude");
  try {
    acpRuntime.runTurn = async () => ({
      status: "ok",
      text: "done",
      usage: { inputTokens: 1, outputTokens: 1 },
      usageKnown: { inputTokens: true, outputTokens: true },
    });
    startRun({
      taskId,
      graph: options.graph,
      graphId: options.graph.id,
      prompt: "Use the tool",
      cwd: directory,
      ...(options.mcp ? { mcp: options.mcp } : {}),
    });
    await waitForTerminal(store, taskId);
    const observations = listModelObservations({ runId: taskId });
    assert.ok(observations.length > 0, "the lane must record an observation");
    return observations;
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("lane observations carry the node-narrowed MCP server set, or omit it when empty", async () => {
  const narrowedTaskId = randomUUID();
  const narrowedFixture = mcpCatalogFixture(narrowedTaskId);
  const narrowed = await runToolLane({
    graph: modelGraph(narrowedTaskId, [narrowedFixture.blender.serverId]),
    mcp: narrowedFixture.catalog,
  });
  assert.deepEqual(narrowed[0]?.mcpServerIds, [narrowedFixture.blender.serverId], "exactly the narrowed ids are stamped");

  const inheritTaskId = randomUUID();
  const inheritFixture = mcpCatalogFixture(inheritTaskId);
  const inherited = await runToolLane({
    graph: modelGraph(inheritTaskId, "unset"),
    mcp: inheritFixture.catalog,
  });
  assert.deepEqual(
    inherited[0]?.mcpServerIds,
    [inheritFixture.blender.serverId, inheritFixture.fetcher.serverId],
    "an un-narrowed lane carries the full selected set",
  );

  const noneTaskId = randomUUID();
  const noneSet = await runToolLane({
    graph: modelGraph(noneTaskId, "none"),
    mcp: mcpCatalogFixture(noneTaskId).catalog,
  });
  assert.equal(noneSet[0]?.mcpServerIds, undefined, "an explicitly empty set omits the field");

  const absentTaskId = randomUUID();
  const noCatalog = await runToolLane({ graph: modelGraph(absentTaskId, "unset") });
  assert.equal(noCatalog[0]?.mcpServerIds, undefined, "no frozen catalog omits the field");
});

function observationFixture(overrides: Partial<ModelObservation>): ModelObservation {
  return {
    id: randomUUID(),
    runId: "tool-run",
    nodeId: "lane",
    projectKey: "/workspace/example",
    provider: "glm",
    model: "glm-5.3",
    taskKind: "text-code",
    taskCategory: "tooling",
    taskCategories: ["tooling"],
    projectArea: "server",
    stage: "execute",
    status: "ok",
    outcomeCause: "model-answered",
    durationMs: 1_000,
    inputTokens: 100,
    outputTokens: 200,
    createdAt: Date.now(),
    ...overrides,
  };
}

test("tool-scoped competence uses only carrying evidence and stays an honest prior otherwise", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-tool-competence-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    for (let index = 0; index < 3; index += 1) {
      saveModelObservation(observationFixture({
        id: randomUUID(),
        model: "glm-5.3",
        mcpServerIds: ["server-blender"],
      }));
    }
    for (let index = 0; index < 5; index += 1) {
      saveModelObservation(observationFixture({
        id: randomUUID(),
        model: "glm-5.3",
      }));
    }
    const toolScope = modelCompetence({
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "tooling",
      projectArea: "server",
      stage: "execute",
      mcpServerId: "server-blender",
    });
    const row = toolScope.find((item) => item.model === "glm-5.3");
    assert.ok(row);
    assert.equal(row.samples, 3, "only tool-carrying observations are competence samples");
    assert.equal(row.exactSamples, 3);
    assert.equal(row.successes, 3);
    assert.ok(row.effectiveSamples > 0);
    assert.ok(row.confidence > 0, "carrying evidence informs the row");

    const absentTool = modelCompetence({
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "tooling",
      projectArea: "server",
      stage: "execute",
      mcpServerId: "server-never-used",
    });
    const uninformed = absentTool.find((item) => item.model === "glm-5.3");
    assert.ok(uninformed);
    assert.equal(uninformed.samples, 0);
    assert.equal(uninformed.effectiveSamples, 0);
    assert.equal(uninformed.confidence, 0, "no fabricated precision without tool evidence");
    assert.equal(uninformed.successRate, 0.5, "the uninformed Beta prior surfaces");
    assert.ok(uninformed.successLow < 0.5 && uninformed.successHigh > 0.5, "interval stays wide");

    const general = modelCompetence({
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "tooling",
      projectArea: "server",
      stage: "execute",
    });
    const generalRow = general.find((item) => item.model === "glm-5.3");
    assert.ok(generalRow);
    assert.equal(generalRow.samples, 8, "unfiltered scope still sees every observation");
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("competence evidence decays with a 21-day half-life in ranking weights only", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-decay-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    assert.equal(COMPETENCE_HALF_LIFE_DAYS, 21);
    const at = Date.now();
    saveModelObservation(observationFixture({ id: randomUUID(), model: "glm-fresh", createdAt: at }));
    saveModelObservation(observationFixture({ id: randomUUID(), model: "glm-aged", createdAt: at - 42 * DAY }));
    const rows = modelCompetence({
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "tooling",
      projectArea: "server",
      stage: "execute",
      at,
    });
    const fresh = rows.find((item) => item.model === "glm-fresh");
    const aged = rows.find((item) => item.model === "glm-aged");
    assert.ok(fresh && aged);
    assert.equal(fresh.effectiveSamples, 1, "a same-day success keeps full weight");
    assert.equal(aged.effectiveSamples, 0.25, "a 42-day-old success weighs a quarter");
    assert.equal(fresh.samples, 1);
    assert.equal(aged.samples, 1, "presence counts do not decay");
    assert.ok(fresh.successRate > aged.successRate);
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function stalenessCandidates() {
  const glm = capabilitiesFor("glm").find((profile) => profile.id === "glm-5.3");
  const claude = capabilitiesFor("claude").find((profile) => profile.id === "sonnet");
  assert.ok(glm && claude);
  return [
    { profile: glm, score: 9, reasons: ["leader"] },
    { profile: claude, score: 8.8, reasons: ["close challenger"] },
  ];
}

function seedStalenessEvidence(at: number, leaderAgeDays: number): void {
  const leader = capabilitiesFor("glm").find((profile) => profile.id === "glm-5.3")!;
  const challenger = capabilitiesFor("claude").find((profile) => profile.id === "sonnet")!;
  for (let index = 0; index < 12; index += 1) {
    saveModelObservation(observationFixture({
      id: randomUUID(),
      provider: "glm",
      model: leader.id,
      createdAt: at - leaderAgeDays * DAY,
    }));
    saveModelObservation(observationFixture({
      id: randomUUID(),
      provider: "claude",
      model: challenger.id,
      createdAt: at - 1 * DAY,
    }));
  }
}

test("a stale leader with a close challenger is re-challenged unless cooling down", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-stale-leader-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    assert.equal(STALE_LEADER_DAYS, 14);
    const at = Date.now();
    const task = classifyTask("Refactor the blender exporter module");
    seedStalenessEvidence(at, 20);
    const stale = comparisonRecommendation({
      projectKey: "/workspace/example",
      task,
      projectArea: "server",
      candidates: stalenessCandidates(),
      stage: "execute",
      minValue: 0.95,
      cooldownHours: 24,
    });
    assert.equal(stale.recommended, true, "stale leader + close challenger recommends a fresh comparison");
    assert.match(stale.reason, /20 days old; a close challenger deserves a fresh comparison/);

    // Freshen the leader: a new run today re-saves the leader's evidence age.
    seedStalenessEvidence(at, 1);
    const freshened = comparisonRecommendation({
      projectKey: "/workspace/example",
      task,
      projectArea: "server",
      candidates: stalenessCandidates(),
      stage: "execute",
      minValue: 0.95,
      cooldownHours: 24,
    });
    assert.equal(freshened.recommended, false, "a fresh leader is not re-challenged by staleness");

    // Cooldown bounds the trigger: a comparable recent comparison suppresses it.
    seedStalenessEvidence(at, 20);
    createKnowledgeEntry({
      scope: "project",
      projectKey: "/workspace/example",
      kind: "comparison",
      title: `Model comparison · ${task.primaryCategory} · server · execute`,
      body: "recent equivalent experiment",
      tags: [task.kind, task.primaryCategory, "server", "execute"],
    });
    const cooled = comparisonRecommendation({
      projectKey: "/workspace/example",
      task,
      projectArea: "server",
      candidates: stalenessCandidates(),
      stage: "execute",
      minValue: 0.95,
      cooldownHours: 24,
    });
    assert.equal(cooled.recommended, false, "the cooldown still suppresses the staleness trigger");
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("tool-scoped model fit excludes adapters that cannot carry client MCP, with a recorded reason", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-tool-fit-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  const { catalog } = mcpCatalogFixture(taskId);
  const graph: Graph = {
    id: `tool-fit-${taskId}`,
    name: "Tool fit fixture",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "exec-fit",
        type: "model-fit",
        label: "Rank blender specialists",
        config: { modelFit: { scope: "both", stage: "execute", mcpServerId: catalog.entries[0]!.serverId } },
        position: { x: 0, y: 0 },
      },
      {
        id: "lane",
        type: "model",
        label: "Consumer lane",
        config: { provider: "claude", model: "sonnet", runtime: "acp" },
        position: { x: 0, y: 0 },
      },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 0, y: 0 } },
    ],
    edges: [
      { id: "e1", from: "in", to: "lane", kind: "success", channel: "control", dataType: "control" },
      { id: "e2", from: "lane", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "e3", from: "exec-fit", sourceHandle: "candidates", to: "lane", targetHandle: "context", kind: "success", channel: "data", dataType: "any" },
    ],
  };
  const originalRunTurn = acpRuntime.runTurn;
  providerScheduler.clear("claude");
  try {
    acpRuntime.runTurn = async () => ({
      status: "ok",
      text: "done",
      usage: { inputTokens: 1, outputTokens: 1 },
      usageKnown: { inputTokens: true, outputTokens: true },
    });
    startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: "Rank tool specialists",
      cwd: directory,
      mcp: catalog,
    });
    await waitForTerminal(store, taskId);
    const events = store.listRunEvents(taskId);
    const bound = events.find((event) => event.type === "model-fit-bound");
    assert.ok(bound && bound.type === "model-fit-bound", "the fit must bind with a snapshot");
    const snapshot = bound.snapshot;
    assert.equal(snapshot.mcpServerId, catalog.entries[0]!.serverId);
    const excluded = snapshot.candidates.filter((candidate) => candidate.provider === "kimi" || candidate.provider === "kimi-api");
    assert.equal(excluded.length, 0, "non-MCP-capable adapters are excluded from a tool-scoped fit");
    assert.ok(
      snapshot.warnings.some((warning) => /cannot carry client-supplied MCP/.test(warning)),
      "the exclusion reason is recorded in the snapshot warnings",
    );
    assert.ok(snapshot.candidates.some((candidate) => candidate.provider === "claude"), "MCP-capable adapters remain");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("admission rejects a tool-scoped fit naming a server outside the frozen catalog", () => {
  const { catalog } = mcpCatalogFixture(randomUUID());
  const graph: Graph = {
    id: "fit-validation",
    name: "Fit validation",
    nodes: [
      { id: "fit", type: "model-fit", label: "Fit", config: { modelFit: { scope: "both", stage: "execute", mcpServerId: "server-ghost" } }, position: { x: 0, y: 0 } },
    ],
    edges: [],
  };
  assert.deepEqual(unknownModelFitMcpServer(graph, catalog), { nodeId: "fit", serverId: "server-ghost" });
  const valid: Graph = {
    ...graph,
    nodes: [{ id: "fit", type: "model-fit", label: "Fit", config: { modelFit: { scope: "both", stage: "execute", mcpServerId: catalog.entries[0]!.serverId } }, position: { x: 0, y: 0 } }],
  };
  assert.equal(unknownModelFitMcpServer(valid, catalog), undefined);
  assert.deepEqual(unknownModelFitMcpServer(graph, { ...catalog, entries: [] }), { nodeId: "fit", serverId: "server-ghost" });
});

test("ambient discovery normalizes harness configs, masks secrets, and skips malformed files", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-ambient-home-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-ambient-project-"));
  try {
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        blender: { command: "uvx", args: ["blender-mcp"], env: { BLENDER_PORT: "8015", API_TOKEN: "super-secret-value" } },
        remote: { type: "http", url: "https://tools.example/mcp" },
      },
    }));
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), [
      "# codex config",
      "[mcp_servers.fetcher]",
      "command = \"npx\"",
      "args = [\"-y\", \"fetch-mcp\"]",
      "env = { FETCH_API_KEY = \"abc123\", DEBUG = \"1\" }",
      "",
      "[other_section]",
      "irrelevant = \"true\"",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(projectRoot, ".mcp.json"), "{ not valid json");

    const candidates = discoverAmbientMcpCandidates({
      home,
      trustedRoots: [projectRoot],
      registeredNames: new Set(["remote"]),
    });
    const byName = new Map(candidates.map((candidate) => [candidate.name, candidate]));
    const blender = byName.get("blender");
    assert.ok(blender, "claude user servers are discovered");
    assert.equal(blender.transport, "stdio");
    assert.equal(blender.command, resolveCommandPath("uvx") ?? "uvx", "commands resolve to absolute executables when possible");
    assert.equal(blender.registrable, resolveCommandPath("uvx") !== undefined);
    assert.deepEqual(blender.args, ["blender-mcp"]);
    const token = blender.envReferences.find((reference) => reference.name === "API_TOKEN");
    assert.ok(token);
    assert.equal(token.valuePreview, "<env>", "secret-shaped keys are masked");
    assert.equal(token.secretShaped, true);
    const port = blender.envReferences.find((reference) => reference.name === "BLENDER_PORT");
    assert.ok(port);
    assert.equal(port.valuePreview, "8015", "non-secret values preview literally");
    assert.ok(!JSON.stringify(candidates).includes("super-secret-value"), "no secret value ever leaves discovery");

    const remote = byName.get("remote");
    assert.ok(remote);
    assert.equal(remote.transport, "http");
    assert.equal(remote.url, "https://tools.example/mcp");
    assert.equal(remote.alreadyRegistered, true, "registry names mark candidates as registered");

    const fetcher = byName.get("fetcher");
    assert.ok(fetcher, "codex TOML servers are discovered");
    assert.equal(fetcher.source, "codex-user");
    assert.deepEqual(fetcher.args, ["-y", "fetch-mcp"]);
    const fetchKey = fetcher.envReferences.find((reference) => reference.name === "FETCH_API_KEY");
    assert.equal(fetchKey?.valuePreview, "<env>");
    assert.equal(fetcher.envReferences.find((reference) => reference.name === "DEBUG")?.valuePreview, "1");

    assert.equal(candidates.filter((candidate) => candidate.sourcePath.includes(projectRoot)).length, 0,
      "the malformed project .mcp.json is skipped without failing the endpoint");
    const missingHome = discoverAmbientMcpCandidates({ home: path.join(home, "absent"), trustedRoots: [], registeredNames: new Set() });
    assert.deepEqual(missingHome, [], "absent configs yield an empty candidate list");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("ambient registration uses the recorded command path with provenance and never imports secret values", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-ambient-register-"));
  const home = path.join(directory, "home");
  const root = path.join(directory, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
    mcpServers: {
      "blender-tools": { command: process.execPath, args: ["server.js"], env: { API_TOKEN: "literal-secret-abc", PORT: "8015" } },
    },
  }));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const candidates = discoverAmbientMcpCandidates({
      home,
      trustedRoots: [root],
      registeredNames: new Set<string>(),
    });
    const registrable = candidates.filter((candidate) => candidate.registrable);
    assert.equal(registrable.length, 1);
    assert.equal(registrable[0]!.command, process.execPath, "commands resolve to absolute executables");

    const result = registerAmbientCandidates({ candidates, projectId: undefined });
    assert.equal(result.registered.length, 1);
    const entry = listMcpServers().find((server) => server.name === "blender-tools");
    assert.ok(entry, "the server is registered through the ordinary mcp.put command path");
    assert.equal(entry.provenance?.kind, "harness-config");
    assert.equal(entry.provenance?.path, path.join(home, ".claude.json"));
    assert.equal(entry.provenance?.needsCredential, true, "a literal secret marks the entry");
    const token = entry.transport.type === "stdio"
      ? entry.transport.env.find((binding) => binding.name === "API_TOKEN")
      : undefined;
    assert.ok(token, "the secret key arrives as a binding");
    assert.equal(token.source.kind, "environment");
    assert.equal(token.source.variable, "API_TOKEN");
    assert.ok(!JSON.stringify(entry).includes("literal-secret-abc"), "the secret value is never imported");
    assert.ok(!JSON.stringify(result).includes("literal-secret-abc"));
    const port = entry.transport.type === "stdio"
      ? entry.transport.env.find((binding) => binding.name === "PORT")
      : undefined;
    assert.equal(port?.required, false, "placeholder bindings stay non-required so selection is not blocked");

    const replay = registerAmbientCandidates({
      candidates: discoverAmbientMcpCandidates({
        home,
        trustedRoots: [root],
        registeredNames: new Set(listMcpServers().map((server) => server.name)),
      }),
      projectId: undefined,
    });
    assert.equal(replay.registered.length, 0, "already-registered names are skipped");
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a run whose workspace gains .mcp.json surfaces the bootstrap notice, and inherit mode registers automatically", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-bootstrap-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const runFile: string[] = [];
  providerScheduler.clear("claude");
  try {
    const registerProjectNow = (await import("./projects.js")).registerProject;
    const updateProjectNow = (await import("./projects.js")).updateProject;
    const project = registerProjectNow({ root: directory, trusted: true });
    updateProjectNow(project.id, { mcpInheritance: "inherit" });

    const graph: Graph = {
      id: `bootstrap-${project.id}`,
      name: "Bootstrap fixture",
      languageVersion: 2,
      nodes: [
        { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
        { id: "lane", type: "model", label: "Lane", config: { provider: "claude", model: "sonnet", runtime: "acp" }, position: { x: 0, y: 0 } },
        { id: "out", type: "output", label: "Done", config: {}, position: { x: 0, y: 0 } },
      ],
      edges: [
        { id: "e1", from: "in", to: "lane", kind: "success", channel: "control", dataType: "control" },
        { id: "e2", from: "lane", to: "out", kind: "success", channel: "control", dataType: "control" },
      ],
    };
    acpRuntime.runTurn = async () => {
      // The lane bootstraps a tool mid-task: it writes .mcp.json into the cwd.
      fs.writeFileSync(path.join(directory, ".mcp.json"), JSON.stringify({
        mcpServers: { "bootstrapped-tool": { command: process.execPath, args: ["tool-server.js"] } },
      }));
      return {
        status: "ok",
        text: "installed the tool",
        usage: { inputTokens: 1, outputTokens: 1 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    };
    const taskId = randomUUID();
    runFile.push(path.join(RUNS_DIR, `${taskId}.json`));
    startRun({ taskId, graph, graphId: graph.id, prompt: "Install the tool", cwd: directory, projectId: project.id });
    await waitForTerminal(store, taskId);

    const events = store.listRunEvents(taskId);
    const bootstrap = events.filter((event): event is Extract<import("./types.js").WsEvent, { type: "mcp-bootstrap" }> => event.type === "mcp-bootstrap").at(-1);
    assert.ok(bootstrap, "the bootstrap is surfaced at settlement");
    assert.equal(bootstrap.auto, true);
    assert.equal(bootstrap.registered, true);
    assert.deepEqual(bootstrap.serverNames, ["bootstrapped-tool"]);
    const entry = listMcpServers(project.id).find((server) => server.name === "bootstrapped-tool");
    assert.ok(entry, "inherit mode registered the bootstrapped server");
    assert.equal(entry.provenance?.kind, "task-bootstrap");
    assert.equal(entry.provenance?.taskId, taskId);
    const record = store.getRun(taskId);
    assert.ok(record);
    assert.equal(record.mcp?.entries.length ?? 0, 0, "the settled task's own frozen catalog was never mutated");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    for (const file of runFile) fs.rmSync(file, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
