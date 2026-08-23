import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { DurableStore } from "../durableStore.js";
import { installDurableStoreForTests } from "../store.js";
import type { Graph, RunRecord, WsEvent } from "../types.js";
import { ApprovalBroker } from "./approvals.js";
import { getAcpAdapterProfile } from "./profiles.js";
import {
  AcpChunkCoalescer,
  AcpRuntimeManager,
  AcpToolCallLifecycle,
  normalizeAcpUpdateForTest,
  policySessionMode,
  policySessionDowngrade,
} from "./runtime.js";

test("provider tool terminal observation deduplicates status and includes preceding late patches", () => {
  const lifecycle = new AcpToolCallLifecycle();
  lifecycle.observe({
    sessionUpdate: "tool_call",
    toolCallId: "tool-1",
    title: "tool",
    kind: "other",
    status: "in_progress",
    rawInput: { query: "one" },
  } as never);
  lifecycle.observe({
    sessionUpdate: "tool_call_update",
    toolCallId: "tool-1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "first" } }],
  } as never);
  // ACP patch streams may repeat the terminal status, then send one more
  // status-omitted output fragment before the prompt response drains.
  lifecycle.observe({
    sessionUpdate: "tool_call_update",
    toolCallId: "tool-1",
    status: "completed",
  } as never);
  lifecycle.observe({
    sessionUpdate: "tool_call_update",
    toolCallId: "tool-1",
    rawOutput: { result: "late complete value" },
  } as never);
  assert.deepEqual(lifecycle.takeTerminalObservations(), [{
    toolCallId: "tool-1",
    status: "completed",
    input: { query: "one" },
    output: { result: "late complete value" },
  }]);
  assert.deepEqual(lifecycle.takeTerminalObservations(), []);
  assert.equal(lifecycle.terminalError(), undefined);
});

const graph: Graph = {
  id: "test",
  name: "Test",
  nodes: [],
  edges: [],
};

function runRecord(id: string): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt: "test",
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: Date.now(),
  };
}

function fakeToolLifecycleAdapter(directory: string): string {
  const fixture = fileURLToPath(new URL("../fixtures/fakeToolLifecycleAcpAgent.mjs", import.meta.url));
  const executable = path.join(directory, "fake-tool-lifecycle-acp");
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, { mode: 0o755 });
  return executable;
}

