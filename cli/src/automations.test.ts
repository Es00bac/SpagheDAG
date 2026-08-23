import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AutomationProtocolError,
  formatAutomationOccurrenceHuman,
  formatAutomationRecordHuman,
  parseAutomationCommandResult,
  parseAutomationEvent,
  parseAutomationList,
  parseAutomationNotificationList,
  parseAutomationOccurrence,
  parseAutomationRecord,
  parseAutomationSchedulePreview,
  validateAutomationCursorOrder,
  validateAutomationDefinitionInput,
} from './automations.js';
import type {
  AutomationEventEnvelope,
  AutomationOccurrenceRecord,
  AutomationRecord,
} from './types.js';

const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
const COMMAND_ID = '22222222-2222-4222-8222-222222222222';
const OCCURRENCE_ID = '33333333-3333-4333-8333-333333333333';
const EVENT_ID = '44444444-4444-4444-8444-444444444444';
const TASK_ID = '55555555-5555-4555-8555-555555555555';
const QUEUE_ID = '66666666-6666-4666-8666-666666666666';
const TURN_ID = '77777777-7777-4777-8777-777777777777';
const SHA = 'a'.repeat(64);

function automation(overrides: Partial<AutomationRecord> = {}): AutomationRecord {
  return {
    protocol: 'spaghedag.automation',
    version: 1,
    cursor: 9,
    automationId: AUTOMATION_ID,
    revision: 2,
    definitionRevision: 1,
    status: 'active',
    definition: {
      name: 'Nightly audit',
      schedule: {
        kind: 'cron', expression: '30 2 * * *', timezone: 'America/Denver',
        dialect: 'numeric-vixie-5', dstPolicy: { gap: 'skip', overlap: 'first' },
      },
      target: {
        kind: 'existing_task', taskId: TASK_ID, nodeId: 'review', prompt: 'Audit the tree.',
        projectId: 'project-one',
      },
      misfirePolicy: { mode: 'fire_once', graceMs: 86_400_000 },
      concurrencyPolicy: { maxActive: 1, overlap: 'coalesce_latest', maxPending: 1 },
      unattendedPolicy: { approvalPolicy: 'deny', uncertainEffect: 'needs_attention' },
      notifications: { notifyOn: ['failure', 'needs_attention'] },
    },
    frozen: {
      templateDigest: SHA,
      staticReferenceDigest: 'b'.repeat(64),
      mutableReferencePolicyDigest: 'c'.repeat(64),
    },
    nextFireAt: 1_900_000_000_000,
    nextFireDefinitionRevision: 1,
    createdByCommandId: COMMAND_ID,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_100,
    capabilities: {
      executionHost: 'local_host', requiresServerRunning: true,
      providerNativeSchedule: false, unattendedWrite: 'unsupported', externalNotifications: false,
      approvalPolicy: 'deny_only', sharedWritableWorkspace: false,
      successSemantics: 'execution_completed_unverified',
    },
    ...overrides,
  };
}

function occurrence(overrides: Partial<AutomationOccurrenceRecord> = {}): AutomationOccurrenceRecord {
  return {
    protocol: 'spaghedag.automation-occurrence', version: 1, cursor: 15,
    occurrenceId: OCCURRENCE_ID, automationId: AUTOMATION_ID, definitionRevision: 1,
    trigger: 'scheduled', targetKind: 'existing_task', scheduledFor: 1_800_000_000_000,
    scheduledUtc: 1_800_000_000_000, status: 'succeeded', dispatchState: 'settled',
    templateDigest: SHA, selectorDigest: 'b'.repeat(64), taskSnapshotDigest: 'c'.repeat(64),
    taskId: TASK_ID, taskCommandId: COMMAND_ID, queueItemId: QUEUE_ID, turnId: TURN_ID,
    recoveryState: 'none', createdAt: 1_799_999_999_000, capturedAt: 1_800_000_000_010,
    dispatchedAt: 1_800_000_000_020, updatedAt: 1_800_000_000_100,
    startedAt: 1_800_000_000_030, endedAt: 1_800_000_000_100,
    outcome: { executionStatus: 'completed', verificationStatus: 'unverified' },
    ...overrides,
  };
}

function occurrenceEvent(status: AutomationOccurrenceRecord['status'] = 'succeeded'): AutomationEventEnvelope {
  return {
    protocol: 'spaghedag.automation-events', version: 1, cursor: 20, seq: 7,
    eventId: EVENT_ID, automationId: AUTOMATION_ID, occurrenceId: OCCURRENCE_ID,
    timestamp: '2027-01-15T08:00:00.000Z', type: 'occurrence-state', notification: true,
    schema: 'spaghedag.automation-events/occurrence-state@1',
    payload: {
      type: 'occurrence-state', occurrenceId: OCCURRENCE_ID, definitionRevision: 1,
      trigger: 'scheduled', scheduledFor: 1_800_000_000_000, status,
      taskId: TASK_ID, queueItemId: QUEUE_ID, turnId: TURN_ID, ts: 1_800_000_000_100,
    },
  };
}

