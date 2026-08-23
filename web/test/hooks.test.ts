import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getRunHookActivation, getRunHookActivations, getRunHooks } from "../src/api";
import { HookLifecycleCard, TaskHookPanel } from "../src/components/TaskHookPanel";
import { TaskControlPanel } from "../src/components/TaskControlPanel";
import {
  parseHookLifecycleEvent,
  parseTaskHookActivationDetail,
  parseTaskHookActivationList,
  parseTaskHookPlan,
  parseTaskHookView,
} from "../src/hooks";
import { deriveRunView } from "../src/runView";
import { isSessionLifecycleIntent, locksForTask, rememberSessionCommandLock } from "../src/sessionCommandLocks";
import { parseTaskControlView } from "../src/taskControl";
import { mergeTaskEventEnvelopeLedger, parseTaskEventEnvelope } from "../src/taskEvents";
import type { Graph, TaskPluginCatalogView } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const taskId = "task/hooks";
const pluginId = "123e4567-e89b-42d3-a456-426614174000";
const revisionId = `plugrev_${"a".repeat(64)}`;
const hookId = `hook_${"b".repeat(64)}`;
const runId = `hookrun_${"c".repeat(64)}`;
const activationId = `hookact_${"d".repeat(64)}`;
const sourcePluginDigest = "1".repeat(64);
const hookPlanDigest = "2".repeat(64);
const sha = (value: string) => value.repeat(64);

const coverage = [
  { path: "provider_session", coverage: "host_exact", controls: ["observe", "add_context"], contextDelivery: "current_prompt", reason: "Host session boundary; SessionEnd remains observational." },
  { path: "provider_prompt", coverage: "host_exact", controls: ["observe", "add_context", "deny"], contextDelivery: "current_prompt", reason: "Host prompt boundary." },
  { path: "provider_stop", coverage: "host_exact", controls: ["observe", "continue"], contextDelivery: "continuation_prompt", reason: "Host stop boundary." },
  ...["host_fs_read", "host_fs_write", "host_terminal_create", "host_terminal_output", "host_terminal_wait", "host_terminal_kill", "host_terminal_release"].map((path) => ({
    path, coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: `${path} is host mediated.`,
  })),
  { path: "provider_permission_request", coverage: "host_exact", controls: ["observe", "deny", "allow"], contextDelivery: "none", reason: "Provider permission is host mediated." },
  { path: "host_permission_request", coverage: "host_exact", controls: ["observe", "deny", "allow"], contextDelivery: "none", reason: "Host permission is host mediated." },
  { path: "managed_mcp", coverage: "observed_only", controls: ["observe"], contextDelivery: "evidence_only", reason: "Managed MCP is visible only after provider telemetry." },
  { path: "provider_native_tool", coverage: "observed_only", controls: ["observe"], contextDelivery: "evidence_only", reason: "Provider tools are visible only after telemetry." },
  { path: "host_compaction", coverage: "host_exact", controls: ["observe"], contextDelivery: "none", reason: "Compaction is observable, not controllable." },
  { path: "host_subagent", coverage: "host_exact", controls: ["observe"], contextDelivery: "none", reason: "Subagent lifecycle is observable, not controllable." },
];

function planFixture() {
  return {
    protocol: "spaghedag.task-hooks",
    version: 1,
    frozen: true,
    taskId,
    sourcePluginDigest,
    hookPlanDigest,
    reducerVersion: "spaghedag.hook-reducer/1",
    entries: [{
      frozenOrder: 0,
      pluginId,
      revisionId,
      bundleSha256: sha("3"),
      hookId,
      hookDefinitionDigest: sha("4"),
      trustDigest: sha("5"),
      event: "SessionEnd",
      matcher: { grammar: "exact-or-star-v1" },
      required: false,
      trust: "trusted",
      executor: {
        kind: "bundle_argv",
        label: "hooks/audit.js",
        executableSha256: sha("6"),
        identityDigest: sha("7"),
        explicitShellTrustRequired: false,
      },
      environmentReferenceNames: ["AUDIT_MODE"],
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
      maxContextBytes: 0,
      support: "ready",
    }],
    coverage,
    limits: {
      maxEntries: 128,
      maxActivationsPerTurn: 32,
      maxConcurrentRuns: 8,
      maxInputBytes: 262_144,
      maxOutputBytes: 262_144,
      maxContextBytes: 65_536,
      maxStopContinuationsPerActivation: 1,
      maxListItems: 100,
    },
    capabilities: {
      execution: "trusted_portable_v1",
      coverage: "per_activation_path",
      crashRecovery: "no_replay_after_dispatch",
      automation: "disabled_for_unattended",
      agentProfiles: "unsupported",
      hotReload: false,
      requiredObservationHooks: "invalid",
      operatorResolution: "task_stop_only",
    },
  };
}

