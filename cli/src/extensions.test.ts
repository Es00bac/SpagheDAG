import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Api } from './api.js';
import {
  EXTENSION_COLOR,
  ExtensionProtocolError,
  MAX_TUI_EXTENSION_ROWS,
  extensionRequests,
  formatExtensionCatalogHuman,
  formatExtensionDetailHuman,
  formatTuiExtensionCatalog,
  formatTuiExtensionDetail,
  parseExtensionCatalog,
  parseExtensionDetail,
  resolveExtensionSelector,
  selectionFromRequests,
  stageExtension,
} from './extensions.js';
import type {
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionDetail,
} from './types.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function entry(overrides: Partial<ExtensionCatalogEntry> = {}): ExtensionCatalogEntry {
  return {
    id: 'skill_project_review_aaaaaaaa',
    kind: 'skill',
    name: 'review',
    aliases: ['review-code'],
    scope: 'project',
    sourceFormat: 'spaghedag-skill-v1',
    sourceId: 'project:.spaghedag/skills/review/SKILL.md',
    displayPath: '.spaghedag/skills/review/SKILL.md',
    appliesTo: '.',
    description: 'Review a patch and report concrete findings.',
    whenToUse: 'After a meaningful code change.',
    enabled: true,
    valid: true,
    trust: 'trusted',
    support: 'fully-supported',
    userInvocable: true,
    modelInvocable: true,
    argumentDialect: 'spaghedag-v1',
    argumentHint: '<focus>',
    metadata: {},
    extensions: {},
    entrySha256: SHA_A,
    bodySha256: SHA_B,
    bundleSha256: SHA_C,
    entryBytes: 512,
    bodyBytes: 256,
    resources: [],
    warnings: [],
    ...overrides,
  };
}

function catalog(overrides: Partial<ExtensionCatalog> = {}): ExtensionCatalog {
  const review = entry();
  const deploy = entry({
    id: 'command_user_deploy_bbbbbbbb',
    kind: 'command',
    name: 'deploy',
    aliases: ['ship'],
    scope: 'user',
    sourceFormat: 'kimi-command-v1',
    sourceId: 'user:.kimi/commands/deploy.md',
    displayPath: '~/.kimi/commands/deploy.md',
    appliesTo: '*',
    description: 'Prepare a deployment checklist.',
    trust: 'untrusted',
    support: 'degraded',
    modelInvocable: false,
    argumentDialect: 'arguments-only',
    warnings: [{
      code: 'DYNAMIC_SHELL_INERT',
      severity: 'warning',
      message: 'Dynamic shell expansion is not performed during activation.',
      extensionId: 'command_user_deploy_bbbbbbbb',
    }],
    resources: [{
      id: 'resource-script',
      path: 'scripts/deploy.sh',
      kind: 'script',
      sha256: SHA_A,
      bytes: 99,
      mediaType: 'text/x-shellscript',
      binary: false,
      executable: true,
      delivery: 'blocked',
      omittedReason: 'Script bytes are withheld from frozen extension delivery.',
    }],
  });
  delete deploy.argumentHint;
  return {
    protocol: 'spaghedag.extensions',
    version: 1,
    view: 'catalog',
    frozen: false,
    capturedAt: Date.UTC(2026, 7, 21, 12, 34, 56),
    digest: 'd'.repeat(64),
    workspaceLabel: 'Example workspace',
    entries: [review, deploy],
    aliases: [
      { alias: 'review', status: 'unique', extensionIds: [review.id], reason: 'one match' },
      { alias: 'ship', status: 'unique', extensionIds: [deploy.id], reason: 'one match' },
    ],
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
    ...overrides,
  };
}

function detail(overrides: Partial<ExtensionDetail> = {}): ExtensionDetail {
  const selected = catalog().entries[1]!;
  return {
    protocol: 'spaghedag.extensions',
    version: 1,
    view: 'detail',
    taskId: 'task/one',
    frozen: true,
    entry: selected,
    entryText: '# Deploy\n\nUse $ARGUMENTS as inert input.',
    resources: [{
      manifest: selected.resources[0]!,
      blockedReason: 'Executable bytes are withheld and are never auto-run during activation.',
    }],
    ...overrides,
  };
}

