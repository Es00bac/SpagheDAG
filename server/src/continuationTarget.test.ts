import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import {
  type AgentSessionRecord,
  DurableStore,
  continuationSeatKind,
  preferContinuationSessions,
} from "./durableStore.js";
import {
  freshMissionSeat,
  kickPromptQueue,
  listPreferredContinuationSessions,
  resolveAcpContinuationTarget,
  resolveDefaultContinuationTarget,
} from "./engine.js";
import { installDurableStoreForTests } from "./store.js";
import type {
  Graph,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandIntent,
  WsEvent,
} from "./types.js";

/** An adaptive controller whose lanes carry their stage in the node id. */
function adaptiveGraph(id = randomUUID()): Graph {
  return {
    id,
    name: "Continuation targeting fixture",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "steady",
        type: "adaptive",
        label: "Adaptive controller",
        config: { runtime: "acp", permissionPolicy: "allow", timeoutSec: 1200 },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-steady", from: "input", to: "steady", kind: "success" },
      { id: "steady-output", from: "steady", to: "output", kind: "success" },
    ],
  };
}

function fixedModelGraph(id = randomUUID()): Graph {
  return {
    id,
    name: "Fixed agent fixture",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "agent",
        type: "model",
        label: "Agent",
        config: { provider: "codex", model: "gpt-5.3-codex", runtime: "acp" },
        position: { x: 0, y: 100 },
      },
      {
        id: "reviewer",
        type: "review",
        label: "Reviewer",
        config: { provider: "codex", model: "gpt-5.3-codex", runtime: "acp" },
        position: { x: 0, y: 150 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-agent", from: "input", to: "agent", kind: "success" },
      { id: "agent-reviewer", from: "agent", to: "reviewer", kind: "success" },
      { id: "reviewer-output", from: "reviewer", to: "output", kind: "success" },
    ],
  };
}

