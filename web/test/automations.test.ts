import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  getAutomation,
  getAutomationOccurrence,
  getAutomationRevision,
  listAutomationNotifications,
  listAutomationOccurrences,
  listAutomations,
  previewAutomationSchedule,
} from "../src/api";
import {
  createAutomationCommandEnvelope,
  parseAutomationCommandOutboxRecord,
} from "../src/automationCommands";
import {
  automationDraftKey,
  createAutomationDraftRecord,
  newAutomationDraftKey,
  prepareAutomationDraft,
} from "../src/automationDrafts";
import {
  parseAutomationList,
  parseAutomationNotificationList,
  parseAutomationOccurrence,
  parseAutomationOccurrenceList,
  parseAutomationRecord,
  parseAutomationSchedulePreview,
  parseAutomationTaskProvenance,
  parseNotificationReadResult,
} from "../src/automations";
import { AutomationNotificationCenter } from "../src/components/AutomationNotificationCenter";
import { AutomationWorkbench } from "../src/components/AutomationWorkbench";
import { parseTaskEventEnvelope } from "../src/taskEvents";
import type {
  AutomationEventEnvelope,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationRevisionView,
  AutomationTaskProvenance,
  WsEvent,
} from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const commandId = "123e4567-e89b-42d3-a456-426614174010";
const digest = (character: string) => character.repeat(64);
const now = 1_787_300_000_000;

function automation(overrides: Partial<AutomationRecord> = {}): AutomationRecord {
  return {
    protocol: "spaghedag.automation",
    version: 1,
    cursor: 12,
    automationId: "automation/weekday-review",
    revision: 4,
    definitionRevision: 2,
    status: "active",
    definition: {
      name: "Weekday review <safe text>",
      schedule: {
        kind: "cron",
        expression: "0 9 * * 1-5",
        timezone: "America/Denver",
        dialect: "numeric-vixie-5",
        dstPolicy: { gap: "skip", overlap: "first" },
      },
      target: {
        kind: "fresh_task",
        projectId: "project/one",
        graphId: "flow/review",
        prompt: "Review the current project without changing files.",
        workspace: { mode: "isolated_git_worktree" },
        references: [{ id: "reference/readme", type: "project_file", path: "README.md", capture: "at_occurrence" }],
      },
      misfirePolicy: { mode: "fire_once", graceMs: 3_600_000 },
      concurrencyPolicy: { maxActive: 1, overlap: "coalesce_latest", maxPending: 1 },
      unattendedPolicy: { approvalPolicy: "deny", uncertainEffect: "needs_attention" },
      notifications: { notifyOn: ["failure", "needs_attention", "skipped"] },
    },
    frozen: {
      templateDigest: digest("a"),
      projectBindingDigest: digest("b"),
      graphDigest: digest("c"),
      staticReferenceDigest: digest("d"),
      mutableReferencePolicyDigest: digest("e"),
      effectFreeProofDigest: digest("f"),
    },
    safetyProof: {
      verdict: "effect_free_read_only",
      policyVersion: "automation-v1",
      graphDigest: digest("c"),
      forbiddenCapabilities: [],
      reasons: ["No effectful runtime nodes."],
    },
    nextFireAt: now + 3_600_000,
    nextFireDefinitionRevision: 2,
    createdByCommandId: commandId,
    createdAt: now - 20_000,
    updatedAt: now,
    capabilities: {
      executionHost: "local_host",
      requiresServerRunning: true,
      providerNativeSchedule: false,
      unattendedWrite: "unsupported",
      externalNotifications: false,
      approvalPolicy: "deny_only",
      sharedWritableWorkspace: false,
      successSemantics: "execution_completed_unverified",
    },
    ...overrides,
  };
}

