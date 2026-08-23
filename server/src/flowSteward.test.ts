import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { classifyTask } from "./capabilities.js";
import {
  assessFlowDue,
  applyFlowProposal,
  buildFlowDesignerWorkItem,
  buildFlowStewardWorkItem,
  flowStewardAutomation,
  flowEvolutionView,
  parseStewardEnvelope,
  saveGraphRevision,
  scheduledFlowStewardDue,
  settleFlowEvolutionRun,
  validateMachineKnobPatches,
} from "./flowSteward.js";
import { automationSafetyProof } from "./automationPreparation.js";
import { prepareAutomationDefinition } from "./automationPreparation.js";
import { parseAutomationDefinitionInput } from "./automationCommands.js";
import { dispatchFreshAutomationOccurrence } from "./automationScheduler.js";
import { deleteGraph, installDurableStoreForTests } from "./store.js";
import { TEMPLATES } from "./templates.js";
import type { FlowRevision, Graph, ProjectRecord, RunOutcome, RunRecord } from "./types.js";

const DAY = 24 * 60 * 60 * 1_000;

function project(root: string, policy: ProjectRecord["flowEvolution"] = "tuned"): ProjectRecord {
  return {
    id: `flow-project-${randomUUID().slice(0, 8)}`,
    name: "Flow project",
    root,
    trust: "trusted",
    trustedAt: 1,
    flowEvolution: policy,
    flowStewardDueRuns: 5,
    flowStewardMaxAgeDays: 30,
    flowStewardCadenceHours: 24,
    isolation: "shared",
    color: "#6543dc",
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
}

function run(id: string, graph: Graph, outcome: RunOutcome, endedAt: number, prompt = "Refactor the TypeScript service"): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt,
    status: "ok",
    outcome,
    events: [],
    finalOutput: "done",
    totalUsage: { inputTokens: 1, outputTokens: 1 },
    startedAt: endedAt - 10,
    endedAt,
  };
}

function revision(graph: Graph, at: number): FlowRevision {
  return {
    revisionId: `flowrev_${randomUUID()}`,
    graphId: graph.id,
    scope: "global",
    authoredBy: { kind: "operator" },
    patchSummary: "baseline",
    graphSha256: "a".repeat(64),
    graph,
    createdAt: at,
  };
}

function evolutionRun(id: string, graph: Graph, prompt: string, finalOutput: string): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt,
    status: "ok",
    events: [],
    finalOutput,
    totalUsage: { inputTokens: 10, outputTokens: 10 },
    startedAt: 1,
    endedAt: 2,
  };
}

