import WebSocket from 'ws';
import type { RunStreamHandle } from './runStream.js';
import {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type TaskEventEnvelope,
} from './types.js';
import { parseHookLifecycleEvent } from './hooks.js';
import { parseAgentProfileLifecycleEvent } from './agentProfiles.js';

export {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type TaskEventEnvelope,
} from './types.js';

export interface TaskEventStreamOptions {
  /** Last durable sequence already accepted by the caller. */
  afterSeq?: number;
  /** Retries before the first successful connection. Defaults to 6. */
  maxInitialRetries?: number;
  /** Retries after a successful connection. Defaults to unlimited. */
  maxReconnectRetries?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  onReconnect?: (attempt: number, delayMs: number) => void;
  /** Persistent by default; false requests one subscribe-first bounded replay. */
  follow?: boolean;
}

export class TaskEventProtocolError extends Error {
  constructor(message: string) {
    super(`task event protocol error: ${message}`);
    this.name = 'TaskEventProtocolError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredId(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TaskEventProtocolError(`${key} must be a non-empty string`);
  }
  return value;
}

function isIsoTimestamp(value: string): boolean {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (offsetHour > 23 || offsetMinute > 59) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

const STEER_ACTIONS = new Set([
  'steer-prepared', 'steer-dispatched', 'steer-injected', 'steer-rejected', 'steer-uncertain',
]);
const STEER_IDENTITY_KEYS = [
  'type', 'turnId', 'action', 'commandId', 'nodeId', 'promptSha256', 'promptBytes', 'ts',
] as const;
const STEER_DISPATCH_KEYS = ['effectId', 'sessionId', 'backend'] as const;
const STEER_EFFECTIVE_PROMPT_KEYS = [
  'hookActivationId', 'effectivePromptSha256', 'effectivePromptBytes',
] as const;

function validateSteerEffectivePromptEvidence(
  payload: Record<string, unknown>,
  allowed: boolean,
): void {
  const present = STEER_EFFECTIVE_PROMPT_KEYS.filter((key) => Object.hasOwn(payload, key));
  if (!allowed && present.length > 0) {
    throw new TaskEventProtocolError('steer-prepared payload cannot carry post-hook effective prompt evidence');
  }
  if (present.length !== 0 && present.length !== STEER_EFFECTIVE_PROMPT_KEYS.length) {
    throw new TaskEventProtocolError('steer effective prompt evidence must be all-or-none');
  }
  if (present.length === 0) return;
  if (typeof payload.hookActivationId !== 'string' || !/^hookact_[0-9a-f]{64}$/.test(payload.hookActivationId)) {
    throw new TaskEventProtocolError('steer hookActivationId is invalid');
  }
  if (
    typeof payload.effectivePromptSha256 !== 'string'
    || !/^[0-9a-f]{64}$/i.test(payload.effectivePromptSha256)
  ) throw new TaskEventProtocolError('steer effectivePromptSha256 must be SHA-256 hex');
  if (
    !Number.isSafeInteger(payload.effectivePromptBytes)
    || (payload.effectivePromptBytes as number) < 0
  ) throw new TaskEventProtocolError('steer effectivePromptBytes is invalid');
}

function validateSteerEventPayload(envelope: Record<string, unknown>): void {
  const payload = envelope.payload;
  if (!isRecord(payload)) throw new TaskEventProtocolError('steer turn-control payload must be an object');
  const action = String(payload.action);
  if (payload.type !== 'turn-control' || !STEER_ACTIONS.has(action)) {
    throw new TaskEventProtocolError('steer turn-control payload discriminator is invalid');
  }
  const allowed = new Set<string>(STEER_IDENTITY_KEYS);
  const required: string[] = [...STEER_IDENTITY_KEYS];
  if (action !== 'steer-rejected') {
    for (const key of STEER_DISPATCH_KEYS) {
      allowed.add(key);
      required.push(key);
    }
  } else {
    for (const key of STEER_DISPATCH_KEYS) allowed.add(key);
    allowed.add('outcome');
    allowed.add('reason');
    required.push('reason');
  }
  if (action !== 'steer-prepared') {
    for (const key of STEER_EFFECTIVE_PROMPT_KEYS) allowed.add(key);
  }
  if (action === 'steer-injected') {
    allowed.add('outcome');
    allowed.add('delivery');
    required.push('outcome', 'delivery');
  }
  if (action === 'steer-uncertain') {
    allowed.add('reason');
    required.push('reason');
  }
  const unknown = Object.keys(payload).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new TaskEventProtocolError(`steer turn-control payload has unknown fields: ${unknown.join(', ')}`);
  }
  const missing = required.filter((key) => !Object.hasOwn(payload, key));
  if (missing.length > 0) {
    throw new TaskEventProtocolError(`steer turn-control payload is missing fields: ${missing.join(', ')}`);
  }
  const payloadTurnId = requiredId(payload, 'turnId');
  if (payloadTurnId !== envelope.turnId) {
    throw new TaskEventProtocolError('steer turn-control payload turnId does not match its envelope');
  }
  requiredId(payload, 'commandId');
  if (!Number.isSafeInteger(payload.ts) || (payload.ts as number) < 0) {
    throw new TaskEventProtocolError('steer turn-control payload ts must be a non-negative safe integer');
  }
  requiredId(payload, 'nodeId');
  for (const key of STEER_DISPATCH_KEYS) if (payload[key] !== undefined) requiredId(payload, key);
  if (
    payload.promptSha256 !== undefined
    && (typeof payload.promptSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(payload.promptSha256))
  ) throw new TaskEventProtocolError('steer turn-control payload promptSha256 must be SHA-256 hex');
  if (
    payload.promptBytes !== undefined
    && (!Number.isSafeInteger(payload.promptBytes)
      || (payload.promptBytes as number) < 1
      || (payload.promptBytes as number) > 100_000)
  ) throw new TaskEventProtocolError('steer turn-control payload promptBytes is invalid');
  if (payload.outcome !== undefined && !['injected', 'promptRequired'].includes(String(payload.outcome))) {
    throw new TaskEventProtocolError('steer turn-control payload outcome is invalid');
  }
  if (payload.delivery !== undefined && payload.delivery !== 'adapter_accepted') {
    throw new TaskEventProtocolError('steer turn-control payload delivery is invalid');
  }
  if (payload.reason !== undefined && (typeof payload.reason !== 'string' || !payload.reason)) {
    throw new TaskEventProtocolError('steer turn-control payload reason must be a non-empty string');
  }
  if (payload.action === 'steer-injected' && (
    payload.outcome !== 'injected'
    || payload.delivery !== 'adapter_accepted'
    || payload.promptSha256 === undefined
    || payload.promptBytes === undefined
    || payload.effectId === undefined
    || payload.sessionId === undefined
    || payload.nodeId === undefined
  )) {
    throw new TaskEventProtocolError('steer-injected payload lacks exact delivery evidence');
  }
  validateSteerEffectivePromptEvidence(payload, action !== 'steer-prepared');
}

