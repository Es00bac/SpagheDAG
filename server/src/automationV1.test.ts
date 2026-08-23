import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore, type PreparedAutomationDefinition } from "./durableStore.js";
import { AutomationScheduler, materializeDueAutomations } from "./automationScheduler.js";
import { automationTaskSnapshotDigest, prepareAutomationDefinition } from "./automationPreparation.js";
import { parseAutomationDefinitionInput } from "./automationCommands.js";
import { normalizeAutomationSchedule } from "./automationSchedule.js";
import { installDurableStoreForTests } from "./store.js";
import { resumeUndispatchedFreshAutomationRun, getActiveRun } from "./engine.js";
import { RUNS_DIR } from "./config.js";
import type {
  AutomationCommandEnvelope,
  AutomationEventEnvelope,
  AutomationScheduleInput,
  Graph,
  ProjectRecord,
  RunRecord,
  TaskCommandEnvelope,
  TaskReferenceRecord,
} from "./types.js";

const taskId = "10000000-0000-4000-8000-000000000001";
const projectId = "project-automation-test";
const digest = "a".repeat(64);

function prepared(
  nextFireAt: number,
  misfirePolicy: PreparedAutomationDefinition["definition"]["misfirePolicy"],
  targetTaskId = taskId,
  targetProjectId = projectId,
  workspaceRoot = "/tmp",
): PreparedAutomationDefinition {
  const schedule = normalizeAutomationSchedule({ kind: "cron", expression: "* * * * *", timezone: "UTC" });
  const target = {
    kind: "existing_task" as const,
    taskId: targetTaskId,
    nodeId: "agent",
    prompt: "scheduled prompt",
    projectId: targetProjectId,
  };
  const proof = {
    verdict: "effect_free_read_only" as const,
    policyVersion: "automation-v1" as const,
    graphDigest: digest,
    forbiddenCapabilities: [],
    reasons: [],
  };
  const definition = {
    name: "Automation test",
    schedule,
    target,
    misfirePolicy,
    concurrencyPolicy: { maxActive: 1, overlap: "coalesce_latest" as const, maxPending: 1 },
    unattendedPolicy: { approvalPolicy: "deny" as const, uncertainEffect: "needs_attention" as const },
    notifications: { notifyOn: ["failure" as const, "needs_attention" as const] },
  };
  return {
    definition,
    nextFireAt,
    snapshot: {
      targetKind: "existing_task",
      target,
      capturedAt: nextFireAt - 1_000,
      digests: {
        templateDigest: digest,
        projectBindingDigest: digest,
        graphDigest: digest,
        staticReferenceDigest: digest,
        mutableReferencePolicyDigest: digest,
        effectFreeProofDigest: digest,
      },
      existingTask: {
        taskId: targetTaskId,
        projectId: targetProjectId,
        nodeId: "agent",
        taskRevision: 0,
        workspaceRoot,
        workspaceIdentity: (() => {
          const stat = fs.statSync(workspaceRoot);
          return { device: String(stat.dev), inode: String(stat.ino) };
        })(),
        staticReferences: [],
        mutableReferences: [],
        safetyProof: proof,
      },
    },
  };
}

function createCommand(
  automationId: string,
  commandId: string,
  schedule: AutomationScheduleInput = {
    kind: "cron",
    expression: "* * * * *",
    timezone: "UTC",
  },
  targetTaskId = taskId,
): AutomationCommandEnvelope {
  return {
    protocol: "spaghedag.automation-commands",
    version: 1,
    commandId,
    automationId,
    expectedRevision: 0,
    actor: "operator:test",
    intent: {
      type: "automation.create",
      definition: {
        name: "Automation test",
        schedule,
        target: { kind: "existing_task", taskId: targetTaskId, nodeId: "agent", prompt: "scheduled prompt" },
      },
    },
  };
}

