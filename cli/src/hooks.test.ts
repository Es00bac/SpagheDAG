import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Api } from './api.js';
import {
  formatHookLifecycleEventHuman,
  formatTaskHookActivationDetailHuman,
  parseHookLifecycleEvent,
  parseTaskHookActivationDetail,
  parseTaskHookActivationList,
  parseTaskHookPlan,
} from './hooks.js';

const TASK_ID = 'task/one';
const PLUGIN_ID = '11111111-1111-4111-8111-111111111111';
const REVISION_ID = `plugrev_${'1'.repeat(64)}`;
const HOOK_ID = `hook_${'2'.repeat(64)}`;
const ACTIVATION_ID = 'activation-one';
const COVERAGE_PATHS = [
  'provider_session', 'provider_prompt', 'provider_stop', 'host_fs_read', 'host_fs_write',
  'host_terminal_create', 'host_terminal_output', 'host_terminal_wait', 'host_terminal_kill',
  'host_terminal_release', 'provider_permission_request', 'host_permission_request', 'managed_mcp',
  'provider_native_tool', 'host_compaction', 'host_subagent',
] as const;

function plan(): Record<string, unknown> {
  return {
    protocol: 'spaghedag.task-hooks',
    version: 1,
    frozen: true,
    taskId: TASK_ID,
    sourcePluginDigest: '3'.repeat(64),
    hookPlanDigest: '4'.repeat(64),
    reducerVersion: 'spaghedag.hook-reducer/1',
    entries: [{
      frozenOrder: 0,
      pluginId: PLUGIN_ID,
      revisionId: REVISION_ID,
      bundleSha256: '5'.repeat(64),
      hookId: HOOK_ID,
      hookDefinitionDigest: '6'.repeat(64),
      trustDigest: '7'.repeat(64),
      event: 'UserPromptSubmit',
      matcher: { grammar: 'exact-or-star-v1' },
      required: true,
      trust: 'trusted',
      executor: {
        kind: 'bundle_argv',
        label: 'hooks/check.js',
        executableSha256: '8'.repeat(64),
        identityDigest: '9'.repeat(64),
        explicitShellTrustRequired: false,
      },
      environmentReferenceNames: ['HOOK_TOKEN'],
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
      // A hook that cannot add context is a valid, useful deny/observe hook.
      maxContextBytes: 0,
      support: 'ready',
    }],
    coverage: COVERAGE_PATHS.map((path) => ({
      path,
      coverage: path === 'provider_prompt' ? 'host_exact' : 'observed_only',
      controls: path === 'provider_prompt' ? ['observe', 'add_context', 'deny', 'replace_input'] : ['observe'],
      contextDelivery: path === 'provider_prompt' ? 'current_prompt' : 'evidence_only',
      reason: `coverage for ${path}`,
    })),
    limits: {
      maxEntries: 32,
      maxActivationsPerTurn: 64,
      maxConcurrentRuns: 4,
      maxInputBytes: 65_536,
      maxOutputBytes: 65_536,
      maxContextBytes: 65_536,
      maxStopContinuationsPerActivation: 1,
      maxListItems: 100,
    },
    capabilities: {
      execution: 'trusted_portable_v1',
      coverage: 'per_activation_path',
      crashRecovery: 'no_replay_after_dispatch',
      automation: 'disabled_for_unattended',
      agentProfiles: 'unsupported',
      hotReload: false,
      requiredObservationHooks: 'invalid',
      operatorResolution: 'task_stop_only',
    },
  };
}

function decision(reason = 'no runnable hooks; deterministic empty reduction'): Record<string, unknown> {
  return {
    reducerVersion: 'spaghedag.hook-reducer/1',
    outcome: 'observed',
    permission: 'not_applicable',
    contextCount: 0,
    contextBytes: 0,
    continuationConsumed: false,
    originalInputSha256: 'a'.repeat(64),
    effectiveInputSha256: 'a'.repeat(64),
    requiredFailure: false,
    reason,
  };
}

function activation(seq = 7): Record<string, unknown> {
  return {
    seq,
    activationId: `${ACTIVATION_ID}-${seq}`,
    taskId: TASK_ID,
    event: 'UserPromptSubmit',
    subjectId: `subject-${seq}`,
    subjectSha256: 'b'.repeat(64),
    turnId: 'turn-one',
    nodeId: 'agent',
    status: 'settled',
    coverage: {
      path: 'provider_prompt',
      coverage: 'host_exact',
      controls: ['observe', 'add_context', 'deny', 'replace_input'],
      contextDelivery: 'current_prompt',
      reason: 'host owns the prompt boundary',
    },
    sourcePluginDigest: '3'.repeat(64),
    hookPlanDigest: '4'.repeat(64),
    reducerVersion: 'spaghedag.hook-reducer/1',
    cohortSize: 0,
    requiredCount: 0,
    decision: decision(),
    reason: 'settled without dispatch',
    preparedAt: 1_000,
    // Direct empty/all-skipped reduction has no startedAt by contract.
    settledAt: 1_001,
  };
}

