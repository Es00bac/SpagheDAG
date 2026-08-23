import type { Graph, GraphEdge, GraphNode } from "./types.js";

// Built-in graphs are executable routing policies, not provider preference
// lists. Except for Direct Model, every preset delegates model selection to
// live capability scoring plus contextual project evidence.

let edgeSeq = 0;
function edge(from: string, to: string, kind: GraphEdge["kind"], label?: string): GraphEdge {
  edgeSeq += 1;
  return {
    id: `e${edgeSeq}`,
    from,
    to,
    kind,
    channel: "control",
    dataType: "control",
    ...(label ? { label, ...(kind === "success" ? { sourceHandle: label } : {}) } : {}),
  };
}

function dataEdge(
  from: string,
  sourceHandle: string,
  to: string,
  targetHandle: string,
  dataType: GraphEdge["dataType"],
): GraphEdge {
  edgeSeq += 1;
  return {
    id: `e${edgeSeq}`,
    from,
    to,
    kind: "success",
    channel: "data",
    dataType,
    sourceHandle,
    targetHandle,
  };
}

function node(
  id: string,
  type: GraphNode["type"],
  label: string,
  x: number,
  y: number,
  config: GraphNode["config"] = {},
): GraphNode {
  const acpDefaults =
    type === "classify"
      ? { runtime: "acp" as const, permissionPolicy: "deny" as const }
      : type === "model" || type === "review" || type === "adaptive"
        ? { runtime: "acp" as const, permissionPolicy: "ask" as const }
        : {};
  return { id, type, label, config: { ...acpDefaults, ...config }, position: { x, y } };
}

function scopedNode(
  parentLoopId: string,
  id: string,
  type: GraphNode["type"],
  label: string,
  x: number,
  y: number,
  config: GraphNode["config"] = {},
): GraphNode {
  return { ...node(id, type, label, x, y, config), parentLoopId };
}

function loopRegion(
  id: string,
  label: string,
  x: number,
  y: number,
  width: number,
  height: number,
  config: NonNullable<GraphNode["config"]["loop"]>,
  parentLoopId?: string,
): GraphNode {
  return {
    ...node(id, "loop-region", label, x, y, { loop: config }),
    ...(parentLoopId ? { parentLoopId } : {}),
    size: { width, height },
  };
}

function controlEdge(
  from: string,
  to: string,
  sourceHandle?: string,
  targetHandle?: string,
  kind: GraphEdge["kind"] = "success",
): GraphEdge {
  edgeSeq += 1;
  return {
    id: `e${edgeSeq}`,
    from,
    to,
    kind,
    channel: "control",
    dataType: "control",
    ...(sourceHandle ? { sourceHandle, label: sourceHandle } : {}),
    ...(targetHandle ? { targetHandle } : {}),
  };
}

