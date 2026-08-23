import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acpRuntime } from "./acp/runtime.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startAcpContinuation, startRun } from "./engine.js";
import {
  applyMcpRegistryCommand,
  liveMcpCatalog,
  parseMcpRegistryCommand,
  resolveTaskMcpCatalog,
} from "./mcpRegistry.js";
import { providers } from "./providers/index.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type {
  Graph,
  McpCatalog,
  McpRegistryCommandEnvelope,
  McpServerInput,
  NodeType,
} from "./types.js";

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("MCP runtime test did not settle");
}

function registryCommand(
  expectedRevision: number,
  intent: McpRegistryCommandEnvelope["intent"],
): McpRegistryCommandEnvelope {
  return parseMcpRegistryCommand({
    protocol: "spaghedag.mcp-commands",
    version: 1,
    commandId: randomUUID(),
    expectedRevision,
    actor: "operator:mcp-runtime-test",
    intent,
  });
}

function graphFor(ids: string[], browserMode: "off" | "headless" = "off"): Graph {
  return {
    id: randomUUID(),
    name: "MCP ACP runtime",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "agent",
        type: "model",
        label: "ACP agent",
        config: {
          provider: "codex",
          model: "gpt-5.6-sol",
          runtime: "acp",
          browserMode,
          mcpServers: { mode: "explicit", serverIds: ids },
        },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-agent", from: "input", to: "agent", kind: "success" },
      { id: "agent-output", from: "agent", to: "output", kind: "success" },
    ],
  };
}

function fakeAdapter(directory: string): string {
  const fixture = fileURLToPath(new URL("./fixtures/fakeMcpAcpAgent.mjs", import.meta.url));
  const executable = path.join(directory, "fake-codex-acp");
  fs.writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, { mode: 0o755 });
  return executable;
}

function put(expectedRevision: number, server: McpServerInput): void {
  const result = applyMcpRegistryCommand(registryCommand(expectedRevision, { type: "mcp.put", server }));
  assert.equal(result.status, "applied");
}

function frozenMcpCatalog(taskId: string, serverId: string): McpCatalog {
  const now = Date.now();
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: true,
    taskId,
    revision: 1,
    capturedAt: now,
    digest: "2".repeat(64),
    selectedServerIds: [serverId],
    conflicts: [],
    warnings: [],
    entries: [{
      serverId,
      name: "dynamic-lane-tools",
      scope: "user",
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: [], env: [] },
      timeoutMs: 5_000,
      source: "configured",
      serverRevision: 1,
      configDigest: "1".repeat(64),
      readiness: {
        state: "ready",
        missingEnvironmentVariables: [],
        evidence: "static_validation",
        checkedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    }],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: {
      maxServers: 128,
      maxSelectedServers: 16,
      maxNameBytes: 64,
      maxArgs: 64,
      maxArgBytes: 4096,
      maxBindings: 64,
      maxUrlBytes: 4096,
    },
  };
}

function dynamicCandidateGraph(nodeType: Extract<NodeType, "model" | "review">, serverId: string): Graph {
  return {
    id: randomUUID(),
    name: `Dynamic ${nodeType} MCP guard`,
    languageVersion: 2,
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "candidates",
        type: "typed-list",
        label: "Candidates",
        config: {
          typedList: {
            itemType: "model-candidate",
            items: [{ id: "direct-kimi", value: { provider: "kimi-api", model: "k3", effort: "high" } }],
          },
        },
        position: { x: -300, y: 100 },
      },
      {
        id: "selected",
        type: "list-select",
        label: "Select Kimi API",
        config: { listSelect: { itemType: "model-candidate", index: 0, missing: "error" } },
        position: { x: -150, y: 100 },
      },
      {
        id: "agent",
        type: nodeType,
        label: "Dynamic agent",
        config: {
          // The visible node is ACP-capable at compile/admission time. The
          // connected candidate deliberately changes the effective provider
          // to the tool-less Kimi API only at execution time.
          provider: "codex",
          model: "gpt-5.6-sol",
          runtime: "acp",
          mcpServers: { mode: "explicit", serverIds: [serverId] },
        },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-agent", from: "input", to: "agent", kind: "success", channel: "control", dataType: "control" },
      { id: "agent-output", from: "agent", to: "output", kind: "success", channel: "control", dataType: "control" },
      {
        id: "candidate-list",
        from: "candidates",
        sourceHandle: "list",
        to: "selected",
        targetHandle: "list",
        kind: "success",
        channel: "data",
        dataType: { kind: "list", item: "model-candidate" },
      },
      {
        id: "selected-candidate",
        from: "selected",
        sourceHandle: "item",
        to: "agent",
        targetHandle: "candidate",
        kind: "success",
        channel: "data",
        dataType: "model-candidate",
      },
    ],
  };
}

