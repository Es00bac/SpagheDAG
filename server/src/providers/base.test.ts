import assert from "node:assert/strict";
import test from "node:test";
import { detectLimit, detectProviderUsageLimit } from "./base.js";

test("provider cooldown detection ignores unrelated exceeded warnings", () => {
  const warning = "slow statement: execution time exceeded alert threshold";
  assert.equal(detectLimit(warning), false);
  assert.equal(detectProviderUsageLimit(warning), false);
});

test("turn token limits do not become provider-wide cooldowns", () => {
  assert.equal(detectLimit("ACP turn stopped: max_tokens"), true);
  assert.equal(detectProviderUsageLimit("ACP turn stopped: max_tokens"), false);
  assert.equal(detectLimit("context_length_exceeded"), true);
  assert.equal(detectProviderUsageLimit("context_length_exceeded"), false);
});

test("real quota and rate errors request provider cooldown", () => {
  for (const message of [
    "HTTP 429 rate limit exceeded",
    "weekly usage limit reached",
    "quota exhausted",
    "insufficient credits",
  ]) {
    assert.equal(detectLimit(message), true, message);
    assert.equal(detectProviderUsageLimit(message), true, message);
  }
});
