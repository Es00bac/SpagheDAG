import WebSocket from 'ws';
import { SERVER_DOWN_MSG, type Api } from './api.js';
import { AutomationProtocolError, parseAutomationEvent } from './automations.js';
import type {
  AutomationEventEnvelope,
  AutomationOccurrenceRecord,
  AutomationOccurrenceStatus,
} from './types.js';

export interface AutomationEventStreamHandle {
  done: Promise<void>;
  close(): void;
}

export interface AutomationEventStreamOptions {
  automationId?: string;
  afterCursor?: number;
  afterSeq?: number;
  follow?: boolean;
  maxInitialRetries?: number;
  maxReconnectRetries?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
}

export function automationEventsUrlFor(
  server: string,
  options: Pick<AutomationEventStreamOptions, 'automationId' | 'afterCursor' | 'afterSeq' | 'follow'> = {},
): string {
  const wsBase = server.replace(/^http/i, 'ws');
  const follow = options.follow === false ? 'false' : 'true';
  if (options.automationId) {
    const afterSeq = Math.max(0, Math.trunc(options.afterSeq ?? 0));
    return `${wsBase}/ws/automations/${encodeURIComponent(options.automationId)}/events?afterSeq=${afterSeq}&follow=${follow}`;
  }
  const afterCursor = Math.max(0, Math.trunc(options.afterCursor ?? 0));
  return `${wsBase}/ws/automations/events?afterCursor=${afterCursor}&follow=${follow}`;
}

function retryableClose(code: number): boolean {
  return code === 1001 || code === 1006 || code === 1011 || code === 1012 || code === 1013;
}

/** Durable replay-first Automation V1 event stream with strict identity/cursor checks. */
export function streamAutomationEvents(
  server: string,
  onEvent: (event: AutomationEventEnvelope) => void,
  onError: (error: Error) => void,
  options: AutomationEventStreamOptions = {},
): AutomationEventStreamHandle {
  if (options.automationId && options.afterCursor !== undefined) {
    throw new Error('per-automation streams use afterSeq, not afterCursor');
  }
  if (!options.automationId && options.afterSeq !== undefined) {
    throw new Error('global automation streams use afterCursor, not afterSeq');
  }
  const maxInitialRetries = options.maxInitialRetries ?? 6;
  const maxReconnectRetries = options.maxReconnectRetries ?? Number.POSITIVE_INFINITY;
  const retryDelayMs = Math.max(10, options.retryDelayMs ?? 250);
  const maxRetryDelayMs = Math.max(retryDelayMs, options.maxRetryDelayMs ?? 4_000);
  let lastCursor = Math.max(0, Math.trunc(options.afterCursor ?? 0));
  let lastSeq = Math.max(0, Math.trunc(options.afterSeq ?? 0));
  let socket: WebSocket | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let closedByClient = false;
  let settled = false;
  let connectedOnce = false;
  let retryAttempt = 0;
  let lastError: Error | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const finish = (): void => {
    if (settled) return;
    settled = true;
    if (retryTimer) clearTimeout(retryTimer);
    resolveDone();
  };
  const failProtocol = (error: Error): void => {
    onError(error);
    closedByClient = true;
    socket?.close();
    finish();
  };
  const scheduleReconnect = (): void => {
    if (settled || closedByClient || options.follow === false) return finish();
    const maximum = connectedOnce ? maxReconnectRetries : maxInitialRetries;
    if (retryAttempt >= maximum) {
      onError(lastError ?? new Error('automation event reconnect attempts exhausted'));
      return finish();
    }
    retryAttempt += 1;
    const delay = Math.min(maxRetryDelayMs, retryDelayMs * 2 ** Math.min(retryAttempt - 1, 8));
    retryTimer = setTimeout(connect, delay);
  };
  const connect = (): void => {
    if (settled || closedByClient) return;
    retryTimer = undefined;
    const current = new WebSocket(automationEventsUrlFor(server, {
      ...(options.automationId ? { automationId: options.automationId, afterSeq: lastSeq } : { afterCursor: lastCursor }),
      follow: options.follow,
    }));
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
      for (const line of data.toString().split('\n')) {
        const raw = line.trim();
        if (!raw) continue;
        let event: AutomationEventEnvelope;
        try {
          event = parseAutomationEvent(JSON.parse(raw));
        } catch (error) {
          failProtocol(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if (options.automationId && event.automationId !== options.automationId) {
          failProtocol(new Error('automation event stream returned another automation identity'));
          return;
        }
        const cursor = options.automationId ? event.seq : event.cursor;
        const prior = options.automationId ? lastSeq : lastCursor;
        if (cursor <= prior) {
          failProtocol(new Error(`automation event cursor did not advance (${cursor} <= ${prior})`));
          return;
        }
        if (options.automationId) lastSeq = event.seq;
        else lastCursor = event.cursor;
        onEvent(event);
      }
    });
    current.on('error', (error: Error) => {
      if (current === socket && !settled && !closedByClient) lastError = error;
    });
    current.on('close', (code: number) => {
      if (current !== socket || settled) return;
      socket = undefined;
      if (closedByClient || options.follow === false || code === 1000) return finish();
      if (retryableClose(code) || !opened) return scheduleReconnect();
      onError(lastError ?? new Error(`automation event stream closed (${code})`));
      finish();
    });
  };
  connect();
  return {
    done,
    close(): void {
      if (closedByClient || settled) return;
      closedByClient = true;
      if (retryTimer) clearTimeout(retryTimer);
      socket?.close();
      finish();
    },
  };
}

