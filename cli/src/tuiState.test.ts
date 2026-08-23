import assert from 'node:assert/strict';
import test from 'node:test';
import {
  newestUsableSession,
  preferredContinuationSession,
  defaultFlowTemplate,
  appendBoundedLiveText,
  selectedTaskFromRun,
  TaskEventLru,
  taskStatusIsActive,
} from './tui/state.js';
import type { AgentSessionInfo, Graph, ProjectRecord, TaskEventEnvelope } from './types.js';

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

test('continuation default prefers the newest execute-stage lane over a newer read-only lane', () => {
  const lane = (nodeId: string, status: AgentSessionInfo['status'], updatedAt: number): AgentSessionInfo => ({
    key: `${nodeId}-${updatedAt}`,
    runId: 'task-one',
    nodeId,
    backend: 'acp',
    agentSessionId: `${nodeId}-${updatedAt}`,
    cwd: '/work/one',
    status,
    protocolVersion: 1,
    createdAt: updatedAt - 1,
    updatedAt,
  });
  // The newest session is a read-only judge; the execute lane must win.
  assert.equal(preferredContinuationSession([
    lane('whiff-exec-work', 'idle', 10),
    lane('whiff-judge', 'idle', 40),
  ])?.nodeId, 'whiff-exec-work');
  // Between two execute-stage sessions the newest usable one wins.
  assert.equal(preferredContinuationSession([
    lane('execute-a', 'idle', 10),
    lane('exec-work-b', 'closed', 20),
    lane('judge', 'idle', 30),
  ])?.nodeId, 'exec-work-b');
  // No execute-stage lane: plain newest-usable recency fallback.
  assert.equal(preferredContinuationSession([
    lane('plan', 'idle', 10),
    lane('judge', 'closed', 30),
  ])?.nodeId, 'judge');
  // Busy or failed execute lanes are not usable; recency fallback applies.
  assert.equal(preferredContinuationSession([
    lane('execute-a', 'running', 50),
    lane('judge', 'idle', 10),
  ])?.nodeId, 'judge');
  assert.equal(preferredContinuationSession([
    lane('execute-a', 'error', 50),
    lane('execute-b', 'running', 60),
  ]), undefined);
});

test('default flow template matches the web console seeding order', () => {
  const template = (id: string): Graph => ({ id, name: `flow ${id}`, builtin: true, nodes: [], edges: [] });
  assert.equal(defaultFlowTemplate([
    template('direct-quick'), template('adaptive-long-horizon'), template('adaptive-whiffletree'),
  ])?.id, 'adaptive-whiffletree');
  assert.equal(defaultFlowTemplate([
    template('direct-quick'), template('adaptive-long-horizon'),
  ])?.id, 'adaptive-long-horizon');
  assert.equal(defaultFlowTemplate([template('direct-quick')])?.id, 'direct-quick');
  assert.equal(defaultFlowTemplate([]), undefined);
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
