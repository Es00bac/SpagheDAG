import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startRun } from "./engine.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, ProviderId, RunRecord, WsEvent } from "./types.js";

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("goal-loop test did not settle");
}

const RESULT_A = `modelresult_${"a".repeat(64)}`;
const RESULT_B = `modelresult_${"b".repeat(64)}`;

function modelResult(resultId: string, provider: ProviderId, model: string) {
  return {
    protocol: "spaghedag.model-result" as const,
    version: 1 as const,
    resultId,
    batchId: `modelbatch_${"c".repeat(64)}`,
    sourceItemId: `candidate-${provider}`,
    provider,
    model,
    status: "ok" as const,
    output: `${provider}/${model} plan`,
    outputTruncated: false,
    usage: { inputTokens: 10, outputTokens: 20 },
    durationMs: 100,
  };
}

function synthesisEnvelope(body: Record<string, unknown>): string {
  return `<synthesis>${JSON.stringify({
    text: "Build the requested files.",
    verdict: "pass",
    score: 0.9,
    reason: "Both lanes agree on the plan.",
    sourceResultIds: [RESULT_A, RESULT_B],
    contributions: [
      { resultId: RESULT_A, summary: "Structure." },
      { resultId: RESULT_B, summary: "Verification." },
    ],
    ...body,
  })}</synthesis>`;
}

/**
 * Judge, then one write-capable execute lane — the whiffletree's shape reduced
 * to the two nodes the goal loop actually spans.
 */
function executeLaneGraph(taskId: string, mapConfig: Record<string, unknown> = {}): Graph {
  return {
    id: `goal-loop-${taskId}`,
    name: "Goal loop fixture",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "results",
        type: "typed-list",
        label: "Lane results",
        config: {
          typedList: {
            itemType: "model-result",
            items: [
              { id: "result-a", value: modelResult(RESULT_A, "claude", "sonnet") },
              { id: "result-b", value: modelResult(RESULT_B, "codex", "gpt-5.6-terra") },
            ],
          },
        },
        position: { x: -420, y: 220 },
      },
      {
        id: "judge",
        type: "synthesis-judge",
        label: "Synthesis",
        config: {
          provider: "claude",
          model: "sonnet",
          runtime: "acp",
          permissionPolicy: "deny",
          synthesisJudge: {
            selection: "fixed",
            instruction: "Integrate both lane results.",
            rubric: "The result must address the selected work item.",
            passThreshold: 0.8,
            unknownPolicy: "route-unknown",
          },
        },
        position: { x: 0, y: 0 },
      },
      {
        id: "candidates",
        type: "typed-list",
        label: "Execution candidate",
        config: {
          typedList: {
            itemType: "model-candidate",
            items: [{ id: "candidate-claude", value: { provider: "claude", model: "sonnet" } }],
          },
        },
        position: { x: 0, y: 420 },
      },
      {
        id: "exec",
        type: "model-map",
        label: "Execute the accepted plan",
        config: {
          modelMap: { stage: "execute", maxCandidates: 1, maxParallel: 1, failurePolicy: "allow-partial" },
          permissionPolicy: "allow",
          ...mapConfig,
        },
        position: { x: 420, y: 220 },
      },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 840, y: 0 } },
    ],
    edges: [
      { id: "control-in", from: "in", to: "judge", kind: "success", channel: "control", dataType: "control" },
      { id: "judged", from: "judge", sourceHandle: "evaluated", to: "exec", kind: "success", channel: "control", dataType: "control" },
      { id: "executed", from: "exec", sourceHandle: "complete", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "partial", from: "exec", sourceHandle: "partial", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "failed", from: "exec", sourceHandle: "failed", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "subject", from: "results", sourceHandle: "list", to: "judge", targetHandle: "subject", kind: "success", channel: "data", dataType: { kind: "list", item: "model-result" } },
      { id: "exec-subject", from: "judge", sourceHandle: "text", to: "exec", targetHandle: "subject", kind: "success", channel: "data", dataType: "text" },
      { id: "exec-candidates", from: "candidates", sourceHandle: "list", to: "exec", targetHandle: "candidates", kind: "success", channel: "data", dataType: { kind: "list", item: "model-candidate" } },
    ],
  };
}

interface LaneFixture {
  record: RunRecord;
  events: WsEvent[];
  /** Every prompt the execute lane's session received, in order. */
  execPrompts: string[];
  judgePrompts: string[];
}