function decision(overrides: Record<string, unknown> = {}) {
  return {
    reducerVersion: "spaghedag.hook-reducer/1",
    outcome: "observed",
    permission: "not_applicable",
    contextCount: 0,
    contextBytes: 0,
    continuationConsumed: false,
    originalInputSha256: sha("8"),
    effectiveInputSha256: sha("8"),
    requiredFailure: false,
    reason: "hook_reducer_settled",
    ...overrides,
  };
}

function activation(overrides: Record<string, unknown> = {}) {
  return {
    seq: 1,
    activationId,
    taskId,
    event: "SessionEnd",
    subjectId: "session:end:one",
    subjectSha256: sha("9"),
    status: "settled",
    coverage: coverage[0],
    sourcePluginDigest,
    hookPlanDigest,
    reducerVersion: "spaghedag.hook-reducer/1",
    cohortSize: 1,
    requiredCount: 0,
    decision: decision(),
    reason: "hook_reducer_settled",
    preparedAt: 0,
    settledAt: 0,
    ...overrides,
  };
}

function preDispatchFailure() {
  return {
    runId,
    activationId,
    frozenOrder: 0,
    pluginId,
    revisionId,
    hookId,
    hookDefinitionDigest: sha("4"),
    executorIdentityDigest: sha("7"),
    trust: "trusted",
    required: false,
    status: "failed",
    inputSha256: sha("a"),
    inputBytes: 128,
    reason: "hook_environment_reference_missing",
    preparedAt: 0,
    settledAt: 0,
  };
}

function detailFixture() {
  return {
    protocol: "spaghedag.task-hook-activation",
    version: 1,
    taskId,
    activation: activation(),
    runs: [preDispatchFailure()],
  };
}

function viewFixture() {
  return {
    protocol: "spaghedag.task-hooks",
    version: 1,
    taskId,
    frozen: true,
    plan: planFixture(),
    activationCounts: { total: 1, prepared: 0, running: 0, settled: 1, needsOperator: 0 },
    latestSeq: 1,
  };
}

test("frozen hook plans require complete coverage and accept a zero-context observation hook", () => {
  const parsed = parseTaskHookPlan(planFixture(), taskId);
  assert.equal(parsed.frozen, true);
  assert.equal(parsed.entries[0]?.maxContextBytes, 0);
  assert.equal(parsed.entries[0]?.matcher.value, undefined, "an absent matcher value is the exact wildcard form");
  assert.equal(parsed.coverage.length, 16);
  assert.throws(() => parseTaskHookPlan({ ...planFixture(), coverage: coverage.slice(0, -1) }, taskId), /complete per-path coverage/i);
  assert.throws(() => parseTaskHookPlan({
    ...planFixture(),
    coverage: coverage.map((item) => item.path === "managed_mcp" ? { ...item, controls: ["deny"] } : item),
  }, taskId), /observed-only coverage cannot claim enforcement/i);
  assert.throws(() => parseTaskHookPlan({
    ...planFixture(),
    entries: [{ ...planFixture().entries[0], required: true }],
  }, taskId), /observation-only lifecycle hook cannot be required/i);
});

