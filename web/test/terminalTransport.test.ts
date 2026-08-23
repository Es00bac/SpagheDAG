import assert from "node:assert/strict";
import test from "node:test";
import {
  assessTerminalPollSnapshot,
  createTerminalInputQueue,
  TerminalInputUncertainError,
} from "../src/terminalTransport";
import type { TerminalSnapshot } from "../src/types";

function snapshot(overrides: Partial<TerminalSnapshot> = {}): TerminalSnapshot {
  return {
    id: "terminal-a",
    cwd: "/project",
    shell: "/bin/zsh",
    data: "next",
    cursor: 8,
    reset: false,
    exited: false,
    ...overrides,
  };
}

async function flushQueueMicrotasks(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

test("terminal input chunks and ETX are dispatched in exact per-session order", async () => {
  const started: string[] = [];
  const releases: Array<() => void> = [];
  const queue = createTerminalInputQueue(async (_sessionId, data) => {
    started.push(data);
    await new Promise<void>((resolve) => releases.push(resolve));
  });

  const first = queue.enqueue("generation-1:terminal-a", "terminal-a", "echo test");
  const second = queue.enqueue("generation-1:terminal-a", "terminal-a", "\r");
  const interrupt = queue.enqueue("generation-1:terminal-a", "terminal-a", "\x03");
  await flushQueueMicrotasks();
  assert.deepEqual(started, ["echo test"]);
  releases.shift()?.();
  await first;
  await flushQueueMicrotasks();
  assert.deepEqual(started, ["echo test", "\r"]);
  releases.shift()?.();
  await second;
  await flushQueueMicrotasks();
  assert.deepEqual(started, ["echo test", "\r", "\x03"]);
  releases.shift()?.();
  await interrupt;
  await queue.drain("generation-1:terminal-a");
});

test("a rejected terminal write does not reorder or poison later input", async () => {
  const sent: string[] = [];
  const queue = createTerminalInputQueue(async (_sessionId, data) => {
    sent.push(data);
    if (data === "bad") throw new Error("rejected");
  });
  const rejected = queue.enqueue("one", "terminal-a", "bad");
  const next = queue.enqueue("one", "terminal-a", "after");
  await assert.rejects(rejected, /rejected/);
  await next;
  assert.deepEqual(sent, ["bad", "after"]);
});

test("a timed-out input is never retried or followed by later chunks in that session", async () => {
  const sent: string[] = [];
  let timedOutSignal: AbortSignal | undefined;
  const queue = createTerminalInputQueue(async (_sessionId, data, signal) => {
    sent.push(data);
    timedOutSignal = signal;
    if (data === "first") await new Promise(() => undefined);
  }, { timeoutMs: 10 });

  const uncertain = queue.enqueue("generation-1:terminal-a", "terminal-a", "first");
  const blocked = queue.enqueue("generation-1:terminal-a", "terminal-a", "must-not-send");
  await assert.rejects(uncertain, TerminalInputUncertainError);
  await assert.rejects(blocked, TerminalInputUncertainError);
  await queue.drain("generation-1:terminal-a");
  assert.equal(timedOutSignal?.aborted, true);
  assert.deepEqual(sent, ["first"]);

  await queue.enqueue("generation-2:terminal-b", "terminal-b", "new-session");
  assert.deepEqual(sent, ["first", "new-session"]);
});

test("terminal poll snapshots require the matching session and requested cursor", () => {
  const base = {
    activeSessionId: "terminal-a",
    activeCursor: 4,
    requestedSessionId: "terminal-a",
    requestedCursor: 4,
  };
  assert.deepEqual(assessTerminalPollSnapshot({ ...base, snapshot: snapshot() }), {
    accepted: true,
    cursor: 8,
    reset: false,
  });
  assert.equal(assessTerminalPollSnapshot({ ...base, activeCursor: 6, snapshot: snapshot() }).accepted, false);
  assert.deepEqual(assessTerminalPollSnapshot({ ...base, snapshot: snapshot({ id: "terminal-old" }) }), {
    accepted: false,
    reason: "session_mismatch",
  });
  assert.deepEqual(assessTerminalPollSnapshot({ ...base, snapshot: snapshot({ cursor: 3, data: "old" }) }), {
    accepted: false,
    reason: "cursor_regression",
  });
});

test("reset is the only matching-session exception to cursor monotonicity", () => {
  const decision = assessTerminalPollSnapshot({
    activeSessionId: "terminal-a",
    activeCursor: 12,
    requestedSessionId: "terminal-a",
    requestedCursor: 4,
    snapshot: snapshot({ cursor: 2, reset: true, data: "replacement" }),
  });
  assert.deepEqual(decision, { accepted: true, cursor: 2, reset: true });
  assert.equal(assessTerminalPollSnapshot({
    activeSessionId: "terminal-new",
    activeCursor: 0,
    requestedSessionId: "terminal-a",
    requestedCursor: 4,
    snapshot: snapshot({ cursor: 2, reset: true }),
  }).accepted, false);
});
