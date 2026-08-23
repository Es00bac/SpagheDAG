import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  exactReadySteerTarget,
  formatTaskTurnSteerHuman,
  parseTuiSteerCommand,
  steerPromptIdentity,
  tuiSteerIntent,
  validateSteerPrompt,
  validateTaskTurnSteerResult,
} from './steer.js';
import type { TaskCommandResult, TaskControlView } from './types.js';

const TURN_ID = '11111111-1111-4111-8111-111111111111';

function control(): TaskControlView {
  return {
    protocol: 'spaghedag.task-control',
    version: 1,
    taskId: 'task-one',
    taskRevision: 9,
    queue: { mode: 'running', admission: 'blocked', queued: 0, items: [] },
    activeTurn: {
      turnId: TURN_ID,
      ordinal: 2,
      nodeId: 'agent',
      generation: 3,
      status: 'running',
      dispatchState: 'in_flight',
      promptSha256: 'a'.repeat(64),
    },
    steerTargets: [{
      turnId: TURN_ID,
      nodeId: 'agent',
      backend: 'kimi',
      sessionId: 'session-one',
      dispatchId: 'dispatch-one',
      generation: 3,
      mode: 'immediate',
      availability: 'ready',
    }],
    capabilities: {
      queueItemEdit: false,
      steerMode: 'immediate',
      interruptMode: 'session_cancel',
      sessionResume: 'native',
      goalMode: 'host_bound',
      goalAutoDrive: 'unsupported',
      forkModes: [],
      sharedWritableFork: false,
      contextCompaction: 'unsupported',
      combinedRewind: false,
      hookResolution: 'task_stop_only',
    },
    updatedAt: 1,
  };
}

test('steer prompt and TUI parsing preserve exact safe UTF-8 text', () => {
  const prompt = 'first  line\nsecond\t🙂';
  assert.equal(validateSteerPrompt(prompt), prompt);
  assert.deepEqual(steerPromptIdentity(prompt), {
    promptSha256: createHash('sha256').update(prompt).digest('hex'),
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
  });
  assert.deepEqual(
    parseTuiSteerCommand(`/steer ${TURN_ID} agent first  line`),
    { turnId: TURN_ID, nodeId: 'agent', prompt: 'first  line' },
  );
  assert.equal(
    parseTuiSteerCommand(`/steer ${TURN_ID} agent   leading and trailing  `).prompt,
    '  leading and trailing  ',
  );
  assert.deepEqual(tuiSteerIntent(`/steer ${TURN_ID} agent never queue`), {
    type: 'turn.steer', turnId: TURN_ID, nodeId: 'agent', prompt: 'never queue',
  });
  assert.throws(() => validateSteerPrompt('bad\u001b[31m'), /forbidden control/);
  assert.throws(() => validateSteerPrompt(' \n\t '), /UTF-8 bytes/);
});

test('steer preflight requires the exact active ready turn/node and never chooses an alias', () => {
  assert.equal(exactReadySteerTarget(control(), TURN_ID, 'agent').dispatchId, 'dispatch-one');
  assert.throws(
    () => exactReadySteerTarget(control(), '22222222-2222-4222-8222-222222222222', 'agent'),
    /not the exact current turn.*nothing was steered/,
  );
  assert.throws(() => exactReadySteerTarget(control(), TURN_ID, 'Agent'), /not an exact live steer target/);
  const busy = structuredClone(control());
  busy.steerTargets[0]!.availability = 'busy';
  busy.steerTargets[0]!.reason = 'steer_in_flight';
  assert.throws(() => exactReadySteerTarget(busy, TURN_ID, 'agent'), /busy.*nothing was queued/);
});

test('applied steer result is bound to exact target and prompt bytes', () => {
  const prompt = 'redirect with exact bytes';
  const receipt: TaskCommandResult = {
    protocol: 'spaghedag.task-command-results',
    version: 1,
    commandId: '33333333-3333-4333-8333-333333333333',
    taskId: 'task-one',
    intentType: 'turn.steer',
    status: 'applied',
    replayed: false,
    result: {
      turnId: TURN_ID,
      nodeId: 'agent',
      sessionId: 'session-one',
      effectId: 'effect-one',
      promptSha256: createHash('sha256').update(prompt).digest('hex'),
      promptBytes: Buffer.byteLength(prompt),
      outcome: 'injected',
      delivery: 'adapter_accepted',
    },
  };
  const unmodified = validateTaskTurnSteerResult(receipt, { turnId: TURN_ID, nodeId: 'agent', prompt });
  assert.equal(unmodified.outcome, 'injected');
  assert.match(formatTaskTurnSteerHuman(receipt, unmodified), /adapter-bound payload unchanged/);

  const hookActivationId = `hookact_${'b'.repeat(64)}`;
  const modifiedReceipt: TaskCommandResult = {
    ...receipt,
    result: {
      ...(receipt.result as object),
      hookActivationId,
      effectivePromptSha256: 'c'.repeat(64),
      effectivePromptBytes: Buffer.byteLength(prompt) + 37,
    },
  };
  const modified = validateTaskTurnSteerResult(
    modifiedReceipt,
    { turnId: TURN_ID, nodeId: 'agent', prompt },
  );
  assert.equal(modified.hookActivationId, hookActivationId);
  assert.equal(modified.effectivePromptSha256, 'c'.repeat(64));
  assert.match(formatTaskTurnSteerHuman(modifiedReceipt, modified), /adapter-bound after hook hookact_/);
  assert.match(formatTaskTurnSteerHuman(modifiedReceipt, modified), /added hook context is not exposed/);

  assert.throws(
    () => validateTaskTurnSteerResult({
      ...receipt,
      result: { ...(receipt.result as object), hookActivationId },
    }, { turnId: TURN_ID, nodeId: 'agent', prompt }),
    /all-or-none/,
  );
  assert.throws(
    () => validateTaskTurnSteerResult({
      ...receipt,
      result: { ...(receipt.result as object), promptBytes: Buffer.byteLength(prompt) + 1 },
    }, { turnId: TURN_ID, nodeId: 'agent', prompt }),
    /different target or prompt/,
  );
  assert.throws(
    () => validateTaskTurnSteerResult({
      ...receipt,
      result: { ...(receipt.result as object), consumed: true },
    }, { turnId: TURN_ID, nodeId: 'agent', prompt }),
    /unknown consumed/,
  );
});
