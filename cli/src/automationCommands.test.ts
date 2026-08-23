import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ServerError } from './api.js';
import {
  AmbiguousAutomationCommandError,
  AmbiguousAutomationNotificationCommandError,
  AutomationCommandClient,
  AutomationNotificationCommandClient,
  loadLocalAutomationCommand,
  loadLocalAutomationNotificationCommand,
  localAutomationCommandPath,
} from './automationCommands.js';
import { claimCommandId } from './commandIdLocks.js';
import type {
  AutomationCommandEnvelope,
  AutomationCommandResult,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationRecord,
} from './types.js';

const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
const COMMAND_ID = '22222222-2222-4222-8222-222222222222';
const NOTICE_COMMAND_ID = '33333333-3333-4333-8333-333333333333';
const OCCURRENCE_ID = '44444444-4444-4444-8444-444444444444';
const NOTICE_REJECTED_ID = '77777777-7777-4777-8777-777777777777';

function resource(): AutomationRecord {
  return {
    protocol: 'spaghedag.automation', version: 1, cursor: 1,
    automationId: AUTOMATION_ID, revision: 4, definitionRevision: 1, status: 'active',
    definition: {
      name: 'test', schedule: { kind: 'at', at: 1_900_000_000_000 },
      target: {
        kind: 'existing_task', taskId: '55555555-5555-4555-8555-555555555555',
        nodeId: 'model', prompt: 'go', projectId: 'project',
      },
      misfirePolicy: { mode: 'skip' },
      concurrencyPolicy: { maxActive: 1, overlap: 'skip', maxPending: 1 },
      unattendedPolicy: { approvalPolicy: 'deny', uncertainEffect: 'needs_attention' },
      notifications: { notifyOn: ['failure'] },
    },
    frozen: {
      templateDigest: 'a'.repeat(64), staticReferenceDigest: 'b'.repeat(64),
      mutableReferencePolicyDigest: 'c'.repeat(64),
    },
    createdByCommandId: '66666666-6666-4666-8666-666666666666',
    createdAt: 1, updatedAt: 1,
    capabilities: {
      executionHost: 'local_host', requiresServerRunning: true, providerNativeSchedule: false,
      unattendedWrite: 'unsupported', externalNotifications: false, approvalPolicy: 'deny_only',
      sharedWritableWorkspace: false, successSemantics: 'execution_completed_unverified',
    },
  };
}

function triggerReceipt(command: AutomationCommandEnvelope, replayed: boolean): AutomationCommandResult {
  return {
    protocol: 'spaghedag.automation-command-results', version: 1,
    commandId: command.commandId, automationId: command.automationId,
    intentType: command.intent.type, status: 'applied', replayed,
    revisionBefore: 4, revisionAfter: 5,
    result: {
      type: 'automation.triggered', automationId: command.automationId,
      occurrenceId: OCCURRENCE_ID, status: 'queued',
    },
  };
}

