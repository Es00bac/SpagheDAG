import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { runHeadless } from './headless.js';
import type { ProjectRecord, WsEvent } from './types.js';

test('new headless runs always send a trusted project or explicit cwd', async () => {
  const trustedProject: ProjectRecord = {
    id: 'trusted-one',
    name: 'Trusted Workspace',
    root: '/work/trusted-one',
    trust: 'trusted',
    trustedAt: 1,
    isolation: 'shared',
    color: '#68a4ff',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
  const runBodies: Array<Record<string, unknown>> = [];
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/providers') {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
      return;
    }
    if (request.method === 'GET' && request.url === '/api/projects') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify([trustedProject]));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/runs') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        const command = JSON.parse(body) as Record<string, unknown> & {
          commandId: string;
          taskId: string;
          expectedRevision: number;
          intent: Record<string, unknown> & { type: string };
        };
        runBodies.push(command);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-command-results',
          version: 1,
          commandId: command.commandId,
          taskId: command.taskId,
          intentType: command.intent.type,
          status: 'applied',
          replayed: false,
          revisionBefore: command.expectedRevision,
          revisionAfter: 1,
          result: { runId: command.taskId },
        }));
      });
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  const wsServer = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (request, socket, head) => {
    wsServer.handleUpgrade(request, socket, head, (websocket) => {
      wsServer.emit('connection', websocket, request);
    });
  });
  wsServer.on('connection', (socket) => {
    const event: WsEvent = {
      type: 'run-end',
      status: 'ok',
      finalOutput: 'ok',
      totalUsage: { inputTokens: 1, outputTokens: 1 },
    };
    socket.send(JSON.stringify(event), () => socket.close(1000));
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  const server = `http://127.0.0.1:${address.port}`;
  const sink = { write: (_text: string) => undefined };
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-workspace-command-'));

  try {
    assert.equal(
      await runHeadless({
        server,
        prompt: 'project run',
        model: 'glm:test',
        project: 'trusted workspace',
        jsonLegacy: true,
        stdout: sink,
        stderr: sink,
        commandStateRoot: stateRoot,
      }),
      0,
    );
    assert.equal(await runHeadless({
      server,
      prompt: 'ad hoc run',
      model: 'glm:test',
      jsonLegacy: true,
      stdout: sink,
      stderr: sink,
      commandStateRoot: stateRoot,
    }), 2);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  assert.equal(runBodies.length, 1);
  const firstIntent = runBodies[0]?.intent as Record<string, unknown>;
  assert.equal(firstIntent.projectId, trustedProject.id);
  assert.equal('cwd' in firstIntent, false);
  assert.equal(runBodies[0]?.protocol, 'spaghedag.task-commands');
});
