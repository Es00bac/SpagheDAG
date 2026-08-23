import WebSocket from 'ws';
import { SERVER_DOWN_MSG } from './api.js';
import type { WsEvent } from './types.js';

export interface RunStreamHandle {
  /** Resolves when the stream reaches a terminal close or is closed locally. */
  done: Promise<void>;
  close(): void;
}

export interface RunStreamOptions {
  /**
   * Number of already-persisted events after which the first connection begins.
   * Continuations use this cursor to bypass previous turns (including their
   * old run-end event) while retaining the server's replay-first protocol.
   */
  skipEvents?: number;
  /** Retries before the first successful connection. Defaults to 6. */
  maxInitialRetries?: number;
  /**
   * Retries after a connection has succeeded. Long-running tasks default to
   * retrying indefinitely; callers can cap this for tests or batch systems.
   */
  maxReconnectRetries?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  onReconnect?: (attempt: number, delayMs: number) => void;
}

export function wsUrlFor(server: string, runId: string, after = 0): string {
  const wsBase = server.replace(/^http/i, 'ws');
  return `${wsBase}/ws/runs/${encodeURIComponent(runId)}?after=${Math.max(0, Math.trunc(after))}`;
}

function retryableClose(code: number): boolean {
  // 1001 is a server going away; 1006 is an abnormal/network close; and the
  // 1011-1013 family represents a transient server failure or restart.
  return code === 1001 || code === 1006 || code === 1011 || code === 1012 || code === 1013;
}

/**
 * Connect to ws://<server>/ws/runs/:runId and dispatch parsed JSON events.
 *
 * The server accepts a durable `after` event cursor. This client advances that
 * cursor after every parsed event and reconnects from the next unseen event,
 * so fresh events are delivered once even when a long-running task outlives
 * the socket or server process.
 *
 * The contract says "JSON lines", so a message may carry several
 * newline-separated events — split before parsing.
 */
export function streamRun(
  server: string,
  runId: string,
  onEvent: (ev: WsEvent) => void,
  onError: (err: Error) => void,
  options: RunStreamOptions = {},
): RunStreamHandle {
  const maxInitialRetries = options.maxInitialRetries ?? 6;
  const maxReconnectRetries = options.maxReconnectRetries ?? Number.POSITIVE_INFINITY;
  const retryDelayMs = Math.max(10, options.retryDelayMs ?? 250);
  const maxRetryDelayMs = Math.max(retryDelayMs, options.maxRetryDelayMs ?? 4_000);

  // The count is both our replay cursor and the number of durable events that
  // should exist server-side. It intentionally includes skipped prior turns.
  let seenEvents = Math.max(0, Math.trunc(options.skipEvents ?? 0));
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

  const scheduleReconnect = (): void => {
    if (settled || closedByClient) return;
    const maximum = connectedOnce ? maxReconnectRetries : maxInitialRetries;
    if (retryAttempt >= maximum) {
      onError(lastError ?? new Error('websocket reconnect attempts exhausted'));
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
    const current = new WebSocket(wsUrlFor(server, runId, seenEvents));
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
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          onError(new Error(`unparseable WS message: ${trimmed.slice(0, 120)}`));
          continue;
        }
        const record = parsed as { type?: unknown; message?: unknown };
        if (record.type === 'error') {
          onError(new Error(typeof record.message === 'string' ? record.message : 'run stream error'));
          continue;
        }
        seenEvents += 1;
        onEvent(parsed as WsEvent);
      }
    });

    current.on('error', (err: Error) => {
      if (current !== socket || settled || closedByClient) return;
      // `ws` follows an error with close. Save the cause and let close decide
      // whether the failure is transient; this avoids alarming users for a
      // reconnect that succeeds a moment later.
      lastError = err;
    });

    current.on('close', (code: number) => {
      if (current !== socket || settled) return;
      socket = undefined;
      if (closedByClient) {
        finish();
        return;
      }
      if (retryableClose(code)) {
        // A failed handshake never reached `open`; after a previously healthy
        // connection, abnormal closes are retried for long-horizon work.
        if (!opened && !lastError) lastError = new Error(`websocket closed with code ${code}`);
        scheduleReconnect();
        return;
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

/** Error text for a WS connection failure (server down case gets the friendly hint). */
export function wsErrorMessage(err: Error): string {
  const msg = err.message || '';
  if (msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND') || msg.includes('EAI_AGAIN')) {
    return SERVER_DOWN_MSG;
  }
  return `websocket error: ${msg}`;
}