test('strict extension parsers preserve the complete v1 catalog/detail and reject drift', () => {
  const value = catalog();
  assert.deepEqual(parseExtensionCatalog(structuredClone(value)), value);
  assert.deepEqual(parseExtensionDetail(structuredClone(detail())), detail());
  const { taskId: _taskId, ...liveBase } = detail();
  const live = { ...liveBase, frozen: false, sourceDivergence: 'live' as const, diagnostics: [] };
  assert.deepEqual(parseExtensionDetail(structuredClone(live)), live);

  assert.throws(
    () => parseExtensionCatalog({ ...value, version: 2 }),
    (error: unknown) => error instanceof ExtensionProtocolError && /version 1/.test(error.message),
  );
  assert.throws(
    () => parseExtensionCatalog({ ...value, digest: 'short' }),
    /SHA-256/,
  );
  assert.throws(
    () => parseExtensionCatalog({ ...value, entries: [...value.entries, value.entries[0]] }),
    /duplicate entry id/,
  );
  assert.throws(
    () => parseExtensionDetail({ ...detail(), resources: [{ manifest: { ...detail().resources[0]!.manifest, delivery: 'executed' } }] }),
    /delivery must be one of/,
  );
  assert.throws(
    () => parseExtensionDetail({ ...live, frozen: true }),
    /live extension detail must be unfrozen/,
  );
  const { diagnostics: _diagnostics, ...liveWithoutDiagnostics } = live;
  assert.throws(
    () => parseExtensionDetail(liveWithoutDiagnostics),
    /containment diagnostics/,
  );
  assert.throws(
    () => parseExtensionDetail({ ...detail(), resources: [] }),
    /cover every non-entry manifest/,
  );
  assert.throws(
    () => parseExtensionDetail({
      ...detail(),
      resources: [{
        ...detail().resources[0]!,
        manifest: { ...detail().resources[0]!.manifest, id: 'resource-forged' },
      }],
    }),
    /does not match the catalog entry/,
  );
  assert.throws(
    () => parseExtensionDetail({
      ...detail(),
      resources: [{ ...detail().resources[0]!, text: 'forged executable contents' }],
    }),
    /cannot contain both text and blockedReason/,
  );
});

test('selectors resolve stable IDs or unique aliases, reject ambiguity and never expand arguments', () => {
  const value = catalog();
  assert.equal(resolveExtensionSelector(value, 'skill', 'review').id, value.entries[0]!.id);
  const trustedDeploy = { ...value.entries[1]!, trust: 'trusted' as const };
  const trustedValue = catalog({
    entries: [value.entries[0]!, trustedDeploy],
    aliases: value.aliases.map((alias) => ({ ...alias, extensionIds: [...alias.extensionIds] })),
  });
  assert.equal(resolveExtensionSelector(trustedValue, 'command', trustedDeploy.id).name, 'deploy');
  assert.throws(() => resolveExtensionSelector(value, 'skill', value.entries[1]!.id), /not a skill/);

  const competing = entry({
    id: 'skill_user_review_cccccccc',
    scope: 'user',
    sourceId: 'user:review',
    displayPath: '~/.config/review/SKILL.md',
  });
  const ambiguous = catalog({
    entries: [value.entries[0]!, competing, value.entries[1]!],
    aliases: [{
      alias: 'review',
      status: 'ambiguous',
      extensionIds: [value.entries[0]!.id, competing.id],
      reason: 'duplicate short name',
    }],
    conflicts: [{
      shortName: 'review',
      extensionIds: [value.entries[0]!.id, competing.id],
      resolution: 'stable-id-required',
      reason: 'duplicate short name',
    }],
  });
  assert.throws(
    () => resolveExtensionSelector(ambiguous, 'skill', 'review'),
    /ambiguous skill.*use one stable ID.*skill_project.*skill_user/,
  );
  assert.equal(resolveExtensionSelector(ambiguous, 'skill', competing.id).id, competing.id);
  assert.throws(
    () => resolveExtensionSelector(value, 'command', value.entries[1]!.id),
    /untrusted ad-hoc workspace.*trusted project/,
  );

  const requests = extensionRequests(
    ['review'],
    ['ship'],
    ['review=$ARGUMENTS && $(touch nope)'],
    ['ship=prod --force'],
  );
  const selection = selectionFromRequests(trustedValue, requests, 'deny');
  assert.deepEqual(selection, {
    explicit: [
      { extensionId: value.entries[0]!.id, argsRaw: '$ARGUMENTS && $(touch nope)' },
      { extensionId: trustedDeploy.id, argsRaw: 'prod --force' },
    ],
    implicit: 'deny',
    expectedCatalogDigest: trustedValue.digest,
  });
  assert.equal(stageExtension(value, 'skill', 'review').catalogDigest, value.digest);
  assert.throws(() => extensionRequests(['review'], [], ['missing=value'], []), /no matching --skill/);
  assert.throws(() => extensionRequests(['review', 'review'], [], [], []), /duplicate --skill/);
});

