import assert from "node:assert/strict";
import test from "node:test";
import { getRunTaskEventSuffix } from "../src/api";
import {
  mergeTaskEventEnvelopeLedger,
  mergeTaskEventEnvelopes,
  parseTaskEventEnvelope,
  type RawTaskEvent,
} from "../src/taskEvents";
import type { TaskEventEnvelope } from "../src/types";

const taskId = "task/external-continuation";

function envelope(seq: number, payload: RawTaskEvent): TaskEventEnvelope<RawTaskEvent> {
  return {
    protocol: "spaghedag.task-events",
    version: 1,
    eventId: `event-${seq}`,
    taskId,
    turnId: seq < 3 ? "turn-original" : "turn-external",
    seq,
    parentEventId: seq === 1 ? null : `event-${seq - 1}`,
    timestamp: new Date(1_787_300_000_000 + seq).toISOString(),
    type: payload.type,
    payload,
    schema: `spaghedag.task-events/${payload.type}@1`,
  };
}

test("durable event suffix merge deduplicates replay and preserves sequence order", () => {
  const existing = [{ type: "node-start", marker: "first" }];
  const duplicate = envelope(1, { type: "node-start", marker: "duplicate" });
  const delivered = envelope(2, { type: "extension-invocation", phase: "delivered", invocationId: "invocation-new" });
  const completed = envelope(3, { type: "extension-invocation", phase: "completed", invocationId: "invocation-new" });
  const merged = mergeTaskEventEnvelopes(existing, 1, [duplicate, delivered, completed]);
  assert.equal(merged.acceptedSeq, 3);
  assert.equal(merged.appended, 2);
  assert.deepEqual(merged.events.map((event) => event.marker ?? event.phase), ["first", "delivered", "completed"]);
  assert.throws(
    () => mergeTaskEventEnvelopes(existing, 1, [envelope(3, { type: "future-event" })]),
    /expected sequence 2, received 3/i,
  );
});

test("the v1 ledger retains exact event and turn identity while deduplicating replay", () => {
  const first = envelope(1, { type: "prompt-queue", action: "enqueued", queueItemId: "queue-1" });
  const second = envelope(2, { type: "turn-state", turnId: "turn-original", status: "running" });
  const initial = mergeTaskEventEnvelopeLedger([], [first, second]);
  const replayed = mergeTaskEventEnvelopeLedger(initial.envelopes, [second]);
  assert.equal(initial.acceptedSeq, 2);
  assert.equal(initial.appended, 2);
  assert.equal(replayed.appended, 0);
  assert.deepEqual(initial.envelopes.map(({ eventId, turnId, seq }) => ({ eventId, turnId, seq })), [
    { eventId: "event-1", turnId: "turn-original", seq: 1 },
    { eventId: "event-2", turnId: "turn-original", seq: 2 },
  ]);
  assert.throws(
    () => mergeTaskEventEnvelopeLedger([first], [envelope(3, { type: "turn-end" })]),
    /expected sequence 2, received 3/i,
  );
});

test("exact task-event suffix retrieval stops only at the first durable 404", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/events/6")) {
      return new Response(JSON.stringify(envelope(6, { type: "extension-invocation", phase: "completed", invocationId: "invocation-new" })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "task event not found" }), {
      status: 404,
      statusText: "Not Found",
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const suffix = await getRunTaskEventSuffix(taskId, 5);
    assert.deepEqual(suffix.map((event) => event.seq), [6]);
    assert.deepEqual(requested, [
      "/api/runs/task%2Fexternal-continuation/events/6",
      "/api/runs/task%2Fexternal-continuation/events/7",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact task-event retrieval rejects malformed envelopes", () => {
  assert.throws(
    () => parseTaskEventEnvelope({ ...envelope(1, { type: "node-start" }), schema: "spaghedag.task-events/wrong@1" }, taskId),
    /schema/i,
  );
});
