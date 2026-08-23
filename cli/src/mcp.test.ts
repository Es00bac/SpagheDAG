import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Api, ServerError, SERVER_DOWN_MSG } from './api.js';
import {
  formatMcpCatalogHuman,
  formatMcpServerHuman,
  formatMcpSessionConfigurationHuman,
  McpProtocolError,
  mcpSelectionFromCatalog,
  parseMcpCatalog,
  parseMcpRegistryCommandResult,
  parseMcpServerDetail,
} from './mcp.js';
import {
  AmbiguousMcpCommandError,
  loadLocalMcpCommand,
  localMcpCommandPath,
  McpRegistryCommandClient,
  McpRegistryCommandRejectedError,
} from './mcpCommands.js';
import { TaskCommandClient } from './taskCommands.js';
import type {
  McpCatalog,
  McpRegistryCommandEnvelope,
  McpRegistryCommandResult,
  McpServerEntry,
  McpServerInput,
  TaskCommandEnvelope,
  TaskCommandResult,
  WsEvent,
} from './types.js';

const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';
const SERVER_C = '33333333-3333-4333-8333-333333333333';
const SERVER_D = '44444444-4444-4444-8444-444444444444';
const SERVER_E = '55555555-5555-4555-8555-555555555555';
const COMMAND_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COMMAND_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const COMMAND_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMMAND_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const COMMAND_E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const COMMAND_F = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

function entry(overrides: Partial<McpServerEntry> = {}): McpServerEntry {
  return {
    serverId: SERVER_A,
    name: 'filesystem',
    scope: 'user',
    enabled: true,
    transport: {
      type: 'stdio',
      command: '/usr/bin/mcp-filesystem',
      args: ['--safe-root', '/workspace'],
      env: [{
        name: 'MCP_TOKEN',
        source: { kind: 'environment', variable: 'SPAGHEDAG_MCP_TOKEN' },
        required: true,
      }],
    },
    timeoutMs: 30_000,
    source: 'configured',
    serverRevision: 3,
    configDigest: 'a'.repeat(64),
    readiness: {
      state: 'ready',
      missingEnvironmentVariables: [],
      evidence: 'static_validation',
      checkedAt: Date.UTC(2026, 7, 21, 12, 0, 0),
    },
    createdAt: Date.UTC(2026, 7, 20, 12, 0, 0),
    updatedAt: Date.UTC(2026, 7, 21, 12, 0, 0),
    ...overrides,
  };
}

function catalog(overrides: Partial<McpCatalog> = {}): McpCatalog {
  return {
    protocol: 'spaghedag.mcp-catalog',
    version: 1,
    frozen: false,
    revision: 7,
    capturedAt: Date.UTC(2026, 7, 21, 12, 30, 0),
    digest: 'd'.repeat(64),
    entries: [entry()],
    selectedServerIds: [],
    conflicts: [],
    warnings: [{
      code: 'mcp_timeout_advisory_only',
      message: 'timeoutMs is advisory registry metadata and is not enforced by ACP V1',
      serverId: SERVER_A,
    }],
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
    ...overrides,
  };
}

function resource(server = entry()): ReturnType<typeof parseMcpServerDetail> {
  return {
    protocol: 'spaghedag.mcp-server',
    version: 1,
    catalogDigest: 'd'.repeat(64),
    server,
  };
}

function deleteReceipt(
  command: McpRegistryCommandEnvelope,
  options: { replayed?: boolean; rejected?: boolean } = {},
): McpRegistryCommandResult {
  return {
    protocol: 'spaghedag.mcp-command-results',
    version: 1,
    commandId: command.commandId,
    intentType: command.intent.type,
    status: options.rejected ? 'rejected' : 'applied',
    replayed: options.replayed ?? false,
    revisionBefore: command.expectedRevision,
    revisionAfter: options.rejected ? command.expectedRevision : command.expectedRevision + 1,
    ...(options.rejected
      ? { error: { code: 'mcp_revision_conflict', message: 'registry moved' } }
      : { result: { deletedServerId: command.intent.type === 'mcp.delete' ? command.intent.serverId : SERVER_A } }),
  };
}

