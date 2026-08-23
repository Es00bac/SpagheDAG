import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionRecord } from "./durableStore.js";
import { resolveAcpContinuationTarget } from "./engine.js";
import type { Graph, GraphNode, RunRecord, WsEvent } from "./types.js";

function session(runId: string, nodeId: string, backend: AgentSessionRecord["backend"]): AgentSessionRecord {
  return {
    key: `${runId}:${nodeId}`,
    runId,
    nodeId,
    backend,
    agentSessionId: `native-${nodeId}`,
    cwd: "/workspace/project",
    status: "idle",
    protocolVersion: 1,
    capabilities: { loadSession: true },
    createdAt: 1,
    updatedAt: 2,
  };
}

function record(nodes: GraphNode[], events: WsEvent[] = []): RunRecord {
  const graph: Graph = { id: "test", name: "Test", nodes, edges: [] };
  return {
    id: "run-1",
    graphId: graph.id,
    graph,
    prompt: "Implement the server change",
    cwd: "/workspace/project",
    status: "ok",
    events,
    finalOutput: "done",
    totalUsage: { inputTokens: 10, outputTokens: 20 },
    startedAt: 1,
    endedAt: 2,
  };
}

test("fixed ACP graph nodes retain their configured continuation settings", () => {
  const node: GraphNode = {
    id: "implement",
    type: "model",
    label: "Implement",
    config: {
      runtime: "acp",
      provider: "codex",
      model: "gpt-5.6-sol",
      effort: "ultra",
      permissionPolicy: "allow",
      browserMode: "headed",
      timeoutSec: 900,
    },
    position: { x: 0, y: 0 },
  };
  const target = resolveAcpContinuationTarget(
    record([node], [{ type: "node-start", nodeId: node.id, provider: "codex", model: "gpt-5.6-sol", ts: 1 }]),
    session("run-1", node.id, "codex"),
    "Continue the implementation",
  );

  assert.deepEqual(target, {
    nodeId: "implement",
    parentNodeId: "implement",
    provider: "codex",
    model: "gpt-5.6-sol",
    effort: "ultra",
    permissionPolicy: "allow",
    browserMode: "headed",
    timeoutSec: 900,
    stage: "execute",
    effortReason: "Reasoning level is explicitly retained from the original workflow turn.",
    selectionReason: "The continued session retains the model explicitly configured by the workflow node.",
  });
});

test("adaptive synthetic ACP nodes recover the concrete model and reasoning selection", () => {
  const parent: GraphNode = {
    id: "steady",
    type: "adaptive",
    label: "Adaptive controller",
    config: { permissionPolicy: "allow", browserMode: "headless", timeoutSec: 1200 },
    position: { x: 0, y: 0 },
  };
  const nodeId = "steady/execute-1";
  const events: WsEvent[] = [
    {
      type: "adaptive-decision",
      nodeId: parent.id,
      stage: "execute",
      wave: 1,
      taskKind: "text-code",
      complexity: 4,
      parallel: false,
      selected: {
        provider: "glm",
        model: "glm-5.3",
        effort: "xhigh",
        effortReason: "Long-horizon text-only coding",
        score: 9.4,
      },
      alternatives: [],
      reason: "Best current execution fit",
    },
    { type: "node-start", nodeId, provider: "glm", model: "glm-5.3", ts: 2 },
    { type: "node-end", nodeId, status: "ok", usage: { inputTokens: 10, outputTokens: 20 }, durationMs: 10 },
  ];

  const target = resolveAcpContinuationTarget(
    record([parent], events),
    session("run-1", nodeId, "glm"),
    "Continue fixing the TypeScript server",
  );

  assert.equal(target.nodeId, nodeId);
  assert.equal(target.parentNodeId, "steady");
  assert.equal(target.provider, "glm");
  assert.equal(target.model, "glm-5.3");
  assert.equal(target.effort, "xhigh");
  assert.equal(target.stage, "execute");
  assert.equal(target.permissionPolicy, "allow");
  assert.equal(target.browserMode, "off");
  assert.equal(target.timeoutSec, 1200);
});

test("adaptive continuation fails closed when session and recorded provider disagree", () => {
  const parent: GraphNode = {
    id: "steady",
    type: "adaptive",
    label: "Adaptive controller",
    config: {},
    position: { x: 0, y: 0 },
  };
  const nodeId = "steady/verify-2";
  const run = record(
    [parent],
    [{ type: "node-start", nodeId, provider: "claude", model: "claude-fable-5[1m]", effort: "max", ts: 2 }],
  );

  assert.throws(
    () => resolveAcpContinuationTarget(run, session("run-1", nodeId, "codex"), "Review the result"),
    /backend does not match/,
  );
});
