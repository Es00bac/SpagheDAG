import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getRunContext, getRunGoal, getRunGoals, getRunLineage } from "../src/api";
import { ContextPanel } from "../src/components/ContextPanel";
import { ForkDialog, wrappedModalFocusIndex } from "../src/components/ForkDialog";
import { GoalPanel } from "../src/components/GoalPanel";
import { deriveRunView } from "../src/runView";
import {
  parseTaskContextRevisionDetail,
  parseTaskContextView,
  parseTaskGoalDetail,
  parseTaskGoalList,
  parseTaskLineageView,
} from "../src/sessionLifecycle";
import {
  clearSessionCommandLock,
  locksForTask,
  rememberSessionCommandLock,
  type SessionCommandLockState,
} from "../src/sessionCommandLocks";
import type { Graph } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const taskId = "task/lifecycle";
const goalId = "goal-1";
const revisionId = "context-1";

function goalRecord() {
  return {
    goalId,
    taskId,
    objective: "Ship exact lifecycle controls",
    state: "active",
    budget: { maxTurns: 12, maxInputTokens: 50_000, maxElapsedMs: 3_600_000 },
    usage: {
      turns: 3,
      inputTokens: 9_000,
      outputTokens: 2_000,
      elapsedMs: 600_000,
      inputTokensKnown: true,
      outputTokensKnown: false,
      elapsedKnown: true,
    },
    verification: {
      required: true,
      criteria: ["Tests pass"],
      status: "pending",
      evidenceIds: ["evidence-event"],
    },
    evidenceCount: 2,
    createdByCommandId: "command-goal",
    createdAt: 1_787_300_000_000,
    updatedAt: 1_787_300_000_100,
  };
}

function goalListFixture() {
  return {
    protocol: "spaghedag.task-goals",
    version: 1,
    taskId,
    taskRevision: 12,
    activeGoalId: goalId,
    goals: [goalRecord()],
    updatedAt: 1_787_300_000_100,
  };
}

function goalDetailFixture() {
  return {
    ...goalRecord(),
    evidence: [{
      evidenceId: "evidence-event",
      goalId,
      taskId,
      kind: "event",
      summary: "Turn completed with exact event evidence",
      outcome: "supports",
      eventSeq: 18,
      createdByCommandId: "command-evidence-1",
      createdAt: 1_787_300_000_080,
    }, {
      evidenceId: "evidence-artifact",
      goalId,
      taskId,
      sourceTaskId: "task/ancestor",
      kind: "artifact",
      summary: "Build artifact retained",
      outcome: "neutral",
      artifactId: "artifact-build-1",
      createdByCommandId: "command-evidence-2",
      createdAt: 1_787_300_000_090,
    }],
  };
}

function lineageFixture() {
  return {
    protocol: "spaghedag.task-lineage",
    version: 1,
    taskId,
    taskRevision: 12,
    headSeq: 24,
    children: [],
    inheritedGoalIds: [],
    frozen: {
      configDigest: "a".repeat(64),
      instructionDigest: "b".repeat(64),
      extensionDigest: "c".repeat(64),
      referenceDigest: "d".repeat(64),
      contextRevisionId: revisionId,
    },
    eligibleBoundary: { baseTurnId: "turn-4", baseEventSeq: 22, headSeq: 24 },
    eligibility: { canFork: true },
    capabilities: { isolatedGitWorktree: true, sharedWritable: false },
  };
}

function contextDetailFixture() {
  return {
    contextRevisionId: revisionId,
    taskId,
    ordinal: 1,
    kind: "initial",
    dispatchMode: "native",
    source: { fromSeq: 1, toSeq: 0, eventCount: 0, sha256: "e".repeat(64) },
    summary: { text: "", sha256: "f".repeat(64), bytes: 0, origin: "operator" },
    retained: { instructionDigest: "b".repeat(64), referenceDigest: "d".repeat(64) },
    estimate: { beforeTokens: 0, afterTokens: 0, method: "bytes_div_4" },
    verification: {
      status: "structurally_verified",
      sourceHashVerified: true,
      summaryHashVerified: true,
      semanticStatus: "unverified",
      verifiedAt: 1_787_300_000_000,
    },
    createdAt: 1_787_300_000_000,
  };
}