test('human/TUI views expose provenance, support, non-auto-run scripts, frozen/legacy truth and bounds', () => {
  const value = catalog({
    frozen: true,
    taskId: 'task/one',
    conflicts: [{
      shortName: 'deploy',
      extensionIds: ['command_user_deploy_bbbbbbbb', 'command_project_deploy_cccccccc'],
      resolution: 'stable-id-required',
      reason: 'duplicate name',
    }],
    warnings: [{ code: 'CATALOG_BUDGET', severity: 'warning', message: 'Metadata was bounded.' }],
  });
  const human = formatExtensionCatalogHuman(value);
  assert.match(human, /FROZEN task snapshot task\/one/);
  assert.match(human, /project · spaghedag-skill-v1 · trusted · fully-supported/);
  assert.match(human, /user · kimi-command-v1 · untrusted · degraded/);
  assert.match(human, /executable · not auto-run or frozen-delivered/);
  assert.match(human, /DYNAMIC_SHELL_INERT/);
  assert.match(human, /stable ID required/);
  assert.match(human, /CATALOG_BUDGET/);

  const legacy = formatExtensionCatalogHuman(catalog({
    frozen: false,
    taskId: 'legacy-task',
    entries: [],
    aliases: [],
  }));
  assert.match(legacy, /LEGACY task legacy-task · no frozen extension snapshot/);
  assert.match(legacy, /\(no extension entries\)/);

  const many = catalog({
    entries: Array.from({ length: MAX_TUI_EXTENSION_ROWS + 7 }, (_item, index) => entry({
      id: `skill_${String(index).padStart(4, '0')}`,
      name: `skill-${index}`,
      sourceId: `source-${index}`,
      displayPath: `.spaghedag/skills/${index}/SKILL.md`,
    })),
  });
  const summary = formatTuiExtensionCatalog(many, 'skill');
  assert.equal(summary[0]!.color, EXTENSION_COLOR);
  assert.match(summary.map((line) => line.text).join('\n'), /7 more omitted from this bounded view/);

  const expanded = formatExtensionDetailHuman(detail({ entryText: 'x'.repeat(200) }), 40);
  assert.match(expanded, /FROZEN command · task task\/one/);
  assert.match(expanded, /TRUNCATED BY CLIENT VIEW/);
  assert.match(expanded, /ACTIVATION DOES NOT AUTO-RUN OR FROZEN-DELIVER THIS EXECUTABLE/);
  assert.match(expanded, /ordinary downstream workspace tools may still reach the live source/);
  assert.match(expanded, /BLOCKED\/OMITTED/);
  const tui = formatTuiExtensionDetail(detail({ entryText: 'x'.repeat(10_000) }));
  assert.equal(tui[0]!.color, EXTENSION_COLOR);
  assert.match(tui.map((line) => line.text).join('\n'), /client display bound reached/);
});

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