function detail(): Record<string, unknown> {
  return {
    protocol: 'spaghedag.task-hook-activation',
    version: 1,
    taskId: TASK_ID,
    activation: activation(),
    runs: [],
  };
}

function lifecycleDecision(reason = 'cohort reduced'): Record<string, unknown> {
  return {
    type: 'hook-decision',
    activationId: `${ACTIVATION_ID}-7`,
    event: 'UserPromptSubmit',
    subjectId: 'subject-7',
    subjectSha256: 'b'.repeat(64),
    ...decision(reason),
    ts: 1_001,
  };
}

async function runCli(server: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), ...args], {
    env: { ...process.env, SPAGHEDAG_SERVER: server },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

test('hook plan requires the exact V1 coverage domain and accepts a zero-context ready hook', () => {
  const parsed = parseTaskHookPlan(plan(), TASK_ID);
  assert.equal(parsed.frozen, true);
  assert.equal(parsed.entries[0]?.maxContextBytes, 0);
  assert.equal(parsed.coverage.length, COVERAGE_PATHS.length);

  const missing = structuredClone(plan()) as Record<string, any>;
  missing.coverage.pop();
  assert.throws(() => parseTaskHookPlan(missing), /every V1 path exactly once/);

  const duplicate = structuredClone(plan()) as Record<string, any>;
  duplicate.coverage[15] = { ...duplicate.coverage[0] };
  assert.throws(() => parseTaskHookPlan(duplicate), /coverage paths contains duplicates/);
});

test('required observation-only hook events fail closed even when advertised as ready', () => {
  for (const event of [
    'SessionEnd', 'PostToolUseFailure', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop',
  ]) {
    const fixture = structuredClone(plan()) as Record<string, any>;
    fixture.entries[0].event = event;
    assert.throws(() => parseTaskHookPlan(fixture), /required observation-only hook is invalid/, event);
  }
});

test('terminal activation requires decision evidence and exact unpaginated cohort rows', () => {
  const parsed = parseTaskHookActivationDetail(detail(), TASK_ID, `${ACTIVATION_ID}-7`);
  assert.equal(parsed.activation.status, 'settled');
  assert.equal(parsed.activation.startedAt, undefined);
  assert.equal(parsed.activation.settledAt, 1_001);
  assert.deepEqual(parsed.runs, []);

  const terminalWithoutDecision = structuredClone(detail()) as Record<string, any>;
  delete terminalWithoutDecision.activation.decision;
  assert.throws(() => parseTaskHookActivationDetail(terminalWithoutDecision), /terminal status\/decision evidence is inconsistent/);

  const runningWithDecision = structuredClone(detail()) as Record<string, any>;
  runningWithDecision.activation.status = 'running';
  runningWithDecision.activation.startedAt = 1_001;
  delete runningWithDecision.activation.settledAt;
  assert.throws(() => parseTaskHookActivationDetail(runningWithDecision), /terminal status\/decision evidence is inconsistent/);

  const missingRun = structuredClone(detail()) as Record<string, any>;
  missingRun.activation.cohortSize = 1;
  assert.throws(() => parseTaskHookActivationDetail(missingRun), /run count differs from its cohort/);

  const preflightFailure = structuredClone(detail()) as Record<string, any>;
  preflightFailure.activation.status = 'needs_operator';
  preflightFailure.activation.cohortSize = 1;
  preflightFailure.activation.requiredCount = 1;
  preflightFailure.activation.resolution = 'task_stop_only';
  preflightFailure.activation.decision.outcome = 'needs_operator';
  preflightFailure.activation.decision.requiredFailure = true;
  preflightFailure.runs = [{
    runId: 'hookrun-preflight',
    activationId: `${ACTIVATION_ID}-7`,
    frozenOrder: 0,
    pluginId: PLUGIN_ID,
    revisionId: REVISION_ID,
    hookId: HOOK_ID,
    hookDefinitionDigest: '6'.repeat(64),
    executorIdentityDigest: '9'.repeat(64),
    trust: 'trusted',
    required: true,
    status: 'failed',
    inputSha256: 'c'.repeat(64),
    inputBytes: 128,
    reason: 'hook_environment_reference_missing',
    preparedAt: 1_000,
    // Preflight failed before subprocess dispatch, so dispatchedAt is absent.
    settledAt: 1_001,
  }];
  const failed = parseTaskHookActivationDetail(preflightFailure);
  assert.equal(failed.activation.startedAt, undefined);
  assert.equal(failed.runs[0]?.dispatchedAt, undefined);
  assert.equal(failed.runs[0]?.status, 'failed');
});

test('hook-decision events parse valid evidence, reject unknown fields, and render hostile text safely', () => {
  const valid = lifecycleDecision('line one\nline two\u001b[31m');
  const parsed = parseHookLifecycleEvent(valid);
  assert.equal(parsed.type, 'hook-decision');
  assert.equal(parsed.outcome, 'observed');

  assert.throws(
    () => parseHookLifecycleEvent({ ...valid, rawOutput: 'must never appear' }),
    /unsupported field rawOutput/,
  );

  const rendered = formatHookLifecycleEventHuman(valid).join('\n');
  assert.match(rendered, /line one\\nline two\\u001b\[31m/);
  assert.doesNotMatch(rendered, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);

  const detailFixture = detail() as Record<string, any>;
  detailFixture.activation.reason = 'forged\nstatus\u001b[2J';
  const detailText = formatTaskHookActivationDetailHuman(parseTaskHookActivationDetail(detailFixture));
  assert.match(detailText, /forged\\nstatus\\u001b\[2J/);
  assert.doesNotMatch(detailText, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
});

test('activation pages enforce strict directional ordering', () => {
  const descending = {
    protocol: 'spaghedag.task-hook-activations', version: 1, taskId: TASK_ID, order: 'desc',
    items: [activation(9), activation(7)], previousSeq: 6, nextSeq: 10, limits: { maxItems: 100 },
  };
  assert.deepEqual(parseTaskHookActivationList(descending).items.map((item) => item.seq), [9, 7]);
  assert.throws(
    () => parseTaskHookActivationList({ ...descending, items: [...descending.items].reverse() }),
    /not strictly desc/,
  );
  assert.deepEqual(
    parseTaskHookActivationList({ ...descending, order: 'asc', items: [...descending.items].reverse() })
      .items.map((item) => item.seq),
    [7, 9],
  );
});

test('hook activation API encodes identities, enforces cursor exclusivity, and binds page direction', async () => {
  const requested: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    requested.push(url);
    const isAfter = url.includes('afterSeq=7');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      protocol: 'spaghedag.task-hook-activations',
      version: 1,
      taskId: TASK_ID,
      order: isAfter ? 'asc' : 'desc',
      items: [],
      limits: { maxItems: 100 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const api = new Api(`http://127.0.0.1:${address.port}`);
  try {
    assert.equal((await api.taskHookActivations(TASK_ID, { limit: 3 })).order, 'desc');
    assert.equal((await api.taskHookActivations(TASK_ID, { beforeSeq: 8, limit: 2 })).order, 'desc');
    assert.equal((await api.taskHookActivations(TASK_ID, { afterSeq: 7, limit: 2 })).order, 'asc');
    await assert.rejects(
      () => api.taskHookActivations(TASK_ID, { beforeSeq: 8, afterSeq: 7 }),
      /cannot use beforeSeq and afterSeq together/,
    );
    await assert.rejects(() => api.taskHookActivations(TASK_ID, { beforeSeq: 0 }), /positive safe integer/);
    await assert.rejects(() => api.taskHookActivations(TASK_ID, { limit: 101 }), /1 through 100/);
    assert.deepEqual(requested, [
      '/api/runs/task%2Fone/hooks/activations?limit=3',
      '/api/runs/task%2Fone/hooks/activations?beforeSeq=8&limit=2',
      '/api/runs/task%2Fone/hooks/activations?afterSeq=7&limit=2',
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('headless hook inspection commands preserve JSON resources and use only exact GET routes', async () => {
  const requested: string[] = [];
  const view = {
    protocol: 'spaghedag.task-hooks', version: 1, taskId: TASK_ID, frozen: true,
    plan: plan(),
    activationCounts: { total: 1, prepared: 0, running: 0, settled: 1, needsOperator: 0 },
    latestSeq: 7,
  };
  const list = {
    protocol: 'spaghedag.task-hook-activations', version: 1, taskId: TASK_ID,
    order: 'asc', items: [activation()], limits: { maxItems: 100 },
  };
  const resource = detail();
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    requested.push(`${request.method} ${url}`);
    response.setHeader('content-type', 'application/json');
    if (url.includes('/hooks/activations/')) response.end(JSON.stringify(resource));
    else if (url.includes('/hooks/activations?')) response.end(JSON.stringify(list));
    else response.end(JSON.stringify(view));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const planResult = await runCli(base, ['task', 'hooks', TASK_ID]);
    assert.equal(planResult.code, 0, planResult.stderr);
    assert.equal(planResult.stderr, '');
    assert.match(planResult.stdout, /FROZEN task hooks/);
    assert.match(planResult.stdout, /private decision bodies are not exposed; typed reduction evidence is/);

    const listResult = await runCli(base, [
      'task', 'hooks', 'list', TASK_ID, '--after-seq', '6', '--limit', '2', '--json',
    ]);
    assert.equal(listResult.code, 0, listResult.stderr);
    assert.equal(listResult.stderr, '');
    assert.deepEqual(JSON.parse(listResult.stdout), parseTaskHookActivationList(list, TASK_ID));

    const detailResult = await runCli(base, [
      'task', 'hooks', 'detail', TASK_ID, `${ACTIVATION_ID}-7`, '--json',
    ]);
    assert.equal(detailResult.code, 0, detailResult.stderr);
    assert.equal(detailResult.stderr, '');
    assert.deepEqual(JSON.parse(detailResult.stdout), parseTaskHookActivationDetail(resource, TASK_ID, `${ACTIVATION_ID}-7`));

    assert.deepEqual(requested, [
      'GET /api/runs/task%2Fone/hooks',
      'GET /api/runs/task%2Fone/hooks/activations?afterSeq=6&limit=2',
      'GET /api/runs/task%2Fone/hooks/activations/activation-one-7',
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
