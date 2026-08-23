import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { DurableStore } from "./durableStore.js";
import { startAcpContinuation, startRun } from "./engine.js";
import { resolveInstructionResolution } from "./instructions.js";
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
    name: "Instruction dispatch test",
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
  throw new Error("instruction dispatch test task did not settle");
}

test("engine injects the same frozen stack into one-shot, ACP, and ACP continuation dispatches", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-instructions-engine-"));
  const project = path.join(directory, "project");
  const config = path.join(directory, "config");
  const database = path.join(directory, "state.sqlite");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "AGENTS.md"), "OLD FROZEN INSTRUCTION");
  const instructions = resolveInstructionResolution({
    cwd: project,
    env: { SPAGHEDAG_CONFIG_HOME: config },
    capturedAt: 1_000,
  });
  const store = new DurableStore(database);
  const restoreStore = installDurableStoreForTests(store);
  const originalKimiApi = providers["kimi-api"];
  const originalAcpRunTurn = acpRuntime.runTurn;
  const oneShotPrompts: string[] = [];
  const acpPrompts: string[] = [];
  const dispatchWasImmediatelyPreceded: boolean[] = [];
  try {
    providers["kimi-api"] = {
      id: "kimi-api-test",
      models: ["test-model"],
      async run(request: RunRequest) {
        oneShotPrompts.push(request.prompt);
        const taskId = request.prompt.includes("ONE SHOT TASK") ? oneShotTaskId : "unknown";
        dispatchWasImmediatelyPreceded.push(
          store.listRunEvents(taskId).at(-1)?.type === "instruction-delivery",
        );
        return {
          status: "ok",
          text: "one-shot complete",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    };
    acpRuntime.runTurn = async (options) => {
      acpPrompts.push(options.prompt);
      dispatchWasImmediatelyPreceded.push(
        store.listRunEvents(options.runId).at(-1)?.type === "instruction-delivery",
      );
      return {
        status: "ok",
        text: acpPrompts.length === 1 ? "ACP complete" : "continuation complete",
        usage: { inputTokens: 2, outputTokens: 2 },
      };
    };

    providerScheduler.clear("kimi-api");
    providerScheduler.clear("codex");

    const oneShotTaskId = randomUUID();
    const oneShotGraph = modelGraph("one-shot", "kimi-api", "test-model", "legacy");
    startRun({
      taskId: oneShotTaskId,
      graph: oneShotGraph,
      graphId: oneShotGraph.id,
      prompt: "ONE SHOT TASK",
      cwd: project,
      instructions,
    });
    await waitForTerminal(store, oneShotTaskId);

    const acpTaskId = randomUUID();
    const acpGraph = modelGraph("acp", "codex", "test-model", "acp");
    startRun({
      taskId: acpTaskId,
      graph: acpGraph,
      graphId: acpGraph.id,
      prompt: "ACP TASK",
      cwd: project,
      instructions,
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
    fs.writeFileSync(path.join(project, "AGENTS.md"), "NEW INSTRUCTION MUST NOT REPLACE SNAPSHOT");
    const changed = resolveInstructionResolution({
      cwd: project,
      env: { SPAGHEDAG_CONFIG_HOME: config },
      capturedAt: 2_000,
    });
    assert.notEqual(changed.digest, instructions.digest);

    startAcpContinuation({
      runId: acpTaskId,
      nodeId: "model",
      prompt: "CONTINUATION TASK",
    });
    await waitForTerminal(store, acpTaskId);

    assert.equal(oneShotPrompts.length, 1);
    assert.equal(acpPrompts.length, 2);
    for (const prompt of [...oneShotPrompts, ...acpPrompts]) {
      assert.equal(prompt.includes("OLD FROZEN INSTRUCTION"), true);
      assert.equal(prompt.includes("NEW INSTRUCTION MUST NOT REPLACE SNAPSHOT"), false);
      assert.equal(prompt.match(/BEGIN SPAGHEDAG FROZEN INSTRUCTION STACK/g)?.length, 1);
    }
    assert.equal(acpPrompts[1]?.includes("CONTINUATION TASK"), true);
    assert.deepEqual(dispatchWasImmediatelyPreceded, [true, true, true]);

    const oneShotDeliveries = store.listRunEvents(oneShotTaskId).filter(
      (event) => event.type === "instruction-delivery",
    );
    const acpDeliveries = store.listRunEvents(acpTaskId).filter(
      (event) => event.type === "instruction-delivery",
    );
    assert.equal(oneShotDeliveries.length, 1);
    assert.equal(acpDeliveries.length, 2);
    assert.ok([...oneShotDeliveries, ...acpDeliveries].every(
      (event) => event.type === "instruction-delivery" && event.digest === instructions.digest,
    ));

    const frozenBeforeClose = store.getRun(acpTaskId)?.instructions;
    assert.deepEqual(frozenBeforeClose, instructions);
  } finally {
    providers["kimi-api"] = originalKimiApi;
    acpRuntime.runTurn = originalAcpRunTurn;
    restoreStore();
    store.close();
  }

  const reopened = new DurableStore(database);
  try {
    const persisted = reopened.listRuns().find((run) => run.graphId === "acp");
    assert.deepEqual(persisted?.instructions, instructions);
  } finally {
    reopened.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

