import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { referenceDraftsFromHeadlessOptions, runHeadless } from './headless.js';
import {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type ExtensionCatalog,
  type ExtensionCatalogEntry,
  type McpCatalog,
  type PluginCatalog,
  type TaskCommandEnvelope,
  type TaskEventEnvelope,
  type WsEvent,
} from './types.js';

function extensionEntry(
  id: string,
  kind: 'skill' | 'command',
  name: string,
  overrides: Partial<ExtensionCatalogEntry> = {},
): ExtensionCatalogEntry {
  return {
    id,
    kind,
    name,
    aliases: [],
    scope: 'project',
    sourceFormat: kind === 'skill' ? 'spaghedag-skill-v1' : 'spaghedag-command-v1',
    sourceId: `project:${id}`,
    displayPath: `.spaghedag/${kind}s/${name}.md`,
    appliesTo: '.',
    description: `${kind} ${name}`,
    enabled: true,
    valid: true,
    trust: 'trusted',
    support: 'fully-supported',
    userInvocable: true,
    modelInvocable: false,
    argumentDialect: 'spaghedag-v1',
    metadata: {},
    extensions: {},
    entrySha256: 'a'.repeat(64),
    bodySha256: 'b'.repeat(64),
    bundleSha256: 'c'.repeat(64),
    entryBytes: 10,
    bodyBytes: 5,
    resources: [],
    warnings: [],
    ...overrides,
  };
}

function extensionCatalog(entries: ExtensionCatalogEntry[]): ExtensionCatalog {
  return {
    protocol: 'spaghedag.extensions',
    version: 1,
    view: 'catalog',
    frozen: false,
    capturedAt: 1,
    digest: 'd'.repeat(64),
    workspaceLabel: 'headless workspace',
    entries,
    aliases: [],
    conflicts: [],
    warnings: [],
    limits: {
      maxEntries: 256,
      maxDescriptionChars: 1_000,
      maxEntryBytes: 128_000,
      maxFilesPerBundle: 64,
      maxResourceFileBytes: 128_000,
      maxBundleBytes: 512_000,
      maxCatalogBytes: 1_000_000,
      maxSelectedSupportBytes: 256_000,
      maxRenderedBytes: 128_000,
      maxArgumentBytes: 8_192,
      maxImplicitInvocations: 2,
    },
  };
}

function emptyMcpCatalog(): McpCatalog {
  return {
    protocol: 'spaghedag.mcp-catalog',
    version: 1,
    frozen: false,
    revision: 0,
    capturedAt: 1,
    digest: '9'.repeat(64),
    entries: [],
    selectedServerIds: [],
    conflicts: [],
    warnings: [],
    capabilities: {
      transports: ['stdio', 'http', 'sse'],
      oauth: 'unsupported',
      credentialStorage: 'environment_references',
      toolPolicyEnforcement: 'provider_managed_unverified',
      liveHealthProbe: false,
    },
    limits: {
      maxServers: 64,
      maxSelectedServers: 16,
      maxNameBytes: 64,
      maxArgs: 64,
      maxArgBytes: 2_048,
      maxBindings: 32,
      maxUrlBytes: 4_096,
    },
  };
}