export const TERMINAL_AUTOMATION_OCCURRENCE_STATUSES = new Set<AutomationOccurrenceStatus>([
  'succeeded', 'failed', 'interrupted', 'needs_attention', 'skipped', 'cancelled',
]);

function assertStableOccurrence(
  initial: AutomationOccurrenceRecord,
  terminal: AutomationOccurrenceRecord,
  event: AutomationEventEnvelope,
): void {
  const payload = event.payload;
  if (payload.type !== 'occurrence-state') {
    throw new AutomationProtocolError('terminal occurrence wait was released by a non-occurrence event');
  }
  const immutable: Array<[string, unknown, unknown]> = [
    ['automationId', initial.automationId, terminal.automationId],
    ['occurrenceId', initial.occurrenceId, terminal.occurrenceId],
    ['definitionRevision', initial.definitionRevision, terminal.definitionRevision],
    ['trigger', initial.trigger, terminal.trigger],
    ['scheduledFor', initial.scheduledFor, terminal.scheduledFor],
    ['scheduledUtc', initial.scheduledUtc, terminal.scheduledUtc],
    ['targetKind', initial.targetKind, terminal.targetKind],
    ['templateDigest', initial.templateDigest, terminal.templateDigest],
    ['selectorDigest', initial.selectorDigest, terminal.selectorDigest],
  ];
  for (const [label, before, after] of immutable) {
    if (before !== after) throw new AutomationProtocolError(`occurrence ${label} changed while waiting`);
  }
  if (terminal.status !== payload.status) {
    throw new AutomationProtocolError('terminal occurrence status differs from its durable terminal event');
  }
  if (
    terminal.definitionRevision !== payload.definitionRevision
    || terminal.trigger !== payload.trigger
    || terminal.scheduledFor !== payload.scheduledFor
  ) {
    throw new AutomationProtocolError('terminal occurrence boundary differs from its durable event');
  }
  for (const coordinate of ['taskId', 'queueItemId', 'turnId'] as const) {
    const before = initial[coordinate];
    const after = terminal[coordinate];
    const eventValue = payload[coordinate];
    if (before !== undefined && before !== after) {
      throw new AutomationProtocolError(`occurrence ${coordinate} changed while waiting`);
    }
    if (eventValue !== undefined && eventValue !== after) {
      throw new AutomationProtocolError(`terminal event ${coordinate} differs from occurrence provenance`);
    }
  }
}

export async function waitForAutomationOccurrence(
  api: Pick<Api, 'automationOccurrence'>,
  server: string,
  occurrenceId: string,
  options: {
    timeoutMs?: number;
    onEvent?: (event: AutomationEventEnvelope) => void;
  } = {},
): Promise<AutomationOccurrenceRecord> {
  const initial = await api.automationOccurrence(occurrenceId);
  if (TERMINAL_AUTOMATION_OCCURRENCE_STATUSES.has(initial.status)) return initial;
  return new Promise<AutomationOccurrenceRecord>((resolve, reject) => {
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      stream.close();
      callback();
    };
    const stream = streamAutomationEvents(server, (event) => {
      options.onEvent?.(event);
      const payload = event.payload;
      if (
        payload.type !== 'occurrence-state'
        || payload.occurrenceId !== occurrenceId
        || !TERMINAL_AUTOMATION_OCCURRENCE_STATUSES.has(payload.status)
      ) return;
      void api.automationOccurrence(occurrenceId).then(
        (record) => {
          try {
            assertStableOccurrence(initial, record, event);
            finish(() => resolve(record));
          } catch (error) {
            finish(() => reject(error));
          }
        },
        (error: unknown) => finish(() => reject(error)),
      );
    }, (error) => finish(() => reject(error)), {
      automationId: initial.automationId,
      afterSeq: 0,
      follow: true,
    });
    if (options.timeoutMs !== undefined) {
      timeout = setTimeout(() => finish(() => reject(new Error(
        `timed out waiting for exact automation occurrence ${occurrenceId}; detached without cancelling it`,
      ))), options.timeoutMs);
    }
  });
}