test("activation detail accepts epoch zero and a terminal pre-dispatch failure without inventing process start", () => {
  const parsed = parseTaskHookActivationDetail(detailFixture(), taskId, activationId);
  assert.equal(parsed.activation.startedAt, undefined);
  assert.equal(parsed.activation.settledAt, 0);
  assert.equal(parsed.runs[0]?.dispatchedAt, undefined);
  assert.equal(parsed.runs[0]?.settledAt, 0);

  const requiredDecision = decision({ outcome: "needs_operator", requiredFailure: true, reason: "required_hook_failed_or_uncertain" });
  const required = {
    ...detailFixture(),
    activation: activation({
      status: "needs_operator",
      requiredCount: 1,
      decision: requiredDecision,
      resolution: "task_stop_only",
      startedAt: 0,
      reason: "required_hook_failed_or_uncertain",
    }),
    runs: [{
      ...preDispatchFailure(),
      required: true,
      status: "uncertain",
      dispatchedAt: 0,
      reason: "hook_process_outcome_uncertain",
    }],
  };
  assert.equal(parseTaskHookActivationDetail(required, taskId).activation.resolution, "task_stop_only");
  assert.throws(() => parseTaskHookActivationDetail({
    ...required,
    activation: activation({ status: "needs_operator", requiredCount: 1, decision: decision(), resolution: "task_stop_only" }),
  }, taskId), /needs-operator resolution/i);
  assert.throws(() => parseTaskHookActivationDetail({
    ...detailFixture(),
    activation: activation({ decision: undefined }),
  }, taskId), /settlement and decision/i);
});

