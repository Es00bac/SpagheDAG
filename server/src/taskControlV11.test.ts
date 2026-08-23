import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { DurableStore } from "./durableStore.js";
import { startAcpContinuation } from "./engine.js";
import { installDurableStoreForTests } from "./store.js";
import type {
  ExtensionCatalog,
  FrozenTaskPluginCatalog,
  Graph,
  McpCatalog,
  ProjectRecord,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandIntent,
  TaskReferenceRecord,
} from "./types.js";

function graph(): Graph {
  return {
    id: "v11-graph",
    name: "V1.1 graph",
    nodes: [
      { id: "input", type: "input", label: "Input", position: { x: 0, y: 0 }, config: {} },
      {
        id: "agent",
        type: "model",
        label: "Agent",
        position: { x: 200, y: 0 },
        config: { runtime: "acp", provider: "codex", model: "gpt-5.6-sol", effort: "high" },
      },
    ],
    edges: [],
  };
}

function runRecord(taskId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: taskId,
    graphId: "v11-graph",
    graph: graph(),
    prompt: "parent operator prompt",
    title: "Parent",
    revision: 0,
    status: "stopped",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 10,
    endedAt: 11,
    ...overrides,
  };
}

function command<I extends TaskCommandIntent>(
  taskId: string,
  expectedRevision: number,
  intent: I,
  commandId = randomUUID(),
): TaskCommandEnvelope & { intent: I } {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId,
    expectedRevision,
    actor: "test",
    intent,
  };
}

function finishInitial(store: DurableStore, taskId: string, at = 100): string {
  const run = store.getRun(taskId)!;
  run.status = "running";
  const turnId = randomUUID();
  store.beginInitialTaskTurn(run, turnId, { nodeId: "input" }, at);
  store.markTaskTurnDispatched(taskId, turnId, at + 1);
  store.settleTaskTurn({
    taskId,
    turnId,
    status: "succeeded",
    finalOutput: "parent assistant answer",
    totalUsage: { inputTokens: 4, outputTokens: 7 },
    usageKnown: { inputTokens: true, outputTokens: true },
    recoveryState: "none",
    at: at + 2,
  });
  return turnId;
}