test('strict MCP resource parsers preserve V1 truth and reject unsafe or invented claims', () => {
  const value = catalog();
  assert.deepEqual(parseMcpCatalog(structuredClone(value)), value);
  assert.deepEqual(parseMcpServerDetail(structuredClone(resource())), resource());

  assert.throws(
    () => parseMcpCatalog({ ...value, version: 2 }),
    (error: unknown) => error instanceof McpProtocolError && /version 1/.test(error.message),
  );
  assert.throws(
    () => parseMcpCatalog({ ...value, capabilities: { ...value.capabilities, liveHealthProbe: true } }),
    /capability truth differs/,
  );
  assert.throws(
    () => parseMcpCatalog({ ...value, entries: [...value.entries, value.entries[0]] }),
    /duplicate serverId/,
  );
  assert.throws(
    () => parseMcpCatalog({
      ...value,
      entries: [entry({
        transport: { type: 'http', url: 'https://mcp.example.test/path?token=secret', headers: [] },
      })],
    }),
    /without a query or fragment/,
  );
  assert.throws(
    () => parseMcpCatalog({
      ...value,
      entries: [entry({
        transport: { type: 'stdio', command: '/bin/echo', args: ['--api-key=plaintext'], env: [] },
      })],
    }),
    /inline credential/,
  );
  assert.throws(
    () => parseMcpCatalog({
      ...value,
      entries: [entry({ readiness: { ...entry().readiness, reason: 'bad\u001b[31m' } })],
    }),
    /unsafe control/,
  );
  assert.throws(
    () => parseMcpServerDetail({ ...resource(), inventedHealth: 'healthy' }),
    /unsupported field inventedHealth/,
  );

  const applied = deleteReceipt({
    protocol: 'spaghedag.mcp-commands', version: 1, commandId: COMMAND_A,
    expectedRevision: 7, actor: 'cli', intent: { type: 'mcp.delete', serverId: SERVER_A },
  });
  assert.deepEqual(parseMcpRegistryCommandResult(structuredClone(applied)), applied);
  assert.throws(
    () => parseMcpRegistryCommandResult({ ...applied, result: { server: entry() } }),
    /mcp.delete must contain only deletedServerId/,
  );
});

