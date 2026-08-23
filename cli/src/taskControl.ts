import {
  TASK_CONTROL_PROTOCOL,
  TASK_CONTROL_VERSION,
  type PromptQueueItemView,
  type PromptEnqueueResult,
  type TaskCommandResult,
  type TaskControlView,
  type TaskTurnSteerTarget,
  type TaskTurnView,
} from './types.js';
import { safeSteerText } from './steer.js';
import { safeHookInline } from './hooks.js';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`invalid task control view: ${label}`);
  return value;
}

function optionalString(value: unknown, label: string): void {
  if (value !== undefined) requiredString(value, label);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`invalid task control view: ${label}`);
  }
  return value as number;
}

function positiveInteger(value: unknown, label: string): number {
  const integer = nonNegativeInteger(value, label);
  if (integer < 1) throw new Error(`invalid task control view: ${label}`);
  return integer;
}

const QUEUE_STATUSES = new Set([
  'queued', 'admitted', 'running', 'succeeded', 'failed', 'interrupted', 'cancelled',
]);
const TURN_STATUSES = new Set([
  'admitted', 'dispatching', 'running', 'waiting_approval', 'waiting_hook', 'cancelling',
  'succeeded', 'failed', 'interrupted',
]);
const HOOK_EVENTS = new Set([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'Stop', 'SessionEnd', 'PostToolUseFailure', 'PreCompact', 'PostCompact',
  'SubagentStart', 'SubagentStop',
]);
const DISPATCH_STATES = new Set(['not_dispatched', 'in_flight', 'settled', 'uncertain']);
const STEER_REASONS = new Set([
  'steer_in_flight', 'capability_not_advertised', 'adapter_not_fail_closed',
]);

function validateQueueItem(value: unknown, index: number): PromptQueueItemView {
  const item = record(value);
  if (!item) throw new Error(`invalid task control view: queue.items[${index}]`);
  requiredString(item.queueItemId, `queue.items[${index}].queueItemId`);
  positiveInteger(item.ordinal, `queue.items[${index}].ordinal`);
  requiredString(item.nodeId, `queue.items[${index}].nodeId`);
  if (typeof item.prompt !== 'string') throw new Error(`invalid task control view: queue.items[${index}].prompt`);
  requiredString(item.promptSha256, `queue.items[${index}].promptSha256`);
  if (!Array.isArray(item.referenceIds) || !item.referenceIds.every((id) => typeof id === 'string')) {
    throw new Error(`invalid task control view: queue.items[${index}].referenceIds`);
  }
  if (!Array.isArray(item.extensionInvocationIds) || !item.extensionInvocationIds.every((id) => typeof id === 'string')) {
    throw new Error(`invalid task control view: queue.items[${index}].extensionInvocationIds`);
  }
  if (!['allow', 'deny'].includes(String(item.extensionImplicit))) {
    throw new Error(`invalid task control view: queue.items[${index}].extensionImplicit`);
  }
  if (!QUEUE_STATUSES.has(String(item.status))) {
    throw new Error(`invalid task control view: queue.items[${index}].status`);
  }
  requiredString(item.createdByCommandId, `queue.items[${index}].createdByCommandId`);
  nonNegativeInteger(item.createdAt, `queue.items[${index}].createdAt`);
  nonNegativeInteger(item.updatedAt, `queue.items[${index}].updatedAt`);
  if (item.position !== undefined) positiveInteger(item.position, `queue.items[${index}].position`);
  if (item.admittedTurnId !== undefined) requiredString(item.admittedTurnId, `queue.items[${index}].admittedTurnId`);
  return item as unknown as PromptQueueItemView;
}