/** Validate a decoded v1 envelope without stripping fields or payload data. */
export function validateTaskEventEnvelope(value: unknown): TaskEventEnvelope {
  if (!isRecord(value)) {
    throw new TaskEventProtocolError('envelope must be a JSON object');
  }
  if (value.protocol !== TASK_EVENT_PROTOCOL) {
    throw new TaskEventProtocolError(
      `unsupported protocol ${JSON.stringify(value.protocol)}; expected ${JSON.stringify(TASK_EVENT_PROTOCOL)}`,
    );
  }
  if (value.version !== TASK_EVENT_VERSION) {
    throw new TaskEventProtocolError(
      `unsupported version ${JSON.stringify(value.version)}; expected ${TASK_EVENT_VERSION}`,
    );
  }

  requiredId(value, 'eventId');
  requiredId(value, 'taskId');
  requiredId(value, 'turnId');
  if (
    value.parentEventId !== null &&
    (typeof value.parentEventId !== 'string' || value.parentEventId.trim().length === 0)
  ) {
    throw new TaskEventProtocolError('parentEventId must be a non-empty string or null');
  }
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1) {
    throw new TaskEventProtocolError('seq must be a positive safe integer');
  }
  if (typeof value.timestamp !== 'string' || !isIsoTimestamp(value.timestamp)) {
    throw new TaskEventProtocolError('timestamp must be an ISO-8601 timestamp');
  }
  if (typeof value.type !== 'string' || value.type.trim().length === 0) {
    throw new TaskEventProtocolError('type must be a non-empty string');
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'payload')) {
    throw new TaskEventProtocolError('payload is required');
  }
  const expectedSchema = `${TASK_EVENT_PROTOCOL}/${value.type}@${TASK_EVENT_VERSION}`;
  if (value.schema !== expectedSchema) {
    throw new TaskEventProtocolError(
      `schema must be ${JSON.stringify(expectedSchema)} for event type ${JSON.stringify(value.type)}`,
    );
  }
  if (value.type === 'turn-control') {
    if (!isRecord(value.payload)) {
      throw new TaskEventProtocolError('turn-control payload must be an object');
    }
    const action = String(value.payload.action);
    if (action.startsWith('steer-')) validateSteerEventPayload(value);
    else if (!['interrupt-requested', 'interrupt-sent'].includes(action)) {
      throw new TaskEventProtocolError('turn-control payload action is invalid');
    }
  }
  if (['hook-activation', 'hook-run', 'hook-decision'].includes(value.type)) {
    try {
      parseHookLifecycleEvent(value.payload);
    } catch (error) {
      throw new TaskEventProtocolError(error instanceof Error ? error.message : String(error));
    }
  }
  if (value.type === 'agent-profile-bound' || value.type === 'agent-lane-result') {
    try {
      const payload = parseAgentProfileLifecycleEvent(value.payload);
      if (payload.turnId !== value.turnId) {
        throw new Error('Agent Profile lifecycle payload turnId does not match its envelope');
      }
    } catch (error) {
      throw new TaskEventProtocolError(error instanceof Error ? error.message : String(error));
    }
  }

  return value as TaskEventEnvelope;
}

