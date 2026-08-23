import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  getAgentProfileCatalog,
  getAgentProfileDetail,
  getAgentProfileRevision,
  getRunAgentProfiles,
} from "../src/api";
import {
  AGENT_PROFILE_LIMITS,
  agentProfileNodeIssues,
  agentProfileReference,
  agentProfileRevisionKey,
  configureAgentProfileLaneNode,
  controlReachableNodeIds,
  frozenProfileForBinding,
  mountedAgentProfileNodes,
  parseAgentProfileCatalog,
  parseAgentProfileDefinition,
  parseAgentProfileLifecycleEvent,
  parseAgentProfileRegistryCommandResult,
  parseAgentProfileRevisionResource,
  parseTaskAgentProfileCatalog,
  resolveAgentProfileRevision,
} from "../src/agentProfiles";
import {
  assertAgentProfileRegistryReceiptMatchesEnvelope,
  createAgentProfileRegistryCommandEnvelope,
} from "../src/agentProfileCommands";
import { Inspector } from "../src/components/Inspector";
import { AgentProfileLifecycleCard, TaskAgentProfilePanel } from "../src/components/TaskAgentProfilePanel";
import { RuntimeNodeInspector } from "../src/components/RuntimeNodeInspector";
import { makeNode, toFlowNode } from "../src/graph";
import { deriveRuntimeGraphProjection } from "../src/runtimeGraph";
import { validateRoutingGraph } from "../src/routingLanguage";
import type {
  AgentProfileCapabilities,
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileNodeBinding,
  AgentProfileRevisionRecord,
  AgentProfileRevisionResource,
  AgentProfileRegistryCommandResult,
  Graph,
  GraphNode,
  TaskAgentProfileCatalogView,
  WsEvent,
} from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const profileId = `agent_${"a".repeat(64)}`;
const revisionOneId = `apr_${"1".repeat(64)}`;
const revisionTwoId = `apr_${"2".repeat(64)}`;
const definitionOneDigest = "b".repeat(64);
const definitionTwoDigest = "c".repeat(64);
const catalogDigest = "d".repeat(64);
const taskDigest = "e".repeat(64);
const turnId = "123e4567-e89b-42d3-a456-426614174000";
const commandId = "123e4567-e89b-42d3-a456-426614174010";

const capabilities: AgentProfileCapabilities = {
  execution: "graph_mounted_model_review_v1",
  mountedNodeTypes: ["model", "review"],
  contextIsolation: "existing_node_session",
  resultHandoff: "typed_graph_edge",
  promptDelivery: "ordered_prompt_prefix_v1",
  modelSelection: "inherit_or_adapter_confirmed_exact",
  toolAuthority: "requirements_only_no_expansion",
  automation: "unsupported",
  childTasks: false,
  background: false,
  nesting: false,
  hotReload: false,
};

function revision(
  revisionId: string,
  definitionDigest: string,
  instructions: string,
  provider: "glm" | "kimi-api" = "glm",
): AgentProfileRevisionRecord {
  return {
    profileId,
    revisionId,
    definitionDigest,
    parserVersion: "spaghedag.agent-profile/1",
    definition: {
      name: revisionId === revisionOneId ? "Historical reviewer <safe>" : "Current reviewer",
      description: "A fully inspectable reusable review role.",
      instructions,
      modelPolicy: { mode: "exact", provider, model: provider === "glm" ? "glm-5.3" : "kimi-k2", effort: "high" },
      requiredExtensionIds: [],
      requiredMcpServerIds: [],
    },
    source: { type: "native", scope: "user" },
    translatedFields: ["name", "description", "instructions", "modelPolicy"],
    untranslatedFields: [],
    diagnostics: [],
    availability: "available",
    createdAt: revisionId === revisionOneId ? 1_787_300_000_000 : 1_787_300_001_000,
  };
}

const historicalRevision = revision(revisionOneId, definitionOneDigest, "Inspect the exact old behavior; render <script> as text.");
const currentRevision = revision(revisionTwoId, definitionTwoDigest, "Inspect using the current behavior.");

function entry(overrides: Partial<AgentProfileCatalogEntry> = {}): AgentProfileCatalogEntry {
  return {
    profileId,
    scope: "user",
    currentRevisionId: currentRevision.revisionId,
    enabled: true,
    mutable: true,
    sourceType: "native",
    revision: currentRevision,
    createdAt: 1_787_300_000_000,
    updatedAt: 1_787_300_001_000,
    ...overrides,
  };
}