function pluginCatalogWithSkillAndMcp(
  pluginId: string,
  revisionId: string,
  skill: ExtensionCatalogEntry,
  mcpServerId: string,
): PluginCatalog {
  const owner = { type: 'plugin' as const, pluginId, revisionId };
  const ownedSkill = { ...skill, scope: 'user' as const, owner };
  return {
    protocol: 'spaghedag.plugins',
    version: 1,
    frozen: false,
    revision: 4,
    capturedAt: 1,
    digest: '8'.repeat(64),
    entries: [{
      pluginId,
      revisionId,
      bundleSha256: '7'.repeat(64),
      format: 'claude',
      scope: 'user',
      manifest: { name: 'mixed-tools', version: '1.0.0' },
      files: [],
      components: [],
      hookDefinitions: [],
      hookDigest: '6'.repeat(64),
      materialization: {
        protocol: 'spaghedag.plugin-materialization',
        version: 1,
        parserVersion: 'spaghedag.plugin-components/1',
        extensionDefinitions: [{
          componentId: 'plugin-skill',
          definitionSha256: '5'.repeat(64),
          entry: ownedSkill,
          owner,
        }],
        mcpDefinitions: [{
          componentId: 'plugin-mcp',
          definitionSha256: '4'.repeat(64),
          server: {
            serverId: mcpServerId,
            name: 'plugin-search',
            scope: 'user',
            enabled: true,
            transport: {
              type: 'stdio',
              command: '/usr/bin/plugin-search-mcp',
              args: ['--stdio'],
              env: [],
            },
            timeoutMs: 10_000,
          },
          configDigest: '3'.repeat(64),
          owner,
        }],
        agentProfileComponentIds: [],
        componentDigest: '2'.repeat(64),
        materializationDigest: '1'.repeat(64),
      },
      createdByCommandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      createdAt: 1,
      enabled: true,
      hookTrust: { state: 'not_applicable', trustedHookIds: [], bindings: [] },
      installedAt: 1,
      updatedAt: 1,
    }],
    enabledPluginIds: [pluginId],
    warnings: [],
    capabilities: {
      inspection: 'local_directory_only',
      componentValidation: 'install_time_extension_mcp',
      componentIntegrity: 'task_admission_digest_reverified',
      taskSelection: 'frozen_at_task_admission',
      componentMaterialization: 'extensions_mcp_agent_profiles',
      hookExecution: 'trusted_task_frozen_v1',
      agentProfileExecution: 'graph_mounted_model_review_v1',
      remoteInspection: false,
    },
    limits: {
      maxRegistryPlugins: 128,
      maxSelectedPlugins: 32,
      maxFiles: 1_000,
      maxDirectories: 512,
      maxDepth: 20,
      maxFileBytes: 1_000_000,
      maxBundleBytes: 10_000_000,
      maxManifestBytes: 256_000,
      maxDiagnostics: 256,
      maxComponents: 512,
      maxHooks: 128,
      maxTrustBindingsPerCommand: 128,
      inspectionTtlMs: 900_000,
    },
  };
}

function envelope(seq: number, payload: WsEvent, turnId: string): TaskEventEnvelope<WsEvent> {
  return {
    protocol: TASK_EVENT_PROTOCOL,
    version: TASK_EVENT_VERSION,
    eventId: `event-${seq}`,
    taskId: 'run-1',
    turnId,
    seq,
    parentEventId: seq === 1 ? null : `event-${seq - 1}`,
    timestamp: `2026-08-20T12:34:${String(seq).padStart(2, '0')}.000Z`,
    type: payload.type,
    payload,
    schema: `${TASK_EVENT_PROTOCOL}/${payload.type}@${TASK_EVENT_VERSION}`,
  };
}

test('repeatable headless reference options preserve every supported descriptor category', () => {
  assert.deepEqual(referenceDraftsFromHeadlessOptions({
    server: 'http://unused',
    files: ['src/app.ts'],
    folders: ['docs'],
    uploads: ['/tmp/report.pdf'],
    images: ['/tmp/diagram.png'],
    gitDiffs: ['src', '.'],
    gitDiffMode: 'staged',
    taskRefs: [' prior-task '],
    eventRefs: ['prior-task:7'],
  }), [
    { kind: 'file', path: 'src/app.ts' },
    { kind: 'folder', path: 'docs' },
    { kind: 'upload', path: '/tmp/report.pdf', imageOnly: false },
    { kind: 'upload', path: '/tmp/diagram.png', imageOnly: true },
    { kind: 'git_diff', mode: 'staged', path: 'src' },
    { kind: 'git_diff', mode: 'staged', path: '.' },
    { kind: 'task', taskId: 'prior-task' },
    { kind: 'event', taskId: 'prior-task', eventSeq: 7 },
  ]);
});

