import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DurableStore } from "./durableStore.js";
import {
  canonicalJson,
  checkpointStateHash,
  compileDurableStructuredSchedulerPlan,
  compileRecoverableSchedulerPlan,
  contentSha256,
  DURABLE_STRUCTURED_SCHEDULER_MODE,
  structuredSchedulerIterationId,
  validateStructuredSchedulerFrontier,
  type DurableStructuredSchedulerPlan,
  type StructuredSchedulerFrontier,
  type StructuredSchedulerLoopFrame,
} from "./runtimeJournal.js";
import { compileStructuredControlGraph } from "./structuredControl.js";
import type {
  Graph,
  GraphEdge,
  GraphNode,
  NodeType,
  RoutingLoopPlanValue,
  RunRecord,
  WsEvent,
} from "./types.js";

const PROMPT = "walk the nested loops";

// Fixed RFC-4122-shaped identities so assertions stay deterministic.
const ACTIVATION_OUTER = "11111111-1111-4111-8111-111111111111";
const ACTIVATION_INNER = "22222222-2222-4222-8222-222222222222";
const ACTIVATION_PENDING = "33333333-3333-4333-8333-333333333333";

function node(
  id: string,
  type: NodeType,
  parentLoopId?: string,
  config: GraphNode["config"] = {},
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

function control(
  id: string,
  from: string,
  to: string,
  sourceHandle?: string,
  targetHandle?: string,
): GraphEdge {
  return {
    id,
    from,
    to,
    kind: "success",
    channel: "control",
    dataType: "control",
    ...(sourceHandle ? { sourceHandle } : {}),
    ...(targetHandle ? { targetHandle } : {}),
  };
}

function nestedLoopGraph(): Graph {
  return {
    id: "structured-nested-loops",
    name: "Structured nested loops",
    languageVersion: 2,
    limits: { maxControlSteps: 500, maxLoopDepth: 4 },
    nodes: [
      node("input", "input"),
      node("outer", "loop-region", undefined, { loop: {
        maxIterations: 3,
        entries: [{ id: "task", label: "Task intake" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("outer-work", "merge", "outer"),
      node("inner", "loop-region", "outer", { loop: {
        maxIterations: 4,
        maxElapsedMs: 60_000,
        entries: [{ id: "work", label: "Work queue" }],
        exits: [
          { id: "empty", label: "Queue empty", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("inner-work", "merge", "inner"),
      node("inner-next", "loop-next", "inner"),
      node("after-inner", "merge", "outer"),
      node("break-outer", "loop-break", "outer"),
      node("output", "output"),
    ],
    edges: [
      control("e-input", "input", "outer", undefined, "enter:task"),
      control("e-outer-body", "outer", "outer-work", "body:task"),
      control("e-enter-inner", "outer-work", "inner", undefined, "enter:work"),
      control("e-inner-body", "inner", "inner-work", "body:work"),
      control("e-inner-next-node", "inner-work", "inner-next"),
      control("e-inner-next", "inner-next", "inner", "next", "next"),
      control("e-inner-complete", "inner", "after-inner", "exit:empty"),
      control("e-inner-exhausted", "inner", "after-inner", "exit:exhausted"),
      control("e-break-node", "after-inner", "break-outer"),
      control("e-break-outer", "break-outer", "outer", "break", "exit:done"),
      control("e-outer-complete", "outer", "output", "exit:done"),
      control("e-outer-exhausted", "outer", "output", "exit:exhausted"),
    ],
  };
}

function statefulLoopGraph(): Graph {
  return {
    id: "structured-loop-state",
    name: "Structured loop-carried state",
    languageVersion: 2,
    limits: { maxControlSteps: 80, maxLoopDepth: 2 },
    nodes: [
      node("input", "input"),
      node("seed", "typed-list", undefined, { typedList: { itemType: "text", items: [{ id: "work", value: "one" }] } }),
      node("loop", "loop-region", undefined, { loop: {
        maxIterations: 3,
        entries: [{ id: "work", label: "Work" }],
        exits: [
          { id: "done", label: "Done", kind: "complete" },
          { id: "exhausted", label: "Exhausted", kind: "exhausted" },
        ],
        exhaustedExitId: "exhausted",
      } }),
      node("state", "loop-state", "loop", { loopState: { valueType: { kind: "list", item: "text" }, maxBytes: 4096 } }),
      node("finish", "loop-break", "loop"),
      node("output", "output"),
    ],
    edges: [
      control("enter", "input", "loop", undefined, "enter:work"),
      control("body", "loop", "finish", "body:work"),
      control("break", "finish", "loop", "break", "exit:done"),
      control("done", "loop", "output", "exit:done"),
      control("exhausted", "loop", "output", "exit:exhausted"),
      { id: "initial", from: "seed", sourceHandle: "list", to: "state", targetHandle: "initial", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
      { id: "feedback", from: "state", sourceHandle: "current", to: "state", targetHandle: "next", kind: "success", channel: "data", dataType: { kind: "list", item: "text" } },
    ],
  };
}

function structuredPlan(graph: Graph = nestedLoopGraph()): DurableStructuredSchedulerPlan {
  const plan = compileDurableStructuredSchedulerPlan(graph);
  assert.equal(plan.mode, DURABLE_STRUCTURED_SCHEDULER_MODE);
  return plan as DurableStructuredSchedulerPlan;
}

function loopFrame(
  overrides: Partial<StructuredSchedulerLoopFrame> & Pick<StructuredSchedulerLoopFrame, "loopId" | "activationId" | "entryId">,
): StructuredSchedulerLoopFrame {
  const iteration = overrides.iteration ?? 1;
  return {
    iteration,
    iterationId: structuredSchedulerIterationId(overrides.activationId, iteration),
    enteredAt: 100,
    maxIterations: 3,
    currentInputs: [PROMPT],
    ...overrides,
  };
}

function outerFrame(overrides: Partial<StructuredSchedulerLoopFrame> = {}): StructuredSchedulerLoopFrame {
  return loopFrame({ loopId: "outer", activationId: ACTIVATION_OUTER, entryId: "task", ...overrides });
}

function innerFrame(overrides: Partial<StructuredSchedulerLoopFrame> = {}): StructuredSchedulerLoopFrame {
  return loopFrame({
    loopId: "inner",
    activationId: ACTIVATION_INNER,
    entryId: "work",
    iteration: 2,
    maxIterations: 4,
    maxElapsedMs: 60_000,
    ...overrides,
  });
}

function validNestedFrontier(): StructuredSchedulerFrontier {
  return {
    protocol: "spaghedag.structured-frontier",
    version: 1,
    nodeId: "inner-work",
    inputs: [PROMPT],
    valueCache: {},
    controlSteps: 4,
    loopStack: [outerFrame(), innerFrame()],
  };
}

function invalidReason(
  plan: DurableStructuredSchedulerPlan,
  frontier: unknown,
): string {
  const result = validateStructuredSchedulerFrontier(plan, frontier);
  assert.equal(result.ok, false);
  return (result as { ok: false; reason: string }).reason;
}

function loopPlanValue(overrides: Partial<RoutingLoopPlanValue> = {}): RoutingLoopPlanValue {
  return {
    protocol: "spaghedag.loop-plan",
    version: 1,
    planId: `loopplan_${"a".repeat(64)}`,
    purpose: "drain the work queue",
    targetLoopId: "inner",
    entryId: "work",
    bounds: { maxIterations: 4, maxElapsedMs: 60_000 },
    conditions: [],
    ...overrides,
  };
}

describe("durable structured scheduler plan compiler", () => {
  it("compiles a pure languageVersion:2 nested-loop graph to structured-control-v1", () => {
    const plan = structuredPlan();
    assert.equal(plan.recoveryClass, "pure-host");
    assert.equal(plan.control.mode, "structured-control-v1");
    assert.equal(plan.control.languageVersion, 2);
    assert.equal(plan.control.entryNodeId, "input");

    // The recoverable entry point must select the structured mode, not fall
    // back to the linear subset or report the graph as unsupported.
    const recoverable = compileRecoverableSchedulerPlan(nestedLoopGraph());
    assert.equal(recoverable.mode, DURABLE_STRUCTURED_SCHEDULER_MODE);
    assert.deepEqual(recoverable, plan);
  });

  it("retains explicit loop regions, transfers, and hard global/per-loop bounds", () => {
    const { control: compiled } = structuredPlan();
    assert.equal(compiled.maxControlSteps, 500);
    assert.equal(compiled.maxLoopDepth, 4);
    assert.deepEqual(compiled.loops.map((loop) => [
      loop.loopId,
      loop.parentLoopId ?? null,
      loop.depth,
      loop.maxIterations,
      loop.maxElapsedMs ?? null,
      loop.exhaustedExitId,
    ]), [
      ["outer", null, 1, 3, null, "exhausted"],
      ["inner", "outer", 2, 4, 60_000, "exhausted"],
    ]);
    assert.deepEqual(compiled.loops[0]?.entries, [
      { entryId: "task", label: "Task intake", bodyEntryNodeId: "outer-work" },
    ]);
    assert.deepEqual(compiled.loops[0]?.exits.map((exit) => [exit.exitId, exit.kind, exit.nextNodeId]), [
      ["done", "complete", "output"],
      ["exhausted", "exhausted", "output"],
    ]);
    assert.deepEqual(compiled.loops[1]?.entries, [
      { entryId: "work", label: "Work queue", bodyEntryNodeId: "inner-work" },
    ]);
    assert.deepEqual(compiled.nodeLoopStacks, {
      "input": [],
      "outer": [],
      "outer-work": ["outer"],
      "inner": ["outer"],
      "inner-work": ["outer", "inner"],
      "inner-next": ["outer", "inner"],
      "after-inner": ["outer"],
      "break-outer": ["outer"],
      "output": [],
    });
    assert.deepEqual(compiled.transfers, [
      { nodeId: "break-outer", action: "break", targetLoopId: "outer", exitId: "done", unwindLoopIds: ["outer"] },
      { nodeId: "inner-next", action: "next", targetLoopId: "inner", unwindLoopIds: [] },
    ]);
  });

  it("publishes every typed loop-state register in the durable plan", () => {
    const plan = compileDurableStructuredSchedulerPlan(statefulLoopGraph());
    assert.equal(plan.mode, DURABLE_STRUCTURED_SCHEDULER_MODE);
    assert.deepEqual(plan.mode === DURABLE_STRUCTURED_SCHEDULER_MODE ? plan.stateNodes : undefined, [{
      nodeId: "state",
      loopId: "loop",
      valueType: { kind: "list", item: "text" },
      maxBytes: 4096,
    }]);
  });

  it("rejects provider/model/tool-effectful nodes from pure-host structured recovery", () => {
    for (const type of ["model", "memory-recall", "provider-state"] as const) {
      const graph = nestedLoopGraph();
      graph.nodes = graph.nodes.map((item) =>
        item.id === "inner-work" ? { ...item, type } : item);
      const plan = compileDurableStructuredSchedulerPlan(graph);
      assert.deepEqual(plan, {
        mode: "unsupported",
        reason: `structured_effect_frontier_not_captured:${type}`,
      });
    }

    // A live provider probe is an effectful fact even though the condition
    // node itself is pure control.
    const liveProvider = nestedLoopGraph();
    liveProvider.nodes = liveProvider.nodes.map((item) =>
      item.id === "inner-work"
        ? { ...item, type: "condition" as const, config: { condition: { signal: "provider-available" as const } } }
        : item);
    assert.deepEqual(compileDurableStructuredSchedulerPlan(liveProvider), {
      mode: "unsupported",
      reason: "structured_live_provider_fact_not_frozen",
    });

    // Fan-out inside a loop fails even earlier, at the control compiler.
    const fanout = nestedLoopGraph();
    fanout.nodes = fanout.nodes.map((item) =>
      item.id === "inner-work" ? { ...item, type: "fanout" as const } : item);
    assert.deepEqual(compileDurableStructuredSchedulerPlan(fanout), {
      mode: "unsupported",
      reason: "structured_graph_does_not_compile",
    });
  });

  it("requires the languageVersion:2 structured contract and fails closed otherwise", () => {
    const legacy = nestedLoopGraph();
    delete legacy.languageVersion;
    assert.deepEqual(compileDurableStructuredSchedulerPlan(legacy), {
      mode: "unsupported",
      reason: "structured_graph_required",
    });

    assert.deepEqual(compileDurableStructuredSchedulerPlan(null), {
      mode: "unsupported",
      reason: "graph_snapshot_invalid",
    });
    assert.deepEqual(compileRecoverableSchedulerPlan("not-a-graph"), {
      mode: "unsupported",
      reason: "graph_snapshot_invalid",
    });

    // A v1 graph with an effectful node keeps the linear compiler's precise
    // reason instead of the generic structured-version refusal.
    const legacyEffect: Graph = {
      id: "legacy-effect",
      name: "Legacy effect",
      nodes: [node("input", "input"), node("agent", "model"), node("output", "output")],
      edges: [
        control("e1", "input", "agent"),
        control("e2", "agent", "output"),
      ],
    };
    assert.deepEqual(compileRecoverableSchedulerPlan(legacyEffect), {
      mode: "unsupported",
      reason: "unsupported_node:model",
    });
  });

  it("fails closed on unstructured cycles, invalid loop targets, and missing finite bounds", () => {
    const cases: Array<{ name: string; mutate: (graph: Graph) => void; code: string }> = [
      {
        name: "raw back-edge cycle",
        mutate: (graph) => {
          graph.nodes = [node("input", "input"), node("a", "merge"), node("b", "merge"), node("output", "output")];
          graph.edges = [
            control("e1", "input", "a"),
            control("e2", "a", "b"),
            control("e3", "b", "a"),
            control("e4", "b", "output"),
          ];
        },
        code: "unstructured-control-cycle",
      },
      {
        name: "next iteration targeting a non-nearest loop",
        mutate: (graph) => {
          graph.edges = graph.edges.map((edge) => edge.id === "e-inner-next"
            ? { ...edge, to: "outer", targetHandle: "next" }
            : edge);
        },
        code: "loop-transfer-target",
      },
      {
        name: "loop-next without its single transfer edge",
        mutate: (graph) => {
          graph.edges = graph.edges.filter((edge) => edge.id !== "e-inner-next");
        },
        code: "loop-transfer-invalid",
      },
      {
        name: "break selecting an exit that does not exist",
        mutate: (graph) => {
          graph.edges = graph.edges.map((edge) => edge.id === "e-break-outer"
            ? { ...edge, targetHandle: "exit:ghost" }
            : edge);
        },
        code: "loop-transfer-exit",
      },
      {
        name: "loop without a finite iteration bound",
        mutate: (graph) => {
          graph.nodes = graph.nodes.map((item) => item.id === "outer"
            ? { ...item, config: { loop: { ...item.config.loop!, maxIterations: Number.POSITIVE_INFINITY } } }
            : item);
        },
        code: "loop-bounds-invalid",
      },
      {
        name: "missing global control-step bound",
        mutate: (graph) => {
          graph.limits = { maxControlSteps: 0, maxLoopDepth: 4 };
        },
        code: "control-step-limit",
      },
      {
        name: "lexical depth beyond the graph limit",
        mutate: (graph) => {
          graph.limits = { maxControlSteps: 500, maxLoopDepth: 1 };
        },
        code: "loop-depth-exceeded",
      },
    ];
    for (const { name, mutate, code } of cases) {
      const graph = nestedLoopGraph();
      mutate(graph);
      const compiled = compileStructuredControlGraph(graph);
      assert.ok(
        compiled.diagnostics.some((diagnostic) => diagnostic.severity === "error" && diagnostic.code === code),
        `${name}: expected compiler diagnostic ${code}`,
      );
      assert.deepEqual(
        compileDurableStructuredSchedulerPlan(graph),
        { mode: "unsupported", reason: "structured_graph_does_not_compile" },
        `${name}: durable compiler must fail closed`,
      );
    }
  });
});

describe("validateStructuredSchedulerFrontier", () => {
  it("accepts an exact nested loop stack and returns it verbatim", () => {
    const plan = structuredPlan();
    const frontier = validNestedFrontier();
    const result = validateStructuredSchedulerFrontier(plan, frontier);
    assert.ok(result.ok);
    assert.deepEqual(result.ok ? result.frontier : undefined, frontier);

    // A pre-generated activation identity is legal only at a loop-region cursor.
    const pending = validateStructuredSchedulerFrontier(plan, {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "outer",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 1,
      loopStack: [],
      pendingActivationId: ACTIVATION_PENDING,
    });
    assert.ok(pending.ok);
  });

  it("rejects changed cursor identity, inputs, and protocol", () => {
    const plan = structuredPlan();
    const frontier = validNestedFrontier();
    assert.equal(invalidReason(plan, { ...frontier, protocol: "spaghedag.other" }),
      "structured_frontier_protocol_invalid");
    assert.equal(invalidReason(plan, { ...frontier, version: 2 }),
      "structured_frontier_protocol_invalid");
    assert.equal(invalidReason(plan, { ...frontier, nodeId: "ghost" }),
      "structured_frontier_node_invalid");
    assert.equal(invalidReason(plan, { ...frontier, incomingEdgeId: "" }),
      "structured_frontier_edge_invalid");
    assert.equal(invalidReason(plan, { ...frontier, inputs: "prompt" }),
      "structured_frontier_inputs_invalid");
    assert.equal(invalidReason(plan, { ...frontier, inputs: [42] }),
      "structured_frontier_inputs_invalid");
    assert.equal(invalidReason(plan, { ...frontier, valueCache: undefined }),
      "structured_frontier_value_cache_invalid");
    assert.equal(invalidReason(plan, { ...frontier, valueCache: [] }),
      "structured_frontier_value_cache_invalid");
    assert.equal(invalidReason(plan, { ...frontier, valueCache: { ghost: { default: PROMPT } } }),
      "structured_frontier_value_cache_invalid");
    assert.equal(invalidReason(plan, null), "structured_frontier_invalid");
  });

  it("rejects control-step reset, overflow, and non-integer cursors", () => {
    const plan = structuredPlan();
    const frontier = validNestedFrontier();
    assert.equal(invalidReason(plan, { ...frontier, controlSteps: -1 }),
      "structured_frontier_control_steps_invalid");
    assert.equal(invalidReason(plan, { ...frontier, controlSteps: 1.5 }),
      "structured_frontier_control_steps_invalid");
    // Overflow: the global bound is exclusive, never silently clamped.
    assert.equal(invalidReason(plan, { ...frontier, controlSteps: plan.control.maxControlSteps }),
      "structured_frontier_control_steps_invalid");
    assert.equal(invalidReason(plan, { ...frontier, controlSteps: Number.MAX_SAFE_INTEGER }),
      "structured_frontier_control_steps_invalid");
  });

  it("rejects loop order changes and scope mismatches", () => {
    const plan = structuredPlan();
    const frontier = validNestedFrontier();
    // Dropped inner frame: cursor claims to be inside inner without its frame.
    assert.equal(invalidReason(plan, { ...frontier, loopStack: [outerFrame()] }),
      "structured_frontier_loop_scope_mismatch");
    // Swapped loop order.
    assert.equal(invalidReason(plan, { ...frontier, loopStack: [innerFrame(), outerFrame()] }),
      "structured_frontier_loop_scope_mismatch");
    // A stack deeper than the compiled lexical limit.
    assert.equal(invalidReason(plan, {
      ...frontier,
      loopStack: [outerFrame(), innerFrame(), innerFrame(), innerFrame(), innerFrame()],
    }), "structured_frontier_loop_stack_invalid");
  });

  it("rejects activation and iteration identity tampering", () => {
    const plan = structuredPlan();
    const frontier = validNestedFrontier();
    const withFrames = (loopStack: StructuredSchedulerLoopFrame[]): unknown => ({ ...frontier, loopStack });
    assert.equal(invalidReason(plan, withFrames([outerFrame({ activationId: "not-a-uuid" }), innerFrame()])),
      "structured_frontier_activation_invalid");
    // Two loop activations may never share one identity.
    assert.equal(invalidReason(plan, withFrames([
      outerFrame(),
      innerFrame({ activationId: ACTIVATION_OUTER, iterationId: structuredSchedulerIterationId(ACTIVATION_OUTER, 2) }),
    ])), "structured_frontier_activation_invalid");
    assert.equal(invalidReason(plan, withFrames([outerFrame({ entryId: "ghost" }), innerFrame()])),
      "structured_frontier_entry_invalid");
    assert.equal(invalidReason(plan, withFrames([outerFrame(), innerFrame({ iteration: 0 })])),
      "structured_frontier_iteration_invalid");
    assert.equal(invalidReason(plan, withFrames([outerFrame(), innerFrame({ iteration: 5 })])),
      "structured_frontier_iteration_invalid");
    // Frame bounds may narrow, never widen, the compiled loop bound.
    assert.equal(invalidReason(plan, withFrames([outerFrame(), innerFrame({ maxIterations: 5 })])),
      "structured_frontier_iteration_invalid");
    // Iteration identity is bound to (activationId, iteration); a valid-looking
    // but wrong hash is rejected.
    assert.equal(invalidReason(plan, withFrames([
      outerFrame(),
      innerFrame({ iterationId: `iteration_${"0".repeat(64)}` }),
    ])), "structured_frontier_iteration_identity_invalid");
    assert.equal(invalidReason(plan, withFrames([
      outerFrame(),
      innerFrame({ iterationId: structuredSchedulerIterationId(ACTIVATION_INNER, 3) }),
    ])), "structured_frontier_iteration_identity_invalid");
    assert.equal(invalidReason(plan, withFrames([outerFrame({ enteredAt: -1 }), innerFrame()])),
      "structured_frontier_entered_at_invalid");
    assert.equal(invalidReason(plan, withFrames([outerFrame(), innerFrame({ maxElapsedMs: 60_001 })])),
      "structured_frontier_elapsed_bound_invalid");
    assert.equal(invalidReason(plan, withFrames([outerFrame({ currentInputs: [7 as unknown as string] }), innerFrame()])),
      "structured_frontier_loop_inputs_invalid");
  });

  it("rejects bound-plan and pending-activation mismatches", () => {
    const plan = structuredPlan();
    const frontier = validNestedFrontier();
    // A valid runtime loop plan consistent with the frame is accepted.
    const planned = validateStructuredSchedulerFrontier(plan, {
      ...frontier,
      loopStack: [outerFrame(), innerFrame({ plan: loopPlanValue() })],
    });
    assert.ok(planned.ok);
    assert.equal(invalidReason(plan, {
      ...frontier,
      loopStack: [outerFrame(), innerFrame({ plan: loopPlanValue({ targetLoopId: "outer" }) })],
    }), "structured_frontier_bound_plan_invalid");
    // A runtime plan that cannot contain the frame's own bounds fails closed.
    assert.equal(invalidReason(plan, {
      ...frontier,
      loopStack: [outerFrame(), innerFrame({ plan: loopPlanValue({ bounds: { maxIterations: 3 } }) })],
    }), "structured_frontier_bound_plan_invalid");
    // Pending activation identity is only mintable at a loop-region cursor.
    assert.equal(invalidReason(plan, { ...frontier, pendingActivationId: ACTIVATION_PENDING }),
      "structured_frontier_pending_activation_invalid");
    assert.equal(invalidReason(plan, {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "inner",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 3,
      loopStack: [outerFrame()],
      pendingActivationId: ACTIVATION_OUTER,
    }), "structured_frontier_pending_activation_invalid");
  });

  it("rejects a frontier validated against the wrong plan", () => {
    const renamed = nestedLoopGraph();
    renamed.id = "structured-renamed";
    renamed.nodes = renamed.nodes.map((item) =>
      item.id === "inner-work" ? { ...item, id: "inner-step" } : item);
    renamed.edges = renamed.edges.map((edge) => ({
      ...edge,
      from: edge.from === "inner-work" ? "inner-step" : edge.from,
      to: edge.to === "inner-work" ? "inner-step" : edge.to,
    }));
    const otherPlan = structuredPlan(renamed);
    assert.equal(invalidReason(otherPlan, validNestedFrontier()), "structured_frontier_node_invalid");
  });
});

describe("durable structured frontier persistence", () => {
  it("survives kill/reopen with the exact frontier, plan, and checkpoint values", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-structured-frontier-"));
    const database = path.join(directory, "state.sqlite");
    const taskId = "structured-frontier-task";
    const graph = nestedLoopGraph();
    const run: RunRecord = {
      id: taskId,
      graphId: graph.id,
      graph,
      prompt: PROMPT,
      revision: 0,
      status: "running",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
    };
    const nodeEnd = (nodeId: string): WsEvent => ({
      type: "node-end",
      nodeId,
      status: "ok",
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: 1,
    });
    const outerPending: StructuredSchedulerFrontier = {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "outer",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 1,
      loopStack: [],
      pendingActivationId: ACTIVATION_OUTER,
    };
    const outerWork: StructuredSchedulerFrontier = {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "outer-work",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 2,
      loopStack: [outerFrame()],
    };
    const innerPending: StructuredSchedulerFrontier = {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "inner",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 3,
      loopStack: [outerFrame()],
      pendingActivationId: ACTIVATION_INNER,
    };
    const nested: StructuredSchedulerFrontier = {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "inner-work",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 4,
      loopStack: [outerFrame(), innerFrame({ iteration: 1 })],
    };

    const first = new DurableStore(database);
    let checkpointId: string;
    try {
      first.saveRun(run);
      const begun = first.beginExecutionGeneration({
        taskId,
        graph,
        scheduler: { mode: "graph" },
        at: 100,
      });
      assert.equal(begun.checkpoint.restorable, true);
      assert.equal(begun.checkpoint.coverage.structuredControlCursor, true);
      assert.equal(begun.checkpoint.coverage.loopStack, true);
      assert.equal(begun.checkpoint.coverage.loopBounds, true);
      assert.equal(begun.checkpoint.coverage.activationIdentity, true);
      const scheduled = first.getSchedulerGeneration(taskId);
      assert.equal(scheduled?.mode, DURABLE_STRUCTURED_SCHEDULER_MODE);
      assert.deepEqual(scheduled?.frontier, {
        protocol: "spaghedag.structured-frontier",
        version: 1,
        nodeId: "input",
        inputs: [PROMPT],
        valueCache: {},
        controlSteps: 0,
        loopStack: [],
      });

      const input = first.beginSchedulerWorkItem(taskId, 101);
      assert.equal(input.item.nodeId, "input");

      // A control-step reset (0 instead of current+1) is rejected atomically.
      assert.throws(() => first.commitSchedulerWorkItem({
        taskId,
        ordinal: input.item.ordinal,
        nodeId: "input",
        outputs: [PROMPT],
        nextNodeId: "outer",
        nextFrontier: { ...outerPending, controlSteps: 0 },
        events: [nodeEnd("input")],
        at: 102,
      }), /does not match its persisted frontier/);
      assert.equal(first.getSchedulerGeneration(taskId)?.frontier?.nodeId, "input");

      first.commitSchedulerWorkItem({
        taskId,
        ordinal: input.item.ordinal,
        nodeId: "input",
        outputs: [PROMPT],
        nextNodeId: "outer",
        nextFrontier: outerPending,
        events: [nodeEnd("input")],
        at: 103,
      });
      const outer = first.beginSchedulerWorkItem(taskId, 104);
      assert.equal(outer.item.nodeId, "outer");
      const outerStart = outer.events[0]?.payload;
      assert.ok(outerStart?.type === "node-start");
      // The durable node-start reuses the pre-generated pending activation
      // identity; a crash cannot mint a second logical activation.
      assert.equal(outerStart.activationId, ACTIVATION_OUTER);
      first.commitSchedulerWorkItem({
        taskId,
        ordinal: outer.item.ordinal,
        nodeId: "outer",
        outputs: [PROMPT],
        nextNodeId: "outer-work",
        nextFrontier: outerWork,
        events: [],
        at: 105,
      });

      const work = first.beginSchedulerWorkItem(taskId, 106);
      assert.equal(work.item.nodeId, "outer-work");
      // Changed cursor inputs (outputs != next frontier inputs) are rejected.
      assert.throws(() => first.commitSchedulerWorkItem({
        taskId,
        ordinal: work.item.ordinal,
        nodeId: "outer-work",
        outputs: ["tampered-output"],
        nextNodeId: "inner",
        nextFrontier: innerPending,
        events: [nodeEnd("outer-work")],
        at: 107,
      }), /does not match its persisted frontier/);

      first.commitSchedulerWorkItem({
        taskId,
        ordinal: work.item.ordinal,
        nodeId: "outer-work",
        outputs: [PROMPT],
        nextNodeId: "inner",
        nextFrontier: innerPending,
        events: [nodeEnd("outer-work")],
        at: 108,
      });
      const inner = first.beginSchedulerWorkItem(taskId, 109);
      assert.equal(inner.item.nodeId, "inner");
      const innerStart = inner.events[0]?.payload;
      assert.ok(innerStart?.type === "node-start");
      assert.equal(innerStart.activationId, ACTIVATION_INNER);
      assert.deepEqual(innerStart.loopStack, [{
        loopId: "outer",
        iteration: 1,
        iterationId: structuredSchedulerIterationId(ACTIVATION_OUTER, 1),
      }]);
      first.commitSchedulerWorkItem({
        taskId,
        ordinal: inner.item.ordinal,
        nodeId: "inner",
        outputs: [PROMPT],
        nextNodeId: "inner-work",
        nextFrontier: nested,
        events: [],
        at: 110,
      });

      const recorded = first.listExecutionCheckpoints(taskId).at(-1);
      assert.ok(recorded);
      checkpointId = recorded.checkpointId;
      assert.deepEqual(recorded.state.scheduler?.frontier, nested);
      assert.equal(recorded.stateHash, checkpointStateHash(recorded.state));
    } finally {
      first.close();
    }

    const reopened = new DurableStore(database);
    try {
      // Frontier and plan survive the reopen byte-for-byte (canonical JSON).
      const scheduler = reopened.getSchedulerGeneration(taskId);
      assert.deepEqual(scheduler?.frontier, nested);
      assert.deepEqual(scheduler?.plan, structuredPlan());
      const validation = scheduler?.plan.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
        ? validateStructuredSchedulerFrontier(scheduler.plan, scheduler.frontier)
        : undefined;
      assert.ok(validation?.ok);

      // The checkpoint persisted before the crash is intact, hash and all.
      const checkpoint = reopened.getExecutionCheckpoint(checkpointId);
      assert.deepEqual(checkpoint?.state.scheduler?.frontier, nested);
      assert.equal(checkpoint?.stateHash, checkpointStateHash(checkpoint!.state));
      assert.equal(checkpoint?.restorable, true);

      // The verified structured frontier drives recovery after the interrupt.
      assert.deepEqual(reopened.markRunningRunsInterrupted(), [taskId]);
      const assessment = reopened.assessSchedulerRecovery(taskId);
      assert.equal(assessment.state, "recoverable");
      assert.equal(assessment.reason, "verified_structured_frontier");
      assert.deepEqual(assessment.structuredFrontier, nested);
      assert.equal(assessment.frontier?.nodeId, "inner-work");

      const interrupted = reopened.getRun(taskId);
      assert.ok(interrupted);
      const recovery = reopened.beginSchedulerRecovery(taskId, interrupted, { at: 200 });
      assert.equal(recovery.assessment.state, "recoverable");
      const resumed = reopened.beginSchedulerWorkItem(taskId, 201);
      assert.equal(resumed.item.nodeId, "inner-work");
      const resumedStart = resumed.events[0]?.payload;
      assert.ok(resumedStart?.type === "node-start");
      assert.equal(resumedStart.activationId, ACTIVATION_INNER);
      assert.deepEqual(resumedStart.loopStack, [
        {
          loopId: "outer",
          iteration: 1,
          iterationId: structuredSchedulerIterationId(ACTIVATION_OUTER, 1),
        },
        {
          loopId: "inner",
          iteration: 1,
          iterationId: structuredSchedulerIterationId(ACTIVATION_INNER, 1),
        },
      ]);
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists and validates exact loop-carried state across kill and recovery", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-structured-loop-state-"));
    const database = path.join(directory, "state.sqlite");
    const taskId = "structured-loop-state-task";
    const graph = statefulLoopGraph();
    const run: RunRecord = {
      id: taskId,
      graphId: graph.id,
      graph,
      prompt: PROMPT,
      revision: 0,
      status: "running",
      events: [],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 1,
    };
    const nodeEnd = (nodeId: string): WsEvent => ({
      type: "node-end",
      nodeId,
      status: "ok",
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: 1,
    });
    const frame = loopFrame({
      loopId: "loop",
      activationId: ACTIVATION_OUTER,
      entryId: "work",
      maxIterations: 3,
      iteration: 1,
    });
    const current = {
      protocol: "spaghedag.typed-list" as const,
      version: 1 as const,
      valueId: `data_${"4".repeat(64)}`,
      itemType: "text" as const,
      items: [{ id: "work", value: "one" }],
    };
    const encoded = canonicalJson(current);
    const valueSha256 = contentSha256(encoded);
    const state = {
      nodeId: "state",
      loopId: "loop",
      activationId: ACTIVATION_OUTER,
      valueType: { kind: "list" as const, item: "text" as const },
      current,
      valueId: `state_${valueSha256}`,
      valueSha256,
      bytes: Buffer.byteLength(encoded, "utf8"),
      committedIteration: 0,
    };
    const pending: StructuredSchedulerFrontier = {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "loop",
      inputs: [PROMPT],
      valueCache: {},
      controlSteps: 1,
      loopStack: [],
      pendingActivationId: ACTIVATION_OUTER,
    };
    const carried: StructuredSchedulerFrontier = {
      protocol: "spaghedag.structured-frontier",
      version: 1,
      nodeId: "finish",
      inputs: [PROMPT],
      valueCache: {},
      loopState: { [`${ACTIVATION_OUTER}:state`]: state },
      controlSteps: 2,
      loopStack: [frame],
    };

    const first = new DurableStore(database);
    let checkpointId = "";
    try {
      first.saveRun(run);
      first.beginExecutionGeneration({ taskId, graph, scheduler: { mode: "graph" }, at: 100 });
      const input = first.beginSchedulerWorkItem(taskId, 101);
      first.commitSchedulerWorkItem({
        taskId,
        ordinal: input.item.ordinal,
        nodeId: "input",
        outputs: [PROMPT],
        nextNodeId: "loop",
        nextFrontier: pending,
        events: [nodeEnd("input")],
        at: 102,
      });
      const entered = first.beginSchedulerWorkItem(taskId, 103);
      assert.throws(() => first.commitSchedulerWorkItem({
        taskId,
        ordinal: entered.item.ordinal,
        nodeId: "loop",
        outputs: [PROMPT],
        nextNodeId: "finish",
        nextFrontier: {
          ...carried,
          loopState: { [`${ACTIVATION_OUTER}:state`]: { ...state, valueSha256: "0".repeat(64) } },
        },
        events: [nodeEnd("loop")],
        at: 104,
      }), /structured_frontier_loop_state_hash_invalid/);
      first.commitSchedulerWorkItem({
        taskId,
        ordinal: entered.item.ordinal,
        nodeId: "loop",
        outputs: [PROMPT],
        nextNodeId: "finish",
        nextFrontier: carried,
        events: [nodeEnd("loop")],
        at: 105,
      });
      const checkpoint = first.listExecutionCheckpoints(taskId).at(-1);
      assert.ok(checkpoint?.restorable);
      checkpointId = checkpoint!.checkpointId;
      assert.deepEqual(checkpoint?.state.scheduler?.frontier, carried);
    } finally {
      first.close();
    }

    const reopened = new DurableStore(database);
    try {
      const scheduler = reopened.getSchedulerGeneration(taskId);
      assert.deepEqual(scheduler?.frontier, carried);
      assert.deepEqual(scheduler?.frontier?.loopState?.[`${ACTIVATION_OUTER}:state`], state);
      assert.equal(reopened.getExecutionCheckpoint(checkpointId)?.stateHash,
        checkpointStateHash(reopened.getExecutionCheckpoint(checkpointId)!.state));
      assert.deepEqual(reopened.markRunningRunsInterrupted(), [taskId]);
      const assessment = reopened.assessSchedulerRecovery(taskId);
      assert.equal(assessment.state, "recoverable");
      assert.equal(assessment.reason, "verified_structured_frontier");
      assert.deepEqual(assessment.structuredFrontier?.loopState, carried.loopState);
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps an effectful languageVersion:2 graph observational-only", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-structured-effect-"));
    const taskId = "structured-effect-task";
    const graph = nestedLoopGraph();
    graph.nodes = graph.nodes.map((item) =>
      item.id === "inner-work" ? { ...item, type: "model" as const } : item);
    const store = new DurableStore(path.join(directory, "state.sqlite"));
    try {
      store.saveRun({
        id: taskId,
        graphId: graph.id,
        graph,
        prompt: PROMPT,
        revision: 0,
        status: "running",
        events: [],
        finalOutput: "",
        totalUsage: { inputTokens: 0, outputTokens: 0 },
        startedAt: 1,
      });
      const begun = store.beginExecutionGeneration({
        taskId,
        graph,
        scheduler: { mode: "graph" },
        at: 100,
      });
      assert.equal(begun.checkpoint.restorable, false);
      assert.equal(begun.checkpoint.state.observational, true);
      assert.equal(begun.checkpoint.state.scheduler, undefined);
      const scheduler = store.getSchedulerGeneration(taskId);
      assert.equal(scheduler?.mode, "unsupported");
      assert.equal(scheduler?.unavailableReason, "structured_effect_frontier_not_captured:model");
      assert.equal(scheduler?.frontier, undefined);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