test("hook decision events preserve reducer evidence and fail closed on terminal contradictions or raw output", () => {
  const event = parseHookLifecycleEvent({
    type: "hook-decision",
    activationId,
    event: "UserPromptSubmit",
    subjectId: "prompt:one",
    subjectSha256: sha("9"),
    ...decision({
      outcome: "modified",
      contextCount: 1,
      contextSha256: sha("c"),
      contextBytes: 12,
      reason: "<script>alert(1)</script> remained inert evidence",
    }),
    ts: 0,
  });
  assert.equal(event.type, "hook-decision");
  assert.equal(event.ts, 0);
  assert.throws(() => parseHookLifecycleEvent({ ...event, outcome: "needs_operator", requiredFailure: false }), /required-failure/i);
  assert.throws(() => parseHookLifecycleEvent({ ...event, stdout: "secret raw output" }), /unsupported field stdout/i);
  assert.throws(() => parseHookLifecycleEvent({ ...event, reason: "unsafe\u202etext" }), /unsafe/i);

  const markup = renderToStaticMarkup(React.createElement(HookLifecycleCard, { event }));
  assert.match(markup, /Deterministic|hook decision/i);
  assert.match(markup, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(markup, /<script>/);

  const envelope = parseTaskEventEnvelope({
    protocol: "spaghedag.task-events",
    version: 1,
    eventId: "event-hook-9",
    taskId,
    turnId: "turn-hook-9",
    seq: 9,
    parentEventId: "event-hook-8",
    timestamp: "2026-08-22T00:00:00.000Z",
    type: event.type,
    payload: event,
    schema: "spaghedag.task-events/hook-decision@1",
  }, taskId);
  const merged = mergeTaskEventEnvelopeLedger([], [{ ...envelope, seq: 1, parentEventId: null }]);
  assert.deepEqual(
    { eventId: merged.envelopes[0]?.eventId, turnId: merged.envelopes[0]?.turnId, seq: merged.envelopes[0]?.seq },
    { eventId: "event-hook-9", turnId: "turn-hook-9", seq: 1 },
  );
});

test("hook history preserves cursor order and exact encoded resource routes", async () => {
  const desc = {
    protocol: "spaghedag.task-hook-activations",
    version: 1,
    taskId,
    order: "desc",
    items: [activation({ seq: 2, activationId: `${activationId}-2` }), activation()],
    previousSeq: 1,
    nextSeq: 2,
    limits: { maxItems: 100 },
  };
  assert.equal(parseTaskHookActivationList(desc, taskId, "desc").items[0]?.seq, 2);
  assert.throws(() => parseTaskHookActivationList({ ...desc, items: [...desc.items].reverse() }, taskId, "desc"), /declared order/i);

  const requested: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requested.push(url);
    const body = url.endsWith("/hooks")
      ? viewFixture()
      : url.includes("?afterSeq=0")
        ? { ...desc, order: "asc", items: [activation()], previousSeq: 1, nextSeq: 1 }
        : detailFixture();
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await getRunHooks(taskId);
    await getRunHookActivations(taskId, { afterSeq: 0, limit: 20 });
    await getRunHookActivation(taskId, activationId);
    assert.deepEqual(requested, [
      "/api/runs/task%2Fhooks/hooks",
      "/api/runs/task%2Fhooks/hooks/activations?afterSeq=0&limit=20",
      `/api/runs/task%2Fhooks/hooks/activations/${encodeURIComponent(activationId)}`,
    ]);
    await assert.rejects(() => getRunHookActivations(taskId, { beforeSeq: 2, afterSeq: 1 }), /either beforeSeq or afterSeq/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("task hook surfaces separate planning, lifecycle evidence, and task-stop-only resolution", () => {
  const parsedPlan = parseTaskHookPlan(planFixture(), taskId);
  if (!parsedPlan.frozen) assert.fail("fixture must be frozen");
  const catalog: TaskPluginCatalogView = {
    protocol: "spaghedag.task-plugins",
    version: 1,
    frozen: true,
    coverage: "selected_only",
    taskId,
    capturedAt: 0,
    sourceCatalogRevision: 1,
    sourceCatalogDigest: sha("e"),
    sourcePluginDigest,
    digest: sha("f"),
    selectionMode: "explicit",
    selectedPluginIds: [pluginId],
    revisions: [{
      pluginId, revisionId, bundleSha256: sha("3"), format: "codex", scope: "user", enabledAtCapture: true,
      componentDigest: sha("4"), hookDigest: sha("5"), trustDigest: sha("6"), materializationDigest: sha("7"),
      trustedHookIds: [hookId], components: [{ componentId: hookId, kind: "hook", definitionSha256: sha("4"), status: "planned" }],
    }],
    materializedExtensionIds: [],
    materializedMcpServerIds: [],
    hooks: parsedPlan,
    warnings: [],
    capabilities: {
      extensionMaterialization: "frozen_catalog", mcpMaterialization: "frozen_catalog", hookExecution: "trusted_portable_v1",
      hookCoverage: "per_activation_path", hookCrashRecovery: "no_replay_after_dispatch", automationHookExecution: "disabled_for_unattended",
      agentProfileExecution: "unsupported", hotReload: false,
    },
  };
  const planMarkup = renderToStaticMarkup(React.createElement(TaskHookPanel, { taskId, catalog }));
  assert.match(planMarkup, /Five truths stay separate/);
  assert.match(planMarkup, /wildcard — value absent/);
  assert.match(planMarkup, /4\.0 KB \/ 0 B/);
  assert.match(planMarkup, /Observation-only lifecycle events stay observational/);
  assert.match(planMarkup, /16 paths/);

  const control = parseTaskControlView({
    protocol: "spaghedag.task-control",
    version: 1,
    taskId,
    taskRevision: 8,
    queue: { mode: "running", admission: "blocked", reason: "hook_needs_operator", queued: 0, items: [] },
    activeTurn: {
      turnId: "turn-hook-1", ordinal: 1, nodeId: "coder", generation: 0, status: "waiting_hook", dispatchState: "in_flight",
      promptSha256: sha("a"), hookActivationId: activationId, reason: "required_hook_failed_or_uncertain",
    },
    hookBlock: { activationId, event: "UserPromptSubmit", reason: "required_hook_failed_or_uncertain", resolution: "task_stop_only" },
    steerTargets: [],
    capabilities: {
      queueItemEdit: false, steerMode: "unsupported", interruptMode: "session_cancel", sessionResume: "unsupported",
      goalMode: "host_bound", goalAutoDrive: "unsupported", forkModes: [], sharedWritableFork: false,
      contextCompaction: "unsupported", combinedRewind: false, hookResolution: "task_stop_only",
    },
    updatedAt: 0,
  }, taskId);
  const panelProps = {
    control,
    loading: false,
    nodeLabel: (nodeId: string) => nodeId,
    onRefresh: () => undefined,
    onPauseChange: () => undefined,
    onCancel: () => undefined,
    onInterrupt: () => undefined,
    onStopTask: () => undefined,
  };
  const controlMarkup = renderToStaticMarkup(React.createElement(TaskControlPanel, panelProps));
  assert.match(controlMarkup, /Required hook needs operator action/);
  assert.match(controlMarkup, /Stop task/);
  assert.match(controlMarkup, /does not mark the hook successful/);
  assert.match(controlMarkup, /Hook block resolution: task stop only/);
  assert.doesNotMatch(controlMarkup, /Interrupt turn/);
  const lockedMarkup = renderToStaticMarkup(React.createElement(TaskControlPanel, { ...panelProps, stopLocked: true }));
  assert.match(lockedMarkup, /Stop outcome uncertain/);
  assert.match(lockedMarkup, /disabled=""/);
});

test("an uncertain task-stop receipt locks only the exact blocked task until reconciliation", () => {
  assert.equal(isSessionLifecycleIntent("task.stop"), true);
  const state = rememberSessionCommandLock({}, {
    taskId,
    commandId: "123e4567-e89b-42d3-a456-426614174099",
    intentType: "task.stop",
  });
  assert.equal(locksForTask(state, taskId)[0]?.intentType, "task.stop");
  assert.deepEqual(locksForTask(state, "task/other"), []);
});

test("hook timeline remains same-task evidence with semantic color and responsive readable layout", () => {
  const activationEvent = parseHookLifecycleEvent({
    type: "hook-activation", phase: "needs_operator", activationId, event: "UserPromptSubmit", subjectId: "prompt:one",
    subjectSha256: sha("9"), nodeId: "coder", coverage: "host_exact", coveragePath: "provider_prompt",
    sourcePluginDigest, hookPlanDigest, cohortSize: 1, requiredCount: 1, resolution: "task_stop_only",
    reason: "required_hook_failed_or_uncertain", ts: 0,
  });
  const optionalUncertain = parseHookLifecycleEvent({
    type: "hook-run", phase: "uncertain", activationId, runId, frozenOrder: 0, pluginId, revisionId, hookId,
    hookDefinitionDigest: sha("4"), executorIdentityDigest: sha("7"), trust: "trusted", required: false,
    inputSha256: sha("a"), inputBytes: 100, reason: "outcome uncertain", ts: 0,
  });
  const graph: Graph = { id: "hooks", name: "Hooks", nodes: [{ id: "coder", type: "model", label: "Coder", config: { provider: "codex", model: "gpt-5", runtime: "acp" }, position: { x: 0, y: 0 } }], edges: [] };
  const view = deriveRunView(graph, [activationEvent, optionalUncertain], "running");
  assert.deepEqual(view.timeline.map((item) => item.kind), ["hook-lifecycle", "hook-lifecycle"]);
  const optionalMarkup = renderToStaticMarkup(React.createElement(HookLifecycleCard, { event: optionalUncertain }));
  assert.match(optionalMarkup, /Optional advisory uncertainty recorded/);
  assert.doesNotMatch(optionalMarkup, /only be resolved by stopping/i);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.hook-lifecycle-card[^}]*border-left:\s*3px solid/);
  assert.match(css, /\.task-hook-panel[^}]*container:\s*task-hooks\s*\/\s*inline-size/);
  assert.match(css, /\.task-hook-heading h3[^}]*font-size:\s*16px/);
  assert.match(css, /\.hook-coverage-row p[^}]*font-size:\s*11px/);
  assert.match(css, /@container task-hooks \(max-width: 620px\)[\s\S]*?\.hook-history-layout\s*\{\s*grid-template-columns:\s*1fr/);
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.task-hook-block\s*\{\s*grid-template-columns:/);
});