test('headless resolves Skills/commands to stable IDs before dispatch and preserves raw prompt/arguments', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-headless-extension-'));
  const workspace = join(directory, 'workspace');
  const stateRoot = join(directory, 'state');
  mkdirSync(workspace, { recursive: true });
  const skill = extensionEntry('skill_project_review_aaaa', 'skill', 'review', {
    aliases: ['review-code'],
  });
  const command = extensionEntry('command_project_deploy_bbbb', 'command', 'deploy', {
    aliases: ['ship'],
  });
  const liveCatalog = extensionCatalog([skill, command]);
  let catalogRequests = 0;
  let dispatched: TaskCommandEnvelope | undefined;
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/providers') {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/extensions?cwd=')) {
      catalogRequests += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(liveCatalog));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/runs') {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { raw += chunk; });
      request.on('end', () => {
        dispatched = JSON.parse(raw) as TaskCommandEnvelope;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-command-results',
          version: 1,
          commandId: dispatched.commandId,
          taskId: dispatched.taskId,
          intentType: dispatched.intent.type,
          status: 'applied',
          replayed: false,
          revisionBefore: 0,
          revisionAfter: 1,
          result: { runId: dispatched.taskId },
        }));
      });
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  const wsServer = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (request, socket, head) => {
    wsServer.handleUpgrade(request, socket, head, (websocket) => wsServer.emit('connection', websocket, request));
  });
  wsServer.on('connection', (socket) => {
    if (!dispatched) return socket.close(1011, 'missing task command');
    socket.send(JSON.stringify({
      protocol: TASK_EVENT_PROTOCOL,
      version: TASK_EVENT_VERSION,
      eventId: 'event-1',
      taskId: dispatched.taskId,
      turnId: 'turn-1',
      seq: 1,
      parentEventId: null,
      timestamp: '2026-08-21T12:00:00.000Z',
      type: 'run-end',
      payload: {
        type: 'run-end',
        status: 'ok',
        finalOutput: 'done',
        totalUsage: { inputTokens: 1, outputTokens: 1 },
      },
      schema: `${TASK_EVENT_PROTOCOL}/run-end@${TASK_EVENT_VERSION}`,
    } satisfies TaskEventEnvelope<WsEvent>));
    setTimeout(() => socket.close(1000), 10);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  let stderr = '';
  try {
    const prompt = 'review this literally: $ARGUMENTS $(do-not-run)';
    const code = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      prompt,
      model: 'glm:model',
      cwd: workspace,
      skills: ['review-code'],
      commands: ['ship'],
      skillArgs: ['review-code=src --literal $ARGUMENTS'],
      commandArgs: ['ship=prod && $(never-run)'],
      implicitSkills: 'deny',
      commandStateRoot: stateRoot,
      json: true,
      stdout: { write: () => undefined },
      stderr: { write: (text) => { stderr += text; } },
    });
    assert.equal(code, 0, stderr);
    assert.equal(catalogRequests, 1);
    assert.equal(dispatched?.intent.type, 'task.start');
    if (dispatched?.intent.type !== 'task.start') throw new Error('expected task.start');
    assert.equal(dispatched.intent.prompt, prompt, 'the client must not expand or rewrite the prompt');
    assert.deepEqual(dispatched.intent.extensions, {
      explicit: [
        { extensionId: skill.id, argsRaw: 'src --literal $ARGUMENTS' },
        { extensionId: command.id, argsRaw: 'prod && $(never-run)' },
      ],
      implicit: 'deny',
      expectedCatalogDigest: liveCatalog.digest,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test('headless selects one plugin-owned Skill and MCP server in the same exact task.start', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-headless-plugin-components-'));
  const workspace = join(directory, 'workspace');
  const stateRoot = join(directory, 'state');
  mkdirSync(workspace, { recursive: true });
  const pluginId = '11111111-1111-4111-8111-111111111111';
  const revisionId = `plugrev_${'a'.repeat(64)}`;
  const skill = extensionEntry('skill_plugin_review_aaaa', 'skill', 'plugin-review');
  const mcpServerId = '22222222-2222-4222-8222-222222222222';
  const plugins = pluginCatalogWithSkillAndMcp(pluginId, revisionId, skill, mcpServerId);
  const baseExtensions = extensionCatalog([]);
  const baseMcp = emptyMcpCatalog();
  let dispatched: TaskCommandEnvelope | undefined;
  const httpServer = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url === '/api/providers') return response.end('[]');
    if (request.method === 'GET' && request.url === '/api/plugins') return response.end(JSON.stringify(plugins));
    if (request.method === 'GET' && request.url?.startsWith('/api/extensions?cwd=')) {
      return response.end(JSON.stringify(baseExtensions));
    }
    if (request.method === 'GET' && request.url === '/api/mcp') return response.end(JSON.stringify(baseMcp));
    if (request.method === 'POST' && request.url === '/api/runs') {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { raw += chunk; });
      request.on('end', () => {
        dispatched = JSON.parse(raw) as TaskCommandEnvelope;
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-command-results', version: 1,
          commandId: dispatched.commandId, taskId: dispatched.taskId,
          intentType: dispatched.intent.type, status: 'applied', replayed: false,
          revisionBefore: 0, revisionAfter: 1,
          result: { runId: dispatched.taskId, pluginDigest: plugins.digest },
        }));
      });
      return;
    }
    response.statusCode = 404;
    return response.end('{}');
  });
  const wsServer = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (request, socket, head) => {
    wsServer.handleUpgrade(request, socket, head, (websocket) => wsServer.emit('connection', websocket, request));
  });
  wsServer.on('connection', (socket) => {
    if (!dispatched) return socket.close(1011, 'missing task command');
    socket.send(JSON.stringify({
      protocol: TASK_EVENT_PROTOCOL, version: TASK_EVENT_VERSION,
      eventId: 'event-1', taskId: dispatched.taskId, turnId: 'turn-1', seq: 1,
      parentEventId: null, timestamp: '2026-08-21T12:00:00.000Z', type: 'run-end',
      payload: {
        type: 'run-end', status: 'ok', finalOutput: 'done',
        totalUsage: { inputTokens: 1, outputTokens: 1 },
      },
      schema: `${TASK_EVENT_PROTOCOL}/run-end@${TASK_EVENT_VERSION}`,
    } satisfies TaskEventEnvelope<WsEvent>));
    setTimeout(() => socket.close(1000), 10);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  let stderr = '';
  try {
    const code = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      prompt: 'use both plugin components',
      model: 'glm:model',
      cwd: workspace,
      pluginIds: [pluginId],
      skills: [skill.id],
      mcpServers: [mcpServerId],
      implicitSkills: 'deny',
      commandStateRoot: stateRoot,
      json: true,
      stdout: { write: () => undefined },
      stderr: { write: (text) => { stderr += text; } },
    });
    assert.equal(code, 0, stderr);
    assert.equal(dispatched?.intent.type, 'task.start');
    if (dispatched?.intent.type !== 'task.start') throw new Error('expected task.start');
    assert.deepEqual(dispatched.intent.plugins, {
      mode: 'explicit', pluginIds: [pluginId], expectedCatalogDigest: plugins.digest,
    });
    assert.deepEqual(dispatched.intent.extensions, {
      explicit: [{ extensionId: skill.id }],
      implicit: 'deny',
      expectedCatalogDigest: baseExtensions.digest,
    });
    assert.deepEqual(dispatched.intent.mcp, {
      mode: 'explicit', serverIds: [mcpServerId], expectedCatalogDigest: baseMcp.digest,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test('headless rejects an ambiguous Skill locally before any mutation', async () => {
  const first = extensionEntry('skill_project_review_aaaa', 'skill', 'review');
  const second = extensionEntry('skill_user_review_bbbb', 'skill', 'review', {
    scope: 'user',
    sourceId: 'user:review',
    displayPath: '~/.config/spaghedag/skills/review/SKILL.md',
  });
  const value = extensionCatalog([first, second]);
  value.aliases = [{
    alias: 'review',
    status: 'ambiguous',
    extensionIds: [first.id, second.id],
    reason: 'duplicate name',
  }];
  value.conflicts = [{
    shortName: 'review',
    extensionIds: [first.id, second.id],
    resolution: 'stable-id-required',
    reason: 'duplicate name',
  }];
  let mutations = 0;
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.startsWith('/api/extensions?cwd=')) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(value));
      return;
    }
    if (request.method === 'POST') mutations += 1;
    response.statusCode = 404;
    response.end('{}');
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  let stderr = '';
  try {
    const code = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      prompt: 'review',
      model: 'glm:model',
      cwd: '/tmp/workspace',
      skills: ['review'],
      stdout: { write: () => undefined },
      stderr: { write: (text) => { stderr += text; } },
    });
    assert.equal(code, 2);
    assert.match(stderr, /ambiguous skill.*use one stable ID/i);
    assert.equal(mutations, 0);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test('headless task.start sends a cwd-scoped file descriptor without inventing a project', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-headless-reference-'));
  const workspace = join(directory, 'workspace');
  const stateRoot = join(directory, 'state');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'app.ts'), 'export const ready = true;\n');
  let dispatched: TaskCommandEnvelope | undefined;
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/providers') {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
      return;
    }
    if (request.method === 'POST' && request.url === '/api/runs') {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { raw += chunk; });
      request.on('end', () => {
        dispatched = JSON.parse(raw) as TaskCommandEnvelope;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-command-results',
          version: 1,
          commandId: dispatched.commandId,
          taskId: dispatched.taskId,
          intentType: dispatched.intent.type,
          status: 'applied',
          replayed: false,
          revisionBefore: 0,
          revisionAfter: 1,
          result: {
            runId: dispatched.taskId,
            referenceIds: dispatched.intent.type === 'task.start'
              ? dispatched.intent.references?.map((reference) => reference.id)
              : [],
          },
        }));
      });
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
  wsServer.on('connection', (socket) => {
    if (!dispatched) return socket.close(1011, 'missing start command');
    const terminal: TaskEventEnvelope<WsEvent> = {
      protocol: TASK_EVENT_PROTOCOL,
      version: TASK_EVENT_VERSION,
      eventId: 'event-1',
      taskId: dispatched.taskId,
      turnId: 'turn-1',
      seq: 1,
      parentEventId: null,
      timestamp: '2026-08-20T12:34:01.000Z',
      type: 'run-end',
      payload: {
        type: 'run-end',
        status: 'ok',
        finalOutput: 'done',
        totalUsage: { inputTokens: 1, outputTokens: 1 },
      },
      schema: `${TASK_EVENT_PROTOCOL}/run-end@${TASK_EVENT_VERSION}`,
    };
    socket.send(JSON.stringify(terminal));
    setTimeout(() => socket.close(1000), 10);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  try {
    const exitCode = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      prompt: 'inspect the file',
      model: 'glm:model',
      cwd: workspace,
      files: ['src/app.ts'],
      json: true,
      commandId: '91a72582-bb48-4383-a22c-e4d0b14af37c',
      commandStateRoot: stateRoot,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    });
    assert.equal(exitCode, 0);
    assert.equal(dispatched?.intent.type, 'task.start');
    if (dispatched?.intent.type !== 'task.start') throw new Error('expected task.start command');
    assert.equal(dispatched.intent.cwd, workspace);
    assert.equal(dispatched.intent.projectId, undefined);
    assert.deepEqual(dispatched.intent.references?.map((reference) => ({
      type: reference.type,
      path: 'path' in reference ? reference.path : undefined,
      projectId: 'projectId' in reference ? reference.projectId : undefined,
    })), [{ type: 'project_file', path: 'src/app.ts', projectId: undefined }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test('headless --json uses v1 envelopes and continuation starts after the old terminal turn', async () => {
  const continuedSkill = extensionEntry('skill_project_continue_aaaa', 'skill', 'continue-review');
  const frozenExtensions = {
    ...extensionCatalog([continuedSkill]),
    frozen: true,
    taskId: 'run-1',
  };
  const oldTurn: WsEvent[] = [
    { type: 'node-start', nodeId: 'agent', provider: 'glm', model: 'old', ts: 1 },
    { type: 'text', nodeId: 'agent', delta: 'old output' },
    {
      type: 'run-end',
      status: 'ok',
      finalOutput: 'old output',
      totalUsage: { inputTokens: 1, outputTokens: 1 },
    },
  ];
  const queueItemId = 'queue-item-1';
  const continuedTurnId = 'turn-new';
  const newTurn: WsEvent[] = [
    {
      type: 'prompt-queue', action: 'admitted', queueItemId, ordinal: 2,
      nodeId: 'agent', turnId: continuedTurnId, ts: 2,
    },
    { type: 'agent-turn-start', nodeId: 'agent', prompt: 'improve it', continued: true, ts: 2 },
    { type: 'text', nodeId: 'agent', delta: 'new output' },
    {
      type: 'turn-end',
      turnId: continuedTurnId,
      queueItemId,
      status: 'succeeded',
      finalOutput: 'new output',
      totalUsage: { inputTokens: 2, outputTokens: 2 },
      recoveryState: 'none',
      ts: 3,
    },
  ];
  const envelopes = [...oldTurn.map((item, index) => envelope(index + 1, item, 'turn-old')),
    ...newTurn.map((item, index) => envelope(oldTurn.length + index + 1, item, continuedTurnId))];
  let continuationPath = '';
  let continuationBody = '';
  let eventStreamPath = '';
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/runs/run-1/control') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        protocol: 'spaghedag.task-control',
        version: 1,
        taskId: 'run-1',
        taskRevision: 0,
        queue: { mode: 'running', admission: 'eligible', queued: 0, items: [] },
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
      }));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/runs/run-1/events/2') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(envelopes[1]));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/runs/run-1') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'run-1', status: 'ok', revision: 0, events: oldTurn }));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/acp/sessions?runId=run-1') {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify([
          {
            key: 'run-1:agent',
            runId: 'run-1',
            nodeId: 'agent',
            backend: 'glm',
            agentSessionId: 'native-1',
            cwd: '/workspace',
            status: 'idle',
            protocolVersion: 1,
            createdAt: 1,
            updatedAt: 2,
          },
        ]),
      );
      return;
    }
    if (request.method === 'GET' && request.url === '/api/runs/run-1/extensions') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(frozenExtensions));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/projects?archived=true') {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
      return;
    }
    if (request.method === 'POST' && request.url === '/api/runs/run-1/prompts') {
      continuationPath = request.url ?? '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        continuationBody += chunk;
      });
      request.on('end', () => {
        const command = JSON.parse(continuationBody) as TaskCommandEnvelope;
        response.statusCode = 202;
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
          revisionAfter: command.expectedRevision + 1,
          result: {
            queueItemId,
            ordinal: 2,
            position: 1,
            status: 'queued',
            nodeId: 'agent',
            promptSha256: 'e'.repeat(64),
            referenceIds: command.intent.type === 'prompt.enqueue'
              ? command.intent.references?.map((item) => item.id) ?? []
              : [],
            invocationIds: [],
          },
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
  wsServer.on('connection', (socket, request) => {
    eventStreamPath = request.url ?? '';
    const afterSeq = Number(
      new URL(request.url ?? '/', 'http://localhost').searchParams.get('afterSeq') ?? 0,
    );
    // Deliberately replay the cursor event. It is the prior run-end and must
    // neither be printed nor terminate the continued turn.
    for (const item of envelopes.slice(Math.max(0, afterSeq - 1))) {
      socket.send(JSON.stringify(item));
    }
    setTimeout(() => socket.close(1000), 10);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  let stdout = '';
  let stderr = '';

  let exitCode: number;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-headless-command-'));
  const commandId = 'c0a80123-4567-4abc-8def-123456789abc';
  try {
    exitCode = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      resume: 'run-1',
      prompt: 'improve it',
      json: true,
      commandId,
      eventRefs: ['run-1:2'],
      skills: ['continue-review'],
      skillArgs: ['continue-review=verify literally'],
      implicitSkills: 'allow',
      commandStateRoot: stateRoot,
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    });
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  assert.equal(exitCode, 0);
  assert.equal(continuationPath, '/api/runs/run-1/prompts');
  const parsedContinuation = JSON.parse(continuationBody) as TaskCommandEnvelope;
  assert.equal(parsedContinuation.intent.type, 'prompt.enqueue');
  if (parsedContinuation.intent.type !== 'prompt.enqueue') throw new Error('expected prompt.enqueue');
  const sameTaskEvent = parsedContinuation.intent.references?.[0];
  assert.match(sameTaskEvent?.id ?? '', /^[0-9a-f-]{36}$/);
  assert.deepEqual(parsedContinuation, {
    protocol: 'spaghedag.task-commands',
    version: 1,
    commandId,
    taskId: 'run-1',
    expectedRevision: 0,
    actor: parsedContinuation.actor,
    intent: {
      type: 'prompt.enqueue',
      nodeId: 'agent',
      prompt: 'improve it',
      references: [{
        id: sameTaskEvent!.id,
        type: 'task_event',
        taskId: 'run-1',
        eventSeq: 2,
        label: 'event 2 · run-1',
      }],
      extensions: {
        explicit: [{ extensionId: continuedSkill.id, argsRaw: 'verify literally' }],
        implicit: 'allow',
        expectedCatalogDigest: frozenExtensions.digest,
      },
    },
  });
  assert.match(parsedContinuation.actor, /^cli:[0-9a-f-]{36}$/);
  assert.equal(eventStreamPath, '/ws/tasks/run-1/events?afterSeq=0&follow=true');
  assert.match(stderr, new RegExp(`queued ${queueItemId}`));
  assert.equal(
    stdout,
    `${envelopes.map((item) => JSON.stringify(item)).join('\n')}\n`,
  );
  assert.deepEqual(
    stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as TaskEventEnvelope),
    envelopes,
  );
});