function validateTurn(value: unknown): TaskTurnView {
  const turn = record(value);
  if (!turn) throw new Error('invalid task control view: activeTurn');
  requiredString(turn.turnId, 'activeTurn.turnId');
  positiveInteger(turn.ordinal, 'activeTurn.ordinal');
  requiredString(turn.nodeId, 'activeTurn.nodeId');
  nonNegativeInteger(turn.generation, 'activeTurn.generation');
  if (!TURN_STATUSES.has(String(turn.status))) throw new Error('invalid task control view: activeTurn.status');
  if (!DISPATCH_STATES.has(String(turn.dispatchState))) {
    throw new Error('invalid task control view: activeTurn.dispatchState');
  }
  requiredString(turn.promptSha256, 'activeTurn.promptSha256');
  optionalString(turn.queueItemId, 'activeTurn.queueItemId');
  optionalString(turn.provider, 'activeTurn.provider');
  optionalString(turn.model, 'activeTurn.model');
  optionalString(turn.effort, 'activeTurn.effort');
  optionalString(turn.contextRevisionId, 'activeTurn.contextRevisionId');
  optionalString(turn.goalId, 'activeTurn.goalId');
  optionalString(turn.hookActivationId, 'activeTurn.hookActivationId');
  if (turn.reason !== undefined && typeof turn.reason !== 'string') {
    throw new Error('invalid task control view: activeTurn.reason');
  }
  if (turn.startSeq !== undefined) positiveInteger(turn.startSeq, 'activeTurn.startSeq');
  if (turn.endSeq !== undefined) positiveInteger(turn.endSeq, 'activeTurn.endSeq');
  if (turn.startedAt !== undefined) nonNegativeInteger(turn.startedAt, 'activeTurn.startedAt');
  if (turn.endedAt !== undefined) nonNegativeInteger(turn.endedAt, 'activeTurn.endedAt');
  return turn as unknown as TaskTurnView;
}

function validateSteerTarget(value: unknown, index: number): TaskTurnSteerTarget {
  const target = record(value);
  const prefix = `steerTargets[${index}]`;
  if (!target) throw new Error(`invalid task control view: ${prefix}`);
  const allowed = new Set([
    'turnId', 'nodeId', 'backend', 'sessionId', 'dispatchId', 'generation',
    'mode', 'availability', 'reason',
  ]);
  const unknown = Object.keys(target).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`invalid task control view: ${prefix} unknown ${unknown.join(', ')}`);
  requiredString(target.turnId, `${prefix}.turnId`);
  requiredString(target.nodeId, `${prefix}.nodeId`);
  requiredString(target.backend, `${prefix}.backend`);
  requiredString(target.sessionId, `${prefix}.sessionId`);
  requiredString(target.dispatchId, `${prefix}.dispatchId`);
  nonNegativeInteger(target.generation, `${prefix}.generation`);
  if (!['immediate', 'unsupported'].includes(String(target.mode))) {
    throw new Error(`invalid task control view: ${prefix}.mode`);
  }
  if (!['ready', 'busy', 'unsupported'].includes(String(target.availability))) {
    throw new Error(`invalid task control view: ${prefix}.availability`);
  }
  if (target.reason !== undefined && !STEER_REASONS.has(String(target.reason))) {
    throw new Error(`invalid task control view: ${prefix}.reason`);
  }
  if (
    (target.mode === 'immediate' && target.availability === 'ready' && target.reason !== undefined)
    || (target.mode === 'immediate' && target.availability === 'busy' && target.reason !== 'steer_in_flight')
    || (target.mode === 'immediate' && target.availability === 'unsupported')
    || (target.mode === 'unsupported' && (
      target.availability !== 'unsupported'
      || !['capability_not_advertised', 'adapter_not_fail_closed'].includes(String(target.reason))
    ))
  ) throw new Error(`invalid task control view: ${prefix} mode/availability/reason`);
  return target as unknown as TaskTurnSteerTarget;
}