function buildTemplates(): Graph[] {
  edgeSeq = 0;

  const adaptiveWhiffletree: Graph = {
    id: "adaptive-whiffletree",
    name: "Adaptive Whiffletree",
    languageVersion: 2,
    limits: { maxControlSteps: 900, maxLoopDepth: 4 },
    builtin: true,
    preset: {
      intent: "adaptive",
      summary: "A visible agent-orchestration program: seed a typed work queue, drain it through a bounded outer loop, rank models from contextual memory, map a configurable candidate slice, synthesize their evidence, and enter a bounded review loop only when the first judgment does not pass.",
      recommendedFor: "Mixed or long-horizon coding work that may begin as one request, grow into several typed work items, and should spend additional models or review iterations only when visible conditions require them.",
      cost: "adaptive",
      latency: "adaptive",
      learning: "intensive",
      stages: [
        "Seed typed work queue",
        "Test queue condition",
        "Rank models from memory",
        "Map up to 3 visible lanes",
        "Synthesize attributed result",
        "Examine nested review",
        "Route review escape",
        "Route delivery or execute",
        "Commit next queue version (drain + grow)",
        "Reflect",
      ],
      stageNodeIds: [
        ["input", "task-profile", "empty-work", "seed-work", "work-state"],
        ["work-state", "work-length", "queue-empty", "queue-route", "finish-work", "queue-unknown"],
        ["current-work", "proposal-fit", "proposal-candidates"],
        ["proposal-map", "map-failed"],
        ["judge-fit", "judge-candidates", "synthesis", "synthesis-route"],
        ["review-state", "review-fit", "review-examiner", "review-route"],
        ["accept-review", "repeat-review", "unresolved-review"],
        ["decisions-route", "objective-route", "completion-route", "exec-loop", "exec-work", "exec-verify-fit", "exec-judge", "exec-verdict-route", "exec-completion-route", "exec-retry", "exec-delivered"],
        ["remove-work", "grow-work", "advance-work", "needs-operator"],
        ["reflect", "completed", "attention", "guarded"],
      ],
    },
    postures: [
      {
        id: "swift",
        label: "Swift",
        description: "Passes synthesis more easily, caps review patience, and reflects less often so routine work spends the fewest extra turns.",
        patches: [
          { nodeId: "synthesis", config: { "synthesisJudge.passThreshold": 0.68 } },
          { nodeId: "review-loop", config: { "loop.maxIterations": 2 } },
          { nodeId: "reflect", config: { "reflection.everyObservations": 10 } },
        ],
      },
      {
        id: "standard",
        label: "Standard",
        description: "The shipped balance of synthesis strictness, review escalation, and learning cadence.",
        patches: [],
      },
      {
        id: "deep",
        label: "Deep",
        description: "Raises synthesis and review thresholds, extends both loop budgets, and consolidates learning evidence more often.",
        patches: [
          { nodeId: "synthesis", config: { "synthesisJudge.passThreshold": 0.82 } },
          { nodeId: "review-examiner", config: { "rubricExaminer.passThreshold": 0.86 } },
          { nodeId: "review-loop", config: { "loop.maxIterations": 4 } },
          { nodeId: "work-loop", config: { "loop.maxIterations": 16 } },
          { nodeId: "reflect", config: { "reflection.everyObservations": 4 } },
        ],
      },
      {
        id: "exhaustive",
        label: "Exhaustive",
        description: "Maximum escalation patience: strictest examiner thresholds and the largest work and review loop budgets.",
        patches: [
          { nodeId: "synthesis", config: { "synthesisJudge.passThreshold": 0.86 } },
          { nodeId: "review-examiner", config: { "rubricExaminer.passThreshold": 0.9 } },
          { nodeId: "review-loop", config: { "loop.maxIterations": 5 } },
          { nodeId: "work-loop", config: { "loop.maxIterations": 24 } },
          { nodeId: "reflect", config: { "reflection.everyObservations": 3 } },
        ],
      },
    ],
    nodes: [
      node("input", "input", "Task, image, file, or directory request", -760, 30),
      node("task-profile", "task-profile", "Describe the supplied task", -760, 230),
      node("empty-work", "typed-list", "Empty typed work queue", -760, 430, {
        typedList: { itemType: "text", items: [] },
      }),
      node("seed-work", "list-update", "Append this task to the queue", -430, 330, {
        listUpdate: { itemType: "text", operation: "append", match: "deep-equal" },
      }),

      loopRegion("work-loop", "Main work loop", 0, -60, 2320, 1510, {
        maxIterations: 12,
        maxElapsedMs: 21_600_000,
        entries: [{ id: "task", label: "Queued work" }],
        exits: [
          { id: "complete", label: "All work complete", kind: "complete" },
          { id: "needs-operator", label: "Needs operator", kind: "needs-operator" },
          { id: "exhausted", label: "Work guard reached", kind: "exhausted" },
          { id: "error", label: "Workflow error", kind: "error" },
        ],
        exhaustedExitId: "exhausted",
        errorExitId: "error",
      }),
      scopedNode("work-loop", "work-state", "loop-state", "Remaining work · durable typed state", 70, 150, {
        loopState: { valueType: { kind: "list", item: "text" }, maxBytes: 2 * 1024 * 1024 },
      }),
      scopedNode("work-loop", "work-length", "list-length", "How many work items remain?", 390, 150),
      scopedNode("work-loop", "queue-empty", "fact-gate", "Is the work queue empty?", 690, 150, {
        factGate: { operator: "equals", expected: 0, missing: "error", reason: "The main loop completes only when the visible typed work queue reaches zero." },
      }),
      scopedNode("work-loop", "queue-route", "verdict-router", "Queue condition route", 990, 150),
      scopedNode("work-loop", "finish-work", "loop-break", "Break · all work complete", 1310, 60),
      scopedNode("work-loop", "queue-unknown", "loop-break", "Break · queue state unknown", 1310, 270),

      scopedNode("work-loop", "current-work", "list-select", "Select next work item", 70, 440, {
        listSelect: { itemType: "text", index: 0, missing: "error" },
      }),
      scopedNode("work-loop", "proposal-fit", "model-fit", "Rank proposal models for this project area", 390, 440, {
        modelFit: { scope: "both", stage: "propose" },
      }),
      scopedNode("work-loop", "proposal-candidates", "list-slice", "Take up to 3 proposal models", 710, 440, {
        listSlice: { itemType: "model-candidate", start: 0, count: 3 },
      }),
      scopedNode("work-loop", "proposal-map", "model-map", "Run visible proposal lanes", 1030, 440, {
        modelMap: { stage: "propose", maxCandidates: 3, maxParallel: 3, failurePolicy: "allow-partial" },
      }),
      scopedNode("work-loop", "judge-fit", "model-fit", "Rank synthesis judges", 390, 740, {
        modelFit: { scope: "both", stage: "judge" },
      }),
      scopedNode("work-loop", "judge-candidates", "list-slice", "Take up to 4 judge candidates", 710, 740, {
        listSlice: { itemType: "model-candidate", start: 0, count: 4 },
      }),
      scopedNode("work-loop", "synthesis", "synthesis-judge", "Compare, merge, and attribute the lanes", 1030, 740, {
        runtime: "acp",
        permissionPolicy: "deny",
        synthesisJudge: {
          selection: "least-cost-qualified",
          rubric: "The result must address the selected work item, preserve the strongest supported aspects of the supplied model results, identify material disagreements, avoid inventing unsupported claims, and leave nothing deferred that the flow can perform itself: remaining steps belong to the flow's own execution, not the operator.",
          instruction: "Judge the visible lane results. Select the strongest result or synthesize a better third result from their supported contributions, and return exact structured attribution for every contribution used.",
          passThreshold: 0.76,
          unknownPolicy: "route-unknown",
          minConfidence: 0,
          minSuccessLow: 0,
          maxCandidates: 4,
        },
      }),
      scopedNode("work-loop", "synthesis-route", "verdict-router", "Does the synthesis satisfy the rubric?", 1350, 740),
      scopedNode("work-loop", "map-failed", "loop-break", "Break · no proposal lane completed", 1350, 500),

      loopRegion("review-loop", "Escalation review loop", 1600, 420, 650, 820, {
        maxIterations: 3,
        maxElapsedMs: 5_400_000,
        entries: [{ id: "review", label: "Questionable synthesis" }],
        exits: [
          { id: "accepted", label: "Review accepted", kind: "return" },
          { id: "unresolved", label: "Review unresolved", kind: "needs-operator" },
          { id: "exhausted", label: "Review guard reached", kind: "exhausted" },
          { id: "error", label: "Review error", kind: "error" },
        ],
        exhaustedExitId: "exhausted",
        errorExitId: "error",
      }, "work-loop"),
      scopedNode("review-loop", "review-state", "loop-state", "Synthesis under review · frozen per iteration", 45, 130, {
        loopState: { valueType: "synthesis", maxBytes: 1024 * 1024 },
      }),
      scopedNode("review-loop", "review-fit", "model-fit", "Rank independent review models", 350, 130, {
        modelFit: { scope: "both", stage: "verify" },
      }),
      scopedNode("review-loop", "review-examiner", "rubric-examiner", "Independent rubric examination", 45, 390, {
        runtime: "acp",
        permissionPolicy: "deny",
        rubricExaminer: {
          selection: "least-cost-qualified",
          stage: "verify",
          rubric: "Verify that the attributed synthesis is internally consistent, supported by the visible source results, responsive to the selected work item, and precise enough to guide the next coding action. A pass requires concrete supporting reasons; uncertainty must remain unknown.",
          passThreshold: 0.82,
          unknownPolicy: "route-unknown",
          minConfidence: 0,
          minSuccessLow: 0,
          maxCandidates: 8,
        },
      }),
      scopedNode("review-loop", "review-route", "verdict-router", "Review verdict route", 350, 390),
      scopedNode("review-loop", "accept-review", "loop-break", "Break · review accepted", 45, 650),
      scopedNode("review-loop", "repeat-review", "loop-next", "Next · try another review", 260, 650),
      scopedNode("review-loop", "unresolved-review", "loop-break", "Break · evidence still unknown", 455, 650),

      scopedNode("work-loop", "remove-work", "list-update", "Remove the completed work item", 390, 1280, {
        listUpdate: { itemType: "text", operation: "remove-first", match: "deep-equal" },
      }),
      // The queue populates while it drains: one committed version per
      // iteration removes the finished item and appends whatever the accepted
      // synthesis decomposed the work into. Growth is bounded by the envelope
      // (at most 16 items per synthesis) and by this loop's existing iteration
      // and elapsed guards — nothing here relaxes them.
      scopedNode("work-loop", "grow-work", "list-update", "Append decomposed work items", 690, 1280, {
        listUpdate: { itemType: "text", operation: "append-all", match: "deep-equal" },
      }),
      scopedNode("work-loop", "advance-work", "loop-next", "Next · commit queue and continue", 1040, 1280),
      scopedNode("work-loop", "needs-operator", "loop-break", "Break · operator decision required", 1370, 1280),

      scopedNode("work-loop", "decisions-route", "verdict-router", "Did the judge defer decisions to the operator?", 390, 980, {
        verdictRouter: { facet: "operator-decisions" },
      }),
      scopedNode("work-loop", "objective-route", "verdict-router", "Artifact objective or informational?", 690, 980, {
        verdictRouter: { facet: "objective" },
      }),
      scopedNode("work-loop", "completion-route", "verdict-router", "Delivered, or advisory only?", 990, 980, {
        verdictRouter: { facet: "completion" },
      }),
      loopRegion("exec-loop", "Execution loop · retry until delivered", 620, 1060, 1040, 430, {
        maxIterations: 3,
        maxElapsedMs: 14_400_000,
        entries: [{ id: "execute", label: "Accepted plan" }],
        exits: [
          { id: "delivered", label: "Artifacts delivered", kind: "return" },
          { id: "exhausted", label: "Execution attempts exhausted", kind: "exhausted" },
          { id: "error", label: "Execution error", kind: "error" },
        ],
        exhaustedExitId: "exhausted",
        errorExitId: "error",
      }, "work-loop"),
      scopedNode("exec-loop", "exec-verify-fit", "model-fit", "Rank execution verifiers", 70, 1260, {
        modelFit: { scope: "both", stage: "verify" },
      }),
      scopedNode("exec-loop", "exec-work", "adaptive", "Execute as a team · waves with independent review", 690, 1120, {
        browserMode: "headless",
        strategy: "quality",
        maxParallel: 2,
        maxWaves: 3,
        independentReview: true,
        timeoutSec: 3600,
        modelExperiment: { mode: "never", stage: "execute" },
      }),
      scopedNode("exec-loop", "exec-retry", "loop-next", "Next · retry with a re-ranked model", 690, 1330),
      scopedNode("exec-loop", "exec-delivered", "loop-break", "Break · artifacts delivered", 990, 1330),
      scopedNode("exec-loop", "exec-judge", "rubric-examiner", "Verify the execution delivered", 990, 1120, {
        runtime: "acp",
        permissionPolicy: "deny",
        rubricExaminer: {
          selection: "least-cost-qualified",
          stage: "verify",
          rubric: "The execution lane result must show the requested artifacts were actually produced in the workspace, with concrete evidence of the changes made (files created or modified, commands whose output proves writes). Report completion honestly: delivered only with concrete evidence of produced artifacts; advice, plans, or intentions are advisory.",
          passThreshold: 0.7,
          unknownPolicy: "route-unknown",
          minConfidence: 0,
          minSuccessLow: 0,
          maxCandidates: 8,
        },
      }),
      scopedNode("exec-loop", "exec-verdict-route", "verdict-router", "Did execution verification pass?", 1310, 1120),
      scopedNode("exec-loop", "exec-completion-route", "verdict-router", "Did execution actually deliver?", 1310, 980, {
        verdictRouter: { facet: "completion" },
      }),

      node("reflect", "reflection", "Consolidate verified routing evidence", 2510, 230, {
        reflection: { cadence: "when-due", everyObservations: 6, maxEntries: 5 },
      }),
      node("completed", "output", "Completed result", 2830, 230),
      node("attention", "output", "Needs operator", 2510, 560),
      node("guarded", "output", "Guard or error result", 2510, 890),
    ],
    edges: [
      controlEdge("input", "work-loop", undefined, "enter:task"),
      controlEdge("work-loop", "queue-route", "body:task"),
      controlEdge("queue-route", "finish-work", "pass"),
      controlEdge("queue-route", "proposal-map", "fail"),
      controlEdge("queue-route", "queue-unknown", "unknown"),
      controlEdge("finish-work", "work-loop", "break", "exit:complete"),
      controlEdge("queue-unknown", "work-loop", "break", "exit:needs-operator"),

      controlEdge("proposal-map", "synthesis", "complete"),
      controlEdge("proposal-map", "synthesis", "partial"),
      controlEdge("proposal-map", "map-failed", "failed"),
      controlEdge("map-failed", "work-loop", "break", "exit:needs-operator"),
      controlEdge("synthesis", "synthesis-route", "evaluated"),
      controlEdge("synthesis", "needs-operator", "evaluated", undefined, "fail"),
      controlEdge("synthesis-route", "decisions-route", "pass"),
      controlEdge("synthesis-route", "review-loop", "fail", "enter:review"),
      controlEdge("synthesis-route", "review-loop", "unknown", "enter:review"),

      controlEdge("review-loop", "review-examiner", "body:review"),
      controlEdge("review-examiner", "review-route", "evaluated"),
      controlEdge("review-examiner", "unresolved-review", "evaluated", undefined, "fail"),
      controlEdge("review-route", "accept-review", "pass"),
      controlEdge("review-route", "repeat-review", "fail"),
      // One examiner returning "unknown" must not end a mission while review
      // iterations remain budgeted: retry with a fresh examiner selection.
      // Persistent unknowns exhaust the loop guard and still reach the
      // operator through the exhausted exit — bounded, never infinite.
      controlEdge("review-route", "repeat-review", "unknown"),
      controlEdge("accept-review", "review-loop", "break", "exit:accepted"),
      controlEdge("repeat-review", "review-loop", "next", "next"),
      controlEdge("unresolved-review", "review-loop", "break", "exit:unresolved"),
      controlEdge("review-loop", "decisions-route", "exit:accepted"),
      controlEdge("review-loop", "needs-operator", "exit:unresolved"),
      controlEdge("review-loop", "needs-operator", "exit:exhausted"),
      controlEdge("review-loop", "needs-operator", "exit:error"),
      controlEdge("advance-work", "work-loop", "next", "next"),
      controlEdge("needs-operator", "work-loop", "break", "exit:needs-operator"),

      controlEdge("decisions-route", "needs-operator", "present"),
      controlEdge("decisions-route", "objective-route", "none"),
      controlEdge("objective-route", "completion-route", "artifact"),
      controlEdge("objective-route", "advance-work", "informational"),
      controlEdge("objective-route", "advance-work", "unknown"),
      controlEdge("completion-route", "advance-work", "delivered"),
      controlEdge("completion-route", "exec-loop", "advisory", "enter:execute"),
      controlEdge("completion-route", "advance-work", "unknown"),
      controlEdge("exec-loop", "exec-work", "body:execute"),
      controlEdge("exec-work", "exec-judge"),
      controlEdge("exec-work", "exec-retry", undefined, undefined, "fail"),
      controlEdge("exec-judge", "exec-verdict-route", "evaluated"),
      controlEdge("exec-judge", "exec-retry", "evaluated", undefined, "fail"),
      controlEdge("exec-verdict-route", "exec-completion-route", "pass"),
      controlEdge("exec-verdict-route", "exec-retry", "fail"),
      controlEdge("exec-verdict-route", "exec-retry", "unknown"),
      controlEdge("exec-completion-route", "exec-delivered", "delivered"),
      controlEdge("exec-completion-route", "exec-retry", "advisory"),
      controlEdge("exec-completion-route", "exec-retry", "unknown"),
      controlEdge("exec-retry", "exec-loop", "next", "next"),
      controlEdge("exec-delivered", "exec-loop", "break", "exit:delivered"),
      controlEdge("exec-loop", "advance-work", "exit:delivered"),
      controlEdge("exec-loop", "needs-operator", "exit:exhausted"),
      controlEdge("exec-loop", "needs-operator", "exit:error"),

      controlEdge("work-loop", "reflect", "exit:complete"),
      controlEdge("reflect", "completed"),
      controlEdge("work-loop", "attention", "exit:needs-operator"),
      controlEdge("work-loop", "guarded", "exit:exhausted"),
      controlEdge("work-loop", "guarded", "exit:error"),

      dataEdge("empty-work", "list", "seed-work", "list", { kind: "list", item: "text" }),
      dataEdge("task-profile", "prompt", "seed-work", "item", "text"),
      dataEdge("seed-work", "list", "work-state", "initial", { kind: "list", item: "text" }),
      dataEdge("work-state", "current", "work-length", "list", { kind: "list", item: "text" }),
      dataEdge("work-length", "length", "queue-empty", "actual", "number"),
      dataEdge("queue-empty", "assessment", "queue-route", "assessment", "assessment"),
      dataEdge("queue-empty", "assessment", "finish-work", "assessment", "assessment"),
      dataEdge("queue-empty", "assessment", "queue-unknown", "assessment", "assessment"),
      dataEdge("work-state", "current", "current-work", "list", { kind: "list", item: "text" }),
      dataEdge("current-work", "item", "proposal-map", "subject", "text"),
      dataEdge("proposal-fit", "candidates", "proposal-candidates", "list", { kind: "list", item: "model-candidate" }),
      dataEdge("proposal-candidates", "list", "proposal-map", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("proposal-map", "results", "synthesis", "subject", { kind: "list", item: "model-result" }),
      dataEdge("judge-fit", "snapshot", "synthesis", "modelFit", "model-fit"),
      dataEdge("judge-fit", "candidates", "judge-candidates", "list", { kind: "list", item: "model-candidate" }),
      dataEdge("judge-candidates", "list", "synthesis", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("synthesis", "assessment", "synthesis-route", "assessment", "assessment"),
      dataEdge("synthesis", "assessment", "advance-work", "assessment", "assessment"),
      dataEdge("synthesis", "synthesis", "review-state", "initial", "synthesis"),
      dataEdge("review-state", "current", "review-state", "next", "synthesis"),
      dataEdge("review-state", "current", "review-examiner", "subject", "synthesis"),
      dataEdge("review-fit", "snapshot", "review-examiner", "modelFit", "model-fit"),
      dataEdge("review-fit", "candidates", "review-examiner", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("review-examiner", "assessment", "review-route", "assessment", "assessment"),
      dataEdge("review-examiner", "assessment", "accept-review", "assessment", "assessment"),
      dataEdge("review-examiner", "assessment", "repeat-review", "assessment", "assessment"),
      dataEdge("review-examiner", "assessment", "unresolved-review", "assessment", "assessment"),
      dataEdge("work-state", "current", "remove-work", "list", { kind: "list", item: "text" }),
      dataEdge("current-work", "item", "remove-work", "item", "text"),
      dataEdge("remove-work", "list", "grow-work", "list", { kind: "list", item: "text" }),
      dataEdge("synthesis", "workItems", "grow-work", "item", { kind: "list", item: "text" }),
      dataEdge("grow-work", "list", "work-state", "next", { kind: "list", item: "text" }),

      dataEdge("synthesis", "assessment", "decisions-route", "assessment", "assessment"),
      dataEdge("synthesis", "assessment", "objective-route", "assessment", "assessment"),
      dataEdge("synthesis", "assessment", "completion-route", "assessment", "assessment"),
      dataEdge("synthesis", "text", "exec-work", "context", "text"),
      dataEdge("exec-work", "result", "exec-judge", "subject", "text"),
      dataEdge("exec-verify-fit", "snapshot", "exec-judge", "modelFit", "model-fit"),
      dataEdge("exec-verify-fit", "candidates", "exec-judge", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("exec-judge", "assessment", "exec-verdict-route", "assessment", "assessment"),
      dataEdge("exec-judge", "assessment", "exec-completion-route", "assessment", "assessment"),
    ],
  };

  const adaptiveLongHorizon: Graph = {
    id: "adaptive-long-horizon",
    name: "Adaptive Long Horizon",
    builtin: true,
    preset: {
      intent: "adaptive",
      summary: "Profiles unknown work, spends comparison budget only when useful, and escalates complex tasks into deeper planning and verification waves.",
      recommendedFor: "Long, mixed, or initially underspecified work where the task shape will emerge over time.",
      cost: "adaptive",
      latency: "adaptive",
      learning: "selective",
      stages: ["Recall", "Selective compare", "Complexity branch", "Plan + execute", "Verify", "Reflect"],
    },
    nodes: [
      node("memory", "memory-recall", "Recall contextual fit", -620, -90, {
        memoryRecall: { scope: "both" },
      }),
      node("profile", "task-profile", "Profile task", -620, 150),
      node("threshold", "literal", "Deep-work threshold", -620, 390, {
        literalType: "number",
        literalValue: 4,
      }),
      node("complex", "compare", "Complex enough?", -310, 260, {
        comparison: { operator: "at-least" },
      }),
      node("in", "input", "Task", 0, -200),
      node("experiment", "model-experiment", "Compare when valuable", 0, 0, {
        strategy: "balanced",
        modelExperiment: { mode: "auto", stage: "execute", maxCandidates: 2, minValue: 0.6, cooldownHours: 24 },
      }),
      node("route", "branch", "Choose work depth", 0, 220),
      node("deep", "adaptive", "Deep adaptive route", -240, 470, {
        strategy: "quality",
        maxParallel: 3,
        maxWaves: 3,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 3600,
      }),
      node("steady", "adaptive", "Balanced adaptive route", 240, 470, {
        strategy: "balanced",
        maxParallel: 2,
        maxWaves: 2,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 1800,
      }),
      node("reflect", "reflection", "Consolidate learning when due", 0, 790, {
        reflection: { cadence: "when-due", everyObservations: 8, maxEntries: 4 },
      }),
      node("out", "output", "Result", 0, 980),
    ],
    edges: [
      edge("in", "experiment", "success"),
      edge("experiment", "route", "success"),
      edge("route", "deep", "success", "true"),
      edge("route", "steady", "success", "false"),
      edge("deep", "reflect", "success"),
      edge("steady", "reflect", "success"),
      edge("reflect", "out", "success"),
      dataEdge("memory", "comparisonRecommended", "experiment", "recommendation", "boolean"),
      dataEdge("profile", "complexity", "complex", "a", "number"),
      dataEdge("threshold", "value", "complex", "b", "number"),
      dataEdge("complex", "result", "route", "condition", "boolean"),
    ],
  };

  const balancedDelivery: Graph = {
    id: "balanced-production",
    name: "Balanced Delivery",
    builtin: true,
    preset: {
      intent: "balanced",
      summary: "A practical default: one learned adaptive team, selective side-by-side evidence, and independent review only when task risk justifies it.",
      recommendedFor: "Normal feature work, bug fixes, refactors, tests, and documentation where quality and capacity both matter.",
      cost: "moderate",
      latency: "moderate",
      learning: "selective",
      stages: ["Recall", "Compare if uncertain", "Adaptive execution", "Risk-based verify", "Periodic reflect"],
    },
    postures: [
      {
        id: "swift",
        label: "Swift",
        description: "Shrinks the comparison and adaptive budgets and skips independent review so small tasks finish fast.",
        patches: [
          { nodeId: "experiment", config: { "modelExperiment.maxCandidates": 1, "modelExperiment.minValue": 0.85 } },
          { nodeId: "work", config: { maxParallel: 1, maxWaves: 1, independentReview: false, timeoutSec: 900 } },
        ],
      },
      {
        id: "standard",
        label: "Standard",
        description: "The shipped balance of selective comparison, two-lane adaptive execution, and risk-triggered review.",
        patches: [],
      },
      {
        id: "deep",
        label: "Deep",
        description: "Widens comparison and adaptive budgets, extends timeouts, and consolidates learning evidence sooner.",
        patches: [
          { nodeId: "experiment", config: { "modelExperiment.maxCandidates": 3, "modelExperiment.minValue": 0.55 } },
          { nodeId: "work", config: { maxParallel: 3, maxWaves: 3, timeoutSec: 2700 } },
          { nodeId: "reflect", config: { "reflection.everyObservations": 6 } },
        ],
      },
    ],
    nodes: [
      node("memory", "memory-recall", "Recall contextual fit", -360, -40, {
        memoryRecall: { scope: "both" },
      }),
      node("in", "input", "Task", 0, -180),
      node("experiment", "model-experiment", "Resolve useful uncertainty", 0, 30, {
        strategy: "balanced",
        modelExperiment: { mode: "auto", stage: "execute", maxCandidates: 2, minValue: 0.7, cooldownHours: 48 },
      }),
      node("work", "adaptive", "Balanced learned execution", 0, 280, {
        strategy: "balanced",
        maxParallel: 2,
        maxWaves: 2,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 1800,
      }),
      node("reflect", "reflection", "Periodic evidence reflection", 0, 570, {
        reflection: { cadence: "when-due", everyObservations: 12, maxEntries: 3 },
      }),
      node("out", "output", "Result", 0, 760),
    ],
    edges: [
      edge("in", "experiment", "success"),
      edge("experiment", "work", "success"),
      edge("work", "reflect", "success"),
      edge("reflect", "out", "success"),
      dataEdge("memory", "comparisonRecommended", "experiment", "recommendation", "boolean"),
    ],
  };

  const parallelDeliberation: Graph = {
    id: "parallel-deliberation",
    name: "Parallel Deliberation",
    languageVersion: 2,
    builtin: true,
    preset: {
      intent: "deliberation",
      summary: "Visibly ranks candidate models from memory, takes a bounded range, maps read-only proposals, synthesizes attributed evidence, and routes invalid deliberation to an explicit fallback.",
      recommendedFor: "Ambiguous designs, difficult debugging, migrations, and decisions where competing approaches reveal hidden trade-offs.",
      cost: "high",
      latency: "deliberate",
      learning: "intensive",
      stages: ["Profile", "Rank proposers", "Take 3", "Map proposals", "Rank judge", "Synthesize", "Verdict route", "Execute or fallback", "Reflect"],
    },
    nodes: [
      node("profile", "task-profile", "Visible work subject", -760, -180),
      node("proposal-fit", "model-fit", "Rank proposal models from memory", -760, 20, {
        modelFit: { scope: "both", stage: "propose" },
      }),
      node("proposal-limit", "list-slice", "Take top 3 proposal models", -420, 20, {
        listSlice: { itemType: "model-candidate", start: 0, count: 3 },
      }),
      node("judge-fit", "model-fit", "Rank synthesis judges from memory", -760, 360, {
        modelFit: { scope: "both", stage: "judge" },
      }),
      node("judge-limit", "list-slice", "Take top 4 judge candidates", -420, 360, {
        listSlice: { itemType: "model-candidate", start: 0, count: 4 },
      }),
      node("in", "input", "Task", 0, -220),
      node("proposals", "model-map", "Map visible proposal candidates", 0, 30, {
        modelMap: { stage: "propose", maxCandidates: 3, maxParallel: 3, failurePolicy: "allow-partial" },
      }),
      node("judge", "synthesis-judge", "Synthesize and attribute proposals", 0, 360, {
        runtime: "acp",
        permissionPolicy: "deny",
        synthesisJudge: {
          selection: "least-cost-qualified",
          rubric: "Produce an implementable coding brief that preserves the strongest supported parts of the supplied proposals, resolves contradictions explicitly, and cites every result that contributes.",
          instruction: "Compare the visible model results, select or combine their strongest supported aspects, and return one attributed synthesis for the execution stage.",
          passThreshold: 0.72,
          unknownPolicy: "route-unknown",
          minConfidence: 0.35,
          minSuccessLow: 0.45,
          maxCandidates: 4,
        },
      }),
      node("verdict", "verdict-router", "Is the synthesis usable?", 0, 640),
      node("work", "adaptive", "Execute validated synthesis", -220, 880, {
        strategy: "balanced",
        maxParallel: 1,
        maxWaves: 2,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 2700,
      }),
      node("fallback", "adaptive", "Fallback from incomplete deliberation", 220, 880, {
        strategy: "quality",
        maxParallel: 2,
        maxWaves: 2,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 2700,
      }),
      node("reflect", "reflection", "Consolidate comparison evidence", 0, 1170, {
        reflection: { cadence: "when-due", everyObservations: 6, maxEntries: 4 },
      }),
      node("out", "output", "Result", 0, 1360),
    ],
    edges: [
      edge("in", "proposals", "success"),
      edge("proposals", "judge", "success", "complete"),
      edge("proposals", "fallback", "success", "partial"),
      edge("proposals", "fallback", "success", "failed"),
      edge("judge", "verdict", "success", "evaluated"),
      { ...edge("judge", "fallback", "fail"), sourceHandle: "evaluated" },
      edge("verdict", "work", "success", "pass"),
      edge("verdict", "fallback", "success", "fail"),
      edge("verdict", "fallback", "success", "unknown"),
      edge("work", "reflect", "success"),
      edge("fallback", "reflect", "success"),
      edge("reflect", "out", "success"),
      dataEdge("profile", "prompt", "proposals", "subject", "text"),
      dataEdge("proposal-fit", "candidates", "proposal-limit", "list", { kind: "list", item: "model-candidate" }),
      dataEdge("proposal-limit", "list", "proposals", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("proposals", "results", "judge", "subject", { kind: "list", item: "model-result" }),
      dataEdge("judge-fit", "snapshot", "judge", "modelFit", "model-fit"),
      dataEdge("judge-fit", "candidates", "judge-limit", "list", { kind: "list", item: "model-candidate" }),
      dataEdge("judge-limit", "list", "judge", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("judge", "assessment", "verdict", "assessment", "assessment"),
      dataEdge("judge", "text", "work", "context", "text"),
      dataEdge("profile", "prompt", "fallback", "context", "text"),
    ],
  };

  const maximumConfidence: Graph = {
    id: "max-quality",
    name: "Maximum Confidence",
    builtin: true,
    preset: {
      intent: "confidence",
      summary: "Forces diverse planning and final audit comparisons around a deep adaptive execution with up to three verification/revision waves.",
      recommendedFor: "High-stakes architecture, security-sensitive changes, major migrations, and work where a wrong answer costs more than extra turns.",
      cost: "high",
      latency: "deliberate",
      learning: "intensive",
      stages: ["Recall", "3 planning proposals", "Judge", "Deep execution", "Independent verify", "3 audit proposals", "Reflect"],
    },
    nodes: [
      node("memory", "memory-recall", "Recall contextual fit", -390, -50, {
        memoryRecall: { scope: "both" },
      }),
      node("in", "input", "Task", 0, -220),
      node("plan-experiment", "model-experiment", "Compare independent plans", 0, 0, {
        strategy: "quality",
        modelExperiment: { mode: "always", stage: "plan", maxCandidates: 3, minValue: 0, cooldownHours: 0 },
      }),
      node("work", "adaptive", "Deep adaptive execution", 0, 290, {
        strategy: "quality",
        maxParallel: 3,
        maxWaves: 3,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 3600,
      }),
      node("verify-experiment", "model-experiment", "Compare final audits", 0, 610, {
        strategy: "quality",
        modelExperiment: { mode: "always", stage: "verify", maxCandidates: 3, minValue: 0, cooldownHours: 0 },
      }),
      node("reflect", "reflection", "Reflect on every run", 0, 870, {
        reflection: { cadence: "always", everyObservations: 1, maxEntries: 5 },
      }),
      node("out", "output", "Result + audit", 0, 1060),
    ],
    edges: [
      edge("in", "plan-experiment", "success"),
      edge("plan-experiment", "work", "success"),
      edge("work", "verify-experiment", "success"),
      edge("verify-experiment", "reflect", "success"),
      edge("reflect", "out", "success"),
      dataEdge("memory", "comparisonRecommended", "plan-experiment", "recommendation", "boolean"),
      dataEdge("memory", "comparisonRecommended", "verify-experiment", "recommendation", "boolean"),
    ],
  };

  const efficientThroughput: Graph = {
    id: "budget-grind",
    name: "Efficient Throughput",
    builtin: true,
    preset: {
      intent: "throughput",
      summary: "Keeps routine work to one fast adaptive lane, adds bounded verification for harder items, and avoids side-by-side experiments.",
      recommendedFor: "Queues of small fixes, mechanical edits, tests, documentation, and other routine work where turn economy matters most.",
      cost: "low",
      latency: "fast",
      learning: "passive",
      stages: ["Profile", "Complexity branch", "Single-lane execution", "Bounded verify", "Sparse reflect"],
    },
    nodes: [
      node("profile", "task-profile", "Profile task", -600, -20),
      node("threshold", "literal", "Routine threshold", -600, 230, {
        literalType: "number",
        literalValue: 2,
      }),
      node("routine", "compare", "Routine task?", -300, 110, {
        comparison: { operator: "at-most" },
      }),
      node("in", "input", "Task", 0, -170),
      node("route", "branch", "Choose queue lane", 0, 80),
      node("quick", "adaptive", "Fast single-pass lane", -230, 330, {
        strategy: "throughput",
        maxParallel: 1,
        maxWaves: 1,
        independentReview: false,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 900,
      }),
      node("bounded", "adaptive", "Bounded verified lane", 230, 330, {
        strategy: "throughput",
        maxParallel: 1,
        maxWaves: 1,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 1800,
      }),
      node("reflect", "reflection", "Sparse evidence reflection", 0, 650, {
        reflection: { cadence: "when-due", everyObservations: 20, maxEntries: 3 },
      }),
      node("out", "output", "Result", 0, 840),
    ],
    edges: [
      edge("in", "route", "success"),
      edge("route", "quick", "success", "true"),
      edge("route", "bounded", "success", "false"),
      edge("quick", "reflect", "success"),
      edge("bounded", "reflect", "success"),
      edge("reflect", "out", "success"),
      dataEdge("profile", "complexity", "routine", "a", "number"),
      dataEdge("threshold", "value", "routine", "b", "number"),
      dataEdge("routine", "result", "route", "condition", "boolean"),
    ],
  };

  const providerResilience: Graph = {
    // Preserve the legacy id so scripts that selected the old Claude-specific
    // template keep working. The executable policy is now provider-neutral.
    id: "claude-down",
    name: "Provider Resilience",
    builtin: true,
    preset: {
      intent: "resilience",
      summary: "Uses live scheduler state, serial-safe execution, and per-stage replanning across every provider instead of assuming one vendor is the fallback.",
      recommendedFor: "Quota pressure, intermittent adapters, or long jobs that must keep moving as provider capacity changes.",
      cost: "moderate",
      latency: "adaptive",
      learning: "passive",
      stages: ["Profile parallel value", "Choose resilient lane", "Live provider replan", "Verify", "Consolidate recovery evidence"],
    },
    nodes: [
      node("profile", "task-profile", "Profile parallel value", -430, 20),
      node("in", "input", "Task", 0, -180),
      node("route", "branch", "Parallelism worth it?", 0, 70),
      node("diverse", "adaptive", "Provider-diverse resilient lane", -240, 330, {
        strategy: "balanced",
        maxParallel: 2,
        maxWaves: 3,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "auto", stage: "execute", maxCandidates: 2, minValue: 0.78, cooldownHours: 72 },
        timeoutSec: 2700,
      }),
      node("serial", "adaptive", "Serial resilient lane", 240, 330, {
        strategy: "balanced",
        maxParallel: 1,
        maxWaves: 3,
        independentReview: true,
        browserMode: "headless",
        modelExperiment: { mode: "never", stage: "execute" },
        timeoutSec: 2700,
      }),
      node("reflect", "reflection", "Consolidate recovery evidence", 0, 650, {
        reflection: { cadence: "when-due", everyObservations: 10, maxEntries: 4 },
      }),
      node("out", "output", "Result", 0, 840),
    ],
    edges: [
      edge("in", "route", "success"),
      edge("route", "diverse", "success", "true"),
      edge("route", "serial", "success", "false"),
      edge("diverse", "reflect", "success"),
      edge("serial", "reflect", "success"),
      edge("reflect", "out", "success"),
      dataEdge("profile", "parallelBeneficial", "route", "condition", "boolean"),
    ],
  };

  const direct: Graph = {
    id: "direct",
    name: "Direct Model",
    builtin: true,
    preset: {
      intent: "direct",
      summary: "Sends the task to exactly one configured model with no automatic routing, comparison, verification, or memory reflection.",
      recommendedFor: "Known-model experiments, quick conversations, and cases where you deliberately want full manual control.",
      cost: "minimal",
      latency: "fast",
      learning: "off",
      stages: ["Selected model", "Result"],
    },
    nodes: [
      node("in", "input", "Task", 0, 0),
      node("m", "model", "Selected model", 0, 150, {
        provider: "kimi",
        model: "kimi-code/k3-256k",
        role: "",
      }),
      node("out", "output", "Result", 0, 320),
    ],
    edges: [edge("in", "m", "success"), edge("m", "out", "success")],
  };

  const flowSteward: Graph = {
    id: "flow-steward",
    name: "Flow Steward",
    builtin: true,
    evolutionExempt: true,
    preset: {
      intent: "deliberation",
      summary: "Reviews one flow against revisions, outcomes, observations, and journal evidence; proposes the smallest justified repair for host admission.",
      recommendedFor: "Periodic or operator-triggered evidence-driven flow health reviews.",
      categories: ["flow-steward"],
      cost: "moderate",
      latency: "deliberate",
      learning: "intensive",
      stages: ["Profile flow work", "Rank stewards", "Draft proposals", "Judge minimal intervention", "Host admission"],
      stageNodeIds: [["profile"], ["proposal-fit", "proposal-limit"], ["proposals"], ["judge-fit", "judge"], ["out"]],
    },
    nodes: [
      node("in", "input", "Flow evidence work item", -620, -140),
      node("profile", "task-profile", "Classify flow-steward planning", -620, 80),
      node("proposal-fit", "model-fit", "Rank flow-steward planners", -620, 300, { modelFit: { scope: "both", stage: "plan", taskCategory: "flow-steward" } }),
      node("proposal-limit", "list-slice", "Take up to 3 steward lanes", -280, 300, { listSlice: { itemType: "model-candidate", start: 0, count: 3 } }),
      node("judge-fit", "model-fit", "Rank independent steward judge", -620, 560, { modelFit: { scope: "both", stage: "judge", taskCategory: "flow-steward" } }),
      node("proposals", "model-map", "Draft evidence-cited interventions", 40, 80, {
        runtime: "acp",
        permissionPolicy: "deny",
        browserMode: "off",
        mcpServers: { mode: "none", serverIds: [] },
        modelMap: { stage: "plan", maxCandidates: 3, maxParallel: 3, failurePolicy: "allow-partial" },
      }),
      node("judge", "synthesis-judge", "Choose the minimum justified intervention", 40, 430, {
        runtime: "acp",
        permissionPolicy: "deny",
        browserMode: "off",
        mcpServers: { mode: "none", serverIds: [] },
        synthesisJudge: {
          selection: "least-cost-qualified",
          rubric: "Prefer the smallest change justified by cited run/revision evidence. A healthy verdict is valid. Tune only posture-allowlisted knobs; repair structure only for a demonstrated routing defect; redesign only when repair cannot work. Preserve the exact required <flow-steward> envelope in the synthesis text.",
          instruction: "Compare the steward proposals, reject unsupported intervention, and synthesize exactly one fail-closed <flow-steward> envelope for host validation.",
          passThreshold: 0.78,
          unknownPolicy: "route-unknown",
          minConfidence: 0.3,
          minSuccessLow: 0.35,
          maxCandidates: 4,
        },
      }),
      node("out", "output", "Host-validated steward result", 40, 760),
      node("failed", "output", "Steward lanes unavailable", 380, 300),
    ],
    edges: [
      controlEdge("in", "proposals"),
      controlEdge("proposals", "judge", "complete"),
      controlEdge("proposals", "judge", "partial"),
      controlEdge("proposals", "failed", "failed"),
      controlEdge("judge", "out", "evaluated"),
      dataEdge("profile", "prompt", "proposals", "subject", "text"),
      dataEdge("proposal-fit", "candidates", "proposal-limit", "list", { kind: "list", item: "model-candidate" }),
      dataEdge("proposal-limit", "list", "proposals", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("proposals", "results", "judge", "subject", { kind: "list", item: "model-result" }),
      dataEdge("judge-fit", "snapshot", "judge", "modelFit", "model-fit"),
      dataEdge("judge-fit", "candidates", "judge", "candidates", { kind: "list", item: "model-candidate" }),
    ],
  };

  const flowDesigner: Graph = {
    id: "flow-designer",
    name: "Flow Designer",
    builtin: true,
    evolutionExempt: true,
    preset: {
      intent: "deliberation",
      summary: "Authors several complete flow candidates from a task, near-miss exemplars, provider capabilities, and the generated routing-language reference, then judges them before host compilation.",
      recommendedFor: "Tasks whose flow-fit evidence has no confident library match.",
      categories: ["flow-designer"],
      cost: "high",
      latency: "deliberate",
      learning: "intensive",
      stages: ["Profile design task", "Rank designers", "Author complete graphs", "Judge candidates", "Compile and save"],
      stageNodeIds: [["profile"], ["proposal-fit", "proposal-limit"], ["proposals"], ["judge-fit", "judge"], ["out"]],
    },
    nodes: [
      node("in", "input", "Task and flow-language work item", -620, -140),
      node("profile", "task-profile", "Classify flow design", -620, 80),
      node("proposal-fit", "model-fit", "Rank flow designers", -620, 300, { modelFit: { scope: "both", stage: "plan", taskCategory: "flow-designer" } }),
      node("proposal-limit", "list-slice", "Take up to 3 design lanes", -280, 300, { listSlice: { itemType: "model-candidate", start: 0, count: 3 } }),
      node("judge-fit", "model-fit", "Rank design judge", -620, 560, { modelFit: { scope: "both", stage: "judge", taskCategory: "flow-designer" } }),
      node("proposals", "model-map", "Author complete graph candidates", 40, 80, {
        runtime: "acp",
        permissionPolicy: "deny",
        browserMode: "off",
        mcpServers: { mode: "none", serverIds: [] },
        modelMap: { stage: "plan", maxCandidates: 3, maxParallel: 3, failurePolicy: "allow-partial" },
      }),
      node("judge", "synthesis-judge", "Select or merge the strongest graph", 40, 430, {
        runtime: "acp",
        permissionPolicy: "deny",
        browserMode: "off",
        mcpServers: { mode: "none", serverIds: [] },
        synthesisJudge: {
          selection: "least-cost-qualified",
          rubric: "Select or merge a complete routing graph that is minimal, bounded, provider-neutral, includes preset stages/stageNodeIds and 2–4 valid postures, and follows the supplied generated language reference. Preserve a complete <flow-design> envelope in the synthesis text.",
          instruction: "Compare complete graph candidates and return the strongest as exactly one <flow-design> envelope. Never invent provider/model/runtime/permission pins.",
          passThreshold: 0.8,
          unknownPolicy: "route-unknown",
          minConfidence: 0.3,
          minSuccessLow: 0.35,
          maxCandidates: 4,
        },
      }),
      node("out", "output", "Host-compiled project flow", 40, 760),
      node("failed", "output", "Designer lanes unavailable", 380, 300),
    ],
    edges: [
      controlEdge("in", "proposals"),
      controlEdge("proposals", "judge", "complete"),
      controlEdge("proposals", "judge", "partial"),
      controlEdge("proposals", "failed", "failed"),
      controlEdge("judge", "out", "evaluated"),
      dataEdge("profile", "prompt", "proposals", "subject", "text"),
      dataEdge("proposal-fit", "candidates", "proposal-limit", "list", { kind: "list", item: "model-candidate" }),
      dataEdge("proposal-limit", "list", "proposals", "candidates", { kind: "list", item: "model-candidate" }),
      dataEdge("proposals", "results", "judge", "subject", { kind: "list", item: "model-result" }),
      dataEdge("judge-fit", "snapshot", "judge", "modelFit", "model-fit"),
      dataEdge("judge-fit", "candidates", "judge", "candidates", { kind: "list", item: "model-candidate" }),
    ],
  };

  return [
    adaptiveWhiffletree,
    adaptiveLongHorizon,
    balancedDelivery,
    parallelDeliberation,
    maximumConfidence,
    efficientThroughput,
    providerResilience,
    direct,
    flowSteward,
    flowDesigner,
  ];
}

export const TEMPLATES: Graph[] = buildTemplates();
