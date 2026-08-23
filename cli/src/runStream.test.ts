import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { streamRun } from './runStream.js';
import type { WsEvent } from './types.js';

function withTimeout<T>(promise: Promise<T>, ms = 3_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`test timed out after ${ms}ms`)), ms);
      timer.unref();
    }),
  ]);
}

test('reconnect replay is deduplicated while fresh events remain ordered', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  const transcript: WsEvent[] = [
    { type: 'node-start', nodeId: 'work', provider: 'codex', model: 'test', ts: 1 },
    { type: 'text', nodeId: 'work', delta: 'alpha' },
  ];
  let connections = 0;
  server.on('connection', (socket, request) => {
    connections += 1;
    const after = Number(new URL(request.url ?? '/', 'http://localhost').searchParams.get('after') ?? 0);
    for (const event of transcript.slice(after)) socket.send(JSON.stringify(event));
    if (connections === 1) {
      setTimeout(() => {
        const event: WsEvent = { type: 'text', nodeId: 'work', delta: ' beta' };
        transcript.push(event);
        socket.send(JSON.stringify(event), () => setTimeout(() => socket.terminate(), 10));
      }, 10);
      return;
    }
    setTimeout(() => {
      const event: WsEvent = {
        type: 'run-end',
        status: 'ok',
        finalOutput: 'alpha beta',
        totalUsage: { inputTokens: 1, outputTokens: 2 },
      };
      transcript.push(event);
      socket.send(JSON.stringify(event), () => socket.close(1000));
    }, 10);
  });

  const received: WsEvent[] = [];
  const errors: Error[] = [];
  const reconnects: number[] = [];
  const handle = streamRun(
    `http://127.0.0.1:${address.port}`,
    'durable-run',
    (event) => received.push(event),
    (error) => errors.push(error),
    {
      retryDelayMs: 10,
      maxRetryDelayMs: 10,
      maxInitialRetries: 1,
      maxReconnectRetries: 2,
      onReconnect: (attempt) => reconnects.push(attempt),
    },
  );

  await withTimeout(handle.done);
  assert.equal(connections, 2);
  assert.deepEqual(
    received.map((event) =>
      event.type === 'text' ? `${event.type}:${event.delta}` : event.type,
    ),
    ['node-start', 'text:alpha', 'text: beta', 'run-end'],
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(reconnects, [1]);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('continuation offset skips the prior terminal turn', async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  const oldTurn: WsEvent[] = [
    { type: 'node-start', nodeId: 'agent', provider: 'claude', model: 'old', ts: 1 },
    { type: 'text', nodeId: 'agent', delta: 'old output' },
    {
      type: 'run-end',
      status: 'ok',
      finalOutput: 'old output',
      totalUsage: { inputTokens: 1, outputTokens: 1 },
    },
  ];
  const newTurn: WsEvent[] = [
    { type: 'agent-turn-start', nodeId: 'agent', prompt: 'continue', continued: true, ts: 2 },
    { type: 'text', nodeId: 'agent', delta: 'new output' },
    {
      type: 'run-end',
      status: 'ok',
      finalOutput: 'new output',
      totalUsage: { inputTokens: 2, outputTokens: 2 },
    },
  ];
  server.on('connection', (socket, request) => {
    const after = Number(new URL(request.url ?? '/', 'http://localhost').searchParams.get('after') ?? 0);
    for (const event of [...oldTurn, ...newTurn].slice(after)) socket.send(JSON.stringify(event));
    setTimeout(() => socket.close(1000), 10);
  });

  const received: WsEvent[] = [];
  const handle = streamRun(
    `http://127.0.0.1:${address.port}`,
    'continued-run',
    (event) => received.push(event),
    (error) => assert.fail(error.message),
    { skipEvents: oldTurn.length },
  );

  await withTimeout(handle.done);
  assert.deepEqual(received, newTurn);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