function catalog(entries: AgentProfileCatalogEntry[] = [entry()]): AgentProfileCatalog {
  return {
    protocol: "spaghedag.agent-profiles",
    version: 1,
    frozen: false,
    revision: 4,
    pluginCatalogDigest: "f".repeat(64),
    capturedAt: 1_787_300_002_000,
    digest: catalogDigest,
    entries,
    enabledProfileIds: entries.filter((item) => item.enabled).map((item) => item.profileId),
    capabilities,
    limits: { ...AGENT_PROFILE_LIMITS },
  };
}

function reference(record: AgentProfileRevisionRecord) {
  return { profileId: record.profileId, revisionId: record.revisionId, definitionDigest: record.definitionDigest };
}

function binding(nodeId: string, record: AgentProfileRevisionRecord, seed: string): AgentProfileNodeBinding {
  return {
    nodeId,
    profile: reference(record),
    bindingDigest: seed.repeat(64),
    instructionSha256: seed.repeat(64),
    instructionBytes: new TextEncoder().encode(record.definition.instructions).byteLength,
    promptDelivery: "ordered_prompt_prefix_v1",
    modelPolicy: record.definition.modelPolicy,
    requiredExtensionIds: record.definition.requiredExtensionIds,
    requiredMcpServerIds: record.definition.requiredMcpServerIds,
    requirementEnforcement: "verified_subset",
    contextMode: "node_session",
  };
}

function frozenTask(): TaskAgentProfileCatalogView {
  return {
    protocol: "spaghedag.task-agent-profiles",
    version: 1,
    frozen: true,
    taskId: "task/profiles",
    capturedAt: 1_787_300_003_000,
    sourceCatalogDigest: catalogDigest,
    digest: taskDigest,
    profiles: [historicalRevision, currentRevision],
    bindings: [binding("old-lane", historicalRevision, "1"), binding("new-lane", currentRevision, "2")],
    capabilities,
    limits: { ...AGENT_PROFILE_LIMITS },
  };
}

function graphNode(id: string, record: AgentProfileRevisionRecord, type: "model" | "review" = "model"): GraphNode {
  return {
    id,
    type,
    label: id,
    config: {
      provider: record.definition.modelPolicy.mode === "exact" ? record.definition.modelPolicy.provider : undefined,
      model: record.definition.modelPolicy.mode === "exact" ? record.definition.modelPolicy.model : undefined,
      effort: record.definition.modelPolicy.mode === "exact" ? record.definition.modelPolicy.effort : undefined,
      runtime: "acp",
      permissionPolicy: "ask",
      browserMode: "off",
      workspaceIsolation: "shared",
      agentProfile: reference(record),
    },
    position: { x: 0, y: 100 },
  };
}

function lifecycleEvents(): Array<Extract<WsEvent, { type: "agent-profile-bound" | "agent-lane-result" }>> {
  return [{
    type: "agent-profile-bound",
    laneActivationId: "lane-activation-1",
    nodeId: "old-lane",
    turnId,
    profileId,
    profileRevisionId: revisionOneId,
    definitionDigest: definitionOneDigest,
    agentProfileDigest: taskDigest,
    bindingDigest: "1".repeat(64),
    instructionSha256: "1".repeat(64),
    instructionBytes: 54,
    deliveryDigest: "3".repeat(64),
    delegatedInputSha256: "4".repeat(64),
    delegatedInputBytes: 20,
    effectivePromptSha256: "5".repeat(64),
    effectivePromptBytes: 76,
    contextMode: "fresh",
    provider: "glm",
    model: "glm-5.3",
    effort: "high",
    runtime: "acp",
    session: { kind: "acp", logicalSessionId: "logical-session-1", nativeSessionId: "native-session-1", generation: 0 },
    hostContextDigest: "6".repeat(64),
    workspaceDigest: "7".repeat(64),
    requiredExtensionIds: [],
    requiredMcpServerIds: [],
    requirementEnforcement: "verified_subset",
    ambientRuntimeControl: "controlled",
    phase: "prepared",
    ts: 1_787_300_004_000,
  }, {
    type: "agent-lane-result",
    laneActivationId: "lane-activation-1",
    nodeId: "old-lane",
    turnId,
    profileId,
    profileRevisionId: revisionOneId,
    bindingDigest: "1".repeat(64),
    provider: "glm",
    model: "glm-5.3",
    effort: "high",
    status: "ok",
    outputSha256: "8".repeat(64),
    outputBytes: 42,
    handoffSha256: "9".repeat(64),
    handoffBytes: 48,
    route: "success",
    edgeIds: ["edge-out"],
    usage: { inputTokens: 100, outputTokens: 25 },
    usageKnown: { inputTokens: true, outputTokens: false },
    verificationStatus: "execution_completed_unverified",
    durationMs: 2_500,
    ts: 1_787_300_006_500,
  }];
}

