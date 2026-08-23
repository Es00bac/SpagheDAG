import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { installConfigSecretsForTests } from "./config.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { assessmentRouteBranch, startRun, subscribe } from "./engine.js";
import { providerScheduler } from "./scheduler.js";
import { CONFIG_SECRET_PLACEHOLDER, redactSecrets } from "./secretRedaction.js";
import { installDurableStoreForTests, listModelObservations } from "./store.js";
import type { Graph, GraphNode, ModelObservation, ProviderId, RoutingAssessmentValue, RunRecord, WsEvent } from "./types.js";

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("run-outcome test did not settle");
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
    output: `${provider}/${model} proposal`,
    outputTruncated: false,
    usage: { inputTokens: 10, outputTokens: 20 },
    durationMs: 100,
  };
}

function synthesisGraph(taskId: string): Graph {
  return {
    id: `synthesis-outcome-${taskId}`,
    name: "Synthesis outcome fixture",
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
          synthesisJudge: {
            selection: "fixed",
            instruction: "Integrate both lane results.",
            rubric: "The synthesis must resolve the task with attributed sources.",
            passThreshold: 0.8,
            unknownPolicy: "route-unknown",
          },
        },
        position: { x: 0, y: 0 },
      },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 420, y: 0 } },
    ],
    edges: [
      { id: "control-in", from: "in", to: "judge", kind: "success", channel: "control", dataType: "control" },
      { id: "control-out", from: "judge", sourceHandle: "evaluated", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "subject", from: "results", sourceHandle: "list", to: "judge", targetHandle: "subject", kind: "success", channel: "data", dataType: { kind: "list", item: "model-result" } },
    ],
  };
}

/**
 * A synthesis judge inside a bounded execution loop whose break lands on the
 * named `delivered` exit. This is the shape the whiffletree's exec-loop
 * produces, and the only shape that can exercise the delivered-precedence rule
 * in `terminalOutcomeFor`.
 */
function deliveredExitGraph(taskId: string): Graph {
  return {
    id: `delivered-exit-${taskId}`,
    name: "Delivered loop-exit fixture",
    languageVersion: 2,
    limits: { maxControlSteps: 200, maxLoopDepth: 4 },
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "results",
        type: "typed-list",
        label: "Lane results",
        parentLoopId: "exec-loop",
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
        id: "exec-loop",
        type: "loop-region",
        label: "Execution loop",
        config: {
          loop: {
            maxIterations: 2,
            entries: [{ id: "execute", label: "Accepted plan" }],
            exits: [
              { id: "delivered", label: "Artifacts delivered", kind: "return" },
              { id: "exhausted", label: "Execution attempts exhausted", kind: "exhausted" },
            ],
            exhaustedExitId: "exhausted",
          },
        },
        position: { x: 0, y: 0 },
      },
      {
        id: "judge",
        type: "synthesis-judge",
        label: "Synthesis",
        parentLoopId: "exec-loop",
        config: {
          provider: "claude",
          model: "sonnet",
          runtime: "acp",
          synthesisJudge: {
            selection: "fixed",
            instruction: "Integrate both lane results.",
            rubric: "The synthesis must resolve the task with attributed sources.",
            passThreshold: 0.8,
            unknownPolicy: "route-unknown",
          },
        },
        position: { x: 200, y: 100 },
      },
      {
        id: "exec-delivered",
        type: "loop-break",
        label: "Break · artifacts delivered",
        parentLoopId: "exec-loop",
        config: {},
        position: { x: 520, y: 100 },
      },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 900, y: 0 } },
    ],
    edges: [
      { id: "enter", from: "in", to: "exec-loop", targetHandle: "enter:execute", kind: "success", channel: "control", dataType: "control" },
      { id: "body", from: "exec-loop", sourceHandle: "body:execute", to: "judge", kind: "success", channel: "control", dataType: "control" },
      { id: "judged", from: "judge", sourceHandle: "evaluated", to: "exec-delivered", kind: "success", channel: "control", dataType: "control" },
      { id: "break", from: "exec-delivered", sourceHandle: "break", to: "exec-loop", targetHandle: "exit:delivered", kind: "success", channel: "control", dataType: "control" },
      { id: "delivered-out", from: "exec-loop", sourceHandle: "exit:delivered", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "exhausted-out", from: "exec-loop", sourceHandle: "exit:exhausted", to: "out", kind: "success", channel: "control", dataType: "control" },
      { id: "subject", from: "results", sourceHandle: "list", to: "judge", targetHandle: "subject", kind: "success", channel: "data", dataType: { kind: "list", item: "model-result" } },
    ],
  };
}

