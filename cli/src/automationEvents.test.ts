import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  automationEventsUrlFor,
  waitForAutomationOccurrence,
} from './automationEvents.js';
import type {
  AutomationEventEnvelope,
  AutomationOccurrenceRecord,
} from './types.js';

const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
const OCCURRENCE_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_OCCURRENCE_ID = '33333333-3333-4333-8333-333333333333';
const TASK_ID = '44444444-4444-4444-8444-444444444444';
const QUEUE_ID = '55555555-5555-4555-8555-555555555555';
const TURN_ID = '66666666-6666-4666-8666-666666666666';

function occurrence(status: AutomationOccurrenceRecord['status']): AutomationOccurrenceRecord {
  return {
    protocol: 'spaghedag.automation-occurrence', version: 1, cursor: 3,
    occurrenceId: OCCURRENCE_ID, automationId: AUTOMATION_ID, definitionRevision: 1,
    trigger: 'manual', targetKind: 'existing_task', scheduledFor: 1_800_000_000_000,
    scheduledUtc: 1_800_000_000_000, status,
    dispatchState: status === 'succeeded' ? 'settled' : 'in_flight',
    templateDigest: 'a'.repeat(64), selectorDigest: 'b'.repeat(64),
    ...(status === 'succeeded' ? {
      taskSnapshotDigest: 'c'.repeat(64), taskId: TASK_ID, queueItemId: QUEUE_ID,
      turnId: TURN_ID, endedAt: 1_800_000_000_100,
      outcome: { executionStatus: 'completed' as const, verificationStatus: 'unverified' as const },
    } : {}),
    createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_100,
  };
}

function event(
  seq: number,
  occurrenceId: string,
  status: AutomationOccurrenceRecord['status'],
): AutomationEventEnvelope {
  const eventId = `${String(seq).padStart(8, '0')}-7777-4777-8777-777777777777`;
  return {
    protocol: 'spaghedag.automation-events', version: 1, cursor: seq, seq,
    eventId, automationId: AUTOMATION_ID, occurrenceId,
    timestamp: new Date(1_800_000_000_000 + seq).toISOString(),
    type: 'occurrence-state', notification: status === 'succeeded',
    schema: 'spaghedag.automation-events/occurrence-state@1',
    payload: {
      type: 'occurrence-state', occurrenceId, definitionRevision: 1,
      trigger: 'manual', scheduledFor: 1_800_000_000_000, status,
      ...(occurrenceId === OCCURRENCE_ID ? { taskId: TASK_ID, queueItemId: QUEUE_ID, turnId: TURN_ID } : {}),
      ts: 1_800_000_000_000 + seq,
    },
  };
}

async function websocketServer(
  onConnection: (socket: import('ws').WebSocket) => void,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (client) => wss.emit('connection', client, request));
  });
  wss.on('connection', onConnection);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server has no address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('automation event URL keeps global cursor and per-automation sequence semantics distinct', () => {
  assert.equal(
    automationEventsUrlFor('http://localhost:4173', { afterCursor: 8, follow: false }),
    'ws://localhost:4173/ws/automations/events?afterCursor=8&follow=false',
  );
  assert.equal(
    automationEventsUrlFor('https://example.test', { automationId: AUTOMATION_ID, afterSeq: 4 }),
    `wss://example.test/ws/automations/${AUTOMATION_ID}/events?afterSeq=4&follow=true`,
  );
});

test('exact occurrence wait ignores other occurrences and returns explicit task/queue/turn provenance', async () => {
  const server = await websocketServer((socket) => {
    socket.send(`${JSON.stringify(event(1, OTHER_OCCURRENCE_ID, 'succeeded'))}\n`);
    socket.send(`${JSON.stringify(event(2, OCCURRENCE_ID, 'running'))}\n`);
    socket.send(`${JSON.stringify(event(3, OCCURRENCE_ID, 'succeeded'))}\n`);
  });
  let reads = 0;
  const seen: AutomationEventEnvelope[] = [];
  try {
    const record = await waitForAutomationOccurrence({
      async automationOccurrence(): Promise<AutomationOccurrenceRecord> {
        reads += 1;
        return reads === 1 ? occurrence('running') : occurrence('succeeded');
      },
    }, server.url, OCCURRENCE_ID, { timeoutMs: 2_000, onEvent: (item) => seen.push(item) });
    assert.equal(record.status, 'succeeded');
    assert.equal(record.taskId, TASK_ID);
    assert.equal(record.queueItemId, QUEUE_ID);
    assert.equal(record.turnId, TURN_ID);
    assert.deepEqual(record.outcome, { executionStatus: 'completed', verificationStatus: 'unverified' });
    assert.equal(reads, 2);
    assert.deepEqual(seen.map((item) => item.occurrenceId), [OTHER_OCCURRENCE_ID, OCCURRENCE_ID, OCCURRENCE_ID]);
  } finally {
    await server.close();
  }
});

test('occurrence wait timeout detaches without issuing cancellation or interruption', async () => {
  const server = await websocketServer(() => { /* hold open */ });
  let reads = 0;
  try {
    await assert.rejects(waitForAutomationOccurrence({
      async automationOccurrence(): Promise<AutomationOccurrenceRecord> {
        reads += 1;
        return occurrence('running');
      },
    }, server.url, OCCURRENCE_ID, { timeoutMs: 30 }), /detached without cancelling/);
    assert.equal(reads, 1);
  } finally {
    await server.close();
  }
});

test('exact occurrence wait fails closed when terminal event ownership differs from the resource', async () => {
  const server = await websocketServer((socket) => {
    const mismatched = event(1, OCCURRENCE_ID, 'succeeded');
    if (mismatched.payload.type === 'occurrence-state') {
      mismatched.payload.turnId = '88888888-8888-4888-8888-888888888888';
    }
    socket.send(`${JSON.stringify(mismatched)}\n`);
  });
  let reads = 0;
  try {
    await assert.rejects(waitForAutomationOccurrence({
      async automationOccurrence(): Promise<AutomationOccurrenceRecord> {
        reads += 1;
        return reads === 1 ? occurrence('running') : occurrence('succeeded');
      },
    }, server.url, OCCURRENCE_ID, { timeoutMs: 2_000 }), /turnId differs from occurrence provenance/);
    assert.equal(reads, 2);
  } finally {
    await server.close();
  }
});