test("agent profile definitions and resources fail closed at the server byte and truth boundaries", () => {
  const exact = {
    name: "Boundary profile",
    description: "Nonblank description",
    instructions: "Nonblank instructions",
    modelPolicy: { mode: "exact", provider: "glm", model: "m".repeat(256), effort: "e".repeat(64) },
    requiredExtensionIds: [],
    requiredMcpServerIds: [],
  };
  assert.equal(parseAgentProfileDefinition(exact).modelPolicy.mode, "exact");
  assert.throws(() => parseAgentProfileDefinition({ ...exact, description: " \n " }), /description cannot be empty/);
  assert.throws(() => parseAgentProfileDefinition({ ...exact, instructions: " \t " }), /instructions cannot be empty/);
  assert.throws(() => parseAgentProfileDefinition({ ...exact, modelPolicy: { ...exact.modelPolicy, model: "m".repeat(257) } }), /256 bytes/);
  assert.throws(() => parseAgentProfileDefinition({ ...exact, modelPolicy: { ...exact.modelPolicy, effort: "e".repeat(65) } }), /64 bytes/);
  assert.throws(() => parseAgentProfileDefinition({ ...exact, instructions: "unsafe\u202econtrol" }), /unsafe control/);

  const retained = parseAgentProfileRevisionResource({
    protocol: "spaghedag.agent-profile-revision", version: 1, catalogDigest,
    installed: false, current: false, revision: historicalRevision,
  }, profileId, revisionOneId);
  assert.equal(retained.installed, false);
  assert.equal(retained.revision.definition.instructions, historicalRevision.definition.instructions);
  assert.throws(() => parseAgentProfileRevisionResource({ ...retained, current: true }, profileId, revisionOneId), /cannot be current/);
  assert.throws(() => parseAgentProfileCatalog({ ...catalog(), unexpected: true }), /unsupported field unexpected/);
});

