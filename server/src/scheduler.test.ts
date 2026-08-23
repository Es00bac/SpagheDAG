import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderLimitError, ProviderScheduler } from "./scheduler.js";

test("provider scheduler queues fairly and releases capacity", async () => {
  const scheduler = new ProviderScheduler({ limits: { codex: 1 }, cooldownMs: 1000 });
  const controller = new AbortController();
  const first = await scheduler.acquire("codex", controller.signal);
  let secondAcquired = false;
  const secondPromise = scheduler.acquire("codex", controller.signal).then((release) => {
    secondAcquired = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(secondAcquired, false);
  assert.equal(scheduler.snapshot().find((item) => item.provider === "codex")?.queued, 1);
  first();
  const second = await secondPromise;
  assert.equal(secondAcquired, true);
  second();
});

test("provider scheduler records quota cooldowns", async () => {
  const scheduler = new ProviderScheduler({ cooldownMs: 60_000 });
  scheduler.recordLimit("kimi", "billing cycle exhausted");
  await assert.rejects(
    scheduler.acquire("kimi", new AbortController().signal),
    ProviderLimitError,
  );
  assert.equal(scheduler.snapshot().find((item) => item.provider === "kimi")?.available, false);
  scheduler.clear("kimi");
  const release = await scheduler.acquire("kimi", new AbortController().signal);
  release();
});

test("provider scheduler defers durable state loading until its first operation", () => {
  let loads = 0;
  const cooldownUntil = Date.now() + 60_000;
  const scheduler = new ProviderScheduler({
    initial: () => {
      loads += 1;
      return [{ provider: "glm", cooldownUntil, lastLimitMessage: "demand capacity" }];
    },
  });

  assert.equal(loads, 0);
  const first = scheduler.snapshot().find((item) => item.provider === "glm");
  assert.equal(loads, 1);
  assert.equal(first?.available, false);
  assert.equal(first?.lastLimitMessage, "demand capacity");
  scheduler.snapshot();
  assert.equal(loads, 1);
});