test('headless --json attach replays every durable turn instead of stopping at the first run-end', async () => {
  const firstTerminal: WsEvent = {
    type: 'run-end',
    status: 'error',
    finalOutput: 'first turn failed',
    totalUsage: { inputTokens: 1, outputTokens: 1 },
  };
  const continuedStart: WsEvent = {
    type: 'agent-turn-start',
    nodeId: 'agent',
    prompt: 'repair it',
    continued: true,
    ts: 2,
  };
  const finalTerminal: WsEvent = {
    type: 'run-end',
    status: 'ok',
    finalOutput: 'repaired',
    totalUsage: { inputTokens: 2, outputTokens: 2 },
  };
  const items = [
    envelope(1, firstTerminal, 'turn-old'),
    envelope(2, continuedStart, 'turn-new'),
    envelope(3, finalTerminal, 'turn-new'),
  ];
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/runs/run-1/control') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        protocol: 'spaghedag.task-control', version: 1, taskId: 'run-1', taskRevision: 1,
        queue: { mode: 'running', admission: 'eligible', queued: 0, items: [] },
        steerTargets: [],
        capabilities: {
          queueItemEdit: false, steerMode: 'unsupported', interruptMode: 'session_cancel',
          sessionResume: 'native',
          goalMode: 'host_bound', goalAutoDrive: 'unsupported',
          forkModes: ['isolated_git_worktree'], sharedWritableFork: false,
          contextCompaction: 'manual_fresh_replay', combinedRewind: false,
          hookResolution: 'task_stop_only',
        },
        updatedAt: 1,
      }));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/runs/run-1') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'run-1', status: 'ok', events: items.map((item) => item.payload) }));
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
    for (const item of items) socket.send(JSON.stringify(item));
    setTimeout(() => socket.close(1000), 10);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  let stdout = '';
  let stderr = '';
  let exitCode: number;
  try {
    exitCode = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      resume: 'run-1',
      json: true,
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    });
  } finally {
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  assert.equal(exitCode, 0);
  assert.equal(stderr, '');
  assert.equal(stdout, `${items.map((item) => JSON.stringify(item)).join('\n')}\n`);
});

