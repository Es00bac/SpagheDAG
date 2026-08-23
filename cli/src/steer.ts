import { createHash } from 'node:crypto';
import { CLI_EXIT_CODE } from './exitCodes.js';
import type {
  TaskCommandIntent,
  TaskCommandResult,
  TaskControlView,
  TaskTurnSteerEffectivePromptEvidence,
  TaskTurnSteerResult,
  TaskTurnSteerTarget,
} from './types.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const HOOK_ACTIVATION_ID_PATTERN = /^hookact_[0-9a-f]{64}$/;
const FORBIDDEN_STEER_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const EFFECTIVE_PROMPT_FIELDS = [
  'hookActivationId', 'effectivePromptSha256', 'effectivePromptBytes',
] as const;

export class SteerTargetError extends Error {
  readonly exitCode = CLI_EXIT_CODE.INVALID_INPUT;

  constructor(message: string) {
    super(`invalid steer target: ${message}`);
    this.name = 'SteerTargetError';
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function exactKeys(
  source: Record<string, unknown>,
  required: readonly string[],
  label: string,
  optional: readonly string[] = [],
): void {
  const wanted = new Set([...required, ...optional]);
  const extras = Object.keys(source).filter((key) => !wanted.has(key));
  const missing = required.filter((key) => !Object.hasOwn(source, key));
  if (extras.length || missing.length) {
    throw new Error(
      `invalid ${label}:${missing.length ? ` missing ${missing.join(', ')}` : ''}`
        + `${extras.length ? ` unknown ${extras.join(', ')}` : ''}`,
    );
  }
}

function steerEffectivePromptEvidence(
  source: Record<string, unknown>,
  label: string,
): TaskTurnSteerEffectivePromptEvidence {
  const present = EFFECTIVE_PROMPT_FIELDS.filter((field) => Object.hasOwn(source, field));
  if (present.length !== 0 && present.length !== EFFECTIVE_PROMPT_FIELDS.length) {
    throw new Error(`invalid ${label}: effective prompt evidence must be all-or-none`);
  }
  if (present.length === 0) return {};
  if (
    typeof source.hookActivationId !== 'string'
    || !HOOK_ACTIVATION_ID_PATTERN.test(source.hookActivationId)
    || typeof source.effectivePromptSha256 !== 'string'
    || !SHA256_PATTERN.test(source.effectivePromptSha256)
    || !Number.isSafeInteger(source.effectivePromptBytes)
    || (source.effectivePromptBytes as number) < 0
  ) {
    throw new Error(`invalid ${label}: malformed effective prompt evidence`);
  }
  return {
    hookActivationId: source.hookActivationId,
    effectivePromptSha256: source.effectivePromptSha256.toLowerCase(),
    effectivePromptBytes: source.effectivePromptBytes as number,
  };
}

export function canonicalSteerTurnId(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new Error('turn ID must be an exact UUID');
  return value.toLowerCase();
}

export function validateSteerNodeId(value: string): string {
  const normalized = value.trim();
  if (!normalized || Array.from(normalized).length > 300) {
    throw new Error('node ID must contain between 1 and 300 characters');
  }
  return normalized;
}

/** Validate without normalizing: the exact UTF-8 bytes are part of steer ownership. */
export function validateSteerPrompt(value: string): string {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes < 1 || bytes > 100_000 || value.trim().length < 1) {
    throw new Error('steer prompt must contain between 1 and 100000 UTF-8 bytes');
  }
  if (FORBIDDEN_STEER_CONTROLS.test(value)) {
    throw new Error('steer prompt contains a forbidden control character');
  }
  return value;
}

export function steerPromptIdentity(prompt: string): { promptSha256: string; promptBytes: number } {
  validateSteerPrompt(prompt);
  return {
    promptSha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
  };
}

export interface SteerExpectation {
  turnId: string;
  nodeId: string;
  prompt: string;
}

/** Applied means the adapter accepted these exact bytes; it does not prove model consumption. */
export function validateTaskTurnSteerResult(
  receipt: TaskCommandResult,
  expected: SteerExpectation,
): TaskTurnSteerResult {
  if (receipt.intentType !== 'turn.steer' || receipt.status !== 'applied') {
    throw new Error(`turn.steer command ${receipt.commandId} did not return an applied steer receipt`);
  }
  const result = record(receipt.result);
  if (!result) throw new Error(`turn.steer command ${receipt.commandId} returned no result`);
  exactKeys(result, [
    'turnId', 'nodeId', 'sessionId', 'effectId', 'promptSha256', 'promptBytes',
    'outcome', 'delivery',
  ], 'turn.steer result', EFFECTIVE_PROMPT_FIELDS);
  if (
    typeof result.turnId !== 'string'
    || !UUID_PATTERN.test(result.turnId)
    || typeof result.nodeId !== 'string'
    || !result.nodeId
    || typeof result.sessionId !== 'string'
    || !result.sessionId
    || typeof result.effectId !== 'string'
    || !result.effectId
    || typeof result.promptSha256 !== 'string'
    || !SHA256_PATTERN.test(result.promptSha256)
    || !Number.isSafeInteger(result.promptBytes)
    || (result.promptBytes as number) < 1
    || (result.promptBytes as number) > 100_000
    || result.outcome !== 'injected'
    || result.delivery !== 'adapter_accepted'
  ) {
    throw new Error(`turn.steer command ${receipt.commandId} returned an invalid result`);
  }
  const identity = steerPromptIdentity(expected.prompt);
  if (
    result.turnId.toLowerCase() !== canonicalSteerTurnId(expected.turnId)
    || result.nodeId !== validateSteerNodeId(expected.nodeId)
    || result.promptSha256.toLowerCase() !== identity.promptSha256
    || result.promptBytes !== identity.promptBytes
  ) {
    throw new Error(`turn.steer command ${receipt.commandId} returned a result for a different target or prompt`);
  }
  const effectiveEvidence = steerEffectivePromptEvidence(result, 'turn.steer result');
  return {
    ...(result as unknown as TaskTurnSteerResult),
    turnId: result.turnId.toLowerCase(),
    promptSha256: result.promptSha256.toLowerCase(),
    ...effectiveEvidence,
  };
}

export function exactReadySteerTarget(
  control: TaskControlView,
  turnId: string,
  nodeId: string,
): TaskTurnSteerTarget {
  const exactTurnId = canonicalSteerTurnId(turnId);
  const exactNodeId = validateSteerNodeId(nodeId);
  if (!control.activeTurn) throw new SteerTargetError(`task ${control.taskId} has no active turn; nothing was steered`);
  if (control.activeTurn.turnId.toLowerCase() !== exactTurnId) {
    throw new SteerTargetError(
      `turn ${exactTurnId} is not the exact current turn ${control.activeTurn.turnId}; nothing was steered`,
    );
  }
  const target = control.steerTargets.find((candidate) => (
    candidate.turnId.toLowerCase() === exactTurnId && candidate.nodeId === exactNodeId
  ));
  if (!target) {
    throw new SteerTargetError(`node ${exactNodeId} is not an exact live steer target for turn ${exactTurnId}; nothing was steered`);
  }
  if (control.capabilities.steerMode !== 'immediate' || target.mode !== 'immediate') {
    throw new SteerTargetError(`same-turn steering is unsupported for ${exactTurnId}/${exactNodeId}; nothing was queued`);
  }
  if (target.availability !== 'ready') {
    const reason = target.reason ? ` (${target.reason})` : '';
    throw new SteerTargetError(`${exactTurnId}/${exactNodeId} is ${target.availability}${reason}; nothing was queued`);
  }
  return target;
}

export function parseTuiSteerCommand(commandLine: string): SteerExpectation {
  const match = /^\/steer[\t ]+(\S+)[\t ]+(\S+)[\t ]([\s\S]+)$/i.exec(commandLine);
  if (!match) throw new Error('usage: /steer <exact-turn-id> <exact-node-id> <text>');
  return {
    turnId: canonicalSteerTurnId(match[1]!),
    nodeId: validateSteerNodeId(match[2]!),
    prompt: validateSteerPrompt(match[3]!),
  };
}

export function tuiSteerIntent(
  commandLine: string,
): Extract<TaskCommandIntent, { type: 'turn.steer' }> {
  return { type: 'turn.steer', ...parseTuiSteerCommand(commandLine) };
}

export function safeSteerText(value: string, max = 100): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized.length > max ? `${normalized.slice(0, Math.max(0, max - 1))}…` : normalized;
}

export function formatTaskTurnSteerHuman(
  receipt: TaskCommandResult,
  result: TaskTurnSteerResult,
): string {
  const submitted = `submitted raw text ${result.promptBytes} UTF-8 bytes · SHA-256 ${result.promptSha256}`;
  const adapterBound = result.hookActivationId !== undefined
    && result.effectivePromptSha256 !== undefined
    && result.effectivePromptBytes !== undefined
    ? `adapter-bound after hook ${safeSteerText(result.hookActivationId)}: ${result.effectivePromptBytes} UTF-8 bytes`
      + ` · SHA-256 ${result.effectivePromptSha256} · added hook context is not exposed`
    : 'adapter-bound payload unchanged';
  return `steer injected into exact turn ${result.turnId} · node ${safeSteerText(result.nodeId)}`
    + ` · session ${safeSteerText(result.sessionId)} · effect ${safeSteerText(result.effectId)}`
    + ` · command ${receipt.commandId}`
    + `\n${submitted}`
    + `\n${adapterBound}`
    + '\nadapter acceptance is delivery evidence, not proof that the model consumed the text\n';
}
