import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import type {
  AutomationCommandEnvelope,
  AutomationEventEnvelope,
  AutomationNotificationReadCommand,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationRevisionView,
} from './types.js';

const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
const AUTOMATION_ID_TWO = '22222222-2222-4222-8222-222222222222';
const OCCURRENCE_ID = '33333333-3333-4333-8333-333333333333';
const TASK_ID = '44444444-4444-4444-8444-444444444444';
const QUEUE_ID = '55555555-5555-4555-8555-555555555555';
const TURN_ID = '66666666-6666-4666-8666-666666666666';
const EVENT_ID = '77777777-7777-4777-8777-777777777777';
const COMMAND_CREATE = '88888888-8888-4888-8888-888888888888';
const COMMAND_UPDATE = '99999999-9999-4999-8999-999999999999';
const COMMAND_TRIGGER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COMMAND_PAUSE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const COMMAND_RESUME = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMMAND_DELETE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const COMMAND_CANCEL = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const COMMAND_READ = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const SHA = 'a'.repeat(64);

interface CliResult { code: number | null; stdout: string; stderr: string }

async function runCli(args: string[], server: string, stateRoot: string): Promise<CliResult> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), ...args], {
    env: { ...process.env, NO_COLOR: '1', SPAGHEDAG_SERVER: server, XDG_CONFIG_HOME: stateRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close') as [number | null];
  return { code, stdout, stderr };
}

async function requestBody(request: IncomingMessage): Promise<string> {
  let raw = '';
  request.setEncoding('utf8');
  for await (const chunk of request) raw += chunk;
  return raw;
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

function automation(automationId = AUTOMATION_ID, cursor = 9): AutomationRecord {
  return {
    protocol: 'spaghedag.automation', version: 1, cursor, automationId,
    revision: 4, definitionRevision: 1, status: 'active',
    definition: {
      name: automationId === AUTOMATION_ID ? 'Nightly audit' : 'Weekly audit',
      schedule: {
        kind: 'cron', expression: '30 2 * * *', timezone: 'America/Denver',
        dialect: 'numeric-vixie-5', dstPolicy: { gap: 'skip', overlap: 'first' },
      },
      target: {
        kind: 'existing_task', taskId: TASK_ID, nodeId: 'review', prompt: 'Audit.',
        projectId: 'project-one',
      },
      misfirePolicy: { mode: 'skip' },
      concurrencyPolicy: { maxActive: 1, overlap: 'skip', maxPending: 1 },
      unattendedPolicy: { approvalPolicy: 'deny', uncertainEffect: 'needs_attention' },
      notifications: { notifyOn: ['failure', 'needs_attention'] },
    },
    frozen: {
      templateDigest: SHA, staticReferenceDigest: 'b'.repeat(64),
      mutableReferencePolicyDigest: 'c'.repeat(64),
    },
    nextFireAt: 1_900_000_000_000, nextFireDefinitionRevision: 1,
    createdByCommandId: COMMAND_CREATE, createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_100,
    capabilities: {
      executionHost: 'local_host', requiresServerRunning: true, providerNativeSchedule: false,
      unattendedWrite: 'unsupported', externalNotifications: false, approvalPolicy: 'deny_only',
      sharedWritableWorkspace: false, successSemantics: 'execution_completed_unverified',
    },
  };
}

function revision(): AutomationRevisionView {
  const record = automation();
  return {
    protocol: 'spaghedag.automation-revision', version: 1,
    automationId: record.automationId, definitionRevision: 1,
    definition: record.definition, frozen: record.frozen,
    capturedAt: 1_800_000_000_010,
    componentCounts: { staticReferences: 0, mutableReferences: 0, extensions: 0, mcpServers: 0, plugins: 0 },
    createdByCommandId: record.createdByCommandId, createdAt: record.createdAt,
  };
}

function occurrence(status: AutomationOccurrenceRecord['status']): AutomationOccurrenceRecord {
  const terminal = status === 'succeeded';
  return {
    protocol: 'spaghedag.automation-occurrence', version: 1, cursor: 20,
    occurrenceId: OCCURRENCE_ID, automationId: AUTOMATION_ID, definitionRevision: 1,
    trigger: 'manual', targetKind: 'existing_task', scheduledFor: 1_800_000_000_000,
    scheduledUtc: 1_800_000_000_000, status,
    dispatchState: terminal ? 'settled' : 'in_flight', templateDigest: SHA,
    selectorDigest: 'b'.repeat(64), taskSnapshotDigest: 'c'.repeat(64),
    taskId: TASK_ID, taskCommandId: COMMAND_TRIGGER, queueItemId: QUEUE_ID, turnId: TURN_ID,
    schedulerOwnerId: 'local-scheduler', schedulerGeneration: 3,
    createdAt: 1_800_000_000_000, capturedAt: 1_800_000_000_010,
    // dispatchedAt is intentionally omitted: it is optional on the frozen wire.
    updatedAt: terminal ? 1_800_000_000_100 : 1_800_000_000_020,
    ...(terminal ? {
      endedAt: 1_800_000_000_100,
      outcome: { executionStatus: 'completed' as const, verificationStatus: 'unverified' as const },
    } : {}),
  };
}

function terminalEvent(): AutomationEventEnvelope {
  return {
    protocol: 'spaghedag.automation-events', version: 1, cursor: 21, seq: 1,
    eventId: EVENT_ID, automationId: AUTOMATION_ID, occurrenceId: OCCURRENCE_ID,
    timestamp: '2027-01-15T08:00:00.100Z', type: 'occurrence-state', notification: true,
    schema: 'spaghedag.automation-events/occurrence-state@1',
    payload: {
      type: 'occurrence-state', occurrenceId: OCCURRENCE_ID, definitionRevision: 1,
      trigger: 'manual', scheduledFor: 1_800_000_000_000, status: 'succeeded',
      taskId: TASK_ID, queueItemId: QUEUE_ID, turnId: TURN_ID, ts: 1_800_000_000_100,
    },
  };
}

test('headless Automation V1 covers exact commands, directional history, provenance waits, and inbox replay', async () => {
  const commands: AutomationCommandEnvelope[] = [];
  const notificationReads: AutomationNotificationReadCommand[] = [];
  const requests: string[] = [];
  let terminalReady = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    if (request.method === 'GET' && url.pathname === '/api/projects') {
      return sendJson(response, [{
        id: 'project-one', name: 'Project One', root: '/tmp/project-one',
        trust: 'trusted', archived: false,
      }]);
    }
    if (request.method === 'GET' && url.pathname === '/api/automations') {
      const items = url.searchParams.has('afterCursor')
        ? [automation(AUTOMATION_ID_TWO, 8), automation(AUTOMATION_ID, 9)]
        : [automation(AUTOMATION_ID, 9), automation(AUTOMATION_ID_TWO, 8)];
      return sendJson(response, {
        protocol: 'spaghedag.automations', version: 1, items,
        nextCursor: 8, previousCursor: 9,
        limits: {
          maxAutomations: 1000, maxPendingOccurrences: 100, maxCatchUpOccurrences: 10,
          maxManagedWorktrees: 128,
          occurrenceHistoryRetention: 'durable_unbounded_v1',
          eventHistoryRetention: 'durable_unbounded_v1',
        },
      });
    }
    if (request.method === 'GET' && url.pathname === `/api/automations/${AUTOMATION_ID}`) {
      return sendJson(response, automation());
    }
    if (request.method === 'GET' && url.pathname === `/api/automations/${AUTOMATION_ID}/revisions/1`) {
      return sendJson(response, revision());
    }
    if (request.method === 'GET' && url.pathname === `/api/automations/${AUTOMATION_ID}/occurrences`) {
      return sendJson(response, {
        protocol: 'spaghedag.automation-occurrences', version: 1,
        automationId: AUTOMATION_ID, items: [occurrence('succeeded')],
        nextCursor: 20, previousCursor: 20,
      });
    }
    if (request.method === 'GET' && url.pathname === `/api/automation-occurrences/${OCCURRENCE_ID}`) {
      return sendJson(response, occurrence(terminalReady ? 'succeeded' : 'running'));
    }
    if (request.method === 'POST' && url.pathname === '/api/automations/schedule-preview') {
      const body = JSON.parse(await requestBody(request)) as { schedule: unknown; after?: number };
      return sendJson(response, {
        protocol: 'spaghedag.automation-schedule-preview', version: 1,
        schedule: {
          kind: 'cron', expression: '30 2 * * *', timezone: 'America/Denver',
          dialect: 'numeric-vixie-5', dstPolicy: { gap: 'skip', overlap: 'first' },
        },
        after: body.after ?? 1_800_000_000_000,
        occurrences: [{
          scheduledFor: 1_800_086_400_000, localDateTime: '2027-01-16T02:30:00.000',
          timezone: 'America/Denver', utcOffsetMinutes: -420,
        }],
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/automations/commands') {
      const command = JSON.parse(await requestBody(request)) as AutomationCommandEnvelope;
      commands.push(command);
      const base = {
        protocol: 'spaghedag.automation-command-results', version: 1,
        commandId: command.commandId, automationId: command.automationId,
        intentType: command.intent.type, status: 'applied', replayed: false,
        revisionBefore: command.expectedRevision, revisionAfter: command.expectedRevision + 1,
      } as const;
      if (command.intent.type === 'automation.create' || command.intent.type === 'automation.update') {
        return sendJson(response, {
          ...base,
          result: {
            type: command.intent.type === 'automation.create' ? 'automation.created' : 'automation.updated',
            automationId: command.automationId, definitionRevision: 1, templateDigest: SHA,
          },
        }, command.intent.type === 'automation.create' ? 201 : 200);
      }
      if (command.intent.type === 'automation.trigger') {
        return sendJson(response, {
          ...base,
          result: { type: 'automation.triggered', automationId: AUTOMATION_ID, occurrenceId: OCCURRENCE_ID, status: 'queued' },
        }, 202);
      }
      if (command.intent.type === 'occurrence.cancel') {
        return sendJson(response, {
          ...base,
          result: {
            type: 'occurrence.cancelled', automationId: AUTOMATION_ID,
            occurrenceId: OCCURRENCE_ID, status: 'succeeded', noOp: true, interruptPending: false,
          },
        });
      }
      return sendJson(response, {
        ...base,
        result: {
          type: 'automation.state_changed', automationId: AUTOMATION_ID,
          status: command.intent.type === 'automation.pause' ? 'paused'
            : command.intent.type === 'automation.delete' ? 'deleted' : 'active',
        },
      });
    }
    if (request.method === 'GET' && /^\/api\/automations\/commands\//.test(url.pathname)) {
      return sendJson(response, { error: 'not found' }, 404);
    }
    if (request.method === 'GET' && url.pathname === '/api/automation-notifications') {
      return sendJson(response, {
        protocol: 'spaghedag.automation-notifications', version: 1,
        actor: url.searchParams.get('actor'), readThroughCursor: 0,
        items: [terminalEvent()], nextCursor: 21, previousCursor: 21,
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/automation-notifications/read') {
      const body = JSON.parse(await requestBody(request)) as AutomationNotificationReadCommand;
      const replayed = notificationReads.some((item) => item.commandId === body.commandId);
      notificationReads.push(body);
      return sendJson(response, {
        protocol: 'spaghedag.automation-notification-results', version: 1,
        commandId: body.commandId, actor: body.actor, previousCursor: 0,
        throughCursor: body.throughCursor, replayed,
      });
    }
    return sendJson(response, { error: 'not found' }, 404);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(`WS ${url.pathname}${url.search}`);
    wss.handleUpgrade(request, socket, head, (client) => wss.emit('connection', client, request));
  });
  wss.on('connection', (socket) => {
    terminalReady = true;
    socket.send(`${JSON.stringify(terminalEvent())}\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-automation-cli-'));
  const definitionFile = join(stateRoot, 'definition.json');
  writeFileSync(definitionFile, JSON.stringify({
    name: 'Updated', schedule: { kind: 'at', at: '2030-01-01T00:00:00Z' },
    target: { kind: 'fresh_task', projectId: 'project-one', prompt: 'Updated prompt' },
  }));
  try {
    const listed = await runCli(['automation', 'list', '--json'], serverUrl, stateRoot);
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).items.map((item: { cursor: number }) => item.cursor), [9, 8]);
    const catchUp = await runCli(['automation', 'list', '--after-cursor', '7', '--json'], serverUrl, stateRoot);
    assert.equal(catchUp.code, 0, catchUp.stderr);
    assert.deepEqual(JSON.parse(catchUp.stdout).items.map((item: { cursor: number }) => item.cursor), [8, 9]);

    const shown = await runCli(['automation', 'show', AUTOMATION_ID, '1', '--json'], serverUrl, stateRoot);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(JSON.parse(shown.stdout).definitionRevision, 1);

    const previewed = await runCli([
      'automation', 'preview', '--cron', '30 2 * * *', '--timezone', 'America/Denver', '--json',
    ], serverUrl, stateRoot);
    assert.equal(previewed.code, 0, previewed.stderr);
    assert.equal(JSON.parse(previewed.stdout).schedule.dstPolicy.gap, 'skip');

    const created = await runCli([
      'automation', 'create', 'Fresh read-only', '--project', 'Project One',
      '--at', '2030-01-01T00:00:00Z', '-p', 'Read the project',
      '--automation-id', AUTOMATION_ID_TWO, '--command-id', COMMAND_CREATE, '--json',
    ], serverUrl, stateRoot);
    assert.equal(created.code, 0, created.stderr);
    const createIntent = commands.find((item) => item.commandId === COMMAND_CREATE)?.intent;
    assert.equal(createIntent?.type, 'automation.create');
    if (createIntent?.type !== 'automation.create' || createIntent.definition.target.kind !== 'fresh_task') {
      throw new Error('expected a fresh-task automation create');
    }
    assert.equal(createIntent.definition.target.workspace, undefined, 'server-owned default must remain omitted');

    const updated = await runCli([
      'automation', 'update', AUTOMATION_ID, '--definition-file', definitionFile,
      '--command-id', COMMAND_UPDATE, '--json',
    ], serverUrl, stateRoot);
    assert.equal(updated.code, 0, updated.stderr);

    for (const [operation, commandId] of [
      ['pause', COMMAND_PAUSE], ['resume', COMMAND_RESUME], ['delete', COMMAND_DELETE],
    ] as const) {
      const result = await runCli([
        'automation', operation, AUTOMATION_ID, '--command-id', commandId, '--json',
      ], serverUrl, stateRoot);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).intentType, `automation.${operation}`);
    }

    terminalReady = false;
    const triggered = await runCli([
      'automation', 'run-now', AUTOMATION_ID, '--command-id', COMMAND_TRIGGER,
      '--wait', '--timeout', '2', '--json',
    ], serverUrl, stateRoot);
    assert.equal(triggered.code, 0, triggered.stderr);
    const jsonl = triggered.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(jsonl[0].result.occurrenceId, OCCURRENCE_ID);
    assert.equal(jsonl[1].occurrenceId, OCCURRENCE_ID);
    assert.equal(jsonl[2].turnId, TURN_ID);
    assert.deepEqual(jsonl[2].outcome, { executionStatus: 'completed', verificationStatus: 'unverified' });
    assert.equal(jsonl[2].schedulerGeneration, 3);
    assert.equal(jsonl[2].dispatchedAt, undefined);

    const history = await runCli([
      'automation', 'history', AUTOMATION_ID, '--before-cursor', '21', '--json',
    ], serverUrl, stateRoot);
    assert.equal(history.code, 0, history.stderr);
    assert.equal(JSON.parse(history.stdout).items[0].turnId, TURN_ID);

    const cancelled = await runCli([
      'automation', 'cancel', OCCURRENCE_ID, '--command-id', COMMAND_CANCEL, '--json',
    ], serverUrl, stateRoot);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(JSON.parse(cancelled.stdout).result.noOp, true);

    const inbox = await runCli(['notification', 'list', '--unread', '--json'], serverUrl, stateRoot);
    assert.equal(inbox.code, 0, inbox.stderr);
    assert.equal(JSON.parse(inbox.stdout).items[0].payload.turnId, TURN_ID);
    const read = await runCli([
      'notification', 'read', '21', '--command-id', COMMAND_READ, '--json',
    ], serverUrl, stateRoot);
    assert.equal(read.code, 0, read.stderr);
    assert.equal(JSON.parse(read.stdout).replayed, false);
    const replay = await runCli([
      'notification', 'read', '21', '--command-id', COMMAND_READ, '--json',
    ], serverUrl, stateRoot);
    assert.equal(replay.code, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).replayed, true);

    assert.ok(requests.includes('GET /api/automations'));
    assert.ok(requests.includes('GET /api/automations?afterCursor=7'));
    assert.ok(requests.includes(`GET /api/automations/${AUTOMATION_ID}/occurrences?beforeCursor=21`));
    assert.ok(requests.includes(`WS /ws/automations/${AUTOMATION_ID}/events?afterSeq=0&follow=true`));
    assert.deepEqual(commands.map((item) => item.intent.type), [
      'automation.create', 'automation.update', 'automation.pause', 'automation.resume',
      'automation.delete', 'automation.trigger', 'occurrence.cancel',
    ]);
    assert.equal(notificationReads.length, 2);
    assert.deepEqual(notificationReads[1], notificationReads[0], 'notification read retry must preserve its exact envelope');
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