test("applied command receipts advance exactly once and bind every persisted intent to its exact result", () => {
  const createIntent = {
    type: "agent-profile.create" as const,
    scope: "user" as const,
    enabled: true,
    definition: currentRevision.definition,
  };
  const createEnvelope = createAgentProfileRegistryCommandEnvelope({ commandId, expectedRevision: 7, actor: "operator:web:test", intent: createIntent });
  const createReceipt: AgentProfileRegistryCommandResult = {
    protocol: "spaghedag.agent-profile-command-results", version: 1,
    commandId, intentType: createIntent.type, status: "applied", replayed: false,
    revisionBefore: 7, revisionAfter: 8, result: { entry: entry() },
  };
  const parsed = parseAgentProfileRegistryCommandResult(createReceipt, commandId, createIntent.type);
  assert.doesNotThrow(() => assertAgentProfileRegistryReceiptMatchesEnvelope(createEnvelope, parsed));
  assert.throws(() => parseAgentProfileRegistryCommandResult({ ...createReceipt, revisionAfter: 7 }, commandId, createIntent.type), /status evidence is inconsistent/);
  assert.throws(() => parseAgentProfileRegistryCommandResult({ ...createReceipt, revisionAfter: 9 }, commandId, createIntent.type), /status evidence is inconsistent/);
  assert.throws(() => parseAgentProfileRegistryCommandResult({ ...createReceipt, result: { deletedProfileId: profileId } }, commandId, createIntent.type), /target shape disagrees/);
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(createEnvelope, { ...createReceipt, revisionBefore: 6, revisionAfter: 7 }), /persisted registry revision/);
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(createEnvelope, { ...createReceipt, result: { entry: entry({ enabled: false }) } }), /definition, scope, or enabled state/);
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(createEnvelope, { ...createReceipt, result: { entry: entry({ revision: historicalRevision, currentRevisionId: historicalRevision.revisionId }) } }), /definition, scope, or enabled state/);

  const updateIntent = { type: "agent-profile.update" as const, profileId, expectedProfileRevisionId: revisionOneId, definition: currentRevision.definition };
  const updateEnvelope = createAgentProfileRegistryCommandEnvelope({ commandId, expectedRevision: 7, actor: "operator:web:test", intent: updateIntent });
  const updateReceipt = { ...createReceipt, intentType: updateIntent.type };
  assert.doesNotThrow(() => assertAgentProfileRegistryReceiptMatchesEnvelope(updateEnvelope, updateReceipt));
  const otherProfileId = `agent_${"9".repeat(64)}`;
  const otherRevision = { ...currentRevision, profileId: otherProfileId };
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(updateEnvelope, { ...updateReceipt, result: { entry: entry({ profileId: otherProfileId, revision: otherRevision }) } }), /different profile/);
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(updateEnvelope, { ...updateReceipt, result: { entry: entry({ revision: historicalRevision, currentRevisionId: historicalRevision.revisionId }) } }), /persisted definition/);

  const enableIntent = { type: "agent-profile.set-enabled" as const, profileId, expectedProfileRevisionId: revisionTwoId, enabled: false };
  const enableEnvelope = createAgentProfileRegistryCommandEnvelope({ commandId, expectedRevision: 7, actor: "operator:web:test", intent: enableIntent });
  const enableReceipt = { ...createReceipt, intentType: enableIntent.type, result: { entry: entry({ enabled: false }) } };
  assert.doesNotThrow(() => assertAgentProfileRegistryReceiptMatchesEnvelope(enableEnvelope, enableReceipt));
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(enableEnvelope, { ...enableReceipt, result: { entry: entry({ enabled: true }) } }), /persisted revision or state/);
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(enableEnvelope, { ...enableReceipt, result: { entry: entry({ enabled: false, currentRevisionId: revisionOneId }) } }), /persisted revision or state/);

  const deleteIntent = { type: "agent-profile.delete" as const, profileId, expectedProfileRevisionId: revisionTwoId };
  const deleteEnvelope = createAgentProfileRegistryCommandEnvelope({ commandId, expectedRevision: 7, actor: "operator:web:test", intent: deleteIntent });
  const deleteReceipt: AgentProfileRegistryCommandResult = { ...createReceipt, intentType: deleteIntent.type, result: { deletedProfileId: profileId } };
  assert.doesNotThrow(() => assertAgentProfileRegistryReceiptMatchesEnvelope(deleteEnvelope, deleteReceipt));
  assert.throws(() => assertAgentProfileRegistryReceiptMatchesEnvelope(deleteEnvelope, { ...deleteReceipt, result: { deletedProfileId: otherProfileId } }), /different profile/);
  assert.throws(() => parseAgentProfileRegistryCommandResult({ ...deleteReceipt, result: { entry: entry() } }, commandId, deleteIntent.type), /target shape disagrees/);
});

test("frozen snapshots key one logical profile by exact revision and resolve every binding independently", () => {
  const parsed = parseTaskAgentProfileCatalog(frozenTask(), "task/profiles");
  assert.equal(parsed.frozen, true);
  assert.equal(parsed.profiles.length, 2);
  assert.equal(frozenProfileForBinding(parsed, "old-lane")?.profile.revisionId, revisionOneId);
  assert.equal(frozenProfileForBinding(parsed, "new-lane")?.profile.revisionId, revisionTwoId);
  const malformed = structuredClone(frozenTask()) as Extract<TaskAgentProfileCatalogView, { frozen: true }>;
  malformed.profiles[1] = structuredClone(historicalRevision);
  assert.throws(() => parseTaskAgentProfileCatalog(malformed, "task/profiles"), /duplicate values/);
});

