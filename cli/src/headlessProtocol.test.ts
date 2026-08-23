import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { CLI_EXIT_CODE } from './exitCodes.js';
import {
  readPromptFromStdin,
  resolveHeadlessOutputMode,
  runHeadless,
} from './headless.js';
import { loadLocalCommand } from './taskCommands.js';
import {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type McpCatalog,
  type TaskCommandEnvelope,
  type WsEvent,
} from './types.js';

type EventPayload = WsEvent | Record<string, unknown>;

interface HarnessOptions {
  events?: EventPayload[];
  startDelayMs?: number;
  socketDelayMs?: number;
  socketCloseDelayMs?: number;
  attach?: { id: string; status: string; events: EventPayload[]; finalStatus?: string };
  approvals?: Array<Record<string, unknown>>;
  stopDelayMs?: number;
  providers?: unknown[];
  control?: Record<string, unknown>;
  controlRevision?: number;
  queueItemId?: string;
  mcpCatalog?: McpCatalog;
}

interface Harness {
  url: string;
  starts: number;
  stops: number;
  enqueues: number;
  cancels: number;
  interrupts: number;
  mcpCatalogGets: number;
  streamConnections: number;
  lastStart: TaskCommandEnvelope | undefined;
  lastEnqueue: TaskCommandEnvelope | undefined;
  lastInterrupt: TaskCommandEnvelope | undefined;
  close(): Promise<void>;
}

function eventEnvelope(taskId: string, seq: number, payload: EventPayload): Record<string, unknown> {
  const type = String(payload.type);
  const payloadRecord = payload as Record<string, unknown>;
  return {
    protocol: TASK_EVENT_PROTOCOL,
    version: TASK_EVENT_VERSION,
    eventId: `event-${seq}`,
    taskId,
    turnId: typeof payloadRecord.turnId === 'string' ? payloadRecord.turnId : 'turn-current',
    seq,
    parentEventId: seq === 1 ? null : `event-${seq - 1}`,
    timestamp: `2026-08-21T12:34:${String(seq).padStart(2, '0')}.000Z`,
    type,
    payload,
    schema: `${TASK_EVENT_PROTOCOL}/${type}@${TASK_EVENT_VERSION}`,
  };
}

function controlView(
  taskId: string,
  activeTurn?: Record<string, unknown>,
  taskRevision = 1,
): Record<string, unknown> {
  return {
    protocol: 'spaghedag.task-control',
    version: 1,
    taskId,
    taskRevision,
    queue: {
      mode: 'running',
      admission: 'eligible',
      queued: 0,
      items: [],
    },
    ...(activeTurn ? { activeTurn } : {}),
    steerTargets: [],
    capabilities: {
      queueItemEdit: false,
      steerMode: 'unsupported',
      interruptMode: 'session_cancel',
      sessionResume: 'native',
      goalMode: 'host_bound',
      goalAutoDrive: 'unsupported',
      forkModes: ['isolated_git_worktree'],
      sharedWritableFork: false,
      contextCompaction: 'manual_fresh_replay',
      combinedRewind: false,
      hookResolution: 'task_stop_only',
    },
    updatedAt: 1,
  };
}

const MCP_SERVER_ID = '11111111-1111-4111-8111-111111111111';

function liveMcpCatalog(): McpCatalog {
  return {
    protocol: 'spaghedag.mcp-catalog',
    version: 1,
    frozen: false,
    revision: 4,
    capturedAt: 1,
    digest: 'd'.repeat(64),
    entries: [{
      serverId: MCP_SERVER_ID,
      name: 'managed-tools',
      scope: 'user',
      enabled: true,
      transport: { type: 'stdio', command: '/bin/echo', args: [], env: [] },
      timeoutMs: 30_000,
      source: 'configured',
      serverRevision: 1,
      configDigest: 'c'.repeat(64),
      readiness: {
        state: 'ready', missingEnvironmentVariables: [],
        evidence: 'static_validation', checkedAt: 1,
      },
      createdAt: 1,
      updatedAt: 1,
    }],
    selectedServerIds: [],
    conflicts: [],
    warnings: [{
      code: 'mcp_timeout_advisory_only',
      message: 'timeoutMs is advisory and unenforced',
      serverId: MCP_SERVER_ID,
    }],
    capabilities: {
      transports: ['stdio'],
      oauth: 'unsupported',
      credentialStorage: 'environment_references',
      toolPolicyEnforcement: 'provider_managed_unverified',
      liveHealthProbe: false,
    },
    limits: {
      maxServers: 64, maxSelectedServers: 16, maxNameBytes: 64,
      maxArgs: 64, maxArgBytes: 2_048, maxBindings: 32, maxUrlBytes: 4_096,
    },
  };
}

