import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  streamTaskEvents,
  taskEventCursor,
  taskEventsUrlFor,
  validateTaskEventEnvelope,
} from './taskEvents.js';
import {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type TaskEventEnvelope,
} from './types.js';

function withTimeout<T>(promise: Promise<T>, ms = 3_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`test timed out after ${ms}ms`)), ms);
      timer.unref();
    }),
  ]);
}

function event(
  seq: number,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): TaskEventEnvelope {
  return {
    protocol: TASK_EVENT_PROTOCOL,
    version: TASK_EVENT_VERSION,
    eventId: `event-${seq}`,
    taskId: 'task/one',
    turnId: 'turn-one',
    seq,
    parentEventId: seq === 1 ? null : `event-${seq - 1}`,
    timestamp: `2026-08-20T12:34:${String(seq).padStart(2, '0')}.000Z`,
    type,
    payload,
    schema: `${TASK_EVENT_PROTOCOL}/${type}@${TASK_EVENT_VERSION}`,
    ...extra,
  };
}

test('v1 task stream reconnects from the last sequence, ignores replay, and preserves unknown events', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  const first = event(1, 'future.event', { nested: { kept: true } }, { futureEnvelopeField: 7 });
  const second = event(2, 'text', { type: 'text', nodeId: 'node', delta: 'hello' });
  const terminal = event(3, 'run-end', { status: 'ok', finalOutput: 'hello' });
  const raw = [first, second, terminal].map((item) => JSON.stringify(item));
  const requests: string[] = [];
  let connections = 0;

  server.on('connection', (socket, request) => {
    connections += 1;
    requests.push(request.url ?? '');
    if (connections === 1) {
      socket.send(raw[0]!);
      socket.send(raw[1]!, () => setTimeout(() => socket.terminate(), 10));
      return;
    }
    // A server replaying the cursor event is tolerated, but never emitted
    // twice. The next unseen event must still be contiguous.
    socket.send(raw[1]!);
    socket.send(raw[2]!, () => socket.close(1000));
  });

  const received: TaskEventEnvelope[] = [];
  const receivedRaw: string[] = [];
  const errors: Error[] = [];
  const handle = streamTaskEvents(
    `http://127.0.0.1:${address.port}`,
    'task/one',
    (envelope, rawEnvelope) => {
      received.push(envelope);
      receivedRaw.push(rawEnvelope);
    },
    (error) => errors.push(error),
    {
      retryDelayMs: 10,
      maxRetryDelayMs: 10,
      maxInitialRetries: 1,
      maxReconnectRetries: 2,
    },
  );

  await withTimeout(handle.done);
  assert.equal(taskEventsUrlFor('https://example.test', 'task/one', 9),
    'wss://example.test/ws/tasks/task%2Fone/events?afterSeq=9&follow=true');
  assert.equal(taskEventsUrlFor('https://example.test', 'task/one', 9, false),
    'wss://example.test/ws/tasks/task%2Fone/events?afterSeq=9&follow=false');
  assert.deepEqual(requests, [
    '/ws/tasks/task%2Fone/events?afterSeq=0&follow=true',
    '/ws/tasks/task%2Fone/events?afterSeq=2&follow=true',
  ]);
  assert.deepEqual(received.map((item) => item.seq), [1, 2, 3]);
  assert.deepEqual(receivedRaw, raw);
  assert.deepEqual(received[0], first);
  assert.deepEqual(errors, []);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('v1 task stream rejects a sequence gap after the last accepted envelope', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  server.on('connection', (socket) => {
    socket.send(JSON.stringify(event(1, 'future.event', {})));
    socket.send(JSON.stringify(event(3, 'run-end', { status: 'ok' })));
  });

  const received: number[] = [];
  const errors: Error[] = [];
  const handle = streamTaskEvents(
    `http://127.0.0.1:${address.port}`,
    'task/one',
    (envelope) => received.push(envelope.seq),
    (error) => errors.push(error),
  );

  await withTimeout(handle.done);
  assert.deepEqual(received, [1]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /sequence gap.*expected 2, received 3/);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('v1 task stream rejects an unsupported envelope version before delivery', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ ...event(1, 'future.event', {}), version: 2 }));
  });

  const received: TaskEventEnvelope[] = [];
  const errors: Error[] = [];
  const handle = streamTaskEvents(
    `http://127.0.0.1:${address.port}`,
    'task/one',
    (envelope) => received.push(envelope),
    (error) => errors.push(error),
  );

  await withTimeout(handle.done);
  assert.deepEqual(received, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /unsupported version 2; expected 1/);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('v1 envelope validation diagnoses protocol, version, timestamp, and schema errors', () => {
  const valid = event(1, 'future.event', null);
  assert.equal(validateTaskEventEnvelope(valid), valid);

  for (const [patch, message] of [
    [{ protocol: 'other' }, /unsupported protocol/],
    [{ version: 2 }, /unsupported version/],
    [{ timestamp: 'yesterday' }, /ISO-8601/],
    [{ timestamp: '2026-02-30T12:34:56.000Z' }, /ISO-8601/],
    [{ schema: 'spaghedag.task-events/other@1' }, /schema must be/],
  ] as const) {
    assert.throws(() => validateTaskEventEnvelope({ ...valid, ...patch }), message);
  }
});