async function runLaneFixture(options: {
  graph: (taskId: string) => Graph;
  synthesis: Record<string, unknown>;
  /** Tool calls the execute lane emits, per turn index (undefined = none). */
  execToolCalls?: Array<{ kind: string; content: string } | undefined>;
}): Promise<LaneFixture> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-goal-loop-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  const execPrompts: string[] = [];
  const judgePrompts: string[] = [];
  providerScheduler.clear("claude");
  providerScheduler.clear("codex");
  try {
    acpRuntime.runTurn = async (request) => {
      if (request.nodeId === "judge") {
        judgePrompts.push(request.prompt);
        return {
          status: "ok",
          text: synthesisEnvelope(options.synthesis),
          usage: { inputTokens: 7, outputTokens: 11 },
          usageKnown: { inputTokens: true, outputTokens: true },
        };
      }
      const turnIndex = execPrompts.length;
      execPrompts.push(request.prompt);
      const toolCall = options.execToolCalls?.[turnIndex];
      if (toolCall) {
        request.emit({
          type: "tool-call",
          nodeId: request.nodeId,
          sessionId: `${request.key}:session`,
          toolCall: { kind: toolCall.kind, toolCallId: `tool-${turnIndex}`, title: "workspace", content: toolCall.content },
        });
      }
      return {
        status: "ok",
        text: `Execution turn ${turnIndex + 1}: I reviewed the repository layout.`,
        usage: { inputTokens: 5, outputTokens: 9 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    };
    const graph = options.graph(taskId);
    startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: "Build the solar-system page under public/",
      cwd: directory,
    });
    await waitForTerminal(store, taskId);
    const record = store.getRun(taskId);
    assert.ok(record, "terminal record must be durable");
    return { record, events: store.listRunEvents(taskId), execPrompts, judgePrompts };
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function hostText(events: WsEvent[], nodeIdFragment: string): string {
  return events
    .filter((event): event is Extract<WsEvent, { type: "text" }> =>
      event.type === "text" && event.nodeId.includes(nodeIdFragment))
    .map((event) => event.delta)
    .join("");
}

// ---------------------------------------------------------------------------
// The goal loop
// ---------------------------------------------------------------------------

test("an execute lane that ends ok with no artifacts is continued in the same session", async () => {
  const fixture = await runLaneFixture({
    graph: executeLaneGraph,
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
  });
  assert.equal(
    fixture.execPrompts.length,
    4,
    "one dispatch plus the default three goal continuations",
  );
  for (const prompt of fixture.execPrompts.slice(1)) {
    assert.match(prompt, /\[host goal check \d\/3\]/);
    assert.match(prompt, /mutating tool calls observed in this run: 0/);
    assert.match(prompt, /The mission is not complete until the artifacts exist; continue and finish\./);
  }
  const text = hostText(fixture.events, "exec/");
  assert.match(text, /The mission is not complete/);
  assert.match(text, /Continuing the same lane session \(1\/3\)/);
  assert.match(text, /Continuing the same lane session \(3\/3\)/);
});

test("a goal continuation resumes the exact same session key it started on", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-goal-key-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  const execKeys: string[] = [];
  providerScheduler.clear("claude");
  try {
    acpRuntime.runTurn = async (request) => {
      if (request.nodeId === "judge") {
        return {
          status: "ok",
          text: synthesisEnvelope({ objective: "artifact", completion: "advisory", operatorDecisions: [] }),
          usage: { inputTokens: 7, outputTokens: 11 },
        };
      }
      execKeys.push(request.key);
      return { status: "ok", text: "researched only", usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const graph = executeLaneGraph(taskId);
    startRun({ taskId, graph, graphId: graph.id, prompt: "Build the page", cwd: directory });
    await waitForTerminal(store, taskId);
    assert.equal(execKeys.length, 4);
    assert.equal(new Set(execKeys).size, 1, "continuing a mission talks WITH one loop, not to four fresh ones");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a lane that mutated the workspace is never continued", async () => {
  const fixture = await runLaneFixture({
    graph: executeLaneGraph,
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
    execToolCalls: [{ kind: "write", content: "wrote public/index.html" }],
  });
  assert.equal(fixture.execPrompts.length, 1, "host evidence proves work happened; the host stays quiet");
  assert.equal(hostText(fixture.events, "exec/").includes("The mission is not complete"), false);
});

test("an informational objective never triggers the goal loop", async () => {
  const fixture = await runLaneFixture({
    graph: executeLaneGraph,
    synthesis: { objective: "informational", completion: "delivered", operatorDecisions: [] },
  });
  assert.equal(fixture.execPrompts.length, 1);
});

test("the goal budget is posture-patchable through maxGoalContinuations", async () => {
  const fixture = await runLaneFixture({
    graph: (taskId) => executeLaneGraph(taskId, { maxGoalContinuations: 1 }),
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
  });
  assert.equal(fixture.execPrompts.length, 2);
  assert.match(hostText(fixture.events, "exec/"), /Continuing the same lane session \(1\/1\)/);
  const zero = await runLaneFixture({
    graph: (taskId) => executeLaneGraph(taskId, { maxGoalContinuations: 0 }),
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
  });
  assert.equal(zero.execPrompts.length, 1, "a zero budget disables the loop outright");
});

test("an exhausted goal loop stamps needs_operator and carries its attempt trail", async () => {
  const fixture = await runLaneFixture({
    graph: executeLaneGraph,
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
  });
  assert.equal(fixture.record.status, "ok");
  assert.equal(
    fixture.record.outcome,
    "needs_operator",
    "three refusals to produce artifacts is not advice; the operator owns what happens next",
  );
  assert.deepEqual(fixture.record.deliverableEvidence, {
    mutatingToolCalls: 0,
    terminalCommands: 0,
    totalToolCalls: 0,
  });
  const text = hostText(fixture.events, "exec/");
  assert.match(text, /Goal loop exhausted after 3\/3 continuations with no artifact evidence\./);
  assert.match(text, /Attempt trail:/);
  assert.equal((text.match(/- attempt \d\/3:/g) ?? []).length, 3);
  const runEnd = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "run-end" }> => event.type === "run-end").at(-1);
  assert.equal(runEnd?.outcome, "needs_operator");
});

test("a goal loop that ends in artifacts leaves the outcome to the ordinary rules", async () => {
  const fixture = await runLaneFixture({
    graph: executeLaneGraph,
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
    execToolCalls: [undefined, { kind: "write", content: "wrote public/index.html" }],
  });
  assert.equal(fixture.execPrompts.length, 2, "the second turn produced artifacts, so the host stopped asking");
  assert.notEqual(fixture.record.outcome, "needs_operator");
  assert.equal(fixture.record.deliverableEvidence?.mutatingToolCalls, 1);
});

// ---------------------------------------------------------------------------
// Referee visibility
// ---------------------------------------------------------------------------

test("the synthesis judge is told the task it is judging responsiveness to", async () => {
  const fixture = await runLaneFixture({
    graph: executeLaneGraph,
    synthesis: { objective: "artifact", completion: "advisory", operatorDecisions: [] },
    execToolCalls: [{ kind: "write", content: "wrote public/index.html" }],
  });
  assert.equal(fixture.judgePrompts.length, 1);
  assert.match(fixture.judgePrompts[0]!, /## Original task\nBuild the solar-system page under public\//);
});

// ---------------------------------------------------------------------------
// A queue that grows while it drains
// ---------------------------------------------------------------------------

/** Select a work item, map lanes over it, judge them, and append what the
 * judgement decomposed the work into — the whiffletree's queue mechanics. */
function growingQueueGraph(taskId: string, expectedLength: number): Graph {
  return {
    id: `growing-queue-${taskId}`,
    name: "Growing queue fixture",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "queue",
        type: "typed-list",
        label: "Work queue",
        config: { typedList: { itemType: "text", items: [{ id: "seed", value: "Render the planets" }] } },
        position: { x: -640, y: 220 },
      },
      {
        id: "current",
        type: "list-select",
        label: "Select next work item",
        config: { listSelect: { itemType: "text", index: 0, missing: "error" } },
        position: { x: -420, y: 220 },
      },
      {
        id: "candidates",
        type: "typed-list",
        label: "Proposal candidates",
        config: {
          typedList: {
            itemType: "model-candidate",
            items: [
              { id: "candidate-claude", value: { provider: "claude", model: "sonnet" } },
              { id: "candidate-codex", value: { provider: "codex", model: "gpt-5.6-terra" } },
            ],
          },
        },
        position: { x: -420, y: 420 },
      },
      {
        id: "pmap",
        type: "model-map",
        label: "Run proposal lanes",
        config: {
          modelMap: { stage: "propose", maxCandidates: 2, maxParallel: 2, failurePolicy: "allow-partial" },
        },
        position: { x: -200, y: 220 },
      },
      {
        id: "judge",
        type: "synthesis-judge",
        label: "Synthesis",
        config: {
          provider: "claude",
          model: "sonnet",
          runtime: "acp",
          permissionPolicy: "deny",
          synthesisJudge: {
            selection: "fixed",
            instruction: "Integrate the lane results.",
            rubric: "The result must address the selected work item.",
            passThreshold: 0.8,
            unknownPolicy: "route-unknown",
          },
        },
        position: { x: 40, y: 220 },
      },
      {
        id: "grow",
        type: "list-update",
        label: "Append decomposed work items",
        config: { listUpdate: { itemType: "text", operation: "append-all", match: "deep-equal" } },
        position: { x: 300, y: 220 },
      },
      { id: "grown-length", type: "list-length", label: "Queue length", config: {}, position: { x: 520, y: 220 } },
      {
        id: "gate",
        type: "fact-gate",
        label: "Did the queue grow?",
        config: {
          factGate: { operator: "equals", expected: expectedLength, missing: "error", reason: "The queue must grow by the accepted decomposition." },
        },
        position: { x: 740, y: 220 },
      },
      { id: "route", type: "verdict-router", label: "Growth route", config: {}, position: { x: 960, y: 220 } },
      { id: "grew", type: "output", label: "Queue grew", config: {}, position: { x: 1180, y: 100 } },
      { id: "stalled", type: "output", label: "Queue did not grow", config: {}, position: { x: 1180, y: 340 } },
    ],
    edges: [
      { id: "control-in", from: "in", to: "pmap", kind: "success", channel: "control", dataType: "control" },
      { id: "mapped", from: "pmap", sourceHandle: "complete", to: "judge", kind: "success", channel: "control", dataType: "control" },
      { id: "mapped-partial", from: "pmap", sourceHandle: "partial", to: "judge", kind: "success", channel: "control", dataType: "control" },
      { id: "judged", from: "judge", sourceHandle: "evaluated", to: "route", kind: "success", channel: "control", dataType: "control" },
      { id: "grew-edge", from: "route", sourceHandle: "pass", to: "grew", kind: "success", channel: "control", dataType: "control" },
      { id: "stalled-edge", from: "route", sourceHandle: "fail", to: "stalled", kind: "success", channel: "control", dataType: "control" },
      { id: "unknown-edge", from: "route", sourceHandle: "unknown", to: "stalled", kind: "success", channel: "control", dataType: "control" },
      { id: "queue-current", from: "queue", sourceHandle: "list", to: "current", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "map-subject", from: "current", sourceHandle: "item", to: "pmap", targetHandle: "subject", kind: "success", channel: "data", dataType: "text" },
      { id: "map-candidates", from: "candidates", sourceHandle: "list", to: "pmap", targetHandle: "candidates", kind: "success", channel: "data", dataType: { kind: "list", item: "model-candidate" } },
      { id: "judge-subject", from: "pmap", sourceHandle: "results", to: "judge", targetHandle: "subject", kind: "success", channel: "data", dataType: { kind: "list", item: "model-result" } },
      { id: "grow-list", from: "queue", sourceHandle: "list", to: "grow", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "grow-items", from: "judge", sourceHandle: "workItems", to: "grow", targetHandle: "item", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "length-in", from: "grow", sourceHandle: "list", to: "grown-length", targetHandle: "list", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "gate-actual", from: "grown-length", sourceHandle: "length", to: "gate", targetHandle: "actual", kind: "success", channel: "data", dataType: "number" },
      { id: "route-assessment", from: "gate", sourceHandle: "assessment", to: "route", targetHandle: "assessment", kind: "success", channel: "data", dataType: "assessment" },
    ],
  };
}