function plainModelGraph(taskId: string): Graph {
  return {
    id: `plain-model-${taskId}`,
    name: "Plain model fixture",
    languageVersion: 2,
    nodes: [
      { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "worker",
        type: "model",
        label: "Worker",
        config: { provider: "claude", model: "sonnet", runtime: "acp" },
        position: { x: 0, y: 0 },
      },
      { id: "out", type: "output", label: "Done", config: {}, position: { x: 420, y: 0 } },
    ],
    edges: [
      { id: "control-in", from: "in", to: "worker", kind: "success", channel: "control", dataType: "control" },
      { id: "control-out", from: "worker", to: "out", kind: "success", channel: "control", dataType: "control" },
    ],
  };
}

function synthesisEnvelope(body: Record<string, unknown>): string {
  return `<synthesis>${JSON.stringify({
    text: "Integrated answer.",
    verdict: "pass",
    score: 0.9,
    reason: "Both sources agree.",
    sourceResultIds: [RESULT_A, RESULT_B],
    contributions: [
      { resultId: RESULT_A, summary: "Root cause." },
      { resultId: RESULT_B, summary: "Verification." },
    ],
    ...body,
  })}</synthesis>`;
}

interface OutcomeFixture {
  record: RunRecord;
  events: WsEvent[];
  broadcast: WsEvent[];
  observations: ModelObservation[];
}

async function runFixture(options: {
  graph: (taskId: string) => Graph;
  response: string;
  emitToolCall?: { kind: string; content: string } | null;
}): Promise<OutcomeFixture> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-run-outcome-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const broadcast: WsEvent[] = [];
  const taskId = randomUUID();
  const runFile = path.join(RUNS_DIR, `${taskId}.json`);
  providerScheduler.clear("claude");
  try {
    acpRuntime.runTurn = async (request) => {
      if (options.emitToolCall) {
        request.emit({
          type: "tool-call",
          nodeId: request.nodeId,
          sessionId: `${request.key}:session`,
          toolCall: {
            kind: options.emitToolCall.kind,
            toolCallId: "tool-1",
            title: "workspace probe",
            content: options.emitToolCall.content,
          },
        });
      }
      return {
        status: "ok",
        text: options.response,
        usage: { inputTokens: 7, outputTokens: 11 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    };
    const graph = options.graph(taskId);
    startRun({ taskId, graph, graphId: graph.id, prompt: "Create the release documentation set", cwd: directory });
    const unsubscribe = subscribe(taskId, (event) => broadcast.push(event));
    await waitForTerminal(store, taskId);
    unsubscribe();
    const record = store.getRun(taskId);
    assert.ok(record, "terminal record must be durable");
    return {
      record,
      events: store.listRunEvents(taskId),
      broadcast,
      observations: listModelObservations({ runId: taskId }),
    };
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    fs.rmSync(runFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Delivered precedence: a host-recorded `delivered` loop exit outranks a stale
// advisory judgement, but only when the host can also prove mutation.
// ---------------------------------------------------------------------------

test("a delivered loop exit with a mutating tool call outranks an advisory synthesis assessment", async () => {
  const fixture = await runFixture({
    graph: deliveredExitGraph,
    response: synthesisEnvelope({ objective: "artifact", completion: "advisory", operatorDecisions: [] }),
    emitToolCall: { kind: "write", content: "wrote docs/index.md" },
  });
  const { record, events } = fixture;
  assert.equal(record.status, "ok");
  const loopExit = events.filter((event): event is Extract<WsEvent, { type: "loop-exit" }> => event.type === "loop-exit").at(-1);
  assert.ok(loopExit, "the fixture must actually take a named loop exit");
  assert.equal(loopExit.exitId, "delivered");
  assert.equal(
    record.outcome,
    "delivered",
    "the delivered exit plus host-proven mutation outranks the judge's earlier advisory verdict",
  );
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 1, terminalCommands: 0, totalToolCalls: 1 });
  const runEnd = events.filter((event): event is Extract<WsEvent, { type: "run-end" }> => event.type === "run-end").at(-1);
  assert.equal(runEnd?.outcome, "delivered");
  assert.ok(fixture.observations.length > 0);
  assert.ok(fixture.observations.every((observation) => observation.runOutcome === "delivered"));
});

test("a delivered loop exit with zero mutations never stamps delivered", async () => {
  const fixture = await runFixture({
    graph: deliveredExitGraph,
    response: synthesisEnvelope({ objective: "artifact", completion: "delivered", operatorDecisions: [] }),
  });
  const { record, events } = fixture;
  assert.equal(record.status, "ok");
  const loopExit = events.filter((event): event is Extract<WsEvent, { type: "loop-exit" }> => event.type === "loop-exit").at(-1);
  assert.equal(loopExit?.exitId, "delivered");
  assert.equal(
    record.outcome,
    "advisory",
    "control-flow evidence alone is not delivery: with zero mutating calls the fail-closed override holds",
  );
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 0, terminalCommands: 0, totalToolCalls: 0 });
});