function contextViewFixture() {
  const detail = contextDetailFixture();
  return {
    protocol: "spaghedag.task-context",
    version: 1,
    taskId,
    taskRevision: 12,
    activeContextRevisionId: revisionId,
    revisions: [{ ...detail, summary: { ...detail.summary, text: undefined }, active: true }],
    eligibility: { canCompact: true, headSeq: 24, requiredQueueMode: "paused" },
    capabilities: {
      manualCompaction: true,
      automaticCompaction: false,
      deletesTranscript: false,
      providerContextReduction: "fresh_session_replay",
      combinedRewind: false,
    },
    updatedAt: 1_787_300_000_100,
  };
}

test("goal resources preserve budgets, unknown usage truth, evidence, and verification", () => {
  const list = parseTaskGoalList(goalListFixture(), taskId);
  assert.equal(list.goals[0]?.usage.outputTokensKnown, false);
  assert.equal(list.goals[0]?.budget.maxTurns, 12);
  const detail = parseTaskGoalDetail(goalDetailFixture(), taskId, goalId);
  assert.equal(detail.evidence[0]?.eventSeq, 18);
  assert.equal(detail.evidence[1]?.artifactId, "artifact-build-1");
  assert.equal(detail.evidence[1]?.sourceTaskId, "task/ancestor");
});

test("goal evidence identity is required and exclusive for every kind", () => {
  const fixture = goalDetailFixture();
  assert.throws(() => parseTaskGoalDetail({
    ...fixture,
    evidence: [{ ...fixture.evidence[0], eventSeq: undefined }],
  }, taskId, goalId), /requires only an event sequence/i);
  assert.throws(() => parseTaskGoalDetail({
    ...fixture,
    evidence: [{ ...fixture.evidence[1], eventSeq: 3 }],
  }, taskId, goalId), /requires only an artifact ID/i);
  assert.throws(() => parseTaskGoalDetail({
    ...fixture,
    evidence: [{ ...fixture.evidence[0], kind: "test", eventSeq: 3 }],
  }, taskId, goalId), /cannot carry event or artifact identity/i);
});

test("goal evidence source-task provenance is canonical and limited to inherited durable sources", () => {
  const fixture = goalDetailFixture();
  assert.equal(parseTaskGoalDetail(fixture, taskId, goalId).evidence[1]?.sourceTaskId, "task/ancestor");
  assert.throws(() => parseTaskGoalDetail({
    ...fixture,
    evidence: [{ ...fixture.evidence[0], sourceTaskId: taskId }],
  }, taskId, goalId), /source task must differ/i);
  assert.throws(() => parseTaskGoalDetail({
    ...fixture,
    evidence: [{
      ...fixture.evidence[0],
      kind: "operator_note",
      eventSeq: undefined,
      sourceTaskId: "task/ancestor",
    }],
  }, taskId, goalId), /only valid for event or artifact/i);
  assert.throws(() => parseTaskGoalDetail({
    ...fixture,
    evidence: [{ ...fixture.evidence[0], sourceTaskId: " " }],
  }, taskId, goalId), /invalid source task/i);
});

test("lineage parser requires server-authored frozen digests, exact boundary, and isolation truth", () => {
  const lineage = parseTaskLineageView(lineageFixture(), taskId);
  assert.equal(lineage.eligibleBoundary?.baseTurnId, "turn-4");
  assert.equal(lineage.frozen.configDigest, "a".repeat(64));
  assert.equal(lineage.capabilities.sharedWritable, false);
  assert.throws(() => parseTaskLineageView({ ...lineageFixture(), frozen: undefined }, taskId), /frozen configuration/i);
  assert.throws(() => parseTaskLineageView({
    ...lineageFixture(),
    capabilities: { isolatedGitWorktree: true, sharedWritable: true },
  }, taskId), /capability/i);
});