function runRecord(taskId: string, graph: Graph, events: WsEvent[] = []): RunRecord {
  return {
    id: taskId,
    graphId: graph.id,
    graph,
    prompt: "initial operator prompt",
    cwd: "/tmp",
    revision: 0,
    status: "running",
    events,
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

function session(
  runId: string,
  nodeId: string,
  updatedAt: number,
  backend: AgentSessionRecord["backend"] = "glm",
): AgentSessionRecord {
  return {
    key: `${runId}:${nodeId}`,
    runId,
    nodeId,
    backend,
    agentSessionId: randomUUID(),
    cwd: "/tmp",
    status: "idle",
    protocolVersion: 1,
    capabilities: { loadSession: true },
    createdAt: updatedAt,
    updatedAt,
  };
}

function command<T extends TaskCommandIntent>(
  taskId: string,
  expectedRevision: number,
  intent: T,
  commandId = randomUUID(),
): TaskCommandEnvelope & { intent: T } {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId,
    expectedRevision,
    actor: "operator:test",
    intent,
  };
}

// ---------------------------------------------------------------------------
// Seat classification and preference
// ---------------------------------------------------------------------------

test("seat classification reads the stage out of synthetic lane ids", () => {
  const graph = adaptiveGraph();
  assert.equal(continuationSeatKind(graph, "steady/execute-1"), "execute");
  assert.equal(continuationSeatKind(graph, "steady/execute-0-1"), "execute");
  assert.equal(continuationSeatKind(graph, "steady/judge-2"), "read-only");
  assert.equal(continuationSeatKind(graph, "steady/propose-0-2"), "read-only");
  assert.equal(continuationSeatKind(graph, "steady/verify-1"), "read-only");
  assert.equal(continuationSeatKind(graph, "steady/plan-1"), "read-only");
  assert.equal(continuationSeatKind(graph, "steady"), "unknown");
});

test("fixed model nodes are execute seats and review nodes are read-only", () => {
  const graph = fixedModelGraph();
  assert.equal(continuationSeatKind(graph, "agent"), "execute");
  assert.equal(continuationSeatKind(graph, "reviewer"), "read-only");
});

test("executor preference picks the execute seat over a newer judge session", () => {
  const graph = adaptiveGraph();
  const ordered = preferContinuationSessions(graph, [
    session("run-1", "steady/judge-1", 900),
    session("run-1", "steady/execute-1", 100),
  ]);
  assert.deepEqual(
    ordered.map((candidate) => candidate.nodeId),
    ["steady/execute-1", "steady/judge-1"],
    "recency loses to write capability; a judge cannot carry out 'make it so'",
  );
});

test("preference keeps recency as the tiebreak inside a tier", () => {
  const graph = adaptiveGraph();
  const ordered = preferContinuationSessions(graph, [
    session("run-1", "steady/execute-1", 100),
    session("run-1", "steady/execute-2", 900),
  ]);
  assert.deepEqual(ordered.map((candidate) => candidate.nodeId), ["steady/execute-2", "steady/execute-1"]);
});

// ---------------------------------------------------------------------------
// Host-chosen targets never land on read-only lanes
// ---------------------------------------------------------------------------

test("a host-chosen continuation refuses a read-only deliberation lane", () => {
  const graph = adaptiveGraph();
  const nodeId = "steady/judge-1";
  const record = runRecord(randomUUID(), graph, [
    { type: "node-start", nodeId, provider: "glm", model: "glm-5.3", ts: 2 },
  ]);
  assert.throws(
    () => resolveAcpContinuationTarget(record, session(record.id, nodeId, 5), "make it so", { hostChosen: true }),
    /continuation_target_read_only/,
  );
});

test("an explicit client-chosen read-only node is still honoured when it is resumable", () => {
  const graph = adaptiveGraph();
  const nodeId = "steady/judge-1";
  const record = runRecord(randomUUID(), graph, [
    { type: "node-start", nodeId, provider: "glm", model: "glm-5.3", ts: 2 },
  ]);
  const target = resolveAcpContinuationTarget(record, session(record.id, nodeId, 5), "explain your verdict");
  assert.equal(target.nodeId, nodeId);
  assert.equal(target.stage, "judge");
  assert.equal(target.permissionPolicy, "deny", "honoured, but still read-only");
});

test("the host default resolves onto the execute seat even when a judge session is newer", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-continuation-default-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph = adaptiveGraph();
  try {
    store.saveRun(runRecord(taskId, graph, [
      { type: "node-start", nodeId: "steady/execute-1", provider: "glm", model: "glm-5.3", ts: 2 },
      { type: "node-start", nodeId: "steady/judge-1", provider: "glm", model: "glm-5.3", ts: 3 },
    ]));
    store.upsertAgentSession(session(taskId, "steady/execute-1", 100));
    store.upsertAgentSession(session(taskId, "steady/judge-1", 900));
    assert.deepEqual(
      listPreferredContinuationSessions(taskId).map((candidate) => candidate.nodeId),
      ["steady/execute-1", "steady/judge-1"],
    );
    const target = resolveDefaultContinuationTarget(taskId, "make it so");
    assert.equal(target?.nodeId, "steady/execute-1");
    assert.equal(target?.stage, "execute");
    assert.notEqual(target?.permissionPolicy, "deny");
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the host default returns nothing rather than a read-only seat", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-continuation-none-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const graph = adaptiveGraph();
  try {
    store.saveRun(runRecord(taskId, graph, [
      { type: "node-start", nodeId: "steady/judge-1", provider: "glm", model: "glm-5.3", ts: 3 },
    ]));
    store.upsertAgentSession(session(taskId, "steady/judge-1", 900));
    assert.equal(resolveDefaultContinuationTarget(taskId, "make it so"), undefined);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The fresh-mission seat
// ---------------------------------------------------------------------------

test("a fresh mission lands on the most recent execute lane, never a judge", () => {
  const graph = adaptiveGraph();
  const record = runRecord(randomUUID(), graph, [
    { type: "node-start", nodeId: "steady/execute-1", provider: "glm", model: "glm-5.3", effort: "high", ts: 2 },
    { type: "node-start", nodeId: "steady/judge-1", provider: "claude", model: "sonnet", ts: 3 },
  ]);
  const seat = freshMissionSeat(record);
  assert.equal(seat?.nodeId, "steady/execute-1");
  assert.equal(seat?.provider, "glm");
  assert.equal(seat?.model, "glm-5.3");
  assert.equal(seat?.effort, "high");
  assert.equal(seat?.parentNodeId, "steady");
});

test("a fresh mission falls back to a fixed ACP model node when no lane has run", () => {
  const graph = fixedModelGraph();
  const seat = freshMissionSeat(runRecord(randomUUID(), graph));
  assert.equal(seat?.nodeId, "agent");
  assert.equal(seat?.provider, "codex");
});

test("a graph with only read-only seats offers no fresh mission at all", () => {
  const graph: Graph = {
    id: randomUUID(),
    name: "Review only",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "reviewer",
        type: "review",
        label: "Reviewer",
        config: { provider: "codex", model: "gpt-5.3-codex", runtime: "acp" },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-reviewer", from: "input", to: "reviewer", kind: "success" },
      { id: "reviewer-output", from: "reviewer", to: "output", kind: "success" },
    ],
  };
  const record = runRecord(randomUUID(), graph, [
    { type: "node-start", nodeId: "reviewer", provider: "codex", model: "gpt-5.3-codex", ts: 2 },
  ]);
  assert.equal(freshMissionSeat(record), undefined);
});

// ---------------------------------------------------------------------------
// A queued operator message never dead-ends
// ---------------------------------------------------------------------------

test("an unresumable queued follow-up starts a fresh execution instead of blocking silently", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-fresh-mission-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const turnId = randomUUID();
  const graph = fixedModelGraph();
  const dispatched: Array<{ key: string; nodeId: string; prompt: string }> = [];
  try {
    acpRuntime.runTurn = async (request) => {
      dispatched.push({ key: request.key, nodeId: request.nodeId, prompt: request.prompt });
      return { status: "ok", text: "created public/index.html", usage: { inputTokens: 1, outputTokens: 1 } };
    };
    store.beginInitialTaskTurn(runRecord(taskId, graph), turnId, { nodeId: "input" }, 500);
    store.markTaskTurnDispatched(taskId, turnId, 501);
    store.settleTaskTurn({
      taskId,
      turnId,
      status: "succeeded",
      finalOutput: "idle",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      at: 502,
    });
    // The exact observed dead end: the only durable row is a stale session
    // that cannot resume natively.
    store.upsertAgentSession({
      key: `${taskId}:agent`,
      runId: taskId,
      nodeId: "agent",
      backend: "codex",
      agentSessionId: randomUUID(),
      cwd: "/tmp",
      status: "idle",
      protocolVersion: 1,
      capabilities: {},
      createdAt: 503,
      updatedAt: 503,
    });
    const enqueued = store.enqueuePromptCommand({
      envelope: command(taskId, 0, { type: "prompt.enqueue", nodeId: "agent", prompt: "make it so" }),
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
      at: 504,
    });
    const queueItemId = (enqueued.command.result as { queueItemId: string }).queueItemId;
    kickPromptQueue(taskId);
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (dispatched.length > 0) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(dispatched.length, 1, "the operator's message reached a provider turn");
    assert.equal(dispatched[0]!.nodeId, "agent", "and it reached the write-capable seat");
    assert.notEqual(dispatched[0]!.key, `${taskId}:agent`, "on a brand-new session, not the stale row");
    assert.match(dispatched[0]!.prompt, /SpagheDAG fresh mission/);
    assert.match(dispatched[0]!.prompt, /\[Operator message\]\nmake it so/);
    assert.match(dispatched[0]!.prompt, /The mission is not complete until the artifacts exist/);
    assert.notEqual(
      store.getPromptQueueItem(queueItemId)?.status,
      "queued",
      "the queued message was admitted, not left to rot",
    );
    const admitted = store.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "prompt-queue" && event.payload.action === "admitted");
    assert.equal(admitted.length, 1, "a real admission, emitting the ordinary events");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a blocked admission always announces itself with its reason", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-blocked-announce-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const turnId = randomUUID();
  try {
    store.beginInitialTaskTurn(runRecord(taskId, fixedModelGraph()), turnId, { nodeId: "input" }, 500);
    store.setTaskQueueBlockedReason(taskId, "session_unavailable", 600);
    store.setTaskQueueBlockedReason(taskId, "session_unavailable", 700);
    const blocked = store.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "queue-state" && event.payload.admission === "blocked");
    assert.equal(blocked.length, 2, "being refused twice is two pieces of news, not one");
    for (const event of blocked) {
      assert.equal((event.payload as { reason?: string }).reason, "session_unavailable");
    }
    store.setTaskQueueBlockedReason(taskId, undefined, 800);
    store.setTaskQueueBlockedReason(taskId, undefined, 900);
    const cleared = store.listTaskEvents(taskId).filter((event) =>
      event.payload.type === "queue-state" && event.payload.admission === "eligible");
    assert.equal(cleared.length, 1, "clearing a block still emits only on change");
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
