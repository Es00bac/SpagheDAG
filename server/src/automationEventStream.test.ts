import assert from "node:assert/strict";
import test from "node:test";
import { streamAutomationEvents } from "./automationEventStream.js";
import type { AutomationEventEnvelope } from "./types.js";

function event(position: number, automationId: string): AutomationEventEnvelope {
  return {
    protocol: "spaghedag.automation-events",
    version: 1,
    cursor: position,
    seq: position,
    eventId: `event-${automationId}-${position}`,
    automationId,
    timestamp: new Date(position).toISOString(),
    type: "automation-state",
    payload: {
      type: "automation-state",
      action: "updated",
      status: "active",
      definitionRevision: 1,
      ts: position,
    },
    notification: false,
    schema: "spaghedag.automation-events/automation-state@1",
  };
}

for (const scoped of [false, true]) {
  test(`automation ${scoped ? "per-definition" : "global"} stream de-duplicates a >1000 subscribe-first replay in constant-space order`, () => {
    const automationId = "30000000-0000-4000-8000-000000009001";
    const history = Array.from({ length: 1_505 }, (_, index) => event(index + 1, automationId));
    const postReplay = event(1_506, automationId);
    let listener: ((value: AutomationEventEnvelope) => void) | undefined;
    let injected = false;
    let unsubscribed = 0;
    let closed = 0;
    const sent: AutomationEventEnvelope[] = [];
    streamAutomationEvents({
      send: (value) => sent.push(value),
      close: () => { closed += 1; },
      onClose: () => undefined,
    }, {
      ...(scoped ? { automationId } : {}),
      after: 0,
      follow: false,
    }, {
      subscribe: (_scope, next) => {
        listener = next;
        return () => { unsubscribed += 1; };
      },
      list: (_scope, after, limit) => {
        if (!injected) {
          injected = true;
          // One pending event will later be part of durable replay; the other
          // is newer than the replay high-water and must be delivered once.
          listener!(history[1_199]!);
          listener!(postReplay);
        }
        return history.filter((value) => (scoped ? value.seq : value.cursor) > after).slice(0, limit);
      },
    });
    assert.equal(sent.length, 1_506);
    assert.equal(new Set(sent.map((value) => value.eventId)).size, 1_506);
    assert.deepEqual(sent.map((value) => scoped ? value.seq : value.cursor),
      Array.from({ length: 1_506 }, (_, index) => index + 1));
    assert.equal(unsubscribed, 1);
    assert.equal(closed, 1);
  });
}