function occurrence(overrides: Partial<AutomationOccurrenceRecord> = {}): AutomationOccurrenceRecord {
  return {
    protocol: "spaghedag.automation-occurrence",
    version: 1,
    cursor: 22,
    occurrenceId: "occurrence/2026-08-21T15:00:00Z",
    automationId: "automation/weekday-review",
    definitionRevision: 2,
    trigger: "scheduled",
    targetKind: "fresh_task",
    scheduledFor: now,
    scheduledUtc: now,
    status: "succeeded",
    dispatchState: "settled",
    templateDigest: digest("a"),
    selectorDigest: digest("2"),
    taskSnapshotDigest: digest("3"),
    taskId: "task/from-automation",
    taskCommandId: commandId,
    createdAt: now,
    capturedAt: now + 10,
    dispatchedAt: now + 20,
    updatedAt: now + 100,
    startedAt: now + 30,
    endedAt: now + 100,
    outcome: { executionStatus: "completed", verificationStatus: "unverified" },
    ...overrides,
  };
}

function event(cursor = 31): AutomationEventEnvelope {
  return {
    protocol: "spaghedag.automation-events",
    version: 1,
    cursor,
    seq: 4,
    eventId: `event/${cursor}`,
    automationId: "automation/weekday-review",
    occurrenceId: "occurrence/2026-08-21T15:00:00Z",
    timestamp: "2026-08-21T15:00:00.000Z",
    type: "occurrence-state",
    payload: {
      type: "occurrence-state",
      occurrenceId: "occurrence/2026-08-21T15:00:00Z",
      definitionRevision: 2,
      trigger: "scheduled",
      scheduledFor: now,
      status: "succeeded",
      taskId: "task/from-automation",
      ts: now + 100,
    },
    notification: true,
    schema: "spaghedag.automation-events/occurrence-state@1",
  };
}

function list(items: AutomationRecord[]) {
  return {
    protocol: "spaghedag.automations" as const,
    version: 1 as const,
    items,
    limits: {
      maxAutomations: 1_000,
      maxPendingOccurrences: 100,
      maxCatchUpOccurrences: 10,
      maxManagedWorktrees: 128,
      occurrenceHistoryRetention: "durable_unbounded_v1" as const,
      eventHistoryRetention: "durable_unbounded_v1" as const,
    },
  };
}

test("automation parsers preserve fixed scheduler and execution-outcome truth", () => {
  const parsed = parseAutomationRecord(automation());
  assert.equal(parsed.definition.schedule.kind, "cron");
  assert.equal(parsed.capabilities.providerNativeSchedule, false);
  assert.equal(parsed.capabilities.successSemantics, "execution_completed_unverified");
  assert.equal(parseAutomationOccurrence(occurrence()).outcome?.verificationStatus, "unverified");
  const fenced = parseAutomationOccurrence(occurrence({ schedulerOwnerId: "scheduler/host-a", schedulerGeneration: 3 }));
  assert.equal(fenced.schedulerGeneration, 3);

  assert.throws(() => parseAutomationRecord({
    ...automation(),
    capabilities: { ...automation().capabilities, successSemantics: "objective_verified" },
  }), /capability truth/i);
  assert.throws(() => parseAutomationOccurrence({ ...occurrence(), scheduledUtc: now + 1 }), /UTC slot/i);
  assert.throws(() => parseAutomationOccurrence({ ...occurrence(), outcome: { executionStatus: "completed", verificationStatus: "certain" } }), /outcome/i);
  assert.throws(() => parseAutomationOccurrence({ ...occurrence(), schedulerOwnerId: "scheduler/host-a" }), /owner and generation together/i);
  assert.throws(() => parseAutomationRecord({ ...automation(), health: "running" }), /unsupported field health/i);
});