test('automation outbox reconciles an ambiguous exact command before any resend', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-automation-outbox-'));
  let dispatches = 0;
  let accepted: AutomationCommandEnvelope | undefined;
  let reconciled = false;
  const api = {
    async automation(): Promise<AutomationRecord> { return resource(); },
    async dispatchAutomationCommand(command: AutomationCommandEnvelope): Promise<AutomationCommandResult> {
      dispatches += 1;
      accepted = command;
      throw new ServerError('connection dropped', true);
    },
    async automationCommandStatus(): Promise<AutomationCommandResult | undefined> {
      return reconciled && accepted ? triggerReceipt(accepted, true) : undefined;
    },
    async dispatchAutomationNotificationRead(): Promise<AutomationNotificationReadResult> {
      throw new Error('unused');
    },
  };
  try {
    const first = new AutomationCommandClient(api, { stateRoot, actor: 'cli:test' });
    await assert.rejects(
      first.execute(AUTOMATION_ID, { type: 'automation.trigger' }, { commandId: COMMAND_ID }),
      AmbiguousAutomationCommandError,
    );
    assert.equal(dispatches, 1);
    assert.equal(loadLocalAutomationCommand(COMMAND_ID, stateRoot)?.state, 'uncertain');
    assert.equal(statSync(localAutomationCommandPath(COMMAND_ID, stateRoot)).mode & 0o777, 0o600);

    reconciled = true;
    const retry = await new AutomationCommandClient(api, { stateRoot, actor: 'cli:test' }).execute(
      AUTOMATION_ID, { type: 'automation.trigger' }, { commandId: COMMAND_ID },
    );
    assert.equal(retry.result.replayed, true);
    assert.equal(dispatches, 1, 'reconciliation must happen before an exact POST replay');
    assert.equal(loadLocalAutomationCommand(COMMAND_ID, stateRoot)?.state, 'settled');

    await assert.rejects(
      first.execute(AUTOMATION_ID, { type: 'automation.pause' }, { commandId: COMMAND_ID }),
      /different automation mutation|different automation command|different .* mutation/,
    );
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('pending automation receipt remains visibly unsettled and exact-replay owned', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-automation-pending-'));
  const api = {
    async automation(): Promise<AutomationRecord> { return resource(); },
    async automationCommandStatus(): Promise<AutomationCommandResult | undefined> { return undefined; },
    async dispatchAutomationCommand(command: AutomationCommandEnvelope): Promise<AutomationCommandResult> {
      return {
        protocol: 'spaghedag.automation-command-results', version: 1,
        commandId: command.commandId, automationId: command.automationId,
        intentType: command.intent.type, status: 'pending', replayed: false,
      };
    },
    async dispatchAutomationNotificationRead(): Promise<AutomationNotificationReadResult> { throw new Error('unused'); },
  };
  try {
    const executed = await new AutomationCommandClient(api, { stateRoot, actor: 'cli:test' }).execute(
      AUTOMATION_ID, { type: 'automation.pause' }, { commandId: COMMAND_ID },
    );
    assert.equal(executed.result.status, 'pending');
    assert.equal(loadLocalAutomationCommand(COMMAND_ID, stateRoot)?.state, 'uncertain');
    assert.match(loadLocalAutomationCommand(COMMAND_ID, stateRoot)?.lastError ?? '', /remains pending/);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('notification read outbox exact-replays ambiguity and forbids cursor drift', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-automation-notice-'));
  let calls = 0;
  const api = {
    async dispatchAutomationNotificationRead(command: AutomationNotificationReadCommand): Promise<AutomationNotificationReadResult> {
      calls += 1;
      if (calls === 1) throw new ServerError('lost response', true);
      return {
        protocol: 'spaghedag.automation-notification-results', version: 1,
        commandId: command.commandId, actor: command.actor,
        previousCursor: 2, throughCursor: command.throughCursor, replayed: true,
      };
    },
  };
  try {
    const first = new AutomationNotificationCommandClient(api, { stateRoot, actor: 'cli:test' });
    await assert.rejects(first.execute(9, { commandId: NOTICE_COMMAND_ID }), AmbiguousAutomationNotificationCommandError);
    assert.equal(loadLocalAutomationNotificationCommand(NOTICE_COMMAND_ID, stateRoot)?.state, 'uncertain');
    const retry = await first.execute(9, { commandId: NOTICE_COMMAND_ID });
    assert.equal(retry.result.replayed, true);
    assert.equal(loadLocalAutomationNotificationCommand(NOTICE_COMMAND_ID, stateRoot)?.state, 'settled');
    await assert.rejects(first.execute(10, { commandId: NOTICE_COMMAND_ID }), /different notification|different .* mutation/);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('definitive notification read rejection settles instead of claiming ambiguity', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-automation-notice-rejected-'));
  const api = {
    async dispatchAutomationNotificationRead(): Promise<AutomationNotificationReadResult> {
      throw new ServerError('notification command ID conflicts with another envelope', false, 409);
    },
  };
  try {
    const client = new AutomationNotificationCommandClient(api, { stateRoot, actor: 'cli:test' });
    await assert.rejects(
      client.execute(9, { commandId: NOTICE_REJECTED_ID }),
      (error: unknown) => error instanceof ServerError && error.status === 409,
    );
    assert.equal(loadLocalAutomationNotificationCommand(NOTICE_REJECTED_ID, stateRoot)?.state, 'settled');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('shared command-ID lock fails closed across every command domain', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-command-domain-lock-'));
  try {
    claimCommandId(COMMAND_ID, 'automation', { automationId: AUTOMATION_ID, intent: { type: 'automation.pause' } }, stateRoot);
    assert.doesNotThrow(() => claimCommandId(
      COMMAND_ID, 'automation', { automationId: AUTOMATION_ID, intent: { type: 'automation.pause' } }, stateRoot,
    ));
    assert.throws(
      () => claimCommandId(COMMAND_ID, 'task', { taskId: 'task', intent: { type: 'task.stop' } }, stateRoot),
      /an automation command/,
    );
    assert.throws(
      () => claimCommandId(COMMAND_ID, 'automation', { automationId: AUTOMATION_ID, intent: { type: 'automation.resume' } }, stateRoot),
      /different automation mutation/,
    );
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
