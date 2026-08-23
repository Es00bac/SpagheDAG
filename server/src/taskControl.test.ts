import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { DurableStore } from "./durableStore.js";
import { kickPromptQueue } from "./engine.js";
import { installDurableStoreForTests, saveRun as saveActiveRun } from "./store.js";
import type {
  Graph,
  ExtensionInvocationRecord,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandIntent,
  TaskEventEnvelope,
  TaskReferenceRecord,
} from "./types.js";

function acpGraph(id = randomUUID()): Graph {
  return {
    id,
    name: "Task control test",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "agent",
        type: "model",
        label: "Agent",
        config: { provider: "codex", model: "gpt-5.3-codex", runtime: "acp" },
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

function runRecord(taskId: string, graph = acpGraph()): RunRecord {
  return {
    id: taskId,
    graphId: graph.id,
    graph,
    prompt: "initial operator prompt",
    cwd: "/tmp",
    revision: 0,
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

function command<T extends TaskCommandIntent>(
  taskId: string,
  expectedRevision: number,
  intent: T,
  commandId = randomUUID(),
): TaskCommandEnvelope & { intent: T } {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId,
    expectedRevision,
    actor: "operator:test",
    intent,
  };
}

function queuedReference(taskId: string, commandId: string): TaskReferenceRecord {
  return {
    id: randomUUID(),
    type: "project_file",
    taskId,
    association: {
      associationId: commandId,
      kind: "prompt_enqueue",
      commandId,
      nodeId: "agent",
    },
    provenance: { type: "project_file", scope: "task_workspace", path: "README.md" },
    snapshot: {
      sha256: "a".repeat(64),
      size: 4,
      mimeType: "text/plain",
      binary: false,
      truncated: false,
      storage: "inline_text",
      capturedAt: 10,
      includedTextBytes: 4,
      estimatedInputTokens: 1,
    },
    deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
    content: { kind: "text", text: "test" },
  };
}

function queuedInvocation(commandId: string): ExtensionInvocationRecord {
  return {
    invocationId: randomUUID(),
    associationId: commandId,
    extensionId: "skill:test/frozen",
    kind: "skill",
    name: "frozen-test",
    activation: "explicit",
    reason: "operator selected",
    catalogDigest: "b".repeat(64),
    entrySha256: "c".repeat(64),
    bundleSha256: "d".repeat(64),
    expansionEngine: "spaghedag.arguments/1",
    argsSha256: "e".repeat(64),
    argsBytes: 0,
    expandedArgsSha256: "e".repeat(64),
    renderedSha256: "f".repeat(64),
    renderedBytes: 12,
    selectedResourceIds: [],
    manifestOnlyResourceIds: [],
    support: "fully-supported",
    diagnostics: [],
    createdAt: 10,
  };
}

test("atomic FIFO commands survive stale active saves and exact interrupt is idempotent", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-task-control-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const run = runRecord(taskId);
  run.cwd = "/physical/original";
  run.learningProjectKey = "/learning/original";
  const turnId = randomUUID();
  const observed: TaskEventEnvelope[] = [];
  const unsubscribe = store.subscribeTaskEvents(taskId, (event) => observed.push(event));
  try {
    store.beginInitialTaskTurn(run, turnId, { nodeId: "input" }, 100);
    const staleActiveRecord = structuredClone(store.getRun(taskId)!);
    staleActiveRecord.learningProjectKey = "/stale/worktree";
    const enqueue = command(taskId, 0, {
      type: "prompt.enqueue",
      nodeId: "agent",
      prompt: "queued while the first turn is running",
    });
    const reference = queuedReference(taskId, enqueue.commandId);
    const invocation = queuedInvocation(enqueue.commandId);
    store.saveTaskReferences([reference]);
    const enqueued = store.enqueuePromptCommand({
      envelope: enqueue,
      referenceIds: [reference.id],
      extensionInvocations: [invocation],
      activeExtensionInvocationIds: [invocation.invocationId],
      graphExtensionInvocationIds: {},
      extensionImplicit: "allow",
      at: 101,
    });
    assert.equal(enqueued.command.status, "applied");
    assert.equal(enqueued.command.revisionAfter, 1);
    const replayed = store.enqueuePromptCommand({
      envelope: enqueue,
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 102,
    });
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.command.result, enqueued.command.result);

    const restore = installDurableStoreForTests(store);
    try {
      saveActiveRun(staleActiveRecord);
    } finally {
      restore();
    }
    assert.equal(store.getRun(taskId)?.revision, 1);
    assert.equal(store.getRun(taskId)?.learningProjectKey, "/learning/original");
    assert.deepEqual(store.getRun(taskId)?.referenceIds, [reference.id]);
    assert.deepEqual(
      store.getRun(taskId)?.extensionInvocations?.map((record) => record.invocationId),
      [invocation.invocationId],
    );

    const paused = store.setQueueModeCommand(command(taskId, 1, { type: "queue.pause" }), 103);
    assert.deepEqual(paused.command.result, {
      mode: "paused",
      admission: { state: "paused", reason: "queue_paused" },
      queued: 1,
      activeTurnId: turnId,
    });
    const resumed = store.setQueueModeCommand(command(taskId, 2, { type: "queue.resume" }), 104);
    assert.deepEqual(resumed.command.result, {
      mode: "running",
      admission: { state: "blocked", reason: "turn_active" },
      queued: 1,
      activeTurnId: turnId,
    });

    store.markTaskTurnDispatched(taskId, turnId, 105);
    const firstInterrupt = store.requestTurnInterruptCommand(
      command(taskId, 3, { type: "turn.interrupt", turnId }),
      106,
    );
    assert.deepEqual(firstInterrupt.command.result, { turnId, status: "cancelling", accepted: true });
    const secondInterrupt = store.requestTurnInterruptCommand(
      command(taskId, 4, { type: "turn.interrupt", turnId }),
      107,
    );
    assert.deepEqual(secondInterrupt.command.result, {
      turnId,
      status: "cancelling",
      accepted: true,
      noOp: true,
    });
    assert.equal(secondInterrupt.events.length, 0);
    assert.equal(
      store.listTaskEvents(taskId).filter((event) =>
        event.payload.type === "turn-control" && event.payload.action === "interrupt-requested").length,
      1,
    );

    const settlement = store.settleTaskTurn({
      taskId,
      turnId,
      status: "interrupted",
      finalOutput: "partial",
      totalUsage: { inputTokens: 2, outputTokens: 1 },
      reason: "operator_interrupt",
      recoveryState: "none",
      at: 108,
    });
    assert.deepEqual(settlement.map((event) => event.type), ["run-end", "turn-end"]);
    assert.equal(store.getTaskRuntime(taskId)?.executionState, "stopped");
    assert.equal(store.getTaskTurn(turnId)?.status, "interrupted");
    assert.equal(store.getTaskControlView(taskId)?.queue.reason, "session_unavailable");
    assert.equal(store.settleTaskTurn({
      taskId,
      turnId,
      status: "interrupted",
      finalOutput: "partial",
      totalUsage: { inputTokens: 2, outputTokens: 1 },
    }).length, 0);
    assert.ok(observed.some((event) => event.type === "prompt-queue"));
    assert.equal(observed.at(-1)?.type, "turn-end");

    const queueItemId = (enqueued.command.result as { queueItemId: string }).queueItemId;
    store.upsertAgentSession({
      key: `${taskId}:agent`,
      runId: taskId,
      nodeId: "agent",
      backend: "codex",
      agentSessionId: randomUUID(),
      cwd: "/tmp",
      status: "idle",
      protocolVersion: 1,
      capabilities: { sessionCapabilities: { resume: true } },
      createdAt: 109,
      updatedAt: 109,
    });
    const admitted = store.admitQueuedPrompt(taskId, queueItemId, {
      nodeId: "agent",
      provider: "codex",
      model: "gpt-5.3-codex",
    }, 110);
    assert.deepEqual(admitted?.item.extensionInvocationIds, [invocation.invocationId]);
    assert.ok(admitted?.run.extensionInvocations?.some((record) =>
      record.invocationId === invocation.invocationId));
  } finally {
    unsubscribe();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("successful settlement atomically writes run-end before authoritative turn-end", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-turn-settle-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const turnId = randomUUID();
  try {
    store.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 200);
    store.markTaskTurnDispatched(taskId, turnId, 201);
    const events = store.settleTaskTurn({
      taskId,
      turnId,
      status: "succeeded",
      finalOutput: "done",
      totalUsage: { inputTokens: 3, outputTokens: 4 },
      at: 202,
    });
    assert.deepEqual(events.map((event) => event.type), ["run-end", "turn-end"]);
    assert.ok(events[0]!.seq < events[1]!.seq);
    assert.equal(store.getRun(taskId)?.status, "ok");
    assert.equal(store.getTaskRuntime(taskId)?.executionState, "succeeded");
    assert.equal(store.getTaskRuntime(taskId)?.recoveryState, "none");
    assert.equal(store.getTaskControlView(taskId)?.activeTurn, undefined);
    store.upsertAgentSession({
      key: `${taskId}:agent`,
      runId: taskId,
      nodeId: "agent",
      backend: "codex",
      agentSessionId: randomUUID(),
      cwd: "/tmp",
      status: "idle",
      protocolVersion: 1,
      capabilities: { sessionCapabilities: { resume: true } },
      createdAt: 203,
      updatedAt: 203,
    });
    assert.equal(store.getTaskControlView(taskId)?.capabilities.sessionResume, "native");
    assert.equal(store.getTaskControlView(taskId)?.capabilities.interruptMode, "unsupported");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup closes a committed run-end/turn-end kill window without redispatch", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-turn-kill-window-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = randomUUID();
  const turnId = randomUUID();
  const first = new DurableStore(database);
  first.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 300);
  first.markTaskTurnDispatched(taskId, turnId, 301);
  first.appendTaskEvent(taskId, {
    type: "run-end",
    status: "ok",
    finalOutput: "committed",
    totalUsage: { inputTokens: 1, outputTokens: 1 },
  }, turnId);
  first.close();

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.markRunningRunsInterrupted(), [taskId]);
    assert.equal(reopened.getRun(taskId)?.status, "ok");
    assert.equal(reopened.getTaskTurn(turnId)?.status, "succeeded");
    const events = reopened.listTaskEvents(taskId);
    assert.equal(events.filter((event) => event.type === "run-end").length, 1);
    assert.equal(events.filter((event) => event.type === "turn-end").length, 1);
    assert.equal(reopened.getRun(taskId)?.events.filter((event) => event.type === "run-end").length, 1);
    assert.equal(events.at(-1)?.type, "turn-end");
    assert.deepEqual(reopened.markRunningRunsInterrupted(), []);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stale non-resumable ACP row blocks queued admission instead of opening a fresh session", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-queue-nonresumable-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const turnId = randomUUID();
  try {
    store.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 500);
    store.markTaskTurnDispatched(taskId, turnId, 501);
    store.settleTaskTurn({
      taskId,
      turnId,
      status: "succeeded",
      finalOutput: "idle",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      at: 502,
    });
    store.upsertAgentSession({
      key: `${taskId}:agent`,
      runId: taskId,
      nodeId: "agent",
      backend: "codex",
      agentSessionId: randomUUID(),
      cwd: "/tmp",
      status: "idle",
      protocolVersion: 1,
      capabilities: {},
      createdAt: 503,
      updatedAt: 503,
    });
    const enqueued = store.enqueuePromptCommand({
      envelope: command(taskId, 0, {
        type: "prompt.enqueue",
        nodeId: "agent",
        prompt: "must not become a fresh conversation",
      }),
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 504,
    });
    const queueItemId = (enqueued.command.result as { queueItemId: string }).queueItemId;
    kickPromptQueue(taskId);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (store.getTaskControlView(taskId)?.queue.reason === "session_not_resumable") break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(store.getPromptQueueItem(queueItemId)?.status, "queued");
    assert.equal(store.getTaskControlView(taskId)?.queue.admission, "blocked");
    assert.equal(store.getTaskControlView(taskId)?.queue.reason, "session_not_resumable");
    assert.equal(store.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "prompt-queue" && event.payload.action === "admitted").length, 0);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Kimi ACP session remains natively resumable across interrupt and process restart", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-kimi-restart-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = randomUUID();
  const graph = acpGraph();
  const agent = graph.nodes.find((node) => node.id === "agent")!;
  agent.config = { provider: "kimi", model: "kimi-code/k3-256k", runtime: "acp" };
  const session = {
    key: `${taskId}:agent`,
    runId: taskId,
    nodeId: "agent",
    backend: "kimi" as const,
    agentSessionId: randomUUID(),
    cwd: "/tmp",
    status: "idle" as const,
    protocolVersion: 1,
    capabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
    },
    sessionMode: "plan",
    createdAt: 700,
    updatedAt: 700,
  };
  const initialTurnId = randomUUID();
  const first = new DurableStore(database);
  let expectedRevision = 0;
  try {
    first.beginInitialTaskTurn(runRecord(taskId, graph), initialTurnId, { nodeId: "input" }, 700);
    first.markTaskTurnDispatched(taskId, initialTurnId, 701);
    first.settleTaskTurn({
      taskId,
      turnId: initialTurnId,
      status: "succeeded",
      finalOutput: "initial Kimi turn completed",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      at: 702,
    });
    first.upsertAgentSession(session);
    assert.equal(first.getTaskControlView(taskId)?.capabilities.sessionResume, "native");

    const interruptPrompt = command(taskId, expectedRevision, {
      type: "prompt.enqueue",
      nodeId: "agent",
      prompt: "turn that the operator interrupts",
    });
    const queued = first.enqueuePromptCommand({
      envelope: interruptPrompt,
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 703,
    });
    expectedRevision = queued.command.revisionAfter!;
    const queueItemId = (queued.command.result as { queueItemId: string }).queueItemId;
    const admitted = first.admitQueuedPrompt(taskId, queueItemId, {
      nodeId: "agent",
      provider: "kimi",
      model: "kimi-code/k3-256k",
    }, 704)!;
    first.markTaskTurnDispatched(taskId, admitted.turn.turnId, 705);
    first.settleTaskTurn({
      taskId,
      turnId: admitted.turn.turnId,
      status: "interrupted",
      finalOutput: "partial",
      totalUsage: { inputTokens: 2, outputTokens: 1 },
      reason: "operator_interrupt",
      recoveryState: "none",
      at: 706,
    });
    first.upsertAgentSession({ ...session, status: "closed", updatedAt: 707 });
  } finally {
    first.close();
  }

  const reopened = new DurableStore(database);
  const restore = installDurableStoreForTests(reopened);
  const originalRunTurn = acpRuntime.runTurn;
  let providerDispatches = 0;
  let restartedQueueItemId = "";
  try {
    acpRuntime.runTurn = async () => {
      providerDispatches += 1;
      return {
        status: "ok",
        text: "resumed through the verified load path",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    };
    assert.equal(reopened.getTaskControlView(taskId)?.capabilities.sessionResume, "native");
    const continuation = reopened.enqueuePromptCommand({
      envelope: command(taskId, expectedRevision, {
        type: "prompt.enqueue",
        nodeId: "agent",
        prompt: "continue after interrupt and restart",
      }),
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 708,
    });
    restartedQueueItemId = (continuation.command.result as { queueItemId: string }).queueItemId;
    kickPromptQueue(taskId);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (reopened.getPromptQueueItem(restartedQueueItemId)?.status === "succeeded") break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(providerDispatches, 1);
    assert.equal(reopened.getPromptQueueItem(restartedQueueItemId)?.status, "succeeded");
    assert.equal(reopened.getTaskControlView(taskId)?.queue.admission, "eligible");
    assert.equal(reopened.getTaskControlView(taskId)?.queue.reason, undefined);
    assert.equal(reopened.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "prompt-queue"
      && event.payload.action === "admitted"
      && event.payload.queueItemId === restartedQueueItemId).length, 1);
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restore();
    reopened.close();
  }

  const verified = new DurableStore(database);
  try {
    assert.equal(verified.getPromptQueueItem(restartedQueueItemId)?.status, "succeeded");
    assert.equal(verified.getTaskControlView(taskId)?.queue.reason, undefined);
    assert.equal(verified.getTaskControlView(taskId)?.capabilities.sessionResume, "native");
  } finally {
    verified.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a post-admission dispatch failure durably blocks later FIFO work instead of stranding it as eligible", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-queue-dispatch-failure-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const initialTurnId = randomUUID();
  try {
    store.beginInitialTaskTurn(runRecord(taskId), initialTurnId, { nodeId: "input" }, 550);
    store.markTaskTurnDispatched(taskId, initialTurnId, 551);
    store.settleTaskTurn({
      taskId,
      turnId: initialTurnId,
      status: "succeeded",
      finalOutput: "idle",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      at: 552,
    });
    store.upsertAgentSession({
      key: `${taskId}:agent`,
      runId: taskId,
      nodeId: "agent",
      backend: "codex",
      agentSessionId: randomUUID(),
      cwd: "/tmp",
      status: "idle",
      protocolVersion: 1,
      capabilities: { sessionCapabilities: { resume: true } },
      createdAt: 553,
      updatedAt: 553,
    });
    const first = store.enqueuePromptCommand({
      envelope: command(taskId, 0, {
        type: "prompt.enqueue",
        nodeId: "agent",
        prompt: "first queued prompt",
      }),
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 554,
    });
    const second = store.enqueuePromptCommand({
      envelope: command(taskId, 1, {
        type: "prompt.enqueue",
        nodeId: "agent",
        prompt: "second queued prompt",
      }),
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 555,
    });
    const firstId = (first.command.result as { queueItemId: string }).queueItemId;
    const secondId = (second.command.result as { queueItemId: string }).queueItemId;
    const admitted = store.admitQueuedPrompt(taskId, firstId, {
      nodeId: "agent",
      provider: "codex",
      model: "gpt-5.3-codex",
    }, 556);
    assert.ok(admitted);
    store.settleTaskTurn({
      taskId,
      turnId: admitted.turn.turnId,
      status: "failed",
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      reason: "dispatch_failed: provider process unavailable",
      recoveryState: "unavailable",
      at: 557,
    });

    assert.equal(store.getPromptQueueItem(firstId)?.status, "failed");
    assert.equal(store.getPromptQueueItem(secondId)?.status, "queued");
    assert.equal(store.getTaskControlView(taskId)?.queue.admission, "blocked");
    assert.equal(
      store.getTaskControlView(taskId)?.queue.reason,
      "dispatch_failed: provider process unavailable",
    );
    assert.equal(store.admitQueuedPrompt(taskId, secondId, {
      nodeId: "agent",
      provider: "codex",
      model: "gpt-5.3-codex",
    }, 558), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup requeue restores stopped and legacy pre-admission task states without blocking FIFO", () => {
  for (const scenario of ["stopped", "legacy"] as const) {
    const directory = mkdtempSync(path.join(tmpdir(), `spaghedag-requeue-${scenario}-`));
    const database = path.join(directory, "state.sqlite");
    const taskId = randomUUID();
    const first = new DurableStore(database);
    try {
      if (scenario === "stopped") {
        const initialTurnId = randomUUID();
        first.beginInitialTaskTurn(runRecord(taskId), initialTurnId, { nodeId: "input" }, 600);
        first.markTaskTurnDispatched(taskId, initialTurnId, 601);
        first.settleTaskTurn({
          taskId,
          turnId: initialTurnId,
          status: "interrupted",
          finalOutput: "operator stopped",
          totalUsage: { inputTokens: 1, outputTokens: 0 },
          reason: "operator_interrupt",
          recoveryState: "none",
          at: 602,
        });
      } else {
        const legacy = runRecord(taskId);
        legacy.status = "ok";
        legacy.finalOutput = "legacy complete";
        legacy.endedAt = 602;
        first.saveRun(legacy);
        first.appendTaskEvent(taskId, {
          type: "run-end",
          status: "ok",
          finalOutput: legacy.finalOutput,
          totalUsage: legacy.totalUsage,
        }, randomUUID());
      }
      first.upsertAgentSession({
        key: `${taskId}:agent`,
        runId: taskId,
        nodeId: "agent",
        backend: "codex",
        agentSessionId: randomUUID(),
        cwd: "/tmp",
        status: "idle",
        protocolVersion: 1,
        capabilities: { sessionCapabilities: { resume: true } },
        createdAt: 603,
        updatedAt: 603,
      });
      const receipt = first.enqueuePromptCommand({
        envelope: command(taskId, 0, {
          type: "prompt.enqueue",
          nodeId: "agent",
          prompt: `${scenario} queued prompt`,
        }),
        referenceIds: [],
        extensionInvocations: [],
        activeExtensionInvocationIds: [],
        graphExtensionInvocationIds: {},
        extensionImplicit: "deny",
        at: 604,
      });
      const queueItemId = (receipt.command.result as { queueItemId: string }).queueItemId;
      const admitted = first.admitQueuedPrompt(taskId, queueItemId, {
        nodeId: "agent",
        provider: "codex",
        model: "gpt-5.3-codex",
      }, 605);
      assert.ok(admitted);
      first.close();

      const reopened = new DurableStore(database);
      try {
        assert.deepEqual(reopened.markRunningRunsInterrupted(), [taskId]);
        assert.equal(reopened.getRun(taskId)?.status, scenario === "stopped" ? "stopped" : "ok");
        assert.equal(reopened.getPromptQueueItem(queueItemId)?.status, "queued");
        assert.equal(reopened.getTaskControlView(taskId)?.queue.admission, "eligible");
        assert.deepEqual(reopened.markRunningRunsInterrupted(), []);
      } finally {
        reopened.close();
      }
    } finally {
      try {
        first.close();
      } catch {
        // The successful path already closes the simulated pre-crash process.
      }
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("startup returns an undispatched queued prompt to the same FIFO receipt and auto-admits once", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-queue-requeue-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = randomUUID();
  const initialTurnId = randomUUID();
  const first = new DurableStore(database);
  const run = runRecord(taskId);
  first.beginInitialTaskTurn(run, initialTurnId, { nodeId: "input" }, 400);
  first.markTaskTurnDispatched(taskId, initialTurnId, 401);
  const selectedNodeEvent = {
    type: "node-start",
    nodeId: "agent",
    provider: "codex",
    model: "gpt-5.3-codex",
    ts: 401,
  } as const;
  first.appendTaskEvent(taskId, selectedNodeEvent, initialTurnId);
  const selectedRun = first.getRun(taskId)!;
  selectedRun.events.push(selectedNodeEvent);
  first.saveRun(selectedRun);
  first.settleTaskTurn({
    taskId,
    turnId: initialTurnId,
    status: "succeeded",
    finalOutput: "initial done",
    totalUsage: { inputTokens: 1, outputTokens: 1 },
    at: 402,
  });
  first.upsertAgentSession({
    key: `${taskId}:agent`,
    runId: taskId,
    nodeId: "agent",
    backend: "codex",
    agentSessionId: randomUUID(),
    cwd: "/tmp",
    status: "idle",
    protocolVersion: 1,
    capabilities: { sessionCapabilities: { resume: true } },
    createdAt: 403,
    updatedAt: 403,
  });
  const enqueue = command(taskId, 0, {
    type: "prompt.enqueue",
    nodeId: "agent",
    prompt: "resume this exact session",
  });
  const enqueued = first.enqueuePromptCommand({
    envelope: enqueue,
    referenceIds: [],
    extensionInvocations: [],
    activeExtensionInvocationIds: [],
    graphExtensionInvocationIds: {},
    extensionImplicit: "deny",
    at: 404,
  });
  const queueItemId = (enqueued.command.result as { queueItemId: string }).queueItemId;
  const admission = first.admitQueuedPrompt(taskId, queueItemId, {
    nodeId: "agent",
    provider: "codex",
    model: "gpt-5.3-codex",
  }, 405)!;
  assert.equal(admission.item.ordinal, 1);
  first.close();

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.markRunningRunsInterrupted(), [taskId]);
    const item = reopened.getPromptQueueItem(queueItemId);
    assert.equal(item?.status, "queued");
    assert.equal(item?.ordinal, 1);
    assert.equal(item?.admittedTurnId, undefined);
    assert.equal(reopened.getTaskTurn(admission.turn.turnId)?.status, "interrupted");
    assert.equal(reopened.getTaskTurn(admission.turn.turnId)?.reason, "crash_before_dispatch_requeued");
    assert.equal(reopened.getRun(taskId)?.status, "ok");
    assert.equal(reopened.getCommand(enqueue.commandId)?.status, "applied");
    assert.equal(reopened.getCommand(enqueue.commandId)?.revisionAfter, 1);
    assert.equal(reopened.getTaskControlView(taskId)?.queue.admission, "eligible");
    assert.deepEqual(reopened.markRunningRunsInterrupted(), []);
    assert.equal(reopened.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "turn-end"
      && event.payload.turnId === admission.turn.turnId).length, 1);

    const originalRunTurn = acpRuntime.runTurn;
    const restore = installDurableStoreForTests(reopened);
    let dispatches = 0;
    try {
      acpRuntime.runTurn = async () => {
        dispatches += 1;
        return {
          status: "ok",
          text: "resumed exactly once",
          usage: { inputTokens: 2, outputTokens: 3 },
        };
      };
      kickPromptQueue(taskId);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (reopened.getPromptQueueItem(queueItemId)?.status === "succeeded") break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(
        reopened.getPromptQueueItem(queueItemId)?.status,
        "succeeded",
        JSON.stringify({
          control: reopened.getTaskControlView(taskId),
          events: reopened.listTaskEvents(taskId).slice(-8).map((event) => event.payload),
        }),
      );
      assert.equal(dispatches, 1);
      assert.equal(reopened.listTaskEvents(taskId).filter((event) =>
        event.payload.type === "prompt-queue"
        && event.payload.action === "admitted"
        && event.payload.queueItemId === queueItemId).length, 2);
    } finally {
      acpRuntime.runTurn = originalRunTurn;
      restore();
    }
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