function numberedUuid(domain: "automation" | "command", value: number): string {
  const first = domain === "automation" ? "3" : "2";
  return `${first}0000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

function pureGraph(id: string): Graph {
  return {
    id,
    name: "Automation recovery pure graph",
    languageVersion: 2,
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "merge", type: "merge", label: "Merge", config: {}, position: { x: 0, y: 100 } },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-merge", from: "input", to: "merge", kind: "success" },
      { id: "merge-output", from: "merge", to: "output", kind: "success" },
    ],
  };
}

test("automation command replay is exact and live events publish once", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-v1-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const automationId = "30000000-0000-4000-8000-000000000001";
  const command = createCommand(automationId, "20000000-0000-4000-8000-000000000001");
  const observed: AutomationEventEnvelope[] = [];
  const unsubscribe = store.subscribeAutomationEvents(automationId, (event) => observed.push(event));
  try {
    const first = store.executeAutomationCommand({
      envelope: command,
      prepared: prepared(60_000, { mode: "skip" }),
      at: 1_000,
    });
    assert.equal(first.command.status, "applied");
    assert.equal(first.command.httpStatus, 201);
    assert.equal(observed.length, 1);
    const replay = store.executeAutomationCommand({ envelope: command, at: 99_000 });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.command.result, first.command.result);
    assert.equal(observed.length, 1, "exact replay must not republish the durable event");
  } finally {
    unsubscribe();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("skip policy runs an on-time slot and long scans pause without false exact counts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-misfire-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const due = Date.parse("2026-01-01T00:01:00.000Z");
    const onTimeId = "30000000-0000-4000-8000-000000000002";
    store.executeAutomationCommand({
      envelope: createCommand(onTimeId, "20000000-0000-4000-8000-000000000002"),
      prepared: prepared(due, { mode: "skip" }),
      at: due - 1_000,
    });
    const fence = store.acquireAutomationSchedulerLock("test-owner", 10_000_000_000, due - 1_000)!;
    materializeDueAutomations(fence, due + 500);
    assert.equal(store.listAutomationOccurrences(onTimeId)[0]?.status, "queued");

    const oldId = "30000000-0000-4000-8000-000000000003";
    const oldDue = due - 2_000 * 60_000;
    store.executeAutomationCommand({
      envelope: createCommand(oldId, "20000000-0000-4000-8000-000000000003"),
      prepared: prepared(oldDue, { mode: "skip" }),
      at: oldDue - 1_000,
    });
    materializeDueAutomations(fence, due);
    assert.equal(store.getAutomation(oldId)?.status, "paused");
    assert.equal(store.listAutomationOccurrences(oldId)[0]?.status, "needs_attention");
    assert.equal(
      store.listAutomationEvents(oldId, 0).some((event) => event.type === "automation-misfire"),
      false,
      "bounded scan overflow must not publish an inexact missedCount/range",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("automation catalogs paginate newest windows descending and catch-up ascending", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-pages-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  try {
    const due = Date.parse("2026-02-01T00:01:00.000Z");
    for (let index = 1; index <= 5; index += 1) {
      store.executeAutomationCommand({
        envelope: createCommand(numberedUuid("automation", 100 + index), numberedUuid("command", 100 + index)),
        prepared: prepared(due, { mode: "fire_once", graceMs: 60_000 }),
        at: due - 10_000 + index,
      });
    }
    const newest = store.listAutomations({ limit: 3 });
    assert.deepEqual(newest.map((item) => item.cursor), [...newest.map((item) => item.cursor)].sort((a, b) => b - a));
    const older = store.listAutomations({ beforeCursor: newest.at(-1)!.cursor, limit: 3 });
    assert.deepEqual(older.map((item) => item.cursor), [...older.map((item) => item.cursor)].sort((a, b) => b - a));
    assert.equal(new Set([...newest, ...older].map((item) => item.automationId)).size, 5);
    const catchUp = store.listAutomations({ afterCursor: older.at(-1)!.cursor, limit: 10 });
    assert.deepEqual(catchUp.map((item) => item.cursor), [...catchUp.map((item) => item.cursor)].sort((a, b) => a - b));

    const automation = newest[0]!;
    const fence = store.acquireAutomationSchedulerLock("page-owner", 1_000_000, due - 1)!;
    const slots = [due, due + 60_000, due + 120_000, due + 180_000];
    store.materializeAutomationSlots({
      fence,
      automationId: automation.automationId,
      expectedDefinitionRevision: automation.definitionRevision,
      expectedNextFireAt: automation.nextFireAt!,
      scheduledFor: slots,
      forceDispositions: slots.map((scheduledFor) => ({
        scheduledFor,
        status: "needs_attention" as const,
        reason: "page_fixture",
      })),
      nextFireAt: due + 240_000,
      at: due,
    });
    const occurrenceNewest = store.listAutomationOccurrences(automation.automationId, undefined, 2);
    assert.ok(occurrenceNewest[0]!.cursor > occurrenceNewest[1]!.cursor);
    const occurrenceOlder = store.listAutomationOccurrences(
      automation.automationId,
      undefined,
      3,
      occurrenceNewest.at(-1)!.cursor,
    );
    assert.ok(occurrenceOlder[0]!.cursor > occurrenceOlder[1]!.cursor);
    const occurrenceCatchUp = store.listAutomationOccurrences(
      automation.automationId,
      occurrenceOlder.at(-1)!.cursor,
      10,
    );
    assert.deepEqual(
      occurrenceCatchUp.map((item) => item.cursor),
      [...occurrenceCatchUp.map((item) => item.cursor)].sort((a, b) => a - b),
    );
    const notificationNewest = store.listAutomationNotifications({ actor: "operator:test", limit: 2 }).items;
    assert.ok(notificationNewest[0]!.cursor > notificationNewest[1]!.cursor);
    const notificationOlder = store.listAutomationNotifications({
      actor: "operator:test",
      beforeCursor: notificationNewest.at(-1)!.cursor,
      limit: 3,
    }).items;
    assert.ok(notificationOlder[0]!.cursor > notificationOlder[1]!.cursor);
    const notificationCatchUp = store.listAutomationNotifications({
      actor: "operator:test",
      afterCursor: notificationOlder.at(-1)!.cursor,
      limit: 10,
    }).items;
    assert.deepEqual(
      notificationCatchUp.map((item) => item.cursor),
      [...notificationCatchUp.map((item) => item.cursor)].sort((a, b) => a - b),
    );
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("materializer pages through more than one hundred active definitions", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-many-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const due = Date.parse("2026-03-01T00:01:00.000Z");
    const ids: string[] = [];
    for (let index = 1; index <= 105; index += 1) {
      const automationId = numberedUuid("automation", 1_000 + index);
      ids.push(automationId);
      store.executeAutomationCommand({
        envelope: createCommand(automationId, numberedUuid("command", 1_000 + index)),
        prepared: prepared(due, { mode: "fire_once", graceMs: 60_000 }),
        at: due - 1_000,
      });
    }
    const fence = store.acquireAutomationSchedulerLock("many-owner", 1_000_000, due - 1)!;
    materializeDueAutomations(fence, due + 100);
    assert.equal(ids.filter((automationId) => store.listAutomationOccurrences(automationId).length === 1).length, ids.length);
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a one-shot terminal before dispatch completes exactly once", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-one-shot-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  try {
    const due = Date.parse("2026-04-01T00:01:00.000Z");
    const automationId = numberedUuid("automation", 2_001);
    const oneShot = prepared(due, { mode: "skip" });
    oneShot.definition.schedule = { kind: "at", at: due };
    oneShot.snapshot.target = { ...oneShot.snapshot.target };
    store.executeAutomationCommand({
      envelope: createCommand(automationId, numberedUuid("command", 2_001), {
        kind: "at",
        at: new Date(due).toISOString(),
      }),
      prepared: oneShot,
      at: due - 1_000,
    });
    const fence = store.acquireAutomationSchedulerLock("one-shot-owner", 1_000_000, due - 1)!;
    store.materializeAutomationSlots({
      fence,
      automationId,
      expectedDefinitionRevision: 1,
      expectedNextFireAt: due,
      scheduledFor: [due],
      forceDispositions: [{ scheduledFor: due, status: "skipped", reason: "misfire_policy_skip" }],
      at: due,
    });
    assert.equal(store.getAutomation(automationId)?.status, "completed");
    const completed = store.listAutomationEvents(automationId, 0, 100)
      .filter((event) => event.type === "automation-state" && event.payload.type === "automation-state" && event.payload.action === "completed");
    assert.equal(completed.length, 1);
    const terminalOccurrence = store.listAutomationOccurrences(automationId)[0]!;
    store.executeAutomationCommand({
      envelope: {
        protocol: "spaghedag.automation-commands",
        version: 1,
        commandId: numberedUuid("command", 2_002),
        automationId,
        expectedRevision: store.getAutomation(automationId)!.revision,
        actor: "operator:test",
        intent: { type: "occurrence.cancel", occurrenceId: terminalOccurrence.occurrenceId },
      },
      at: due + 1,
    });
    assert.equal(store.listAutomationEvents(automationId, 0, 100)
      .filter((event) => event.type === "automation-state" && event.payload.type === "automation-state" && event.payload.action === "completed").length, 1);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("authoritative process ownership takes over a stale future DB lease and renews after clock jumps", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-fence-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const stale = store.acquireAutomationSchedulerLock("dead-owner", 60_000, 1_000)!;
    assert.equal(store.acquireAutomationSchedulerLock("new-owner", 30_000, 1_001), undefined);
    const takeover = store.acquireAutomationSchedulerLock("new-owner", 30_000, 1_001, true)!;
    assert.ok(takeover.generation > stale.generation);
    store.releaseAutomationSchedulerLock(takeover);

    let clock = 10_000;
    const scheduler = new AutomationScheduler(() => clock, true);
    const first = scheduler.start();
    clock = first.leaseExpiresAt + 1;
    assert.doesNotThrow(() => scheduler.tick());
    scheduler.stop();
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("busy existing-task schedules do not churn or starve a later eligible automation", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-busy-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  try {
    const root = fs.realpathSync(directory);
    const graph: Graph = {
      id: "busy-existing-graph",
      name: "Busy existing graph",
      nodes: [
        { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
        {
          id: "agent",
          type: "model",
          label: "Agent",
          config: {
            provider: "codex",
            model: "gpt-5.3-codex",
            runtime: "acp",
            permissionPolicy: "deny",
            browserMode: "off",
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
    const busyTaskId = "10000000-0000-4000-8000-000000004001";
    const readyTaskId = "10000000-0000-4000-8000-000000004002";
    const record = (id: string, status: RunRecord["status"]): RunRecord => ({
      id,
      graphId: graph.id,
      graph,
      prompt: "existing task",
      cwd: root,
      projectId,
      revision: 0,
      status,
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
      updatedAt: 1,
    });
    store.saveRun(record(busyTaskId, "running"));
    store.saveRun(record(readyTaskId, "stopped"));
    const due = Date.parse("2026-05-01T00:01:00.000Z");
    const busyAutomationId = numberedUuid("automation", 4_001);
    const readyAutomationId = numberedUuid("automation", 4_002);
    store.executeAutomationCommand({
      envelope: createCommand(
        busyAutomationId,
        numberedUuid("command", 4_001),
        undefined,
        busyTaskId,
      ),
      prepared: prepared(due, { mode: "fire_once", graceMs: 60_000 }, busyTaskId, projectId, root),
      at: due - 1_000,
    });
    store.executeAutomationCommand({
      envelope: createCommand(
        readyAutomationId,
        numberedUuid("command", 4_002),
        undefined,
        readyTaskId,
      ),
      prepared: prepared(due, { mode: "fire_once", graceMs: 60_000 }, readyTaskId, projectId, root),
      at: due - 1_000,
    });
    const fence = store.acquireAutomationSchedulerLock("busy-owner", 1_000_000, due - 1)!;
    for (const automationId of [busyAutomationId, readyAutomationId]) {
      store.materializeAutomationSlots({
        fence,
        automationId,
        expectedDefinitionRevision: 1,
        expectedNextFireAt: due,
        scheduledFor: [due],
        nextFireAt: due + 60_000,
        at: due,
      });
    }
    const busyEventCount = store.listAutomationEvents(busyAutomationId, 0, 100).length;
    const claimed = store.claimNextAutomationOccurrence(fence, 60_000, due)!;
    assert.equal(claimed.automation.automationId, readyAutomationId);
    store.settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claimed.occurrence.occurrenceId,
      status: "cancelled",
      reason: "test_complete",
      at: due + 1,
    });
    for (let attempt = 0; attempt < 60; attempt += 1) {
      assert.equal(store.claimNextAutomationOccurrence(fence, 60_000, due + 2 + attempt), undefined);
    }
    assert.equal(store.listAutomationEvents(busyAutomationId, 0, 100).length, busyEventCount);
    assert.equal(store.listAutomationOccurrences(busyAutomationId)[0]?.status, "queued");
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("every terminal pre-dispatch path retires the durable occurrence preparation", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-prep-cleanup-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  try {
    const due = Date.parse("2026-06-01T00:01:00.000Z");
    const automationId = numberedUuid("automation", 5_001);
    store.executeAutomationCommand({
      envelope: createCommand(automationId, numberedUuid("command", 5_001)),
      prepared: prepared(due, { mode: "fire_once", graceMs: 60_000 }),
      at: due - 1_000,
    });
    const fence = store.acquireAutomationSchedulerLock("cleanup-owner", 60_000, due - 1)!;
    store.materializeAutomationSlots({
      fence,
      automationId,
      expectedDefinitionRevision: 1,
      expectedNextFireAt: due,
      scheduledFor: [due],
      nextFireAt: due + 60_000,
      at: due,
    });
    const claim = store.claimNextAutomationOccurrence(fence, 60_000, due)!;
    store.prepareAutomationOccurrenceCapture({
      fence,
      preparation: {
        occurrenceId: claim.occurrence.occurrenceId,
        taskId,
        commandId: numberedUuid("command", 5_002),
        records: [],
        capturedAt: due,
        taskSnapshotDigest: "c".repeat(64),
        taskRevision: 0,
        contextRevisionId: "70000000-0000-4000-8000-000000005001",
        createdAt: claim.occurrence.createdAt,
      },
      at: due,
    });
    assert.ok(store.getAutomationOccurrencePreparation(claim.occurrence.occurrenceId));
    store.executeAutomationCommand({
      envelope: {
        protocol: "spaghedag.automation-commands",
        version: 1,
        commandId: numberedUuid("command", 5_003),
        automationId,
        expectedRevision: store.getAutomation(automationId)!.revision,
        actor: "operator:test",
        intent: { type: "automation.delete" },
      },
      at: due + 1,
    });
    assert.equal(store.getAutomationOccurrencePreparation(claim.occurrence.occurrenceId), undefined);
    assert.equal(store.getAutomationOccurrence(claim.occurrence.occurrenceId)?.status, "cancelled");
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("existing occurrence capture survives reopen and binds the actual dynamic task context", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-context-capture-"));
  const database = path.join(directory, "state.sqlite");
  const workspace = path.join(directory, "workspace");
  fs.mkdirSync(workspace);
  const localTaskId = "10000000-0000-4000-8000-000000006001";
  const localProjectId = "automation-context-project";
  const automationId = numberedUuid("automation", 6_001);
  const queueCommandId = numberedUuid("command", 6_002);
  let store = new DurableStore(database);
  try {
    const graph: Graph = {
      id: "automation-context-graph",
      name: "Automation context graph",
      nodes: [
        { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
        {
          id: "agent",
          type: "model",
          label: "Agent",
          config: {
            provider: "codex",
            model: "gpt-5.3-codex",
            runtime: "acp",
            permissionPolicy: "deny",
            browserMode: "off",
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
    store.saveProject({
      id: localProjectId,
      name: "Context project",
      root: workspace,
      trust: "trusted",
      trustedAt: 1,
      isolation: "shared",
      color: "#68a4ff",
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: 1,
    });
    const initial: RunRecord = {
      id: localTaskId,
      graphId: graph.id,
      graph,
      prompt: "initial",
      cwd: workspace,
      projectId: localProjectId,
      revision: 0,
      status: "running",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
      updatedAt: 1,
    };
    const initialTurnId = "60000000-0000-4000-8000-000000006001";
    store.beginInitialTaskTurn(initial, initialTurnId, { nodeId: "input" }, 10);
    store.markTaskTurnDispatched(localTaskId, initialTurnId, 11);
    store.settleTaskTurn({
      taskId: localTaskId,
      turnId: initialTurnId,
      status: "succeeded",
      finalOutput: "initial complete",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      recoveryState: "none",
      at: 12,
    });
    const activeContext = store.getActiveTaskContext(localTaskId)!;
    store.upsertAgentSession({
      key: `${localTaskId}:agent`,
      runId: localTaskId,
      nodeId: "agent",
      backend: "codex",
      agentSessionId: "automation-context-native",
      cwd: workspace,
      status: "idle",
      protocolVersion: 1,
      capabilities: { sessionCapabilities: { resume: true } },
      createdAt: 12,
      updatedAt: 12,
    });
    const due = Date.parse("2026-07-01T00:01:00.000Z");
    const preparedDefinition = prepared(
      due,
      { mode: "fire_once", graceMs: 60_000 },
      localTaskId,
      localProjectId,
      workspace,
    );
    preparedDefinition.snapshot.existingTask!.contextRevisionId = "70000000-0000-4000-8000-000000006000";
    preparedDefinition.snapshot.existingTask!.taskRevision = store.getRun(localTaskId)!.revision ?? 0;
    store.executeAutomationCommand({
      envelope: createCommand(
        automationId,
        numberedUuid("command", 6_001),
        undefined,
        localTaskId,
      ),
      prepared: preparedDefinition,
      at: due - 1_000,
    });
    const fence = store.acquireAutomationSchedulerLock("context-owner", 60_000, due - 1)!;
    store.materializeAutomationSlots({
      fence,
      automationId,
      expectedDefinitionRevision: 1,
      expectedNextFireAt: due,
      scheduledFor: [due],
      nextFireAt: due + 60_000,
      at: due,
    });
    const claim = store.claimNextAutomationOccurrence(fence, 60_000, due)!;
    const reference: TaskReferenceRecord = {
      id: "80000000-0000-4000-8000-000000006001",
      type: "project_file",
      taskId: localTaskId,
      association: {
        associationId: queueCommandId,
        kind: "prompt_enqueue",
        commandId: queueCommandId,
        nodeId: "agent",
      },
      provenance: { type: "project_file", scope: "task_workspace", path: "README.md" },
      snapshot: {
        sha256: "d".repeat(64),
        size: 7,
        mimeType: "text/plain",
        binary: false,
        truncated: false,
        storage: "inline_text",
        capturedAt: due,
        includedTextBytes: 7,
        estimatedInputTokens: 2,
      },
      deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
      content: { kind: "text", text: "version-a" },
    };
    const taskRevision = store.getRun(localTaskId)!.revision ?? 0;
    const taskSnapshotDigest = automationTaskSnapshotDigest({
      revision: preparedDefinition.snapshot,
      occurrenceId: claim.occurrence.occurrenceId,
      mutableReferences: [{ id: reference.id, sha256: reference.snapshot.sha256 }],
      dispatchBinding: { taskRevision, contextRevisionId: activeContext.contextRevisionId },
    });
    assert.notEqual(taskSnapshotDigest, automationTaskSnapshotDigest({
      revision: preparedDefinition.snapshot,
      occurrenceId: claim.occurrence.occurrenceId,
      mutableReferences: [{ id: reference.id, sha256: reference.snapshot.sha256 }],
      dispatchBinding: {
        taskRevision,
        contextRevisionId: preparedDefinition.snapshot.existingTask!.contextRevisionId!,
      },
    }));
    store.prepareAutomationOccurrenceCapture({
      fence,
      preparation: {
        occurrenceId: claim.occurrence.occurrenceId,
        taskId: localTaskId,
        commandId: queueCommandId,
        records: [reference],
        capturedAt: due,
        taskSnapshotDigest,
        taskRevision,
        contextRevisionId: activeContext.contextRevisionId,
        createdAt: claim.occurrence.createdAt,
      },
      at: due,
    });
    store.close();
    store = new DurableStore(database);
    const durable = store.getAutomationOccurrencePreparation(claim.occurrence.occurrenceId)!;
    assert.equal((durable.records[0]?.content as { text?: string }).text, "version-a");
    assert.throws(() => store.prepareAutomationOccurrenceCapture({
      fence,
      preparation: {
        ...durable,
        records: [{ ...reference, content: { kind: "text", text: "version-b" } }],
      },
      at: due + 1,
    }), /automation_occurrence_preparation_conflict/);
    const envelope: TaskCommandEnvelope & {
      intent: Extract<TaskCommandEnvelope["intent"], { type: "prompt.enqueue" }>;
    } = {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: queueCommandId,
      taskId: localTaskId,
      expectedRevision: taskRevision,
      actor: "automation-scheduler",
      intent: { type: "prompt.enqueue", nodeId: "agent", prompt: "scheduled prompt", references: [] },
    };
    const admitted = store.enqueuePromptCommand({
      envelope,
      referenceIds: [reference.id],
      referenceRecords: durable.records,
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      automation: {
        occurrenceId: claim.occurrence.occurrenceId,
        schedulerOwnerId: fence.ownerId,
        schedulerGeneration: fence.generation,
        taskSnapshotDigest,
        capturedAt: due,
        taskRevision,
        contextRevisionId: activeContext.contextRevisionId,
      },
      at: due + 1,
    });
    assert.equal(admitted.command.status, "applied");
    const queueItemId = (admitted.command.result as { queueItemId: string }).queueItemId;
    assert.equal(store.getPromptQueueItem(queueItemId)?.contextRevisionId, activeContext.contextRevisionId);
    assert.equal((store.getTaskReference(reference.id)?.content as { text?: string }).text, "version-a");
    assert.equal(store.getAutomationOccurrencePreparation(claim.occurrence.occurrenceId), undefined);
    const firstAdmission = store.admitQueuedPrompt(localTaskId, queueItemId, {
      nodeId: "agent",
      provider: "codex",
      model: "gpt-5.3-codex",
    }, due + 2)!;
    assert.equal(firstAdmission.turn.dispatchState, "not_dispatched");
    store.close();
    store = new DurableStore(database);
    assert.ok(store.markRunningRunsInterrupted().includes(localTaskId));
    assert.equal(store.getPromptQueueItem(queueItemId)?.status, "queued");
    assert.equal(store.getAutomationOccurrence(claim.occurrence.occurrenceId)?.status, "admitted");
    const secondAdmission = store.admitQueuedPrompt(localTaskId, queueItemId, {
      nodeId: "agent",
      provider: "codex",
      model: "gpt-5.3-codex",
    }, due + 3)!;
    store.markTaskTurnDispatched(localTaskId, secondAdmission.turn.turnId, due + 4);
    store.settleTaskTurn({
      taskId: localTaskId,
      turnId: secondAdmission.turn.turnId,
      status: "succeeded",
      finalOutput: "scheduled complete",
      totalUsage: { inputTokens: 2, outputTokens: 2 },
      recoveryState: "none",
      at: due + 5,
    });
    assert.equal(store.getAutomationOccurrence(claim.occurrence.occurrenceId)?.status, "succeeded");
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("startup requeues a claimed pre-dispatch occurrence exactly once and preserves its capture", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-claim-restart-"));
  const database = path.join(directory, "state.sqlite");
  const automationId = numberedUuid("automation", 7_001);
  const due = Date.parse("2026-08-01T00:01:00.000Z");
  let store = new DurableStore(database);
  try {
    store.executeAutomationCommand({
      envelope: createCommand(automationId, numberedUuid("command", 7_001)),
      prepared: prepared(due, { mode: "fire_once", graceMs: 60_000 }),
      at: due - 1_000,
    });
    const oldFence = store.acquireAutomationSchedulerLock("crashed-owner", 60_000, due - 1)!;
    store.materializeAutomationSlots({
      fence: oldFence,
      automationId,
      expectedDefinitionRevision: 1,
      expectedNextFireAt: due,
      scheduledFor: [due],
      nextFireAt: due + 60_000,
      at: due,
    });
    const claim = store.claimNextAutomationOccurrence(oldFence, 60_000, due)!;
    store.prepareAutomationOccurrenceCapture({
      fence: oldFence,
      preparation: {
        occurrenceId: claim.occurrence.occurrenceId,
        taskId,
        commandId: numberedUuid("command", 7_002),
        records: [],
        capturedAt: due,
        taskSnapshotDigest: "e".repeat(64),
        taskRevision: 0,
        contextRevisionId: "70000000-0000-4000-8000-000000007001",
        createdAt: claim.occurrence.createdAt,
      },
      at: due,
    });
    const eventsBefore = store.listAutomationEvents(automationId, 0, 100).length;
    store.close();
    store = new DurableStore(database);
    const newFence = store.acquireAutomationSchedulerLock("restart-owner", 60_000, due + 1, true)!;
    const reconciled = store.reconcileAutomationOccurrencesAtStartup(newFence, due + 1);
    assert.deepEqual(reconciled.map((item) => item.occurrenceId), [claim.occurrence.occurrenceId]);
    assert.equal(reconciled[0]?.status, "queued");
    assert.ok(store.getAutomationOccurrencePreparation(claim.occurrence.occurrenceId));
    assert.equal(store.listAutomationEvents(automationId, 0, 100).length, eventsBefore + 1);
    assert.deepEqual(store.reconcileAutomationOccurrencesAtStartup(newFence, due + 2), []);
    assert.equal(store.listAutomationEvents(automationId, 0, 100).length, eventsBefore + 1);
    assert.equal(store.claimNextAutomationOccurrence(newFence, 60_000, due + 3)?.occurrence.occurrenceId,
      claim.occurrence.occurrenceId);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("fresh automation restart resumes the exact admitted turn when dispatch never began", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-fresh-restart-"));
  const database = path.join(directory, "state.sqlite");
  const projectRoot = path.join(directory, "project");
  fs.mkdirSync(projectRoot);
  const automationId = numberedUuid("automation", 3_001);
  const automationCommandId = numberedUuid("command", 3_001);
  const taskId = "40000000-0000-4000-8000-000000003001";
  const taskCommandId = "50000000-0000-4000-8000-000000003001";
  const turnId = "60000000-0000-4000-8000-000000003001";
  const project: ProjectRecord = {
    id: "automation-recovery-project",
    name: "Automation recovery",
    root: projectRoot,
    trust: "trusted",
    trustedAt: 1,
    isolation: "shared",
    color: "#68a4ff",
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
  let first = new DurableStore(database);
  let restore = installDurableStoreForTests(first);
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  try {
    first.saveProject(project);
    const graph = pureGraph("automation-recovery-graph");
    const parsed = parseAutomationDefinitionInput({
      name: "Recover exact fresh turn",
      schedule: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
      target: {
        kind: "fresh_task",
        projectId: project.id,
        prompt: "fresh crash recovery payload",
        graph,
        workspace: { mode: "shared_read_only" },
      },
    });
    const preparedDefinition = prepareAutomationDefinition({
      automationId,
      commandId: automationCommandId,
      parsed,
    });
    first.executeAutomationCommand({
      envelope: {
        protocol: "spaghedag.automation-commands",
        version: 1,
        commandId: automationCommandId,
        automationId,
        expectedRevision: 0,
        actor: "operator:test",
        intent: { type: "automation.create", definition: parsed },
      },
      prepared: preparedDefinition,
      at: preparedDefinition.snapshot.capturedAt,
    });
    const scheduledFor = preparedDefinition.nextFireAt!;
    const fence = first.acquireAutomationSchedulerLock("restart-owner", 60_000, scheduledFor - 1)!;
    first.materializeAutomationSlots({
      fence,
      automationId,
      expectedDefinitionRevision: 1,
      expectedNextFireAt: scheduledFor,
      scheduledFor: [scheduledFor],
      nextFireAt: scheduledFor + 60_000,
      at: scheduledFor,
    });
    const claim = first.claimNextAutomationOccurrence(fence, 60_000, scheduledFor)!;
    const frozen = preparedDefinition.snapshot.freshTask!;
    const run: RunRecord = {
      id: taskId,
      graphId: graph.id,
      graph,
      prompt: parsed.target.prompt,
      cwd: projectRoot,
      projectId: project.id,
      learningProjectKey: projectRoot,
      revision: 0,
      status: "running",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: scheduledFor,
      updatedAt: scheduledFor,
      instructions: frozen.instructions,
      extensions: { ...frozen.extensions, taskId },
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      activeExtensionImplicit: "allow",
      graphExtensionInvocationIds: {},
      mcp: { ...frozen.mcp, taskId },
      plugins: { ...frozen.plugins, taskId },
    };
    first.beginInitialTaskTurn(run, turnId, { nodeId: "input" }, scheduledFor, {
      occurrenceId: claim.occurrence.occurrenceId,
      taskCommandId,
      schedulerOwnerId: fence.ownerId,
      schedulerGeneration: fence.generation,
      taskSnapshotDigest: "b".repeat(64),
      capturedAt: scheduledFor,
      referenceRecords: [],
    });
    restore();
    first.close();

    const reopened = new DurableStore(database);
    first = reopened;
    restore = installDurableStoreForTests(reopened);
    const recovered = reopened.markRunningRunsInterrupted();
    assert.equal(recovered.includes(taskId), false);
    assert.deepEqual(reopened.listUndispatchedFreshAutomationTaskIds(), [taskId]);
    assert.equal(reopened.getTaskTurn(turnId)?.dispatchState, "not_dispatched");
    resumeUndispatchedFreshAutomationRun(taskId);
    for (let attempt = 0; attempt < 100 && getActiveRun(taskId)?.status === "running"; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(reopened.getTaskTurn(turnId)?.dispatchState, "settled");
    assert.equal(reopened.getAutomationOccurrence(claim.occurrence.occurrenceId)?.status, "succeeded");
    assert.equal(reopened.listTaskEvents(taskId)
      .filter((event) => event.payload.type === "turn-end" && event.turnId === turnId).length, 1);
  } finally {
    restore();
    first.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
