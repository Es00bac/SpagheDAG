import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore, type TaskTurnSteerIdentity } from "./durableStore.js";
import type { Graph, RunRecord, TaskCommandEnvelope } from "./types.js";

function graph(): Graph {
  return {
    id: randomUUID(),
    name: "steer test",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "agent",
        type: "model",
        label: "Claude",
        config: { provider: "claude", model: "claude-sonnet-4-6", runtime: "acp" },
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

function runRecord(taskId: string): RunRecord {
  const taskGraph = graph();
  return {
    id: taskId,
    graphId: taskGraph.id,
    graph: taskGraph,
    prompt: "initial",
    cwd: "/tmp",
    revision: 0,
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

function steerEnvelope(
  taskId: string,
  turnId: string,
  expectedRevision: number,
  prompt: string,
  commandId = randomUUID(),
): TaskCommandEnvelope & { intent: { type: "turn.steer"; turnId: string; nodeId: string; prompt: string } } {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId,
    expectedRevision,
    actor: "operator:test",
    intent: { type: "turn.steer", turnId, nodeId: "agent", prompt },
  };
}

function target(taskId: string, turnId: string): TaskTurnSteerIdentity & {
  mode: "immediate";
  availability: "ready";
} {
  return {
    taskId,
    turnId,
    nodeId: "agent",
    sessionKey: `${taskId}:agent`,
    backend: "claude",
    sessionId: `session_${randomUUID()}`,
    dispatchId: randomUUID(),
    generation: 1,
    mode: "immediate",
    availability: "ready",
  };
}

test("steer reserves one revision and exact replay never reinjects or stores raw prompt evidence", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-turn-steer-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const turnId = randomUUID();
  const exactTarget = target(taskId, turnId);
  const prompt = "  steer this exact turn 🚀\nkeep spacing  ";
  const envelope = steerEnvelope(taskId, turnId, 0, prompt);
  try {
    store.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 10);
    store.markTaskTurnDispatched(taskId, turnId, 11);
    const prepared = store.prepareTaskTurnSteerCommand({ envelope, target: exactTarget, at: 12 });
    assert.equal(prepared.shouldDispatch, true);
    assert.equal(prepared.command.status, "pending");
    assert.equal(prepared.command.revisionBefore, 0);
    assert.equal(prepared.command.revisionAfter, 1);
    assert.equal(store.getRun(taskId)?.revision, 1);
    const expectedBytes = Buffer.from(prompt, "utf8");
    const expectedHash = createHash("sha256").update(expectedBytes).digest("hex");
    assert.equal(prepared.effect?.intentHash.length, 64);
    assert.equal(prepared.effect?.redactedIntent && JSON.stringify(prepared.effect.redactedIntent).includes(prompt), false);
    assert.equal(prepared.events[0]?.payload.type, "turn-control");
    assert.deepEqual(
      prepared.events.map((event) => event.payload.type === "turn-control" ? event.payload.action : ""),
      ["steer-prepared"],
    );

    const replay = store.prepareTaskTurnSteerCommand({ envelope, target: exactTarget, at: 13 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.shouldDispatch, false);
    assert.equal(store.listEffects(taskId).length, 1);
    assert.equal(store.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "turn-control" && event.payload.action === "steer-prepared").length, 1);

    store.markTaskTurnSteerDispatched(envelope.commandId, exactTarget, {
      promptSha256: expectedHash,
      promptBytes: expectedBytes.byteLength,
    }, 14);
    const injected = store.settleTaskTurnSteerInjected(envelope.commandId, 15);
    assert.equal(injected.command.status, "applied");
    assert.deepEqual(injected.command.result, {
      turnId,
      nodeId: "agent",
      sessionId: exactTarget.sessionId,
      effectId: prepared.effect?.effectId,
      promptSha256: expectedHash,
      promptBytes: expectedBytes.byteLength,
      outcome: "injected",
      delivery: "adapter_accepted",
    });
    assert.equal(store.getRun(taskId)?.revision, 1, "settlement must not allocate another revision");
    assert.equal(store.getTaskTurn(turnId)?.status, "running", "steering creates no task turn or terminal boundary");
    assert.equal(store.getEffect(prepared.effect!.effectId)?.state, "succeeded");
    const serializedEvidence = JSON.stringify({
      events: store.listTaskEvents(taskId),
      effect: store.getEffect(prepared.effect!.effectId),
      transitions: store.listEffectTransitions(prepared.effect!.effectId),
    });
    assert.equal(serializedEvidence.includes(prompt), false, "event/effect ledgers must never contain raw steering text");
    assert.deepEqual(
      store.listTaskEvents(taskId)
        .filter((event) => event.payload.type === "turn-control")
        .map((event) => event.payload.type === "turn-control" ? event.payload.action : ""),
      ["steer-prepared", "steer-dispatched", "steer-injected"],
    );

    const appliedReplay = store.prepareTaskTurnSteerCommand({ envelope, at: 16 });
    assert.equal(appliedReplay.replayed, true);
    assert.equal(appliedReplay.shouldDispatch, false);
    assert.deepEqual(appliedReplay.command.result, injected.command.result);
    assert.equal(store.listEffects(taskId).length, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one steer per dispatch is fail-closed and promptRequired is a definitive non-injection", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-turn-steer-busy-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const turnId = randomUUID();
  const exactTarget = target(taskId, turnId);
  try {
    store.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 20);
    store.markTaskTurnDispatched(taskId, turnId, 21);
    const first = steerEnvelope(taskId, turnId, 0, "first");
    const prepared = store.prepareTaskTurnSteerCommand({ envelope: first, target: exactTarget, at: 22 });
    const second = store.prepareTaskTurnSteerCommand({
      envelope: steerEnvelope(taskId, turnId, 1, "second"),
      target: exactTarget,
      at: 23,
    });
    assert.equal(second.command.status, "rejected");
    assert.equal(second.command.error?.code, "steer_busy");
    assert.equal(store.getRun(taskId)?.revision, 1);
    store.markTaskTurnSteerDispatched(first.commandId, exactTarget, {
      promptSha256: createHash("sha256").update("first").digest("hex"),
      promptBytes: 5,
    }, 24);
    const rejected = store.rejectTaskTurnSteer(
      first.commandId,
      "steer_prompt_required",
      "no running provider turn",
      { outcome: "promptRequired", at: 25 },
    );
    assert.equal(rejected.command.status, "rejected");
    assert.equal(store.getEffect(prepared.effect!.effectId)?.state, "failed");
    const event = rejected.events[0]?.payload;
    assert.equal(event?.type, "turn-control");
    if (event?.type === "turn-control" && event.action === "steer-rejected") {
      assert.equal(event.outcome, "promptRequired");
      assert.equal(event.reason, "steer_prompt_required");
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook-modified steer preserves operator identity and binds exact adapter bytes before dispatch", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-turn-steer-effective-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const turnId = randomUUID();
  const exactTarget = target(taskId, turnId);
  const original = "operator steer";
  const effective = "frozen hook context\n\noperator steer";
  const envelope = steerEnvelope(taskId, turnId, 0, original);
  const activationId = `hookact_${"a".repeat(64)}`;
  try {
    store.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 20);
    store.markTaskTurnDispatched(taskId, turnId, 21);
    const prepared = store.prepareTaskTurnSteerCommand({ envelope, target: exactTarget, at: 22 });
    const originalBytes = Buffer.from(original, "utf8");
    const effectiveBytes = Buffer.from(effective, "utf8");
    const originalSha256 = createHash("sha256").update(originalBytes).digest("hex");
    const effectivePromptSha256 = createHash("sha256").update(effectiveBytes).digest("hex");
    store.bindTaskTurnSteerEffectivePrompt(envelope.commandId, {
      hookActivationId: activationId,
      effectivePromptSha256,
      effectivePromptBytes: effectiveBytes.byteLength,
    }, 23);
    assert.throws(() => store.markTaskTurnSteerDispatched(envelope.commandId, exactTarget, {
      promptSha256: originalSha256,
      promptBytes: originalBytes.byteLength,
    }, 24), /steer effective prompt evidence changed/);
    const dispatched = store.markTaskTurnSteerDispatched(envelope.commandId, exactTarget, {
      promptSha256: effectivePromptSha256,
      promptBytes: effectiveBytes.byteLength,
    }, 25);
    const dispatchedEvent = dispatched.events[0]?.payload;
    assert.equal(dispatchedEvent?.type, "turn-control");
    if (dispatchedEvent?.type === "turn-control" && dispatchedEvent.action === "steer-dispatched") {
      assert.equal(dispatchedEvent.promptSha256, originalSha256);
      assert.equal(dispatchedEvent.promptBytes, originalBytes.byteLength);
      assert.equal(dispatchedEvent.hookActivationId, activationId);
      assert.equal(dispatchedEvent.effectivePromptSha256, effectivePromptSha256);
      assert.equal(dispatchedEvent.effectivePromptBytes, effectiveBytes.byteLength);
    }
    const injected = store.settleTaskTurnSteerInjected(envelope.commandId, 26);
    assert.deepEqual(injected.command.result, {
      turnId,
      nodeId: "agent",
      sessionId: exactTarget.sessionId,
      effectId: prepared.effect?.effectId,
      promptSha256: originalSha256,
      promptBytes: originalBytes.byteLength,
      hookActivationId: activationId,
      effectivePromptSha256,
      effectivePromptBytes: effectiveBytes.byteLength,
      outcome: "injected",
      delivery: "adapter_accepted",
    });
    const serialized = JSON.stringify({
      effect: store.getEffect(prepared.effect!.effectId),
      events: store.listTaskEvents(taskId),
    });
    assert.equal(serialized.includes(original), false);
    assert.equal(serialized.includes(effective), false);
    const replay = store.prepareTaskTurnSteerCommand({ envelope, at: 27 });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.command.result, injected.command.result);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup abandons prepared steers but makes in-flight dispatches needs-operator without retry", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-turn-steer-recovery-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = randomUUID();
  const turnId = randomUUID();
  const exactTarget = target(taskId, turnId);
  const first = new DurableStore(database);
  const preparedEnvelope = steerEnvelope(taskId, turnId, 0, "safe prepared");
  first.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 30);
  first.markTaskTurnDispatched(taskId, turnId, 31);
  const prepared = first.prepareTaskTurnSteerCommand({ envelope: preparedEnvelope, target: exactTarget, at: 32 });
  first.close();

  const second = new DurableStore(database);
  try {
    assert.deepEqual(second.reconcileTaskTurnSteersAtStartup(), [preparedEnvelope.commandId]);
    assert.equal(second.getCommand(preparedEnvelope.commandId)?.status, "rejected");
    assert.equal(second.getCommand(preparedEnvelope.commandId)?.error?.code, "steer_not_dispatched_after_restart");
    assert.equal(second.getEffect(prepared.effect!.effectId)?.state, "abandoned");
    assert.deepEqual(second.reconcileTaskTurnSteersAtStartup(), []);

    const inFlightEnvelope = steerEnvelope(taskId, turnId, 1, "uncertain after send");
    const inFlightTarget = { ...exactTarget, dispatchId: randomUUID() };
    const inFlight = second.prepareTaskTurnSteerCommand({
      envelope: inFlightEnvelope,
      target: inFlightTarget,
      at: 33,
    });
    const bytes = Buffer.from(inFlightEnvelope.intent.prompt, "utf8");
    second.markTaskTurnSteerDispatched(inFlightEnvelope.commandId, inFlightTarget, {
      promptSha256: createHash("sha256").update(bytes).digest("hex"),
      promptBytes: bytes.byteLength,
    }, 34);
    second.close();

    const reopened = new DurableStore(database);
    try {
      assert.deepEqual(reopened.reconcileTaskTurnSteersAtStartup(), [inFlightEnvelope.commandId]);
      const pending = reopened.getCommand(inFlightEnvelope.commandId);
      assert.equal(pending?.status, "pending");
      assert.equal(pending?.error?.code, "steer_dispatch_uncertain");
      assert.equal(reopened.getEffect(inFlight.effect!.effectId)?.state, "needs_operator");
      assert.equal(reopened.getTaskRuntime(taskId)?.recoveryState, "needs_operator");
      assert.equal(reopened.getTaskRuntime(taskId)?.recoveryReason, "unsettled_effects");
      assert.deepEqual(reopened.reconcileTaskTurnSteersAtStartup(), []);
    } finally {
      reopened.close();
    }
  } finally {
    // second may already be closed; sqlite close is not idempotent.
    rmSync(directory, { recursive: true, force: true });
  }
});