function dynamicReflectionGraph(): Graph {
  return {
    id: randomUUID(),
    name: "Adaptive-family MCP guard",
    languageVersion: 2,
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "reflection",
        type: "reflection",
        label: "Dynamic reflection lane",
        config: {
          reflection: { cadence: "always", provider: "kimi-api", model: "k3", effort: "high" },
          // Inherit exercises the runtime defense independently of the
          // admission-time fixed-provider check used by normal task starts.
          mcpServers: { mode: "inherit", serverIds: [] },
        },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-reflection", from: "input", to: "reflection", kind: "success", channel: "control", dataType: "control" },
      { id: "reflection-output", from: "reflection", to: "output", kind: "success", channel: "control", dataType: "control" },
    ],
  };
}

test("dynamic legacy selections with mounted MCP fail visibly before every provider dispatch", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-dynamic-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalLegacyRun = providers["kimi-api"].run;
  const originalAcpRun = acpRuntime.runTurn;
  let legacyCalls = 0;
  let acpCalls = 0;
  providers["kimi-api"].run = async () => {
    legacyCalls += 1;
    return { status: "ok", text: "must not dispatch", usage: { inputTokens: 1, outputTokens: 1 } };
  };
  acpRuntime.runTurn = async () => {
    acpCalls += 1;
    return { status: "ok", text: "must not dispatch", usage: { inputTokens: 1, outputTokens: 1 } };
  };
  providerScheduler.clear("kimi-api");
  const taskIds: string[] = [];
  try {
    for (const nodeType of ["model", "review"] as const) {
      const taskId = randomUUID();
      taskIds.push(taskId);
      const serverId = randomUUID();
      const graph = dynamicCandidateGraph(nodeType, serverId);
      startRun({
        taskId,
        graph,
        graphId: graph.id,
        prompt: `Exercise the connected ${nodeType} candidate.`,
        cwd: directory,
        mcp: frozenMcpCatalog(taskId, serverId),
      });
      await waitForTerminal(store, taskId);
      assert.equal(store.getRun(taskId)?.status, "error");
      const events = store.listRunEvents(taskId);
      assert.ok(events.some((event) => event.type === "node-start"
        && event.nodeId === "agent"
        && event.provider === "kimi-api"));
      assert.ok(events.some((event) => event.type === "node-end"
        && event.nodeId === "agent"
        && event.status === "error"
        && event.error === "mcp_runtime_unsupported: this model lane uses a legacy provider runtime"));
      assert.equal(events.some((event) => event.type === "mcp-session-configuration"), false);
    }

    // Reflection, adaptive, model-experiment and model-map all use the same
    // runAdaptiveAgent primitive. Reflection provides a deterministic way to
    // exercise its legacy-provider guard without depending on live ranking or
    // credentials. Normal admission also rejects this fixed configuration;
    // this is the runtime defense-in-depth boundary for durable/replayed work.
    const reflectionTaskId = randomUUID();
    taskIds.push(reflectionTaskId);
    const reflectionServerId = randomUUID();
    const reflectionGraph = dynamicReflectionGraph();
    startRun({
      taskId: reflectionTaskId,
      graph: reflectionGraph,
      graphId: reflectionGraph.id,
      prompt: "Exercise the adaptive-family MCP runtime guard.",
      cwd: directory,
      mcp: frozenMcpCatalog(reflectionTaskId, reflectionServerId),
    });
    await waitForTerminal(store, reflectionTaskId);
    assert.equal(store.getRun(reflectionTaskId)?.status, "error");
    const reflectionEvents = store.listRunEvents(reflectionTaskId);
    assert.ok(reflectionEvents.some((event) => event.type === "node-end"
      && event.nodeId.startsWith("reflection/judge-")
      && event.status === "error"
      && event.error === "mcp_runtime_unsupported: selected adaptive lane uses a legacy provider runtime"));
    assert.equal(reflectionEvents.some((event) => event.type === "mcp-session-configuration"), false);

    assert.equal(legacyCalls, 0, "the tool-less Kimi API provider must never receive an MCP-mounted lane");
    assert.equal(acpCalls, 0, "a legacy dynamic selection must not be mislabeled and dispatched through ACP");
  } finally {
    providers["kimi-api"].run = originalLegacyRun;
    acpRuntime.runTurn = originalAcpRun;
    restoreStore();
    store.close();
    for (const taskId of taskIds) fs.rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("fixed and continued ACP turns receive exact narrowed MCP configuration without event leakage", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const capture = path.join(directory, "captured-session-new.jsonl");
  const previous = {
    command: process.env.SPAGHEDAG_CODEX_ACP_COMMAND,
    capture: process.env.SPAGHEDAG_FAKE_MCP_CAPTURE,
    http: process.env.SPAGHEDAG_FAKE_MCP_HTTP,
    sse: process.env.SPAGHEDAG_FAKE_MCP_SSE,
    stderr: process.env.SPAGHEDAG_FAKE_MCP_STDERR,
    secret: process.env.SPAGHEDAG_MCP_RUNTIME_SECRET,
  };
  const taskId = randomUUID();
  const httpId = randomUUID();
  const stdioId = randomUUID();
  const excludedSseId = randomUUID();
  process.env.SPAGHEDAG_CODEX_ACP_COMMAND = fakeAdapter(directory);
  process.env.SPAGHEDAG_FAKE_MCP_CAPTURE = capture;
  process.env.SPAGHEDAG_FAKE_MCP_HTTP = "1";
  process.env.SPAGHEDAG_FAKE_MCP_SSE = "1";
  process.env.SPAGHEDAG_FAKE_MCP_STDERR = `runtime-secret-never-public ${directory}`;
  process.env.SPAGHEDAG_MCP_RUNTIME_SECRET = "runtime-secret-never-public";
  try {
    put(0, {
      serverId: httpId,
      // This formerly collided with the built-in browser server. The built-in
      // is now deterministically namespaced as `spaghedag-browser`.
      name: "playwright",
      scope: "user",
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.example.invalid/private-path",
        headers: [{
          name: "Authorization",
          source: { kind: "environment", variable: "SPAGHEDAG_MCP_RUNTIME_SECRET" },
          required: true,
        }],
      },
      timeoutMs: 4_000,
    });
    put(1, {
      serverId: stdioId,
      name: "local-tools",
      scope: "user",
      enabled: true,
      transport: {
        type: "stdio",
        command: process.execPath,
        args: ["--never-shown-in-public-events"],
        env: [{
          name: "TOKEN",
          source: { kind: "environment", variable: "SPAGHEDAG_MCP_RUNTIME_SECRET" },
          required: true,
        }],
      },
      timeoutMs: 5_000,
    });
    put(2, {
      serverId: excludedSseId,
      name: "excluded-sse",
      scope: "user",
      enabled: true,
      transport: { type: "sse", url: "https://sse.example.invalid/secret-path", headers: [] },
      timeoutMs: 6_000,
    });

    const graph = graphFor([httpId, stdioId], "headless");
    const live = liveMcpCatalog();
    const frozen = resolveTaskMcpCatalog({
      taskId,
      graph,
      selection: {
        mode: "explicit",
        serverIds: [httpId, stdioId, excludedSseId],
        expectedCatalogDigest: live.digest,
      },
    });
    startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: "Browse the web and research the exact MCP dispatch.",
      cwd: directory,
      mcp: frozen,
    });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");

    const captured = fs.readFileSync(capture, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Array<Record<string, unknown>>);
    assert.equal(captured.length, 1);
    const names = captured[0]!.map((server) => server.name);
    assert.deepEqual(new Set(names), new Set(["playwright", "local-tools", "spaghedag-browser"]));
    assert.equal(names.includes("excluded-sse"), false);
    assert.equal(new Set(names).size, names.length);
    assert.equal(JSON.stringify(captured[0]).includes("runtime-secret-never-public"), true);

    const mcpEvents = store.listRunEvents(taskId).filter((event) => event.type === "mcp-session-configuration");
    assert.deepEqual(mcpEvents.map((event) => event.type === "mcp-session-configuration" ? event.phase : ""), [
      "prepared",
      "adapter-accepted",
    ]);
    const publicJson = JSON.stringify(mcpEvents);
    for (const privateValue of [
      "runtime-secret-never-public",
      "mcp.example.invalid",
      "private-path",
      "sse.example.invalid",
      "secret-path",
      process.execPath,
      directory,
      "--never-shown-in-public-events",
    ]) {
      assert.equal(publicJson.includes(privateValue), false, privateValue);
    }
    assert.ok(mcpEvents.every((event) => event.type === "mcp-session-configuration"
      && event.healthClaim === "configuration-only"
      && event.adapterSupport.http
      && event.adapterSupport.sse
      && event.catalogDigest === frozen.digest
      && !event.serverIds.includes(excludedSseId)));
    const allEventsJson = JSON.stringify(store.listRunEvents(taskId));
    assert.equal(allEventsJson.includes("runtime-secret-never-public"), false);
    assert.equal(allEventsJson.includes(directory), false);
    assert.ok(store.listRunEvents(taskId).some((event) => event.type === "backend-log"
      && event.line === "[ACP backend log redacted while managed MCP configuration is active]"));
    const session = store.getAgentSession(`${taskId}:agent`);
    assert.ok(session?.mcpConfigurationDigest);
    assert.equal(session?.mcpConfigurationDigest, mcpEvents[0]?.type === "mcp-session-configuration"
      ? mcpEvents[0].configurationDigest
      : undefined);

    startAcpContinuation({ runId: taskId, nodeId: "agent", prompt: "Continue using the same bounded tools." });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    // Live native continuation reuses the exact compatible session. It must
    // not silently create a second context or duplicate session.new.
    assert.equal(fs.readFileSync(capture, "utf8").trim().split("\n").length, 1);
    const afterContinue = store.listRunEvents(taskId).filter((event) => event.type === "mcp-session-configuration");
    assert.equal(afterContinue.filter((event) => event.type === "mcp-session-configuration"
      && event.phase === "adapter-accepted").length, 2);
    assert.ok(afterContinue.every((event) => event.type === "mcp-session-configuration"
      && event.configurationDigest === session?.mcpConfigurationDigest));

    // A frozen environment reference is re-resolved at a new provider-session
    // boundary. Empty required values are missing, never passed as an empty
    // secret and never reported available.
    process.env.SPAGHEDAG_MCP_RUNTIME_SECRET = "";
    startAcpContinuation({ runId: taskId, nodeId: "agent", prompt: "Do not dispatch with an empty required credential." });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "error");
    assert.equal(fs.readFileSync(capture, "utf8").trim().split("\n").length, 1);
    const missingCredential = store.listRunEvents(taskId).filter(
      (event) => event.type === "mcp-session-configuration" && event.phase === "failed",
    ).at(-1);
    assert.ok(missingCredential?.type === "mcp-session-configuration");
    assert.equal(missingCredential.credentialState, "missing");
    assert.deepEqual(missingCredential.missingEnvironmentVariables, ["SPAGHEDAG_MCP_RUNTIME_SECRET"]);

    // A durable provider session is compatible only with the exact
    // non-secret MCP identity. A stale/mutated digest cannot be silently
    // loaded or replaced with a fresh conversation under the old key.
    process.env.SPAGHEDAG_MCP_RUNTIME_SECRET = "restored-runtime-secret";
    await acpRuntime.shutdown();
    const closedSession = store.getAgentSession(`${taskId}:agent`)!;
    store.upsertAgentSession({
      ...closedSession,
      status: "closed",
      mcpConfigurationDigest: "f".repeat(64),
      updatedAt: closedSession.updatedAt + 1,
    });
    startAcpContinuation({ runId: taskId, nodeId: "agent", prompt: "This must fail closed on stale MCP identity." });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "error");
    assert.equal(fs.readFileSync(capture, "utf8").trim().split("\n").length, 1);
    const failedBinding = store.listRunEvents(taskId).filter(
      (event) => event.type === "mcp-session-configuration" && event.phase === "failed",
    ).at(-1);
    assert.ok(failedBinding?.type === "mcp-session-configuration");
    assert.equal(JSON.stringify(failedBinding).includes(directory), false);
    assert.equal(JSON.stringify(failedBinding).includes("runtime-secret-never-public"), false);
  } finally {
    await acpRuntime.shutdown();
    for (const [name, value] of Object.entries({
      SPAGHEDAG_CODEX_ACP_COMMAND: previous.command,
      SPAGHEDAG_FAKE_MCP_CAPTURE: previous.capture,
      SPAGHEDAG_FAKE_MCP_HTTP: previous.http,
      SPAGHEDAG_FAKE_MCP_SSE: previous.sse,
      SPAGHEDAG_FAKE_MCP_STDERR: previous.stderr,
      SPAGHEDAG_MCP_RUNTIME_SECRET: previous.secret,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    restoreStore();
    store.close();
    fs.rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP/SSE MCP capability rejection is pre-session, typed, and path-secret safe", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-capability-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const capture = path.join(directory, "must-not-exist.jsonl");
  const previous = {
    command: process.env.SPAGHEDAG_CODEX_ACP_COMMAND,
    capture: process.env.SPAGHEDAG_FAKE_MCP_CAPTURE,
    http: process.env.SPAGHEDAG_FAKE_MCP_HTTP,
    sse: process.env.SPAGHEDAG_FAKE_MCP_SSE,
    secret: process.env.SPAGHEDAG_MCP_RUNTIME_SECRET,
  };
  const taskId = randomUUID();
  const httpServerId = randomUUID();
  const sseServerId = randomUUID();
  process.env.SPAGHEDAG_CODEX_ACP_COMMAND = fakeAdapter(directory);
  process.env.SPAGHEDAG_FAKE_MCP_CAPTURE = capture;
  process.env.SPAGHEDAG_FAKE_MCP_HTTP = "1";
  process.env.SPAGHEDAG_FAKE_MCP_SSE = "0";
  process.env.SPAGHEDAG_MCP_RUNTIME_SECRET = "unsupported-secret-never-public";
  try {
    put(0, {
      serverId: httpServerId,
      name: "remote-tools",
      scope: "user",
      enabled: true,
      transport: {
        type: "http",
        url: "https://private.invalid/do-not-leak",
        headers: [{
          name: "Authorization",
          source: { kind: "environment", variable: "SPAGHEDAG_MCP_RUNTIME_SECRET" },
          required: true,
        }],
      },
      timeoutMs: 5_000,
    });
    put(1, {
      serverId: sseServerId,
      name: "stream-tools",
      scope: "user",
      enabled: true,
      transport: { type: "sse", url: "https://stream.private.invalid/also-do-not-leak", headers: [] },
      timeoutMs: 5_000,
    });
    const graph = graphFor([httpServerId, sseServerId]);
    const live = liveMcpCatalog();
    const frozen = resolveTaskMcpCatalog({
      taskId,
      graph,
      selection: {
        mode: "explicit",
        serverIds: [httpServerId, sseServerId],
        expectedCatalogDigest: live.digest,
      },
    });
    startRun({ taskId, graph, graphId: graph.id, prompt: "Use configured tools.", cwd: directory, mcp: frozen });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "error");
    assert.equal(fs.existsSync(capture), false, "session.new must not run after capability rejection");
    const events = store.listRunEvents(taskId).filter((event) => event.type === "mcp-session-configuration");
    assert.deepEqual(events.map((event) => event.type === "mcp-session-configuration" ? event.phase : ""), [
      "prepared",
      "failed",
    ]);
    const failed = events.at(-1);
    assert.ok(failed?.type === "mcp-session-configuration"
      && failed.adapterSupport.http === true
      && failed.adapterSupport.sse === false, JSON.stringify(failed));
    // The task-owned catalog intentionally preserves the operator's trusted
    // endpoint. Public event/error evidence must not repeat transport paths or
    // resolved values.
    const durableEventJson = JSON.stringify(store.listRunEvents(taskId));
    assert.equal(durableEventJson.includes("unsupported-secret-never-public"), false);
    assert.equal(durableEventJson.includes("private.invalid"), false);
    assert.equal(durableEventJson.includes("do-not-leak"), false);
    assert.equal(durableEventJson.includes("stream.private.invalid"), false);
    assert.equal(durableEventJson.includes("also-do-not-leak"), false);
    assert.equal(durableEventJson.includes(directory), false);
  } finally {
    await acpRuntime.shutdown();
    for (const [name, value] of Object.entries({
      SPAGHEDAG_CODEX_ACP_COMMAND: previous.command,
      SPAGHEDAG_FAKE_MCP_CAPTURE: previous.capture,
      SPAGHEDAG_FAKE_MCP_HTTP: previous.http,
      SPAGHEDAG_FAKE_MCP_SSE: previous.sse,
      SPAGHEDAG_MCP_RUNTIME_SECRET: previous.secret,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    restoreStore();
    store.close();
    fs.rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Kimi ACP v2 rejects client-supplied browser MCP before session admission", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-kimi-browser-capability-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const capture = path.join(directory, "must-not-create-session.jsonl");
  const previous = {
    command: process.env.SPAGHEDAG_KIMI_ACP_COMMAND,
    capture: process.env.SPAGHEDAG_FAKE_MCP_CAPTURE,
    http: process.env.SPAGHEDAG_FAKE_MCP_HTTP,
    sse: process.env.SPAGHEDAG_FAKE_MCP_SSE,
  };
  const taskId = randomUUID();
  const graph = graphFor([], "headless");
  graph.nodes = graph.nodes.map((node) => node.id === "agent"
    ? {
        ...node,
        config: {
          ...node.config,
          provider: "kimi",
          model: "kimi-code/k3-256k",
          runtime: "acp",
          mcpServers: { mode: "none", serverIds: [] },
        },
      }
    : node);
  process.env.SPAGHEDAG_KIMI_ACP_COMMAND = fakeAdapter(directory);
  process.env.SPAGHEDAG_FAKE_MCP_CAPTURE = capture;
  // Kimi ACP v2 advertises these shape capabilities, but its current engine
  // does not materialize any client-supplied MCP configuration for the model.
  process.env.SPAGHEDAG_FAKE_MCP_HTTP = "1";
  process.env.SPAGHEDAG_FAKE_MCP_SSE = "1";
  try {
    startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: "Use the task-frozen browser.",
      cwd: directory,
    });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "error");
    assert.equal(fs.existsSync(capture), false, "Kimi session.new must not run after effective capability rejection");
    const events = store.listRunEvents(taskId);
    const mcpEvents = events.filter((event) => event.type === "mcp-session-configuration");
    assert.deepEqual(mcpEvents.map((event) => event.type === "mcp-session-configuration" ? event.phase : ""), [
      "prepared",
      "failed",
    ]);
    assert.ok(mcpEvents.every((event) => event.type === "mcp-session-configuration"
      && event.adapterSupport.stdio === false
      && event.adapterSupport.http === false
      && event.adapterSupport.sse === false));
    assert.ok(events.some((event) => event.type === "node-end"
      && event.nodeId === "agent"
      && event.status === "error"
      && event.error === "mcp_adapter_configuration_unsupported: Kimi ACP v2 does not materialize client-supplied MCP servers into the model session"));
  } finally {
    await acpRuntime.shutdown();
    for (const [name, value] of Object.entries({
      SPAGHEDAG_KIMI_ACP_COMMAND: previous.command,
      SPAGHEDAG_FAKE_MCP_CAPTURE: previous.capture,
      SPAGHEDAG_FAKE_MCP_HTTP: previous.http,
      SPAGHEDAG_FAKE_MCP_SSE: previous.sse,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    restoreStore();
    store.close();
    fs.rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
