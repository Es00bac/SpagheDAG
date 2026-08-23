import type { TerminalSnapshot } from "./types";

export type TerminalSnapshotDecision =
  | { accepted: true; cursor: number; reset: boolean }
  | {
      accepted: false;
      reason:
        | "invalid_snapshot"
        | "session_mismatch"
        | "stale_request"
        | "cursor_regression"
        | "nonadvancing_data";
    };

/**
 * Poll output is append-only. A reset snapshot may replace the output and move
 * the cursor, but it still has to belong to the requested active session.
 */
export function assessTerminalPollSnapshot(input: {
  activeSessionId: string;
  activeCursor: number;
  requestedSessionId: string;
  requestedCursor: number;
  snapshot: TerminalSnapshot;
}): TerminalSnapshotDecision {
  const { snapshot } = input;
  if (
    !snapshot
    || typeof snapshot.id !== "string"
    || !snapshot.id
    || typeof snapshot.data !== "string"
    || typeof snapshot.reset !== "boolean"
    || !Number.isSafeInteger(snapshot.cursor)
    || snapshot.cursor < 0
  ) return { accepted: false, reason: "invalid_snapshot" };

  if (
    !input.activeSessionId
    || input.activeSessionId !== input.requestedSessionId
    || snapshot.id !== input.requestedSessionId
  ) return { accepted: false, reason: "session_mismatch" };

  if (snapshot.reset) return { accepted: true, cursor: snapshot.cursor, reset: true };
  if (input.activeCursor !== input.requestedCursor) return { accepted: false, reason: "stale_request" };
  if (snapshot.cursor < input.requestedCursor) return { accepted: false, reason: "cursor_regression" };
  if (snapshot.data && snapshot.cursor === input.requestedCursor) return { accepted: false, reason: "nonadvancing_data" };
  return { accepted: true, cursor: snapshot.cursor, reset: false };
}

export interface TerminalInputQueue {
  enqueue: (sessionKey: string, sessionId: string, data: string) => Promise<void>;
  drain: (sessionKey: string) => Promise<void>;
}

export class TerminalInputUncertainError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super("Terminal input delivery is uncertain: the request timed out and was not retried.");
    this.name = "TerminalInputUncertainError";
    this.sessionId = sessionId;
  }
}

function boundedInputWrite(
  send: (sessionId: string, data: string, signal: AbortSignal) => Promise<unknown>,
  sessionId: string,
  data: string,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new TerminalInputUncertainError(sessionId));
      controller.abort();
    }, timeoutMs);
    void Promise.resolve()
      .then(() => send(sessionId, data, controller.signal))
      .then(
        () => resolve(),
        (error: unknown) => reject(error),
      )
      .finally(() => clearTimeout(timeout));
  });
}

/** Serializes writes independently per session key, including control bytes. */
export function createTerminalInputQueue(
  send: (sessionId: string, data: string, signal: AbortSignal) => Promise<unknown>,
  options: { timeoutMs?: number } = {},
): TerminalInputQueue {
  const timeoutMs = Math.max(1, options.timeoutMs ?? 5_000);
  const tails = new Map<string, Promise<void>>();
  const uncertain = new Map<string, TerminalInputUncertainError>();
  return {
    enqueue(sessionKey, sessionId, data) {
      const previous = tails.get(sessionKey) ?? Promise.resolve();
      const dispatch = () => {
        const priorUncertainty = uncertain.get(sessionKey);
        if (priorUncertainty) return Promise.reject(priorUncertainty);
        return boundedInputWrite(send, sessionId, data, timeoutMs);
      };
      const current = previous.then(dispatch, dispatch).catch((error: unknown) => {
        if (error instanceof TerminalInputUncertainError) uncertain.set(sessionKey, error);
        throw error;
      });
      const settled = current.then(
        () => undefined,
        () => undefined,
      );
      tails.set(sessionKey, settled);
      void settled.then(() => {
        if (tails.get(sessionKey) === settled) tails.delete(sessionKey);
      });
      return current;
    },
    drain(sessionKey) {
      return tails.get(sessionKey) ?? Promise.resolve();
    },
  };
}
