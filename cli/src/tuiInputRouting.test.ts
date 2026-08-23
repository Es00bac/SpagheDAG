import assert from 'node:assert/strict';
import test from 'node:test';
import {
  routeApprovalQuickSelect,
  routeTaskCtrlC,
  routeTuiCtrlC,
  type ApprovalQuickSelectRequest,
} from './tui/inputRouting.js';

test('idle Ctrl-C exits even when historical attachment state retains a task ID', () => {
  assert.deepEqual(routeTaskCtrlC(false, 'completed-task', 10_000, 0), { action: 'exit' });
  assert.deepEqual(routeTaskCtrlC(true, null, 10_000, 0), { action: 'exit' });
});

test('Ctrl-C priority closes picker and preserves composer before task stop or exit', () => {
  assert.deepEqual(routeTuiCtrlC({
    pickerOpen: true,
    composerOpen: true,
    running: true,
    taskId: 'active-task',
  }, 10_000, 0), { action: 'close-picker' });
  assert.deepEqual(routeTuiCtrlC({
    pickerOpen: false,
    composerOpen: true,
    running: true,
    taskId: 'active-task',
  }, 10_000, 0), { action: 'preserve-composer' });
  assert.deepEqual(routeTuiCtrlC({
    pickerOpen: false,
    composerOpen: false,
    running: true,
    taskId: 'active-task',
  }, 10_000, 0), {
    action: 'stop', taskId: 'active-task', nextInterruptAt: 10_000,
  });
});

test('active task Ctrl-C stops once and a prompt repeat exits', () => {
  assert.deepEqual(routeTaskCtrlC(true, 'active-task', 10_000, 0), {
    action: 'stop',
    taskId: 'active-task',
    nextInterruptAt: 10_000,
  });
  assert.deepEqual(routeTaskCtrlC(true, 'active-task', 10_500, 10_000), { action: 'exit' });
});

const approval = (
  requestId: string,
  optionIds: string[],
): ApprovalQuickSelectRequest => ({
  requestId,
  options: optionIds.map((optionId) => ({ optionId, name: `name-${optionId}` })),
});

test('approval quick-select resolves the oldest pending request by digit', () => {
  const pending = [approval('request-old', ['allow-once', 'allow-always', 'reject']), approval('request-new', ['allow-once'])];
  assert.deepEqual(routeApprovalQuickSelect('2', pending, true), {
    action: 'resolve',
    requestId: 'request-old',
    optionId: 'allow-always',
    optionName: 'name-allow-always',
  });
  assert.deepEqual(routeApprovalQuickSelect('1', pending, true), {
    action: 'resolve',
    requestId: 'request-old',
    optionId: 'allow-once',
    optionName: 'name-allow-once',
  });
});

test('approval quick-select leaves non-quick-select keys and states alone', () => {
  const pending = [approval('request-old', ['allow-once'])];
  // No pending approvals: digits stay ordinary composer input.
  assert.deepEqual(routeApprovalQuickSelect('1', [], true), { action: 'ignore' });
  // A composer with text must not swallow digits.
  assert.deepEqual(routeApprovalQuickSelect('1', pending, false), { action: 'ignore' });
  // Only bare 1-9 digits participate.
  assert.deepEqual(routeApprovalQuickSelect('0', pending, true), { action: 'ignore' });
  assert.deepEqual(routeApprovalQuickSelect('a', pending, true), { action: 'ignore' });
  assert.deepEqual(routeApprovalQuickSelect('', pending, true), { action: 'ignore' });
});

test('approval quick-select reports out-of-range digits against the option count', () => {
  const pending = [approval('request-old', ['allow-once', 'reject'])];
  assert.deepEqual(routeApprovalQuickSelect('3', pending, true), {
    action: 'unavailable',
    optionCount: 2,
  });
  assert.deepEqual(routeApprovalQuickSelect('9', pending, true), {
    action: 'unavailable',
    optionCount: 2,
  });
});