async function body(request: IncomingMessage): Promise<string> {
  let raw = '';
  request.setEncoding('utf8');
  for await (const chunk of request) raw += chunk;
  return raw;
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

async function harness(options: HarnessOptions): Promise<Harness> {
  let starts = 0;
  let stops = 0;
  let enqueues = 0;
  let cancels = 0;
  let interrupts = 0;
  let mcpCatalogGets = 0;
  let streamConnections = 0;
  let runGets = 0;
  let startedTaskId = '';
  let lastStart: TaskCommandEnvelope | undefined;
  let lastEnqueue: TaskCommandEnvelope | undefined;
  let lastInterrupt: TaskCommandEnvelope | undefined;
  const timers = new Set<NodeJS.Timeout>();
  const later = (fn: () => void, ms: number): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };
  const httpServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/api/providers') {
      return json(response, options.providers ?? []);
    }
    if (request.method === 'GET' && url.pathname === '/api/mcp') {
      mcpCatalogGets += 1;
      return json(response, options.mcpCatalog ?? {});
    }
    if (request.method === 'GET' && url.pathname === '/api/approvals') {
      return json(response, options.approvals ?? []);
    }
    if (request.method === 'GET' && url.pathname === '/api/acp/sessions') {
      const runId = url.searchParams.get('runId') ?? '';
      return json(response, [{
        key: `${runId}:agent`, runId, nodeId: 'agent', backend: 'glm',
        agentSessionId: 'native-1', cwd: '/tmp', status: 'idle', protocolVersion: 1,
        createdAt: 1, updatedAt: 1,
      }]);
    }
    if (request.method === 'GET' && /^\/api\/runs\/[^/]+\/control$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/')[3]!);
      const activeTurn = options.attach?.status === 'running'
        ? {
            turnId: 'turn-current',
            ordinal: 1,
            nodeId: 'agent',
            generation: 1,
            status: 'running',
            dispatchState: 'in_flight',
            promptSha256: 'a'.repeat(64),
          }
        : undefined;
      return json(response, options.control ?? controlView(id, activeTurn, options.controlRevision));
    }
    if (request.method === 'GET' && url.pathname.startsWith('/api/runs/')) {
      runGets += 1;
      const id = decodeURIComponent(url.pathname.slice('/api/runs/'.length));
      if (options.attach) {
        return json(response, {
          id,
          status: runGets === 1 ? options.attach.status : options.attach.finalStatus ?? options.attach.status,
          revision: 1,
          events: options.attach.events,
          finalOutput: 'answer',
        });
      }
      return json(response, { id, status: 'ok', revision: 1, events: [], finalOutput: 'answer' });
    }
    if (request.method === 'POST' && url.pathname === '/api/runs') {
      starts += 1;
      const command = JSON.parse(await body(request)) as TaskCommandEnvelope;
      lastStart = command;
      startedTaskId = command.taskId;
      const respond = (): void => json(response, {
        protocol: 'spaghedag.task-command-results',
        version: 1,
        commandId: command.commandId,
        taskId: command.taskId,
        intentType: command.intent.type,
        status: 'applied',
        replayed: false,
        revisionBefore: command.expectedRevision,
        revisionAfter: 1,
        result: { runId: command.taskId, referenceIds: [] },
      }, 202);
      if (options.startDelayMs) later(respond, options.startDelayMs);
      else respond();
      return;
    }
    if (request.method === 'POST' && /\/api\/runs\/[^/]+\/prompts$/.test(url.pathname)) {
      enqueues += 1;
      const command = JSON.parse(await body(request)) as TaskCommandEnvelope;
      lastEnqueue = command;
      return json(response, {
        protocol: 'spaghedag.task-command-results', version: 1,
        commandId: command.commandId, taskId: command.taskId, intentType: command.intent.type,
        status: 'applied', replayed: false, revisionBefore: command.expectedRevision,
        revisionAfter: command.expectedRevision + 1,
        result: {
          queueItemId: options.queueItemId ?? 'queue-one', ordinal: 2, position: 1,
          status: 'queued', nodeId: 'agent', promptSha256: 'b'.repeat(64),
          referenceIds: [], invocationIds: [],
        },
      }, 202);
    }
    if (request.method === 'POST' && /\/api\/runs\/[^/]+\/prompts\/[^/]+\/cancel$/.test(url.pathname)) {
      cancels += 1;
      const command = JSON.parse(await body(request)) as TaskCommandEnvelope;
      return json(response, {
        protocol: 'spaghedag.task-command-results', version: 1,
        commandId: command.commandId, taskId: command.taskId, intentType: command.intent.type,
        status: 'applied', replayed: false, revisionBefore: command.expectedRevision,
        revisionAfter: command.expectedRevision + 1,
        result: { queueItemId: options.queueItemId ?? 'queue-one', status: 'cancelled' },
      });
    }
    if (request.method === 'POST' && /\/api\/runs\/[^/]+\/turns\/[^/]+\/interrupt$/.test(url.pathname)) {
      interrupts += 1;
      const command = JSON.parse(await body(request)) as TaskCommandEnvelope;
      lastInterrupt = command;
      return json(response, {
        protocol: 'spaghedag.task-command-results', version: 1,
        commandId: command.commandId, taskId: command.taskId, intentType: command.intent.type,
        status: 'applied', replayed: false, revisionBefore: command.expectedRevision,
        revisionAfter: command.expectedRevision + 1,
        result: {
          turnId: command.intent.type === 'turn.interrupt' ? command.intent.turnId : '',
          status: 'cancelling', accepted: true,
        },
      }, 202);
    }
    if (request.method === 'POST' && /\/api\/runs\/[^/]+\/stop$/.test(url.pathname)) {
      stops += 1;
      const command = JSON.parse(await body(request)) as TaskCommandEnvelope;
      const respond = (): void => json(response, {
        protocol: 'spaghedag.task-command-results',
        version: 1,
        commandId: command.commandId,
        taskId: command.taskId,
        intentType: command.intent.type,
        status: 'applied',
        replayed: false,
        revisionBefore: command.expectedRevision,
        revisionAfter: command.expectedRevision + 1,
        result: { runId: command.taskId },
      }, 202);
      if (options.stopDelayMs) later(respond, options.stopDelayMs);
      else respond();
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  const wsServer = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (request, socket, head) => {
    wsServer.handleUpgrade(request, socket, head, (websocket) => {
      wsServer.emit('connection', websocket, request);
    });
  });
  wsServer.on('connection', (socket, request) => {
    streamConnections += 1;
    const match = /^\/ws\/tasks\/([^/]+)\/events/.exec(request.url ?? '');
    const taskId = match ? decodeURIComponent(match[1]!) : startedTaskId;
    const send = (): void => {
      if (socket.readyState !== WebSocket.OPEN) return;
      for (const [index, payload] of (options.events ?? []).entries()) {
        socket.send(JSON.stringify(eventEnvelope(taskId, index + 1, payload)));
      }
      if (options.socketCloseDelayMs !== undefined) {
        later(() => {
          if (socket.readyState === WebSocket.OPEN) socket.close(1000);
        }, options.socketCloseDelayMs);
      }
    };
    if (options.socketDelayMs) later(send, options.socketDelayMs);
    else send();
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  return {
    url: `http://127.0.0.1:${address.port}`,
    get starts() { return starts; },
    get stops() { return stops; },
    get enqueues() { return enqueues; },
    get cancels() { return cancels; },
    get interrupts() { return interrupts; },
    get mcpCatalogGets() { return mcpCatalogGets; },
    get streamConnections() { return streamConnections; },
    get lastStart() { return lastStart; },
    get lastEnqueue() { return lastEnqueue; },
    get lastInterrupt() { return lastInterrupt; },
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const client of wsServer.clients) client.terminate();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function sinks(): {
  stdout: { write(text: string): void };
  stderr: { write(text: string): void };
  out(): string;
  err(): string;
} {
  let out = '';
  let err = '';
  return {
    stdout: { write: (text) => { out += text; } },
    stderr: { write: (text) => { err += text; } },
    out: () => out,
    err: () => err,
  };
}

test('prompt stdin is explicit, fatal UTF-8 and strips one pipeline newline', async () => {
  async function* valid(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('first\nsecond\n');
  }
  async function* invalid(): AsyncGenerator<Uint8Array> {
    yield Uint8Array.from([0xff]);
  }
  assert.equal(await readPromptFromStdin(valid()), 'first\nsecond');
  await assert.rejects(readPromptFromStdin(invalid()), /not valid UTF-8/);
  assert.equal(resolveHeadlessOutputMode({ json: true }), 'jsonl');
  assert.throws(() => resolveHeadlessOutputMode({ json: true, output: 'final' }), /cannot be combined/);
});

test('human, v1 JSONL, and final-only modes reserve stdout for the requested result', async () => {
  for (const mode of ['human', 'jsonl', 'final'] as const) {
    const server = await harness({
      events: [
        { type: 'text', nodeId: 'agent', delta: 'answer' },
        { type: 'run-end', status: 'ok', finalOutput: 'answer', totalUsage: {} },
      ],
    });
    const io = sinks();
    try {
      assert.equal(await runHeadless({
        server: server.url,
        prompt: 'work',
        model: 'glm:test',
        cwd: '/tmp',
        output: mode,
        stdout: io.stdout,
        stderr: io.stderr,
      }), CLI_EXIT_CODE.SUCCESS);
      if (mode === 'human') {
        assert.equal(io.out(), 'answer');
        assert.match(io.err(), /run-end ok/);
      } else if (mode === 'jsonl') {
        const lines = io.out().trim().split('\n').map((line) => JSON.parse(line) as { protocol: string });
        assert.equal(lines.length, 2);
        assert.ok(lines.every((line) => line.protocol === TASK_EVENT_PROTOCOL));
      } else {
        assert.equal(io.out(), 'answer\n');
        assert.equal(io.err(), '');
      }
    } finally {
      await server.close();
    }
  }
});

test('new-task MCP flags bind only enabled/explicit catalogs while none and omission stay nonblocking', async () => {
  const cases: Array<{
    label: string;
    options: { mcp?: 'enabled' | 'none'; mcpServers?: string[] };
    expected: unknown;
    catalogGets: number;
  }> = [
    {
      label: 'enabled',
      options: { mcp: 'enabled' },
      expected: { mode: 'enabled', expectedCatalogDigest: 'd'.repeat(64) },
      catalogGets: 1,
    },
    {
      label: 'explicit',
      options: { mcpServers: [MCP_SERVER_ID] },
      expected: {
        mode: 'explicit', serverIds: [MCP_SERVER_ID], expectedCatalogDigest: 'd'.repeat(64),
      },
      catalogGets: 1,
    },
    {
      label: 'none',
      options: { mcp: 'none' },
      expected: { mode: 'none' },
      catalogGets: 0,
    },
    {
      label: 'omitted',
      options: {},
      expected: undefined,
      catalogGets: 0,
    },
  ];
  for (const item of cases) {
    const stateRoot = mkdtempSync(join(tmpdir(), `spaghedag-headless-mcp-${item.label}-`));
    const server = await harness({
      mcpCatalog: liveMcpCatalog(),
      events: item.label === 'enabled'
        ? [{
            type: 'mcp-session-configuration', phase: 'adapter-accepted', nodeId: 'agent',
            provider: 'glm', sessionKey: 'task:agent', catalogDigest: 'f'.repeat(64),
            configurationDigest: 'e'.repeat(64), serverIds: [MCP_SERVER_ID],
            servers: [{ serverId: MCP_SERVER_ID, name: 'managed-tools', transport: 'stdio' }],
            credentialState: 'available', missingEnvironmentVariables: [],
            adapterSupport: { stdio: true, http: false, sse: false },
            healthClaim: 'configuration-only', resumed: false,
            reason: 'configuration admitted; timeout hint remains unenforced', ts: 1,
          }, { type: 'run-end', status: 'ok', finalOutput: 'done', totalUsage: {} }]
        : [{ type: 'run-end', status: 'ok', finalOutput: 'done', totalUsage: {} }],
    });
    const io = sinks();
    try {
      assert.equal(await runHeadless({
        server: server.url,
        prompt: 'work', model: 'glm:test', cwd: '/tmp', output: 'human',
        commandStateRoot: stateRoot,
        ...item.options,
        stdout: io.stdout, stderr: io.stderr,
      }), CLI_EXIT_CODE.SUCCESS, `${item.label}: ${io.err()}`);
      assert.equal(server.lastStart?.intent.type, 'task.start');
      if (server.lastStart?.intent.type !== 'task.start') throw new Error('expected task.start');
      assert.deepEqual(server.lastStart.intent.mcp, item.expected, item.label);
      assert.equal(server.mcpCatalogGets, item.catalogGets, item.label);
      if (item.label === 'enabled') {
        assert.match(io.err(), /\[mcp\] MCP session configuration adapter-accepted/);
        assert.match(io.err(), /configuration digest e{64}/);
        assert.match(io.err(), /adapter support stdio yes · http no · sse no/);
        assert.match(io.err(), /health claim configuration-only · no live connectivity inferred/);
        assert.match(io.err(), /timeout hint remains unenforced/);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
      await server.close();
    }
  }
});

test('--effort uses exact model capabilities and rejects unsupported levels before task.start', async () => {
  const providers = [{
    id: 'glm', configured: true, models: ['glm-5.3'],
    reasoningLevels: ['low', 'high'],
    modelProfiles: [{
      provider: 'glm', id: 'glm-5.3', label: 'GLM 5.3',
      reasoningLevels: ['minimal', 'high', 'max'], defaultEffort: 'high',
      modalities: ['text'], strengths: ['coding'], scores: {}, agentic: true, note: '',
    }],
  }];
  const server = await harness({
    providers,
    events: [{ type: 'run-end', status: 'ok', finalOutput: 'done', totalUsage: {} }],
  });
  try {
    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work', model: 'glm:glm-5.3', effort: 'ultra', cwd: '/tmp',
      stdout: { write: () => undefined }, stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.INVALID_INPUT);
    assert.equal(server.starts, 0);

    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work', model: 'glm:glm-5.3', effort: 'max', cwd: '/tmp',
      stdout: { write: () => undefined }, stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.SUCCESS);
    assert.equal(server.starts, 1);
    assert.equal(server.lastStart?.intent.type, 'task.start');
    if (server.lastStart?.intent.type !== 'task.start') throw new Error('expected task.start');
    const modelNode = server.lastStart.intent.graph?.nodes.find((node) => node.type === 'model');
    assert.equal(modelNode?.config.effort, 'max');
  } finally {
    await server.close();
  }
});

test('active resumed prompts require explicit durable queue ownership', async () => {
  const server = await harness({ attach: { id: 'active-task', status: 'running', events: [] } });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'next work',
      output: 'final',
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.INVALID_INPUT);
    assert.equal(server.enqueues, 0);
    assert.equal(server.streamConnections, 0);
    assert.match(io.err(), /not idle\/eligible.*--queue/s);
  } finally {
    await server.close();
  }
});

