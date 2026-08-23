import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  continuationOptionLabel,
  deriveRunView,
  filterTimelineByVerbosity,
  isExecuteStageNodeId,
  loadVerbosityPreference,
  parseVerbosityLevel,
  preferredContinuationNode,
  queueStateNotice,
  saveVerbosityPreference,
  splitHostBoundPrompt,
  timelineItemVerbosity,
  VERBOSITY_STORAGE_KEY,
  type TimelineItem,
} from "../src/runView";
import {
  queuePromptIndex,
  steerToggleOffered,
  steerUnavailableHint,
} from "../src/taskControl";
import { FollowUpMessage } from "../src/components/FollowUpMessage";
import { ContextPanel } from "../src/components/ContextPanel";
import type { TaskContextRevisionDetail, TaskContextView, WsEvent } from "../src/types";

// The production Vite transform supplies the automatic JSX runtime. The
// Node test transform executes TSX components through the classic runtime.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const graph = {
  id: "transcript-truth",
  name: "Transcript truth",
  nodes: [{
    id: "exec-work/execute-1-0",
    type: "model",
    label: "Executor",
    config: { provider: "claude", model: "claude" },
    position: { x: 0, y: 0 },
  }],
  edges: [],
} as Parameters<typeof deriveRunView>[0];

// ---------------------------------------------------------------------------
// Task 1 — queue truth
// ---------------------------------------------------------------------------

test("a blocked queue renders as blocked with its reason, never as resumed", () => {
  const blocked = queueStateNotice({
    type: "queue-state",
    mode: "running",
    admission: "blocked",
    reason: "hook_block_active",
    commandId: "command-1",
    ts: 1,
  });
  assert.equal(blocked.tone, "error");
  assert.match(blocked.title, /blocked/i);
  assert.ok(!/resum/i.test(blocked.title));
  assert.match(blocked.detail ?? "", /hook block active/);
  assert.match(blocked.detail ?? "", /wait until the block clears/);

  const view = deriveRunView(graph, [{
    type: "queue-state",
    mode: "running",
    admission: "blocked",
    reason: "hook_block_active",
    commandId: "command-1",
    ts: 1,
  }], "running");
  const card = view.timeline.find((item) => item.kind === "notice");
  assert.equal(card?.tone, "error");
  assert.match(card?.kind === "notice" ? card.title : "", /Queue admissions blocked/);
});

test("paused and resumed queue states keep their distinct titles", () => {
  const paused = queueStateNotice({ type: "queue-state", mode: "paused", admission: "paused", commandId: "c", ts: 1 });
  assert.equal(paused.tone, "warning");
  assert.match(paused.title, /paused/);
  const resumed = queueStateNotice({ type: "queue-state", mode: "running", admission: "eligible", commandId: "c", ts: 1 });
  assert.equal(resumed.tone, "success");
  assert.match(resumed.title, /resumed/);
  // The old bug: an admission-blocked event under mode "running" titled as resumed.
  const blockedRunning = queueStateNotice({ type: "queue-state", mode: "running", admission: "blocked", commandId: "c", ts: 1 });
  assert.match(blockedRunning.title, /blocked/);
});

// ---------------------------------------------------------------------------
// Task 2 — your messages are messages
// ---------------------------------------------------------------------------

const goalBoundRewrite = [
  "[Admission-bound host goal goal/1; active when this turn was admitted]",
  "Ship the solar system page.",
  "",
  "[Current operator prompt]",
  "make it so",
].join("\n");

function followUpEvents(prompt = goalBoundRewrite): WsEvent[] {
  return [
    { type: "prompt-queue", action: "enqueued", queueItemId: "queue-7", ordinal: 7, nodeId: "exec-work/execute-1-0", commandId: "c1", ts: 1 },
    { type: "prompt-queue", action: "admitted", queueItemId: "queue-7", ordinal: 7, nodeId: "exec-work/execute-1-0", turnId: "turn-9", commandId: "c1", ts: 2 },
    { type: "agent-turn-start", nodeId: "exec-work/execute-1-0", prompt, continued: true, ts: 3 },
  ];
}

