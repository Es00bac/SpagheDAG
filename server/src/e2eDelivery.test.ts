import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import { DurableStore } from "./durableStore.js";
import { kickPromptQueue, startRun } from "./engine.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type {
  Graph,
  GraphEdge,
  GraphNode,
  ProviderId,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandIntent,
  WsEvent,
} from "./types.js";

const RESULT_A = `modelresult_${"a".repeat(64)}`;
const RESULT_B = `modelresult_${"b".repeat(64)}`;

function modelResult(resultId: string, provider: ProviderId, model: string) {
  return {
    protocol: "spaghedag.model-result" as const,
    version: 1 as const,
    resultId,
    batchId: `modelbatch_${"c".repeat(64)}`,
    sourceItemId: `proposal-${provider}`,
    provider,
    model,
    status: "ok" as const,
    output: `${provider}/${model} proposes a concrete implementation.`,
    outputTruncated: false,
    usage: { inputTokens: 4, outputTokens: 8 },
    durationMs: 20,
  };
}

function node(
  id: string,
  type: GraphNode["type"],
  config: GraphNode["config"] = {},
  parentLoopId?: string,
): GraphNode {
  return {
    id,
    type,
    label: id,
    config,
    position: { x: 0, y: 0 },
    ...(parentLoopId ? { parentLoopId } : {}),
  };
}

let edgeSequence = 0;

function control(
  from: string,
  to: string,
  sourceHandle?: string,
  targetHandle?: string,
  kind: GraphEdge["kind"] = "success",
): GraphEdge {
  edgeSequence += 1;
  return {
    id: `control-${edgeSequence}`,
    from,
    to,
    kind,
    channel: "control",
    dataType: "control",
    ...(sourceHandle ? { sourceHandle } : {}),
    ...(targetHandle ? { targetHandle } : {}),
  };
}

function data(
  from: string,
  sourceHandle: string,
  to: string,
  targetHandle: string,
  dataType: GraphEdge["dataType"],
): GraphEdge {
  edgeSequence += 1;
  return {
    id: `data-${edgeSequence}`,
    from,
    sourceHandle,
    to,
    targetHandle,
    kind: "success",
    channel: "data",
    dataType,
  };
}

/**
 * A deliberately small copy of the flagship flow's delivery spine. It keeps
 * the real synthesis, decision/objective/completion routers, bounded execute
 * loop, executor, examiner, and delivered loop exit while replacing proposal
 * fan-out with two typed deterministic results.
 */