test('API and headless inspection commands use encoded routes with human/JSON stdout discipline', async () => {
  const frozen = catalog({ frozen: true, taskId: 'task/one' });
  const selectedDetail = detail();
  const { taskId: _taskId, ...liveDetailBase } = selectedDetail;
  const liveDetail = { ...liveDetailBase, frozen: false, sourceDivergence: 'live' as const, diagnostics: [] };
  const invocations = {
    protocol: 'spaghedag.extensions' as const,
    version: 1 as const,
    view: 'invocations' as const,
    taskId: 'task/one',
    frozen: true,
    invocations: [],
  };
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/extensions?cwd=%2Ftmp%2Fworkspace') response.end(JSON.stringify(catalog()));
    else if (request.url === `/api/extensions/${selectedDetail.entry.id}?cwd=%2Ftmp%2Fworkspace`) response.end(JSON.stringify(liveDetail));
    else if (request.url === '/api/runs/task%2Fone/extensions') response.end(JSON.stringify(frozen));
    else if (request.url === `/api/runs/task%2Fone/extensions/${selectedDetail.entry.id}`) response.end(JSON.stringify(selectedDetail));
    else if (request.url === '/api/runs/task%2Fone/extension-invocations') response.end(JSON.stringify(invocations));
    else {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'not found' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-extension-cli-'));
  try {
    const api = new Api(serverUrl);
    assert.equal((await api.extensions({ cwd: '/tmp/workspace' })).view, 'catalog');
    assert.equal((await api.extensionDetail(selectedDetail.entry.id, { cwd: '/tmp/workspace' })).sourceDivergence, 'live');
    assert.equal((await api.taskExtensions('task/one')).frozen, true);
    assert.equal((await api.taskExtensionDetail('task/one', selectedDetail.entry.id)).entry.id, selectedDetail.entry.id);
    assert.equal((await api.taskExtensionInvocations('task/one')).taskId, 'task/one');

    const human = await runCli(['task', 'skills', 'task/one'], serverUrl, stateRoot);
    assert.equal(human.code, 0, human.stderr);
    assert.equal(human.stderr, '');
    assert.match(human.stdout, /FROZEN task snapshot task\/one/);
    assert.match(human.stdout, /\[skill\] review/);
    assert.doesNotMatch(human.stdout, /\[command\] deploy/);

    const json = await runCli(['task', 'commands', 'task/one', '--json'], serverUrl, stateRoot);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), frozen);
    assert.equal(json.stderr, '');

    const detailResult = await runCli(
      ['task', 'extension', 'task/one', selectedDetail.entry.id],
      serverUrl,
      stateRoot,
    );
    assert.equal(detailResult.code, 0, detailResult.stderr);
    assert.match(detailResult.stdout, /ACTIVATION DOES NOT AUTO-RUN OR FROZEN-DELIVER THIS EXECUTABLE/);
    assert.match(detailResult.stdout, /ordinary downstream workspace tools may still reach the live source/);

    const invocationResult = await runCli(['task', 'invocations', 'task/one'], serverUrl, stateRoot);
    assert.equal(invocationResult.code, 0, invocationResult.stderr);
    assert.match(invocationResult.stdout, /FROZEN extension invocations/);

    const live = await runCli(['skills', 'list', '--cwd', '/tmp/workspace'], serverUrl, stateRoot);
    assert.equal(live.code, 0, live.stderr);
    assert.match(live.stdout, /LIVE workspace catalog/);

    const liveDetailResult = await runCli(
      ['commands', 'detail', selectedDetail.entry.id, '--cwd', '/tmp/workspace'],
      serverUrl,
      stateRoot,
    );
    assert.equal(liveDetailResult.code, 0, liveDetailResult.stderr);
    assert.match(liveDetailResult.stdout, /LIVE workspace source · sourceDivergence live/);

    const beforeInvalid = requests.length;
    const invalid = await runCli(['task', 'extension', 'task/one'], serverUrl, stateRoot);
    assert.equal(invalid.code, 2);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /usage: spaghedag task extension/);
    assert.equal(requests.length, beforeInvalid, 'invalid arguments must not issue a GET');
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
