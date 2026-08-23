import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { Api } from './api.js';

test('task event API addresses one durable envelope by encoded task and sequence', async () => {
  let requested = '';
  const server = createServer((request, response) => {
    requested = request.url ?? '';
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      protocol: 'spaghedag.task-events',
      version: 1,
      schema: 'spaghedag.task-events/test@1',
      eventId: 'event-7',
      taskId: 'task/one',
      turnId: 'turn-one',
      parentEventId: 'event-6',
      seq: 7,
      timestamp: '2026-08-21T12:00:00.000Z',
      type: 'test',
      payload: { type: 'test' },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  try {
    const event = await new Api(`http://127.0.0.1:${address.port}`).taskEvent('task/one', 7);
    assert.equal(event.seq, 7);
    assert.equal(requested, '/api/runs/task%2Fone/events/7');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
