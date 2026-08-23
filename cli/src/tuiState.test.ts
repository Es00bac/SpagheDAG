import assert from 'node:assert/strict';
import test from 'node:test';
import {
  newestUsableSession,
  appendBoundedLiveText,
  selectedTaskFromRun,
  TaskEventLru,
  taskStatusIsActive,
} from './tui/state.js';
import type { AgentSessionInfo, ProjectRecord, TaskEventEnvelope } from './types.js';

const project: ProjectRecord = {
  id: 'project-one',
  name: 'One',
  root: '/work/one',
  trust: 'trusted',
  trustedAt: 1,
  isolation: 'shared',
  color: '#fff',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  lastOpenedAt: 1,
};

test('selected task keeps its recorded immutable workspace independently of the next-task project', () => {
  assert.deepEqual(selectedTaskFromRun({
    id: 'task-one',
    title: 'Task One',
    status: 'ok',
    projectId: project.id,
    cwd: '/work/one/lease',
  }, [project]), {
    id: 'task-one',
    title: 'Task One',
    status: 'ok',
    projectId: project.id,
    cwd: '/work/one/lease',
    projectName: 'One',
    projectAvailable: true,
  });
  assert.equal(taskStatusIsActive('running'), true);
  assert.equal(taskStatusIsActive('ok'), false);
  assert.throws(
    () => selectedTaskFromRun({ id: 'unsafe' }, []),
    /no recorded workspace/,
  );
});

test('live stream retention flushes complete bounded chunks without losing text', () => {
  const result = appendBoundedLiveText('abcd', 'efghijk', 5);
  assert.deepEqual(result, { flushed: ['abcde', 'fghij'], tail: 'k' });
  assert.equal([...result.flushed, result.tail].join(''), 'abcdefghijk');
  const lines = appendBoundedLiveText('one\ntwo', '\nthree', 8);
  assert.deepEqual(lines, { flushed: ['one\ntwo'], tail: 'three' });
});

test('newest usable session ignores busy and failed sessions', () => {
  const session = (status: AgentSessionInfo['status'], updatedAt: number): AgentSessionInfo => ({
    key: `${status}-${updatedAt}`,
    runId: 'task-one',
    nodeId: `${status}-${updatedAt}`,
    backend: 'acp',
    agentSessionId: `${status}-${updatedAt}`,
    cwd: '/work/one',
    status,
    protocolVersion: 1,
    createdAt: updatedAt - 1,
    updatedAt,
  });
  assert.equal(newestUsableSession([
    session('idle', 10),
    session('running', 30),
    session('error', 40),
    session('closed', 20),
  ])?.nodeId, 'closed-20');
  assert.equal(newestUsableSession([session('running', 1), session('error', 2)]), undefined);
});

function envelope(seq: number, payload = 'x'): TaskEventEnvelope {
  return {
    protocol: 'spaghedag.task-events',
    version: 1,
    schema: 'spaghedag.task-events/test@1',
    eventId: `event-${seq}`,
    taskId: 'task-one',
    turnId: 'turn-one',
    parentEventId: seq === 1 ? null : `event-${seq - 1}`,
    seq,
    timestamp: '2026-08-21T12:00:00.000Z',
    type: 'test',
    payload: { type: 'test', value: payload },
  };
}

test('task event LRU stays count/byte bounded while retaining recent lookup', () => {
  const countBound = new TaskEventLru(2, 100_000);
  countBound.set(envelope(1));
  countBound.set(envelope(2));
  countBound.get(1); // make one newest
  countBound.set(envelope(3));
  assert.deepEqual(countBound.keys(), [1, 3]);
  assert.equal(countBound.get(2), undefined);

  const byteBound = new TaskEventLru(10, 500);
  byteBound.set(envelope(1, 'a'.repeat(100)));
  byteBound.set(envelope(2, 'b'.repeat(100)));
  byteBound.set(envelope(3, 'c'.repeat(100)));
  assert.ok(byteBound.bytes <= 500);
  assert.ok(byteBound.size < 3);
});