test("control reachability alone mounts profiles; historical pins stay admissible until live eligibility is lost", () => {
  const oldLane = graphNode("old-lane", historicalRevision);
  const dataOnly = graphNode("data-only", currentRevision, "review");
  const disconnected = graphNode("draft", currentRevision);
  const graph: Graph = {
    id: "profile-reachability",
    name: "Profile reachability",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      oldLane,
      dataOnly,
      disconnected,
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 300 } },
    ],
    edges: [
      { id: "legacy-control", from: "input", to: "old-lane", kind: "success" },
      { id: "out", from: "old-lane", to: "output", kind: "success", channel: "control" },
      { id: "data", from: "input", to: "data-only", kind: "success", channel: "data", dataType: "any", targetHandle: "context" },
    ],
  };
  assert.deepEqual([...controlReachableNodeIds(graph)].sort(), ["input", "old-lane", "output"]);
  assert.deepEqual(mountedAgentProfileNodes(graph).map((node) => node.id), ["old-lane"]);

  const historical = new Map<string, AgentProfileRevisionResource>([[agentProfileRevisionKey(reference(historicalRevision)), {
    protocol: "spaghedag.agent-profile-revision", version: 1, catalogDigest, installed: true, current: false, revision: historicalRevision,
  }]]);
  assert.deepEqual(agentProfileNodeIssues(oldLane, graph, catalog(), historical), []);
  assert.equal(resolveAgentProfileRevision(catalog(), reference(historicalRevision), historical)?.revisionId, revisionOneId);

  const markup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(oldLane), edge: null, graph, agentProfiles: catalog(), agentProfileRevisions: historical, providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(markup, /Historical reviewer &lt;safe&gt;/);
  assert.match(markup, /Update available/);
  assert.match(markup, /Inspect the exact old behavior/);
  assert.doesNotMatch(markup, /could not be resolved/);

  const deletedCatalog = catalog([]);
  const deletedHistory = new Map([[agentProfileRevisionKey(reference(historicalRevision)), { ...historical.values().next().value!, installed: false }]]);
  const deletedIssues = agentProfileNodeIssues(oldLane, graph, deletedCatalog, deletedHistory);
  assert.match(deletedIssues.join(" "), /immutable revision is inspectable/i);
  assert.match(deletedIssues.join(" "), /admission is blocked/i);
  const deletedMarkup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(oldLane), edge: null, graph, agentProfiles: deletedCatalog, agentProfileRevisions: deletedHistory, providers: [],
    onUpdateNode: () => undefined, onUpdateConfig: () => undefined, onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined, onDeleteNode: () => undefined,
  }));
  assert.match(deletedMarkup, /Historical reviewer &lt;safe&gt;/);
  assert.match(deletedMarkup, /live native profile is deleted/);
  assert.match(deletedMarkup, /render &lt;script&gt; as text/);
  assert.doesNotMatch(deletedMarkup, /<script>/);
});

test("adding a profile creates one explicit visible lane whose runtime and authority compile as shown", () => {
  const configured = configureAgentProfileLaneNode(makeNode("model", { x: 10, y: 20 }), entry());
  assert.equal(configured.type, "model");
  assert.equal(configured.config.runtime, "acp");
  assert.equal(configured.config.permissionPolicy, "ask");
  assert.equal(configured.config.browserMode, "off");
  assert.equal(configured.config.workspaceIsolation, "shared");
  assert.deepEqual(configured.config.agentProfile, agentProfileReference(entry()));
  assert.equal(configured.config.provider, "glm");
  assert.equal(configured.config.model, "glm-5.3");
  assert.equal(configured.config.effort, "high");

  const compiledGraph: Graph = {
    id: "created-profile-lane",
    name: "Created profile lane",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      configured,
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 300 } },
    ],
    edges: [
      { id: "in", from: "input", to: configured.id, kind: "success", channel: "control" },
      { id: "out", from: configured.id, to: "output", kind: "success", channel: "control" },
    ],
  };
  assert.equal(validateRoutingGraph(compiledGraph).some((diagnostic) => diagnostic.severity === "error"), false);

  const kimiRevision = revision(revisionTwoId, definitionTwoDigest, "Use the pinned Kimi lane.", "kimi-api");
  const kimiEntry = entry({ revision: kimiRevision, currentRevisionId: kimiRevision.revisionId });
  const kimiLane = configureAgentProfileLaneNode(makeNode("review", { x: 0, y: 0 }), kimiEntry);
  assert.equal(kimiLane.config.runtime, "legacy");
  assert.equal(kimiLane.config.permissionPolicy, "ask");
  assert.throws(() => configureAgentProfileLaneNode(makeNode("adaptive", { x: 0, y: 0 }), entry()), /only on Model or Review/);
});