test('queued prompt uses the authoritative control revision and returns its durable receipt without attaching', async () => {
  const server = await harness({
    attach: { id: 'active-task', status: 'running', events: [] },
    controlRevision: 9,
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'next work',
      queue: true,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    assert.equal(server.enqueues, 1);
    assert.equal(server.streamConnections, 0);
    assert.equal(io.out(), '');
    assert.match(io.err(), /queued queue-one · position 1/);
    assert.equal(server.lastEnqueue?.intent.type, 'prompt.enqueue');
    if (server.lastEnqueue?.intent.type !== 'prompt.enqueue') throw new Error('expected prompt.enqueue');
    assert.equal(server.lastEnqueue.intent.nodeId, 'agent');
    assert.equal(server.lastEnqueue.intent.prompt, 'next work');
    assert.equal(server.lastEnqueue.expectedRevision, 9);

    const jsonIo = sinks();
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'machine-owned work',
      queue: true,
      json: true,
      stdout: jsonIo.stdout,
      stderr: jsonIo.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    const receipt = JSON.parse(jsonIo.out()) as Record<string, unknown>;
    assert.equal(receipt.protocol, 'spaghedag.task-command-results');
    assert.equal((receipt.result as Record<string, unknown>).queueItemId, 'queue-one');
    assert.equal(jsonIo.err(), '');
    assert.equal(server.streamConnections, 0);
  } finally {
    await server.close();
  }
});

test('queue --wait ignores unrelated terminals and finishes only its exact queueItemId and turnId', async () => {
  const server = await harness({
    attach: { id: 'active-task', status: 'running', events: [] },
    events: [
      {
        type: 'turn-end', turnId: 'turn-old', queueItemId: 'queue-old', status: 'failed',
        reason: 'unrelated failure', finalOutput: 'wrong', totalUsage: { inputTokens: 1, outputTokens: 1 },
        recoveryState: 'none', ts: 1,
      },
      {
        type: 'prompt-queue', action: 'admitted', queueItemId: 'queue-one', ordinal: 2,
        nodeId: 'agent', turnId: 'turn-current', ts: 2,
      },
      { type: 'text', nodeId: 'agent', delta: 'owned answer' },
      {
        type: 'turn-end', turnId: 'turn-current', status: 'succeeded',
        finalOutput: 'owned answer', totalUsage: { inputTokens: 2, outputTokens: 2 },
        recoveryState: 'none', ts: 3,
      },
    ],
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'next work',
      queue: true,
      wait: true,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    assert.equal(io.out(), 'owned answer');
    assert.doesNotMatch(io.out(), /wrong/);
    assert.match(io.err(), /turn-end succeeded · turn-current/);
    assert.equal(server.cancels, 0);
    assert.equal(server.interrupts, 0);
  } finally {
    await server.close();
  }
});

test('queue --wait terminates on the exact queue item cancellation without issuing another mutation', async () => {
  const server = await harness({
    attach: { id: 'active-task', status: 'running', events: [] },
    events: [
      {
        type: 'prompt-queue', action: 'cancelled', queueItemId: 'queue-other', ordinal: 1,
        nodeId: 'agent', ts: 1,
      },
      {
        type: 'prompt-queue', action: 'cancelled', queueItemId: 'queue-one', ordinal: 2,
        nodeId: 'agent', ts: 2,
      },
    ],
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'cancelled by another client',
      queue: true,
      wait: true,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE);
    assert.equal(io.out(), '');
    assert.match(io.err(), /prompt-queue cancelled · queue-one/);
    assert.doesNotMatch(io.err(), /queue-other/);
    assert.equal(server.cancels, 0);
    assert.equal(server.interrupts, 0);
    assert.equal(server.stops, 0);
  } finally {
    await server.close();
  }
});

test('queue --wait crosses only the proven crash-before-dispatch requeue boundary', async () => {
  const server = await harness({
    attach: { id: 'active-task', status: 'running', events: [] },
    events: [
      {
        type: 'prompt-queue', action: 'admitted', queueItemId: 'queue-one', ordinal: 2,
        nodeId: 'agent', turnId: 'turn-abandoned', ts: 1,
      },
      {
        type: 'turn-end', turnId: 'turn-abandoned', queueItemId: 'queue-one',
        status: 'interrupted', reason: 'crash_before_dispatch_requeued', finalOutput: '',
        totalUsage: { inputTokens: 0, outputTokens: 0 }, recoveryState: 'recoverable', ts: 2,
      },
      {
        type: 'prompt-queue', action: 'admitted', queueItemId: 'queue-one', ordinal: 2,
        nodeId: 'agent', turnId: 'turn-current', ts: 3,
      },
      { type: 'text', nodeId: 'agent', delta: 'retry succeeded' },
      {
        type: 'turn-end', turnId: 'turn-current', queueItemId: 'queue-one',
        status: 'succeeded', finalOutput: 'retry succeeded',
        totalUsage: { inputTokens: 2, outputTokens: 2 }, recoveryState: 'none', ts: 4,
      },
    ],
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'survive a server restart',
      queue: true,
      wait: true,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    assert.equal(io.out(), 'retry succeeded');
    assert.match(io.err(), /safely requeued after a pre-dispatch crash/);
    assert.match(io.err(), /abandoned turn turn-abandoned · waiting for next admission/);
    assert.match(io.err(), /turn-end succeeded · turn-current/);
    assert.equal(server.cancels, 0);
    assert.equal(server.interrupts, 0);
  } finally {
    await server.close();
  }
});

test('a requeue reason on a mismatched turn remains a fail-closed protocol outcome', async () => {
  const server = await harness({
    attach: { id: 'active-task', status: 'running', events: [] },
    events: [
      {
        type: 'prompt-queue', action: 'admitted', queueItemId: 'queue-one', ordinal: 2,
        nodeId: 'agent', turnId: 'turn-owned', ts: 1,
      },
      {
        type: 'turn-end', turnId: 'turn-mismatch', queueItemId: 'queue-one',
        status: 'interrupted', reason: 'crash_before_dispatch_requeued', finalOutput: '',
        totalUsage: { inputTokens: 0, outputTokens: 0 }, recoveryState: 'recoverable', ts: 2,
      },
    ],
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'active-task',
      prompt: 'do not accept a mismatched turn',
      queue: true,
      wait: true,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE);
    assert.match(io.err(), /used unexpected turnId turn-mismatch/);
    assert.doesNotMatch(io.err(), /safely requeued/);
  } finally {
    await server.close();
  }
});

test('queue wait timeout detaches, while an owned idle continuation cancels only its queue item', async () => {
  const observed = await harness({
    attach: { id: 'active-task', status: 'running', events: [] },
    events: [],
  });
  try {
    assert.equal(await runHeadless({
      server: observed.url,
      resume: 'active-task',
      prompt: 'queued observation',
      queue: true,
      wait: true,
      timeoutMs: 30,
      terminationGraceMs: 100,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.TIMEOUT);
    assert.equal(observed.cancels, 0);
    assert.equal(observed.interrupts, 0);
    assert.equal(observed.stops, 0);
  } finally {
    await observed.close();
  }

  const owned = await harness({
    attach: { id: 'idle-task', status: 'ok', events: [] },
    control: controlView('idle-task'),
    events: [],
  });
  try {
    assert.equal(await runHeadless({
      server: owned.url,
      resume: 'idle-task',
      prompt: 'owned continuation',
      timeoutMs: 30,
      terminationGraceMs: 100,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.TIMEOUT);
    assert.equal(owned.cancels, 1);
    assert.equal(owned.interrupts, 0);
    assert.equal(owned.stops, 0);
  } finally {
    await owned.close();
  }
});

test('owned continuation timeout interrupts the exact admitted turn, never the whole task', async () => {
  const server = await harness({
    attach: { id: 'idle-task', status: 'ok', events: [] },
    control: controlView('idle-task'),
    events: [{
      type: 'prompt-queue', action: 'admitted', queueItemId: 'queue-one', ordinal: 2,
      nodeId: 'agent', turnId: 'turn-current', ts: 1,
    }],
  });
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'idle-task',
      prompt: 'owned continuation',
      timeoutMs: 35,
      terminationGraceMs: 100,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.TIMEOUT);
    assert.equal(server.cancels, 0);
    assert.equal(server.interrupts, 1);
    assert.equal(server.stops, 0);
    assert.equal(server.lastInterrupt?.intent.type, 'turn.interrupt');
    if (server.lastInterrupt?.intent.type !== 'turn.interrupt') throw new Error('expected turn.interrupt');
    assert.equal(server.lastInterrupt.intent.turnId, 'turn-current');
  } finally {
    await server.close();
  }
});

test('timeout during task.start leaves an exact uncertain command and never guesses ownership', async () => {
  const server = await harness({ startDelayMs: 1_000 });
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-timeout-command-'));
  const commandId = '749aa086-723d-4f13-99f7-233cb2436d2f';
  const io = sinks();
  try {
    const code = await runHeadless({
      server: server.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      timeoutMs: 30,
      commandId,
      commandStateRoot: stateRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, CLI_EXIT_CODE.TIMEOUT);
    assert.equal(server.starts, 1);
    assert.equal(server.stops, 0);
    assert.equal(loadLocalCommand(commandId, stateRoot)?.state, 'uncertain');
    assert.match(io.err(), /wall-time limit reached/);
    assert.match(io.err(), new RegExp(commandId));
    assert.doesNotMatch(io.err(), /server not reachable/i);
    assert.equal(io.out(), '');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await server.close();
  }
});

test('timeout after an applied receipt sends exactly one bounded durable stop', async () => {
  const server = await harness({ events: [] });
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-owned-timeout-'));
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      timeoutMs: 35,
      terminationGraceMs: 150,
      commandStateRoot: stateRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.TIMEOUT);
    assert.equal(server.starts, 1);
    assert.equal(server.stops, 1);
    assert.match(io.err(), /bounded durable task\.stop cleanup/);
    assert.equal(io.out(), '');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await server.close();
  }
});

test('attach-only timeout never stops the observed task', async () => {
  const server = await harness({ attach: { id: 'attach-one', status: 'running', events: [] } });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'attach-one',
      timeoutMs: 30,
      output: 'final',
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.TIMEOUT);
    assert.equal(server.stops, 0);
    assert.match(io.err(), /observed task\/queue item left unchanged/);
    assert.equal(io.out(), '');
  } finally {
    await server.close();
  }
});

test('current run-end wins before the timer; timer-first wins and stops once', async () => {
  const terminal: WsEvent = {
    type: 'run-end',
    status: 'ok',
    finalOutput: 'done',
    totalUsage: {},
  };
  const completed = await harness({ events: [terminal], socketCloseDelayMs: 500 });
  try {
    assert.equal(await runHeadless({
      server: completed.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      timeoutMs: 100,
      output: 'final',
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.SUCCESS);
    assert.equal(completed.stops, 0);
  } finally {
    await completed.close();
  }

  const timedOut = await harness({ events: [terminal], socketDelayMs: 200 });
  try {
    assert.equal(await runHeadless({
      server: timedOut.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      timeoutMs: 30,
      terminationGraceMs: 100,
      output: 'final',
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.TIMEOUT);
    assert.equal(timedOut.stops, 1);
  } finally {
    await timedOut.close();
  }
});

test('initially terminal attach replays post-run events and historical failures do not decide exit', async () => {
  const events: EventPayload[] = [
    {
      type: 'approval-request', requestId: 'old-request', nodeId: 'judge',
      sessionId: 'session-old', toolCall: {}, options: [],
    },
    {
      type: 'approval-resolved', requestId: 'old-request', nodeId: 'judge',
      sessionId: 'session-old', optionId: 'allow', outcome: 'approved',
    },
    { type: 'node-end', nodeId: 'old', status: 'limit', error: 'old provider limit' },
    { type: 'run-end', status: 'limit', finalOutput: 'old', totalUsage: {} },
    { type: 'agent-turn-start', nodeId: 'new', prompt: 'retry', continued: true, ts: 3 },
    { type: 'run-end', status: 'ok', finalOutput: 'answer', totalUsage: {} },
    {
      type: 'git-operation', operation: 'stage', phase: 'applied', commandId: 'git-command',
      effectId: 'effect', actor: 'cli:test', paths: ['a.ts'],
      before: { headOid: 'a', indexTree: 'b', workspaceHash: 'c' },
      after: { headOid: 'a', indexTree: 'd', workspaceHash: 'e' }, ts: 4,
    },
  ];
  const server = await harness({
    events,
    socketCloseDelayMs: 10,
    attach: { id: 'done-task', status: 'ok', events },
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'done-task',
      output: 'jsonl',
      timeoutMs: 500,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    const lines = io.out().trim().split('\n').map((line) => JSON.parse(line) as { type: string });
    assert.equal(lines.length, events.length);
    assert.equal(lines.at(-1)?.type, 'git-operation');
    assert.equal(server.stops, 0);
  } finally {
    await server.close();
  }
});

test('SIGINT before ownership is conventional 130 and performs no network mutation', async () => {
  const controller = new AbortController();
  controller.abort('SIGINT');
  const io = sinks();
  assert.equal(await runHeadless({
    server: 'http://127.0.0.1:1',
    prompt: 'work',
    model: 'glm:test',
    cwd: '/tmp',
    signal: controller.signal,
    stdout: io.stdout,
    stderr: io.stderr,
  }), CLI_EXIT_CODE.SIGINT);
  assert.match(io.err(), /SIGINT received/);
  assert.doesNotMatch(io.err(), /server not reachable/i);
  assert.equal(io.out(), '');
});

test('SIGTERM after ownership returns 143 and routes through exactly one bounded stop', async () => {
  const server = await harness({ events: [] });
  const controller = new AbortController();
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-owned-sigterm-'));
  const timer = setTimeout(() => controller.abort('SIGTERM'), 30);
  try {
    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      signal: controller.signal,
      terminationGraceMs: 100,
      commandStateRoot: stateRoot,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.SIGTERM);
    assert.equal(server.stops, 1);
  } finally {
    clearTimeout(timer);
    rmSync(stateRoot, { recursive: true, force: true });
    await server.close();
  }
});

test('current pending approval is reconciled, while the accepted task is not stopped', async () => {
  const requestId = 'current-request';
  const server = await harness({
    approvals: [{ requestId, runId: 'ignored-by-client-filter', status: 'pending' }],
    events: [{
      type: 'approval-request', requestId, nodeId: 'judge', sessionId: 'session-current',
      toolCall: {}, options: [],
    }],
  });
  try {
    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      output: 'final',
      timeoutMs: 500,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.APPROVAL_REQUIRED);
    assert.equal(server.stops, 0);
  } finally {
    await server.close();
  }
});

test('approval dead-end prints one actionable stderr resume line and keeps stdout pure', async () => {
  const requestId = 'current-request';
  const server = await harness({
    approvals: [{ requestId, runId: 'ignored-by-client-filter', status: 'pending' }],
    events: [{
      type: 'approval-request', requestId, nodeId: 'execute', sessionId: 'session-current',
      toolCall: {}, options: [],
    }],
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      timeoutMs: 500,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.APPROVAL_REQUIRED);
    const runId = server.lastStart?.taskId ?? '';
    assert.ok(runId, 'the task start reached the harness');
    assert.match(io.err(), new RegExp(`task ${runId} requires operator approval; task remains pending`));
    assert.match(
      io.err(),
      new RegExp(`approve in the web UI or TUI \\(/approve ${requestId} <option-id>\\), then attach with: spaghedag --resume ${runId}`),
    );
    // Exactly one actionable line; never spammed per event.
    assert.equal(io.err().match(/spaghedag --resume/g)?.length, 1);
    assert.equal(io.out(), '');
    assert.equal(server.stops, 0);
  } finally {
    await server.close();
  }
});

test('--json emits the approval-pending envelope on stdout before the stream closes', async () => {
  const requestId = 'json-request';
  const server = await harness({
    approvals: [{ requestId, runId: 'ignored-by-client-filter', status: 'pending' }],
    events: [{
      type: 'approval-request', requestId, nodeId: 'execute', sessionId: 'session-current',
      toolCall: {}, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    }],
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      json: true,
      timeoutMs: 500,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.APPROVAL_REQUIRED);
    const lines = io.out().trim().split('\n').map((line) => JSON.parse(line) as {
      protocol: string;
      type: string;
      payload: { requestId?: string };
    });
    assert.ok(lines.length > 0);
    assert.ok(lines.every((line) => line.protocol === TASK_EVENT_PROTOCOL));
    assert.equal(lines.at(-1)?.type, 'approval-request');
    assert.equal(lines.at(-1)?.payload.requestId, requestId);
    assert.match(io.err(), /task remains pending/);
    assert.match(io.err(), /spaghedag --resume /);
  } finally {
    await server.close();
  }
});

test('a waiting_approval final state prints the same actionable resume line', async () => {
  const requestId = 'waiting-request';
  const server = await harness({
    attach: { id: 'waiting-task', status: 'waiting_approval', events: [] },
    approvals: [{ requestId, runId: 'waiting-task', status: 'pending' }],
    socketCloseDelayMs: 10,
  });
  const io = sinks();
  try {
    assert.equal(await runHeadless({
      server: server.url,
      resume: 'waiting-task',
      timeoutMs: 500,
      stdout: io.stdout,
      stderr: io.stderr,
    }), CLI_EXIT_CODE.APPROVAL_REQUIRED);
    assert.match(io.err(), /task waiting-task requires operator approval; task remains pending/);
    assert.match(
      io.err(),
      new RegExp(`approve in the web UI or TUI \\(/approve ${requestId} <option-id>\\), then attach with: spaghedag --resume waiting-task`),
    );
    assert.equal(io.out(), '');
  } finally {
    await server.close();
  }
});

test('human stdout is byte-identical by default and [node]-tagged at lane switches with --lane-tags', async () => {
  const events: EventPayload[] = [
    { type: 'text', nodeId: 'plan', delta: 'planning ' },
    { type: 'text', nodeId: 'plan', delta: 'more ' },
    { type: 'text', nodeId: 'execute', delta: 'doing' },
    { type: 'run-end', status: 'ok', finalOutput: 'planning more doing', totalUsage: {} },
  ];
  const plain = await harness({ events });
  const plainIo = sinks();
  try {
    assert.equal(await runHeadless({
      server: plain.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      stdout: plainIo.stdout,
      stderr: plainIo.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    assert.equal(plainIo.out(), 'planning more doing');
  } finally {
    await plain.close();
  }

  const tagged = await harness({ events });
  const taggedIo = sinks();
  try {
    assert.equal(await runHeadless({
      server: tagged.url,
      prompt: 'work',
      model: 'glm:test',
      cwd: '/tmp',
      laneTags: true,
      stdout: taggedIo.stdout,
      stderr: taggedIo.stderr,
    }), CLI_EXIT_CODE.SUCCESS);
    // Tags appear at lane switches only; consecutive same-node chunks stay untagged.
    assert.equal(taggedIo.out(), '[plan] planning more [execute] doing');
  } finally {
    await tagged.close();
  }
});

test('terminal/current outcomes map provider limit, run failure, timeout, and recoverable stop', async () => {
  const cases: Array<{ events: EventPayload[]; expected: number }> = [
    {
      events: [
        { type: 'node-end', nodeId: 'agent', status: 'limit', error: 'quota' },
        { type: 'run-end', status: 'limit', finalOutput: 'limited', totalUsage: {} },
      ],
      expected: CLI_EXIT_CODE.PROVIDER_LIMIT,
    },
    {
      events: [
        { type: 'node-end', nodeId: 'agent', status: 'error', error: 'bad result' },
        { type: 'run-end', status: 'error', finalOutput: 'failed', totalUsage: {} },
      ],
      expected: CLI_EXIT_CODE.RUN_FAILURE,
    },
    {
      events: [
        { type: 'node-end', nodeId: 'agent', status: 'error', error: 'provider timeout' },
        { type: 'run-end', status: 'error', finalOutput: 'timed out', totalUsage: {} },
      ],
      expected: CLI_EXIT_CODE.TIMEOUT,
    },
  ];
  for (const item of cases) {
    const server = await harness({ events: item.events });
    try {
      assert.equal(await runHeadless({
        server: server.url,
        prompt: 'work',
        model: 'glm:test',
        cwd: '/tmp',
        output: 'final',
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
      }), item.expected);
    } finally {
      await server.close();
    }
  }

  const stopped = await harness({
    events: [],
    socketCloseDelayMs: 5,
    attach: { id: 'stopped-task', status: 'stopped', events: [] },
  });
  try {
    assert.equal(await runHeadless({
      server: stopped.url,
      resume: 'stopped-task',
      output: 'final',
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }), CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE);
  } finally {
    await stopped.close();
  }
});