function deliveryGraph(taskId: string): Graph {
  edgeSequence = 0;
  return {
    id: `e2e-delivery-${taskId}`,
    name: "E2E delivery spine",
    languageVersion: 2,
    limits: { maxControlSteps: 80, maxLoopDepth: 2 },
    nodes: [
      node("input", "input"),
      node("proposal-results", "typed-list", {
        typedList: {
          itemType: "model-result",
          items: [
            { id: "proposal-a", value: modelResult(RESULT_A, "claude", "sonnet") },
            { id: "proposal-b", value: modelResult(RESULT_B, "codex", "gpt-5.6-terra") },
          ],
        },
      }),
      node("synthesis", "synthesis-judge", {
        provider: "claude",
        model: "sonnet",
        runtime: "acp",
        permissionPolicy: "deny",
        synthesisJudge: {
          selection: "fixed",
          instruction: "Select the supported plan and state its actual delivery state.",
          rubric: "The result must be concrete, attributable, and honest about whether workspace artifacts exist.",
          passThreshold: 0.8,
          unknownPolicy: "route-unknown",
        },
      }),
      node("decisions-route", "verdict-router", { verdictRouter: { facet: "operator-decisions" } }),
      node("objective-route", "verdict-router", { verdictRouter: { facet: "objective" } }),
      node("completion-route", "verdict-router", { verdictRouter: { facet: "completion" } }),
      {
        ...node("exec-loop", "loop-region", {
          loop: {
            maxIterations: 2,
            maxElapsedMs: 60_000,
            entries: [{ id: "execute", label: "Accepted plan" }],
            exits: [
              { id: "delivered", label: "Artifacts delivered", kind: "return" },
              { id: "exhausted", label: "Execution attempts exhausted", kind: "exhausted" },
              { id: "error", label: "Execution failed", kind: "error" },
            ],
            exhaustedExitId: "exhausted",
            errorExitId: "error",
          },
        }),
        size: { width: 900, height: 420 },
      },
      node("exec-work", "model", {
        provider: "claude",
        model: "sonnet",
        runtime: "acp",
        permissionPolicy: "ask",
      }, "exec-loop"),
      node("exec-judge", "rubric-examiner", {
        provider: "claude",
        model: "sonnet",
        runtime: "acp",
        permissionPolicy: "deny",
        rubricExaminer: {
          selection: "fixed",
          stage: "verify",
          rubric: "Pass only when the execution report proves the requested workspace artifacts were produced.",
          passThreshold: 0.8,
          unknownPolicy: "route-unknown",
        },
      }, "exec-loop"),
      node("exec-verdict-route", "verdict-router", {}, "exec-loop"),
      node("exec-completion-route", "verdict-router", { verdictRouter: { facet: "completion" } }, "exec-loop"),
      node("exec-retry", "loop-next", {}, "exec-loop"),
      node("exec-delivered", "loop-break", {}, "exec-loop"),
      node("completed", "output"),
      node("attention", "output"),
      node("guarded", "output"),
    ],
    edges: [
      control("input", "synthesis"),
      control("synthesis", "decisions-route", "evaluated"),
      control("synthesis", "attention", "evaluated", undefined, "fail"),
      control("decisions-route", "attention", "present"),
      control("decisions-route", "objective-route", "none"),
      control("objective-route", "completion-route", "artifact"),
      control("objective-route", "completed", "informational"),
      control("objective-route", "attention", "unknown"),
      control("completion-route", "completed", "delivered"),
      control("completion-route", "exec-loop", "advisory", "enter:execute"),
      control("completion-route", "attention", "unknown"),
      control("exec-loop", "exec-work", "body:execute"),
      control("exec-work", "exec-judge"),
      control("exec-work", "exec-retry", undefined, undefined, "fail"),
      control("exec-judge", "exec-verdict-route", "evaluated"),
      control("exec-judge", "exec-retry", "evaluated", undefined, "fail"),
      control("exec-verdict-route", "exec-completion-route", "pass"),
      control("exec-verdict-route", "exec-retry", "fail"),
      control("exec-verdict-route", "exec-retry", "unknown"),
      control("exec-completion-route", "exec-delivered", "delivered"),
      control("exec-completion-route", "exec-retry", "advisory"),
      control("exec-completion-route", "exec-retry", "unknown"),
      control("exec-retry", "exec-loop", "next", "next"),
      control("exec-delivered", "exec-loop", "break", "exit:delivered"),
      control("exec-loop", "completed", "exit:delivered"),
      control("exec-loop", "attention", "exit:exhausted"),
      control("exec-loop", "guarded", "exit:error"),
      data("proposal-results", "list", "synthesis", "subject", { kind: "list", item: "model-result" }),
      data("synthesis", "assessment", "decisions-route", "assessment", "assessment"),
      data("synthesis", "assessment", "objective-route", "assessment", "assessment"),
      data("synthesis", "assessment", "completion-route", "assessment", "assessment"),
      data("synthesis", "text", "exec-work", "context", "text"),
      data("exec-work", "result", "exec-judge", "subject", "text"),
      data("exec-judge", "assessment", "exec-verdict-route", "assessment", "assessment"),
      data("exec-judge", "assessment", "exec-completion-route", "assessment", "assessment"),
    ],
  };
}

function synthesisEnvelope(input: {
  text: string;
  objective: "artifact" | "informational";
  completion: "delivered" | "advisory";
  operatorDecisions?: Array<{ id: string; title: string; detail: string; blocking?: boolean }>;
}): string {
  return `<synthesis>${JSON.stringify({
    text: input.text,
    verdict: "pass",
    score: 0.92,
    reason: "Both proposal lanes support this result.",
    sourceResultIds: [RESULT_A, RESULT_B],
    contributions: [
      { resultId: RESULT_A, summary: "Defined the implementation shape." },
      { resultId: RESULT_B, summary: "Defined the verification boundary." },
    ],
    objective: input.objective,
    completion: input.completion,
    operatorDecisions: input.operatorDecisions ?? [],
  })}</synthesis>`;
}

function examinerEnvelope(completion: "delivered" | "advisory" = "delivered"): string {
  return `<assessment>${JSON.stringify({
    verdict: "pass",
    score: 0.94,
    reason: completion === "delivered"
      ? "The execution report contains concrete workspace mutation evidence."
      : "The response is useful but did not produce the requested artifact.",
    evidenceIds: [],
    objective: "artifact",
    completion,
  })}</assessment>`;
}

