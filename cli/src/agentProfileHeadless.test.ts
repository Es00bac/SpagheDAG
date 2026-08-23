import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { runHeadless } from './headless.js';
import type {
  AgentProfileCatalog,
  Graph,
  TaskCommandEnvelope,
  TaskEventEnvelope,
  WsEvent,
} from './types.js';

const PROFILE_ID = `agent_${'1'.repeat(64)}`;
const REVISION_ID = `apr_${'2'.repeat(64)}`;
const RETAINED_REVISION_ID = `apr_${'6'.repeat(64)}`;
const DEFINITION_DIGEST = '3'.repeat(64);
const RETAINED_DEFINITION_DIGEST = '7'.repeat(64);
const CATALOG_DIGEST = '4'.repeat(64);

function profileCatalog(): AgentProfileCatalog {
  return {
    protocol: 'spaghedag.agent-profiles', version: 1, frozen: false,
    revision: 1, pluginCatalogDigest: '5'.repeat(64), capturedAt: 1,
    digest: CATALOG_DIGEST,
    entries: [{
      profileId: PROFILE_ID, scope: 'user', currentRevisionId: REVISION_ID,
      enabled: true, mutable: true, sourceType: 'native',
      revision: {
        profileId: PROFILE_ID, revisionId: REVISION_ID, definitionDigest: DEFINITION_DIGEST,
        parserVersion: 'spaghedag.agent-profile/1',
        definition: {
          name: 'Review lane', description: 'Bounded review', instructions: 'Review the result.',
          modelPolicy: { mode: 'exact', provider: 'codex', model: 'gpt-5' },
          requiredExtensionIds: [], requiredMcpServerIds: [],
        },
        source: { type: 'native', scope: 'user' }, translatedFields: [], untranslatedFields: [],
        diagnostics: [], availability: 'available', createdAt: 1,
      },
      createdAt: 1, updatedAt: 1,
    }],
    enabledProfileIds: [PROFILE_ID],
    capabilities: {
      execution: 'graph_mounted_model_review_v1', mountedNodeTypes: ['model', 'review'],
      contextIsolation: 'existing_node_session', resultHandoff: 'typed_graph_edge',
      promptDelivery: 'ordered_prompt_prefix_v1', modelSelection: 'inherit_or_adapter_confirmed_exact',
      toolAuthority: 'requirements_only_no_expansion', automation: 'unsupported',
      childTasks: false, background: false, nesting: false, hotReload: false,
    },
    limits: {
      maxRegistryProfiles: 1000, maxSelectedProfiles: 64, maxNameBytes: 128,
      maxDescriptionBytes: 4096, maxInstructionBytes: 131072, maxTotalInstructionBytes: 1048576,
      maxRequiredExtensions: 64, maxRequiredMcpServers: 32, maxUntranslatedFields: 64,
      maxDiagnostics: 64,
    },
  };
}

function workflow(id: string, connected: boolean, retained = false): Graph {
  const nodes: Graph['nodes'] = [
    { id: 'input', type: 'input', label: 'Input', config: {}, position: { x: 0, y: 0 } },
    { id: 'output', type: 'output', label: 'Output', config: {}, position: { x: 2, y: 0 } },
    {
      id: 'review', type: 'review', label: 'Review', position: { x: 1, y: 1 },
      config: {
        provider: 'codex', model: 'gpt-5',
        agentProfile: {
          profileId: PROFILE_ID,
          revisionId: retained ? RETAINED_REVISION_ID : REVISION_ID,
          definitionDigest: retained ? RETAINED_DEFINITION_DIGEST : DEFINITION_DIGEST,
        },
      },
    },
  ];
  return {
    id, name: id, nodes,
    edges: connected
      ? [
          { id: 'first', from: 'input', to: 'review', kind: 'success' },
          { id: 'last', from: 'review', to: 'output', kind: 'success', channel: 'control' },
        ]
      : [{ id: 'direct', from: 'input', to: 'output', kind: 'success' }],
  };
}

