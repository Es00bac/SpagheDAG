import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatTaskControlHuman,
  promptEnqueueResult,
  validateTaskControlView,
} from './taskControl.js';
import type { TaskCommandResult, TaskControlView } from './types.js';

function control(): TaskControlView {
  return {
    protocol: 'spaghedag.task-control',
    version: 1,
    taskId: 'task-one',
    taskRevision: 7,
    queue: {
      mode: 'paused',
      admission: 'paused',
      reason: 'operator paused admissions',
      queued: 1,
      items: [{
        queueItemId: 'queue-one',
        ordinal: 2,
        position: 1,
        nodeId: 'agent',
        prompt: 'Implement the next safe slice',
        promptSha256: 'a'.repeat(64),
        referenceIds: ['reference-one'],
        extensionInvocationIds: ['invocation-one'],
        extensionImplicit: 'allow',
        status: 'queued',
        createdByCommandId: 'command-one',
        createdAt: 1,
        updatedAt: 2,
      }],
    },
    activeTurn: {
      turnId: 'turn-one',
      ordinal: 1,
      nodeId: 'agent',
      generation: 1,
      status: 'running',
      dispatchState: 'in_flight',
      promptSha256: 'b'.repeat(64),
      provider: 'glm',
      model: 'glm-5.3',
      effort: 'high',
      startSeq: 9,
      startedAt: 3,
    },
    steerTargets: [],
    capabilities: {
      queueItemEdit: false,
      steerMode: 'unsupported',
      interruptMode: 'session_cancel',
      sessionResume: 'native',
      goalMode: 'host_bound',
      goalAutoDrive: 'unsupported',
      forkModes: ['isolated_git_worktree'],
      sharedWritableFork: false,
      contextCompaction: 'manual_fresh_replay',
      combinedRewind: false,
      hookResolution: 'task_stop_only',
    },
    updatedAt: 4,
  };
}

test('task control validation and human view preserve exact queue, turn, and capability truth', () => {
  const value = control();
  assert.equal(validateTaskControlView(value), value);
  const rendered = formatTaskControlHuman(value);
  assert.match(rendered, /queue paused · admission paused \(operator paused admissions\) · waiting 1/);
  assert.match(rendered, /steer unsupported · interrupt session_cancel · session resume native/);
  assert.match(rendered, /goals host_bound\/auto-drive unsupported/);
  assert.match(rendered, /active turn-one · running\/in_flight · node agent/);
  assert.match(rendered, /#2 queued\s+queue-one/);
});

test('task control validation rejects zero positions, duplicate IDs, and malformed optional fields', () => {
  const zeroOrdinal = structuredClone(control()) as unknown as Record<string, any>;
  zeroOrdinal.queue.items[0].ordinal = 0;
  assert.throws(() => validateTaskControlView(zeroOrdinal), /queue\.items\[0\]\.ordinal/);

  const zeroPosition = structuredClone(control()) as unknown as Record<string, any>;
  zeroPosition.queue.items[0].position = 0;
  assert.throws(() => validateTaskControlView(zeroPosition), /queue\.items\[0\]\.position/);

  const duplicate = structuredClone(control()) as unknown as Record<string, any>;
  duplicate.queue.items.push({ ...duplicate.queue.items[0], ordinal: 3, position: 2 });
  assert.throws(() => validateTaskControlView(duplicate), /duplicate queueItemId/);

  const badReason = structuredClone(control()) as unknown as Record<string, any>;
  badReason.queue.reason = 3;
  assert.throws(() => validateTaskControlView(badReason), /queue\.reason/);

  const badCapability = structuredClone(control()) as unknown as Record<string, any>;
  badCapability.capabilities.sessionResume = true;
  assert.throws(() => validateTaskControlView(badCapability), /capabilities\.sessionResume/);

  const duplicateSteer = structuredClone(control()) as unknown as Record<string, any>;
  duplicateSteer.steerTargets = [{
    turnId: 'turn-one', nodeId: 'agent', backend: 'kimi', sessionId: 'session-one',
    dispatchId: 'dispatch-one', generation: 1, mode: 'immediate', availability: 'ready',
  }];
  duplicateSteer.steerTargets.push({ ...duplicateSteer.steerTargets[0] });
  assert.throws(() => validateTaskControlView(duplicateSteer), /duplicate steer target/);
});

test('task control renders exact steer target capability and runtime identity', () => {
  const value = structuredClone(control());
  value.capabilities.steerMode = 'immediate';
  value.steerTargets = [{
    turnId: 'turn-one',
    nodeId: 'agent',
    backend: 'kimi',
    sessionId: 'session-one',
    dispatchId: 'dispatch-one',
    generation: 1,
    mode: 'immediate',
    availability: 'ready',
  }];
  assert.equal(validateTaskControlView(value), value);
  const rendered = formatTaskControlHuman(value);
  assert.match(rendered, /steer immediate/);
  assert.match(rendered, /turn-one\/agent · kimi · immediate\/ready/);
  assert.match(rendered, /session session-one · dispatch dispatch-one/);
});

test('task control binds waiting_hook to one exact activation and exposes stop-only resolution safely', () => {
  const value = structuredClone(control());
  if (!value.activeTurn) throw new Error('fixture requires active turn');
  value.activeTurn.status = 'waiting_hook';
  value.activeTurn.hookActivationId = 'activation-one';
  value.hookBlock = {
    activationId: 'activation-one',
    event: 'PreToolUse',
    reason: 'uncertain required hook\nforged line\u001b[2J',
    resolution: 'task_stop_only',
  };
  assert.equal(validateTaskControlView(value), value);
  const rendered = formatTaskControlHuman(value);
  assert.match(rendered, /active turn-one · waiting_hook\/in_flight/);
  assert.match(rendered, /HOOK BLOCK activation-one · PreToolUse/);
  assert.match(rendered, /uncertain required hook\\nforged line\\u001b\[2J · no retry\/waiver; stop task only/);
  assert.doesNotMatch(rendered, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);

  const mismatched = structuredClone(value);
  if (!mismatched.activeTurn) throw new Error('fixture requires active turn');
  mismatched.activeTurn.hookActivationId = 'activation-other';
  assert.throws(() => validateTaskControlView(mismatched), /waiting_hook\/hookBlock identity mismatch/);

  const fakeBlock = structuredClone(control());
  fakeBlock.hookBlock = { ...value.hookBlock };
  assert.throws(() => validateTaskControlView(fakeBlock), /waiting_hook\/hookBlock identity mismatch/);
});

test('prompt enqueue receipts require positive ordinals and positions and exact result fields', () => {
  const receipt: TaskCommandResult = {
    protocol: 'spaghedag.task-command-results',
    version: 1,
    commandId: 'command-one',
    taskId: 'task-one',
    intentType: 'prompt.enqueue',
    status: 'applied',
    replayed: false,
    result: {
      queueItemId: 'queue-one',
      ordinal: 2,
      position: 1,
      status: 'queued',
      nodeId: 'agent',
      promptSha256: 'a'.repeat(64),
      referenceIds: [],
      invocationIds: [],
    },
  };
  assert.equal(promptEnqueueResult(receipt).queueItemId, 'queue-one');
  assert.throws(
    () => promptEnqueueResult({ ...receipt, result: { ...receipt.result as object, position: 0 } }),
    /invalid queue receipt/,
  );
});