test("automation pages enforce newest/backward descending and live suffix ascending boundaries", () => {
  const newer = automation({ automationId: "automation/newer", cursor: 12 });
  const older = automation({ automationId: "automation/older", cursor: 11 });
  assert.deepEqual(parseAutomationList(list([newer, older])).items.map((item) => item.cursor), [12, 11]);
  assert.equal(parseAutomationList(list([newer, older])).limits.maxManagedWorktrees, 128);
  assert.throws(() => parseAutomationList({ ...list([newer, older]), limits: { ...list([]).limits, maxManagedWorktrees: 0 } }), /maxManagedWorktrees.*positive/i);
  const { maxManagedWorktrees: _maxManagedWorktrees, ...missingWorktreeLimit } = list([]).limits;
  assert.throws(() => parseAutomationList({ ...list([newer, older]), limits: missingWorktreeLimit }), /maxManagedWorktrees.*safe integer/i);
  assert.throws(() => parseAutomationList(list([older, newer])), /strictly descending/i);
  assert.deepEqual(parseAutomationList(list([older, newer]), { order: "ascending", afterCursor: 10 }).items.map((item) => item.cursor), [11, 12]);
  assert.throws(() => parseAutomationList(list([older]), { order: "ascending", afterCursor: 11 }), /afterCursor/i);

  const latest = occurrence({ occurrenceId: "occurrence/latest", cursor: 22 });
  const prior = occurrence({ occurrenceId: "occurrence/prior", cursor: 21 });
  const occurrencePage = { protocol: "spaghedag.automation-occurrences", version: 1, automationId: latest.automationId, items: [latest, prior] };
  assert.equal(parseAutomationOccurrenceList(occurrencePage, latest.automationId).items[0]?.cursor, 22);
  assert.throws(() => parseAutomationOccurrenceList({ ...occurrencePage, items: [prior, latest] }, latest.automationId), /strictly descending/i);

  const notificationPage = { protocol: "spaghedag.automation-notifications", version: 1, actor: "operator:web:test", readThroughCursor: 29, items: [event(31), event(30)] };
  assert.equal(parseAutomationNotificationList(notificationPage, "operator:web:test").items[0]?.cursor, 31);
  assert.throws(() => parseAutomationNotificationList({ ...notificationPage, items: [event(30), event(31)] }, "operator:web:test"), /strictly descending/i);
  assert.equal(parseAutomationNotificationList({ ...notificationPage, items: [event(30), event(31)] }, "operator:web:test", { order: "ascending", afterCursor: 29 }).items[1]?.cursor, 31);
});

test("automation preview and task provenance reject ambiguous time identities", () => {
  const preview = {
    protocol: "spaghedag.automation-schedule-preview",
    version: 1,
    schedule: automation().definition.schedule,
    after: now - 1,
    occurrences: [
      { scheduledFor: now, localDateTime: "2026-08-21 09:00", timezone: "America/Denver", utcOffsetMinutes: -360 },
      { scheduledFor: now + 86_400_000, localDateTime: "2026-08-22 09:00", timezone: "America/Denver", utcOffsetMinutes: -360 },
    ],
  };
  assert.equal(parseAutomationSchedulePreview(preview).occurrences.length, 2);
  assert.throws(() => parseAutomationSchedulePreview({ ...preview, occurrences: [...preview.occurrences].reverse() }), /strictly chronological/i);

  const provenance: AutomationTaskProvenance = {
    automationId: "automation/weekday-review",
    definitionRevision: 2,
    occurrenceId: "occurrence/2026-08-21T15:00:00Z",
    trigger: "scheduled",
    scheduledFor: now,
    scheduledUtc: now,
    capturedAt: now + 10,
    dispatchedAt: now + 20,
    targetKind: "fresh_task",
    templateDigest: digest("a"),
    selectorDigest: digest("2"),
    taskSnapshotDigest: digest("3"),
  };
  assert.equal(parseAutomationTaskProvenance(provenance).selectorDigest, digest("2"));
  const { dispatchedAt: _dispatchedAt, ...beforeDispatch } = provenance;
  assert.equal(parseAutomationTaskProvenance(beforeDispatch).dispatchedAt, undefined);
  assert.throws(() => parseAutomationTaskProvenance({ ...provenance, scheduledUtc: now + 1 }), /UTC slot/i);
  assert.throws(() => parseAutomationTaskProvenance({ ...provenance, workspacePath: "/secret/path" }), /unsupported field workspacePath/i);

  const origin: Extract<WsEvent, { type: "automation-origin" }> = {
    type: "automation-origin",
    automationId: provenance.automationId,
    definitionRevision: provenance.definitionRevision,
    occurrenceId: provenance.occurrenceId,
    trigger: provenance.trigger,
    scheduledFor: provenance.scheduledFor,
    scheduledUtc: provenance.scheduledUtc,
    capturedAt: provenance.capturedAt,
    dispatchedAt: provenance.dispatchedAt,
    targetKind: provenance.targetKind,
    templateDigest: provenance.templateDigest,
    selectorDigest: provenance.selectorDigest,
    taskSnapshotDigest: provenance.taskSnapshotDigest,
    ts: now + 20,
  };
  const envelope = parseTaskEventEnvelope({
    protocol: "spaghedag.task-events",
    version: 1,
    eventId: "event/automation-origin",
    taskId: "task/from-automation",
    turnId: "turn/one",
    parentEventId: null,
    seq: 1,
    timestamp: "2026-08-21T15:00:00.000Z",
    type: "automation-origin",
    payload: origin,
    schema: "spaghedag.task-events/automation-origin@1",
  }, "task/from-automation");
  assert.equal(envelope.payload.selectorDigest, digest("2"));
});

