import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getRunControl } from "../src/api";
import { TaskControlPanel } from "../src/components/TaskControlPanel";
import { TurnDeliveryControl } from "../src/components/TurnDeliveryControl";
import { deriveRunView } from "../src/runView";
import {
  isCrashBeforeDispatchRequeue,
  parsePromptEnqueueResult,
  parseTaskTurnControlEvent,
  parseTaskTurnSteerResult,
  parseTaskControlView,
  queueAdmissionLabel,
  steerComposerBlockReason,
  steerPromptIssue,
  taskControlRunning,
} from "../src/taskControl";
import type { Graph, WsEvent } from "../src/types";

const taskId = "task/control";

// The production Vite transform supplies the automatic JSX runtime. The
// Node test transform executes this TSX component through the classic runtime.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function controlFixture() {
  return {
    protocol: "spaghedag.task-control",
    version: 1,
    taskId,
    taskRevision: 9,
    queue: {
      mode: "paused",
      admission: "paused",
      reason: "queue_paused",
      queued: 1,
      items: [{
        queueItemId: "queue-2",
        ordinal: 2,
        position: 1,
        nodeId: "coder/main",
        prompt: "Continue after the active turn",
        promptSha256: "a".repeat(64),
        referenceIds: ["reference-1"],
        extensionInvocationIds: ["invocation-1"],
        extensionImplicit: "deny",
        status: "queued",
        createdByCommandId: "command-2",
        createdAt: 1_787_300_000_000,
        updatedAt: 1_787_300_000_100,
      }],
    },
    activeTurn: {
      turnId: "turn-1",
      ordinal: 1,
      nodeId: "coder/main",
      generation: 0,
      status: "running",
      dispatchState: "in_flight",
      promptSha256: "b".repeat(64),
      provider: "openai",
      model: "gpt-5.6",
      effort: "high",
      startSeq: 4,
      startedAt: 1_787_300_000_050,
    },
    steerTargets: [],
    capabilities: {
      queueItemEdit: false,
      steerMode: "unsupported",
      interruptMode: "session_cancel",
      sessionResume: "native",
      goalMode: "host_bound",
      goalAutoDrive: "unsupported",
      forkModes: ["isolated_git_worktree"],
      sharedWritableFork: false,
      contextCompaction: "manual_fresh_replay",
      combinedRewind: false,
      hookResolution: "task_stop_only",
    },
    updatedAt: 1_787_300_000_100,
  };
}

test("task control parsing preserves exact active-turn and immutable FIFO evidence", () => {
  const parsed = parseTaskControlView(controlFixture(), taskId);
  assert.equal(parsed.activeTurn?.turnId, "turn-1");
  assert.equal(parsed.queue.items[0]?.queueItemId, "queue-2");
  assert.equal(parsed.queue.items[0]?.position, 1);
  assert.equal(parsed.capabilities.interruptMode, "session_cancel");
  assert.equal(taskControlRunning(parsed), true);
  assert.equal(queueAdmissionLabel(parsed), "Admissions paused");
});

test("task control parsing fails closed on cross-task or ambiguous capability state", () => {
  assert.throws(() => parseTaskControlView({ ...controlFixture(), taskId: "other" }, taskId), /task ID/i);
  assert.throws(() => parseTaskControlView({
    ...controlFixture(),
    capabilities: { ...controlFixture().capabilities, interruptMode: "cancel" },
  }, taskId), /interrupt capability/i);
  assert.throws(() => parseTaskControlView({
    ...controlFixture(),
    activeTurn: { ...controlFixture().activeTurn, turnId: "" },
  }, taskId), /turn ID/i);
});

