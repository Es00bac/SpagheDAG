import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Api, ServerError, SERVER_DOWN_MSG } from './api.js';
import {
  AmbiguousCommandError,
  loadActorIdentity,
  loadLocalCommand,
  localCommandPath,
  REVISION_CONFLICT_EXIT_CODE,
  TaskCommandClient,
  TaskCommandRejectedError,
} from './taskCommands.js';
import type {
  TaskCommandEnvelope,
  TaskCommandIntent,
  TaskCommandResult,
  TaskCommandStatus,
} from './types.js';

function applied(command: TaskCommandEnvelope, replayed = false): TaskCommandResult {
  return {
    protocol: 'spaghedag.task-command-results',
    version: 1,
    commandId: command.commandId,
    taskId: command.taskId,
    intentType: command.intent.type,
    status: 'applied',
    replayed,
    revisionBefore: command.expectedRevision,
    revisionAfter: command.expectedRevision + 1,
    result: command.intent.type === 'task.start'
      ? { runId: command.taskId }
      : { id: command.taskId, revision: command.expectedRevision + 1 },
  };
}

function steerApplied(
  command: TaskCommandEnvelope,
  replayed = false,
  patch: Record<string, unknown> = {},
): TaskCommandStatus {
  if (command.intent.type !== 'turn.steer') throw new Error('expected turn.steer');
  return {
    protocol: 'spaghedag.task-command-results',
    version: 1,
    commandId: command.commandId,
    taskId: command.taskId,
    intentType: 'turn.steer',
    status: 'applied',
    replayed,
    revisionBefore: command.expectedRevision,
    revisionAfter: command.expectedRevision + 1,
    result: {
      turnId: command.intent.turnId,
      nodeId: command.intent.nodeId,
      sessionId: 'session-one',
      effectId: 'effect-one',
      promptSha256: createHash('sha256').update(command.intent.prompt).digest('hex'),
      promptBytes: Buffer.byteLength(command.intent.prompt, 'utf8'),
      outcome: 'injected',
      delivery: 'adapter_accepted',
      ...patch,
    },
    actor: command.actor,
    expectedRevision: command.expectedRevision,
    intent: command.intent,
  };
}