async function runQueueFixture(options: {
  expectedLength: number;
  judgeBody: Record<string, unknown>;
}): Promise<{ record: RunRecord; events: WsEvent[]; judgePrompts: string[] }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-queue-growth-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  const judgePrompts: string[] = [];
  providerScheduler.clear("claude");
  providerScheduler.clear("codex");
  try {
    acpRuntime.runTurn = async (request) => {
      if (request.nodeId === "judge") {
        judgePrompts.push(request.prompt);
        // The lane result ids are minted at runtime; the judge learns them the
        // same way a real judge does — from the prompt it was handed.
        const ids = [...new Set(request.prompt.match(/modelresult_[0-9a-f]{64}/g) ?? [])];
        return {
          status: "ok",
          text: `<synthesis>${JSON.stringify({
            text: "Decomposed the render work.",
            verdict: "pass",
            score: 0.9,
            reason: "Both lanes agree.",
            objective: "artifact",
            completion: "advisory",
            operatorDecisions: [],
            sourceResultIds: ids,
            contributions: ids.map((resultId) => ({ resultId, summary: "lane contribution" })),
            ...options.judgeBody,
          })}</synthesis>`,
          usage: { inputTokens: 7, outputTokens: 11 },
        };
      }
      return { status: "ok", text: `lane ${request.nodeId} proposal`, usage: { inputTokens: 3, outputTokens: 4 } };
    };
    const graph = growingQueueGraph(taskId, options.expectedLength);
    startRun({ taskId, graph, graphId: graph.id, prompt: "Build the solar system", cwd: directory });
    await waitForTerminal(store, taskId);
    const record = store.getRun(taskId);
    assert.ok(record);
    return { record, events: store.listRunEvents(taskId), judgePrompts };
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function sourceIds(): string[] {
  return [RESULT_A, RESULT_B];
}

test("accepted synthesis work items append to the typed work queue", async () => {
  const fixture = await runQueueFixture({
    expectedLength: 3,
    judgeBody: {
      workItems: ["Model the orbits", "Render the textures"],
    },
  });
  assert.equal(fixture.record.status, "ok");
  const gate = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "gate-evaluated" }> => event.type === "gate-evaluated").at(-1);
  assert.ok(gate, "the fixture must actually evaluate the queue length");
  assert.equal(gate.assessment.verdict, "pass", "one seeded item plus two decomposed items is three");
  const synthesis = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated").at(-1);
  assert.deepEqual(synthesis?.synthesis.assessment.workItems, ["Model the orbits", "Render the textures"]);
});

