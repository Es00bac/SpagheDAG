import assert from 'node:assert/strict';
import test from 'node:test';
import { routeTaskCtrlC, routeTuiCtrlC } from './tui/inputRouting.js';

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