test("an operator follow-up renders once, as itself, from enqueue through dispatch", () => {
  const view = deriveRunView(graph, followUpEvents(), "running");
  const followUps = view.timeline.filter((item): item is Extract<TimelineItem, { kind: "follow-up" }> => item.kind === "follow-up");
  assert.equal(followUps.length, 1);
  const followUp = followUps[0]!;
  assert.equal(followUp.state, "dispatched");
  assert.equal(followUp.ordinal, 7);
  assert.equal(followUp.text, "make it so");
  assert.match(followUp.hostContext ?? "", /Admission-bound host goal goal\/1/);
  assert.ok(!/make it so/.test(followUp.hostContext ?? ""), "operator text is not duplicated into the host preamble");
  // No contradicting "Follow-up turn" info notice remains.
  assert.ok(!view.timeline.some((item) => item.kind === "notice" && /follow-up turn/i.test(item.title)));
});

test("a queued follow-up that has not dispatched keeps its queued state and ordinal", () => {
  const view = deriveRunView(graph, [
    { type: "prompt-queue", action: "enqueued", queueItemId: "queue-3", ordinal: 3, nodeId: "exec-work/execute-1-0", commandId: "c1", ts: 1 },
  ], "running");
  const followUp = view.timeline.find((item): item is Extract<TimelineItem, { kind: "follow-up" }> => item.kind === "follow-up");
  assert.equal(followUp?.state, "queued");
  assert.equal(followUp?.ordinal, 3);
  assert.equal(followUp?.queueItemId, "queue-3");
  assert.equal(followUp?.text, undefined);
});

test("a cancelled follow-up is labeled cancelled instead of silently vanishing", () => {
  const view = deriveRunView(graph, [
    { type: "prompt-queue", action: "enqueued", queueItemId: "queue-4", ordinal: 4, nodeId: "exec-work/execute-1-0", commandId: "c1", ts: 1 },
    { type: "prompt-queue", action: "cancelled", queueItemId: "queue-4", ordinal: 4, nodeId: "exec-work/execute-1-0", commandId: "c1", ts: 2 },
  ], "running");
  const followUp = view.timeline.find((item): item is Extract<TimelineItem, { kind: "follow-up" }> => item.kind === "follow-up");
  assert.equal(followUp?.state, "cancelled");
});

test("a host-authored continuation (goal-loop feedback) never masquerades as an operator message", () => {
  const view = deriveRunView(graph, [
    { type: "agent-turn-start", nodeId: "exec-work/execute-1-0", prompt: "No artifacts yet. Examiner: files missing. Workspace: clean. Continue and finish.", continued: true, ts: 1 },
  ], "running");
  assert.equal(view.timeline.some((item) => item.kind === "follow-up"), false);
  const continuation = view.timeline.find((item) => item.kind === "notice");
  assert.match(continuation?.title ?? "", /Continuation turn/);
  assert.match(continuation?.detail ?? "", /No artifacts yet/);
});

test("a marker-less follow-up (no bound goal) still renders the operator's whole prompt", () => {
  const view = deriveRunView(graph, [
    { type: "prompt-queue", action: "enqueued", queueItemId: "queue-5", ordinal: 5, nodeId: "exec-work/execute-1-0", commandId: "c1", ts: 1 },
    { type: "prompt-queue", action: "admitted", queueItemId: "queue-5", ordinal: 5, nodeId: "exec-work/execute-1-0", turnId: "turn-5", commandId: "c1", ts: 2 },
    { type: "agent-turn-start", nodeId: "exec-work/execute-1-0", prompt: "ship it now", continued: true, ts: 3 },
  ], "running");
  const followUp = view.timeline.find((item): item is Extract<TimelineItem, { kind: "follow-up" }> => item.kind === "follow-up");
  assert.equal(followUp?.state, "dispatched");
  assert.equal(followUp?.text, "ship it now");
  assert.equal(followUp?.hostContext, undefined);
});

