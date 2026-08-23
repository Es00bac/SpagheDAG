import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  DurableStore,
  type PrepareHookActivationInput,
} from "./durableStore.js";
import { reduceHookCohort } from "./hookReducer.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import type {
  Graph,
  HookCoverageEvidence,
  PluginHookInput,
  PluginHookSubject,
  RunRecord,
  TaskHookLimits,
  TaskHookPlanEntry,
} from "./types.js";

const DIGEST = "a".repeat(64);
const PLAN_DIGEST = "b".repeat(64);
const LIMITS: TaskHookLimits = {
  maxEntries: 8,
  maxActivationsPerTurn: 1,
  maxConcurrentRuns: 2,
  maxInputBytes: 64 * 1024,
  maxOutputBytes: 64 * 1024,
  maxContextBytes: 16 * 1024,
  maxStopContinuationsPerActivation: 1,
  maxListItems: 100,
};

function graph(): Graph {
  return {
    id: randomUUID(),
    name: "hook journal",
    nodes: [{ id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } }],
    edges: [],
  };
}

function runRecord(taskId: string): RunRecord {
  const taskGraph = graph();
  return {
    id: taskId,
    graphId: taskGraph.id,
    graph: taskGraph,
    prompt: "operator prompt",
    cwd: os.tmpdir(),
    revision: 0,
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

function entry(event: TaskHookPlanEntry["event"], required = false): TaskHookPlanEntry {
  return {
    frozenOrder: 0,
    pluginId: randomUUID(),
    revisionId: `plugrev_${"c".repeat(64)}`,
    bundleSha256: "d".repeat(64),
    hookId: `hook_${"e".repeat(64)}`,
    hookDefinitionDigest: "f".repeat(64),
    trustDigest: "1".repeat(64),
    event,
    matcher: { grammar: "exact-or-star-v1" },
    required,
    trust: "trusted",
    environmentReferenceNames: [],
    timeoutMs: 1_000,
    maxOutputBytes: 8_192,
    maxContextBytes: 4_096,
    support: "ready",
  };
}

function preparedInput(input: {
  activationId?: string;
  taskId: string;
  turnId: string;
  subject: PluginHookSubject;
  event?: "UserPromptSubmit" | "Stop";
  coverage?: HookCoverageEvidence;
  required?: boolean;
  dispatchId?: string;
}): PrepareHookActivationInput {
  const activationId = input.activationId ?? `hookact_${randomUUID().replaceAll("-", "")}`;
  const event = input.event ?? "UserPromptSubmit";
  const coverage = input.coverage ?? {
    path: "provider_prompt",
    coverage: "host_exact",
    controls: ["observe", "add_context", "deny"],
    contextDelivery: "current_prompt",
    reason: "test",
  };
  const planEntry = entry(event, input.required);
  const hookInput: PluginHookInput = {
    protocol: "spaghedag.hook-input",
    version: 1,
    activationId,
    runId: `hookrun_${randomUUID().replaceAll("-", "")}`,
    taskId: input.taskId,
    turnId: input.turnId,
    generation: 1,
    event,
    cwdIdentity: `cwd_${DIGEST}`,
    pluginDigest: DIGEST,
    hookPlanDigest: PLAN_DIGEST,
    coverage,
    subject: input.subject,
  };
  const originalInput = input.subject.type === "prompt" ? input.subject.prompt : { status: "ok" };
  const subjectId = input.subject.type === "prompt"
    ? `prompt:${input.subject.associationId}`
    : input.subject.type === "stop"
      ? `stop:${input.subject.dispatchId}`
      : `subject:${sha256(canonicalJson(input.subject))}`;
  return {
    activationId,
    taskId: input.taskId,
    event,
    subjectId,
    subjectSha256: sha256(canonicalJson(input.subject)),
    scopeKey: `turn:${input.turnId}`,
    turnId: input.turnId,
    nodeId: "agent",
    logicalSessionId: `${input.taskId}:agent`,
    sessionGeneration: 1,
    ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
    coverage,
    sourcePluginDigest: DIGEST,
    hookPlanDigest: PLAN_DIGEST,
    originalInputSha256: sha256(canonicalJson(originalInput)),
    originalInput,
    limits: LIMITS,
    subject: input.subject,
    cohort: [{
      entry: planEntry,
      inputSha256: sha256(canonicalJson(hookInput)),
      inputBytes: Buffer.byteLength(canonicalJson(hookInput), "utf8"),
      input: hookInput,
      environment: { HOOK_TEST_TOKEN: "private-env-value" },
    }],
  };
}

test("fresh hook schema keeps replay bytes private and prompt association replays at the turn limit", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-hook-journal-"));
  const database = path.join(directory, "state.sqlite");
  const store = new DurableStore(database);
  const taskId = randomUUID();
  const firstTurnId = randomUUID();
  const prompt = "  exact private prompt 🚀\nkeep spacing  ";
  const bytes = Buffer.from(prompt, "utf8");
  const subject: PluginHookSubject = {
    type: "prompt",
    associationId: randomUUID(),
    source: "prompt_queue",
    prompt,
    promptSha256: sha256(bytes),
    promptBytes: bytes.byteLength,
  };
  try {
    store.beginInitialTaskTurn(runRecord(taskId), firstTurnId, { nodeId: "input" }, 10);
    const input = preparedInput({ taskId, turnId: firstTurnId, subject });
    const first = store.prepareHookActivation(input, 11);
    assert.equal(first.replay, false);
    assert.equal(first.detail.activation.status, "prepared");

    const sqlite = new DatabaseSync(database, { readOnly: true });
    try {
      const activations = sqlite.prepare("PRAGMA table_info(hook_activations)").all() as Array<{ name: string }>;
      const runs = sqlite.prepare("PRAGMA table_info(hook_runs)").all() as Array<{ name: string }>;
      assert.equal(activations.some((column) => column.name === "private_input_json"), false);
      assert.equal(runs.some((column) => column.name === "private_input_json"), true);
      const publicRow = sqlite.prepare("SELECT public_json, subject_json FROM hook_activations WHERE activation_id = ?")
        .get(input.activationId) as { public_json: string; subject_json: string };
      assert.equal(`${publicRow.public_json}${publicRow.subject_json}`.includes(prompt), false);
      assert.equal(`${publicRow.public_json}${publicRow.subject_json}`.includes("private-env-value"), false);
    } finally {
      sqlite.close();
    }
    const privateInput = store.getHookPrivateInputs(input.activationId)[0]!;
    assert.equal(privateInput.input.subject.type === "prompt" && privateInput.input.subject.prompt, prompt);
    assert.equal(privateInput.environment.HOOK_TEST_TOKEN, "private-env-value");

    // A crash-before-provider-dispatch can regenerate the host turn. The
    // stable queue association remains authoritative and must replay before
    // applying the maxActivationsPerTurn admission limit.
    const regeneratedTurnId = randomUUID();
    const replay = store.prepareHookActivation({
      ...input,
      turnId: regeneratedTurnId,
      scopeKey: `turn:${regeneratedTurnId}`,
      logicalSessionId: "regenerated-session",
      sessionGeneration: 2,
      dispatchId: randomUUID(),
      cohort: input.cohort.map((item) => ({
        ...item,
        input: { ...item.input, turnId: randomUUID(), generation: 2 },
        inputSha256: "0".repeat(64),
        inputBytes: LIMITS.maxInputBytes + 1,
        environment: { HOOK_TEST_TOKEN: "mutated-env-must-not-win" },
      })),
    }, 12);
    assert.equal(replay.replay, true);
    assert.equal(store.getHookPrivateInputs(input.activationId)[0]?.environment.HOOK_TEST_TOKEN, "private-env-value");
    assert.throws(() => store.prepareHookActivation(preparedInput({
      taskId,
      turnId: firstTurnId,
      subject: { ...subject, associationId: randomUUID() },
    }), 13), /hook_activation_turn_limit/);

    const firstClaim = store.markHookActivationDispatched(input.activationId, 14);
    const secondClaim = store.markHookActivationDispatched(input.activationId, 15);
    assert.equal(firstClaim.claimed, true);
    assert.equal(secondClaim.claimed, false);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Stop continuation claim is source-bound, idempotent for one consumer, and flips public consumption before send", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-hook-continuation-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  const turnId = randomUUID();
  const sourceDispatchId = randomUUID();
  const continuation = "continue exactly once";
  const subject: PluginHookSubject = {
    type: "stop",
    dispatchId: sourceDispatchId,
    status: "ok",
    outputSha256: sha256(Buffer.from("first answer")),
    outputBytes: Buffer.byteLength("first answer"),
    continuationConsumed: false,
  };
  try {
    store.beginInitialTaskTurn(runRecord(taskId), turnId, { nodeId: "input" }, 20);
    store.markTaskTurnDispatched(taskId, turnId, 21);
    const coverage: HookCoverageEvidence = {
      path: "provider_stop",
      coverage: "host_exact",
      controls: ["observe", "continue"],
      contextDelivery: "continuation_prompt",
      reason: "test",
    };
    const input = preparedInput({ taskId, turnId, subject, event: "Stop", coverage, dispatchId: sourceDispatchId });
    const prepared = store.prepareHookActivation(input, 22);
    const runId = prepared.detail.runs[0]!.runId;
    assert.equal(store.markHookActivationDispatched(input.activationId, 23).claimed, true);
    store.settleHookRun({
      runId,
      status: "succeeded",
      privateOutput: { action: "continue", prompt: continuation },
      outputAction: "continue",
      reason: "hook_output_valid",
    }, 24);
    const reduced = reduceHookCohort({
      event: "Stop",
      originalInput: input.originalInput,
      originalInputSha256: input.originalInputSha256,
      outputs: [{ entry: input.cohort[0]!.entry, output: { action: "continue", prompt: continuation }, failed: false }],
      maxContextBytes: LIMITS.maxContextBytes,
    });
    const artifactId = `hookartifact_${sha256(canonicalJson({
      activationId: input.activationId,
      kind: "stop_continuation",
      continuationSha256: reduced.evidence.continuationSha256,
    }))}`;
    store.settleHookActivation({
      activationId: input.activationId,
      status: "settled",
      decision: reduced.evidence,
      privateDecision: reduced.privateDecision,
      deferredArtifacts: [{
        artifactId,
        taskId,
        turnId,
        dispatchId: sourceDispatchId,
        kind: "stop_continuation",
        contentSha256: reduced.evidence.continuationSha256!,
        contentBytes: reduced.evidence.continuationBytes!,
        content: continuation,
      }],
    }, 25);

    const consumer = `hook-continuation:${sourceDispatchId}`;
    const first = store.claimHookDeferredArtifacts({
      taskId, turnId, kind: "stop_continuation", dispatchId: consumer, sourceDispatchId,
    }, 26);
    assert.deepEqual(first.map((item) => item.content), [continuation]);
    assert.equal(store.getTaskHookActivation(taskId, input.activationId)?.activation.decision?.continuationConsumed, true);
    const exactReplay = store.claimHookDeferredArtifacts({
      taskId, turnId, kind: "stop_continuation", dispatchId: consumer, sourceDispatchId,
    }, 27);
    assert.deepEqual(exactReplay.map((item) => item.artifactId), [artifactId]);
    const wrongConsumer = store.claimHookDeferredArtifacts({
      taskId, turnId, kind: "stop_continuation", dispatchId: "different-dispatch", sourceDispatchId,
    }, 28);
    assert.deepEqual(wrongConsumer, []);
    store.settleHookDeferredArtifacts([artifactId], true, 29);
    assert.deepEqual(store.claimHookDeferredArtifacts({
      taskId, turnId, kind: "stop_continuation", dispatchId: consumer, sourceDispatchId,
    }, 30), []);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("hook private SQLite artifacts are owner-only on POSIX", { skip: process.platform === "win32" }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-hook-mode-"));
  const database = path.join(directory, "state.sqlite");
  const previous = process.umask(0);
  let store: DurableStore | undefined;
  try {
    store = new DurableStore(database);
    store.saveRun(runRecord(randomUUID()));
    for (const file of [database, `${database}-wal`, `${database}-shm`]) {
      if (fs.existsSync(file)) assert.equal(fs.statSync(file).mode & 0o077, 0, file);
    }
  } finally {
    process.umask(previous);
    store?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("next-prompt artifacts are lane-bound and crash-after-claim is terminalized without replay", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-hook-next-prompt-"));
  const database = path.join(directory, "state.sqlite");
  let store = new DurableStore(database);
  const taskId = randomUUID();
  const firstTurnId = randomUUID();
  try {
    store.beginInitialTaskTurn(runRecord(taskId), firstTurnId, { nodeId: "agent" }, 40);
    const createArtifact = (lane: string, turnId: string, context: string, at: number): string => {
      const prompt = `source-${lane}`;
      const subject: PluginHookSubject = {
        type: "prompt",
        associationId: randomUUID(),
        source: "prompt_queue",
        prompt,
        promptSha256: sha256(Buffer.from(prompt)),
        promptBytes: Buffer.byteLength(prompt),
      };
      const coverage: HookCoverageEvidence = {
        path: "provider_prompt",
        coverage: "host_exact",
        controls: ["observe", "add_context"],
        contextDelivery: "next_prompt",
        reason: "lane fixture",
      };
      const input = preparedInput({ taskId, turnId, subject, coverage });
      input.logicalSessionId = lane;
      input.scopeKey = `turn:${turnId}`;
      input.cohort[0]!.input.sessionId = lane;
      const prepared = store.prepareHookActivation(input, at);
      store.markHookActivationDispatched(input.activationId, at + 1);
      const runId = prepared.detail.runs[0]!.runId;
      store.settleHookRun({
        runId,
        status: "succeeded",
        privateOutput: { action: "add_context", context },
        outputAction: "add_context",
        reason: "hook_output_valid",
      }, at + 2);
      const reduced = reduceHookCohort({
        event: "UserPromptSubmit",
        originalInput: input.originalInput,
        originalInputSha256: input.originalInputSha256,
        outputs: [{ entry: input.cohort[0]!.entry, output: { action: "add_context", context }, failed: false }],
        maxContextBytes: LIMITS.maxContextBytes,
      });
      const encoded = canonicalJson(reduced.contexts);
      const artifactId = `hookartifact_${sha256(canonicalJson({ activationId: input.activationId, lane }))}`;
      store.settleHookActivation({
        activationId: input.activationId,
        status: "settled",
        decision: reduced.evidence,
        privateDecision: reduced.privateDecision,
        deferredArtifacts: [{
          artifactId,
          taskId,
          turnId,
          logicalSessionId: lane,
          kind: "next_provider_prompt",
          contentSha256: sha256(encoded),
          contentBytes: Buffer.byteLength(encoded),
          content: reduced.contexts,
        }],
      }, at + 3);
      return artifactId;
    };

    const laneA = `${taskId}:agent-a`;
    const laneB = `${taskId}:agent-b`;
    const artifactA = createArtifact(laneA, firstTurnId, "context-a", 41);
    const artifactB = createArtifact(laneB, randomUUID(), "context-b", 50);
    assert.deepEqual(store.claimHookDeferredArtifacts({
      taskId, kind: "next_provider_prompt", dispatchId: "wrong-lane", logicalSessionId: `${taskId}:other`,
    }), []);
    const claimedA = store.claimHookDeferredArtifacts({
      taskId, kind: "next_provider_prompt", dispatchId: "lane-a-send", logicalSessionId: laneA,
    }, 60);
    assert.deepEqual(claimedA.map((item) => item.content), [["context-a"]]);
    store.close();

    store = new DurableStore(database);
    assert.deepEqual(store.reconcileHookDeferredArtifactsAtStartup(61), [artifactA]);
    assert.deepEqual(store.reconcileHookDeferredArtifactsAtStartup(62), []);
    assert.deepEqual(store.claimHookDeferredArtifacts({
      taskId, kind: "next_provider_prompt", dispatchId: "lane-a-retry", logicalSessionId: laneA,
    }, 63), []);
    const claimedB = store.claimHookDeferredArtifacts({
      taskId, kind: "next_provider_prompt", dispatchId: "lane-b-send", logicalSessionId: laneB,
    }, 64);
    assert.deepEqual(claimedB.map((item) => item.artifactId), [artifactB]);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