test('human and TUI MCP projections expose complete capability truth and inert hostile controls', () => {
  const catalogText = formatMcpCatalogHuman(catalog());
  assert.match(catalogText, /OAuth unsupported/);
  assert.match(catalogText, /live health probe unavailable/);
  assert.match(catalogText, /tool policy provider-managed\/unverified/);
  assert.match(catalogText, /mcp_timeout_advisory_only/);

  const hostile = resource(entry({
    name: 'evil\u001b[31m\nname',
    transport: {
      type: 'stdio',
      command: '/bin/echo\u001b[2J\nnext',
      args: ['one\n--not-a-new-line', '\u001b[8mhidden'],
      env: [{
        name: 'TARGET\nLINE',
        source: { kind: 'environment', variable: 'HOST\u001bVAR' },
        required: true,
      }],
    },
    readiness: { ...entry().readiness, reason: 'reason\n\u001b[2J' },
  }));
  const detailText = formatMcpServerHuman(hostile);
  assert.doesNotMatch(detailText, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.match(detailText, /\\u001b/);
  assert.match(detailText, /\\n/);
  assert.match(detailText, /advisory; unenforced by ACP V1/);
  assert.match(detailText, /Readiness is not a live health probe/);

  const event = {
    type: 'mcp-session-configuration',
    phase: 'adapter-accepted',
    nodeId: 'node\nnext',
    provider: 'glm',
    sessionKey: 'session\u001b[2J',
    catalogDigest: 'c'.repeat(64),
    configurationDigest: 'e'.repeat(64),
    serverIds: [SERVER_A],
    servers: [{ serverId: SERVER_A, name: 'remote\nname', transport: 'http' }],
    credentialState: 'available',
    missingEnvironmentVariables: ['MISSING\nVAR'],
    adapterSupport: { stdio: true, http: true, sse: false },
    healthClaim: 'configuration-only',
    resumed: true,
    reason: 'timeout hint is advisory\nnot enforced\u001b[H',
    ts: 1,
  } as unknown as Extract<WsEvent, { type: 'mcp-session-configuration' }>;
  const lines = formatMcpSessionConfigurationHuman(event);
  const rendered = lines.join('\n');
  assert.doesNotMatch(rendered, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.match(rendered, /adapter support stdio yes · http yes · sse no/);
  assert.match(rendered, /health claim configuration-only · no live connectivity inferred/);
  assert.match(rendered, /resumed yes/);
  assert.match(rendered, /\\u001b/);
  const unsupported = formatMcpSessionConfigurationHuman({
    ...event,
    provider: 'kimi',
    phase: 'failed',
    adapterSupport: { stdio: false, http: false, sse: false },
  });
  assert.match(unsupported.join('\n'), /adapter support stdio no · http no · sse no/);
});

test('MCP selection uses stable IDs, exact digests, readiness, and ambiguity fail-closed rules', () => {
  const ready = entry();
  const disabled = entry({ serverId: SERVER_B, name: 'remote', enabled: false });
  const value = catalog({ entries: [ready, disabled] });
  assert.deepEqual(mcpSelectionFromCatalog(value, 'enabled'), {
    mode: 'enabled', expectedCatalogDigest: value.digest,
  });
  assert.deepEqual(mcpSelectionFromCatalog(value, 'explicit', [SERVER_A.toUpperCase()]), {
    mode: 'explicit', serverIds: [SERVER_A], expectedCatalogDigest: value.digest,
  });
  assert.deepEqual(mcpSelectionFromCatalog(value, 'none'), {
    mode: 'none', expectedCatalogDigest: value.digest,
  });
  assert.throws(() => mcpSelectionFromCatalog(value, 'explicit', [SERVER_B]), /is disabled/);
  assert.throws(() => mcpSelectionFromCatalog(value, 'explicit', [SERVER_A, SERVER_A]), /unique stable UUIDs/);
  assert.throws(() => mcpSelectionFromCatalog({ ...value, frozen: true, taskId: 'task-one' }, 'enabled'), /live catalog/);
  assert.throws(
    () => mcpSelectionFromCatalog(catalog({
      entries: [ready, entry({ serverId: SERVER_B, name: ready.name })],
    }), 'enabled'),
    /ambiguous between stable IDs/,
  );
  assert.throws(
    () => mcpSelectionFromCatalog(catalog({
      entries: [entry({ readiness: { ...ready.readiness, state: 'missing_credentials' } })],
    }), 'enabled'),
    /configuration evidence, not a live health claim/,
  );
});

test('registry mutations persist exact envelopes, retry only by exact ID, and lock task-command ambiguity', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-mcp-outbox-'));
  let reads = 0;
  let fail = true;
  const dispatched: McpRegistryCommandEnvelope[] = [];
  const api = {
    async mcpCatalog(): Promise<McpCatalog> {
      reads += 1;
      return catalog({ revision: fail ? 7 : 99 });
    },
    async dispatchMcpRegistryCommand(command: McpRegistryCommandEnvelope): Promise<McpRegistryCommandResult> {
      dispatched.push(structuredClone(command));
      if (fail) throw new ServerError(SERVER_DOWN_MSG, true);
      return deleteReceipt(command, { replayed: true });
    },
  };
  try {
    const first = new McpRegistryCommandClient(api, { stateRoot });
    await assert.rejects(
      first.execute({ type: 'mcp.delete', serverId: SERVER_A }, { commandId: COMMAND_A }),
      (error: unknown) => error instanceof AmbiguousMcpCommandError
        && /will not be retried automatically/.test(error.message),
    );
    const uncertain = loadLocalMcpCommand(COMMAND_A, stateRoot);
    assert.equal(uncertain?.state, 'uncertain');
    assert.equal(uncertain?.attempts, 1);
    assert.equal(uncertain?.envelope.expectedRevision, 7);
    assert.equal(statSync(localMcpCommandPath(COMMAND_A, stateRoot)).mode & 0o777, 0o600);

    fail = false;
    const retried = await new McpRegistryCommandClient(api, { stateRoot }).execute(
      { type: 'mcp.delete', serverId: SERVER_A },
      { commandId: COMMAND_A },
    );
    assert.equal(retried.result.replayed, true);
    assert.equal(reads, 1, 'an exact retry must retain the original registry revision');
    assert.deepEqual(dispatched[1], dispatched[0]);
    assert.equal(loadLocalMcpCommand(COMMAND_A, stateRoot)?.state, 'settled');

    await assert.rejects(
      new McpRegistryCommandClient(api, { stateRoot }).execute(
        { type: 'mcp.set-enabled', serverId: SERVER_A, enabled: false },
        { commandId: COMMAND_A },
      ),
      /locked to a different MCP registry mutation/,
    );

    const taskApi = {
      async providers() { return []; },
      async run() { return { revision: 0 }; },
      async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
        return {
          protocol: 'spaghedag.task-command-results', version: 1,
          commandId: command.commandId, taskId: command.taskId, intentType: command.intent.type,
          status: 'applied', replayed: false, revisionBefore: 0, revisionAfter: 1,
          result: { runId: command.taskId },
        };
      },
      async taskCommandStatus() { return undefined; },
    };
    await assert.rejects(
      new TaskCommandClient(taskApi, { stateRoot }).start(
        { type: 'task.start', prompt: 'must not collide', cwd: '/tmp' },
        COMMAND_A,
      ),
      /locked to an MCP registry mutation/,
    );
    await new TaskCommandClient(taskApi, { stateRoot }).start(
      { type: 'task.start', prompt: 'owns the other command domain', cwd: '/tmp' },
      COMMAND_C,
    );
    await assert.rejects(
      new McpRegistryCommandClient(api, { stateRoot }).execute(
        { type: 'mcp.delete', serverId: SERVER_A },
        { commandId: COMMAND_C },
      ),
      /already locked to a task command/,
    );

    const rejectionApi = {
      async mcpCatalog() { return catalog({ revision: 11 }); },
      async dispatchMcpRegistryCommand(command: McpRegistryCommandEnvelope) {
        return deleteReceipt(command, { rejected: true });
      },
    };
    await assert.rejects(
      new McpRegistryCommandClient(rejectionApi, { stateRoot }).execute(
        { type: 'mcp.delete', serverId: SERVER_B },
        { commandId: COMMAND_B },
      ),
      (error: unknown) => error instanceof McpRegistryCommandRejectedError
        && error.exitCode === 3
        && /Refresh the MCP catalog/.test(error.message),
    );
    assert.equal(loadLocalMcpCommand(COMMAND_B, stateRoot)?.state, 'settled');

    const definitiveClientErrorApi = {
      async mcpCatalog() { return catalog({ revision: 12 }); },
      async dispatchMcpRegistryCommand(): Promise<McpRegistryCommandResult> {
        throw new ServerError('server rejected a colliding canonical envelope', false, 409);
      },
    };
    await assert.rejects(
      new McpRegistryCommandClient(definitiveClientErrorApi, { stateRoot }).execute(
        { type: 'mcp.delete', serverId: SERVER_B },
        { commandId: COMMAND_F },
      ),
      (error: unknown) => error instanceof ServerError && error.status === 409,
    );
    assert.equal(
      loadLocalMcpCommand(COMMAND_F, stateRoot)?.state,
      'settled',
      'a definite 4xx response must not be mislabeled as an ambiguous dispatch',
    );
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

interface CliResult { code: number | null; stdout: string; stderr: string }

async function runCli(args: string[], server: string, stateRoot: string): Promise<CliResult> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), ...args], {
    env: {
      ...process.env,
      SPAGHEDAG_SERVER: server,
      XDG_CONFIG_HOME: stateRoot,
      HOST_API_TOKEN: 'super-secret-value-never-sent',
    },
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

test('MCP CLI covers user/project stdio, HTTP, and SSE registry workflows with stdout discipline', async () => {
  let revision = 7;
  const entries = new Map<string, McpServerEntry>([[SERVER_A, entry()]]);
  const received: McpRegistryCommandEnvelope[] = [];
  const requests: string[] = [];
  const currentCatalog = (projectId?: string, frozenTaskId?: string): McpCatalog => catalog({
    frozen: frozenTaskId !== undefined,
    ...(frozenTaskId ? { taskId: frozenTaskId } : {}),
    ...(projectId ? { projectId } : {}),
    revision,
    digest: revision.toString(16).padStart(64, '0'),
    entries: [...entries.values()].filter((item) => item.scope === 'user' || item.projectId === projectId),
    selectedServerIds: frozenTaskId ? [SERVER_A] : [],
  });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    if (request.method === 'GET' && url.pathname === '/api/projects') {
      return sendJson(response, [{
        id: 'project-1', name: 'Project One', root: '/tmp/project-one',
        trust: 'trusted', archived: false,
      }]);
    }
    if (request.method === 'GET' && url.pathname === '/api/mcp') {
      return sendJson(response, currentCatalog(url.searchParams.get('projectId') ?? undefined));
    }
    if (request.method === 'GET' && /^\/api\/mcp\/[^/]+$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.slice('/api/mcp/'.length));
      const selected = entries.get(id);
      if (!selected) return sendJson(response, { error: 'not found' }, 404);
      const visible = currentCatalog(url.searchParams.get('projectId') ?? undefined);
      return sendJson(response, {
        protocol: 'spaghedag.mcp-server', version: 1,
        catalogDigest: visible.digest, server: selected,
      });
    }
    if (request.method === 'GET' && /^\/api\/runs\/[^/]+\/mcp$/.test(url.pathname)) {
      const taskId = decodeURIComponent(url.pathname.split('/')[3]!);
      return sendJson(response, currentCatalog('project/one', taskId));
    }
    if (request.method === 'POST' && url.pathname === '/api/mcp/commands') {
      const command = JSON.parse(await requestBody(request)) as McpRegistryCommandEnvelope;
      received.push(command);
      const before = revision;
      revision += 1;
      if (command.intent.type === 'mcp.delete') {
        entries.delete(command.intent.serverId);
        return sendJson(response, {
          protocol: 'spaghedag.mcp-command-results', version: 1,
          commandId: command.commandId, intentType: command.intent.type,
          status: 'applied', replayed: false, revisionBefore: before, revisionAfter: revision,
          result: { deletedServerId: command.intent.serverId },
        });
      }
      const input: McpServerInput = command.intent.type === 'mcp.put'
        ? command.intent.server
        : { ...entries.get(command.intent.serverId)!, enabled: command.intent.enabled };
      const prior = entries.get(input.serverId);
      const stored = entry({
        ...input,
        source: 'configured',
        serverRevision: (prior?.serverRevision ?? 0) + 1,
        configDigest: String(revision % 10).repeat(64),
        readiness: {
          state: 'ready', missingEnvironmentVariables: [],
          evidence: 'static_validation', checkedAt: Date.UTC(2026, 7, 21, 13, 0, revision),
        },
        createdAt: prior?.createdAt ?? Date.UTC(2026, 7, 21, 13, 0, 0),
        updatedAt: Date.UTC(2026, 7, 21, 13, 0, revision),
      });
      entries.set(stored.serverId, stored);
      return sendJson(response, {
        protocol: 'spaghedag.mcp-command-results', version: 1,
        commandId: command.commandId, intentType: command.intent.type,
        status: 'applied', replayed: false, revisionBefore: before, revisionAfter: revision,
        result: { server: stored },
      });
    }
    return sendJson(response, { error: 'not found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-mcp-cli-'));
  try {
    const api = new Api(serverUrl);
    assert.equal((await api.mcpCatalog('project/one')).projectId, 'project/one');
    assert.equal((await api.mcpServer(SERVER_A, 'project/one')).server.serverId, SERVER_A);
    assert.equal((await api.taskMcp('task/one')).taskId, 'task/one');
    assert.ok(requests.includes('GET /api/mcp?projectId=project%2Fone'));
    assert.ok(requests.includes(`GET /api/runs/task%2Fone/mcp`));

    const list = await runCli(['mcp', 'list'], serverUrl, stateRoot);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stderr, '');
    assert.match(list.stdout, /readiness is static\/admission evidence/);
    assert.match(list.stdout, /OAuth unsupported/);

    const shown = await runCli(['mcp', 'show', SERVER_A, '--json'], serverUrl, stateRoot);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.stderr, '');
    assert.equal(JSON.parse(shown.stdout).server.serverId, SERVER_A);

    const stdio = await runCli([
      'mcp', 'add', 'local-tools', '--scope', 'user', '--transport', 'stdio',
      '--server-id', SERVER_C, '--stdio-command', '/bin/echo', '--arg=--safe',
      '--env-ref', 'API_TOKEN=HOST_API_TOKEN', '--optional-env-ref', 'CACHE=HOST_CACHE',
      '--timeout-ms', '45000', '--command-id', COMMAND_C,
    ], serverUrl, stateRoot);
    assert.equal(stdio.code, 0, stdio.stderr);
    assert.equal(stdio.stdout, '');
    assert.match(stdio.stderr, /timeout hint 45000ms advisory\/unenforced/);

    const http = await runCli([
      'mcp', 'add', 'remote-http', '--scope', 'user', '--transport', 'http',
      '--server-id', SERVER_D, '--url', 'https://mcp.example.test/rpc',
      '--header-ref', 'Authorization=HOST_API_TOKEN', '--command-id', COMMAND_D, '--json',
    ], serverUrl, stateRoot);
    assert.equal(http.code, 0, http.stderr);
    assert.equal(http.stderr, '');
    assert.equal(JSON.parse(http.stdout).intentType, 'mcp.put');

    const sse = await runCli([
      'mcp', 'add', 'project-sse', '--scope', 'project', '--project', 'Project One',
      '--transport', 'sse', '--server-id', SERVER_E, '--url', 'https://mcp.example.test/events',
      '--optional-header-ref', 'X-Optional=HOST_OPTIONAL', '--command-id', COMMAND_E, '--json',
    ], serverUrl, stateRoot);
    assert.equal(sse.code, 0, sse.stderr);
    assert.equal(sse.stderr, '');

    const disabled = await runCli([
      'mcp', 'disable', SERVER_A, '--command-id', COMMAND_A,
    ], serverUrl, stateRoot);
    assert.equal(disabled.code, 0, disabled.stderr);
    assert.equal(disabled.stdout, '');
    assert.match(disabled.stderr, /disabled MCP filesystem/);

    const enabled = await runCli([
      'mcp', 'enable', SERVER_A, '--command-id', COMMAND_B, '--json',
    ], serverUrl, stateRoot);
    assert.equal(enabled.code, 0, enabled.stderr);
    assert.equal(enabled.stderr, '');
    assert.equal(JSON.parse(enabled.stdout).result.server.enabled, true);

    const deleted = await runCli([
      'mcp', 'delete', SERVER_D, '--command-id', '99999999-9999-4999-8999-999999999999',
    ], serverUrl, stateRoot);
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(deleted.stdout, '');
    assert.match(deleted.stderr, new RegExp(`deleted MCP ${SERVER_D}`));

    const serialized = JSON.stringify(received);
    assert.doesNotMatch(serialized, /super-secret-value-never-sent/);
    const putTransports = received
      .filter((command) => command.intent.type === 'mcp.put')
      .map((command) => command.intent.type === 'mcp.put' ? command.intent.server.transport.type : '');
    assert.deepEqual(putTransports, ['stdio', 'http', 'sse']);
    const stdioEnvelope = received.find((command) => command.intent.type === 'mcp.put'
      && command.intent.server.serverId === SERVER_C)!;
    assert.equal(stdioEnvelope.intent.type, 'mcp.put');
    if (stdioEnvelope.intent.type !== 'mcp.put' || stdioEnvelope.intent.server.transport.type !== 'stdio') {
      throw new Error('expected stdio MCP envelope');
    }
    assert.deepEqual(stdioEnvelope.intent.server.transport.env[0], {
      name: 'API_TOKEN', source: { kind: 'environment', variable: 'HOST_API_TOKEN' }, required: true,
    });

    const postsBeforeInvalid = received.length;
    const inlineSecret = await runCli([
      'mcp', 'add', 'bad-secret', '--scope', 'user', '--transport', 'stdio',
      '--stdio-command', '/bin/echo', '--arg=--token=plaintext',
    ], serverUrl, stateRoot);
    assert.equal(inlineSecret.code, 2);
    assert.equal(inlineSecret.stdout, '');
    assert.match(inlineSecret.stderr, /inline credential/);

    const querySecret = await runCli([
      'mcp', 'add', 'bad-url', '--scope', 'user', '--transport', 'http',
      '--url', 'https://mcp.example.test/rpc?token=plaintext',
    ], serverUrl, stateRoot);
    assert.equal(querySecret.code, 2);
    assert.equal(querySecret.stdout, '');
    assert.match(querySecret.stderr, /cannot contain credentials, a query, or a fragment/);
    assert.equal(received.length, postsBeforeInvalid, 'invalid credential-bearing inputs must not dispatch');

    const persisted = readFileSync(localMcpCommandPath(COMMAND_C, join(stateRoot, 'spaghedag')), 'utf8');
    assert.doesNotMatch(persisted, /super-secret-value-never-sent/);
    assert.match(persisted, /HOST_API_TOKEN/);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