test("a blocking operator decision still outranks a delivered loop exit with mutations", async () => {
  const { record } = await runFixture({
    graph: deliveredExitGraph,
    response: synthesisEnvelope({
      objective: "artifact",
      completion: "delivered",
      operatorDecisions: [
        { id: "publish-approval", title: "Approve publishing", detail: "Publishing is externally visible and needs the operator.", blocking: true },
      ],
    }),
    emitToolCall: { kind: "write", content: "wrote docs/index.md" },
  });
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, "needs_operator");
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 1, terminalCommands: 0, totalToolCalls: 1 });
});

test("artifact delivery claimed with only terminal commands defers to the judge instead of overriding", async () => {
  const fixture = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({ objective: "artifact", completion: "delivered", operatorDecisions: [] }),
    emitToolCall: { kind: "execute", content: "bash -c 'cat > scene.ts'" },
  });
  assert.equal(fixture.record.status, "ok");
  assert.equal(fixture.record.outcome, "delivered", "terminal commands can write files the kind counter cannot see");
  assert.deepEqual(fixture.record.deliverableEvidence, { mutatingToolCalls: 0, terminalCommands: 1, totalToolCalls: 1 });
});

test("artifact objective with zero mutating tool calls is advisory even when the judge claims delivery", async () => {
  const fixture = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({ objective: "artifact", completion: "delivered", operatorDecisions: [] }),
  });
  const { record, events } = fixture;
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, "advisory");
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 0, terminalCommands: 0, totalToolCalls: 0 });
  const runEnd = events.filter((event): event is Extract<WsEvent, { type: "run-end" }> => event.type === "run-end").at(-1);
  assert.ok(runEnd);
  assert.equal(runEnd.outcome, "advisory");
  assert.deepEqual(runEnd.deliverableEvidence, { mutatingToolCalls: 0, terminalCommands: 0, totalToolCalls: 0 });
  assert.ok(fixture.observations.length > 0);
  assert.ok(fixture.observations.every((observation) => observation.runOutcome === "advisory"));
});

test("artifact objective with a mutating tool call is delivered", async () => {
  const { record } = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({ objective: "artifact", completion: "delivered", operatorDecisions: [] }),
    emitToolCall: { kind: "edit", content: "wrote docs/index.md" },
  });
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, "delivered");
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 1, terminalCommands: 0, totalToolCalls: 1 });
});