test("revision ledger records operator/steward provenance and protects builtins", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-ledger-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const graphId = `flow-ledger-${randomUUID()}`;
  try {
    const base = { ...structuredClone(TEMPLATES.find((item) => item.id === "direct")!), id: graphId, name: "Ledger flow", builtin: false };
    saveGraphRevision({ graph: base, authoredBy: { kind: "operator" }, reason: "initial authoring", at: 100 });
    saveGraphRevision({ graph: { ...base, name: "Ledger flow tuned" }, authoredBy: { kind: "steward", taskId: "steward-task" }, reason: "six delivery outcomes", at: 200 });
    const records = store.listFlowRevisions(graphId, 20).reverse();
    assert.deepEqual(records.map((item) => item.authoredBy), [{ kind: "operator" }, { kind: "steward", taskId: "steward-task" }]);
    assert.equal(records[1]?.reason, "six delivery outcomes");
    assert.throws(() => saveGraphRevision({ graph: TEMPLATES.find((item) => item.id === "direct")!, authoredBy: { kind: "operator" } }), /builtin.*immutable/i);
  } finally {
    deleteGraph(graphId);
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("steward due detection covers run count, delivery regression, max age, and predating evidence", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-due-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const countGraph = TEMPLATES.find((item) => item.id === "balanced-production")!;
    store.appendFlowRevision(revision(countGraph, 1_000));
    for (let index = 0; index < 5; index += 1) store.saveRun(run(`count-${index}`, countGraph, "delivered", 1_100 + index));
    assert.match(assessFlowDue({ graphId: countGraph.id, dueRuns: 5, maxAgeDays: 365, at: 2_000 }).reasons.join(" "), /threshold 5/);

    const regressionGraph = TEMPLATES.find((item) => item.id === "max-quality")!;
    for (let index = 0; index < 4; index += 1) store.saveRun(run(`before-${index}`, regressionGraph, "delivered", 900 + index));
    store.appendFlowRevision(revision(regressionGraph, 1_000));
    store.saveRun(run("after-regression", regressionGraph, "needs_operator", 1_100));
    store.saveRun(run("after-regression-2", regressionGraph, "needs_operator", 1_101));
    store.saveRun(run("after-regression-3", regressionGraph, "needs_operator", 1_102));
    const regression = assessFlowDue({ graphId: regressionGraph.id, dueRuns: 99, maxAgeDays: 365, at: 2_000 });
    assert.ok(regression.deliveredRateDrop >= 0.2);
    assert.match(regression.reasons.join(" "), /delivered rate dropped/);
    assert.deepEqual(flowEvolutionView(regressionGraph.id).revisions[0]?.subsequent, {
      runs: 3,
      deliveredRate: 0,
      beforeRuns: 3,
      beforeDeliveredRate: 1,
    });

    const agedGraph = TEMPLATES.find((item) => item.id === "parallel-deliberation")!;
    store.appendFlowRevision(revision(agedGraph, 1_000));
    store.saveRun(run("aged-new-evidence", agedGraph, "delivered", 1_100));
    assert.match(assessFlowDue({ graphId: agedGraph.id, dueRuns: 99, maxAgeDays: 30, at: 31 * DAY }).reasons.join(" "), /older than 30 days/);

    const currentGraph = TEMPLATES.find((item) => item.id === "claude-down")!;
    store.saveRun(run("old-only", currentGraph, "delivered", 900));
    store.appendFlowRevision(revision(currentGraph, 1_000));
    assert.equal(assessFlowDue({ graphId: currentGraph.id, dueRuns: 5, maxAgeDays: 1, at: 31 * DAY }).due, false);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("steward admission fails closed and tuned policy applies only admitted knobs", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-admission-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const graphId = `flow-admission-${randomUUID()}`;
  try {
    const owner = project(directory, "tuned");
    store.saveProject(owner);
    const graph: Graph = { ...structuredClone(TEMPLATES.find((item) => item.id === "direct")!), id: graphId, name: "Admission flow", builtin: false, projectId: owner.id };
    saveGraphRevision({ graph, authoredBy: { kind: "operator" }, at: 100 });
    assert.match(validateMachineKnobPatches(graph, [{ nodeId: "m", config: { permissionPolicy: "allow" } }]).diagnostics.join(" "), /outside the posture allowlist/);
    assert.equal(parseStewardEnvelope("not json").envelope, undefined);

    const prompt = buildFlowStewardWorkItem({ graphId, projectId: owner.id, manual: true });
    assert.equal(classifyTask(prompt).primaryCategory, "flow-steward");
    const structural = structuredClone(graph);
    structural.nodes.find((node) => node.id === "out")!.position.x += 10;
    const finalOutput = `<flow-steward>${JSON.stringify({
      verdict: "repair",
      knobPatches: [{ nodeId: "m", config: { timeoutSec: 240 } }],
      structuralGraph: structural,
      rationale: "Five advisory outcomes justify a longer bounded lane; keep the routing repair operator-visible.",
      evidenceCited: ["5 outcome-bearing runs", "flowrev baseline"],
    })}</flow-steward>`;
    const settlement = settleFlowEvolutionRun(evolutionRun("steward-tuned", TEMPLATES.find((item) => item.id === "flow-steward")!, prompt, finalOutput));
    assert.equal(settlement?.outcome, "delivered");
    assert.equal(settlement?.revisionIds.length, 1);
    assert.equal(settlement?.proposalIds.length, 1);
    const applied = store.listFlowRevisions(graphId, 1)[0]!;
    assert.equal(applied.authoredBy.kind, "steward");
    assert.equal(applied.graph.nodes.find((node) => node.id === "m")?.config.timeoutSec, 240);
    const proposal = store.getFlowProposal(settlement!.proposalIds[0]!)!;
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.kind, "structural");

    const forbiddenPrompt = buildFlowStewardWorkItem({ graphId, projectId: owner.id, manual: true });
    const forbidden = structuredClone(applied.graph);
    assert.equal(forbidden.nodes.find((node) => node.id === "m")!.config.runtime, "acp");
    Object.assign(forbidden.nodes.find((node) => node.id === "m")!.config, {
      permissionPolicy: "allow",
      provider: "codex",
      model: "gpt-5.6-codex",
      runtime: "legacy",
    } as const);
    const rejected = settleFlowEvolutionRun(evolutionRun("steward-rejected", TEMPLATES.find((item) => item.id === "flow-steward")!, forbiddenPrompt, `<flow-steward>${JSON.stringify({ verdict: "repair", knobPatches: [], structuralGraph: forbidden, rationale: "unsafe", evidenceCited: ["claim"] })}</flow-steward>`));
    assert.equal(rejected?.outcome, "needs_operator");
    const forbiddenDiagnostics = store.getFlowProposal(rejected!.proposalIds[0]!)?.diagnostics?.join(" ") ?? "";
    for (const field of ["permissionPolicy", "provider", "model", "runtime"]) assert.match(forbiddenDiagnostics, new RegExp(`forbidden ${field}`));

    saveGraphRevision({ graph: { ...applied.graph, name: "Operator changed while proposal waited" }, authoredBy: { kind: "operator" }, at: 300 });
    assert.throws(() => applyFlowProposal(proposal.proposalId, 400), /stale/i);
  } finally {
    deleteGraph(graphId);
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("autonomous steward copies and structurally evolves a builtin while manual proposals protect their write target", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-autonomous-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  let copyId = "";
  try {
    const owner = project(directory, "autonomous");
    store.saveProject(owner);
    const builtin = TEMPLATES.find((item) => item.id === "direct")!;
    const prompt = buildFlowStewardWorkItem({ graphId: builtin.id, projectId: owner.id, manual: true });
    const result = settleFlowEvolutionRun(evolutionRun("steward-copy", TEMPLATES.find((item) => item.id === "flow-steward")!, prompt, `<flow-steward>${JSON.stringify({ verdict: "tune", knobPatches: [{ nodeId: "m", config: { timeoutSec: 120 } }], structuralGraph: null, rationale: "bounded timeout tuning", evidenceCited: ["five runs"] })}</flow-steward>`));
    assert.equal(result?.outcome, "delivered");
    const saved = store.getFlowRevision(result!.revisionIds[0]!)!;
    copyId = saved.graph.id;
    assert.notEqual(copyId, builtin.id);
    assert.equal(saved.graph.projectId, owner.id);
    assert.equal(saved.graph.sourceGraphId, builtin.id);
    assert.equal(builtin.nodes.find((node) => node.id === "m")?.config.timeoutSec, undefined);

    const structuralPrompt = buildFlowStewardWorkItem({ graphId: copyId, projectId: owner.id, manual: true });
    const structural = structuredClone(saved.graph);
    structural.nodes.find((node) => node.id === "out")!.position.x += 80;
    const structuralResult = settleFlowEvolutionRun(evolutionRun("steward-structural", TEMPLATES.find((item) => item.id === "flow-steward")!, structuralPrompt, `<flow-steward>${JSON.stringify({ verdict: "repair", knobPatches: [], structuralGraph: structural, rationale: "Move the delivery stage to make the repaired route legible.", evidenceCited: ["compiled custom copy"] })}</flow-steward>`));
    assert.equal(structuralResult?.outcome, "delivered");
    assert.equal(structuralResult?.proposalIds.length, 0);
    assert.equal(store.getFlowRevision(structuralResult!.revisionIds[0]!)?.graph.nodes.find((node) => node.id === "out")?.position.x, structural.nodes.find((node) => node.id === "out")?.position.x);

    store.saveProject({ ...owner, flowEvolution: "manual", updatedAt: 20 });
    const manualPrompt = buildFlowStewardWorkItem({ graphId: builtin.id, projectId: owner.id, manual: true });
    const manualResult = settleFlowEvolutionRun(evolutionRun("steward-manual-target", TEMPLATES.find((item) => item.id === "flow-steward")!, manualPrompt, `<flow-steward>${JSON.stringify({ verdict: "tune", knobPatches: [{ nodeId: "m", config: { timeoutSec: 180 } }], structuralGraph: null, rationale: "Hold this bounded change for operator review.", evidenceCited: ["manual policy"] })}</flow-steward>`));
    assert.equal(manualResult?.revisionIds.length, 0);
    const manualProposal = store.getFlowProposal(manualResult!.proposalIds[0]!)!;
    assert.equal(manualProposal.status, "pending");
    const currentCopy = store.getFlowRevision(structuralResult!.revisionIds[0]!)!.graph;
    saveGraphRevision({ graph: { ...currentCopy, name: `${currentCopy.name} independently changed` }, authoredBy: { kind: "operator" }, at: Date.now() + 1 });
    assert.throws(() => applyFlowProposal(manualProposal.proposalId, Date.now() + 2), /write target changed/i);

    const cadence = flowStewardAutomation({ graphId: copyId, projectId: owner.id, timezone: "UTC" });
    assert.equal(cadence.definition.target.kind, "fresh_task");
    assert.equal(cadence.definition.unattendedPolicy?.approvalPolicy, "deny");
    assert.deepEqual(automationSafetyProof(TEMPLATES.find((item) => item.id === "flow-steward")!).forbiddenCapabilities, []);
    const automationCommandId = randomUUID();
    const prepared = prepareAutomationDefinition({
      automationId: cadence.automationId,
      commandId: automationCommandId,
      parsed: parseAutomationDefinitionInput(cadence.definition, 10),
      at: 10,
    });
    assert.equal(prepared.snapshot.freshTask?.graph.id, "flow-steward");
    assert.deepEqual(prepared.snapshot.freshTask?.safetyProof.forbiddenCapabilities, []);
    const scheduledPrompt = cadence.definition.target.kind === "fresh_task" ? cadence.definition.target.prompt : "";
    assert.equal(scheduledFlowStewardDue(scheduledPrompt, Date.now()), false);
    store.executeAutomationCommand({
      envelope: {
        protocol: "spaghedag.automation-commands",
        version: 1,
        commandId: automationCommandId,
        automationId: cadence.automationId,
        expectedRevision: 0,
        actor: "flow-steward-test",
        intent: { type: "automation.create", definition: cadence.definition },
      },
      prepared,
      at: 10,
    });
    const scheduledFor = prepared.nextFireAt!;
    const fence = store.acquireAutomationSchedulerLock("flow-steward-test", 60_000, scheduledFor - 1)!;
    store.materializeAutomationSlots({
      fence,
      automationId: cadence.automationId,
      expectedDefinitionRevision: 1,
      expectedNextFireAt: scheduledFor,
      scheduledFor: [scheduledFor],
      nextFireAt: scheduledFor + DAY,
      at: scheduledFor,
    });
    const claim = store.claimNextAutomationOccurrence(fence, 60_000, scheduledFor)!;
    const skipped = dispatchFreshAutomationOccurrence(claim, fence, scheduledFor);
    assert.ok("occurrenceId" in skipped);
    assert.equal("occurrenceId" in skipped ? skipped.status : undefined, "skipped");
    assert.equal(store.listAutomationEvents(cadence.automationId, 0, 100).at(-1)?.notification, true);
    const notDue = settleFlowEvolutionRun(evolutionRun("steward-not-due", TEMPLATES.find((item) => item.id === "flow-steward")!, scheduledPrompt, "malformed output is ignored when no evidence threshold is due"));
    assert.equal(notDue?.outcome, "delivered");
    assert.deepEqual(notDue?.revisionIds, []);
    assert.match(notDue?.message ?? "", /no post-revision evidence threshold due/i);
  } finally {
    if (copyId) deleteGraph(copyId);
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("designer saves only compiling posture-bearing candidates and rejects zero-candidate output", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-designer-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  let designedId = "";
  try {
    const owner = project(directory, "tuned");
    store.saveProject(owner);
    const designed: Graph = {
      id: "prompt-designed-flow",
      name: "Prompt-designed delivery",
      preset: {
        intent: "balanced",
        summary: "A bounded adaptive lane for the requested project work.",
        recommendedFor: "Feature delivery in this project.",
        categories: ["feature-implementation"],
        cost: "moderate",
        latency: "moderate",
        learning: "selective",
        stages: ["Execute", "Result"],
        stageNodeIds: [["work"], ["out"]],
      },
      postures: [
        { id: "lean", label: "Lean", patches: [{ nodeId: "work", config: { maxWaves: 1 } }] },
        { id: "deep", label: "Deep", patches: [{ nodeId: "work", config: { maxWaves: 3 } }] },
      ],
      nodes: [
        { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
        { id: "work", type: "adaptive", label: "Adaptive work", config: { strategy: "balanced", maxParallel: 2, maxWaves: 2, independentReview: true }, position: { x: 0, y: 180 } },
        { id: "out", type: "output", label: "Result", config: {}, position: { x: 0, y: 380 } },
      ],
      edges: [
        { id: "in-work", from: "in", to: "work", kind: "success" },
        { id: "work-out", from: "work", to: "out", kind: "success" },
      ],
    };
    const prompt = buildFlowDesignerWorkItem({
      task: "Implement a project feature",
      projectId: owner.id,
      mcpServers: [{ serverId: "mcp-project-docs", name: "Project docs", scope: "project", enabled: true, transport: "stdio", readiness: "ready" }],
    });
    assert.equal(classifyTask(prompt).primaryCategory, "flow-designer");
    assert.match(prompt, /mcp-project-docs/);
    const invalid = structuredClone(designed);
    invalid.id = "broken-alternative";
    invalid.edges = [{ id: "broken", from: "missing-node", to: "out", kind: "success" }];
    const uncategorized = structuredClone(designed);
    uncategorized.id = "uncategorized-alternative";
    uncategorized.preset!.categories = [];
    const acceptedRun = evolutionRun("designer-ok", TEMPLATES.find((item) => item.id === "flow-designer")!, prompt, `<flow-design>${JSON.stringify({ graph: designed, rationale: "A small adaptive flow fits the requested delivery work." })}</flow-design>`);
    acceptedRun.events.push({
      type: "routing-value",
      nodeId: "proposals",
      port: "results",
      dataType: "any",
      value: { items: [
        { value: { output: `<flow-design>${JSON.stringify({ graph: invalid, rationale: "A broken alternative." })}</flow-design>` } },
        { value: { output: `<flow-design>${JSON.stringify({ graph: uncategorized, rationale: "An uncategorized alternative." })}</flow-design>` } },
      ] },
      ts: 2,
    });
    const accepted = settleFlowEvolutionRun(acceptedRun);
    assert.equal(accepted?.outcome, "delivered");
    const revisionRecord = store.getFlowRevision(accepted!.revisionIds[0]!)!;
    designedId = revisionRecord.graph.id;
    assert.equal(revisionRecord.authoredBy.kind, "designer");
    assert.equal(revisionRecord.graph.evolutionStatus, "draft");
    assert.equal(revisionRecord.graph.postures?.length, 2);
    assert.ok(accepted?.proposalIds.some((id) => store.getFlowProposal(id)?.status === "rejected"), "every rejected alternative is compile-gated and recorded");
    assert.ok(accepted?.proposalIds.some((id) => store.getFlowProposal(id)?.diagnostics?.some((item) => /category tag/.test(item))));

    const emptyPrompt = buildFlowDesignerWorkItem({ task: "Design another project flow", projectId: owner.id });
    const rejected = settleFlowEvolutionRun(evolutionRun("designer-empty", TEMPLATES.find((item) => item.id === "flow-designer")!, emptyPrompt, "No complete JSON candidate."));
    assert.equal(rejected?.outcome, "needs_operator");
    assert.equal(rejected?.revisionIds.length, 0);
    assert.match(store.getFlowProposal(rejected!.proposalIds[0]!)?.diagnostics?.join(" ") ?? "", /zero graphs saved/);
  } finally {
    if (designedId) deleteGraph(designedId);
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("steward parser rejects uncited and semantically contradictory envelopes", () => {
  const uncited = parseStewardEnvelope(`<flow-steward>${JSON.stringify({ verdict: "healthy", knobPatches: [], structuralGraph: null, rationale: "Looks good.", evidenceCited: [] })}</flow-steward>`);
  assert.equal(uncited.envelope, undefined);
  assert.match(uncited.diagnostics.join(" "), /evidenceCited/);
  const contradictory = parseStewardEnvelope(`<flow-steward>${JSON.stringify({ verdict: "healthy", knobPatches: [{ nodeId: "m", config: { timeoutSec: 60 } }], structuralGraph: null, rationale: "Change despite health.", evidenceCited: ["one run"] })}</flow-steward>`);
  assert.equal(contradictory.envelope, undefined);
  assert.match(contradictory.diagnostics.join(" "), /healthy.*cannot carry/i);
  const validBody = JSON.stringify({ verdict: "healthy", knobPatches: [], structuralGraph: null, rationale: "No change is justified.", evidenceCited: ["five delivered runs"] });
  assert.equal(parseStewardEnvelope(`preface\n<flow-steward>${validBody}</flow-steward>`).envelope, undefined);
  assert.equal(parseStewardEnvelope(`<flow-steward>${validBody}</flow-steward>\n<flow-steward>${validBody}</flow-steward>`).envelope, undefined);
});
