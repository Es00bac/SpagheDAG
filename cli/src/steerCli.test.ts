import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { TaskCommandEnvelope, TaskCommandStatus, TaskControlView } from './types.js';

const TURN_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TURN_ID = '22222222-2222-4222-8222-222222222222';
const NORMAL_COMMAND_ID = '33333333-3333-4333-8333-333333333333';
const AMBIGUOUS_COMMAND_ID = '44444444-4444-4444-8444-444444444444';

async function runCli(args: string[], server: string, stateRoot: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), ...args], {
    env: { ...process.env, SPAGHEDAG_SERVER: server, XDG_CONFIG_HOME: stateRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

function control(): TaskControlView {
  return {
    protocol: 'spaghedag.task-control', version: 1, taskId: 'task-one', taskRevision: 7,
    queue: { mode: 'running', admission: 'blocked', queued: 0, items: [] },
    activeTurn: {
      turnId: TURN_ID, ordinal: 1, nodeId: 'agent', generation: 2,
      status: 'running', dispatchState: 'in_flight', promptSha256: 'a'.repeat(64),
    },
    steerTargets: [{
      turnId: TURN_ID, nodeId: 'agent', backend: 'kimi', sessionId: 'session-one',
      dispatchId: 'dispatch-one', generation: 2, mode: 'immediate', availability: 'ready',
    }],
    capabilities: {
      queueItemEdit: false, steerMode: 'immediate', interruptMode: 'session_cancel',
      sessionResume: 'native', goalMode: 'host_bound', goalAutoDrive: 'unsupported',
      forkModes: [], sharedWritableFork: false, contextCompaction: 'unsupported',
      combinedRewind: false,
      hookResolution: 'task_stop_only',
    },
    updatedAt: 1,
  };
}

function receipt(command: TaskCommandEnvelope): TaskCommandStatus {
  if (command.intent.type !== 'turn.steer') throw new Error('test received a non-steer mutation');
  return {
    protocol: 'spaghedag.task-command-results', version: 1,
    commandId: command.commandId, taskId: command.taskId, intentType: 'turn.steer',
    status: 'applied', replayed: false,
    revisionBefore: command.expectedRevision, revisionAfter: command.expectedRevision + 1,
    result: {
      turnId: command.intent.turnId, nodeId: command.intent.nodeId,
      sessionId: 'session-one', effectId: `effect-${command.commandId}`,
      promptSha256: createHash('sha256').update(command.intent.prompt).digest('hex'),
      promptBytes: Buffer.byteLength(command.intent.prompt), outcome: 'injected',
      delivery: 'adapter_accepted',
      ...(command.commandId === NORMAL_COMMAND_ID ? {
        hookActivationId: `hookact_${'b'.repeat(64)}`,
        effectivePromptSha256: 'c'.repeat(64),
        effectivePromptBytes: Buffer.byteLength(command.intent.prompt) + 29,
      } : {}),
    },
    actor: command.actor, expectedRevision: command.expectedRevision, intent: command.intent,
  };
}

test('headless steer binds exact target and reconciles ambiguity by GET with no queue fallback', async () => {
  const posts: TaskCommandEnvelope[] = [];
  const urls: string[] = [];
  const receipts = new Map<string, TaskCommandStatus>();
  const server = createServer((request, response) => {
    urls.push(`${request.method} ${request.url}`);
    if (request.method === 'GET' && request.url === '/api/runs/task-one/control') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(control()));
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/commands/')) {
      const commandId = request.url.slice('/api/commands/'.length);
      const found = receipts.get(commandId);
      response.setHeader('content-type', 'application/json');
      if (!found) {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: 'command not found' }));
      } else {
        response.end(JSON.stringify(found));
      }
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      if (request.method !== 'POST' || !request.url?.endsWith(`/turns/${TURN_ID}/steer`)) {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: 'unexpected mutation route' }));
        return;
      }
      const command = JSON.parse(body) as TaskCommandEnvelope;
      posts.push(command);
      const result = receipt(command);
      receipts.set(command.commandId, result);
      if (command.commandId === AMBIGUOUS_COMMAND_ID) {
        response.destroy();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-steer-cli-'));
  try {
    const normal = await runCli([
      'task', 'steer', 'task-one', TURN_ID, 'agent', 'preserve', ' exact  bytes',
      '--command-id', NORMAL_COMMAND_ID, '--output', 'jsonl',
    ], serverUrl, stateRoot);
    assert.equal(normal.code, 0, normal.stderr);
    assert.equal(normal.stderr, '');
    const normalReceipt = JSON.parse(normal.stdout) as TaskCommandStatus;
    assert.equal(normalReceipt.intentType, 'turn.steer');
    assert.equal(normalReceipt.result && (normalReceipt.result as { delivery: string }).delivery, 'adapter_accepted');
    assert.equal(
      normalReceipt.result && (normalReceipt.result as { hookActivationId: string }).hookActivationId,
      `hookact_${'b'.repeat(64)}`,
      'JSONL must preserve exact hook/effective-prompt evidence',
    );
    assert.equal(
      normalReceipt.result && (normalReceipt.result as { effectivePromptSha256: string }).effectivePromptSha256,
      'c'.repeat(64),
    );
    assert.equal(posts[0]!.intent.type, 'turn.steer');
    if (posts[0]!.intent.type !== 'turn.steer') throw new Error('expected steer');
    assert.equal(posts[0]!.intent.prompt, 'preserve  exact  bytes');

    const first = await runCli([
      'task', 'steer', 'task-one', TURN_ID, 'agent', 'ambiguous delivery',
      '--command-id', AMBIGUOUS_COMMAND_ID, '--json',
    ], serverUrl, stateRoot);
    assert.notEqual(first.code, 0);
    assert.equal(first.stdout, '');
    assert.match(first.stderr, /may or may not have reached the server/);

    const second = await runCli([
      'task', 'steer', 'task-one', TURN_ID, 'agent', 'ambiguous delivery',
      '--command-id', AMBIGUOUS_COMMAND_ID, '--json',
    ], serverUrl, stateRoot);
    assert.equal(second.code, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as TaskCommandStatus).commandId, AMBIGUOUS_COMMAND_ID);
    assert.equal(posts.filter((item) => item.commandId === AMBIGUOUS_COMMAND_ID).length, 1);
    assert.ok(urls.includes(`GET /api/commands/${AMBIGUOUS_COMMAND_ID}`));
    assert.equal(urls.some((url) => url.includes('/prompts')), false, 'steer must never fall back to prompt.enqueue');

    const mismatch = await runCli([
      'task', 'steer', 'task-one', OTHER_TURN_ID, 'agent', 'do not send',
    ], serverUrl, stateRoot);
    assert.equal(mismatch.code, 2);
    assert.equal(mismatch.stdout, '');
    assert.match(mismatch.stderr, /not the exact current turn.*nothing was steered/);
    assert.equal(posts.length, 2, 'target mismatch must fail before every mutation route');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