interface DeliveryFixture {
  directory: string;
  store: DurableStore;
  taskId: string;
  calls: Array<{ nodeId: string; prompt: string }>;
  restore(): void;
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

async function startFixture(options: {
  synthesis: string;
  examiner?: string;
  mutateDuringExecute?: boolean;
}): Promise<DeliveryFixture> {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-e2e-delivery-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restoreStore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  const calls: Array<{ nodeId: string; prompt: string }> = [];
  providerScheduler.clear("claude");
  acpRuntime.runTurn = async (request) => {
    calls.push({ nodeId: request.nodeId, prompt: request.prompt });
    if (request.nodeId === "synthesis") {
      return {
        status: "ok",
        text: options.synthesis,
        usage: { inputTokens: 8, outputTokens: 12 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    }
    if (request.nodeId === "exec-work") {
      if (options.mutateDuringExecute) {
        writeFileSync(
          path.join(directory, "release-notes.md"),
          "# Release notes\n\nMechanically produced by the execute lane.\n",
          "utf8",
        );
        request.emit({
          type: "tool-call",
          nodeId: request.nodeId,
          sessionId: `${request.key}:session`,
          toolCall: {
            kind: "edit",
            toolCallId: `edit-${calls.length}`,
            title: "Write requested artifact",
            content: "created dist/release-notes.md",
          },
        });
      }
      return {
        status: "ok",
        text: "Implemented the requested artifact and verified the resulting workspace state.",
        usage: { inputTokens: 5, outputTokens: 9 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    }
    if (request.nodeId === "exec-judge") {
      return {
        status: "ok",
        text: options.examiner ?? examinerEnvelope(),
        usage: { inputTokens: 5, outputTokens: 7 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    }
    return {
      status: "ok",
      text: "Executed the queued follow-up in the task workspace.",
      usage: { inputTokens: 3, outputTokens: 6 },
      usageKnown: { inputTokens: true, outputTokens: true },
    };
  };

  try {
    const graph = deliveryGraph(taskId);
    startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: "Create a release-notes artifact in the workspace",
      cwd: directory,
    });
    await waitFor(() => store.getRun(taskId)?.status !== "running", "E2E delivery graph did not settle");
  } catch (error) {
    acpRuntime.runTurn = originalRunTurn;
    restoreStore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    directory,
    store,
    taskId,
    calls,
    restore() {
      acpRuntime.runTurn = originalRunTurn;
      restoreStore();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function command<T extends TaskCommandIntent>(
  taskId: string,
  expectedRevision: number,
  intent: T,
): TaskCommandEnvelope & { intent: T } {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId: randomUUID(),
    taskId,
    expectedRevision,
    actor: "operator:e2e-delivery",
    intent,
  };
}

function terminalRecord(fixture: DeliveryFixture): RunRecord {
  const record = fixture.store.getRun(fixture.taskId);
  assert.ok(record, "the real engine must persist its terminal run");
  return record;
}

test("artifact execution mutation reaches the delivered loop exit and outranks stale advisory synthesis", async () => {
  const fixture = await startFixture({
    synthesis: synthesisEnvelope({
      text: "The accepted plan still needs workspace execution.",
      objective: "artifact",
      completion: "advisory",
    }),
    mutateDuringExecute: true,
  });
  try {
    const record = terminalRecord(fixture);
    assert.equal(record.status, "ok");
    assert.equal(record.outcome, "delivered");
    assert.deepEqual(record.deliverableEvidence, {
      mutatingToolCalls: 1,
      terminalCommands: 0,
      totalToolCalls: 1,
    });
    const artifact = path.join(fixture.directory, "release-notes.md");
    assert.equal(existsSync(artifact), true);
    assert.match(readFileSync(artifact, "utf8"), /Mechanically produced by the execute lane/);
    assert.ok(record.events.some((event) =>
      event.type === "loop-exit" && event.nodeId === "exec-loop" && event.exitId === "delivered"));
    assert.deepEqual(fixture.calls.map((call) => call.nodeId), ["synthesis", "exec-work", "exec-judge"]);
  } finally {
    fixture.restore();
  }
});

test("artifact-shaped eloquent prose with zero mutations is stamped advisory", async () => {
  const fixture = await startFixture({
    synthesis: synthesisEnvelope({
      text: "A polished explanation of every file that should eventually be created, without creating any of them.",
      objective: "artifact",
      completion: "delivered",
    }),
  });
  try {
    const record = terminalRecord(fixture);
    assert.equal(record.status, "ok");
    assert.equal(record.outcome, "advisory");
    assert.deepEqual(record.deliverableEvidence, {
      mutatingToolCalls: 0,
      terminalCommands: 0,
      totalToolCalls: 0,
    });
    assert.equal(record.events.some((event) => event.type === "tool-call"), false);
    const runEnd = record.events.filter((event): event is Extract<WsEvent, { type: "run-end" }> =>
      event.type === "run-end").at(-1);
    assert.equal(runEnd?.outcome, "advisory");
  } finally {
    fixture.restore();
  }
});

test("a blocking synthesis decision terminates as needs_operator", async () => {
  const fixture = await startFixture({
    synthesis: synthesisEnvelope({
      text: "Implementation is blocked on the operator-owned release channel choice.",
      objective: "artifact",
      completion: "advisory",
      operatorDecisions: [{
        id: "release-channel",
        title: "Choose the release channel",
        detail: "Choose stable or preview before publishing the generated package.",
        blocking: true,
      }],
    }),
  });
  try {
    const record = terminalRecord(fixture);
    assert.equal(record.status, "ok");
    assert.equal(record.outcome, "needs_operator");
    assert.equal(fixture.calls.some((call) => call.nodeId === "exec-work"), false);
    const synthesis = record.events.filter((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> =>
      event.type === "synthesis-evaluated").at(-1);
    assert.deepEqual(
      synthesis?.synthesis.assessment.operatorDecisions?.map((decision) => decision.id),
      ["release-channel"],
    );
  } finally {
    fixture.restore();
  }
});

test("a terminal queued follow-up produces a turn and blocked admission records its reason", async () => {
  const fixture = await startFixture({
    synthesis: synthesisEnvelope({
      text: "The requested explanation is complete.",
      objective: "informational",
      completion: "delivered",
    }),
  });
  try {
    const beforeEvents = fixture.store.listTaskEvents(fixture.taskId);
    const initialTurnEnds = beforeEvents.filter((event) => event.payload.type === "turn-end").length;

    let revision = fixture.store.getTaskControlView(fixture.taskId)?.taskRevision ?? 0;
    fixture.store.setQueueModeCommand(command(fixture.taskId, revision, { type: "queue.pause" }));
    revision += 1;
    const enqueued = fixture.store.enqueuePromptCommand({
      envelope: command(fixture.taskId, revision, {
        type: "prompt.enqueue",
        nodeId: "exec-work",
        prompt: "Add the missing verification note to the workspace artifact.",
      }),
      referenceIds: [],
      extensionInvocations: [],
      activeExtensionInvocationIds: [],
      graphExtensionInvocationIds: {},
      extensionImplicit: "deny",
    });
    revision += 1;
    const queueItemId = (enqueued.command.result as { queueItemId: string }).queueItemId;
    const resumed = fixture.store.setQueueModeCommand(command(fixture.taskId, revision, { type: "queue.resume" }));
    assert.deepEqual((resumed.command.result as { admission: unknown }).admission, {
      state: "blocked",
      reason: "session_unavailable",
    });

    kickPromptQueue(fixture.taskId);
    await waitFor(
      () => fixture.store.getPromptQueueItem(queueItemId)?.status === "succeeded",
      "terminal follow-up stayed silently queued instead of producing a turn",
    );

    const events = fixture.store.listTaskEvents(fixture.taskId);
    assert.equal(fixture.store.getPromptQueueItem(queueItemId)?.status, "succeeded");
    assert.equal(events.filter((event) => event.payload.type === "turn-end").length, initialTurnEnds + 1);
    assert.ok(events.some((event) =>
      event.payload.type === "prompt-queue"
      && event.payload.action === "admitted"
      && event.payload.queueItemId === queueItemId));
    const blocked = events.filter((event) =>
      event.payload.type === "queue-state" && event.payload.admission === "blocked");
    assert.ok(blocked.length > 0, "the deliberately blocked admission must be durable");
    assert.ok(blocked.every((event) =>
      event.payload.type === "queue-state" && Boolean(event.payload.reason?.trim())));
  } finally {
    fixture.restore();
  }
});