test("goal rejection is one durable receipt with no partial evidence and known budgets block", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-goal-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  try {
    store.saveRun(runRecord(taskId));
    const goalId = randomUUID();
    const created = store.setGoalCommand(command(taskId, 0, {
      type: "goal.set",
      goalId,
      objective: "Ship a verified durable control plane",
      budget: { maxTurns: 2, maxInputTokens: 5 },
      verification: { required: true, criteria: ["tests pass"] },
    }), 20);
    assert.equal(created.command.status, "applied");
    const eventCount = store.listTaskEvents(taskId).length;
    const rejectedEnvelope = command(taskId, 1, {
      type: "goal.update",
      goalId,
      evidence: {
        evidenceId: randomUUID(),
        kind: "operator_note",
        summary: "not yet verified",
        outcome: "neutral",
      },
      verification: { status: "verified", evidenceIds: [randomUUID()] },
    });
    const rejected = store.updateGoalCommand(rejectedEnvelope, 21);
    assert.equal(rejected.command.status, "rejected");
    assert.equal(rejected.command.error?.code, "goal_verification_evidence_invalid");
    assert.equal(store.getTaskGoal(goalId)?.evidence.length, 0);
    assert.equal(store.listTaskEvents(taskId).length, eventCount);
    const replay = store.updateGoalCommand(rejectedEnvelope, 22);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.command, rejected.command);

    const run = store.getRun(taskId)!;
    const turnId = randomUUID();
    store.beginDirectTaskTurn(run, turnId, "budgeted prompt", {
      nodeId: "agent", provider: "codex", model: "gpt-5.6-sol",
    }, 30);
    store.markTaskTurnDispatched(taskId, turnId, 31);
    store.settleTaskTurn({
      taskId,
      turnId,
      status: "succeeded",
      finalOutput: "done",
      totalUsage: { inputTokens: 6, outputTokens: 1 },
      usageKnown: { inputTokens: true, outputTokens: true },
      at: 32,
    });
    const goal = store.getTaskGoal(goalId)!;
    assert.equal(goal.usage.inputTokensKnown, true);
    assert.equal(goal.state, "blocked");
    assert.match(goal.stateReason ?? "", /maxInputTokens/);

    const resumed = store.updateGoalCommand(command(taskId, 1, {
      type: "goal.update",
      goalId,
      state: "active",
      budget: { mode: "replace", limits: { maxTurns: 3, maxInputTokens: 100 } },
    }), 33);
    assert.equal(resumed.command.status, "applied");
    assert.equal(store.getTaskGoal(goalId)?.state, "active");
    const lowered = store.updateGoalCommand(command(taskId, 2, {
      type: "goal.update",
      goalId,
      budget: { mode: "replace", limits: { maxTurns: 1 } },
    }), 34);
    assert.equal(lowered.command.status, "applied");
    assert.equal(store.getTaskGoal(goalId)?.state, "blocked");
    assert.equal(store.getTaskGoal(goalId)?.stateReason, "budget_exhausted:maxTurns");
    assert.ok(lowered.events.some((event) =>
      event.payload.type === "goal-state" && event.payload.budgetBlocked === true));
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("admission freezes a goal and a later pause affects only future FIFO turns", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-goal-admission-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  try {
    store.saveRun(runRecord(taskId));
    store.ensureTaskContext(taskId, 10);
    store.upsertAgentSession({
      key: `${taskId}:agent`, runId: taskId, nodeId: "agent", backend: "codex",
      agentSessionId: "native", cwd: directory, status: "idle", protocolVersion: 1,
      capabilities: { sessionCapabilities: { resume: true } }, createdAt: 10, updatedAt: 10,
    });
    const goalId = randomUUID();
    store.setGoalCommand(command(taskId, 0, {
      type: "goal.set", goalId, objective: "Keep the admitted binding",
      budget: {}, verification: { required: false, criteria: [] },
    }), 11);
    const first = store.enqueuePromptCommand({
      envelope: command(taskId, 1, { type: "prompt.enqueue", nodeId: "agent", prompt: "first" }),
      referenceIds: [], extensionInvocations: [], activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {}, extensionImplicit: "deny", at: 12,
    });
    const firstId = (first.command.result as { queueItemId: string }).queueItemId;
    const admitted = store.admitQueuedPrompt(taskId, firstId, {
      nodeId: "agent", provider: "codex", model: "gpt-5.6-sol",
    }, 13)!;
    assert.equal(admitted.turn.goalId, goalId);
    store.updateGoalCommand(command(taskId, 2, { type: "goal.update", goalId, state: "paused" }), 14);
    assert.equal(store.getTaskTurn(admitted.turn.turnId)?.goalId, goalId);
    store.markTaskTurnDispatched(taskId, admitted.turn.turnId, 15);
    store.settleTaskTurn({
      taskId, turnId: admitted.turn.turnId, status: "succeeded", finalOutput: "first done",
      totalUsage: { inputTokens: 1, outputTokens: 1 }, usageKnown: { inputTokens: true, outputTokens: true }, at: 16,
    });
    const second = store.enqueuePromptCommand({
      envelope: command(taskId, 3, { type: "prompt.enqueue", nodeId: "agent", prompt: "second" }),
      referenceIds: [], extensionInvocations: [], activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {}, extensionImplicit: "deny", at: 17,
    });
    const secondId = (second.command.result as { queueItemId: string }).queueItemId;
    const secondTurn = store.admitQueuedPrompt(taskId, secondId, {
      nodeId: "agent", provider: "codex", model: "gpt-5.6-sol",
    }, 18)!;
    assert.equal(secondTurn.turn.goalId, undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("manual compaction seeds once, live continuation does not duplicate, and restart replays completed delta", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-context-"));
  const database = path.join(directory, "state.sqlite");
  let store = new DurableStore(database);
  const taskId = randomUUID();
  try {
    store.saveRun(runRecord(taskId, { status: "running" }));
    finishInitial(store, taskId, 100);
    store.setQueueModeCommand(command(taskId, 0, { type: "queue.pause" }), 103);
    const view = store.getTaskContextView(taskId)!;
    const before = store.listTaskEvents(taskId).map((event) => event.eventId);
    const compact = store.compactContextCommand(command(taskId, 1, {
      type: "context.compact",
      contextRevisionId: randomUUID(),
      baseContextRevisionId: view.activeContextRevisionId,
      expectedHeadSeq: view.eligibility.headSeq,
      summary: "The parent exchange established the durable V1.1 plan.",
    }), 104);
    assert.equal(compact.command.status, "applied");
    assert.deepEqual(store.listTaskEvents(taskId).slice(0, before.length).map((event) => event.eventId), before);
    assert.equal(store.getTaskControlView(taskId)?.capabilities.sessionResume, "replay");
    store.setQueueModeCommand(command(taskId, 2, { type: "queue.resume" }), 105);

    const execute = (revision: number, prompt: string, replay: boolean, at: number): string => {
      const queued = store.enqueuePromptCommand({
        envelope: command(taskId, revision, { type: "prompt.enqueue", nodeId: "agent", prompt }),
        referenceIds: [], extensionInvocations: [], activeExtensionInvocationIds: [],
        graphExtensionInvocationIds: {}, extensionImplicit: "deny", at,
      });
      const queueItemId = (queued.command.result as { queueItemId: string }).queueItemId;
      const admitted = store.admitQueuedPrompt(taskId, queueItemId, {
        nodeId: "agent", provider: "codex", model: "gpt-5.6-sol",
        contextReplayRequired: replay,
      }, at + 1)!;
      return admitted.turn.turnId;
    };
    const first = execute(3, "post-compact one", true, 110);
    const firstSeed = store.getTaskTurnReplaySeed(first)!;
    assert.equal(firstSeed.transcript, "");
    store.markTaskTurnDispatched(taskId, first, 112);
    store.settleTaskTurn({
      taskId, turnId: first, status: "succeeded", finalOutput: "answer one",
      totalUsage: { inputTokens: 2, outputTokens: 3 }, usageKnown: { inputTokens: true, outputTokens: true }, at: 113,
    });
    const second = execute(4, "post-compact two", false, 114);
    assert.equal(store.getTaskTurnReplaySeed(second), undefined);
    store.markTaskTurnDispatched(taskId, second, 116);
    store.settleTaskTurn({
      taskId, turnId: second, status: "succeeded", finalOutput: "answer two",
      totalUsage: { inputTokens: 4, outputTokens: 6 }, usageKnown: { inputTokens: true, outputTokens: true }, at: 117,
    });
    store.close();
    store = new DurableStore(database);
    const third = execute(5, "after restart", true, 118);
    const replay = store.getTaskTurnReplaySeed(third)!;
    assert.equal(replay.transcript.match(/post-compact one/g)?.length, 1);
    assert.equal(replay.transcript.match(/answer one/g)?.length, 1);
    assert.equal(replay.transcript.match(/post-compact two/g)?.length, 1);
    assert.equal(replay.transcript.match(/answer two/g)?.length, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("compaction summary provenance falls back to the exact same task turn identity", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-context-provenance-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  try {
    store.saveRun(runRecord(taskId));
    const turnId = randomUUID();
    store.beginDirectTaskTurn(store.getRun(taskId)!, turnId, "produce summary", {
      nodeId: "agent",
      provider: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
    }, 150);
    store.markTaskTurnDispatched(taskId, turnId, 151);
    store.settleTaskTurn({
      taskId,
      turnId,
      status: "succeeded",
      finalOutput: "exact durable summary",
      totalUsage: { inputTokens: 2, outputTokens: 3 },
      usageKnown: { inputTokens: true, outputTokens: true },
      at: 152,
    });
    store.setQueueModeCommand(command(taskId, 0, { type: "queue.pause" }), 153);
    const view = store.getTaskContextView(taskId)!;
    const contextRevisionId = randomUUID();
    const result = store.compactContextCommand(command(taskId, 1, {
      type: "context.compact",
      contextRevisionId,
      baseContextRevisionId: view.activeContextRevisionId,
      expectedHeadSeq: view.eligibility.headSeq,
      summary: "exact durable summary",
      summarySourceEventSeq: store.getTaskTurn(turnId)!.endSeq!,
    }), 154);
    assert.equal(result.command.status, "applied");
    assert.deepEqual(store.getTaskContextRevision(contextRevisionId)?.summary, {
      text: "exact durable summary",
      sha256: store.getTaskContextRevision(contextRevisionId)!.summary.sha256,
      bytes: Buffer.byteLength("exact durable summary"),
      origin: "task_event",
      provider: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
      eventSeq: store.getTaskTurn(turnId)!.endSeq!,
    });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fork finalization is atomic, remaps child-owned evidence, and first replay contains the parent exchange", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-fork-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const parentTaskId = randomUUID();
  const childTaskId = randomUUID();
  const parentProjectId = "parent-project";
  try {
    const catalog: ExtensionCatalog = {
      protocol: "spaghedag.extensions", version: 1, view: "catalog", frozen: true,
      taskId: parentTaskId, capturedAt: 1, digest: "a".repeat(64), workspaceLabel: "parent",
      entries: [], aliases: [], conflicts: [], warnings: [],
      limits: { maxEntries: 1, maxDescriptionChars: 1, maxEntryBytes: 1, maxFilesPerBundle: 1,
        maxResourceFileBytes: 1, maxBundleBytes: 1, maxCatalogBytes: 1,
        maxSelectedSupportBytes: 1, maxRenderedBytes: 1, maxArgumentBytes: 1, maxImplicitInvocations: 1 },
    };
    const mcp: McpCatalog = {
      protocol: "spaghedag.mcp-catalog", version: 1, frozen: true,
      taskId: parentTaskId, revision: 3, capturedAt: 1, digest: "9".repeat(64),
      entries: [{
        serverId: "123e4567-e89b-42d3-a456-426614174000",
        name: "forked-tools", scope: "user", enabled: true,
        transport: {
          type: "http", url: "https://mcp.example.invalid/service",
          headers: [{ name: "Authorization", source: { kind: "environment", variable: "FORK_MCP_SECRET" }, required: false }],
        },
        timeoutMs: 5_000, source: "configured", serverRevision: 3,
        configDigest: "8".repeat(64),
        readiness: { state: "ready", missingEnvironmentVariables: [], evidence: "static_validation", checkedAt: 1 },
        createdAt: 1, updatedAt: 1,
      }],
      selectedServerIds: ["123e4567-e89b-42d3-a456-426614174000"],
      conflicts: [], warnings: [{ code: "mcp_timeout_advisory_only", message: "timeoutMs is advisory only" }],
      capabilities: {
        transports: ["stdio", "http", "sse"], oauth: "unsupported",
        credentialStorage: "environment_references", toolPolicyEnforcement: "provider_managed_unverified",
        liveHealthProbe: false,
      },
      limits: { maxServers: 128, maxSelectedServers: 16, maxNameBytes: 64, maxArgs: 64,
        maxArgBytes: 4096, maxBindings: 64, maxUrlBytes: 4096 },
    };
    const pluginId = randomUUID();
    const plugins: FrozenTaskPluginCatalog = {
      protocol: "spaghedag.task-plugins",
      version: 1,
      frozen: true,
      coverage: "selected_only",
      taskId: parentTaskId,
      capturedAt: 1,
      sourceCatalogRevision: 4,
      sourceCatalogDigest: "4".repeat(64),
      digest: "6".repeat(64),
      selectionMode: "explicit",
      selectedPluginIds: [pluginId],
      revisions: [{
        pluginId,
        revisionId: `plugrev_${"5".repeat(64)}`,
        bundleSha256: "7".repeat(64),
        format: "claude",
        scope: "user",
        enabledAtCapture: true,
        componentDigest: "1".repeat(64),
        hookDigest: "2".repeat(64),
        trustDigest: "3".repeat(64),
        materializationDigest: "8".repeat(64),
        trustedHookIds: [],
        components: [],
      }],
      materializedExtensionIds: [],
      materializedMcpServerIds: [],
      sourcePluginDigest: "9".repeat(64),
      hooks: {
        protocol: "spaghedag.task-hooks", version: 1, frozen: true, taskId: parentTaskId,
        sourcePluginDigest: "9".repeat(64), hookPlanDigest: "a".repeat(64),
        reducerVersion: "spaghedag.hook-reducer/1", entries: [], coverage: [],
        limits: { maxEntries: 128, maxActivationsPerTurn: 512, maxConcurrentRuns: 8, maxInputBytes: 262144, maxOutputBytes: 1048576, maxContextBytes: 131072, maxStopContinuationsPerActivation: 1, maxListItems: 100 },
        capabilities: { execution: "trusted_portable_v1", coverage: "per_activation_path", crashRecovery: "no_replay_after_dispatch", automation: "disabled_for_unattended", agentProfiles: "unsupported", hotReload: false, requiredObservationHooks: "invalid", operatorResolution: "task_stop_only" },
      },
      warnings: [],
      capabilities: {
        extensionMaterialization: "frozen_catalog",
        mcpMaterialization: "frozen_catalog",
        hookExecution: "unsupported",
        hookCoverage: "per_activation_path",
        hookCrashRecovery: "no_replay_after_dispatch",
        automationHookExecution: "disabled_for_unattended",
        agentProfileExecution: "unsupported",
        hotReload: false,
      },
    };
    const project: ProjectRecord = {
      id: parentProjectId, name: "Parent", root: directory, trust: "trusted", trustedAt: 1,
      isolation: "shared", color: "#fff", pinned: false, archived: false,
      createdAt: 1, updatedAt: 1, lastOpenedAt: 1,
    };
    store.saveProject(project);
    const reference: TaskReferenceRecord = {
      id: randomUUID(), taskId: parentTaskId, type: "project_file", label: "deleted later",
      association: { associationId: randomUUID(), kind: "task_start" },
      provenance: { type: "project_file", scope: "project", projectId: parentProjectId, path: "gone.txt" },
      snapshot: { sha256: "b".repeat(64), size: 15, binary: false, truncated: false,
        storage: "inline_text", capturedAt: 2 },
      deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
      content: { kind: "text", text: "immutable bytes" },
    };
    store.saveTaskReferences([reference]);
    store.saveRun(runRecord(parentTaskId, {
      projectId: parentProjectId,
      cwd: directory,
      learningProjectKey: path.join(directory, "canonical-learning-root"),
      referenceIds: [reference.id],
      extensions: catalog,
      mcp,
      plugins,
      status: "running",
    }));
    const baseTurnId = finishInitial(store, parentTaskId, 200);
    const goalId = randomUUID();
    store.setGoalCommand(command(parentTaskId, 0, {
      type: "goal.set", goalId, objective: "Preserve verified progress", budget: { maxTurns: 9 },
      verification: { required: true, criteria: ["proof"] },
    }), 203);
    const evidenceId = randomUUID();
    const terminalSeq = store.getTaskTurn(baseTurnId)!.endSeq!;
    store.updateGoalCommand(command(parentTaskId, 1, {
      type: "goal.update", goalId,
      evidence: { evidenceId, kind: "event", summary: "parent completed", outcome: "supports", eventSeq: terminalSeq },
    }), 204);
    assert.equal(store.getTaskGoal(goalId)?.evidence[0]?.sourceTaskId, undefined);
    store.updateGoalCommand(command(parentTaskId, 2, {
      type: "goal.update", goalId,
      verification: { status: "verified", evidenceIds: [evidenceId], summary: "verified" },
    }), 205);
    store.setQueueModeCommand(command(parentTaskId, 3, { type: "queue.pause" }), 206);
    const headSeq = store.listTaskEvents(parentTaskId).at(-1)!.seq;
    const forkEnvelope = command(parentTaskId, 4, {
      type: "task.fork", childTaskId, baseTurnId, expectedHeadSeq: headSeq,
      goalInheritance: "all", isolation: "isolated_git_worktree",
    });
    const prepared = store.prepareTaskForkCommand({
      envelope: forkEnvelope,
      workspace: {
        childProjectId: `fork-${childTaskId}`, projectId: parentProjectId,
        sourceRoot: directory, worktreePath: path.join(directory, "worktree"),
        childRoot: path.join(directory, "worktree"), headOid: "c".repeat(40),
      },
      at: 207,
    });
    assert.equal(prepared.command.status, "pending");
    const completed = store.completeTaskForkCommand(forkEnvelope.commandId, 208);
    assert.equal(completed.command.status, "applied");
    const receipt = completed.command.result as {
      inheritedGoalIds: string[];
      contextRevisionId: string;
      referenceDigest: string;
      mcpDigest?: string;
      pluginDigest?: string;
    };
    assert.equal(receipt.inheritedGoalIds.length, 1);
    assert.notEqual(receipt.inheritedGoalIds[0], goalId);
    const childGoal = store.getTaskGoal(receipt.inheritedGoalIds[0]!)!;
    assert.equal(childGoal.evidence.length, 1);
    assert.notEqual(childGoal.evidence[0]!.evidenceId, evidenceId);
    assert.deepEqual(childGoal.verification.evidenceIds, [childGoal.evidence[0]!.evidenceId]);
    assert.equal(childGoal.evidence[0]!.sourceTaskId, parentTaskId);
    const sourceEvidenceEvent = store.getTaskEvent(
      childGoal.evidence[0]!.sourceTaskId!,
      childGoal.evidence[0]!.eventSeq!,
    )!;
    assert.equal(sourceEvidenceEvent.taskId, parentTaskId);
    assert.equal(sourceEvidenceEvent.payload.type, "turn-end");
    const child = store.getRun(childTaskId)!;
    assert.equal(child.cwd, path.join(directory, "worktree"));
    assert.equal(child.learningProjectKey, path.join(directory, "canonical-learning-root"));
    assert.equal(child.extensions?.taskId, childTaskId);
    assert.equal(child.mcp?.taskId, childTaskId);
    assert.equal(child.mcp?.digest, mcp.digest);
    assert.equal(child.plugins?.taskId, childTaskId);
    assert.equal(child.plugins?.digest, plugins.digest);
    assert.equal(receipt.mcpDigest, mcp.digest);
    assert.equal(receipt.pluginDigest, plugins.digest);
    assert.equal(child.referenceIds?.length, 1);
    const childReference = store.getTaskReference(child.referenceIds![0]!)!;
    assert.equal(childReference.taskId, childTaskId);
    assert.deepEqual(childReference.content, { kind: "text", text: "immutable bytes" });
    assert.deepEqual(child.totalUsage, { inputTokens: 0, outputTokens: 0 });
    assert.equal(child.finalOutput, "");
    assert.equal(store.getRun(parentTaskId)?.revision, 5);
    const parentFork = completed.events.find((event) => event.taskId === parentTaskId)!;
    assert.equal(parentFork.turnId, baseTurnId);
    assert.ok(completed.events.filter((event) => event.taskId === childTaskId).every((event) => event.turnId === childTaskId));
    const pluginEvent = completed.events.find((event) =>
      event.taskId === childTaskId && event.payload.type === "plugin-session-configuration");
    assert.ok(pluginEvent?.payload.type === "plugin-session-configuration");
    assert.equal(pluginEvent.payload.pluginDigest, plugins.digest);
    const replayed = store.completeTaskForkCommand(forkEnvelope.commandId, 209);
    assert.equal(replayed.replayed, true);
    assert.equal(store.getTaskLineageView(parentTaskId, { eligible: true })?.children.length, 1);
    assert.equal(
      store.getTaskLineageView(childTaskId, { eligible: true })?.frozen.referenceDigest,
      receipt.referenceDigest,
    );
    assert.equal(
      store.getTaskContextRevision(receipt.contextRevisionId)?.retained.referenceDigest,
      receipt.referenceDigest,
    );
    assert.equal(
      store.getTaskLineageView(childTaskId, { eligible: true })?.frozen.mcpDigest,
      mcp.digest,
    );
    assert.equal(
      store.getTaskLineageView(childTaskId, { eligible: true })?.frozen.pluginDigest,
      plugins.digest,
    );
    assert.equal(
      store.getTaskContextRevision(receipt.contextRevisionId)?.retained.pluginDigest,
      plugins.digest,
    );
    assert.equal(
      store.getTaskContextRevision(receipt.contextRevisionId)?.retained.mcpDigest,
      mcp.digest,
    );

    const queued = store.enqueuePromptCommand({
      envelope: command(childTaskId, 0, { type: "prompt.enqueue", nodeId: "agent", prompt: "child prompt" }),
      referenceIds: [], extensionInvocations: [], activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {}, extensionImplicit: "deny", at: 210,
    });
    const queueItemId = (queued.command.result as { queueItemId: string }).queueItemId;
    const admitted = store.admitQueuedPrompt(childTaskId, queueItemId, {
      nodeId: "agent", provider: "codex", model: "gpt-5.6-sol", contextReplayRequired: true,
    }, 211)!;
    const revision = store.getTaskContextRevision(receipt.contextRevisionId)!;
    assert.equal(revision.summary.text.match(/parent operator prompt/g)?.length, 1);
    assert.equal(revision.summary.text.match(/parent assistant answer/g)?.length, 1);
    assert.equal(store.getTaskTurnReplaySeed(admitted.turn.turnId)?.transcript, "");

    const originalRunTurn = acpRuntime.runTurn;
    const restoreStore = installDurableStoreForTests(store);
    let deliveredReferenceIds: string[] = [];
    try {
      acpRuntime.runTurn = async (options) => {
        deliveredReferenceIds = (options.references ?? []).map((item) => item.id);
        return {
          status: "ok",
          text: "child answer",
          usage: { inputTokens: 2, outputTokens: 2 },
          usageKnown: { inputTokens: true, outputTokens: true },
        };
      };
      startAcpContinuation({
        runId: childTaskId,
        nodeId: "agent",
        prompt: "child prompt",
        admittedTurnId: admitted.turn.turnId,
      });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (store.getTaskTurn(admitted.turn.turnId)?.status === "succeeded") break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(deliveredReferenceIds, child.referenceIds);
      assert.equal(store.getTaskTurn(admitted.turn.turnId)?.status, "succeeded");

      store.setQueueModeCommand(command(childTaskId, 1, { type: "queue.pause" }), 212);
      const grandchildTaskId = randomUUID();
      const grandchildCommand = command(childTaskId, 2, {
        type: "task.fork",
        childTaskId: grandchildTaskId,
        baseTurnId: admitted.turn.turnId,
        expectedHeadSeq: store.listTaskEvents(childTaskId).at(-1)!.seq,
        goalInheritance: "all",
        isolation: "isolated_git_worktree",
      });
      const grandchildPrepared = store.prepareTaskForkCommand({
        envelope: grandchildCommand,
        workspace: {
          childProjectId: `fork-${grandchildTaskId}`,
          projectId: child.projectId!,
          sourceRoot: directory,
          worktreePath: path.join(directory, "grandchild-worktree"),
          childRoot: path.join(directory, "grandchild-worktree"),
          headOid: "e".repeat(40),
        },
        at: 213,
      });
      assert.equal(grandchildPrepared.command.status, "pending");
      const grandchildReceipt = store.completeTaskForkCommand(grandchildCommand.commandId, 214)
        .command.result as { inheritedGoalIds: string[]; mcpDigest?: string };
      assert.equal(grandchildReceipt.mcpDigest, mcp.digest);
      assert.equal(store.getRun(grandchildTaskId)?.mcp?.taskId, grandchildTaskId);
      assert.equal(store.getRun(grandchildTaskId)?.mcp?.digest, mcp.digest);
      assert.equal(store.getRun(grandchildTaskId)?.learningProjectKey, path.join(directory, "canonical-learning-root"));
      const grandchildEvidence = store.getTaskGoal(grandchildReceipt.inheritedGoalIds[0]!)!.evidence[0]!;
      assert.equal(grandchildEvidence.taskId, grandchildTaskId);
      assert.equal(grandchildEvidence.sourceTaskId, parentTaskId);
      assert.equal(
        store.getTaskEvent(grandchildEvidence.sourceTaskId!, grandchildEvidence.eventSeq!)?.eventId,
        sourceEvidenceEvent.eventId,
      );
      assert.notEqual(
        store.getTaskEvent(grandchildTaskId, grandchildEvidence.eventSeq!)?.eventId,
        sourceEvidenceEvent.eventId,
      );
    } finally {
      acpRuntime.runTurn = originalRunTurn;
      restoreStore();
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a verified compacted prefix lets fork hash only the bounded post-revision delta", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-fork-compacted-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  try {
    store.saveProject({
      id: "project",
      name: "Legacy project",
      root: directory,
      trust: "trusted",
      trustedAt: 1,
      isolation: "shared",
      color: "#fff",
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: 1,
    });
    store.saveRun(runRecord(taskId, { projectId: "project", cwd: directory, status: "running" }));
    const baseTurnId = finishInitial(store, taskId, 250);
    store.setQueueModeCommand(command(taskId, 0, { type: "queue.pause" }), 253);
    const before = store.getTaskContextView(taskId)!;
    const contextRevisionId = randomUUID();
    const compacted = store.compactContextCommand(command(taskId, 1, {
      type: "context.compact",
      contextRevisionId,
      baseContextRevisionId: before.activeContextRevisionId,
      expectedHeadSeq: before.eligibility.headSeq,
      summary: "Self-contained long-history summary.",
    }), 254);
    assert.equal(compacted.command.status, "applied");
    const revision = store.getTaskContextRevision(contextRevisionId)!;

    // Simulate the old prefix exceeding the raw-ledger inventory bound. The
    // active immutable revision already verified that prefix, so fork must not
    // attempt to read it again; only the events after its cutoff are bounded.
    const internals = store as unknown as {
      contextSource: (id: string, fromSeq: number, toSeq: number) => {
        eventCount: number; sha256: string; bytes: number;
      };
    };
    const original = internals.contextSource.bind(store);
    internals.contextSource = (id, fromSeq, toSeq) => {
      if (fromSeq === 1 && toSeq > revision.source.toSeq) throw new Error("context_source_too_large");
      return original(id, fromSeq, toSeq);
    };
    const secondView = store.getTaskContextView(taskId)!;
    const secondRevisionId = randomUUID();
    const secondCompact = store.compactContextCommand(command(taskId, 2, {
      type: "context.compact",
      contextRevisionId: secondRevisionId,
      baseContextRevisionId: secondView.activeContextRevisionId,
      expectedHeadSeq: secondView.eligibility.headSeq,
      summary: "Refreshed self-contained long-history summary.",
    }), 255);
    assert.equal(secondCompact.command.status, "applied");
    const headSeq = store.listTaskEvents(taskId).at(-1)!.seq;
    const childTaskId = randomUUID();
    const accepted = store.prepareTaskForkCommand({
      envelope: command(taskId, 3, {
        type: "task.fork",
        childTaskId,
        baseTurnId,
        expectedHeadSeq: headSeq,
        goalInheritance: "none",
        isolation: "isolated_git_worktree",
      }),
      workspace: {
        childProjectId: `fork-${childTaskId}`,
        projectId: "project",
        sourceRoot: directory,
        worktreePath: path.join(directory, "worktree-2"),
        childRoot: path.join(directory, "worktree-2"),
        headOid: "d".repeat(40),
      },
      at: 256,
    });
    assert.equal(accepted.command.status, "pending");
    const completed = store.completeTaskForkCommand(accepted.command.commandId, 257);
    assert.equal(completed.command.status, "applied");
    assert.equal(store.getRun(childTaskId)?.cwd, path.join(directory, "worktree-2"));
    assert.equal(
      store.getRun(childTaskId)?.learningProjectKey,
      directory,
      "legacy parents without a frozen key fall back to their recorded cwd",
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fork workspace preflight rejection is a durable exact command receipt", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-fork-reject-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = randomUUID();
  try {
    store.saveRun(runRecord(taskId));
    const envelope = command(taskId, 0, {
      type: "task.fork",
      childTaskId: randomUUID(),
      baseTurnId: randomUUID(),
      expectedHeadSeq: 0,
      goalInheritance: "none",
      isolation: "isolated_git_worktree",
    });
    const rejected = store.rejectTaskForkCommand(
      envelope,
      "trusted_project_required",
      "fork requires a trusted project",
      409,
      400,
    );
    assert.equal(rejected.command.status, "rejected");
    assert.equal(rejected.command.error?.code, "trusted_project_required");
    assert.equal(rejected.command.revisionBefore, 0);
    assert.equal(store.getRun(taskId)?.revision, 0);
    const replay = store.rejectTaskForkCommand(envelope, "different", "different", 409, 401);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.command, rejected.command);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("replay seed refuses a ledger mutation after admission", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-v11-replay-hash-"));
  const database = path.join(directory, "state.sqlite");
  let store = new DurableStore(database);
  const taskId = randomUUID();
  try {
    store.saveRun(runRecord(taskId, { status: "running" }));
    finishInitial(store, taskId, 300);
    store.setQueueModeCommand(command(taskId, 0, { type: "queue.pause" }), 303);
    const view = store.getTaskContextView(taskId)!;
    store.compactContextCommand(command(taskId, 1, {
      type: "context.compact", contextRevisionId: randomUUID(),
      baseContextRevisionId: view.activeContextRevisionId,
      expectedHeadSeq: view.eligibility.headSeq, summary: "summary",
    }), 304);
    store.setQueueModeCommand(command(taskId, 2, { type: "queue.resume" }), 305);
    const first = store.enqueuePromptCommand({
      envelope: command(taskId, 3, { type: "prompt.enqueue", nodeId: "agent", prompt: "one" }),
      referenceIds: [], extensionInvocations: [], activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {}, extensionImplicit: "deny", at: 306,
    });
    const firstTurn = store.admitQueuedPrompt(taskId, (first.command.result as { queueItemId: string }).queueItemId, {
      nodeId: "agent", provider: "codex", model: "gpt-5.6-sol", contextReplayRequired: true,
    }, 307)!;
    store.markTaskTurnDispatched(taskId, firstTurn.turn.turnId, 308);
    store.settleTaskTurn({ taskId, turnId: firstTurn.turn.turnId, status: "succeeded", finalOutput: "answer",
      totalUsage: { inputTokens: 1, outputTokens: 1 }, usageKnown: { inputTokens: true, outputTokens: true }, at: 309 });
    const second = store.enqueuePromptCommand({
      envelope: command(taskId, 4, { type: "prompt.enqueue", nodeId: "agent", prompt: "two" }),
      referenceIds: [], extensionInvocations: [], activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {}, extensionImplicit: "deny", at: 310,
    });
    const secondTurn = store.admitQueuedPrompt(taskId, (second.command.result as { queueItemId: string }).queueItemId, {
      nodeId: "agent", provider: "codex", model: "gpt-5.6-sol", contextReplayRequired: true,
    }, 311)!;
    store.close();
    const raw = new DatabaseSync(database);
    raw.prepare("UPDATE run_events SET payload_json = ? WHERE run_id = ? AND turn_id = ? AND event_type = 'turn-end'")
      .run(JSON.stringify({ type: "turn-end", finalOutput: "tampered" }), taskId, firstTurn.turn.turnId);
    raw.close();
    store = new DurableStore(database);
    assert.throws(() => store.getTaskTurnReplaySeed(secondTurn.turn.turnId), /context_replay_source_mismatch/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
