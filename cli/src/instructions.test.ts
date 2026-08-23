import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Api } from './api.js';
import {
  formatTaskInstructionsHuman,
  formatTuiInstructionSource,
  formatTuiInstructionSummary,
  INSTRUCTION_COLOR,
  orderedInstructionSources,
  parseTuiInstructionArgs,
  parseTuiInstructionsArgs,
  resolveInstructionSourceSpecifier,
} from './instructions.js';
import type {
  InstructionSource,
  TaskInstructionResolution,
} from './types.js';

const capturedAt = Date.UTC(2026, 7, 21, 12, 34, 56);

function source(
  id: string,
  precedence: number,
  content = `content for ${id}`,
): InstructionSource {
  return {
    id,
    scope: precedence < 20 ? 'user' : precedence < 30 ? 'project' : 'subtree',
    target: precedence === 25 ? 'claude' : 'all',
    name: `${id}.md`,
    displayPath: precedence < 20 ? '~/.config/spaghedag/INSTRUCTIONS.md' : `${id}.md`,
    appliesTo: precedence >= 30 ? 'src' : precedence < 20 ? '*' : '.',
    precedence,
    sha256: precedence.toString(16).padStart(64, '0'),
    bytes: Buffer.byteLength(content),
    content,
    truncated: id.includes('truncated'),
    capturedAt: capturedAt + precedence,
  };
}