test('strict automation resources preserve local-host and execution-vs-verification truth', () => {
  const record = parseAutomationRecord(automation(), AUTOMATION_ID);
  assert.equal(record.capabilities.successSemantics, 'execution_completed_unverified');
  assert.equal(record.definition.target.kind, 'existing_task');
  const item = parseAutomationOccurrence(occurrence(), OCCURRENCE_ID);
  assert.deepEqual(item.outcome, { executionStatus: 'completed', verificationStatus: 'unverified' });
  assert.match(formatAutomationRecordHuman(record), /server must be running/);
  assert.match(formatAutomationRecordHuman(record), /correctness remains unverified/);
  assert.match(formatAutomationOccurrenceHuman(item), /task 55555555/);
  assert.match(formatAutomationOccurrenceHuman(item), /queue 66666666/);
  assert.match(formatAutomationOccurrenceHuman(item), /turn 77777777/);
  assert.match(formatAutomationOccurrenceHuman(item), /verification unverified/);
});

test('automation parser rejects overclaims, unknown fields, and unsafe terminal controls', () => {
  const overclaim = structuredClone(automation()) as unknown as Record<string, unknown>;
  (overclaim.capabilities as Record<string, unknown>).providerNativeSchedule = true;
  assert.throws(() => parseAutomationRecord(overclaim), AutomationProtocolError);

  const extra = { ...automation(), verified: true };
  assert.throws(() => parseAutomationRecord(extra), /unsupported field verified/);

  const hostile = structuredClone(automation());
  hostile.definition.name = 'safe\u001b[31mred';
  assert.throws(() => parseAutomationRecord(hostile), /unsafe control/);
});

test('definition input enforces capture policy and does not treat prose as schedule semantics', () => {
  const valid = validateAutomationDefinitionInput({
    name: 'One shot',
    schedule: { kind: 'at', at: '2030-01-01T00:00:00Z' },
    target: {
      kind: 'fresh_task', projectId: 'project-one', prompt: 'Run checks',
      references: [{
        id: '88888888-8888-4888-8888-888888888888', type: 'project_file',
        path: 'README.md', capture: 'at_occurrence',
      }],
    },
  });
  assert.equal(valid.target.references?.[0]?.capture, 'at_occurrence');

  const invalid = structuredClone(valid);
  invalid.target.references![0]!.capture = 'at_definition' as never;
  assert.throws(() => validateAutomationDefinitionInput(invalid), /capture must be at_occurrence/);
  assert.throws(() => validateAutomationDefinitionInput({
    ...valid, schedule: { kind: 'cron', expression: 'every morning', timezone: 'UTC' },
  }), /normalized dialect|numeric-vixie-5|schedule/);
});

test('events and notification lists preserve exact occurrence task coordinates', () => {
  const parsed = parseAutomationEvent(occurrenceEvent());
  assert.equal(parsed.occurrenceId, OCCURRENCE_ID);
  assert.equal(parsed.payload.type === 'occurrence-state' && parsed.payload.turnId, TURN_ID);
  const notifications = parseAutomationNotificationList({
    protocol: 'spaghedag.automation-notifications', version: 1, actor: 'cli:test',
    readThroughCursor: 10, items: [occurrenceEvent()], nextCursor: 20, previousCursor: 20,
  }, 'cli:test');
  assert.equal(notifications.items[0]?.payload.type, 'occurrence-state');

  const mismatch = structuredClone(occurrenceEvent());
  mismatch.occurrenceId = '99999999-9999-4999-8999-999999999999';
  assert.throws(() => parseAutomationEvent(mismatch), /identity mismatch/);
});

test('cursor order is strict: default and backward windows descend, catch-up pages ascend', () => {
  const view = parseAutomationList({
    protocol: 'spaghedag.automations', version: 1,
    items: [automation({ cursor: 9 }), automation({ automationId: '99999999-9999-4999-8999-999999999999', cursor: 7 })],
    nextCursor: 7, previousCursor: 9,
    limits: {
      maxAutomations: 1000, maxPendingOccurrences: 100, maxCatchUpOccurrences: 10,
      maxManagedWorktrees: 128,
      occurrenceHistoryRetention: 'durable_unbounded_v1', eventHistoryRetention: 'durable_unbounded_v1',
    },
  });
  assert.deepEqual(view.items.map((item) => item.cursor), [9, 7]);
  assert.doesNotThrow(() => validateAutomationCursorOrder([9, 7], 'descending', 'items'));
  assert.throws(() => validateAutomationCursorOrder([9, 7], 'ascending', 'items'), /strictly ascending/);
  assert.throws(() => validateAutomationCursorOrder([7, 7], 'descending', 'items'), /strictly descending/);
});

test('command receipts and previews are lossless and strictly discriminated', () => {
  const result = parseAutomationCommandResult({
    protocol: 'spaghedag.automation-command-results', version: 1,
    commandId: COMMAND_ID, automationId: AUTOMATION_ID, intentType: 'automation.trigger',
    status: 'applied', replayed: false, revisionBefore: 2, revisionAfter: 3,
    result: { type: 'automation.triggered', automationId: AUTOMATION_ID, occurrenceId: OCCURRENCE_ID, status: 'queued' },
  });
  assert.equal(result.result?.type, 'automation.triggered');

  const preview = parseAutomationSchedulePreview({
    protocol: 'spaghedag.automation-schedule-preview', version: 1,
    schedule: {
      kind: 'cron', expression: '30 2 * * *', timezone: 'America/Denver',
      dialect: 'numeric-vixie-5', dstPolicy: { gap: 'skip', overlap: 'first' },
    },
    after: 1_800_000_000_000,
    occurrences: [{
      scheduledFor: 1_800_086_400_000, localDateTime: '2027-01-16T02:30:00.000',
      timezone: 'America/Denver', utcOffsetMinutes: -420,
    }],
  });
  assert.equal(preview.occurrences[0]?.utcOffsetMinutes, -420);
});