export function validateTaskControlView(value: unknown): TaskControlView {
  const view = record(value);
  const queue = record(view?.queue);
  const capabilities = record(view?.capabilities);
  if (
    view?.protocol !== TASK_CONTROL_PROTOCOL
    || view.version !== TASK_CONTROL_VERSION
    || !queue
    || !capabilities
  ) {
    throw new Error('invalid task control view: protocol');
  }
  requiredString(view.taskId, 'taskId');
  nonNegativeInteger(view.taskRevision, 'taskRevision');
  if (!['running', 'paused'].includes(String(queue.mode))) throw new Error('invalid task control view: queue.mode');
  if (!['eligible', 'paused', 'blocked'].includes(String(queue.admission))) {
    throw new Error('invalid task control view: queue.admission');
  }
  if (queue.reason !== undefined && typeof queue.reason !== 'string') {
    throw new Error('invalid task control view: queue.reason');
  }
  nonNegativeInteger(queue.queued, 'queue.queued');
  if (!Array.isArray(queue.items)) throw new Error('invalid task control view: queue.items');
  const items = queue.items.map(validateQueueItem);
  if (new Set(items.map((item) => item.queueItemId)).size !== items.length) {
    throw new Error('invalid task control view: duplicate queueItemId');
  }
  if (view.activeTurn !== undefined) validateTurn(view.activeTurn);
  if (view.hookBlock !== undefined) {
    const block = record(view.hookBlock);
    if (!block) throw new Error('invalid task control view: hookBlock');
    const unknown = Object.keys(block).filter((key) => !['activationId', 'event', 'reason', 'resolution'].includes(key));
    if (unknown.length > 0) throw new Error(`invalid task control view: hookBlock unknown ${unknown.join(', ')}`);
    requiredString(block.activationId, 'hookBlock.activationId');
    if (!HOOK_EVENTS.has(String(block.event))) throw new Error('invalid task control view: hookBlock.event');
    if (typeof block.reason !== 'string') throw new Error('invalid task control view: hookBlock.reason');
    if (block.resolution !== 'task_stop_only') throw new Error('invalid task control view: hookBlock.resolution');
  }
  const active = record(view.activeTurn);
  if (
    (active?.status === 'waiting_hook') !== (view.hookBlock !== undefined)
    || (view.hookBlock !== undefined && active?.hookActivationId !== record(view.hookBlock)?.activationId)
  ) throw new Error('invalid task control view: waiting_hook/hookBlock identity mismatch');
  if (!Array.isArray(view.steerTargets)) throw new Error('invalid task control view: steerTargets');
  const steerTargets = view.steerTargets.map(validateSteerTarget);
  if (new Set(steerTargets.map((target) => target.dispatchId)).size !== steerTargets.length) {
    throw new Error('invalid task control view: duplicate steer target dispatchId');
  }
  if (new Set(steerTargets.map((target) => `${target.turnId}\0${target.nodeId}`)).size !== steerTargets.length) {
    throw new Error('invalid task control view: duplicate steer turn/node target');
  }
  if (
    steerTargets.length > 0
    && (!view.activeTurn || steerTargets.some((target) => target.turnId !== record(view.activeTurn)?.turnId))
  ) {
    throw new Error('invalid task control view: steer target does not belong to activeTurn');
  }
  if (capabilities.queueItemEdit !== false) throw new Error('invalid task control view: capabilities.queueItemEdit');
  if (!['immediate', 'safe_boundary', 'unsupported'].includes(String(capabilities.steerMode))) {
    throw new Error('invalid task control view: capabilities.steerMode');
  }
  const projectedSteerMode = steerTargets.some((target) => target.mode === 'immediate')
    ? 'immediate'
    : 'unsupported';
  if (capabilities.steerMode !== projectedSteerMode) {
    throw new Error('invalid task control view: capabilities.steerMode does not match steerTargets');
  }
  if (!['turn_native', 'session_cancel', 'unsupported'].includes(String(capabilities.interruptMode))) {
    throw new Error('invalid task control view: capabilities.interruptMode');
  }
  if (!['native', 'replay', 'unsupported'].includes(String(capabilities.sessionResume))) {
    throw new Error('invalid task control view: capabilities.sessionResume');
  }
  if (capabilities.goalMode !== 'host_bound') {
    throw new Error('invalid task control view: capabilities.goalMode');
  }
  if (capabilities.goalAutoDrive !== 'unsupported') {
    throw new Error('invalid task control view: capabilities.goalAutoDrive');
  }
  if (
    !Array.isArray(capabilities.forkModes)
    || !capabilities.forkModes.every((mode) => mode === 'isolated_git_worktree')
    || new Set(capabilities.forkModes).size !== capabilities.forkModes.length
  ) throw new Error('invalid task control view: capabilities.forkModes');
  if (capabilities.sharedWritableFork !== false) {
    throw new Error('invalid task control view: capabilities.sharedWritableFork');
  }
  if (!['manual_fresh_replay', 'unsupported'].includes(String(capabilities.contextCompaction))) {
    throw new Error('invalid task control view: capabilities.contextCompaction');
  }
  if (capabilities.combinedRewind !== false) {
    throw new Error('invalid task control view: capabilities.combinedRewind');
  }
  if (capabilities.hookResolution !== 'task_stop_only') {
    throw new Error('invalid task control view: capabilities.hookResolution');
  }
  nonNegativeInteger(view.updatedAt, 'updatedAt');
  return view as unknown as TaskControlView;
}