test("context resources preserve empty initial base, token estimates, hashes, and quiescence truth", () => {
  const context = parseTaskContextView(contextViewFixture(), taskId);
  assert.equal(context.eligibility.headSeq, 24);
  assert.equal(context.revisions[0]?.source.fromSeq, 1);
  assert.equal(context.revisions[0]?.source.toSeq, 0);
  const detail = parseTaskContextRevisionDetail(contextDetailFixture(), taskId, revisionId);
  assert.equal(detail.verification.semanticStatus, "unverified");
  assert.throws(() => parseTaskContextView({
    ...contextViewFixture(),
    eligibility: { canCompact: true, headSeq: 24, requiredQueueMode: "running" },
  }, taskId), /eligibility/i);
});

test("lifecycle GET APIs encode exact task, goal, lineage, context, and revision routes", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  const responses = [goalListFixture(), goalDetailFixture(), lineageFixture(), contextViewFixture()];
  globalThis.fetch = (async (input) => {
    requested.push(String(input));
    return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await getRunGoals(taskId);
    await getRunGoal(taskId, goalId);
    await getRunLineage(taskId);
    await getRunContext(taskId);
    assert.deepEqual(requested, [
      "/api/runs/task%2Flifecycle/goals",
      "/api/runs/task%2Flifecycle/goals/goal-1",
      "/api/runs/task%2Flifecycle/lineage",
      "/api/runs/task%2Flifecycle/context",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("goal panel exposes accessible budget progress and truthful host-bound limitations", () => {
  const goals = parseTaskGoalList(goalListFixture(), taskId);
  const detail = parseTaskGoalDetail(goalDetailFixture(), taskId, goalId);
  const markup = renderToStaticMarkup(React.createElement(GoalPanel, {
    goals,
    detail,
    selectedGoalId: goalId,
    loading: false,
    error: "Concurrent goal read failed",
    commandLocked: true,
    onRefresh: () => undefined,
    onSelect: () => undefined,
    onCreate: async () => false,
    onUpdate: async () => false,
  }));
  assert.match(markup, /role="progressbar"/);
  assert.match(markup, /output tokens.*unknown/i);
  assert.match(markup, /Goal pause ≠ queue pause/);
  assert.match(markup, /Automatic goal driving is unsupported/);
  assert.match(markup, /Concurrent goal read failed/);
  assert.match(markup, /Inherited/);
  assert.match(markup, /source task/);
  assert.match(markup, /task\/ancestor/);
  assert.match(markup, /artifact artifact-build-1/);
  assert.match(markup, /Inherited durable source: task task\/ancestor, artifact artifact-build-1/);
  const emptyMarkup = renderToStaticMarkup(React.createElement(GoalPanel, {
    goals: parseTaskGoalList({ ...goalListFixture(), activeGoalId: undefined, goals: [] }, taskId),
    loading: false,
    error: "Goal detail could not load",
    onRefresh: () => undefined,
    onSelect: () => undefined,
    onCreate: async () => false,
    onUpdate: async () => false,
  }));
  assert.match(emptyMarkup, /Goal detail could not load/);
});

test("fork dialog shows exact cutoff, digests, isolation, exclusions, and a focusable modal", () => {
  const markup = renderToStaticMarkup(React.createElement(ForkDialog, {
    open: true,
    taskTitle: "Lifecycle task",
    lineage: parseTaskLineageView(lineageFixture(), taskId),
    goals: parseTaskGoalList(goalListFixture(), taskId),
    loading: false,
    busy: false,
    onRefresh: () => undefined,
    onClose: () => undefined,
    onConfirm: () => undefined,
  }));
  assert.match(markup, /aria-modal="true"/);
  assert.match(markup, /tabindex="-1"/);
  assert.match(markup, /turn-4/);
  assert.match(markup, new RegExp("a".repeat(64)));
  assert.match(markup, /Isolated Git worktree/);
  assert.match(markup, /Provider sessions/);
  assert.match(markup, /Restore both.*unavailable/is);
  assert.equal(wrappedModalFocusIndex(0, 4, true), 3);
  assert.equal(wrappedModalFocusIndex(3, 4, false), 0);
  assert.equal(wrappedModalFocusIndex(1, 4, false), undefined);
});

test("context panel distinguishes fresh replay, transcript retention, empty base, and unsupported combined rewind", () => {
  const context = parseTaskContextView(contextViewFixture(), taskId);
  const detail = parseTaskContextRevisionDetail(contextDetailFixture(), taskId, revisionId);
  const markup = renderToStaticMarkup(React.createElement(ContextPanel, {
    taskId,
    context,
    detail,
    lineage: parseTaskLineageView(lineageFixture(), taskId),
    loading: false,
    onRefresh: () => undefined,
    onSelectRevision: () => undefined,
    onCompact: async () => false,
    onConversationCheckpoint: () => undefined,
    onOpenFileCheckpoints: () => undefined,
  }));
  assert.match(markup, /Fresh-session replay/);
  assert.match(markup, /Always retained/);
  assert.match(markup, /empty native base/i);
  assert.match(markup, /reference digest is audit evidence, not automatic replay/i);
  assert.match(markup, /Both/);
  assert.match(markup, /Unavailable/);
});

test("goal, fork, and context events retain distinct semantic timeline accents", () => {
  const graph: Graph = { id: "g", name: "G", nodes: [], edges: [] };
  const view = deriveRunView(graph, [{
    type: "goal-state",
    goalId,
    state: "paused",
    ts: 1,
  }, {
    type: "task-fork",
    action: "created",
    parentTaskId: taskId,
    childTaskId: "child",
    baseTurnId: "turn-4",
    baseEventSeq: 22,
    isolation: "isolated_git_worktree",
    contextRevisionId: revisionId,
    goalInheritance: "none",
    commandId: "command-fork",
    ts: 2,
  }, {
    type: "context-revision",
    contextRevisionId: revisionId,
    action: "created",
    kind: "initial",
    sourceFromSeq: 1,
    sourceToSeq: 0,
    sourceSha256: "e".repeat(64),
    ts: 3,
  }], "ok", "");
  assert.deepEqual(view.timeline.map((item) => item.kind === "notice" ? item.accent : undefined), ["goal", "fork", "context"]);
  assert.match(view.timeline[2]?.kind === "notice" ? view.timeline[2].detail ?? "" : "", /empty native base/);
});

test("uncertain lifecycle locks remain exact per task and command until that receipt settles", () => {
  let state: SessionCommandLockState = {};
  state = rememberSessionCommandLock(state, { taskId: "task-a", commandId: "command-fork", intentType: "task.fork" });
  state = rememberSessionCommandLock(state, { taskId: "task-a", commandId: "command-compact", intentType: "context.compact" });
  state = rememberSessionCommandLock(state, { taskId: "task-b", commandId: "command-goal", intentType: "goal.set" });
  assert.equal(locksForTask(state, "task-a").length, 2);
  assert.equal(locksForTask(state, "task-b").length, 1);
  assert.strictEqual(clearSessionCommandLock(state, "task-a", "wrong-command"), state);
  state = clearSessionCommandLock(state, "task-a", "command-fork");
  assert.deepEqual(locksForTask(state, "task-a").map((lock) => lock.commandId), ["command-compact"]);
  assert.equal(locksForTask(state, "task-b")[0]?.commandId, "command-goal");
});