export function isTaskEventEnvelope(value: unknown): value is TaskEventEnvelope {
  try {
    validateTaskEventEnvelope(value);
    return true;
  } catch {
    return false;
  }
}

export function taskEventsUrlFor(server: string, taskId: string, afterSeq = 0, follow = true): string {
  const wsBase = server.replace(/^http/i, 'ws');
  const cursor = Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
  return `${wsBase}/ws/tasks/${encodeURIComponent(taskId)}/events?afterSeq=${cursor}&follow=${follow ? 'true' : 'false'}`;
}

/** Resolve only an exact durable v1 cursor. Legacy raw event counts are not seqs. */
export function taskEventCursor(events: unknown[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index];
    if (isRecord(candidate) && candidate.protocol === TASK_EVENT_PROTOCOL) {
      const seq = candidate.seq;
      if (Number.isSafeInteger(seq) && (seq as number) >= 0) return seq as number;
    }
  }
  return 0;
}

function retryableClose(code: number): boolean {
  return code === 1001 || code === 1006 || code === 1011 || code === 1012 || code === 1013;
}

/**
 * Consume the durable v1 event stream with strict sequence validation.
 *
 * The raw line passed to `onEvent` is the validated envelope exactly as it
 * appeared on the wire (apart from its JSONL delimiter), allowing headless
 * output to remain a lossless protocol projection.
 */