test('headless --json-legacy retains the raw run-event endpoint and output', async () => {
  const terminal: WsEvent = {
    type: 'run-end',
    status: 'ok',
    finalOutput: 'legacy',
    totalUsage: { inputTokens: 1, outputTokens: 1 },
  };
  let eventStreamPath = '';
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/runs/run-legacy/control') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        protocol: 'spaghedag.task-control', version: 1, taskId: 'run-legacy', taskRevision: 1,
        queue: { mode: 'running', admission: 'eligible', queued: 0, items: [] },
        steerTargets: [],
        capabilities: {
          queueItemEdit: false, steerMode: 'unsupported', interruptMode: 'session_cancel',
          sessionResume: 'native',
          goalMode: 'host_bound', goalAutoDrive: 'unsupported',
          forkModes: ['isolated_git_worktree'], sharedWritableFork: false,
          contextCompaction: 'manual_fresh_replay', combinedRewind: false,
          hookResolution: 'task_stop_only',
        },
        updatedAt: 1,
      }));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/runs/run-legacy') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: 'run-legacy', status: 'running', events: [] }));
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
  wsServer.on('connection', (socket, request) => {
    eventStreamPath = request.url ?? '';
    socket.send(JSON.stringify(terminal));
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');

  let stdout = '';
  let stderr = '';
  let exitCode: number;
  try {
    exitCode = await runHeadless({
      server: `http://127.0.0.1:${address.port}`,
      resume: 'run-legacy',
      jsonLegacy: true,
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    });
  } finally {
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  assert.equal(exitCode, 0);
  assert.equal(eventStreamPath, '/ws/runs/run-legacy?after=0');
  assert.equal(stdout, `${JSON.stringify(terminal)}\n`);
  assert.equal(stderr, '');
});