test('steer lifecycle events require exact safe delivery evidence and matching turn ownership', () => {
  const turnId = '11111111-1111-4111-8111-111111111111';
  const valid = event(1, 'turn-control', {
    type: 'turn-control',
    turnId,
    action: 'steer-injected',
    commandId: '22222222-2222-4222-8222-222222222222',
    nodeId: 'agent',
    promptSha256: 'a'.repeat(64),
    promptBytes: 17,
    effectId: 'effect-one',
    sessionId: 'session-one',
    backend: 'kimi',
    outcome: 'injected',
    delivery: 'adapter_accepted',
    ts: 2,
  }, { turnId });
  assert.equal(validateTaskEventEnvelope(valid), valid);
  const modified = {
    ...valid,
    payload: {
      ...(valid.payload as object),
      hookActivationId: `hookact_${'b'.repeat(64)}`,
      effectivePromptSha256: 'c'.repeat(64),
      effectivePromptBytes: 49,
    },
  };
  assert.equal(validateTaskEventEnvelope(modified), modified);
  assert.throws(
    () => validateTaskEventEnvelope({
      ...valid,
      payload: { ...(valid.payload as object), hookActivationId: `hookact_${'b'.repeat(64)}` },
    }),
    /all-or-none/,
  );
  assert.throws(
    () => validateTaskEventEnvelope({
      ...valid,
      payload: {
        ...(valid.payload as object),
        action: 'steer-prepared',
        hookActivationId: `hookact_${'b'.repeat(64)}`,
        effectivePromptSha256: 'c'.repeat(64),
        effectivePromptBytes: 49,
        outcome: undefined,
        delivery: undefined,
      },
    }),
    /unknown fields|cannot carry/,
  );
  assert.throws(
    () => validateTaskEventEnvelope({
      ...valid,
      payload: { ...(valid.payload as object), prompt: 'raw prompt must never be in the event' },
    }),
    /unknown fields: prompt/,
  );
  assert.throws(
    () => validateTaskEventEnvelope({
      ...valid,
      payload: { ...(valid.payload as object), turnId: '33333333-3333-4333-8333-333333333333' },
    }),
    /turnId does not match/,
  );
  assert.throws(
    () => validateTaskEventEnvelope({
      ...valid,
      payload: { ...(valid.payload as object), delivery: 'model_consumed' },
    }),
    /delivery is invalid/,
  );
});

test('hook decision envelopes preserve valid hash evidence and reject hostile extra fields', () => {
  const payload = {
    type: 'hook-decision',
    activationId: 'activation-one',
    event: 'UserPromptSubmit',
    subjectId: 'subject-one',
    subjectSha256: 'a'.repeat(64),
    outcome: 'allowed',
    permission: 'allow',
    contextCount: 0,
    contextBytes: 0,
    continuationConsumed: false,
    originalInputSha256: 'b'.repeat(64),
    effectiveInputSha256: 'b'.repeat(64),
    requiredFailure: false,
    reducerVersion: 'spaghedag.hook-reducer/1',
    reason: 'deterministic cohort reduction',
    ts: 2,
  };
  const valid = event(1, 'hook-decision', payload);
  assert.equal(validateTaskEventEnvelope(valid), valid);
  assert.throws(
    () => validateTaskEventEnvelope({
      ...valid,
      payload: { ...payload, stdout: 'secret process output' },
    }),
    /unsupported field stdout/,
  );
});

test('task event cursor uses only an exact durable envelope sequence', () => {
  assert.equal(taskEventCursor([]), 0);
  assert.equal(taskEventCursor([{ type: 'text' }, { type: 'run-end' }]), 0);
  assert.equal(taskEventCursor([event(9, 'run-end', { status: 'ok' })]), 9);
});

test('v1 task stream rejects a reconnect replay whose event identity changed', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  let connection = 0;
  server.on('connection', (socket) => {
    connection += 1;
    if (connection === 1) {
      socket.send(JSON.stringify(event(1, 'text', { type: 'text', nodeId: 'n', delta: 'a' })), () => {
        socket.terminate();
      });
      return;
    }
    socket.send(JSON.stringify({
      ...event(1, 'text', { type: 'text', nodeId: 'n', delta: 'mutated' }),
      eventId: 'different-event-id',
    }));
  });

  const received: number[] = [];
  const errors: Error[] = [];
  const handle = streamTaskEvents(
    `http://127.0.0.1:${address.port}`,
    'task/one',
    (envelope) => received.push(envelope.seq),
    (error) => errors.push(error),
    { retryDelayMs: 10, maxRetryDelayMs: 10, maxReconnectRetries: 1 },
  );

  await withTimeout(handle.done);
  assert.deepEqual(received, [1]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /sequence 1 changed eventId/);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('v1 task stream rejects a broken parent chain before delivery', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  server.on('connection', (socket) => {
    socket.send(JSON.stringify(event(1, 'text', { type: 'text', nodeId: 'n', delta: 'a' })));
    socket.send(JSON.stringify({
      ...event(2, 'run-end', { type: 'run-end', status: 'ok' }),
      parentEventId: 'not-event-1',
    }));
  });

  const received: number[] = [];
  const errors: Error[] = [];
  const handle = streamTaskEvents(
    `http://127.0.0.1:${address.port}`,
    'task/one',
    (envelope) => received.push(envelope.seq),
    (error) => errors.push(error),
  );

  await withTimeout(handle.done);
  assert.deepEqual(received, [1]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /parent chain mismatch at sequence 2/);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