export function streamTaskEvents(
  server: string,
  taskId: string,
  onEvent: (envelope: TaskEventEnvelope, rawEnvelope: string) => void,
  onError: (error: Error) => void,
  options: TaskEventStreamOptions = {},
): RunStreamHandle {
  const maxInitialRetries = options.maxInitialRetries ?? 6;
  const maxReconnectRetries = options.maxReconnectRetries ?? Number.POSITIVE_INFINITY;
  const retryDelayMs = Math.max(10, options.retryDelayMs ?? 250);
  const maxRetryDelayMs = Math.max(retryDelayMs, options.maxRetryDelayMs ?? 4_000);
  let lastAcceptedSeq =
    Number.isSafeInteger(options.afterSeq) && (options.afterSeq ?? 0) >= 0
      ? (options.afterSeq as number)
      : 0;
  const acceptedEventIds = new Set<string>();
  const acceptedSeqEventIds = new Map<number, string>();
  let lastAcceptedEventId: string | undefined;

  let socket: WebSocket | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let closedByClient = false;
  let settled = false;
  let connectedOnce = false;
  let retryAttempt = 0;
  let lastError: Error | undefined;
  let resolveDone!: () => void;

  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finish = (): void => {
    if (settled) return;
    settled = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    resolveDone();
  };

  const rejectProtocol = (error: Error): void => {
    if (settled) return;
    const current = socket;
    socket = undefined;
    closedByClient = true;
    try {
      onError(error);
    } finally {
      if (current) {
        try {
          current.close(1002, 'invalid task event stream');
        } catch {
          current.terminate();
        }
      }
      finish();
    }
  };

  const scheduleReconnect = (): void => {
    if (settled || closedByClient) return;
    const maximum = connectedOnce ? maxReconnectRetries : maxInitialRetries;
    if (retryAttempt >= maximum) {
      onError(lastError ?? new Error('task event websocket reconnect attempts exhausted'));
      finish();
      return;
    }
    retryAttempt += 1;
    const delay = Math.min(maxRetryDelayMs, retryDelayMs * 2 ** Math.min(retryAttempt - 1, 8));
    options.onReconnect?.(retryAttempt, delay);
    retryTimer = setTimeout(connect, delay);
  };

  const connect = (): void => {
    if (settled || closedByClient) return;
    retryTimer = undefined;
    const current = new WebSocket(taskEventsUrlFor(server, taskId, lastAcceptedSeq, options.follow !== false));
    socket = current;
    let opened = false;

    current.on('open', () => {
      if (current !== socket || settled) return;
      opened = true;
      connectedOnce = true;
      retryAttempt = 0;
      lastError = undefined;
    });

    current.on('message', (data: WebSocket.RawData) => {
      if (current !== socket || settled) return;
      const text = data.toString();
      for (const line of text.split('\n')) {
        if (settled) break;
        const rawEnvelope = line.trim();
        if (!rawEnvelope) continue;
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawEnvelope);
        } catch {
          rejectProtocol(
            new TaskEventProtocolError(`invalid JSON envelope: ${rawEnvelope.slice(0, 120)}`),
          );
          break;
        }

        let envelope: TaskEventEnvelope;
        try {
          envelope = validateTaskEventEnvelope(decoded);
          if (envelope.taskId !== taskId) {
            throw new TaskEventProtocolError(
              `received taskId ${JSON.stringify(envelope.taskId)} while streaming ${JSON.stringify(taskId)}`,
            );
          }
        } catch (error) {
          rejectProtocol(error instanceof Error ? error : new TaskEventProtocolError(String(error)));
          break;
        }

        if (envelope.seq <= lastAcceptedSeq) {
          const knownEventId = acceptedSeqEventIds.get(envelope.seq);
          if (knownEventId !== undefined && knownEventId !== envelope.eventId) {
            rejectProtocol(
              new TaskEventProtocolError(
                `sequence ${envelope.seq} changed eventId from ${JSON.stringify(knownEventId)} to ${JSON.stringify(envelope.eventId)}`,
              ),
            );
            break;
          }
          // A reconnecting peer may replay the cursor envelope. It is not
          // delivered again, but provides a chain anchor when this consumer
          // started at an externally supplied afterSeq cursor.
          if (envelope.seq === lastAcceptedSeq && knownEventId === undefined) {
            acceptedSeqEventIds.set(envelope.seq, envelope.eventId);
            acceptedEventIds.add(envelope.eventId);
            lastAcceptedEventId = envelope.eventId;
          }
          continue;
        }
        const expectedSeq = lastAcceptedSeq + 1;
        if (envelope.seq !== expectedSeq) {
          rejectProtocol(
            new TaskEventProtocolError(
              `sequence gap for task ${JSON.stringify(taskId)}: expected ${expectedSeq}, received ${envelope.seq}`,
            ),
          );
          break;
        }
        if (acceptedEventIds.has(envelope.eventId)) {
          rejectProtocol(
            new TaskEventProtocolError(
              `eventId ${JSON.stringify(envelope.eventId)} was reused at sequence ${envelope.seq}`,
            ),
          );
          break;
        }
        if (lastAcceptedSeq === 0 && envelope.seq === 1 && envelope.parentEventId !== null) {
          rejectProtocol(
            new TaskEventProtocolError(
              `first event for task ${JSON.stringify(taskId)} must have parentEventId null`,
            ),
          );
          break;
        }
        if (
          lastAcceptedEventId !== undefined &&
          envelope.parentEventId !== lastAcceptedEventId
        ) {
          rejectProtocol(
            new TaskEventProtocolError(
              `parent chain mismatch at sequence ${envelope.seq}: expected ${JSON.stringify(lastAcceptedEventId)}, received ${JSON.stringify(envelope.parentEventId)}`,
            ),
          );
          break;
        }

        lastAcceptedSeq = envelope.seq;
        acceptedEventIds.add(envelope.eventId);
        acceptedSeqEventIds.set(envelope.seq, envelope.eventId);
        lastAcceptedEventId = envelope.eventId;
        onEvent(envelope, rawEnvelope);
      }
    });

    current.on('error', (error: Error) => {
      if (current !== socket || settled || closedByClient) return;
      lastError = error;
    });

    current.on('close', (code: number) => {
      if (current !== socket || settled) return;
      socket = undefined;
      if (closedByClient) {
        finish();
        return;
      }
      if (retryableClose(code)) {
        if (!opened && !lastError) lastError = new Error(`websocket closed with code ${code}`);
        scheduleReconnect();
        return;
      }
      if (code !== 1000 && code !== 1005) {
        onError(lastError ?? new Error(`task event websocket closed with code ${code}`));
      }
      finish();
    });
  };

  connect();

  return {
    done,
    close: () => {
      if (closedByClient || settled) return;
      closedByClient = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      const current = socket;
      socket = undefined;
      if (current) {
        try {
          if (current.readyState === WebSocket.CONNECTING) current.terminate();
          else current.close();
        } catch {
          // already closed
        }
      }
      finish();
    },
  };
}