test("automation and notification journals bind exact identities and monotonic acknowledgements", () => {
  const envelope = createAutomationCommandEnvelope({
    commandId,
    automationId: "automation/weekday-review",
    expectedRevision: 4,
    actor: "operator:web:test",
    intent: { type: "automation.pause" },
  });
  const outbox = parseAutomationCommandOutboxRecord({ commandId, envelope, state: "uncertain", createdAt: now, updatedAt: now + 1 });
  assert.equal(outbox.envelope.expectedRevision, 4);
  assert.throws(() => parseAutomationCommandOutboxRecord({ ...outbox, commandId: "123e4567-e89b-42d3-a456-426614174011" }), /identity/i);

  const receipt = parseNotificationReadResult({
    protocol: "spaghedag.automation-notification-results",
    version: 1,
    commandId,
    actor: "operator:web:test",
    previousCursor: 20,
    throughCursor: 31,
    replayed: true,
  }, commandId, "operator:web:test");
  assert.equal(receipt.replayed, true);
  assert.throws(() => parseNotificationReadResult({ ...receipt, previousCursor: 32 }), /cannot move backwards/i);
});

test("automation definition drafts isolate project and definition scopes and retain exact locks", () => {
  assert.equal(newAutomationDraftKey("project/one"), "new:project:project/one");
  assert.equal(newAutomationDraftKey("project/two"), "new:project:project/two");
  assert.equal(automationDraftKey("automation/weekday-review"), "automation:automation/weekday-review");

  const locked = prepareAutomationDraft({
    projectId: "project/one",
    prompt: "Frozen prompt",
    references: [{ id: "reference/readme", type: "project_file", path: "README.md", capture: "at_occurrence" }],
    lock: { commandId, automationId: "automation/weekday-review", intentType: "automation.update", expectedRevision: 4 },
  });
  const record = createAutomationDraftRecord(automationDraftKey("automation/weekday-review"), locked, now);
  assert.equal(record.lock?.commandId, commandId);
  assert.equal(record.references[0]?.capture, "at_occurrence");
  const other = prepareAutomationDraft(record);
  other.references[0]!.path = "CHANGED.md";
  assert.equal(record.references[0]?.path, "README.md");
  assert.equal(prepareAutomationDraft(undefined).workspaceMode, "shared_read_only");
});