test('headless task.start binds only control-reachable Agent Profile refs and omits disconnected drafts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-profile-headless-'));
  const connected = workflow('connected-profile', true);
  const disconnected = workflow('disconnected-profile', false);
  const historical = workflow('historical-profile', true, true);
  let catalogRequests = 0;
  let revisionRequests = 0;
  const commands: TaskCommandEnvelope[] = [];
  const httpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/graphs') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify([connected, disconnected, historical]));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/templates') {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
      return;
    }
    if (request.method === 'GET' && request.url === '/api/providers') {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
      return;
    }
    if (request.method === 'GET' && request.url === '/api/agent-profiles') {
      catalogRequests += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(profileCatalog()));
      return;
    }
    if (request.method === 'GET'
      && request.url === `/api/agent-profiles/${PROFILE_ID}/revisions/${RETAINED_REVISION_ID}`) {
      revisionRequests += 1;
      const current = profileCatalog().entries[0]!.revision;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        protocol: 'spaghedag.agent-profile-revision', version: 1,
        catalogDigest: CATALOG_DIGEST, installed: true, current: false,
        revision: {
          ...current,
          revisionId: RETAINED_REVISION_ID,
          definitionDigest: RETAINED_DEFINITION_DIGEST,
        },
      }));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/runs') {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { raw += chunk; });
      request.on('end', () => {
        const command = JSON.parse(raw) as TaskCommandEnvelope;
        commands.push(command);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-command-results', version: 1,
          commandId: command.commandId, taskId: command.taskId, intentType: 'task.start',
          status: 'applied', replayed: false, revisionBefore: 0, revisionAfter: 1,
          result: { runId: command.taskId },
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
    const command = commands.at(-1);
    if (!command) return socket.close(1011, 'no command');
    const payload: WsEvent = { type: 'run-end', status: 'ok', finalOutput: 'done', totalUsage: {} };
    socket.send(JSON.stringify({
      protocol: 'spaghedag.task-events', version: 1, eventId: `event-${commands.length}`,
      taskId: command.taskId, turnId: `turn-${commands.length}`, seq: 1, parentEventId: null,
      timestamp: '2026-08-22T12:00:00.000Z', type: payload.type, payload,
      schema: 'spaghedag.task-events/run-end@1',
    } satisfies TaskEventEnvelope));
    setTimeout(() => socket.close(1000), 5);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  try {
    for (const graph of [connected, disconnected, historical]) {
      let stderr = '';
      const code = await runHeadless({
        server: `http://127.0.0.1:${address.port}`,
        prompt: 'run it', graph: graph.id, cwd: directory,
        commandStateRoot: join(directory, `state-${graph.id}`),
        output: 'jsonl', stdout: { write: () => undefined },
        stderr: { write: (value) => { stderr += value; } },
      });
      assert.equal(code, 0, stderr);
    }
    assert.equal(commands.length, 3);
    assert.equal(commands[0]?.intent.type, 'task.start');
    assert.equal(commands[1]?.intent.type, 'task.start');
    assert.equal(commands[2]?.intent.type, 'task.start');
    if (commands[0]?.intent.type !== 'task.start'
      || commands[1]?.intent.type !== 'task.start'
      || commands[2]?.intent.type !== 'task.start') {
      throw new Error('expected task.start commands');
    }
    assert.deepEqual(commands[0].intent.agentProfiles, { expectedCatalogDigest: CATALOG_DIGEST });
    assert.equal(commands[1].intent.agentProfiles, undefined);
    assert.deepEqual(commands[2].intent.agentProfiles, { expectedCatalogDigest: CATALOG_DIGEST });
    assert.equal(catalogRequests, 2, 'disconnected draft refs must not read or bind the profile catalog');
    assert.equal(revisionRequests, 1, 'a historical native mount resolves its exact immutable revision once');
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