test("a synthesis with no work items leaves the queue exactly as it was", async () => {
  const fixture = await runQueueFixture({ expectedLength: 1, judgeBody: {} });
  const gate = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "gate-evaluated" }> => event.type === "gate-evaluated").at(-1);
  assert.equal(gate?.assessment.verdict, "pass");
  const synthesis = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated").at(-1);
  assert.equal(synthesis?.synthesis.assessment.verdict, "pass", "the envelope is otherwise valid");
  assert.equal(synthesis?.synthesis.assessment.workItems, undefined);
});

test("a malformed work-item decomposition rejects the whole envelope fail-closed", async () => {
  const fixture = await runQueueFixture({
    expectedLength: 1,
    judgeBody: { workItems: ["", "Render the textures"] },
  });
  const synthesis = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated").at(-1);
  assert.equal(synthesis?.synthesis.assessment.verdict, "unknown", "a decomposition the host cannot validate never grows the queue");
  assert.equal(synthesis?.synthesis.assessment.workItems, undefined);
  assert.match(synthesis!.synthesis.assessment.reason, /work item must be a non-empty string/);
});

test("an over-long work-item list is rejected rather than truncated", async () => {
  const fixture = await runQueueFixture({
    expectedLength: 1,
    judgeBody: { workItems: Array.from({ length: 17 }, (_, index) => `item ${index}`) },
  });
  const synthesis = fixture.events
    .filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated").at(-1);
  assert.equal(synthesis?.synthesis.assessment.verdict, "unknown");
  assert.match(synthesis!.synthesis.assessment.reason, /at most 16 items/);
});

test("the synthesis judge is told which work item it is judging responsiveness to", async () => {
  const fixture = await runQueueFixture({ expectedLength: 1, judgeBody: {} });
  assert.equal(fixture.judgePrompts.length, 1);
  assert.match(fixture.judgePrompts[0]!, /## Selected work item\nRender the planets/);
  assert.match(fixture.judgePrompts[0]!, /## Original task\nBuild the solar system/);
  assert.ok(sourceIds().length === 2);
});
