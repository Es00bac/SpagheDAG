import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTOMATION_CRON_DIALECT,
  AutomationScheduleError,
  nextAutomationOccurrence,
  normalizeAutomationSchedule,
  previewAutomationSchedule,
} from "./automationSchedule.js";

function cron(expression: string, timezone = "UTC") {
  const schedule = normalizeAutomationSchedule({ kind: "cron", expression, timezone });
  assert.equal(schedule.kind, "cron");
  return schedule;
}

function iso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

test("normalizes a strict RFC 3339 one-shot to epoch milliseconds", () => {
  const schedule = normalizeAutomationSchedule({
    kind: "at",
    at: "2026-08-21T12:34:56.789123456-06:00",
  });
  assert.deepEqual(schedule, {
    kind: "at",
    at: Date.parse("2026-08-21T18:34:56.789Z"),
  });

  const next = nextAutomationOccurrence(schedule, schedule.at - 1);
  assert.equal(next?.scheduledFor, schedule.at);
  assert.equal(next?.timezone, "UTC");
  assert.equal(next?.localDateTime, "2026-08-21T18:34:56.789");
  assert.equal(nextAutomationOccurrence(schedule, schedule.at), null);

  assert.deepEqual(
    normalizeAutomationSchedule({ kind: "at", at: schedule.at }),
    schedule,
    "the public epoch-millisecond input is already canonical",
  );
});

test("rejects ambiguous or normalized-looking one-shot values", () => {
  for (const at of [
    "2026-02-30T00:00:00Z",
    "2026-01-01 00:00:00Z",
    "2026-01-01T00:00:60Z",
    "2026-01-01T00:00:00-00:00",
    "2026-01-01T00:00:00",
  ]) {
    assert.throws(
      () => normalizeAutomationSchedule({ kind: "at", at }),
      (error) => error instanceof AutomationScheduleError && error.code === "schedule_at_invalid",
    );
  }
});

test("canonicalizes numeric cron fields and fixes dialect and DST policy", () => {
  const schedule = cron("00,15-45/15 09-11 * 01,12 0,7");
  assert.deepEqual(schedule, {
    kind: "cron",
    expression: "0,15-45/15 9-11 * 1,12 0",
    timezone: "UTC",
    dialect: AUTOMATION_CRON_DIALECT,
    dstPolicy: { gap: "skip", overlap: "first" },
  });
});

test("every accepted compact range remains within the public canonical bound", () => {
  const schedule = cron("0-59/1 0-23/1 1-31/1 1-12/1 0-7/1");
  assert.equal(schedule.expression, "0-59 0-23 1-31 1-12 0-7");
  assert.ok(schedule.expression.length <= 120);
  assert.deepEqual(normalizeAutomationSchedule(schedule), schedule);
});

test("rejects non-numeric or non-Vixie cron syntax", () => {
  for (const expression of [
    "@daily",
    "0 0 * JAN *",
    "0 0 L * *",
    "0 0 * * MON",
    "0 0 * * 1#2",
    "0 0 * *",
    "0 0 * * * *",
    "*/0 0 * * *",
    "1/2 0 * * *",
    "0 0 20-10 * *",
    "0 0 *,1 * *",
  ]) {
    assert.throws(
      () => normalizeAutomationSchedule({ kind: "cron", expression, timezone: "UTC" }),
      (error) => error instanceof AutomationScheduleError && error.code === "schedule_cron_invalid",
      expression,
    );
  }
});

test("validates and canonicalizes IANA timezone identifiers", () => {
  const direct = cron("0 0 * * *", "America/Denver");
  assert.equal(direct.timezone, "America/Denver");

  const alias = cron("0 0 * * *", "US/Eastern");
  assert.equal(alias.timezone, "America/New_York");

  for (const timezone of ["CST", "+01:00", "Not/A_Real_Zone", " America/Denver"]){
    assert.throws(
      () => normalizeAutomationSchedule({ kind: "cron", expression: "0 0 * * *", timezone }),
      (error) => error instanceof AutomationScheduleError && error.code === "schedule_timezone_invalid",
    );
  }
});

test("preview is strictly after afterMs and bounded to 1-20", () => {
  const schedule = cron("*/15 * * * *");
  assert.equal(schedule.expression, "*/15 * * * *");
  assert.ok(schedule.expression.length <= 120);
  const afterMs = Date.parse("2026-08-21T12:15:00.000Z");
  assert.deepEqual(
    previewAutomationSchedule(schedule, { afterMs, count: 3 }).map((entry) => iso(entry.scheduledFor)),
    [
      "2026-08-21T12:30:00.000Z",
      "2026-08-21T12:45:00.000Z",
      "2026-08-21T13:00:00.000Z",
    ],
  );

  for (const count of [0, 21, 1.5]) {
    assert.throws(
      () => previewAutomationSchedule(schedule, { afterMs, count }),
      (error) => error instanceof AutomationScheduleError && error.code === "schedule_preview_invalid",
    );
  }
});