test("profile lifecycle events and live views preserve exact frozen identity without claiming a child task or verified success", () => {
  const [prepared, result] = lifecycleEvents();
  assert.equal(parseAgentProfileLifecycleEvent(prepared).type, "agent-profile-bound");
  assert.equal(parseAgentProfileLifecycleEvent(result).type, "agent-lane-result");
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...result, verificationStatus: "verified" }), /terminal truth/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...prepared, rawPrompt: "secret" }), /unsupported field rawPrompt/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...prepared, runtime: "legacy", session: { ...prepared.session, kind: "acp" } }), /runtime and session kind disagree/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...result, route: "failover" }), /status and route disagree/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...result, status: "error", route: "success" }), /status and route disagree/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...result, route: "terminal" }), /route and exact edge identity disagree/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...result, edgeIds: [] }), /route and exact edge identity disagree/);
  assert.throws(() => parseAgentProfileLifecycleEvent({ ...result, edgeIds: ["edge-a", "edge-b"] }), /route and exact edge identity disagree/);

  const snapshot = parseTaskAgentProfileCatalog(frozenTask(), "task/profiles");
  const panel = renderToStaticMarkup(React.createElement(TaskAgentProfilePanel, { catalog: snapshot, loading: false, onRefresh: () => undefined }));
  assert.match(panel, /2 profiles · 2 lane bindings · immutable snapshot/);
  assert.match(panel, /2<\/strong><\/article><article><span>Lane bindings/);
  assert.match(panel, /requirements were verified as subsets/i);
  assert.match(panel, /Historical reviewer &lt;safe&gt;/);

  const graph: Graph = {
    id: "runtime-profile", name: "Runtime profile",
    nodes: [graphNode("old-lane", historicalRevision)], edges: [],
  };
  const projection = deriveRuntimeGraphProjection("task/profiles", graph, [prepared, result], snapshot);
  assert.equal(projection.nodes["old-lane"]?.agentProfile?.revisionId, revisionOneId);
  assert.equal(projection.nodes["old-lane"]?.agentProfile?.verificationStatus, "execution_completed_unverified");
  const live = renderToStaticMarkup(React.createElement(RuntimeNodeInspector, { node: graph.nodes[0]!, runtime: projection.nodes["old-lane"], projection }));
  assert.match(live, /task-frozen revision/);
  assert.match(live, /execution completed · objective unverified/);
  assert.match(live, /Inspect the exact old behavior/);

  const lifecycle = renderToStaticMarkup(React.createElement(AgentProfileLifecycleCard, { event: result, nodeLabel: "Historical lane" }));
  assert.match(lifecycle, /Execution completed; objective unverified/);
  assert.match(lifecycle, /typed graph handoff identity/);
});

test("agent profile APIs encode exact scope and task identities and validate every response", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  const snapshot = frozenTask();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requested.push(url);
    const body = url === "/api/agent-profiles"
      ? catalog()
      : url.includes("/revisions/")
        ? { protocol: "spaghedag.agent-profile-revision", version: 1, catalogDigest, installed: true, current: false, revision: historicalRevision }
        : url.startsWith("/api/runs/")
          ? snapshot
          : { protocol: "spaghedag.agent-profile", version: 1, catalogDigest, installed: true, entry: entry(), revisions: [currentRevision, historicalRevision] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await getAgentProfileCatalog();
    await getAgentProfileDetail(profileId);
    await getAgentProfileRevision(profileId, revisionOneId);
    await getRunAgentProfiles("task/profiles");
    assert.deepEqual(requested, [
      "/api/agent-profiles",
      `/api/agent-profiles/${profileId}`,
      `/api/agent-profiles/${profileId}/revisions/${revisionOneId}`,
      "/api/runs/task%2Fprofiles/agent-profiles",
    ]);
  } finally { globalThis.fetch = originalFetch; }
});

test("profile command reconciliation is GET-only and responsive surfaces keep readable, non-hidden controls", () => {
  const commands = readFileSync(new URL("../src/agentProfileCommands.ts", import.meta.url), "utf8");
  const reconcile = commands.slice(commands.indexOf("export async function reconcileAgentProfileRegistryCommand"));
  assert.match(reconcile, /fetch\(`\/api\/agent-profiles\/commands\/\$\{encodeURIComponent\(canonicalId\)\}`\)/);
  assert.doesNotMatch(reconcile, /method:\s*["']POST["']/);
  assert.match(reconcile, /404[\s\S]*exact profile command and draft remain locked; it was not resent/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.agent-profile-workbench h2[^}]*font-size:\s*18px/);
  assert.match(css, /\.agent-profile-node-facts dd[^}]*font-size:\s*11px/);
  assert.match(css, /\.palette-profile-item button[^}]*min-height:\s*32px/);
  assert.match(css, /@media \(max-width:\s*650px\)[\s\S]*?\.agent-profile-layout[^}]*display:\s*block/);
  assert.match(css, /@media \(max-width:\s*650px\)[\s\S]*?\.agent-profile-command-lock \.button[^}]*width:\s*100%/);
});