test("GET task control uses the encoded selected task and validates the response", async () => {
  const originalFetch = globalThis.fetch;
  let requested = "";
  globalThis.fetch = (async (input) => {
    requested = String(input);
    return new Response(JSON.stringify(controlFixture()), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const control = await getRunControl(taskId);
    assert.equal(requested, "/api/runs/task%2Fcontrol/control");
    assert.equal(control.taskRevision, 9);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("enqueue result validation binds the durable item to the exact selected node", () => {
  const result = {
    queueItemId: "queue-3",
    ordinal: 3,
    position: 2,
    status: "queued",
    nodeId: "coder/main",
    promptSha256: "c".repeat(64),
    referenceIds: [],
    invocationIds: [],
  };
  assert.equal(parsePromptEnqueueResult(result, "coder/main").queueItemId, "queue-3");
  assert.throws(() => parsePromptEnqueueResult(result, "reviewer"), /exact target node/i);
  assert.throws(() => parsePromptEnqueueResult({ ...result, position: 0 }), /FIFO position/i);
});

test("task control exposes multiple authoritative steer targets without an inferred newest target", () => {
  const first = {
    turnId: "11111111-1111-4111-8111-111111111111",
    nodeId: "coder/main",
    backend: "claude",
    sessionId: "session-a",
    dispatchId: "dispatch-a",
    generation: 1,
    mode: "immediate",
    availability: "ready",
  } as const;
  const second = {
    ...first,
    turnId: "22222222-2222-4222-8222-222222222222",
    nodeId: "reviewer/main",
    sessionId: "session-b",
    dispatchId: "dispatch-b",
  } as const;
  const parsed = parseTaskControlView({
    ...controlFixture(),
    steerTargets: [first, second],
    capabilities: { ...controlFixture().capabilities, steerMode: "immediate" },
  }, taskId);
  assert.equal(parsed.steerTargets.length, 2);
  assert.equal(parsed.steerTargets[1]?.nodeId, "reviewer/main");
  const sharedDispatchEvidence = parseTaskControlView({
    ...controlFixture(),
    steerTargets: [first, { ...second, dispatchId: first.dispatchId }],
    capabilities: { ...controlFixture().capabilities, steerMode: "immediate" },
  }, taskId);
  assert.equal(sharedDispatchEvidence.steerTargets.length, 2, "dispatch IDs are evidence, not command identity");
  assert.throws(() => parseTaskControlView({
    ...controlFixture(),
    steerTargets: [first, { ...second, turnId: first.turnId, nodeId: first.nodeId }],
    capabilities: { ...controlFixture().capabilities, steerMode: "immediate" },
  }, taskId), /ambiguous/i);
  assert.throws(() => parseTaskControlView({
    ...controlFixture(),
    steerTargets: Array.from({ length: 33 }, (_, index) => ({
      ...first,
      turnId: `turn-${index}`,
      nodeId: `node-${index}`,
      dispatchId: `dispatch-${index}`,
    })),
    capabilities: { ...controlFixture().capabilities, steerMode: "immediate" },
  }, taskId), /bounded limit/i);
  assert.throws(() => parseTaskControlView({
    ...controlFixture(),
    steerTargets: [{ ...first, newest: true }],
    capabilities: { ...controlFixture().capabilities, steerMode: "immediate" },
  }, taskId), /unsupported field newest/i);

  const unselectedMarkup = renderToStaticMarkup(React.createElement(TurnDeliveryControl, {
    delivery: { mode: "queue" },
    targets: parsed.steerTargets,
    steerMode: "immediate",
    queueAdmitsNow: false,
    nodeLabel: (nodeId: string) => nodeId,
    onChange: () => undefined,
  }));
  assert.match(unselectedMarkup, /Choose an exact turn and node/);
  assert.match(unselectedMarkup, /<fieldset class="turn-delivery-control"/);
  assert.match(unselectedMarkup, /<legend>Deliver as<\/legend>/);
  assert.match(unselectedMarkup, /type="radio" name="turn-delivery"/);
  assert.match(unselectedMarkup, /coder\/main/);
  assert.match(unselectedMarkup, /reviewer\/main/);
  assert.match(unselectedMarkup, /Steer current/);
  assert.match(unselectedMarkup, /disabled=""/);

  const selectedMarkup = renderToStaticMarkup(React.createElement(TurnDeliveryControl, {
    delivery: { mode: "steer", turnId: second.turnId, nodeId: second.nodeId },
    targets: parsed.steerTargets,
    steerMode: "immediate",
    queueAdmitsNow: false,
    nodeLabel: (nodeId: string) => nodeId,
    onChange: () => undefined,
  }));
  assert.match(selectedMarkup, /Exact live steer target/);
  assert.match(selectedMarkup, /Target identity/);
  assert.match(selectedMarkup, /session-b/);
  assert.match(selectedMarkup, /dispatch-b/);
});

test("steer delivery controls retain readable, non-hidden narrow-screen structure", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.turn-delivery-control\s*\{[^}]*grid-template-columns:/s);
  assert.match(css, /\.turn-delivery-options > label\s*\{[^}]*min-height:\s*42px/s);
  assert.match(css, /\.turn-delivery-options strong\s*\{[^}]*font-size:\s*12px/s);
  assert.match(css, /\.turn-delivery-truth, \.turn-delivery-blocked\s*\{[^}]*font-size:\s*11px/s);
  assert.match(css, /@media[^]*\.turn-delivery-control\s*\{[^}]*grid-template-columns:\s*1fr/s);
  assert.match(css, /\.steer-target-audit dl\s*\{[^}]*grid-template-columns:\s*1fr/s);
});

test("steer payload safety blocks actual staged delivery but not queue-only implicit policy", () => {
  assert.match(steerComposerBlockReason({
    referenceCount: 1,
    explicitExtensionCount: 0,
    implicitPolicy: "deny",
  }) ?? "", /staged context/i);
  assert.match(steerComposerBlockReason({
    referenceCount: 0,
    explicitExtensionCount: 2,
    implicitPolicy: "deny",
  }) ?? "", /explicit extension/i);
  assert.match(steerComposerBlockReason({
    referenceCount: 0,
    explicitExtensionCount: 0,
    recognizedExtensionAlias: "@review",
    implicitPolicy: "allow",
  }) ?? "", /recognized extension alias/i);
  assert.equal(steerComposerBlockReason({
    referenceCount: 0,
    explicitExtensionCount: 0,
    implicitPolicy: "allow",
  }), undefined);
  assert.equal(steerPromptIssue("exact\ttext\nkept\rverbatim"), undefined);
  assert.match(steerPromptIssue("unsafe\u0000text") ?? "", /forbidden control/i);
});

test("steer receipts and lifecycle events fail closed while preserving adapter-acceptance truth", () => {
  const target = {
    turnId: "11111111-1111-4111-8111-111111111111",
    nodeId: "coder/main",
  };
  const result = parseTaskTurnSteerResult({
    ...target,
    sessionId: "session-a",
    effectId: "effect-a",
    promptSha256: "a".repeat(64),
    promptBytes: 19,
    outcome: "injected",
    delivery: "adapter_accepted",
  }, target);
  assert.equal(result.delivery, "adapter_accepted");
  assert.equal(result.hookActivationId, undefined);
  assert.throws(() => parseTaskTurnSteerResult({ ...result, nodeId: "reviewer" }, target), /exact target/i);
  assert.throws(() => parseTaskTurnSteerResult({ ...result, delivery: "consumed" }, target), /adapter delivery/i);
  assert.throws(() => parseTaskTurnSteerResult({ ...result, modelConsumed: true }, target), /unsupported field modelConsumed/i);

  const hookActivationId = `hookact_${"c".repeat(64)}`;
  const modified = parseTaskTurnSteerResult({
    ...result,
    hookActivationId,
    effectivePromptSha256: "d".repeat(64),
    effectivePromptBytes: 77,
  }, target);
  assert.equal(modified.hookActivationId, hookActivationId);
  assert.equal(modified.effectivePromptBytes, 77);
  assert.throws(() => parseTaskTurnSteerResult({
    ...result,
    hookActivationId,
    effectivePromptSha256: "d".repeat(64),
  }, target), /all-or-none/i);
  assert.throws(() => parseTaskTurnSteerResult({
    ...result,
    hookActivationId: "hookact_safe\u202etext",
    effectivePromptSha256: "d".repeat(64),
    effectivePromptBytes: 77,
  }, target), /hook activation ID/i);

  const injected = parseTaskTurnControlEvent({
    type: "turn-control",
    action: "steer-injected",
    ...target,
    commandId: "33333333-3333-4333-8333-333333333333",
    promptSha256: "b".repeat(64),
    promptBytes: 21,
    effectId: "effect-b",
    sessionId: "session-b",
    backend: "claude",
    outcome: "injected",
    delivery: "adapter_accepted",
    ts: 1_787_300_000_200,
  });
  assert.equal(injected.action, "steer-injected");
  assert.throws(() => parseTaskTurnControlEvent({ ...injected, delivery: "model_consumed" }), /adapter acceptance/i);
  assert.throws(() => parseTaskTurnControlEvent({ ...injected, rawPrompt: "secret" }), /unsupported field/i);

  const modifiedInjected = parseTaskTurnControlEvent({
    ...injected,
    hookActivationId,
    effectivePromptSha256: "e".repeat(64),
    effectivePromptBytes: 91,
  });
  assert.equal("effectivePromptBytes" in modifiedInjected ? modifiedInjected.effectivePromptBytes : undefined, 91);
  assert.throws(() => parseTaskTurnControlEvent({
    ...injected,
    hookActivationId,
    effectivePromptBytes: 91,
  }), /all-or-none/i);
  assert.throws(() => parseTaskTurnControlEvent({
    type: "turn-control",
    action: "steer-prepared",
    ...target,
    commandId: "33333333-3333-4333-8333-333333333333",
    promptSha256: "b".repeat(64),
    promptBytes: 21,
    effectId: "effect-b",
    sessionId: "session-b",
    backend: "claude",
    hookActivationId,
    effectivePromptSha256: "e".repeat(64),
    effectivePromptBytes: 91,
    ts: 1_787_300_000_201,
  }), /unsupported field|cannot carry post-hook/i);
});

test("steer lifecycle evidence remains on the same active turn", () => {
  const turnId = "11111111-1111-4111-8111-111111111111";
  const graph: Graph = {
    id: "same-turn-steer",
    name: "Same-turn steer",
    nodes: [{
      id: "coder/main",
      type: "model",
      label: "Coder",
      config: { provider: "claude", model: "claude" },
      position: { x: 0, y: 0 },
    }],
    edges: [],
  };
  const common = {
    type: "turn-control" as const,
    turnId,
    commandId: "33333333-3333-4333-8333-333333333333",
    nodeId: "coder/main",
    promptSha256: "a".repeat(64),
    promptBytes: 12,
    effectId: "effect-a",
    sessionId: "session-a",
    backend: "claude" as const,
  };
  const events: WsEvent[] = [
    { type: "turn-state", turnId, status: "running", nodeId: "coder/main", ts: 1 },
    { ...common, action: "steer-prepared", ts: 2 },
    { ...common, action: "steer-dispatched", ts: 3 },
    { ...common, action: "steer-injected", outcome: "injected", delivery: "adapter_accepted", ts: 4 },
  ];
  const view = deriveRunView(graph, events, "running", "");
  assert.equal(view.status, "running");
  assert.equal(view.activeNode?.id, "coder/main");
  const notices = view.timeline.filter((item) => item.kind === "notice");
  assert.equal(notices.length, 4);
  assert.match(notices.at(-1)?.kind === "notice" ? notices.at(-1)!.title : "", /adapter-accepted/i);
  assert.match(notices.at(-1)?.kind === "notice" ? notices.at(-1)!.detail ?? "" : "", /not model consumption/i);
  assert.match(notices.at(-1)?.kind === "notice" ? notices.at(-1)!.detail ?? "" : "", /Submitted raw text.*Adapter-bound payload unchanged/i);
  assert.equal(events.filter((event) => event.type === "turn-state").length, 1);
});

test("same-turn steer timeline separates submitted bytes from hook-modified adapter bytes", () => {
  const turnId = "11111111-1111-4111-8111-111111111111";
  const hookActivationId = `hookact_${"f".repeat(64)}`;
  const graph: Graph = {
    id: "hook-modified-steer",
    name: "Hook-modified steer",
    nodes: [{
      id: "coder/main",
      type: "model",
      label: "Coder",
      config: { provider: "claude", model: "claude" },
      position: { x: 0, y: 0 },
    }],
    edges: [],
  };
  const common = {
    type: "turn-control" as const,
    turnId,
    commandId: "33333333-3333-4333-8333-333333333333",
    nodeId: "coder/main",
    promptSha256: "a".repeat(64),
    promptBytes: 12,
    effectId: "effect-a",
    sessionId: "session-a",
    backend: "claude" as const,
  };
  const events: WsEvent[] = [
    { ...common, action: "steer-prepared", ts: 2 },
    {
      ...common,
      action: "steer-injected",
      hookActivationId,
      effectivePromptSha256: "b".repeat(64),
      effectivePromptBytes: 61,
      outcome: "injected",
      delivery: "adapter_accepted",
      ts: 3,
    },
  ];
  const notices = deriveRunView(graph, events, "running", "").timeline
    .filter((item) => item.kind === "notice");
  const preparedDetail = notices[0]?.kind === "notice" ? notices[0].detail ?? "" : "";
  const injectedDetail = notices[1]?.kind === "notice" ? notices[1].detail ?? "" : "";
  assert.match(preparedDetail, /Submitted raw text: 12 UTF-8 bytes/i);
  assert.match(preparedDetail, /adapter-bound bytes not determined yet/i);
  assert.match(injectedDetail, /Submitted raw text: 12 UTF-8 bytes/i);
  assert.match(injectedDetail, new RegExp(`Adapter-bound after hook ${hookActivationId}`));
  assert.match(injectedDetail, /61 UTF-8 bytes/i);
  assert.match(injectedDetail, /added hook context is not exposed/i);
  assert.doesNotMatch(injectedDetail, /raw hook context:/i);
});

test("an undispatched crash requeue preserves task outcome and accepts a later turn identity", () => {
  const queueItemId = "queue-item-survives-restart";
  const orphanTurnId = "turn-orphan-before-dispatch";
  const nextTurnId = "turn-new-after-restart";
  const graph: Graph = {
    id: "requeue-recovery",
    name: "Requeue recovery",
    nodes: [{
      id: "coder/main",
      type: "model",
      label: "Coder",
      config: { provider: "codex", model: "gpt-5.6" },
      position: { x: 0, y: 0 },
    }],
    edges: [],
  };
  const beforeReadmission: WsEvent[] = [
    {
      type: "turn-end",
      turnId: "turn-initial",
      status: "succeeded",
      finalOutput: "initial result",
      totalUsage: { inputTokens: 10, outputTokens: 5 },
      recoveryState: "none",
      ts: 1,
    },
    { type: "prompt-queue", action: "enqueued", queueItemId, ordinal: 2, nodeId: "coder/main", ts: 2 },
    { type: "prompt-queue", action: "admitted", queueItemId, ordinal: 2, nodeId: "coder/main", turnId: orphanTurnId, ts: 3 },
    { type: "turn-state", turnId: orphanTurnId, queueItemId, status: "admitted", nodeId: "coder/main", ts: 4 },
    {
      type: "turn-end",
      turnId: orphanTurnId,
      queueItemId,
      status: "interrupted",
      reason: "crash_before_dispatch_requeued",
      finalOutput: "initial result",
      totalUsage: { inputTokens: 10, outputTokens: 5 },
      recoveryState: "unavailable",
      ts: 5,
    },
  ];
  assert.equal(isCrashBeforeDispatchRequeue(beforeReadmission.at(-1)!), true);
  const requeuedView = deriveRunView(graph, beforeReadmission, "ok", "initial result");
  assert.equal(requeuedView.status, "ok");
  assert.equal(requeuedView.finalOutput, "initial result");
  assert.equal(requeuedView.activeNode, undefined);
  assert.match(
    requeuedView.timeline.at(-1)?.kind === "notice" ? requeuedView.timeline.at(-1)!.title : "",
    /returned to queue/i,
  );

  const readmittedView = deriveRunView(graph, [
    ...beforeReadmission,
    { type: "prompt-queue", action: "admitted", queueItemId, ordinal: 2, nodeId: "coder/main", turnId: nextTurnId, ts: 6 },
    { type: "turn-state", turnId: nextTurnId, queueItemId, status: "running", nodeId: "coder/main", ts: 7 },
  ], "running", "initial result");
  assert.equal(readmittedView.status, "running");
  assert.equal(readmittedView.activeNode?.id, "coder/main");
  const latest = readmittedView.timeline.at(-1);
  assert.equal(latest?.kind, "notice");
  if (latest?.kind === "notice") {
    assert.match(latest.detail ?? "", new RegExp(nextTurnId));
    assert.match(latest.detail ?? "", new RegExp(queueItemId));
    assert.doesNotMatch(latest.detail ?? "", new RegExp(orphanTurnId));
  }
});

test("the queue panel keeps the requeued item visible, then renders the replacement turn ID", () => {
  const queueItemId = "queue-item-survives-restart";
  const nextTurnId = "turn-new-after-restart";
  const fixture = controlFixture();
  const queuedItem = {
    ...fixture.queue.items[0],
    queueItemId,
    prompt: "Preserve this exact queued prompt",
    status: "queued" as const,
  };
  const requeued = parseTaskControlView({
    ...fixture,
    queue: { mode: "running", admission: "eligible", queued: 1, items: [queuedItem] },
    activeTurn: undefined,
  }, taskId);
  const props = {
    loading: false,
    nodeLabel: (nodeId: string) => nodeId,
    onRefresh: () => undefined,
    onPauseChange: () => undefined,
    onCancel: () => undefined,
    onInterrupt: () => undefined,
    onStopTask: () => undefined,
  };
  const requeuedMarkup = renderToStaticMarkup(React.createElement(TaskControlPanel, { ...props, control: requeued }));
  assert.match(requeuedMarkup, new RegExp(queueItemId));
  assert.match(requeuedMarkup, /Preserve this exact queued prompt/);
  assert.doesNotMatch(requeuedMarkup, /turn-orphan-before-dispatch/);

  const readmitted = parseTaskControlView({
    ...fixture,
    queue: {
      mode: "running",
      admission: "blocked",
      reason: "turn_active",
      queued: 0,
      items: [{ ...queuedItem, position: undefined, status: "admitted", admittedTurnId: nextTurnId }],
    },
    activeTurn: {
      ...fixture.activeTurn,
      turnId: nextTurnId,
      queueItemId,
      status: "running",
      dispatchState: "in_flight",
    },
  }, taskId);
  assert.equal(readmitted.activeTurn?.queueItemId, queueItemId);
  const readmittedMarkup = renderToStaticMarkup(React.createElement(TaskControlPanel, { ...props, control: readmitted }));
  assert.match(readmittedMarkup, new RegExp(nextTurnId));
  assert.doesNotMatch(readmittedMarkup, /turn-orphan-before-dispatch/);
});
