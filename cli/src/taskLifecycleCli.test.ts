import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { TaskCommandEnvelope, TaskGoalRecord } from './types.js';

interface CliResult { code: number | null; stdout: string; stderr: string }

async function runCli(args: string[], server: string, stateRoot: string): Promise<CliResult> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), ...args], {
    env: { ...process.env, SPAGHEDAG_SERVER: server, XDG_CONFIG_HOME: stateRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close') as [number | null];
  return { code, stdout, stderr };
}

function goal(goalId = 'goal-one', taskId = 'task-one'): TaskGoalRecord {
  return {
    goalId, taskId, objective: 'Ship lifecycle V1-1', state: 'active',
    budget: {},
    usage: {
      turns: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0,
      inputTokensKnown: false, outputTokensKnown: false, elapsedKnown: false,
    },
    verification: { required: false, criteria: [], status: 'pending', evidenceIds: [] },
    evidenceCount: 0, createdByCommandId: 'command-created', createdAt: 1, updatedAt: 1,
  };
}

function contextDetail(revisionId = 'context-one') {
  const text = revisionId === 'context-one' ? '' : 'Keep exact durable lifecycle state.';
  return {
    contextRevisionId: revisionId,
    taskId: 'task-one',
    ordinal: revisionId === 'context-one' ? 1 : 2,
    ...(revisionId === 'context-one' ? {} : { parentContextRevisionId: 'context-one' }),
    kind: revisionId === 'context-one' ? 'initial' : 'manual_compaction',
    dispatchMode: revisionId === 'context-one' ? 'native' : 'fresh_replay',
    source: { fromSeq: 0, toSeq: 44, eventCount: 44, sha256: 'a'.repeat(64) },
    summary: { text, sha256: 'b'.repeat(64), bytes: Buffer.byteLength(text), origin: 'operator' },
    retained: { referenceDigest: 'c'.repeat(64) },
    estimate: { beforeTokens: 2_000, afterTokens: 300, method: 'bytes_div_4' },
    verification: {
      status: 'structurally_verified', sourceHashVerified: true, summaryHashVerified: true,
      semanticStatus: 'unverified', verifiedAt: 2,
    },
    createdAt: 2,
  };
}

test('headless lifecycle commands use exact preflight revisions, routes, identities, and stdout discipline', async () => {
  const requests: Array<{ method: string; url: string; command?: TaskCommandEnvelope }> = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const command = body ? JSON.parse(body) as TaskCommandEnvelope : undefined;
      requests.push({ method: request.method ?? '', url: request.url ?? '', ...(command ? { command } : {}) });
      response.setHeader('content-type', 'application/json');
      const sendReceipt = (result: unknown) => response.end(JSON.stringify({
        protocol: 'spaghedag.task-command-results', version: 1,
        commandId: command!.commandId, taskId: command!.taskId, intentType: command!.intent.type,
        status: 'applied', replayed: false,
        revisionBefore: command!.expectedRevision, revisionAfter: command!.expectedRevision + 1,
        result,
      }));

      if (request.method === 'GET' && request.url === '/api/runs/task-one/goals') {
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-goals', version: 1, taskId: 'task-one', taskRevision: 20,
          activeGoalId: 'goal-one', goals: [goal()], updatedAt: 1,
        }));
      } else if (request.method === 'GET' && request.url === '/api/runs/task-one/goals/goal-one') {
        response.end(JSON.stringify({
          ...goal(),
          evidenceCount: 1,
          evidence: [{
            evidenceId: 'evidence-parent-event',
            goalId: 'goal-one',
            taskId: 'task-one',
            sourceTaskId: 'task-parent',
            kind: 'event',
            summary: 'Parent verification event',
            outcome: 'supports',
            eventSeq: 17,
            createdByCommandId: 'command-parent-evidence',
            createdAt: 2,
          }],
        }));
      } else if (request.method === 'POST' && request.url === '/api/runs/task-one/goals') {
        const intent = command!.intent as Extract<TaskCommandEnvelope['intent'], { type: 'goal.set' }>;
        sendReceipt({
          ...goal(intent.goalId), objective: intent.objective, budget: intent.budget,
          verification: { ...intent.verification, status: 'pending', evidenceIds: [] },
          createdByCommandId: command!.commandId,
        });
      } else if (request.method === 'POST' && request.url === '/api/runs/task-one/goals/goal-one') {
        const intent = command!.intent as Extract<TaskCommandEnvelope['intent'], { type: 'goal.update' }>;
        const evidence = intent.evidence ? [{
          ...intent.evidence, goalId: 'goal-one', taskId: 'task-one',
          createdByCommandId: command!.commandId, createdAt: 2,
        }] : [];
        sendReceipt({
          ...goal(),
          ...(intent.state ? { state: intent.state } : {}),
          ...(intent.budget ? { budget: intent.budget.limits } : {}),
          ...(intent.verification ? {
            verification: { required: false, criteria: [], ...intent.verification, updatedAt: 2 },
          } : {}),
          evidenceCount: evidence.length,
          evidence,
        });
      } else if (request.method === 'GET' && request.url === '/api/runs/task-one/lineage') {
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-lineage', version: 1, taskId: 'task-one',
          taskRevision: 21, headSeq: 44, children: [], inheritedGoalIds: [],
          frozen: {
            configDigest: 'a'.repeat(64), referenceDigest: 'b'.repeat(64),
            contextRevisionId: 'context-one',
          },
          eligibleBoundary: { baseTurnId: 'turn-latest', baseEventSeq: 43, headSeq: 44 },
          eligibility: { canFork: true },
          capabilities: { isolatedGitWorktree: true, sharedWritable: false },
        }));
      } else if (request.method === 'POST' && request.url === '/api/runs/task-one/forks') {
        const intent = command!.intent as Extract<TaskCommandEnvelope['intent'], { type: 'task.fork' }>;
        sendReceipt({
          parentTaskId: 'task-one', childTaskId: intent.childTaskId, childProjectId: 'project-child',
          baseTurnId: intent.baseTurnId, baseEventSeq: 43, parentRevisionAfter: 22, childRevision: 0,
          isolation: 'isolated_git_worktree',
          worktree: { path: '/worktrees/child', headOid: 'head-oid', branch: null },
          contextRevisionId: 'context-child', goalInheritance: intent.goalInheritance,
          inheritedGoalIds: [], configDigest: 'a'.repeat(64), referenceDigest: 'b'.repeat(64),
        });
      } else if (request.method === 'GET' && request.url === '/api/runs/task-one/context') {
        const detail = contextDetail();
        const { text: _text, ...summary } = detail.summary;
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-context', version: 1, taskId: 'task-one', taskRevision: 22,
          activeContextRevisionId: 'context-one',
          revisions: [{ ...detail, summary, active: true }],
          eligibility: { canCompact: true, headSeq: 44, requiredQueueMode: 'paused' },
          capabilities: {
            manualCompaction: true, automaticCompaction: false, deletesTranscript: false,
            providerContextReduction: 'fresh_session_replay', combinedRewind: false,
          },
          updatedAt: 3,
        }));
      } else if (request.method === 'GET' && request.url === '/api/runs/task-one/context/revisions/context-one') {
        response.end(JSON.stringify(contextDetail()));
      } else if (request.method === 'POST' && request.url === '/api/runs/task-one/context/compact') {
        const intent = command!.intent as Extract<TaskCommandEnvelope['intent'], { type: 'context.compact' }>;
        sendReceipt({
          ...contextDetail(intent.contextRevisionId),
          summary: {
            ...contextDetail(intent.contextRevisionId).summary,
            text: intent.summary,
            bytes: Buffer.byteLength(intent.summary),
          },
          createdByCommandId: command!.commandId,
        });
      } else {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: 'not found' }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-lifecycle-cli-'));

  try {
    const inheritedJson = await runCli([
      'task', 'goal', 'show', 'task-one', 'goal-one', '--json',
    ], serverUrl, stateRoot);
    assert.equal(inheritedJson.code, 0, inheritedJson.stderr);
    assert.equal(inheritedJson.stderr, '');
    assert.equal(
      JSON.parse(inheritedJson.stdout).evidence[0].sourceTaskId,
      'task-parent',
    );
    const inheritedHuman = await runCli([
      'task', 'goal', 'show', 'task-one', 'goal-one',
    ], serverUrl, stateRoot);
    assert.equal(inheritedHuman.code, 0, inheritedHuman.stderr);
    assert.match(inheritedHuman.stdout, /inherited from task task-parent · event 17/);

    const goalSetId = '11111111-1111-4111-8111-111111111111';
    const set = await runCli([
      'task', 'goal', 'set', 'task-one', 'Ship', 'V1-1',
      '--verification', 'required', '--criterion', 'tests pass', '--max-turns', '5',
      '--command-id', goalSetId, '--json',
    ], serverUrl, stateRoot);
    assert.equal(set.code, 0, set.stderr);
    assert.equal(set.stderr, '');
    const created = JSON.parse(set.stdout) as TaskGoalRecord;
    assert.equal(created.objective, 'Ship V1-1');
    const setCommand = requests.find((item) => item.url === '/api/runs/task-one/goals' && item.method === 'POST')!.command!;
    assert.equal(setCommand.expectedRevision, 20);
    assert.deepEqual(setCommand.intent, {
      type: 'goal.set', goalId: created.goalId, objective: 'Ship V1-1',
      budget: { maxTurns: 5 }, verification: { required: true, criteria: ['tests pass'] },
    });

    const evidenceId = '22222222-2222-4222-8222-222222222222';
    const evidence = await runCli([
      'task', 'goal', 'evidence', 'task-one', 'goal-one', 'test', 'supports', 'suite', 'passed',
      '--evidence-id', evidenceId, '--command-id', '33333333-3333-4333-8333-333333333333', '--json',
    ], serverUrl, stateRoot);
    assert.equal(evidence.code, 0, evidence.stderr);
    const evidenceCommand = requests.find((item) => item.command?.commandId === '33333333-3333-4333-8333-333333333333')!.command!;
    assert.equal(evidenceCommand.expectedRevision, 20);
    assert.deepEqual((evidenceCommand.intent as any).evidence, {
      evidenceId, kind: 'test', summary: 'suite passed', outcome: 'supports',
    });

    const lineage = await runCli(['task', 'lineage', 'task-one'], serverUrl, stateRoot);
    assert.equal(lineage.code, 0, lineage.stderr);
    assert.match(lineage.stdout, /revision 21 · head 44 · fork eligible/);

    const fork = await runCli([
      'task', 'fork', 'task-one', '--at-turn', 'turn-latest', '--workspace', 'git-worktree',
      '--goals', 'all', '--command-id', '44444444-4444-4444-8444-444444444444',
    ], serverUrl, stateRoot);
    assert.equal(fork.code, 0, fork.stderr);
    assert.equal(fork.stdout, '');
    assert.match(fork.stderr, /forked child task.*conversation checkpoint \(not rollback\).*isolated Git worktree/);
    assert.match(fork.stderr, /excluded queued prompts, active turn, provider sessions/);
    const forkCommand = requests.find((item) => item.command?.commandId === '44444444-4444-4444-8444-444444444444')!.command!;
    assert.equal(forkCommand.expectedRevision, 21);
    assert.deepEqual({
      type: forkCommand.intent.type,
      baseTurnId: (forkCommand.intent as any).baseTurnId,
      expectedHeadSeq: (forkCommand.intent as any).expectedHeadSeq,
      goalInheritance: (forkCommand.intent as any).goalInheritance,
      isolation: (forkCommand.intent as any).isolation,
    }, {
      type: 'task.fork', baseTurnId: 'turn-latest', expectedHeadSeq: 44,
      goalInheritance: 'all', isolation: 'isolated_git_worktree',
    });

    const context = await runCli(['task', 'context', 'task-one', '--revision', 'context-one'], serverUrl, stateRoot);
    assert.equal(context.code, 0, context.stderr);
    assert.match(context.stdout, /verification structurally_verified/);
    assert.match(context.stdout, /transcript retained/);

    const compact = await runCli([
      'task', 'compact', 'task-one', 'Keep', 'the', 'exact', 'boundary',
      '--reason', 'manual operator compaction', '--summary-source-event', '44',
      '--command-id', '55555555-5555-4555-8555-555555555555', '--json',
    ], serverUrl, stateRoot);
    assert.equal(compact.code, 0, compact.stderr);
    assert.equal(compact.stderr, '');
    const compacted = JSON.parse(compact.stdout) as { contextRevisionId: string; summary: { text: string } };
    assert.equal(compacted.summary.text, 'Keep the exact boundary');
    const compactCommand = requests.find((item) => item.command?.commandId === '55555555-5555-4555-8555-555555555555')!.command!;
    assert.equal(compactCommand.expectedRevision, 22);
    assert.deepEqual({
      type: compactCommand.intent.type,
      contextRevisionId: (compactCommand.intent as any).contextRevisionId,
      baseContextRevisionId: (compactCommand.intent as any).baseContextRevisionId,
      expectedHeadSeq: (compactCommand.intent as any).expectedHeadSeq,
      summary: (compactCommand.intent as any).summary,
      reason: (compactCommand.intent as any).reason,
      summarySourceEventSeq: (compactCommand.intent as any).summarySourceEventSeq,
    }, {
      type: 'context.compact', contextRevisionId: compacted.contextRevisionId,
      baseContextRevisionId: 'context-one', expectedHeadSeq: 44,
      summary: 'Keep the exact boundary', reason: 'manual operator compaction',
      summarySourceEventSeq: 44,
    });
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('headless fork and compact fail closed at stale or ineligible boundaries before mutation', async () => {
  let writes = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method !== 'GET') {
      writes += 1;
      response.statusCode = 500;
      response.end('{}');
      return;
    }
    if (request.url === '/api/runs/task-one/lineage') {
      response.end(JSON.stringify({
        protocol: 'spaghedag.task-lineage', version: 1, taskId: 'task-one',
        taskRevision: 4, headSeq: 8, children: [], inheritedGoalIds: [],
        frozen: { configDigest: 'a', referenceDigest: 'b', contextRevisionId: 'context-one' },
        eligibleBoundary: { baseTurnId: 'turn-new', baseEventSeq: 7, headSeq: 8 },
        eligibility: { canFork: true },
        capabilities: { isolatedGitWorktree: true, sharedWritable: false },
      }));
    } else if (request.url === '/api/runs/task-one/context') {
      const detail = contextDetail();
      const { text: _text, ...summary } = detail.summary;
      response.end(JSON.stringify({
        protocol: 'spaghedag.task-context', version: 1, taskId: 'task-one', taskRevision: 5,
        activeContextRevisionId: 'context-one', revisions: [{ ...detail, summary, active: true }],
        eligibility: { canCompact: false, reason: 'queue_not_paused', headSeq: 8, requiredQueueMode: 'paused' },
        capabilities: {
          manualCompaction: true, automaticCompaction: false, deletesTranscript: false,
          providerContextReduction: 'fresh_session_replay', combinedRewind: false,
        }, updatedAt: 1,
      }));
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-lifecycle-refuse-'));
  const serverUrl = `http://127.0.0.1:${address.port}`;
  try {
    const stale = await runCli(['task', 'fork', 'task-one', '--at-turn', 'turn-old'], serverUrl, stateRoot);
    assert.notEqual(stale.code, 0);
    assert.match(stale.stderr, /not the exact latest completed boundary turn-new/);
    const blocked = await runCli(['task', 'compact', 'task-one', 'summary'], serverUrl, stateRoot);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /task cannot compact context: queue_not_paused/);
    assert.equal(writes, 0);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('headless goal evidence enforces kind-specific provenance before any server request', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.statusCode = 500;
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-evidence-refuse-'));
  const serverUrl = `http://127.0.0.1:${address.port}`;
  try {
    const missingEventSeq = await runCli([
      'task', 'goal', 'evidence', 'task-one', 'goal-one', 'event', 'supports', 'matched output',
    ], serverUrl, stateRoot);
    assert.notEqual(missingEventSeq.code, 0);
    assert.match(missingEventSeq.stderr, /event evidence requires --event-seq/);

    const missingArtifactId = await runCli([
      'task', 'goal', 'evidence', 'task-one', 'goal-one', 'artifact', 'supports', 'build output',
    ], serverUrl, stateRoot);
    assert.notEqual(missingArtifactId.code, 0);
    assert.match(missingArtifactId.stderr, /artifact evidence requires --artifact-id/);

    const forbiddenTestProvenance = await runCli([
      'task', 'goal', 'evidence', 'task-one', 'goal-one', 'test', 'supports', 'suite passed',
      '--event-seq', '4',
    ], serverUrl, stateRoot);
    assert.notEqual(forbiddenTestProvenance.code, 0);
    assert.match(forbiddenTestProvenance.stderr, /test and operator-note evidence forbid/);

    const forbiddenSourceTask = await runCli([
      'task', 'goal', 'evidence', 'task-one', 'goal-one', 'event', 'supports', 'matched output',
      '--event-seq', '4', '--source-task-id', 'task-parent',
    ], serverUrl, stateRoot);
    assert.notEqual(forbiddenSourceTask.code, 0);
    assert.match(forbiddenSourceTask.stderr, /Unknown option.*source-task-id/i);
    assert.equal(requests, 0);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