function oneLine(value: string, max = 100): string {
  const normalized = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, Math.max(0, max - 1))}…` : normalized;
}

export function formatTaskControlHuman(view: TaskControlView): string {
  const lines = [
    `task ${view.taskId} · revision ${view.taskRevision}`,
    `queue ${view.queue.mode} · admission ${view.queue.admission}${view.queue.reason ? ` (${oneLine(view.queue.reason)})` : ''} · waiting ${view.queue.queued}`,
    `capabilities · steer ${view.capabilities.steerMode} · interrupt ${view.capabilities.interruptMode} · session resume ${view.capabilities.sessionResume} · queue edit unavailable`,
    `lifecycle · goals ${view.capabilities.goalMode}/auto-drive ${view.capabilities.goalAutoDrive}`
      + ` · fork ${view.capabilities.forkModes.join(',') || 'unsupported'} · shared writable unavailable`
      + ` · context ${view.capabilities.contextCompaction} · combined rewind unavailable`
      + ` · hook resolution ${view.capabilities.hookResolution}`,
  ];
  if (view.activeTurn) {
    const turn = view.activeTurn;
    lines.push(
      `active ${turn.turnId} · ${turn.status}/${turn.dispatchState} · node ${turn.nodeId}`
        + `${turn.queueItemId ? ` · queue ${turn.queueItemId}` : ''}`,
    );
  } else {
    lines.push('active (none)');
  }
  if (view.hookBlock) {
    lines.push(
      `HOOK BLOCK ${safeHookInline(view.hookBlock.activationId)} · ${safeHookInline(view.hookBlock.event)}`,
      `    ${safeHookInline(view.hookBlock.reason)} · no retry/waiver; stop task only`,
    );
  }
  if (view.steerTargets.length === 0) {
    lines.push('steer targets (none)');
  } else {
    lines.push(`steer targets ${view.steerTargets.length} · exact live dispatch identities`);
    for (const target of view.steerTargets) {
      lines.push(
        `    ${safeSteerText(target.turnId)}/${safeSteerText(target.nodeId)}`
          + ` · ${safeSteerText(target.backend)} · ${target.mode}/${target.availability}`
          + ` · generation ${target.generation} · session ${safeSteerText(target.sessionId)}`
          + ` · dispatch ${safeSteerText(target.dispatchId)}`
          + `${target.reason ? ` · ${target.reason}` : ''}`,
      );
    }
  }
  const items = [...view.queue.items].sort((left, right) => left.ordinal - right.ordinal);
  if (items.length === 0) lines.push('(no queue items)');
  for (const item of items) {
    lines.push(
      `${item.position === undefined ? '—' : String(item.position).padStart(2)}  #${item.ordinal} ${item.status.padEnd(11)} ${item.queueItemId}`,
    );
    lines.push(`    node ${item.nodeId} · ${oneLine(item.prompt) || '(empty prompt)'}`);
  }
  return `${lines.join('\n')}\n`;
}

export function promptEnqueueResult(receipt: TaskCommandResult): PromptEnqueueResult {
  const result = record(receipt.result);
  if (
    !result
    || typeof result.queueItemId !== 'string'
    || !result.queueItemId
    || !Number.isSafeInteger(result.ordinal)
    || (result.ordinal as number) < 1
    || !Number.isSafeInteger(result.position)
    || (result.position as number) < 1
    || result.status !== 'queued'
    || typeof result.nodeId !== 'string'
    || !result.nodeId
    || typeof result.promptSha256 !== 'string'
    || !Array.isArray(result.referenceIds)
    || !result.referenceIds.every((id) => typeof id === 'string')
    || !Array.isArray(result.invocationIds)
    || !result.invocationIds.every((id) => typeof id === 'string')
  ) {
    throw new Error(`prompt.enqueue command ${receipt.commandId} returned an invalid queue receipt`);
  }
  return result as unknown as PromptEnqueueResult;
}