test('ambiguous steer reconciliation is GET-only and never reposts or enqueues', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-steer-outbox-'));
  const commandId = '2f44a7ec-cdd4-47f5-b96f-ad31f8de8752';
  const intent = {
    type: 'turn.steer' as const,
    turnId: '11111111-1111-4111-8111-111111111111',
    nodeId: 'agent',
    prompt: 'Use the smaller verified patch.',
  };
  const posted: TaskCommandEnvelope[] = [];
  let statusReads = 0;
  let remote: TaskCommandStatus | undefined;
  const api = {
    async providers() { return []; },
    async run() { return { revision: 12 }; },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      posted.push(structuredClone(command));
      remote = steerApplied(command, true);
      throw new ServerError(SERVER_DOWN_MSG, true);
    },
    async taskCommandStatus() {
      statusReads += 1;
      return remote;
    },
  };
  try {
    const client = new TaskCommandClient(api, { stateRoot });
    await assert.rejects(
      client.steerForTask('task-one', intent, commandId),
      AmbiguousCommandError,
    );
    const reconciled = await new TaskCommandClient(api, { stateRoot }).steerForTask(
      'task-one', intent, commandId,
    );
    assert.equal(reconciled.result.status, 'applied');
    assert.equal(posted.length, 1, 'receipt reconciliation must never POST the steer again');
    assert.equal(statusReads, 1);
    const exactReplay = await new TaskCommandClient(api, { stateRoot }).steerForTask(
      'task-one', intent, commandId,
    );
    assert.equal(exactReplay.result.status, 'applied');
    assert.equal(posted.length, 1, 'a settled exact-ID replay must also remain GET-only');
    assert.equal(statusReads, 2);
    assert.deepEqual(posted.map((item) => item.intent.type), ['turn.steer']);
    assert.equal(loadLocalCommand(commandId, stateRoot)?.attempts, 1);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('missing or forged steer receipts stay locked without resend or queue fallback', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-steer-forged-'));
  const commandId = '4fd48b81-8aed-4c5d-a65c-ea3864b9141c';
  const intent = {
    type: 'turn.steer' as const,
    turnId: '22222222-2222-4222-8222-222222222222',
    nodeId: 'review',
    prompt: 'Check the exact boundary.',
  };
  const posted: TaskCommandEnvelope[] = [];
  let remote: TaskCommandStatus | undefined;
  const api = {
    async providers() { return []; },
    async run() { return { revision: 4 }; },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      posted.push(structuredClone(command));
      throw new ServerError(SERVER_DOWN_MSG, true);
    },
    async taskCommandStatus() { return remote; },
  };
  try {
    const client = new TaskCommandClient(api, { stateRoot });
    await assert.rejects(client.steerForTask('task-two', intent, commandId), AmbiguousCommandError);
    await assert.rejects(client.steerForTask('task-two', intent, commandId), /no receipt.*not resent/i);
    assert.equal(posted.length, 1);

    const durable = loadLocalCommand(commandId, stateRoot)!;
    remote = steerApplied(durable.envelope, true, { nodeId: 'forged-node' });
    await assert.rejects(
      client.steerForTask('task-two', intent, commandId),
      /different target or prompt/i,
    );
    assert.equal(posted.length, 1);
    assert.deepEqual(posted.map((item) => item.intent.type), ['turn.steer']);
    assert.equal(loadLocalCommand(commandId, stateRoot)?.state, 'uncertain');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('ambiguous dispatch is durable and an explicit exact-ID retry reuses actor, task revision, and envelope', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-command-outbox-'));
  const commandId = 'd8eb3e1f-6ef2-4d7e-9c4f-7ab825353d77';
  let runReads = 0;
  const dispatched: TaskCommandEnvelope[] = [];
  let failDispatch = true;
  let remoteReceipt: TaskCommandStatus | undefined;
  const api = {
    async providers() { return []; },
    async run() {
      runReads += 1;
      return { revision: 7 };
    },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      dispatched.push(structuredClone(command));
      if (failDispatch) throw new ServerError(SERVER_DOWN_MSG, true);
      const result = applied(command, true);
      remoteReceipt = result;
      return result;
    },
    async taskCommandStatus() { return remoteReceipt; },
  };

  try {
    const first = new TaskCommandClient(api, { stateRoot });
    await assert.rejects(
      first.forTask('task-one', { type: 'task.rename', title: 'Durable name' }, commandId),
      (error: unknown) => {
        assert.ok(error instanceof AmbiguousCommandError);
        assert.equal(error.commandId, commandId);
        assert.match(error.message, /will not be retried automatically/);
        return true;
      },
    );
    const uncertain = loadLocalCommand(commandId, stateRoot);
    assert.equal(uncertain?.state, 'uncertain');
    assert.equal(uncertain?.attempts, 1);
    assert.equal(uncertain?.envelope.expectedRevision, 7);

    failDispatch = false;
    const second = new TaskCommandClient(api, { stateRoot });
    assert.equal(second.actor, first.actor);
    assert.equal(loadActorIdentity(stateRoot), first.actor);
    const retried = await second.forTask(
      'task-one',
      { type: 'task.rename', title: 'Durable name' },
      commandId,
    );

    assert.equal(retried.result.replayed, true);
    assert.equal(runReads, 1, 'retry must not fetch a new revision');
    assert.deepEqual(dispatched[1], dispatched[0], 'retry must resend the exact durable envelope');
    const settled = loadLocalCommand(commandId, stateRoot);
    assert.equal(settled?.state, 'settled');
    assert.equal(settled?.attempts, 2);
    assert.equal(settled?.receipt?.status, 'applied');

    const lookup = await second.status(commandId);
    assert.equal(lookup.remoteKnown, true);
    assert.equal(lookup.remote?.status, 'applied');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('extension selection and catalog digest remain byte-for-byte durable across an uncertain retry', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-command-extension-outbox-'));
  const commandId = 'ad5573a1-b555-4e83-a265-f554459e4832';
  const intent: Extract<TaskCommandIntent, { type: 'task.start' }> = {
    type: 'task.start',
    prompt: 'literal prompt $ARGUMENTS',
    cwd: '/workspace',
    extensions: {
      explicit: [
        { extensionId: 'skill_project_review_aaaa', argsRaw: 'src && $(never-run)' },
        { extensionId: 'command_user_deploy_bbbb', argsRaw: 'prod' },
      ],
      implicit: 'deny',
      expectedCatalogDigest: 'd'.repeat(64),
    },
  };
  const dispatched: TaskCommandEnvelope[] = [];
  let fail = true;
  const api = {
    async providers() { return []; },
    async run() { return { revision: 0 }; },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      dispatched.push(structuredClone(command));
      if (fail) throw new ServerError(SERVER_DOWN_MSG, true);
      return applied(command, true);
    },
    async taskCommandStatus(): Promise<TaskCommandStatus | undefined> { return undefined; },
  };
  try {
    await assert.rejects(
      new TaskCommandClient(api, { stateRoot }).start(intent, commandId),
      AmbiguousCommandError,
    );
    const durable = loadLocalCommand(commandId, stateRoot);
    assert.equal(durable?.state, 'uncertain');
    assert.deepEqual(durable?.envelope.intent, intent);

    fail = false;
    const result = await new TaskCommandClient(api, { stateRoot }).start(intent, commandId);
    assert.equal(result.result.replayed, true);
    assert.deepEqual(dispatched[1], dispatched[0]);
    assert.deepEqual(result.envelope.intent, intent);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('a new expensive task.start is not added to the outbox when the server is already known offline', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-command-offline-'));
  const commandId = '6cc3b4be-f578-455a-9680-11b120c9ab3b';
  let dispatched = false;
  const api = {
    async providers(): Promise<unknown> { throw new ServerError(SERVER_DOWN_MSG, true); },
    async run() { return { revision: 0 }; },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      dispatched = true;
      return applied(command);
    },
    async taskCommandStatus(): Promise<TaskCommandStatus | undefined> { return undefined; },
  };

  try {
    const client = new TaskCommandClient(api, { stateRoot });
    await assert.rejects(
      client.start({ type: 'task.start', prompt: 'expensive', cwd: '/work' }, commandId),
      (error: unknown) => error instanceof ServerError && error.serverDown,
    );
    assert.equal(dispatched, false);
    assert.equal(loadLocalCommand(commandId, stateRoot), undefined);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('revision conflicts settle the receipt and expose a distinct CLI exit code', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-command-revision-'));
  const commandId = 'd04088f2-c87b-4ce8-a956-45c7c2ef9673';
  const api = {
    async providers() { return []; },
    async run() { return { revision: 5 }; },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      return {
        protocol: 'spaghedag.task-command-results',
        version: 1,
        commandId: command.commandId,
        taskId: command.taskId,
        intentType: command.intent.type,
        status: 'rejected',
        replayed: false,
        revisionBefore: 6,
        revisionAfter: 6,
        error: {
          code: 'revision_conflict',
          message: 'expected task revision 5, but current revision is 6',
        },
      };
    },
    async taskCommandStatus(): Promise<TaskCommandStatus | undefined> { return undefined; },
  };

  try {
    const client = new TaskCommandClient(api, { stateRoot });
    await assert.rejects(
      client.forTask('task-conflict', { type: 'task.pin', pinned: true }, commandId),
      (error: unknown) => {
        assert.ok(error instanceof TaskCommandRejectedError);
        assert.equal(error.exitCode, REVISION_CONFLICT_EXIT_CODE);
        return true;
      },
    );
    assert.equal(loadLocalCommand(commandId, stateRoot)?.state, 'settled');
    assert.equal(loadLocalCommand(commandId, stateRoot)?.receipt?.error?.code, 'revision_conflict');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('reference descriptors and receipt IDs remain exact in a private durable command record', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-command-references-'));
  const commandId = 'b98f8636-0b58-4fa6-aeb7-5a89f4150e93';
  const attachmentId = '96a0766e-9dbf-52ba-befd-fc0b3c6aee6e';
  const references = [
    {
      id: 'f5f2d972-0bf2-5155-a4e3-ea53aa4d57c2',
      type: 'project_file' as const,
      path: 'src/app.ts',
      label: 'src/app.ts',
    },
    {
      id: 'e4a9d3ac-c135-557c-8148-022489b42ab9',
      type: 'upload' as const,
      uploadId: attachmentId,
      label: 'diagram.png',
    },
  ];
  const api = {
    async providers() { return []; },
    async run() { return { revision: 0 }; },
    async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
      const base = applied(command);
      return {
        ...base,
        result: {
          ...(typeof base.result === 'object' && base.result !== null ? base.result : {}),
          referenceIds: references.map((item) => item.id),
        },
      };
    },
    async taskCommandStatus(): Promise<TaskCommandStatus | undefined> { return undefined; },
  };

  try {
    const client = new TaskCommandClient(api, { stateRoot });
    const executed = await client.start({
      type: 'task.start',
      prompt: 'inspect the supplied context',
      cwd: '/workspace',
      references,
    }, commandId);
    assert.equal(executed.envelope.intent.type, 'task.start');
    if (executed.envelope.intent.type !== 'task.start') throw new Error('expected task.start');
    assert.deepEqual(executed.envelope.intent.references, references);
    assert.deepEqual(
      (executed.result.result as { referenceIds?: string[] }).referenceIds,
      references.map((item) => item.id),
    );

    const path = localCommandPath(commandId, stateRoot);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const raw = readFileSync(path, 'utf8');
    const durable = JSON.parse(raw) as {
      envelope: { intent: { references: unknown } };
      receipt: { result: { referenceIds: unknown } };
    };
    assert.deepEqual(durable.envelope.intent.references, references);
    assert.deepEqual(durable.receipt.result.referenceIds, references.map((item) => item.id));
    assert.match(raw, new RegExp(attachmentId));
    assert.doesNotMatch(raw, /fake-png-payload|base64|bytes/i);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('API dispatch maps every v1 intent to its compatibility route and command status endpoint', async () => {
  const requests: Array<{ method: string; url: string; body: TaskCommandEnvelope }> = [];
  const statusId = randomUUID();
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === `/api/commands/${statusId}`) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        protocol: 'spaghedag.task-command-results',
        version: 1,
        commandId: statusId,
        taskId: 'task/one',
        intentType: 'task.stop',
        status: 'applied',
        replayed: false,
      }));
      return;
    }
    if (request.method === 'GET') {
      response.statusCode = 404;
      response.end('{}');
      return;
    }
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw) as TaskCommandEnvelope;
      requests.push({ method: request.method ?? '', url: request.url ?? '', body });
      response.statusCode = ['turn.continue', 'prompt.enqueue', 'turn.interrupt'].includes(body.intent.type)
        ? 202
        : 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(applied(body)));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  const api = new Api(`http://127.0.0.1:${address.port}`);
  const intents: TaskCommandIntent[] = [
    { type: 'task.start', prompt: 'begin', cwd: '/work' },
    { type: 'task.rename', title: 'new' },
    { type: 'task.pin', pinned: true },
    { type: 'task.archive' },
    { type: 'task.restore' },
    { type: 'task.stop' },
    { type: 'task.recover' },
    { type: 'turn.continue', nodeId: 'node/one', prompt: 'again' },
    { type: 'prompt.enqueue', nodeId: 'node/one', prompt: 'next' },
    { type: 'prompt.cancel', queueItemId: 'queue/one' },
    { type: 'queue.pause' },
    { type: 'queue.resume' },
    { type: 'turn.interrupt', turnId: 'turn/one' },
    {
      type: 'turn.steer',
      turnId: '11111111-1111-4111-8111-111111111111',
      nodeId: 'node/one',
      prompt: 'redirect now',
    },
    { type: 'approval.resolve', requestId: 'approval/one', optionId: 'allow' },
    { type: 'approval.cancel', requestId: 'approval/two' },
  ];

  try {
    for (const intent of intents) {
      const taskId = intent.type === 'task.start' ? randomUUID() : 'task/one';
      const envelope: TaskCommandEnvelope = {
        protocol: 'spaghedag.task-commands',
        version: 1,
        commandId: randomUUID(),
        taskId,
        expectedRevision: intent.type === 'task.start' ? 0 : 3,
        actor: `cli:${randomUUID()}`,
        intent,
      };
      assert.equal((await api.dispatchTaskCommand(envelope)).status, 'applied');
    }
    assert.equal((await api.taskCommandStatus(statusId))?.status, 'applied');
    assert.equal(await api.taskCommandStatus(randomUUID()), undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.deepEqual(
    requests.map(({ method, url }) => [method, url]),
    [
      ['POST', '/api/runs'],
      ['PATCH', '/api/runs/task%2Fone'],
      ['PATCH', '/api/runs/task%2Fone'],
      ['PATCH', '/api/runs/task%2Fone'],
      ['PATCH', '/api/runs/task%2Fone'],
      ['POST', '/api/runs/task%2Fone/stop'],
      ['POST', '/api/runs/task%2Fone/recover'],
      ['POST', '/api/runs/task%2Fone/nodes/node%2Fone/turns'],
      ['POST', '/api/runs/task%2Fone/prompts'],
      ['POST', '/api/runs/task%2Fone/prompts/queue%2Fone/cancel'],
      ['POST', '/api/runs/task%2Fone/queue/pause'],
      ['POST', '/api/runs/task%2Fone/queue/resume'],
      ['POST', '/api/runs/task%2Fone/turns/turn%2Fone/interrupt'],
      ['POST', '/api/runs/task%2Fone/turns/11111111-1111-4111-8111-111111111111/steer'],
      ['POST', '/api/approvals/approval%2Fone/resolve'],
      ['POST', '/api/approvals/approval%2Ftwo/cancel'],
    ],
  );
  assert.ok(requests.every((item) => item.body.protocol === 'spaghedag.task-commands'));
});