test("splitHostBoundPrompt separates the operator's words from host-constructed context", () => {
  const split = splitHostBoundPrompt(goalBoundRewrite);
  assert.equal(split.operatorText, "make it so");
  assert.match(split.hostContext ?? "", /Admission-bound host goal/);
  assert.deepEqual(splitHostBoundPrompt("plain follow-up"), { operatorText: "plain follow-up" });
  const replay = splitHostBoundPrompt([
    "[SpagheDAG controlled context revision ctx-1]",
    "prior summary",
    "[Admission-bound host goal goal/2; active when this turn was admitted]",
    "objective",
    "[Current operator prompt]",
    "continue",
  ].join("\n\n"));
  assert.equal(replay.operatorText, "continue");
  assert.match(replay.hostContext ?? "", /controlled context replay|Admission-bound host goal/);
});

test("FollowUpMessage renders a user-role bubble with the operator text and a preamble disclosure", () => {
  const markup = renderToStaticMarkup(React.createElement(FollowUpMessage, {
    item: {
      id: "1:prompt-queue",
      kind: "follow-up",
      nodeId: "exec-work/execute-1-0",
      ordinal: 7,
      queueItemId: "queue-7",
      state: "dispatched",
      text: "make it so",
      hostContext: "[Admission-bound host goal goal/1]\nShip it.",
    },
    nodeLabel: "Executor",
  }));
  assert.match(markup, /user-message/);
  assert.match(markup, /You · follow-up #7 · Sent to Executor/);
  assert.match(markup, /make it so/);
  assert.match(markup, /follow-up-host-context/);
  assert.match(markup, /Admission-bound host goal/);

  const queued = renderToStaticMarkup(React.createElement(FollowUpMessage, {
    item: { id: "2:prompt-queue", kind: "follow-up", queueItemId: "queue-8", ordinal: 8, state: "queued" },
    prompt: "hold my beer",
  }));
  assert.match(queued, /You · follow-up #8 · Queued/);
  assert.match(queued, /hold my beer/);
});

// ---------------------------------------------------------------------------
// Task 3 — verbosity levels
// ---------------------------------------------------------------------------

function sampleTimeline(): TimelineItem[] {
  return [
    { id: "1", kind: "stage", nodeId: "exec-work/execute-1-0" },
    { id: "2", kind: "message", nodeId: "exec-work/execute-1-0", text: "assistant narration" },
    { id: "3", kind: "follow-up", state: "dispatched", text: "operator words" },
    { id: "4", kind: "reasoning", nodeId: "exec-work/execute-1-0", text: "inner monologue" },
    { id: "5", kind: "tool", nodeId: "exec-work/execute-1-0", toolId: "t1", title: "Bash", payload: {} },
    { id: "6", kind: "plan", nodeId: "exec-work/execute-1-0", payload: {} },
    { id: "7", kind: "notice", tone: "error", title: "Stage failed" },
    { id: "8", kind: "notice", tone: "info", accent: "queue", title: "Queue admissions resumed" },
    { id: "9", kind: "notice", tone: "info", accent: "data", title: "routing-value card" },
    { id: "10", kind: "notice", tone: "info", accent: "loop", verbosity: "narrate", title: "Exit loop · delivered" },
    { id: "11", kind: "notice", tone: "info", title: "Routed as build" },
    { id: "12", kind: "notice", tone: "info", verbosity: "debug", title: "Memory recalled · 1 record" },
    { id: "13", kind: "instruction", nodeId: "exec-work/execute-1-0", delivery: {} as Extract<WsEvent, { type: "instruction-delivery" }> },
  ];
}

test("narrate keeps milestones and operator messages, drops machinery and tools", () => {
  const narrate = filterTimelineByVerbosity(sampleTimeline(), "narrate");
  assert.deepEqual(narrate.map((item) => item.kind), ["stage", "message", "follow-up", "notice", "notice", "notice"]);
  assert.ok(narrate.some((item) => item.kind === "notice" && item.title === "Stage failed"));
  assert.ok(narrate.some((item) => item.kind === "notice" && item.title === "Queue admissions resumed"));
  assert.ok(narrate.some((item) => item.kind === "notice" && item.title === "Exit loop · delivered"));
  assert.ok(!narrate.some((item) => item.kind === "tool" || item.kind === "reasoning" || item.kind === "plan"));
  assert.ok(!narrate.some((item) => item.kind === "notice" && item.title === "routing-value card"));
});

test("work is the default breadth: tools and text in, reasoning and memory out", () => {
  const work = filterTimelineByVerbosity(sampleTimeline(), "work");
  assert.deepEqual(work.map((item) => item.kind), [
    "stage", "message", "follow-up", "tool", "plan", "notice", "notice", "notice", "notice", "instruction",
  ]);
  assert.ok(!work.some((item) => item.kind === "reasoning"));
  assert.ok(!work.some((item) => item.kind === "notice" && item.title === "Memory recalled · 1 record"));
  const debug = filterTimelineByVerbosity(sampleTimeline(), "debug");
  assert.equal(debug.length, sampleTimeline().length);
});

test("deriveRunView notices classify: queue truth is narrate, memory machinery is debug", () => {
  const view = deriveRunView(graph, [
    { type: "queue-state", mode: "running", admission: "blocked", reason: "hook_block_active", commandId: "c", ts: 1 },
    { type: "memory-recall", nodeId: "exec-work/execute-1-0", entries: 1, confidence: 0.5, comparisonRecommended: false, ts: 2 },
  ], "running");
  const blockedCard = view.timeline.find((item) => item.kind === "notice" && /blocked/.test(item.title));
  const memoryCard = view.timeline.find((item) => item.kind === "notice" && /Memory recalled/.test(item.title));
  assert.equal(blockedCard && timelineItemVerbosity(blockedCard), "narrate");
  assert.equal(memoryCard && timelineItemVerbosity(memoryCard), "debug");
});

test("verbosity preference persists per operator and fails closed to work", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  assert.equal(loadVerbosityPreference(storage), "work");
  saveVerbosityPreference(storage, "narrate");
  assert.equal(store.get(VERBOSITY_STORAGE_KEY), "narrate");
  assert.equal(loadVerbosityPreference(storage), "narrate");
  store.set(VERBOSITY_STORAGE_KEY, "verbose!");
  assert.equal(loadVerbosityPreference(storage), "work");
  assert.equal(parseVerbosityLevel("debug"), "debug");
  assert.equal(parseVerbosityLevel("nope"), undefined);
});

// ---------------------------------------------------------------------------
// Task 4 — reply targeting defaults
// ---------------------------------------------------------------------------

test("continuation prefers the active turn, then an execute-stage seat, then the newest session", () => {
  assert.equal(preferredContinuationNode(["plan/propose-1", "judge/synthesis-1"], "plan/propose-1"), "plan/propose-1");
  // Newest session is a read-only judge; the older execute seat must win.
  assert.equal(
    preferredContinuationNode(["exec-work/execute-2-0", "judge/examine-1"]),
    "exec-work/execute-2-0",
  );
  assert.equal(
    preferredContinuationNode(["judge/examine-1", "plan/propose-2"]),
    "plan/propose-2",
  );
  assert.equal(preferredContinuationNode([]), undefined);
  assert.equal(isExecuteStageNodeId("exec-work/execute-2-0"), true);
  assert.equal(isExecuteStageNodeId("adaptive/EXEC_WORK/build-1"), true);
  assert.equal(isExecuteStageNodeId("judge/examine-1"), false);
});

test("queue-target option labels are stage-role words with ids only in the tooltip", () => {
  assert.equal(continuationOptionLabel("exec-work/execute-2-0"), "Execute · wave 2");
  assert.equal(continuationOptionLabel("deliberate/spark-judge"), "Spark judge");
  assert.equal(continuationOptionLabel("Executor lane", "Judge we trust"), "Judge we trust");
});

// ---------------------------------------------------------------------------
// Task 5 — steer gating
// ---------------------------------------------------------------------------

function steerTarget(overrides: Record<string, unknown>) {
  return {
    turnId: "turn-1",
    nodeId: "exec-work/execute-1-0",
    backend: "claude",
    sessionId: "session-1",
    dispatchId: "dispatch-1",
    generation: 0,
    mode: "immediate",
    availability: "ready",
    ...overrides,
  };
}

test("steer is offered only when a live target actually supports it", () => {
  assert.equal(steerToggleOffered([steerTarget({})]), true);
  assert.equal(
    steerToggleOffered([
      steerTarget({ mode: "unsupported", availability: "unsupported", reason: "capability_not_advertised" }),
      steerTarget({ turnId: "turn-2", mode: "unsupported", availability: "unsupported", reason: "steer_in_flight" }),
    ]),
    false,
  );
});

test("an all-unsupported steer list yields a quiet hint, not a wedged composer", () => {
  assert.equal(steerUnavailableHint([steerTarget({ mode: "unsupported", availability: "unsupported", reason: "capability_not_advertised" })]), "same-turn steer unavailable");
  assert.equal(steerUnavailableHint([steerTarget({})]), undefined);
  assert.equal(steerUnavailableHint([]), undefined);
});

test("queue prompt index surfaces the frozen operator text per queue item", () => {
  const control = {
    queue: {
      items: [
        { queueItemId: "queue-1", prompt: "continue building", status: "queued" },
        { queueItemId: "queue-2", prompt: "  ", status: "queued" },
      ],
    },
  };
  const index = queuePromptIndex(control as never);
  assert.equal(index.get("queue-1"), "continue building");
  assert.equal(index.has("queue-2"), false);
  assert.equal(queuePromptIndex(undefined).size, 0);
});

// ---------------------------------------------------------------------------
// Task 6 — W5.6 disclosure defaults
// ---------------------------------------------------------------------------

/**
 * Strips every <details> body (innermost-first to tolerate nesting) so the
 * remaining markup is exactly what renders above the fold by default.
 */
function aboveFoldMarkup(markup: string): string {
  let visible = markup;
  let previous: string;
  do {
    previous = visible;
    visible = visible.replace(/<details[^>]*>[\s\S]*?<\/details>/g, "");
  } while (visible !== previous);
  return visible;
}

const contextRevisionDetail: TaskContextRevisionDetail = {
  contextRevisionId: "11111111-2222-4333-8444-555555555555",
  taskId: "task/one",
  ordinal: 1,
  kind: "initial",
  dispatchMode: "fresh_session_replay",
  source: { fromSeq: 0, toSeq: 12, eventCount: 13, sha256: "a".repeat(64) },
  summary: { text: "compaction summary", sha256: "b".repeat(64), bytes: 48, origin: "operator" },
  retained: { referenceDigest: "c".repeat(64) },
  estimate: { beforeTokens: 4000, afterTokens: 1000, method: "bytes_div_4" },
  verification: { status: "structurally_verified", sourceHashVerified: true, summaryHashVerified: true, semanticStatus: "unverified", verifiedAt: 1_787_300_000_000 },
  createdAt: 1_787_300_000_000,
};

const contextView: TaskContextView = {
  protocol: "spaghedag.task-context",
  version: 1,
  taskId: "task/one",
  taskRevision: 3,
  activeContextRevisionId: contextRevisionDetail.contextRevisionId,
  revisions: [{ ...contextRevisionDetail, summary: { ...contextRevisionDetail.summary, text: undefined }, active: true }],
  eligibility: { canCompact: true, headSeq: 12, requiredQueueMode: "paused" },
  capabilities: {
    manualCompaction: true,
    automaticCompaction: false,
    deletesTranscript: false,
    providerContextReduction: "fresh_session_replay",
    combinedRewind: false,
  },
  updatedAt: 1_787_300_000_000,
};

test("W5.6: context panel leads with human state and keeps digests one disclosure down", () => {
  const markup = renderToStaticMarkup(React.createElement(ContextPanel, {
    taskId: "task/one",
    context: contextView,
    detail: contextRevisionDetail,
    loading: false,
    onRefresh: () => undefined,
    onSelectRevision: () => undefined,
    onCompact: async () => true,
    onConversationCheckpoint: () => undefined,
    onOpenFileCheckpoints: () => undefined,
  }));
  const visible = aboveFoldMarkup(markup);
  // Human one-line summary leads.
  assert.match(visible, /1 revision · active #1 initial context/);
  assert.match(visible, /Compaction available at a quiescent boundary/);
  // No hex digest or UUID survives above the fold.
  assert.ok(!/[0-9a-f]{16,}/i.test(visible), `no long hex above the fold: ${visible.slice(0, 400)}`);
  assert.ok(!/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}/i.test(visible), "no UUID above the fold");
  // Evidence remains available exactly one disclosure down.
  assert.match(markup, /evidence-disclosure/);
  assert.match(markup, new RegExp("a".repeat(64)));
  assert.match(markup, /11111111-2222-4333-8444-555555555555/);
});

test("W5.6: evidence disclosures never dump their body into the default view", () => {
  const followUp = renderToStaticMarkup(React.createElement(FollowUpMessage, {
    item: { id: "x", kind: "follow-up", state: "dispatched", text: "go", hostContext: "preamble bytes" },
  }));
  const visible = aboveFoldMarkup(followUp);
  assert.match(visible, /go/);
  assert.ok(!visible.includes("preamble bytes"));
  assert.match(followUp, /preamble bytes/);
});

// ---------------------------------------------------------------------------
// Source contracts for the RunConsole wiring (the component itself is too
// session-bound to SSR; the wiring is pinned the way automations.test.ts
// pins its composer contracts).
// ---------------------------------------------------------------------------

test("the verbosity selector lives in the transcript header, never in the composer", () => {
  const source = readFileSync(new URL("../src/components/RunConsole.tsx", import.meta.url), "utf8");
  const toolbar = source.indexOf("transcript-toolbar");
  const transcript = source.indexOf("conversation-scroll");
  const composer = source.indexOf("composer-area");
  assert.ok(toolbar !== -1 && transcript !== -1 && composer !== -1);
  assert.ok(toolbar < transcript && transcript < composer, "toolbar renders above the transcript, before the composer region");
  assert.match(source, /aria-label="Transcript verbosity"/);
  assert.match(source, /filterTimelineByVerbosity\(view\.timeline, verbosity\)/);
  // The windowed transcript is built from the filtered list.
  assert.match(source, /timelineWindow\(filteredTimeline, visibleTimelineCount\)/);
});

test("Esc interrupts the active turn only when no menu, modal, editor, or field is open", () => {
  const source = readFileSync(new URL("../src/components/RunConsole.tsx", import.meta.url), "utf8");
  const escStart = source.indexOf("Esc interrupts the active turn");
  assert.ok(escStart !== -1);
  const handler = source.slice(escStart, escStart + 900);
  assert.match(handler, /event\.key !== "Escape"/);
  assert.match(handler, /closest\("input, textarea, select/);
  assert.match(handler, /taskMenuOpen \|\| renamingTask \|\| forkOpen \|\| projectFormOpen \|\| setupOpen/);
  assert.match(handler, /interruptTurn\(activeTurnId\)/);
});

test("the composer offers Steer only when a supported target exists and falls back to queue", () => {
  const source = readFileSync(new URL("../src/components/RunConsole.tsx", import.meta.url), "utf8");
  assert.match(source, /steerToggleOffered\(taskControl\.steerTargets\) &&/);
  assert.match(source, /target\.mode === "immediate" && target\.turnId === delivery\.turnId/);
  assert.match(source, /steerQuietHint \? ` · \$\{steerQuietHint\}` : ""/);
  assert.match(source, /preferredContinuationNode\(sessionNodes, taskControl\.activeTurn\?\.nodeId\)/);
  assert.match(source, /<option key=\{nodeId\} value=\{nodeId\} title=\{nodeId\}>/);
});