test("automation APIs encode exact resources, preview body, and cursor modes", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const record = automation();
  const occurrenceRecord = occurrence();
  const revision: AutomationRevisionView = {
    protocol: "spaghedag.automation-revision",
    version: 1,
    automationId: record.automationId,
    definitionRevision: record.definitionRevision,
    definition: record.definition,
    frozen: record.frozen,
    safetyProof: record.safetyProof,
    capturedAt: now,
    componentCounts: { staticReferences: 0, mutableReferences: 1, extensions: 0, mcpServers: 0, plugins: 0 },
    createdByCommandId: commandId,
    createdAt: now,
  };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const body = url === "/api/automations/schedule-preview"
      ? { protocol: "spaghedag.automation-schedule-preview", version: 1, schedule: record.definition.schedule, after: now - 1, occurrences: [{ scheduledFor: now, localDateTime: "2026-08-21 09:00", timezone: "America/Denver", utcOffsetMinutes: -360 }] }
      : url.startsWith("/api/automation-notifications")
        ? { protocol: "spaghedag.automation-notifications", version: 1, actor: "operator:web:test", readThroughCursor: 29, items: [event(31), event(30)] }
        : url.includes("/revisions/")
          ? revision
          : url.startsWith("/api/automation-occurrences/")
            ? occurrenceRecord
            : url.includes("/occurrences")
              ? { protocol: "spaghedag.automation-occurrences", version: 1, automationId: record.automationId, items: [occurrenceRecord] }
              : url === `/api/automations/${encodeURIComponent(record.automationId)}`
                ? record
                : list([record]);
    return new Response(JSON.stringify(body), { status: url === "/api/automations/schedule-preview" ? 200 : 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    assert.equal((await listAutomations({ beforeCursor: 13, limit: 100 })).items[0]?.cursor, 12);
    assert.equal((await getAutomation(record.automationId)).automationId, record.automationId);
    assert.equal((await getAutomationRevision(record.automationId, 2)).definitionRevision, 2);
    assert.equal((await listAutomationOccurrences(record.automationId, { beforeCursor: 23 })).items[0]?.cursor, 22);
    assert.equal((await getAutomationOccurrence(occurrenceRecord.occurrenceId)).taskId, "task/from-automation");
    assert.equal((await previewAutomationSchedule({ schedule: record.definition.schedule, after: now - 1, count: 1 })).occurrences.length, 1);
    assert.equal((await listAutomationNotifications({ actor: "operator:web:test", beforeCursor: 32 })).items.length, 2);
    assert.deepEqual(requests.map((request) => request.url), [
      "/api/automations?beforeCursor=13&limit=100",
      "/api/automations/automation%2Fweekday-review",
      "/api/automations/automation%2Fweekday-review/revisions/2",
      "/api/automations/automation%2Fweekday-review/occurrences?beforeCursor=23",
      "/api/automation-occurrences/occurrence%2F2026-08-21T15%3A00%3A00Z",
      "/api/automations/schedule-preview",
      "/api/automation-notifications?actor=operator%3Aweb%3Atest&beforeCursor=32",
    ]);
    assert.deepEqual(JSON.parse(requests[5]?.body ?? "{}"), { schedule: record.definition.schedule, after: now - 1, count: 1 });
    await assert.rejects(() => listAutomations({ afterCursor: 1, beforeCursor: 2 }), /either afterCursor or beforeCursor/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("automation surfaces preserve terminology, accessibility, and narrow-screen controls", () => {
  const workbench = renderToStaticMarkup(React.createElement(AutomationWorkbench, { active: false, onOpenTask: () => undefined }));
  assert.match(workbench, /Automations/);
  assert.match(workbench, /Definitions schedule occurrences/);
  assert.match(workbench, /Schedule durable coding tasks/);

  const inbox = renderToStaticMarkup(React.createElement(AutomationNotificationCenter, {
    open: true,
    onClose: () => undefined,
    onUnreadChange: () => undefined,
    onOpenAutomation: () => undefined,
    onOpenTask: () => undefined,
  }));
  assert.match(inbox, /Durable in-app record/);
  assert.match(inbox, /authoritative/);
  assert.match(inbox, /best-effort mirrors/);
  assert.match(inbox, /aria-label="Close automation inbox"/);

  const source = readFileSync(new URL("../src/components/AutomationWorkbench.tsx", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(source, /Automation → occurrence → task/);
  assert.match(source, /Execution completed.*does not claim objective verification/s);
  assert.match(readFileSync(new URL("../src/components/RunConsole.tsx", import.meta.url), "utf8"), /Unavailable — not dispatched/);
  assert.match(source, /No unattended approval/);
  assert.match(source, /Shared read-only · safe default/);
  assert.match(source, /explicit opt-in, never a fallback/);
  const notificationSource = readFileSync(new URL("../src/components/AutomationNotificationCenter.tsx", import.meta.url), "utf8");
  assert.match(notificationSource, /onUnreadChangeRef\.current = onUnreadChange/);
  assert.match(notificationSource, /onUnreadChangeRef\.current\(unreadEvents\.length, overflow\)/);
  assert.doesNotMatch(notificationSource, /\[onUnreadChange, overflow, unreadEvents\.length\]/);
  assert.match(styles, /@media \(max-width: 820px\)[\s\S]*\.automation-workbench \{ display: flex; flex-direction: column/);
  assert.match(styles, /\.automation-editor label \{[^}]*font-size: 12px/);
  assert.match(styles, /\.automation-inbox:not\(\.open\) \{ display: none; \}/);
});
