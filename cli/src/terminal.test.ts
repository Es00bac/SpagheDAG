import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyTerminalSnapshot,
  isTerminalSessionId,
  loadTerminalBookmarks,
  plainTerminalText,
  rememberTerminalBookmark,
  resolveTerminalSpecifier,
  routeAttachedTerminalInput,
  sessionFromBookmark,
  terminalInputSequence,
  TerminalInputQueue,
  TerminalScreenProjector,
  withTerminalRequestTimeout,
  terminalRegistryPath,
  terminalViewport,
} from './terminal.js';

const TERMINAL_ID = '64b3c3d2-bc46-497a-92c0-b9a863928700';

test('private PTY registry persists identity metadata only with mode 0600', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-terminal-state-'));
  const bookmark = {
    id: TERMINAL_ID,
    cwd: '/trusted/workspace',
    label: 'backend tests',
    createdAt: '2026-08-21T12:00:00.000Z',
    updatedAt: '2026-08-21T12:01:00.000Z',
  };
  try {
    rememberTerminalBookmark({
      ...bookmark,
      // Runtime callers cannot smuggle transient or sensitive fields into the
      // durable file even if they bypass the TypeScript surface.
      command: 'secret command',
      output: 'terminal output',
      cursor: 99,
      shell: '/bin/zsh',
    } as typeof bookmark, stateRoot);
    assert.deepEqual(loadTerminalBookmarks(stateRoot), [bookmark]);
    const path = terminalRegistryPath(stateRoot);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const raw = readFileSync(path, 'utf8');
    assert.doesNotMatch(raw, /secret command|terminal output|cursor|shell/i);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('terminal snapshots keep raw cursors while rendering a stateful xterm screen', async () => {
  const session = sessionFromBookmark({
    id: TERMINAL_ID,
    cwd: '/workspace',
    label: 'shell',
    createdAt: '2026-08-21T12:00:00.000Z',
    updatedAt: '2026-08-21T12:00:00.000Z',
  });
  const first = await applyTerminalSnapshot(session, {
    id: TERMINAL_ID,
    cwd: '/workspace',
    shell: '/bin/zsh',
    data: '\x1b[32mhello\x1b[0m\r\nworld',
    cursor: 24,
    reset: false,
    exited: false,
  });
  assert.equal(first.output, 'hello\nworld');
  assert.equal(first.cursor, 24);
  assert.equal(first.status, 'running');
  const reset = await applyTerminalSnapshot(first, {
    id: TERMINAL_ID,
    cwd: '/workspace',
    shell: '/bin/zsh',
    data: 'retained\r\nlast',
    cursor: 900,
    reset: true,
    exited: true,
    exitCode: 2,
  });
  assert.equal(reset.output, 'retained\nlast');
  assert.equal(reset.status, 'exited');
  assert.equal(reset.exitCode, 2);
  assert.equal(terminalViewport('1\n2\n3\n4', 2), '3\n4');
  assert.equal(plainTerminalText('a\bB\x1b]0;title\x07'), 'B');
  first.projector?.dispose();
  reset.projector?.dispose();
});

test('terminal projection honors cursor motion and consumes split OSC/C1 controls', async () => {
  const projector = new TerminalScreenProjector(80, 10);
  try {
    assert.equal(await projector.apply('abc\x1b[DZ'), 'abZ');
    await projector.apply('\r\x1b]52;c;secret');
    const afterSplitOsc = await projector.apply('-clipboard\x1b\\visible');
    assert.equal(afterSplitOsc, 'visible');
    await projector.apply('\r\u009d52;c;other-secret');
    const afterC1Osc = await projector.apply('\u009cshown');
    assert.equal(afterC1Osc, 'shownle');
    assert.doesNotMatch(afterC1Osc, /secret|clipboard|[\u0080-\u009f\x1b]/);
    assert.equal(await projector.apply('\rprogress 10%\rprogress 20%'), 'progress 20%');
  } finally {
    projector.dispose();
  }
  assert.equal(plainTerminalText('\u009b31mred\u009b0m\u009d0;title\u009c'), 'red');
});

test('terminal snapshot rejects stale cursor responses, including stale reset responses', async () => {
  const session = sessionFromBookmark({
    id: TERMINAL_ID,
    cwd: '/workspace',
    label: 'shell',
    createdAt: '2026-08-21T12:00:00.000Z',
    updatedAt: '2026-08-21T12:00:00.000Z',
  });
  const current = await applyTerminalSnapshot(session, {
    id: TERMINAL_ID, cwd: '/workspace', shell: '/bin/zsh', data: 'current', cursor: 7,
    reset: false, exited: false,
  }, new Date(), { requestedCursor: 0 });
  const stale = await applyTerminalSnapshot(current, {
    id: TERMINAL_ID, cwd: '/workspace', shell: '/bin/zsh', data: 'stale', cursor: 12,
    reset: true, exited: false,
  }, new Date(), { requestedCursor: 0 });
  assert.equal(stale, current);
  current.projector?.dispose();
});

test('terminal input queue preserves order, allows known rejection, and poisons ambiguous writes', async () => {
  const queue = new TerminalInputQueue();
  const observed: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = queue.enqueue('one', async () => {
    observed.push('one:start');
    await firstGate;
    observed.push('one:end');
  });
  const second = queue.enqueue('one', async () => { observed.push('one:second'); });
  const independent = queue.enqueue('two', async () => { observed.push('two'); });
  await independent;
  assert.deepEqual(observed, ['one:start', 'two']);
  releaseFirst();
  await Promise.all([first, second]);
  await assert.rejects(queue.enqueue(
    'one',
    async () => { throw new Error('known rejection'); },
    { ambiguous: () => false },
  ), /known rejection/);
  await queue.enqueue('one', async () => { observed.push('one:after-failure'); });
  assert.deepEqual(observed, ['one:start', 'two', 'one:end', 'one:second', 'one:after-failure']);
  await assert.rejects(queue.enqueue('one', async () => { throw new Error('ambiguous timeout'); }), /ambiguous timeout/);
  await assert.rejects(
    queue.enqueue('one', async () => { observed.push('must-not-run'); }),
    /input is paused after an ambiguous write/,
  );
  queue.clear('one');
  await queue.enqueue('one', async () => { observed.push('replacement-session'); });
  assert.equal(observed.at(-1), 'replacement-session');
  assert.equal(observed.includes('must-not-run'), false);
});

test('terminal request deadline settles and aborts even when the operation ignores abort', async () => {
  let signal: AbortSignal | undefined;
  const pending = withTerminalRequestTimeout(async (provided) => {
    signal = provided;
    return await new Promise<string>(() => undefined);
  }, 10);
  await assert.rejects(pending, /timed out after 10ms/);
  assert.equal(signal?.aborted, true);
});

test('terminal key encoding and registry selection are deterministic', () => {
  assert.equal(isTerminalSessionId(TERMINAL_ID), true);
  assert.equal(isTerminalSessionId('64b3'), false);
  assert.equal(terminalInputSequence('', { return: true }), '\r');
  assert.equal(terminalInputSequence('', { upArrow: true }), '\x1b[A');
  assert.equal(terminalInputSequence('c', { ctrl: true }), '\x03');
  assert.equal(terminalInputSequence('x', { meta: true }), '\x1bx');
  const first = sessionFromBookmark({
    id: TERMINAL_ID,
    cwd: '/one',
    label: 'one',
    createdAt: '2026-08-21T12:00:00.000Z',
    updatedAt: '2026-08-21T12:00:00.000Z',
  });
  const second = sessionFromBookmark({
    id: 'e1976325-8cf9-4987-bc44-2093429d28f3',
    cwd: '/two',
    label: 'two',
    createdAt: '2026-08-21T12:01:00.000Z',
    updatedAt: '2026-08-21T12:01:00.000Z',
  });
  assert.equal(resolveTerminalSpecifier([first, second], '2').id, second.id);
  assert.equal(resolveTerminalSpecifier([first, second], '64b3').id, first.id);
  assert.throws(() => resolveTerminalSpecifier([first], 'missing'), /not in this CLI's known registry/);
});

test('attached Ctrl-C is consumed as PTY ETX and cannot fall through to task exit', () => {
  assert.deepEqual(routeAttachedTerminalInput('running', 'c', { ctrl: true }), {
    handled: true,
    action: 'input',
    data: '\x03',
    interrupt: true,
  });
  assert.deepEqual(routeAttachedTerminalInput('running', 'C', { ctrl: true }).action, 'input');
  assert.deepEqual(routeAttachedTerminalInput('running', ']', { ctrl: true }), {
    handled: true,
    action: 'detach',
    reason: 'operator',
  });
  assert.deepEqual(routeAttachedTerminalInput('exited', 'c', { ctrl: true }), {
    handled: true,
    action: 'detach',
    reason: 'inactive',
  });
});