function resolution(
  overrides: Partial<TaskInstructionResolution> = {},
): TaskInstructionResolution {
  return {
    taskId: 'task/one',
    frozen: true,
    protocol: 'spaghedag.instructions',
    version: 1,
    capturedAt,
    digest: 'd'.repeat(64),
    sources: [
      source('subtree', 30, 'subtree content'),
      source('global', 10, 'global \x1b[31mcontent\x1b[0m'),
      source('claude-project', 25, 'claude content'),
      source('project-truncated', 20, 'project content'),
    ],
    warnings: ['project file reached the configured byte limit'],
    limits: {
      maxFiles: 32,
      maxFileBytes: 65_536,
      maxTotalBytes: 262_144,
    },
    ...overrides,
  };
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], server: string, stateRoot: string): Promise<CliResult> {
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

test('instruction API uses the encoded durable task route and preserves the full v1 shape', async () => {
  const expected = resolution();
  let requested = '';
  const server = createServer((request, response) => {
    requested = request.url ?? '';
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(expected));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  try {
    const actual = await new Api(`http://127.0.0.1:${address.port}`).taskInstructions('task/one');
    assert.deepEqual(actual, expected);
    assert.equal(requested, '/api/runs/task%2Fone/instructions');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('task instructions command has complete human/JSON views and explicit legacy semantics', async () => {
  const frozen = resolution();
  const legacy = resolution({
    taskId: 'legacy',
    frozen: false,
    sources: [],
    warnings: [],
    digest: '0'.repeat(64),
  });
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/runs/task%2Fone/instructions') response.end(JSON.stringify(frozen));
    else if (request.url === '/api/runs/legacy/instructions') response.end(JSON.stringify(legacy));
    else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-instructions-cli-'));

  try {
    const human = await runCli(['task', 'instructions', 'task/one'], serverUrl, stateRoot);
    assert.equal(human.code, 0, human.stderr);
    assert.equal(human.stderr, '');
    assert.match(human.stdout, /task task\/one · frozen instruction snapshot/);
    assert.match(human.stdout, /captured: 2026-08-21T12:34:56\.000Z/);
    assert.match(human.stdout, new RegExp(`digest: ${'d'.repeat(64)}`));
    assert.match(human.stdout, /limits: 32 files · 65,536 bytes\/file · 262,144 bytes total/);
    assert.ok(human.stdout.indexOf('1. global.md') < human.stdout.indexOf('2. project-truncated.md'));
    assert.ok(human.stdout.indexOf('2. project-truncated.md') < human.stdout.indexOf('3. claude-project.md'));
    assert.match(human.stdout, /project\/all.*path: project-truncated\.md · applies to: \./s);
    assert.match(human.stdout, /TRUNCATED/);
    assert.match(human.stdout, /warnings:\n  - project file reached/);
    assert.match(human.stdout, /BEGIN SPAGHEDAG INSTRUCTION 1 · global/);
    assert.match(human.stdout, /global content/);
    assert.doesNotMatch(human.stdout, /\x1b/);

    const json = await runCli(['task', 'instructions', 'task/one', '--json'], serverUrl, stateRoot);
    assert.equal(json.code, 0, json.stderr);
    assert.equal(json.stderr, '');
    assert.deepEqual(JSON.parse(json.stdout), frozen, 'JSON must echo server order/content unchanged');

    const old = await runCli(['task', 'instructions', 'legacy'], serverUrl, stateRoot);
    assert.equal(old.code, 0, old.stderr);
    assert.match(old.stdout, /no frozen instruction snapshot/);
    assert.match(old.stdout, /legacy task predates durable instruction capture/i);
    assert.doesNotMatch(old.stdout, /frozen content blocks/);

    const beforeInvalid = requests;
    const invalid = await runCli(
      ['task', 'instructions', 'task/one', 'extra'],
      serverUrl,
      stateRoot,
    );
    assert.equal(invalid.code, 2);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /usage: spaghedag task instructions/);
    assert.equal(requests, beforeInvalid, 'invalid arguments must fail before the GET');

    const unexpectedFlag = await runCli(
      ['task', 'instructions', 'task/one', '--force'],
      serverUrl,
      stateRoot,
    );
    assert.equal(unexpectedFlag.code, 2);
    assert.equal(unexpectedFlag.stdout, '');
    assert.match(unexpectedFlag.stderr, /usage: spaghedag task instructions/);
    assert.equal(requests, beforeInvalid, 'unrelated task flags must fail before the GET');

    const legacyJsonFlag = await runCli(
      ['task', 'instructions', 'task/one', '--json-legacy'],
      serverUrl,
      stateRoot,
    );
    assert.equal(legacyJsonFlag.code, 2);
    assert.equal(legacyJsonFlag.stdout, '');
    assert.match(legacyJsonFlag.stderr, /usage: spaghedag task instructions/);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('human formatter orders by precedence and never mutates the authoritative resolution', () => {
  const value = resolution();
  const original = structuredClone(value);
  const ordered = orderedInstructionSources(value);
  assert.deepEqual(ordered.map((item) => item.precedence), [10, 20, 25, 30]);
  assert.match(formatTaskInstructionsHuman(value), /least to most specific/);
  assert.deepEqual(value, original);
});

test('TUI instruction helpers parse commands, bound summaries, refetch-safe source selection, and content', () => {
  assert.deepEqual(parseTuiInstructionsArgs([]), {});
  assert.deepEqual(parseTuiInstructionsArgs(['task-one']), { taskId: 'task-one' });
  assert.throws(() => parseTuiInstructionsArgs(['a', 'b']), /usage/);
  assert.deepEqual(parseTuiInstructionArgs(['2']), { specifier: '2' });
  assert.throws(() => parseTuiInstructionArgs([]), /usage/);

  const manySources = Array.from({ length: 40 }, (_item, index) => source(`source-${index + 1}`, index + 1));
  const value = resolution({
    taskId: 'large-task',
    sources: manySources.reverse(),
    warnings: Array.from({ length: 12 }, (_item, index) => `warning ${index + 1}`),
  });
  const summary = formatTuiInstructionSummary(value);
  assert.equal(summary[0]!.color, INSTRUCTION_COLOR);
  assert.match(summary[0]!.text, /FROZEN/);
  assert.match(summary.map((line) => line.text).join('\n'), /8 more sources omitted by the 32-source TUI bound/);
  assert.match(summary.map((line) => line.text).join('\n'), /4 more warnings omitted by the TUI bound/);
  assert.equal(
    summary.some((line) => line.text.includes('content for source-')),
    false,
    'metadata summary must not retain or render source content',
  );

  const second = resolveInstructionSourceSpecifier(value, '2');
  assert.equal(second.index, 2);
  assert.equal(second.source.id, 'source-2');
  assert.equal(resolveInstructionSourceSpecifier(value, 'source-37').index, 37);
  assert.throws(() => resolveInstructionSourceSpecifier(value, '41'), /between 1 and 40/);
  assert.throws(() => resolveInstructionSourceSpecifier(value, 'missing'), /was not found/);

  const hostile = source('hostile', 50, `start\x1b]52;c;clipboard\x07-${'x'.repeat(100)}`);
  const expanded = formatTuiInstructionSource(value, hostile, 41, 20);
  const text = expanded.map((line) => line.text).join('\n');
  assert.equal(expanded[0]!.color, INSTRUCTION_COLOR);
  assert.doesNotMatch(text, /\x1b|clipboard/);
  assert.match(text, /display truncated after 20 characters/);
  assert.ok(text.includes('start-xxxxxxxxxxxxxx'));
});

test('legacy TUI summary is explicit and contains no expansion affordance', () => {
  const lines = formatTuiInstructionSummary(resolution({
    frozen: false,
    sources: [],
    warnings: [],
  }));
  const text = lines.map((line) => line.text).join('\n');
  assert.match(text, /NO FROZEN SNAPSHOT/);
  assert.match(text, /Legacy task/);
  assert.doesNotMatch(text, /\/instruction <index/);
});