test("durable store preserves event order and marks interrupted runs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spaghedag-store-"));
  const store = new DurableStore(path.join(dir, "state.sqlite"));
  try {
    const run = runRecord("run-1");
    store.saveRun(run);
    const first: WsEvent = { type: "text", nodeId: "agent", delta: "one" };
    const second: WsEvent = { type: "text", nodeId: "agent", delta: "two" };
    assert.equal(store.appendRunEvent(run.id, first), 1);
    assert.equal(store.appendRunEvent(run.id, second), 2);
    assert.deepEqual(store.listRunEvents(run.id), [first, second]);
    assert.deepEqual(store.markRunningRunsInterrupted(), [run.id]);
    const interrupted = store.getRun(run.id);
    assert.equal(interrupted?.status, "interrupted");
    assert.equal(interrupted?.updatedAt, interrupted?.endedAt);
    store.saveProviderState({
      provider: "kimi",
      cooldownUntil: 1234,
      lastLimitAt: 1200,
      lastLimitMessage: "quota exhausted",
    });
    assert.deepEqual(store.listProviderStates(), [
      {
        provider: "kimi",
        cooldownUntil: 1234,
        lastLimitAt: 1200,
        lastLimitMessage: "quota exhausted",
      },
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subscription profiles remove ambient metered API overrides", () => {
  const previous = {
    openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
    base: process.env.ANTHROPIC_BASE_URL,
    safeMode: process.env.CLAUDE_CODE_SAFE_MODE,
  };
  process.env.OPENAI_API_KEY = "should-not-leak";
  process.env.ANTHROPIC_API_KEY = "should-not-leak";
  process.env.ANTHROPIC_BASE_URL = "https://metered.invalid";
  process.env.CLAUDE_CODE_SAFE_MODE = "1";
  try {
    assert.equal(getAcpAdapterProfile("codex").env.OPENAI_API_KEY, undefined);
    const claude = getAcpAdapterProfile("claude").env;
    assert.equal(claude.ANTHROPIC_API_KEY, undefined);
    assert.equal(claude.ANTHROPIC_BASE_URL, undefined);
    assert.equal(claude.CLAUDE_CODE_SAFE_MODE, undefined);
  } finally {
    if (previous.openai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous.openai;
    if (previous.anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous.anthropic;
    if (previous.base === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previous.base;
    if (previous.safeMode === undefined) delete process.env.CLAUDE_CODE_SAFE_MODE;
    else process.env.CLAUDE_CODE_SAFE_MODE = previous.safeMode;
  }
});

test("same-turn steering is exposed only by the audited live contract and never creates a second prompt", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-steer-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
  const previousSteering = process.env.SPAGHEDAG_FAKE_ACP_STEERING;
  const previousCapture = process.env.SPAGHEDAG_FAKE_ACP_STEERING_CAPTURE;
  const capture = path.join(directory, "steering.jsonl");
  const runtime = new AcpRuntimeManager({}, () => "claude_prompt_required_v1");
  const taskId = randomUUID();
  const turnId = randomUUID();
  const key = `${taskId}:agent`;
  process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  process.env.SPAGHEDAG_FAKE_ACP_STEERING = "1";
  process.env.SPAGHEDAG_FAKE_ACP_STEERING_CAPTURE = capture;
  store.saveRun(runRecord(taskId));
  store.beginExecutionGeneration({ taskId, graph });
  try {
    // An overridden command never inherits production safety from the backend
    // name; the constructor override above is an explicit fixture-only seam.
    assert.equal(getAcpAdapterProfile("claude").steeringContract, "unsupported");
    const turn = runtime.runTurn({
      key,
      runId: taskId,
      turnId,
      nodeId: "agent",
      backend: "claude",
      cwd: directory,
      prompt: "wait-for-steer",
      signal: new AbortController().signal,
      emit: () => undefined,
    });
    let target;
    // Fixture adapter spawn can exceed a tight window under parallel suite
    // load; poll against a wall-clock deadline instead of a fixed count.
    const steerDeadline = Date.now() + 15_000;
    while (Date.now() < steerDeadline) {
      target = runtime.getSteerTarget(taskId, turnId, "agent");
      if (target) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(target, "live steer target was not projected");
    assert.equal(target.mode, "immediate");
    assert.equal(target.availability, "ready");
    let crossed = 0;
    const response = await runtime.steerExact(target, "exact injected 🚀", (evidence) => {
      crossed += 1;
      assert.equal(evidence.promptBytes, Buffer.byteLength("exact injected 🚀", "utf8"));
      assert.equal(evidence.promptSha256, createHash("sha256").update("exact injected 🚀").digest("hex"));
      assert.equal(runtime.getSteerTarget(taskId, turnId, "agent")?.availability, "busy");
    });
    assert.deepEqual(response, { outcome: "injected" });
    assert.equal(crossed, 1);
    const result = await turn;
    assert.equal(result.status, "ok", result.error);
    assert.equal(result.text, "steered:exact injected 🚀");
    assert.equal(runtime.getSteerTarget(taskId, turnId, "agent"), undefined);
    const requests = readFileSync(capture, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(requests, [{
      sessionId: target.sessionId,
      idleBehavior: "promptRequired",
      text: "exact injected 🚀",
      activePrompt: true,
    }]);
  } finally {
    await runtime.shutdown();
    restoreStore();
    store.close();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
    else process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND = previousCommand;
    if (previousSteering === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_STEERING;
    else process.env.SPAGHEDAG_FAKE_ACP_STEERING = previousSteering;
    if (previousCapture === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_STEERING_CAPTURE;
    else process.env.SPAGHEDAG_FAKE_ACP_STEERING_CAPTURE = previousCapture;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stock Claude ACP accepts one same-turn steer without allocating another provider turn", {
  skip: process.env.SPAGHEDAG_LIVE_CLAUDE_STEER !== "1",
  timeout: 60_000,
}, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-live-claude-steer-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
  delete process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
  const runtime = new AcpRuntimeManager();
  const taskId = randomUUID();
  const turnId = randomUUID();
  const events: WsEvent[] = [];
  const controller = new AbortController();
  store.saveRun(runRecord(taskId));
  store.beginExecutionGeneration({ taskId, graph });
  try {
    assert.equal(getAcpAdapterProfile("claude").steeringContract, "claude_prompt_required_v1");
    const turn = runtime.runTurn({
      key: `${taskId}:agent`,
      runId: taskId,
      turnId,
      nodeId: "agent",
      backend: "claude",
      cwd: directory,
      prompt: "Begin a long numbered analysis. Stay in this response and obey same-turn steering text when it arrives.",
      permissionPolicy: "deny",
      signal: controller.signal,
      emit: (event) => events.push(event),
    });
    let target;
    for (let attempt = 0; attempt < 12_000; attempt += 1) {
      target = runtime.getSteerTarget(taskId, turnId, "agent");
      if (target) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(target, "stock Claude did not expose its initialized active dispatch");
    assert.equal(target.mode, "immediate");
    let dispatchBoundaries = 0;
    const response = await runtime.steerExact(
      target,
      "Instead, finish this same response with the exact marker LIVE_CLAUDE_STEER_OK.",
      () => { dispatchBoundaries += 1; },
    );
    assert.deepEqual(response, { outcome: "injected" });
    assert.equal(dispatchBoundaries, 1);
    // Adapter acceptance is the contract boundary. Do not claim model
    // consumption, and do not make this smoke wait on arbitrary answer length.
    controller.abort();
    await turn;
    assert.equal(events.filter((event) => event.type === "agent-session").length, 1);
    assert.equal(runtime.getSteerTarget(taskId, turnId, "agent"), undefined);
  } finally {
    controller.abort();
    await runtime.shutdown();
    restoreStore();
    store.close();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
    else process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND = previousCommand;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Claude ACP excludes ambient setting sources while preserving session-scoped configuration", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-claude-session-meta-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
  const previousRequestCapture = process.env.SPAGHEDAG_FAKE_ACP_SESSION_REQUEST_CAPTURE;
  const previousLoadOnly = process.env.SPAGHEDAG_FAKE_ACP_LOAD_ONLY;
  const requestCapture = path.join(directory, "session-requests.jsonl");
  const firstRuntime = new AcpRuntimeManager();
  const resumedRuntime = new AcpRuntimeManager();
  const loadedRuntime = new AcpRuntimeManager();
  const taskId = randomUUID();
  const key = `${taskId}:agent`;
  process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  process.env.SPAGHEDAG_FAKE_ACP_SESSION_REQUEST_CAPTURE = requestCapture;
  delete process.env.SPAGHEDAG_FAKE_ACP_LOAD_ONLY;
  store.saveRun(runRecord(taskId));
  store.beginExecutionGeneration({ taskId, graph });
  const runTurn = (runtime: AcpRuntimeManager, prompt: string) => runtime.runTurn({
    key,
    runId: taskId,
    turnId: randomUUID(),
    nodeId: "agent",
    backend: "claude",
    cwd: directory,
    prompt,
    signal: new AbortController().signal,
    emit: () => undefined,
  });
  try {
    assert.equal((await runTurn(firstRuntime, "tool-free first Claude turn")).status, "ok");
    await firstRuntime.shutdown();
    assert.equal((await runTurn(resumedRuntime, "tool-free restored Claude turn")).status, "ok");
    await resumedRuntime.shutdown();
    process.env.SPAGHEDAG_FAKE_ACP_LOAD_ONLY = "1";
    assert.equal((await runTurn(loadedRuntime, "tool-free loaded Claude turn")).status, "ok");
    const requests = readFileSync(requestCapture, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    assert.deepEqual(requests, [
      {
        method: "new",
        _meta: { claudeCode: { options: { settingSources: [] } } },
      },
      {
        method: "resume",
        _meta: { claudeCode: { options: { settingSources: [] } } },
      },
      {
        method: "load",
        _meta: { claudeCode: { options: { settingSources: [] } } },
      },
    ]);
  } finally {
    await firstRuntime.shutdown();
    await resumedRuntime.shutdown();
    await loadedRuntime.shutdown();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND;
    else process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND = previousCommand;
    if (previousRequestCapture === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_SESSION_REQUEST_CAPTURE;
    else process.env.SPAGHEDAG_FAKE_ACP_SESSION_REQUEST_CAPTURE = previousRequestCapture;
    if (previousLoadOnly === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_LOAD_ONLY;
    else process.env.SPAGHEDAG_FAKE_ACP_LOAD_ONLY = previousLoadOnly;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("approval broker pauses and resolves with an advertised option", async () => {
  const broker = new ApprovalBroker();
  const controller = new AbortController();
  const events: WsEvent[] = [];
  const params: RequestPermissionRequest = {
    sessionId: "session-1",
    toolCall: { toolCallId: "tool-1", title: "Write file" },
    options: [
      { optionId: "yes", name: "Allow once", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ],
  };
  const response = broker.request({
    runId: "run-1",
    nodeId: "node-1",
    policy: "ask",
    params,
    signal: controller.signal,
    emit: (event) => events.push(event),
  });
  const pending = broker.list("run-1");
  assert.equal(pending.length, 1);
  assert.equal(broker.resolve(pending[0]!.requestId, "yes"), true);
  assert.deepEqual(await response, { outcome: { outcome: "selected", optionId: "yes" } });
  assert.deepEqual(events.map((event) => event.type), [
    "approval-request",
    "approval-resolved",
  ]);
});

test("ACP text update normalization keeps typed session events", () => {
  assert.deepEqual(
    normalizeAcpUpdateForTest({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello" },
    }),
    { kind: "agent_message_chunk", text: "hello" },
  );
});

function fakeCoalescerTimers(): {
  scheduled: Array<() => void>;
  cancelled: unknown[];
  options: { schedule: (callback: () => void, ms: number) => unknown; cancel: (handle: unknown) => void };
} {
  const scheduled: Array<() => void> = [];
  const cancelled: unknown[] = [];
  return {
    scheduled,
    cancelled,
    options: {
      schedule: (callback) => {
        scheduled.push(callback);
        return scheduled.length;
      },
      cancel: (handle) => {
        cancelled.push(handle);
      },
    },
  };
}

test("ACP chunk coalescer merges thousands of one-character fragments with exact content", () => {
  const events: WsEvent[] = [];
  const timers = fakeCoalescerTimers();
  const coalescer = new AcpChunkCoalescer("agent", (event) => events.push(event), {
    maxChars: 1000,
    maxMs: 10,
    ...timers.options,
  });
  const textChars = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(97 + (i % 26)));
  for (const char of textChars) coalescer.pushText(char);
  const textEvents = events.filter((event) => event.type === "text");
  assert.equal(textEvents.length, 3);
  for (const event of textEvents) {
    assert.equal(event.type === "text" ? event.delta.length : 0, 1000);
  }
  assert.equal(
    textEvents.map((event) => (event.type === "text" ? event.delta : "")).join(""),
    textChars.join(""),
  );

  const thoughtChars = Array.from({ length: 2500 }, (_, i) => String.fromCharCode(48 + (i % 10)));
  for (const char of thoughtChars) coalescer.pushThought(char);
  coalescer.flushPending();
  const thoughtEvents = events.filter((event) => event.type === "agent-thought");
  assert.equal(thoughtEvents.length, 3);
  assert.deepEqual(
    thoughtEvents.map((event) => (event.type === "agent-thought" ? String(event.content).length : 0)),
    [1000, 1000, 500],
  );
  assert.equal(
    thoughtEvents.map((event) => (event.type === "agent-thought" ? event.content : "")).join(""),
    thoughtChars.join(""),
  );
  // A bound-triggered flush must disarm the latency timer: replaying every
  // scheduled callback afterwards may not emit anything.
  for (const callback of timers.scheduled.splice(0)) callback();
  assert.equal(events.length, 6);
});

test("ACP chunk coalescer flushes pending content in arrival order at semantic boundaries", () => {
  const events: WsEvent[] = [];
  const timers = fakeCoalescerTimers();
  const coalescer = new AcpChunkCoalescer("agent", (event) => events.push(event), {
    maxChars: 4096,
    maxMs: 10,
    ...timers.options,
  });
  coalescer.pushText("ab");
  coalescer.pushThought("cd");
  coalescer.pushText("ef");
  assert.equal(events.length, 0);
  coalescer.flushPending();
  assert.deepEqual(events, [
    { type: "text", nodeId: "agent", delta: "ab" },
    { type: "agent-thought", nodeId: "agent", content: "cd" },
    { type: "text", nodeId: "agent", delta: "ef" },
  ]);
});

test("ACP chunk coalescer latency timer flushes without wall-clock and clear() detaches", () => {
  const events: WsEvent[] = [];
  const timers = fakeCoalescerTimers();
  const coalescer = new AcpChunkCoalescer("agent", (event) => events.push(event), {
    maxChars: 4096,
    maxMs: 10,
    ...timers.options,
  });
  coalescer.pushText("buffered");
  assert.equal(events.length, 0);
  assert.equal(timers.scheduled.length, 1);
  timers.scheduled[0]!();
  assert.deepEqual(events, [{ type: "text", nodeId: "agent", delta: "buffered" }]);
  coalescer.flushPending();
  assert.equal(events.length, 1);

  coalescer.pushText("current");
  const currentTimer = timers.scheduled[1]!;
  // A cancelled callback from the prior buffer must not flush a later one.
  timers.scheduled[0]!();
  assert.equal(events.length, 1);
  currentTimer();
  assert.deepEqual(events[1], { type: "text", nodeId: "agent", delta: "current" });

  coalescer.pushText("discarded");
  assert.equal(timers.scheduled.length, 3);
  coalescer.clear();
  timers.scheduled[2]!();
  coalescer.flushPending();
  assert.equal(events.length, 2);
});

test("ACP chunk coalescer bounds oversized fragments without splitting surrogate pairs", () => {
  const events: WsEvent[] = [];
  const timers = fakeCoalescerTimers();
  const coalescer = new AcpChunkCoalescer("agent", (event) => events.push(event), {
    maxChars: 8,
    maxMs: 10,
    ...timers.options,
  });
  const source = `${"a".repeat(7)}😀${"b".repeat(18)}`;
  coalescer.pushText(source);
  coalescer.flushPending();
  const deltas = events.map((event) => event.type === "text" ? event.delta : "");
  assert.equal(deltas.join(""), source);
  assert.ok(deltas.every((delta) => delta.length <= 8));
  assert.ok(deltas.every((delta) => !/[\uD800-\uDBFF]$/.test(delta)));
  assert.ok(deltas.every((delta) => !/^[\uDC00-\uDFFF]/.test(delta)));
  assert.throws(
    () => new AcpChunkCoalescer("agent", () => undefined, { maxChars: Number.NaN }),
    /maxChars/,
  );
  assert.throws(
    () => new AcpChunkCoalescer("agent", () => undefined, { maxMs: 0 }),
    /maxMs/,
  );
});

test("ACP runtime coalesces fragment storms without content loss across semantic boundaries", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-coalesce-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_CODEX_ACP_COMMAND;
  // Keep the production latency bound fixed at 40ms. This test-only manager
  // injection makes the event partition deterministic without a wall clock.
  const runtime = new AcpRuntimeManager({ maxMs: 60 * 60 * 1000 });
  const taskId = randomUUID();
  const key = `${taskId}:agent`;
  process.env.SPAGHEDAG_CODEX_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  store.saveRun(runRecord(taskId));
  store.beginExecutionGeneration({ taskId, graph });
  const events: WsEvent[] = [];
  const runTurn = (prompt: string) => runtime.runTurn({
    key,
    runId: taskId,
    turnId: randomUUID(),
    nodeId: "agent",
    backend: "codex",
    cwd: directory,
    prompt,
    signal: new AbortController().signal,
    emit: (event) => {
      events.push(event);
      store.appendRunEvent(taskId, event);
    },
  });

  const preToolText = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
  const thoughtText = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(48 + (i % 10))).join("");
  const postToolText = Array.from({ length: 1500 }, (_, i) => String.fromCharCode(65 + (i % 26))).join("");

  try {
    const storm = await runTurn("fragment-storm");
    assert.equal(storm.status, "ok", JSON.stringify(storm));
    assert.equal(storm.text, preToolText + postToolText);
    assert.equal(storm.error, undefined);

    const streamEvents = events.filter((event) =>
      event.type === "text"
      || event.type === "agent-thought"
      || event.type === "tool-call"
      || event.type === "tool-call-update"
      || event.type === "usage-update");
    assert.deepEqual(streamEvents.map((event) => event.type), [
      "text",
      "text",
      "agent-thought",
      "agent-thought",
      "tool-call",
      "tool-call-update",
      "usage-update",
      "text",
    ]);
    const textEvents = streamEvents.filter((event) => event.type === "text");
    assert.deepEqual(
      textEvents.map((event) => (event.type === "text" ? event.delta : "")),
      [preToolText.slice(0, 4096), preToolText.slice(4096), postToolText],
    );
    const thoughtEvents = streamEvents.filter((event) => event.type === "agent-thought");
    assert.deepEqual(
      thoughtEvents.map((event) => (event.type === "agent-thought" ? event.content : undefined)),
      [thoughtText, ""],
    );

    const durable = store.listRunEvents(taskId).filter((event) =>
      event.type === "text" || event.type === "agent-thought");
    assert.equal(durable.length, 5);

    const failed = await runTurn("fragment-then-error");
    assert.equal(failed.status, "error");
    assert.equal(failed.text, preToolText.slice(0, 100));
    const errorTextEvents = events
      .slice(events.indexOf(streamEvents[streamEvents.length - 1]!) + 1)
      .filter((event) => event.type === "text");
    assert.equal(errorTextEvents.length, 1);
    assert.equal(
      errorTextEvents[0]!.type === "text" ? errorTextEvents[0]!.delta : "",
      preToolText.slice(0, 100),
    );
  } finally {
    await runtime.shutdown();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_CODEX_ACP_COMMAND;
    else process.env.SPAGHEDAG_CODEX_ACP_COMMAND = previousCommand;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ACP turn completion fails closed on exact unresolved tool lifecycles and keeps a valid session continuable", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-tool-lifecycle-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_CODEX_ACP_COMMAND;
  const runtime = new AcpRuntimeManager();
  const taskId = randomUUID();
  const key = `${taskId}:agent`;
  process.env.SPAGHEDAG_CODEX_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  store.saveRun(runRecord(taskId));
  store.beginExecutionGeneration({ taskId, graph });
  const events: WsEvent[] = [];
  const runTurn = (prompt: string) => runtime.runTurn({
    key,
    runId: taskId,
    turnId: randomUUID(),
    nodeId: "agent",
    backend: "codex",
    cwd: directory,
    prompt,
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
  });

  try {
    const toolFree = await runTurn("tool-free");
    assert.equal(toolFree.status, "ok");
    assert.equal(toolFree.text, "tool-free continuation");

    const fragmented = await runTurn("fragmented-resolved");
    assert.equal(fragmented.status, "ok", JSON.stringify({ fragmented, events }));
    assert.equal(fragmented.text, "fragmented tool resolved");
    assert.equal(fragmented.error, undefined);

    const terminalStatuses = await runTurn("multiple-terminal");
    assert.equal(terminalStatuses.status, "ok");
    assert.equal(terminalStatuses.text, "both tool lifecycles are terminal");
    assert.equal(terminalStatuses.error, undefined);

    const unresolved = await runTurn("mixed-unresolved");
    assert.equal(unresolved.status, "error");
    assert.equal(unresolved.text, "preamble before unfinished tools");
    assert.equal(unresolved.usage.inputTokens, 3);
    assert.equal(unresolved.usage.outputTokens, 4);
    assert.deepEqual(unresolved.usageKnown, { inputTokens: true, outputTokens: true });
    assert.equal(unresolved.outcomeCause, "harness-config");
    assert.match(
      unresolved.error ?? "",
      /^acp_tool_calls_unresolved: ACP adapter ended the turn before every reported tool call reached completed or failed \(unresolved=1, identityDigest=[a-f0-9]{64}\)$/,
    );
    for (const privateValue of [
      "private-id-completed",
      "private-id-unresolved",
      "/private/completed.txt",
      "/private/unfinished.txt",
      "secret-completed",
      "secret-unresolved",
    ]) {
      assert.equal((unresolved.error ?? "").includes(privateValue), false, privateValue);
    }
    assert.equal(runtime.hasLiveSession(key), true);

    const continuation = await runTurn("tool-free after protocol failure");
    assert.equal(continuation.status, "ok");
    assert.equal(continuation.text, "tool-free continuation");
    assert.equal(runtime.hasLiveSession(key), true);
    assert.ok(events.some((event) => event.type === "tool-call"));
    assert.ok(events.some((event) => event.type === "tool-call-update"));
  } finally {
    await runtime.shutdown();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_CODEX_ACP_COMMAND;
    else process.env.SPAGHEDAG_CODEX_ACP_COMMAND = previousCommand;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("graceful ACP shutdown waits for the adapter process tree to exit", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-shutdown-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_CODEX_ACP_COMMAND;
  const previousDelay = process.env.SPAGHEDAG_FAKE_ACP_SHUTDOWN_DELAY_MS;
  const runtime = new AcpRuntimeManager();
  const taskId = randomUUID();
  const key = `${taskId}:agent`;
  process.env.SPAGHEDAG_CODEX_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  process.env.SPAGHEDAG_FAKE_ACP_SHUTDOWN_DELAY_MS = "150";
  store.saveRun(runRecord(taskId));
  store.beginExecutionGeneration({ taskId, graph });
  try {
    const result = await runtime.runTurn({
      key,
      runId: taskId,
      turnId: randomUUID(),
      nodeId: "agent",
      backend: "codex",
      cwd: directory,
      prompt: "tool-free before graceful shutdown",
      signal: new AbortController().signal,
      emit: () => undefined,
    });
    assert.equal(result.status, "ok");
    const startedAt = Date.now();
    await runtime.shutdown();
    assert.ok(Date.now() - startedAt >= 100, "shutdown returned before the delayed adapter exited");
    assert.equal(runtime.hasLiveSession(key), false);
    assert.equal(store.getAgentSession(key)?.status, "closed");
  } finally {
    await runtime.shutdown();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_CODEX_ACP_COMMAND;
    else process.env.SPAGHEDAG_CODEX_ACP_COMMAND = previousCommand;
    if (previousDelay === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_SHUTDOWN_DELAY_MS;
    else process.env.SPAGHEDAG_FAKE_ACP_SHUTDOWN_DELAY_MS = previousDelay;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Kimi restart preserves its durable mode without a corrupting redundant setMode", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-kimi-mode-restore-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_KIMI_ACP_COMMAND;
  const previousCapture = process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE;
  const capture = path.join(directory, "restore-methods.txt");
  const firstRuntime = new AcpRuntimeManager();
  const secondRuntime = new AcpRuntimeManager();
  const changedPolicyRuntime = new AcpRuntimeManager();
  const taskId = randomUUID();
  const key = `${taskId}:agent`;
  const kimiGraph: Graph = {
    id: randomUUID(),
    name: "Frozen Kimi deny policy",
    nodes: [{
      id: "agent",
      type: "model",
      label: "Kimi",
      config: {
        provider: "kimi",
        model: "kimi-code/k3-256k",
        runtime: "acp",
        permissionPolicy: "deny",
      },
      position: { x: 0, y: 0 },
    }],
    edges: [],
  };
  process.env.SPAGHEDAG_KIMI_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE = capture;
  store.saveRun({ ...runRecord(taskId), graphId: kimiGraph.id, graph: kimiGraph });
  store.beginExecutionGeneration({ taskId, graph: kimiGraph });
  const runTurn = (
    runtime: AcpRuntimeManager,
    prompt: string,
    permissionPolicy: "deny" | "allow" = "deny",
  ) => runtime.runTurn({
    key,
    runId: taskId,
    turnId: randomUUID(),
    nodeId: "agent",
    backend: "kimi",
    cwd: directory,
    prompt,
    permissionPolicy,
    signal: new AbortController().signal,
    emit: () => undefined,
  });
  try {
    const firstResult = await runTurn(firstRuntime, "first process prompt");
    assert.equal(firstResult.status, "ok", firstResult.error);
    const sessionId = store.getAgentSession(key)?.agentSessionId;
    assert.equal(store.getAgentSession(key)?.sessionMode, "auto");
    await firstRuntime.shutdown();
    // Simulate a pre-session_mode row upgraded from an older database. The
    // fallback is derived from the immutable graph node, never mutable caller
    // input, and is persisted again before the restored prompt.
    const legacySession = store.getAgentSession(key)!;
    store.upsertAgentSession({ ...legacySession, sessionMode: undefined });
    assert.equal(store.getAgentSession(key)?.sessionMode, undefined);
    assert.equal((await runTurn(secondRuntime, "post-restart prompt")).status, "ok");
    assert.equal(store.getAgentSession(key)?.agentSessionId, sessionId);
    assert.equal(store.getAgentSession(key)?.sessionMode, "auto");
    await secondRuntime.shutdown();
    const changedPolicy = await runTurn(
      changedPolicyRuntime,
      "a genuine restored policy change must fail before prompt",
      "allow",
    );
    assert.equal(changedPolicy.status, "error");
    assert.equal(changedPolicy.error, "kimi_restored_session_mode_change_unsupported");
    assert.equal(store.getAgentSession(key)?.sessionMode, "auto");
    assert.deepEqual(readFileSync(capture, "utf8").trim().split("\n"), [
      "new",
      "setMode:auto",
      "prompt",
      "resume",
      "prompt",
      "resume",
    ]);
  } finally {
    await firstRuntime.shutdown();
    await secondRuntime.shutdown();
    await changedPolicyRuntime.shutdown();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_KIMI_ACP_COMMAND;
    else process.env.SPAGHEDAG_KIMI_ACP_COMMAND = previousCommand;
    if (previousCapture === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE;
    else process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE = previousCapture;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ACP approval policy selects a mode that enforces the UI contract", () => {
  const modes = {
    currentModeId: "agent",
    availableModes: [
      { id: "read-only", name: "Read-only" },
      { id: "agent", name: "Agent" },
      { id: "agent-full-access", name: "Full access" },
    ],
  };
  assert.equal(policySessionMode(modes, "ask"), "read-only");
  assert.equal(policySessionMode(modes, "deny"), "read-only");
  assert.equal(policySessionMode(modes, "allow"), "agent");
  assert.equal(policySessionMode(undefined, "ask"), undefined);

  const claudeModes = {
    currentModeId: "auto",
    availableModes: [
      { id: "auto", name: "Auto" },
      { id: "default", name: "Manual" },
      { id: "dontAsk", name: "Don't Ask" },
    ],
  };
  assert.equal(policySessionMode(claudeModes, "ask"), "default");
  assert.equal(policySessionMode(claudeModes, "deny"), "dontAsk");
  assert.equal(policySessionMode(claudeModes, "allow"), "default");

  const kimiModes = {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
      { id: "yolo", name: "YOLO" },
    ],
  };
  assert.equal(policySessionMode(kimiModes, "ask"), "auto");
  assert.equal(policySessionMode(kimiModes, "deny"), "auto");
  assert.equal(policySessionMode(kimiModes, "allow"), "yolo");
});

test("auto policy maps to native auto or fails closed to ask with recorded downgrade evidence", () => {
  const kimiModes = {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
      { id: "yolo", name: "YOLO" },
    ],
  };
  assert.equal(policySessionMode(kimiModes, "auto"), "auto", "Kimi honors auto natively");
  assert.equal(policySessionDowngrade(kimiModes, "auto"), undefined, "no divergence is recorded for a native auto");

  const claudeAutoModes = {
    currentModeId: "default",
    availableModes: [
      { id: "auto", name: "Auto" },
      { id: "default", name: "Manual" },
      { id: "dontAsk", name: "Don't Ask" },
    ],
  };
  assert.equal(policySessionMode(claudeAutoModes, "auto"), "auto");
  assert.equal(policySessionDowngrade(claudeAutoModes, "auto"), undefined);

  const noAutoModes = {
    currentModeId: "agent",
    availableModes: [
      { id: "read-only", name: "Read-only" },
      { id: "agent", name: "Agent" },
      { id: "agent-full-access", name: "Full access" },
    ],
  };
  assert.equal(
    policySessionMode(noAutoModes, "auto"),
    policySessionMode(noAutoModes, "ask"),
    "an adapter without native auto falls back to its ask-equivalent mode",
  );
  assert.equal(policySessionMode(noAutoModes, "auto"), "read-only");
  assert.notEqual(policySessionMode(noAutoModes, "auto"), "agent", "auto must never resolve to an allow-class mode");
  assert.deepEqual(policySessionDowngrade(noAutoModes, "auto"), { requested: "auto", applied: "ask" });
  assert.equal(policySessionDowngrade(kimiModes, "ask"), undefined, "only auto downgrades are recorded");
  assert.equal(policySessionDowngrade(undefined, "auto"), undefined);
});

test("an auto policy on an adapter without native auto records the downgrade on the session event", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-auto-downgrade-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const previousCommand = process.env.SPAGHEDAG_KIMI_ACP_COMMAND;
  const previousCapture = process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE;
  const previousNoAuto = process.env.SPAGHEDAG_FAKE_ACP_NO_AUTO_MODES;
  const capture = path.join(directory, "downgrade-methods.txt");
  const runtime = new AcpRuntimeManager();
  const taskId = randomUUID();
  const key = `${taskId}:agent`;
  const autoGraph: Graph = {
    id: randomUUID(),
    name: "Auto policy without native auto",
    nodes: [{
      id: "agent",
      type: "model",
      label: "Adapter",
      config: {
        provider: "kimi",
        model: "kimi-code/k3-256k",
        runtime: "acp",
        permissionPolicy: "auto",
      },
      position: { x: 0, y: 0 },
    }],
    edges: [],
  };
  process.env.SPAGHEDAG_KIMI_ACP_COMMAND = fakeToolLifecycleAdapter(directory);
  process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE = capture;
  process.env.SPAGHEDAG_FAKE_ACP_NO_AUTO_MODES = "1";
  store.saveRun({ ...runRecord(taskId), graphId: autoGraph.id, graph: autoGraph });
  store.beginExecutionGeneration({ taskId, graph: autoGraph });
  const emitted: WsEvent[] = [];
  try {
    const result = await runtime.runTurn({
      key,
      runId: taskId,
      turnId: randomUUID(),
      nodeId: "agent",
      backend: "kimi",
      cwd: directory,
      prompt: "auto policy prompt",
      permissionPolicy: "auto",
      signal: new AbortController().signal,
      emit: (event) => emitted.push(event),
    });
    assert.equal(result.status, "ok", result.error);
    const session = emitted.find((event) => event.type === "agent-session");
    assert.ok(session && session.type === "agent-session");
    assert.deepEqual(session.policyDowngrade, { requested: "auto", applied: "ask" });
    const boundaries = readFileSync(capture, "utf8").trim().split("\n");
    assert.ok(boundaries.includes("new"));
    assert.ok(
      boundaries.some((line) => line.startsWith("setMode:read-only")),
      "the ask-equivalent mode is applied, never an allow-class mode",
    );
    assert.ok(!boundaries.some((line) => /setMode:(agent|yolo|agent-full-access)/.test(line)));
  } finally {
    await runtime.shutdown();
    if (previousCommand === undefined) delete process.env.SPAGHEDAG_KIMI_ACP_COMMAND;
    else process.env.SPAGHEDAG_KIMI_ACP_COMMAND = previousCommand;
    if (previousCapture === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE;
    else process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE = previousCapture;
    if (previousNoAuto === undefined) delete process.env.SPAGHEDAG_FAKE_ACP_NO_AUTO_MODES;
    else process.env.SPAGHEDAG_FAKE_ACP_NO_AUTO_MODES = previousNoAuto;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
