import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import { getProviderInfo } from "./providers/index.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, McpCatalog, McpServerEntry, PermissionPolicy, ProviderId } from "./types.js";

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("model-map runtime test did not settle");
}

function fakeProviderBinary(directory: string, name: string, output: string): void {
  const file = path.join(directory, name);
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${output.replaceAll("'", "'\\''")}'\n`);
  fs.chmodSync(file, 0o755);
}

function graphFor(taskId: string, mcpServerId?: string): Graph {
  return {
    id: `model-map-runtime-${taskId}`,
    name: "Visible model map runtime",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      { id: "profile", type: "task-profile", label: "Visible subject", config: {}, position: { x: -420, y: 0 } },
      {
        id: "candidates",
        type: "typed-list",
        label: "Visible candidates",
        config: {
          typedList: {
            itemType: "model-candidate",
            items: [
              { id: "candidate-kimi", value: { provider: "kimi", model: "kimi-code/k3-256k", effort: "high" } },
              { id: "candidate-codex", value: { provider: "codex", model: "gpt-5.6-terra", effort: "high" } },
              { id: "candidate-claude", value: { provider: "claude", model: "sonnet", effort: "high" } },
            ],
          },
        },
        position: { x: -420, y: 220 },
      },
      {
        id: "take-two",
        type: "list-slice",
        label: "Take top two",
        config: { listSlice: { itemType: "model-candidate", start: 0, count: 2 } },
        position: { x: -210, y: 220 },
      },
      {
        id: "map",
        type: "model-map",
        label: "Map selected models",
        config: {
          modelMap: { stage: "propose", maxCandidates: 16, maxParallel: 2, failurePolicy: "require-all" },
          ...(mcpServerId
            ? { mcpServers: { mode: "explicit", serverIds: [mcpServerId] } as const }
            : {}),
        },
        position: { x: 0, y: 220 },
      },
      { id: "inspect", type: "monitor", label: "Inspect typed results", config: {}, position: { x: 420, y: 80 } },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 420, y: 300 } },
    ],
    edges: [
      { id: "control-in", from: "in", to: "map", kind: "success", channel: "control", dataType: "control" },
      { id: "control-complete", from: "map", sourceHandle: "complete", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "subject", from: "profile", sourceHandle: "prompt", to: "map", targetHandle: "subject", kind: "success", channel: "data", dataType: "text" },
      { id: "candidate-source", from: "candidates", sourceHandle: "list", to: "take-two", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "model-candidate" } },
      { id: "candidates", from: "take-two", sourceHandle: "list", to: "map", targetHandle: "candidates", kind: "success", channel: "data", dataType: { kind: "list", item: "model-candidate" } },
      { id: "results", from: "map", sourceHandle: "results", to: "inspect", targetHandle: "value", kind: "success", channel: "data", dataType: { kind: "list", item: "model-result" } },
    ],
  };
}

