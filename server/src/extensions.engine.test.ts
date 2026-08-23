import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { DurableStore } from "./durableStore.js";
import { startAcpContinuation, startRun } from "./engine.js";
import { resolveExtensionCatalog, resolveExtensionInvocations } from "./extensions.js";
import { providers } from "./providers/index.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, ProviderId, RunRequest } from "./types.js";

function modelGraph(
  id: string,
  provider: ProviderId,
  model: string,
  runtime: "legacy" | "acp",
): Graph {
  return {
    id,
    name: "Extension dispatch test",
    nodes: [
      { id: "in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "model",
        type: "model",
        label: "Model",
        config: { provider, model, runtime },
        position: { x: 0, y: 100 },
      },
      { id: "out", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "in-model", from: "in", to: "model", kind: "success" },
      { id: "model-out", from: "model", to: "out", kind: "success" },
    ],
  };
}

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("extension dispatch test task did not settle");
}

test("engine delivers frozen extensions to legacy and ACP continuation while implicit deny advertises nothing", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-extensions-engine-"));
  const project = path.join(directory, "project");
  const config = path.join(directory, "config");
  const home = path.join(directory, "home");
  const admin = path.join(directory, "admin");
  const blobs = path.join(directory, "blobs");
  const database = path.join(directory, "state.sqlite");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  fs.mkdirSync(path.join(config, "spaghedag/skills/dispatch-proof"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(config, "spaghedag/skills/dispatch-proof/SKILL.md"), [
    "---",
    "name: dispatch-proof",
    "description: UNIQUE DISPATCH DESCRIPTION FOR ENGINE PROOF",
    "---",
    "UNIQUE FROZEN EXTENSION BODY FOR ENGINE PROOF",
    "",
  ].join("\n"));
  const env = {
    SPAGHEDAG_CONFIG_HOME: config,
    SPAGHEDAG_EXTENSION_BLOB_DIR: blobs,
  };
  const catalog = resolveExtensionCatalog({
    cwd: project,
    projectTrusted: true,
    homeDir: home,
    adminRoot: admin,
    env,
    frozen: true,
    taskId: "engine-catalog",
  });
  const entry = catalog.entries.find((item) => item.name === "dispatch-proof")!;
  const legacyRecords = resolveExtensionInvocations({
    catalog,
    prompt: "legacy explicit",
    associationId: "legacy-turn",
    selection: { explicit: [{ extensionId: entry.id }], implicit: "deny" },
    env,
  });
  const continuationRecords = resolveExtensionInvocations({
    catalog,
    prompt: "continuation explicit",
    associationId: "continuation-turn",
    selection: { explicit: [{ extensionId: entry.id }], implicit: "deny" },
    env,
  });
  const failedRecords = resolveExtensionInvocations({
    catalog,
    prompt: "failed explicit",
    associationId: "failed-turn",
    selection: { explicit: [{ extensionId: entry.id, argsRaw: "corrupt-delivery" }], implicit: "deny" },
    env,
  });

  const store = new DurableStore(database);
  const restoreStore = installDurableStoreForTests(store);
  const originalKimiApi = providers["kimi-api"];
  const originalAcpRunTurn = acpRuntime.runTurn;
  const previousBlobDirectory = process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
  const legacyPrompts: string[] = [];
  const acpPrompts: string[] = [];
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = blobs;
  try {
    providers["kimi-api"] = {
      id: "kimi-api-extension-test",
      models: ["test-model"],
      async run(request: RunRequest) {
        legacyPrompts.push(request.prompt);
        return {
          status: "ok",
          text: "legacy complete",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    };
    acpRuntime.runTurn = async (options) => {
      acpPrompts.push(options.prompt);
      return {
        status: "ok",
        text: acpPrompts.length === 1 ? "ACP initial complete" : "ACP continuation complete",
        usage: { inputTokens: 2, outputTokens: 2 },
      };
    };
    providerScheduler.clear("kimi-api");
    providerScheduler.clear("codex");

    const legacyTaskId = randomUUID();
    const legacyGraph = modelGraph("extensions-legacy", "kimi-api", "test-model", "legacy");
    startRun({
      taskId: legacyTaskId,
      graph: legacyGraph,
      graphId: legacyGraph.id,
      prompt: "LEGACY RAW TASK",
      cwd: project,
      extensions: catalog,
      extensionInvocations: legacyRecords,
      activeExtensionInvocationIds: legacyRecords.map((record) => record.invocationId),
      activeExtensionImplicit: "deny",
    });
    await waitForTerminal(store, legacyTaskId);

    fs.unlinkSync(path.join(blobs, failedRecords[0]!.renderedSha256));
    const failedTaskId = randomUUID();
    startRun({
      taskId: failedTaskId,
      graph: legacyGraph,
      graphId: legacyGraph.id,
      prompt: "FAILED RAW TASK",
      cwd: project,
      extensions: catalog,
      extensionInvocations: failedRecords,
      activeExtensionInvocationIds: failedRecords.map((record) => record.invocationId),
      activeExtensionImplicit: "deny",
    });
    await waitForTerminal(store, failedTaskId);

    const acpTaskId = randomUUID();
    const acpGraph = modelGraph("extensions-acp", "codex", "test-model", "acp");
    startRun({
      taskId: acpTaskId,
      graph: acpGraph,
      graphId: acpGraph.id,
      prompt: "ACP DENY RAW TASK",
      cwd: project,
      extensions: catalog,
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      activeExtensionImplicit: "deny",
    });
    await waitForTerminal(store, acpTaskId);

    const now = Date.now();
    store.upsertAgentSession({
      key: `${acpTaskId}:model`,
      runId: acpTaskId,
      nodeId: "model",
      backend: "codex",
      agentSessionId: "native-session",
      cwd: project,
      status: "idle",
      protocolVersion: 1,
      capabilities: {},
      createdAt: now,
      updatedAt: now,
    });
    fs.rmSync(path.join(config, "spaghedag/skills/dispatch-proof"), { recursive: true, force: true });
    startAcpContinuation({
      runId: acpTaskId,
      nodeId: "model",
      prompt: "ACP EXPLICIT CONTINUATION",
      extensionInvocations: continuationRecords,
      extensionImplicit: "deny",
    });
    await waitForTerminal(store, acpTaskId);

    assert.equal(legacyPrompts.length, 1);
    assert.equal(acpPrompts.length, 2);
    assert.match(legacyPrompts[0] ?? "", /UNIQUE FROZEN EXTENSION BODY FOR ENGINE PROOF/);
    assert.match(legacyPrompts[0] ?? "", /LEGACY RAW TASK/);
    assert.equal(acpPrompts[0]?.includes("dispatch-proof"), false);
    assert.equal(acpPrompts[0]?.includes("UNIQUE DISPATCH DESCRIPTION FOR ENGINE PROOF"), false);
    assert.equal(acpPrompts[0]?.includes("UNIQUE FROZEN EXTENSION BODY FOR ENGINE PROOF"), false);
    assert.match(acpPrompts[0] ?? "", /ACP DENY RAW TASK/);
    assert.match(acpPrompts[1] ?? "", /UNIQUE FROZEN EXTENSION BODY FOR ENGINE PROOF/);
    assert.match(acpPrompts[1] ?? "", /ACP EXPLICIT CONTINUATION/);

    const legacyEvents = store.listRunEvents(legacyTaskId);
    const failedEvents = store.listRunEvents(failedTaskId);
    const acpEvents = store.listRunEvents(acpTaskId);
    const acpTaskEvents = store.listTaskEvents(acpTaskId);
    assert.ok(legacyEvents.some((event) => event.type === "extension-catalog-delivery"
      && event.candidateIds.length === 0 && event.selectedIds.includes(entry.id)));
    assert.ok(acpEvents.some((event) => event.type === "extension-catalog-delivery"
      && event.candidateIds.length === 0 && event.selectedIds.length === 0));
    assert.ok(acpEvents.some((event) => event.type === "extension-invocation"
      && event.phase === "delivered" && event.extensionId === entry.id));
    assert.ok(acpEvents.some((event) => event.type === "extension-invocation"
      && event.phase === "completed" && event.extensionId === entry.id));
    const continuationPrepared = acpTaskEvents.find((event) => event.payload.type === "extension-invocation"
      && event.payload.phase === "prepared"
      && event.payload.invocationId === continuationRecords[0]?.invocationId);
    const continuationAdmission = acpTaskEvents.find((event) => event.payload.type === "turn-state"
      && event.payload.status === "admitted"
      && event.payload.nodeId === "model");
    const priorTurnEvent = continuationAdmission === undefined
      ? undefined
      : acpTaskEvents.filter((event) => event.seq < continuationAdmission.seq).at(-1);
    const continuedTurnStart = acpTaskEvents.find((event) => event.payload.type === "agent-turn-start"
      && event.payload.continued);
    const continuationCatalog = acpTaskEvents.find((event) => event.payload.type === "extension-catalog-delivery"
      && continuationPrepared !== undefined
      && event.seq > continuationPrepared.seq);
    const continuationInstructions = acpTaskEvents.find((event) => event.payload.type === "instruction-delivery"
      && continuedTurnStart !== undefined
      && event.seq > continuedTurnStart.seq);
    const continuationDelivered = acpTaskEvents.find((event) => event.payload.type === "extension-invocation"
      && event.payload.phase === "delivered"
      && event.payload.invocationId === continuationRecords[0]?.invocationId);
    const continuationCompleted = acpTaskEvents.find((event) => event.payload.type === "extension-invocation"
      && event.payload.phase === "completed"
      && event.payload.invocationId === continuationRecords[0]?.invocationId);
    assert.ok(priorTurnEvent);
    assert.ok(continuationAdmission);
    assert.ok(continuationPrepared);
    assert.ok(continuedTurnStart);
    assert.ok(continuationCatalog);
    assert.ok(continuationInstructions);
    assert.ok(continuationDelivered);
    assert.ok(continuationCompleted);
    assert.ok(continuationPrepared.seq < continuedTurnStart.seq,
      "extension admission must be journaled before the continued agent turn starts");
    assert.notEqual(continuationAdmission.turnId, priorTurnEvent.turnId);
    assert.equal(continuationPrepared.turnId, continuationAdmission.turnId);
    for (const event of [
      continuedTurnStart,
      continuationCatalog,
      continuationInstructions,
      continuationDelivered,
      continuationCompleted,
    ]) {
      assert.equal(event.turnId, continuationPrepared.turnId);
    }
    assert.equal(failedEvents.some((event) => event.type === "extension-invocation"
      && event.phase === "delivered"), false);
    assert.ok(failedEvents.some((event) => event.type === "extension-invocation"
      && event.phase === "failed"
      && event.diagnostic?.code === "EXTENSION_DELIVERY_PREPARATION_FAILED"));
    assert.equal(JSON.stringify(failedEvents).includes(directory), false);
    assert.deepEqual(store.getRun(acpTaskId)?.extensions, catalog);
    assert.deepEqual(store.getRun(acpTaskId)?.activeExtensionInvocationIds, continuationRecords.map(
      (record) => record.invocationId,
    ));
    assert.equal(store.getRun(acpTaskId)?.activeExtensionImplicit, "deny");
  } finally {
    providers["kimi-api"] = originalKimiApi;
    acpRuntime.runTurn = originalAcpRunTurn;
    if (previousBlobDirectory === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previousBlobDirectory;
    restoreStore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