test("blocking operator decisions force needs_operator above every other rule", async () => {
  const fixture = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({
      objective: "artifact",
      completion: "delivered",
      operatorDecisions: [
        { id: "license-choice", title: "Pick the documentation license", detail: "Choose between CC-BY-4.0 and the internal default before publishing.", blocking: true },
      ],
    }),
    emitToolCall: { kind: "edit", content: "wrote docs/index.md" },
  });
  const { record, events } = fixture;
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, "needs_operator");
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 1, terminalCommands: 0, totalToolCalls: 1 });
  const synthesis = events.filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated").at(-1);
  assert.ok(synthesis);
  assert.deepEqual(
    synthesis.synthesis.assessment.operatorDecisions?.map((decision) => decision.id),
    ["license-choice"],
  );
  assert.ok(fixture.observations.every((observation) => observation.runOutcome === "needs_operator"));
});

test("non-blocking decisions are recorded assumptions and never halt a delivered run", async () => {
  const fixture = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({
      objective: "artifact",
      completion: "delivered",
      operatorDecisions: [
        { id: "render-style", title: "Pick a render style", detail: "Resolved with the painterly default and recorded as an assumption." },
      ],
    }),
    emitToolCall: { kind: "edit", content: "wrote scene.ts" },
  });
  assert.equal(fixture.record.status, "ok");
  assert.equal(fixture.record.outcome, "delivered");
  const synthesis = fixture.events.filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated").at(-1);
  assert.equal(synthesis?.synthesis.assessment.operatorDecisions?.length, 1);
});

test("informational objective with no mutations is delivered", async () => {
  const { record } = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({ objective: "informational", completion: "delivered", operatorDecisions: [] }),
  });
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, "delivered");
  assert.deepEqual(record.deliverableEvidence, { mutatingToolCalls: 0, terminalCommands: 0, totalToolCalls: 0 });
});

test("runs without a synthesis assessment never get an outcome", async () => {
  const { record, events } = await runFixture({
    graph: plainModelGraph,
    response: "Direct answer, no synthesis judge involved.",
  });
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, undefined);
  assert.equal(record.deliverableEvidence, undefined);
  const runEnd = events.filter((event): event is Extract<WsEvent, { type: "run-end" }> => event.type === "run-end").at(-1);
  assert.ok(runEnd);
  assert.equal(runEnd.outcome, undefined);
});

test("an assessment with no v2 rubric fields never gets an outcome", async () => {
  const { record, events } = await runFixture({
    graph: synthesisGraph,
    response: synthesisEnvelope({}),
  });
  assert.equal(record.status, "ok");
  assert.equal(record.outcome, undefined);
  assert.equal(record.deliverableEvidence, undefined);
  const runEnd = events.filter((event): event is Extract<WsEvent, { type: "run-end" }> => event.type === "run-end").at(-1);
  assert.ok(runEnd);
  assert.equal(runEnd.outcome, undefined);
});

test("configured secrets are scrubbed from persisted events and live broadcasts", async () => {
  const fixtureSecret = "sk-fixture-secret-0123456789";
  installConfigSecretsForTests([fixtureSecret]);
  try {
    const { record, events, broadcast } = await runFixture({
      graph: plainModelGraph,
      response: `The configured key is ${fixtureSecret} per data/config.json.`,
      emitToolCall: { kind: "read", content: `key=${fixtureSecret} and again ${fixtureSecret}` },
    });
    assert.equal(record.status, "ok");
    assert.ok(
      !record.finalOutput?.includes(fixtureSecret),
      "the terminal record's finalOutput may not carry the exact secret",
    );
    const persisted = JSON.stringify(events);
    assert.ok(!persisted.includes(fixtureSecret), "no persisted event may carry the exact secret");
    assert.ok(persisted.includes(CONFIG_SECRET_PLACEHOLDER));
    const broadcastJson = JSON.stringify(broadcast);
    assert.ok(!broadcastJson.includes(fixtureSecret), "no broadcast payload may carry the exact secret");
    assert.ok(broadcastJson.includes(CONFIG_SECRET_PLACEHOLDER));
    const toolCall = broadcast.find((event): event is Extract<WsEvent, { type: "tool-call" }> => event.type === "tool-call");
    assert.ok(toolCall);
    assert.equal(
      (toolCall.toolCall as { content?: unknown }).content,
      `key=${CONFIG_SECRET_PLACEHOLDER} and again ${CONFIG_SECRET_PLACEHOLDER}`,
    );
  } finally {
    installConfigSecretsForTests(undefined);
  }
});