test("list-slice visibly bounds model-map lanes and preserves typed lane order", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-model-map-"));
  const binaries = path.join(directory, "bin");
  fs.mkdirSync(binaries);
  fakeProviderBinary(binaries, "claude", '{"loggedIn":false}');
  fakeProviderBinary(binaries, "codex", "Logged in");
  fakeProviderBinary(binaries, "kimi", "source=oauth");
  const previousPath = process.env.PATH;
  process.env.PATH = `${binaries}:${previousPath ?? ""}`;
  await getProviderInfo(true);

  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const calls: Array<{
    provider: ProviderId;
    model: string;
    prompt: string;
    permissionPolicy: PermissionPolicy;
    mcp?: { catalogDigest: string; entries: McpServerEntry[] };
  }> = [];
  acpRuntime.runTurn = async (request) => {
    const provider = request.backend as ProviderId;
    if (!request.model || !request.permissionPolicy) {
      throw new Error("model-map must dispatch an explicit model and permission policy");
    }
    calls.push({
      provider,
      model: request.model,
      prompt: request.prompt,
      permissionPolicy: request.permissionPolicy,
      ...(request.mcp ? { mcp: structuredClone(request.mcp) } : {}),
    });
    const delay = provider === "kimi" ? 15 : 1;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    const text = `${provider}/${request.model} independent proposal`;
    return { status: "ok", text, usage: { inputTokens: 7, outputTokens: 11 }, usageKnown: { inputTokens: true, outputTokens: true } };
  };
  providerScheduler.clear("kimi");
  providerScheduler.clear("codex");

  const taskId = randomUUID();
  const mcpServerId = randomUUID();
  const graph = graphFor(taskId, mcpServerId);
  const now = Date.now();
  const mcpEntry: McpServerEntry = {
    serverId: mcpServerId,
    name: "model-map-tools",
    scope: "user",
    enabled: true,
    transport: { type: "stdio", command: process.execPath, args: [], env: [] },
    timeoutMs: 5_000,
    source: "configured",
    serverRevision: 1,
    configDigest: "1".repeat(64),
    readiness: { state: "ready", missingEnvironmentVariables: [], evidence: "static_validation", checkedAt: now },
    createdAt: now,
    updatedAt: now,
  };
  const mcp: McpCatalog = {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: true,
    taskId,
    revision: 1,
    capturedAt: now,
    digest: "2".repeat(64),
    entries: [mcpEntry],
    selectedServerIds: [mcpServerId],
    conflicts: [],
    warnings: [{ code: "mcp_timeout_advisory_only", message: "timeoutMs is advisory only in ACP V1", serverId: mcpServerId }],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: { maxServers: 128, maxSelectedServers: 16, maxNameBytes: 64, maxArgs: 64, maxArgBytes: 4096, maxBindings: 64, maxUrlBytes: 4096 },
  };
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    startRun({ taskId, graph, graphId: graph.id, prompt: "Compare two implementation approaches", cwd: directory, mcp });
    await waitForTerminal(store, taskId);
    assert.equal(store.getRun(taskId)?.status, "ok");
    assert.deepEqual(calls.map((call) => `${call.provider}/${call.model}`).sort(), [
      "codex/gpt-5.6-terra",
      "kimi/kimi-code/k3-256k",
    ]);
    assert.ok(calls.every((call) => call.prompt.includes("Do not edit files")));
    assert.ok(calls.every((call) => call.permissionPolicy === "deny"));
    assert.ok(calls.every((call) => call.mcp?.catalogDigest === mcp.digest));
    assert.ok(calls.every((call) => call.mcp?.entries.length === 1
      && call.mcp.entries[0]?.serverId === mcpServerId));

    const events = store.listRunEvents(taskId);
    const started = events.find((event) => event.type === "model-map-started");
    assert.ok(started && started.type === "model-map-started");
    if (started?.type === "model-map-started") {
      assert.equal(started.maxParallel, 2);
      assert.deepEqual(started.candidates.map((candidate) => candidate.sourceItemId), ["candidate-kimi", "candidate-codex"]);
    }
    const laneEvents = events.filter((event) => event.type === "model-map-result");
    assert.equal(laneEvents.length, 2);
    assert.deepEqual(laneEvents.map((event) => event.type === "model-map-result" ? event.lane : 0).sort(), [1, 2]);
    assert.ok(events.some((event) => event.type === "route-decision" && event.nodeId === "map" && event.branch === "complete"));

    const resultEvent = events.find((event) => event.type === "routing-value" && event.nodeId === "map" && event.port === "results");
    assert.ok(resultEvent && resultEvent.type === "routing-value");
    if (resultEvent?.type === "routing-value") {
      const value = resultEvent.value as { itemType: string; items: Array<{ id: string; value: { sourceItemId: string; provider: string; status: string } }> };
      assert.equal(value.itemType, "model-result");
      assert.deepEqual(value.items.map((item) => item.value.sourceItemId), ["candidate-kimi", "candidate-codex"]);
      assert.deepEqual(value.items.map((item) => item.value.provider), ["kimi", "codex"]);
      assert.ok(value.items.every((item) => item.id.startsWith("modelresult_") && item.value.status === "ok"));
    }
    assert.ok(events.some((event) => event.type === "node-start" && event.nodeId.startsWith("map/lane-")));
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    process.env.PATH = previousPath;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