test("star-bearing DOM/DOW restriction semantics survive canonical round trips", () => {
  const schedule = cron("0 0 */2 * 1");
  assert.equal(schedule.expression, "0 0 */2 * 1");
  const reparsed = normalizeAutomationSchedule(schedule);
  assert.deepEqual(reparsed, schedule);
  assert.deepEqual(
    previewAutomationSchedule(schedule, {
      afterMs: Date.parse("2026-05-11T00:00:00.000Z"),
      count: 3,
    }),
    previewAutomationSchedule(reparsed, {
      afterMs: Date.parse("2026-05-11T00:00:00.000Z"),
      count: 3,
    }),
  );
});

test("uses Vixie DOM/DOW OR semantics only when both fields are restricted", () => {
  const orSchedule = cron("0 0 13 * 1");
  const occurrences = previewAutomationSchedule(orSchedule, {
    afterMs: Date.parse("2026-04-13T00:00:00.000Z"),
    count: 4,
  });
  assert.deepEqual(occurrences.map((entry) => iso(entry.scheduledFor)), [
    "2026-04-20T00:00:00.000Z", // Monday
    "2026-04-27T00:00:00.000Z", // Monday
    "2026-05-04T00:00:00.000Z", // Monday
    "2026-05-11T00:00:00.000Z", // Monday; May 13 follows later
  ]);

  const mondayOnly = cron("0 0 * * 1");
  assert.equal(
    iso(previewAutomationSchedule(mondayOnly, {
      afterMs: Date.parse("2026-05-12T00:00:00.000Z"),
      count: 1,
    })[0]?.scheduledFor ?? Number.NaN),
    "2026-05-18T00:00:00.000Z",
  );

  const domMatch = previewAutomationSchedule(orSchedule, {
    afterMs: Date.parse("2026-05-12T00:00:00.000Z"),
    count: 1,
  });
  assert.equal(iso(domMatch[0]?.scheduledFor ?? Number.NaN), "2026-05-13T00:00:00.000Z");
});

test("skips a nonexistent DST wall minute", () => {
  const schedule = cron("30 2 * * *", "America/New_York");
  const occurrences = previewAutomationSchedule(schedule, {
    afterMs: Date.parse("2026-03-08T00:00:00.000Z"),
    count: 2,
  });
  assert.deepEqual(occurrences.map((entry) => iso(entry.scheduledFor)), [
    "2026-03-09T06:30:00.000Z",
    "2026-03-10T06:30:00.000Z",
  ]);
  assert.equal(occurrences[0]?.localDateTime, "2026-03-09T02:30:00.000");
  assert.equal(occurrences[0]?.utcOffsetMinutes, -240);
});

test("chooses the first DST-overlap instant and never emits the second", () => {
  const schedule = cron("30 1 * * *", "America/New_York");
  const first = nextAutomationOccurrence(schedule, Date.parse("2026-11-01T00:00:00.000Z"));
  assert.equal(iso(first?.scheduledFor ?? Number.NaN), "2026-11-01T05:30:00.000Z");
  assert.equal(first?.utcOffsetMinutes, -240);

  const afterFirst = nextAutomationOccurrence(schedule, Date.parse("2026-11-01T05:45:00.000Z"));
  assert.equal(iso(afterFirst?.scheduledFor ?? Number.NaN), "2026-11-02T06:30:00.000Z");
});

test("supports leap-day schedules over a long but bounded deterministic horizon", () => {
  const schedule = cron("0 0 29 2 *");
  const occurrences = previewAutomationSchedule(schedule, {
    afterMs: Date.parse("2096-03-01T00:00:00.000Z"),
    count: 2,
  });
  assert.deepEqual(occurrences.map((entry) => iso(entry.scheduledFor)), [
    "2104-02-29T00:00:00.000Z",
    "2108-02-29T00:00:00.000Z",
  ]);
});

test("returns a typed horizon error for an impossible cron date", () => {
  const schedule = cron("0 0 31 2 *");
  assert.throws(
    () => previewAutomationSchedule(schedule, {
      afterMs: Date.parse("2026-01-01T00:00:00.000Z"),
      count: 1,
    }),
    (error) => error instanceof AutomationScheduleError && error.code === "schedule_horizon_exceeded",
  );
});