// ---------------------------------------------------------------------------
// redactSecrets unit cases
// ---------------------------------------------------------------------------

test("redactSecrets rewrites nested objects, arrays, and repeated occurrences", () => {
  const secret = "sk-unit-secret-987654321";
  const value = {
    prompt: `prefix ${secret} middle ${secret} suffix`,
    nested: { list: [{ content: secret }, "untouched"], deep: { key: secret } },
    number: 7,
    empty: null,
  };
  const redacted = redactSecrets(value, [secret]) as typeof value;
  assert.equal(redacted.prompt, `prefix ${CONFIG_SECRET_PLACEHOLDER} middle ${CONFIG_SECRET_PLACEHOLDER} suffix`);
  assert.equal((redacted.nested.list[0] as { content: string }).content, CONFIG_SECRET_PLACEHOLDER);
  assert.equal(redacted.nested.list[1], "untouched");
  assert.equal(redacted.nested.deep.key, CONFIG_SECRET_PLACEHOLDER);
  assert.equal(redacted.number, 7);
  assert.equal(redacted.empty, null);
});

test("redactSecrets returns the same reference when nothing matches", () => {
  const value = { prompt: "ordinary text", list: ["a", { b: "c" }] };
  assert.equal(redactSecrets(value, ["sk-absent-12345678"]), value);
  assert.equal(redactSecrets(value, []), value);
  const text = "no secrets here";
  assert.equal(redactSecrets(text, ["sk-absent-12345678"]), text);
});

test("assessment facet routing is fail-closed for absent delivery fields", () => {
  const router = (facet?: "verdict" | "completion" | "objective" | "operator-decisions"): GraphNode => ({
    id: "route",
    type: "verdict-router",
    label: "Route",
    config: facet ? { verdictRouter: { facet } } : {},
    position: { x: 0, y: 0 },
  });
  const bare: RoutingAssessmentValue = {
    protocol: "spaghedag.assessment",
    version: 1,
    assessmentId: `assessment_${"a".repeat(64)}`,
    verdict: "pass",
    reason: "fixture",
    evidence: [],
  };
  assert.equal(assessmentRouteBranch(router(), bare), "pass");
  assert.equal(assessmentRouteBranch(router("completion"), bare), "unknown");
  assert.equal(assessmentRouteBranch(router("objective"), bare), "unknown");
  assert.equal(assessmentRouteBranch(router("operator-decisions"), bare), "none");
  const full: RoutingAssessmentValue = {
    ...bare,
    completion: "advisory",
    objective: "artifact",
    operatorDecisions: [{ id: "license-choice", title: "Pick a license", detail: "Apache-2.0 or MIT", blocking: true }],
  };
  assert.equal(assessmentRouteBranch(router("completion"), full), "advisory");
  assert.equal(assessmentRouteBranch(router("objective"), full), "artifact");
  assert.equal(assessmentRouteBranch(router("operator-decisions"), full), "present");
  const assumed: RoutingAssessmentValue = {
    ...bare,
    operatorDecisions: [
      { id: "render-style", title: "Pick a render style", detail: "Resolved with the painterly default." },
      { id: "orbit-model", title: "Pick an orbit model", detail: "Resolved with patched conics.", blocking: false },
    ],
  };
  assert.equal(assessmentRouteBranch(router("operator-decisions"), assumed), "none");
});
