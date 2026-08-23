import { randomUUID } from "node:crypto";
import { adapterSupportsClientMcp } from "./acp/runtime.js";
import { classifyTask } from "./capabilities.js";
import { describeRoutingLanguage } from "./flowLanguageReference.js";
import { rankFlowsForTask } from "./flowFit.js";
import {
  POSTURE_PATCH_KEYS,
  applyGraphConfigPatches,
  validateGraphPostures,
} from "./graphPostures.js";
import { projectKeyFor, recallForTask } from "./learning.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import { ROUTING_CONFIG_ROOT_KEYS, ROUTING_NODE_TYPES, validateRoutingGraph } from "./routingLanguage.js";
import {
  appendFlowRevision,
  deleteGraph,
  getFlowProposal,
  getFlowRevision,
  getGraph,
  getProject,
  listFlowProposals,
  listFlowRevisions,
  listGraphs,
  listKnowledgeEntries,
  listModelObservations,
  listRuns,
  saveFlowProposal,
  saveGraph,
} from "./store.js";
import { TEMPLATES } from "./templates.js";
import type {
  AutomationDefinitionInput,
  FlowDueAssessment,
  FlowEvidenceDelta,
  FlowEvolutionPolicy,
  FlowProposal,
  FlowRevision,
  FlowRevisionAuthor,
  Graph,
  ProjectRecord,
  ProviderInfo,
  RunRecord,
} from "./types.js";

const DAY = 24 * 60 * 60 * 1_000;
const MAX_MACHINE_GRAPH_NODES = 256;
const MAX_MACHINE_GRAPH_EDGES = 1_024;
const MAX_MACHINE_OUTPUT_BYTES = 512 * 1024;
const EVOLUTION_MARKER = /<spaghedag-flow-evolution>\s*([\s\S]*?)\s*<\/spaghedag-flow-evolution>/i;
const FORBIDDEN_MACHINE_CONFIG_KEYS = ["permissionPolicy", "provider", "model", "runtime", "agentProfile"] as const;
const FORBIDDEN_MACHINE_CONFIG_PATHS = [
  "classifierModel",
  "condition.provider",
  "providerState.provider",
  "modelFit.allowedProviders",
  "modelFit.allowedModels",
  "rubricExaminer.allowedProviders",
  "rubricExaminer.allowedModels",
  "synthesisJudge.allowedProviders",
  "synthesisJudge.allowedModels",
  "reflection.provider",
  "reflection.model",
] as const;
const MACHINE_CONFIG_KEYS = new Set<string>(ROUTING_CONFIG_ROOT_KEYS);

type EvolutionMarker =
  | { protocol: "spaghedag.flow-evolution"; version: 1; kind: "steward"; graphId: string; projectId?: string; projectKey?: string; baseSha256: string; manual?: boolean }
  | { protocol: "spaghedag.flow-evolution"; version: 1; kind: "designer"; projectId: string; projectKey: string; originalTaskSha256: string };

export interface FlowTuningProposal {
  id: string;
  rationale: string;
  evidence: string[];
  patch: { nodeId: string; config: Record<string, unknown> };
}

export interface FlowTuningReport {
  graphId: string;
  projectKey?: string;
  evidenceDigest: string;
  evidenceFloorRuns: number;
  metrics: FlowDueAssessment & { relevantRuns: number };
  proposals: FlowTuningProposal[];
}

export interface StewardEnvelope {
  verdict: "healthy" | "tune" | "repair" | "redesign";
  knobPatches: Array<{ nodeId: string; config: Record<string, unknown> }>;
  structuralGraph: Graph | null;
  rationale: string;
  evidenceCited: string[];
}

export interface EvolutionRunSettlement {
  outcome: "delivered" | "needs_operator";
  message: string;
  proposalIds: string[];
  revisionIds: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() && Buffer.byteLength(value, "utf8") <= max
    ? value.trim()
    : undefined;
}

export function graphSha256(graph: Graph): string {
  return sha256(canonicalJson(graph));
}

function graphScope(graph: Graph): "global" | "project" {
  return graph.projectId ? "project" : "global";
}

function diffSummary(previous: Graph | undefined, next: Graph): string {
  if (!previous) return `created ${next.nodes.length} nodes, ${next.edges.length} edges, ${(next.postures ?? []).length} postures`;
  const pieces: string[] = [];
  const nodeDelta = next.nodes.length - previous.nodes.length;
  const edgeDelta = next.edges.length - previous.edges.length;
  if (nodeDelta) pieces.push(`${nodeDelta > 0 ? "+" : ""}${nodeDelta} nodes`);
  if (edgeDelta) pieces.push(`${edgeDelta > 0 ? "+" : ""}${edgeDelta} edges`);
  if (next.name !== previous.name) pieces.push(`renamed “${previous.name}” → “${next.name}”`);
  if (canonicalJson(next.postures ?? []) !== canonicalJson(previous.postures ?? [])) pieces.push("postures changed");
  if (canonicalJson(next.nodes) !== canonicalJson(previous.nodes) && nodeDelta === 0) pieces.push("node configuration changed");
  if (canonicalJson(next.edges) !== canonicalJson(previous.edges) && edgeDelta === 0) pieces.push("routing changed");
  if (next.evolutionStatus !== previous.evolutionStatus) pieces.push(`${next.evolutionStatus ?? "active"} status`);
  return pieces.join("; ") || "evidence review recorded; graph unchanged";
}

export function saveGraphRevision(input: {
  graph: Graph;
  authoredBy: FlowRevisionAuthor;
  reason?: string;
  evidenceDigest?: string;
  patchSummary?: string;
  at?: number;
}): { graph: Graph; revision: FlowRevision } {
  const errors = validateRoutingGraph(input.graph).filter((item) => item.severity === "error");
  const postureErrors = validateGraphPostures(input.graph);
  if (errors.length || postureErrors.length) {
    throw new Error(`graph admission failed: ${[...errors.map((item) => item.message), ...postureErrors].join("; ")}`);
  }
  if (input.graph.builtin || TEMPLATES.some((item) => item.id === input.graph.id)) {
    throw new Error("builtin flows are immutable; save a custom copy");
  }
  if (input.graph.projectId && !getProject(input.graph.projectId)) throw new Error("project-scoped flow names an unknown project");
  const previous = getGraph(input.graph.id);
  if (previous?.builtin) throw new Error("builtin flows are immutable; save a custom copy");
  if (previous && previous.projectId !== input.graph.projectId) throw new Error("a flow cannot move between global and project scope");
  const graph: Graph = structuredClone({ ...input.graph, builtin: false });
  const priorRevisionAt = listFlowRevisions(graph.id, 1)[0]?.createdAt ?? -1;
  const at = Math.max(input.at ?? Date.now(), priorRevisionAt + 1);
  const digest = graphSha256(graph);
  const revision: FlowRevision = {
    revisionId: `flowrev_${sha256(canonicalJson({ graphId: graph.id, digest, authoredBy: input.authoredBy, at, nonce: randomUUID() }))}`,
    graphId: graph.id,
    scope: graphScope(graph),
    ...(graph.projectId ? { projectId: graph.projectId } : {}),
    authoredBy: input.authoredBy,
    ...(input.reason ? { reason: input.reason.slice(0, 8_000) } : {}),
    ...(input.evidenceDigest ? { evidenceDigest: input.evidenceDigest } : {}),
    patchSummary: (input.patchSummary ?? diffSummary(previous, graph)).slice(0, 8_000),
    graphSha256: digest,
    graph,
    createdAt: at,
  };
  const stored = saveGraph(graph);
  try {
    appendFlowRevision(revision);
  } catch (error) {
    // The graph mirror and SQLite ledger cannot share a transaction. Restore
    // the exact prior mirror so a failed append can never leave an unrecorded mutation.
    if (previous && !previous.builtin) saveGraph(previous);
    else deleteGraph(graph.id);
    throw error;
  }
  return { graph: stored, revision };
}

/**
 * Record code-owned builtin flow boundaries without writing a mutable graph
 * mirror. A deploy is a first-class ledger author at runtime.
 */
export function registerBuiltinFlowRevisions(input: {
  templates?: readonly Graph[];
  at?: number;
} = {}): FlowRevision[] {
  const templates = input.templates ?? TEMPLATES;
  const authoredBy: FlowRevisionAuthor = { kind: "deploy" };
  const registered: FlowRevision[] = [];
  for (const template of templates) {
    if (!template.builtin) continue;
    const graph = structuredClone(template);
    const digest = graphSha256(graph);
    const previous = listFlowRevisions(graph.id, 1)[0];
    if (previous?.graphSha256 === digest) continue;
    const createdAt = Math.max(input.at ?? Date.now(), (previous?.createdAt ?? -1) + 1);
    const revision: FlowRevision = {
      revisionId: `flowrev_${sha256(canonicalJson({
        graphId: graph.id,
        digest,
        authoredBy,
        createdAt,
        nonce: randomUUID(),
      }))}`,
      graphId: graph.id,
      scope: graphScope(graph),
      ...(graph.projectId ? { projectId: graph.projectId } : {}),
      authoredBy,
      reason: "builtin updated in release",
      patchSummary: diffSummary(previous?.graph, graph),
      graphSha256: digest,
      graph,
      createdAt,
    };
    appendFlowRevision(revision);
    registered.push(revision);
  }
  return registered;
}

function relevantRuns(graphId: string, projectKey?: string): RunRecord[] {
  const normalized = projectKey ? projectKeyFor(projectKey) : undefined;
  return listRuns().filter((run) => run.graphId === graphId
    && run.outcome !== undefined
    && (normalized === undefined || run.learningProjectKey === normalized));
}

function rates(runs: RunRecord[]): Pick<FlowEvidenceDelta, "deliveredRate" | "advisoryRate" | "needsOperatorRate"> {
  const count = Math.max(1, runs.length);
  return {
    deliveredRate: runs.filter((run) => run.outcome === "delivered").length / count,
    advisoryRate: runs.filter((run) => run.outcome === "advisory").length / count,
    needsOperatorRate: runs.filter((run) => run.outcome === "needs_operator").length / count,
  };
}

export function flowEvidenceDelta(graphId: string, projectKey?: string): FlowEvidenceDelta {
  const revision = listFlowRevisions(graphId, 1)[0];
  const lastRevisedAt = revision?.createdAt ?? 0;
  const allRuns = relevantRuns(graphId, projectKey);
  const sinceRuns = allRuns.filter((run) => (run.endedAt ?? run.updatedAt ?? run.startedAt) > lastRevisedAt);
  const runIds = new Set(allRuns.map((run) => run.id));
  const observations = listModelObservations({
    ...(projectKey ? { projectKey: projectKeyFor(projectKey) } : {}),
    ...(lastRevisedAt ? { since: lastRevisedAt + 1 } : {}),
    limit: 20_000,
  }).filter((item) => runIds.has(item.runId));
  const journal = listKnowledgeEntries({
    ...(projectKey ? { projectKey: projectKeyFor(projectKey), includeGlobal: false } : {}),
    limit: 2_000,
  }).filter((entry) => entry.updatedAt > lastRevisedAt
    && (entry.sourceRunId ? runIds.has(entry.sourceRunId) : Boolean(projectKey && entry.projectKey === projectKeyFor(projectKey))));
  const changed = [
    ...sinceRuns.map((run) => run.endedAt ?? run.updatedAt ?? run.startedAt),
    ...observations.map((item) => item.createdAt),
    ...journal.map((item) => item.updatedAt),
  ];
  return {
    runsSince: sinceRuns.length,
    ...rates(sinceRuns),
    observationsSince: observations.length,
    journalEntriesSince: journal.length,
    lastRevisedAt,
    evidenceChangedAt: changed.length ? Math.max(...changed) : 0,
  };
}

export function assessFlowDue(input: {
  graphId: string;
  projectKey?: string;
  dueRuns?: number;
  maxAgeDays?: number;
  at?: number;
}): FlowDueAssessment {
  const at = input.at ?? Date.now();
  const dueRuns = Math.max(1, input.dueRuns ?? 5);
  const maxAgeDays = Math.max(1, input.maxAgeDays ?? 30);
  const delta = flowEvidenceDelta(input.graphId, input.projectKey);
  const all = relevantRuns(input.graphId, input.projectKey)
    .sort((left, right) => (left.endedAt ?? left.startedAt) - (right.endedAt ?? right.startedAt));
  const before = all.filter((run) => (run.endedAt ?? run.startedAt) <= delta.lastRevisedAt).slice(-Math.max(dueRuns, delta.runsSince));
  const deliveredRateBefore = before.length ? rates(before).deliveredRate : delta.deliveredRate;
  const deliveredRateDrop = Math.max(0, deliveredRateBefore - delta.deliveredRate);
  const reasons: string[] = [];
  if (delta.runsSince >= dueRuns) reasons.push(`${delta.runsSince} outcome-bearing runs since revision (threshold ${dueRuns})`);
  if (before.length > 0 && delta.runsSince > 0 && deliveredRateDrop >= 0.2) {
    reasons.push(`delivered rate dropped ${Math.round(deliveredRateDrop * 100)} points`);
  }
  if (delta.evidenceChangedAt > delta.lastRevisedAt
    && at - delta.lastRevisedAt > maxAgeDays * DAY) {
    reasons.push(`flow is older than ${maxAgeDays} days and newer evidence exists`);
  }
  return { ...delta, due: reasons.length > 0, reasons, deliveredRateBefore, deliveredRateDrop };
}

export function buildFlowTuningReport(input: {
  graphId: string;
  projectKey?: string;
  at?: number;
  evidenceFloorRuns?: number;
}): FlowTuningReport {
  const graph = getGraph(input.graphId);
  if (!graph) throw new Error("flow not found");
  const evidenceFloorRuns = Math.max(3, input.evidenceFloorRuns ?? 6);
  const runs = relevantRuns(input.graphId, input.projectKey);
  const metrics = {
    ...assessFlowDue({ graphId: input.graphId, projectKey: input.projectKey, at: input.at }),
    relevantRuns: runs.length,
  };
  const proposals: FlowTuningProposal[] = [];
  if (runs.length >= evidenceFloorRuns) {
    const adjustable = graph.nodes.find((node) => node.config.maxWaves !== undefined)
      ?? graph.nodes.find((node) => node.config.modelMap?.maxCandidates !== undefined)
      ?? graph.nodes.find((node) => node.config.synthesisJudge?.passThreshold !== undefined);
    if (adjustable && metrics.advisoryRate + metrics.needsOperatorRate >= 0.35) {
      const config: Record<string, unknown> = adjustable.config.maxWaves !== undefined
        ? { maxWaves: Math.min(5, adjustable.config.maxWaves + 1) }
        : adjustable.config.modelMap
          ? { "modelMap.maxCandidates": Math.min(16, adjustable.config.modelMap.maxCandidates + 1) }
          : { "synthesisJudge.passThreshold": Math.max(0.5, Math.round(((adjustable.config.synthesisJudge?.passThreshold ?? 0.72) - 0.04) * 100) / 100) };
      proposals.push({
        id: `stat_${sha256(canonicalJson({ graphId: graph.id, nodeId: adjustable.id, config, metrics }))}`,
        rationale: "Outcome evidence supports a bounded increase in execution/review capacity.",
        evidence: [
          `${runs.length} relevant outcome-bearing runs`,
          `${Math.round(metrics.advisoryRate * 100)}% advisory and ${Math.round(metrics.needsOperatorRate * 100)}% needs-operator`,
        ],
        patch: { nodeId: adjustable.id, config },
      });
    }
    if (adjustable && metrics.deliveredRate >= 0.85 && runs.length >= evidenceFloorRuns * 2) {
      const map = graph.nodes.find((node) => (node.config.modelMap?.maxCandidates ?? 0) > 1);
      if (map?.config.modelMap) {
        const config = { "modelMap.maxCandidates": map.config.modelMap.maxCandidates - 1 };
        proposals.push({
          id: `stat_${sha256(canonicalJson({ graphId: graph.id, nodeId: map.id, config, metrics }))}`,
          rationale: "Sustained delivery supports testing a smaller deliberation budget.",
          evidence: [`${Math.round(metrics.deliveredRate * 100)}% delivered across ${runs.length} relevant runs`],
          patch: { nodeId: map.id, config },
        });
      }
    }
  }
  const reportCore = { graphId: input.graphId, projectKey: input.projectKey, evidenceFloorRuns, metrics, proposals };
  return { ...reportCore, evidenceDigest: sha256(canonicalJson(reportCore)) };
}

function markerFromPrompt(prompt: string): EvolutionMarker | undefined {
  const text = EVOLUTION_MARKER.exec(prompt)?.[1];
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (value.protocol !== "spaghedag.flow-evolution" || value.version !== 1) return undefined;
    if (value.kind === "steward" && typeof value.graphId === "string" && typeof value.baseSha256 === "string") {
      return value as unknown as EvolutionMarker;
    }
    if (value.kind === "designer" && typeof value.projectId === "string" && typeof value.projectKey === "string" && typeof value.originalTaskSha256 === "string") {
      return value as unknown as EvolutionMarker;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function projectPolicy(projectId?: string): { project?: ProjectRecord; policy: FlowEvolutionPolicy; projectKey?: string } {
  const project = projectId ? getProject(projectId) : undefined;
  if (projectId && !project) throw new Error("project not found");
  return {
    ...(project ? { project, projectKey: projectKeyFor(project.root) } : {}),
    policy: project?.flowEvolution ?? "tuned",
  };
}

export function buildFlowStewardWorkItem(input: {
  graphId: string;
  projectId?: string;
  manual?: boolean;
  at?: number;
}): string {
  const graph = getGraph(input.graphId);
  if (!graph) throw new Error("flow not found");
  if (graph.evolutionExempt) throw new Error("meta-flows are steward-exempt");
  const effectiveProjectId = input.projectId ?? graph.projectId;
  if (graph.projectId && graph.projectId !== effectiveProjectId) throw new Error("project flow is outside the selected project");
  const { project, policy, projectKey } = projectPolicy(effectiveProjectId);
  const evidenceProjectKey = graph.projectId ? projectKey : undefined;
  const report = buildFlowTuningReport({ graphId: graph.id, projectKey: evidenceProjectKey, at: input.at });
  const revisions = listFlowRevisions(graph.id, 20).map((revision) => ({
    revisionId: revision.revisionId,
    authoredBy: revision.authoredBy,
    reason: revision.reason,
    patchSummary: revision.patchSummary,
    graphSha256: revision.graphSha256,
    createdAt: revision.createdAt,
  }));
  const journal = recallForTask({
    projectKey: evidenceProjectKey ?? "global-flow-evidence",
    task: classifyTask(`# Flow Steward operation\nReview ${graph.name} using ${graph.preset?.categories?.join(" ") ?? graph.preset?.intent ?? "general"} evidence.`),
    scope: evidenceProjectKey ? "both" : "global",
  }).evidence.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    body: entry.body.slice(0, 2_000),
    updatedAt: entry.updatedAt,
  }));
  const marker: EvolutionMarker = {
    protocol: "spaghedag.flow-evolution",
    version: 1,
    kind: "steward",
    graphId: graph.id,
    ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    ...(evidenceProjectKey ? { projectKey: evidenceProjectKey } : {}),
    baseSha256: graphSha256(graph),
    ...(input.manual ? { manual: true } : {}),
  };
  return [
    `<spaghedag-flow-evolution>${canonicalJson(marker)}</spaghedag-flow-evolution>`,
    "# Flow Steward operation",
    "The work item is the flow itself. Prefer the smallest evidence-justified intervention; redesign only when repair cannot work. Never set provider, model, runtime, or permissionPolicy. Return exactly one required structured envelope and no surrounding text.",
    `Policy: ${policy}. Project: ${project?.name ?? "global"}. Trigger: ${input.manual ? "operator Tune now" : report.metrics.reasons.join("; ") || "scheduled health review"}.`,
    "## Required envelope",
    '<flow-steward>{"verdict":"healthy|tune|repair|redesign","knobPatches":[{"nodeId":"...","config":{"allowed.path":0}}],"structuralGraph":null,"rationale":"...","evidenceCited":["metric or revision id"]}</flow-steward>',
    "For a structural repair/redesign, structuralGraph is the complete graph JSON. For healthy, both change fields are empty/null.",
    `## Target flow JSON\n${canonicalJson(graph)}`,
    `## Statistical tuning report\n${canonicalJson(report)}`,
    `## Revision history\n${canonicalJson(revisions)}`,
    `## Relevant journal\n${canonicalJson(journal)}`,
    `## Routing language\n${describeRoutingLanguage()}`,
  ].join("\n\n").slice(0, 240_000);
}

export function flowStewardAutomationPrompt(graphId: string, projectId: string): string {
  const graph = getGraph(graphId);
  if (!graph) throw new Error("flow not found");
  const marker: EvolutionMarker = {
    protocol: "spaghedag.flow-evolution",
    version: 1,
    kind: "steward",
    graphId,
    projectId,
    baseSha256: graphSha256(graph),
  };
  return `<spaghedag-flow-evolution>${canonicalJson(marker)}</spaghedag-flow-evolution>\nRun the scheduled evidence-driven health review for this flow.`;
}

function uuidFromDigest(label: string): string {
  const hex = sha256(label).slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

/** Stable, read-only automation definition for one project/flow stewardship lane. */
export function flowStewardAutomation(input: {
  graphId: string;
  projectId: string;
  timezone?: string;
}): { automationId: string; definition: AutomationDefinitionInput } {
  const graph = getGraph(input.graphId);
  const project = getProject(input.projectId);
  if (!graph) throw new Error("flow not found");
  if (!project) throw new Error("project not found");
  if (graph.evolutionExempt) throw new Error("meta-flows are steward-exempt");
  if (graph.builtin) throw new Error("customize the builtin for this project before scheduling stewardship");
  if (graph.evolutionStatus === "draft") throw new Error("activate the draft flow before scheduling stewardship");
  if (graph.projectId && graph.projectId !== project.id) throw new Error("project flow is outside the selected project");
  const cadence = Math.max(1, Math.min(24 * 30, Math.round(project.flowStewardCadenceHours ?? 24)));
  const expression = cadence < 24
    ? `0 */${cadence} * * *`
    : cadence === 24
      ? "0 3 * * *"
      : `0 3 */${Math.max(1, Math.round(cadence / 24))} * *`;
  return {
    automationId: uuidFromDigest(`spaghedag:flow-steward:${project.id}:${graph.id}`),
    definition: {
      name: `Flow Steward · ${graph.name} · ${project.name}`,
      schedule: { kind: "cron", expression, timezone: input.timezone ?? "UTC" },
      target: {
        kind: "fresh_task",
        projectId: project.id,
        graphId: "flow-steward",
        prompt: flowStewardAutomationPrompt(graph.id, project.id),
        workspace: { mode: "shared_read_only" },
      },
      misfirePolicy: { mode: "fire_once", graceMs: 6 * 60 * 60 * 1_000 },
      concurrencyPolicy: { maxActive: 1, overlap: "coalesce_latest", maxPending: 1 },
      unattendedPolicy: { approvalPolicy: "deny", uncertainEffect: "needs_attention" },
      notifications: { notifyOn: ["success", "failure", "needs_attention", "skipped"] },
    },
  };
}

/** Resolve a scheduler's stable marker into fresh evidence at task admission. */
export function expandFlowEvolutionPrompt(prompt: string): string {
  const marker = markerFromPrompt(prompt);
  if (marker?.kind !== "steward" || prompt.includes("# Flow Steward operation")) return prompt;
  return buildFlowStewardWorkItem({ graphId: marker.graphId, projectId: marker.projectId });
}

/** Scheduler preflight: undefined means this is not a steward occurrence. */
export function scheduledFlowStewardDue(prompt: string, at = Date.now()): boolean | undefined {
  const marker = markerFromPrompt(prompt);
  if (marker?.kind !== "steward" || marker.manual) return undefined;
  const target = getGraph(marker.graphId);
  if (!target || target.evolutionExempt) return undefined;
  const context = projectPolicy(marker.projectId);
  return assessFlowDue({
    graphId: target.id,
    projectKey: target.projectId ? context.projectKey : undefined,
    dueRuns: context.project?.flowStewardDueRuns,
    maxAgeDays: context.project?.flowStewardMaxAgeDays,
    at,
  }).due;
}

export function buildFlowDesignerWorkItem(input: {
  task: string;
  projectId: string;
  providers?: ProviderInfo[];
  mcpServers?: Array<{ serverId: string; name: string; scope: "user" | "project"; enabled: boolean; transport: "stdio" | "http" | "sse"; readiness: string }>;
  at?: number;
}): string {
  const project = getProject(input.projectId);
  if (!project) throw new Error("project not found");
  const fit = rankFlowsForTask({ prompt: input.task, projectId: project.id, projectKey: project.root, at: input.at });
  const exemplarIds = fit.nearMisses;
  const exemplars = exemplarIds.map((id) => getGraph(id)).filter((graph): graph is Graph => Boolean(graph));
  const providerCapabilities = (input.providers ?? []).map((provider) => ({
    provider: provider.id,
    configured: provider.configured,
    clientMcp: provider.id !== "kimi-api" && adapterSupportsClientMcp(provider.id),
    models: provider.modelProfiles.map((model) => ({ id: model.id, agentic: model.agentic, modalities: model.modalities, strengths: model.strengths })),
  }));
  const marker: EvolutionMarker = {
    protocol: "spaghedag.flow-evolution",
    version: 1,
    kind: "designer",
    projectId: project.id,
    projectKey: projectKeyFor(project.root),
    originalTaskSha256: sha256(input.task),
  };
  return [
    `<spaghedag-flow-evolution>${canonicalJson(marker)}</spaghedag-flow-evolution>`,
    "# Flow Designer operation",
    "Design a compiled project flow for the original task. Return a complete graph with preset metadata, stageNodeIds, category tags, and 2–4 valid postures. Do not pin provider/model, runtime, or permissionPolicy; the host and fit nodes own those decisions.",
    "## Required candidate envelope",
    '<flow-design>{"graph":{...complete graph JSON...},"rationale":"evidence-backed design rationale"}</flow-design>',
    `## Original task\n${input.task}`,
    `## Project context\n${canonicalJson({ id: project.id, name: project.name, root: project.root, policy: project.flowEvolution ?? "tuned" })}`,
    `## Best-fit near misses\n${canonicalJson(exemplars)}`,
    `## Available providers and capabilities\n${canonicalJson({ providers: providerCapabilities, mcpServers: input.mcpServers ?? [] })}`,
    `## Routing language\n${describeRoutingLanguage()}`,
  ].join("\n\n").slice(0, 240_000);
}

function JSONCandidates(text: string): unknown[] {
  if (Buffer.byteLength(text, "utf8") > MAX_MACHINE_OUTPUT_BYTES) return [];
  const candidates: string[] = [];
  for (const pattern of [
    /<flow-steward>\s*([\s\S]*?)\s*<\/flow-steward>/gi,
    /<flow-design>\s*([\s\S]*?)\s*<\/flow-design>/gi,
    /```(?:json)?\s*([\s\S]*?)```/gi,
  ]) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) if (match[1]) candidates.push(match[1]);
  }
  candidates.push(text.trim());
  const parsed: unknown[] = [];
  for (const candidate of candidates.slice(0, 32)) {
    try { parsed.push(JSON.parse(candidate)); } catch { /* fail closed per candidate */ }
  }
  return parsed;
}

function graphLike(value: unknown): value is Graph {
  if (!isObject(value)) return false;
  return typeof value.id === "string" && typeof value.name === "string"
    && Array.isArray(value.nodes) && Array.isArray(value.edges);
}

function machineGraphShapeProblems(graph: Graph): string[] {
  const diagnostics: string[] = [];
  if (!boundedText(graph.id, 200) || !boundedText(graph.name, 500)) diagnostics.push("machine-authored graph requires bounded non-empty id and name fields");
  const nodeTypes = new Set<string>(ROUTING_NODE_TYPES);
  for (const [index, value] of graph.nodes.entries()) {
    if (!isObject(value)) { diagnostics.push(`graph node ${index} must be an object`); continue; }
    if (!boundedText(value.id, 200) || !boundedText(value.label, 1_000) || typeof value.type !== "string" || !nodeTypes.has(value.type)) {
      diagnostics.push(`graph node ${index} has an invalid id, label, or node type`);
    }
    if (!isObject(value.config)) diagnostics.push(`graph node ${index} requires a config object`);
    if (!isObject(value.position) || typeof value.position.x !== "number" || !Number.isFinite(value.position.x)
      || typeof value.position.y !== "number" || !Number.isFinite(value.position.y)) {
      diagnostics.push(`graph node ${index} requires a finite x/y position`);
    }
  }
  for (const [index, value] of graph.edges.entries()) {
    if (!isObject(value) || !boundedText(value.id, 200) || !boundedText(value.from, 200) || !boundedText(value.to, 200)) {
      diagnostics.push(`graph edge ${index} requires bounded id/from/to strings`);
    }
  }
  if (graph.postures !== undefined && !Array.isArray(graph.postures)) diagnostics.push("graph postures must be an array");
  if (graph.preset !== undefined) {
    if (!isObject(graph.preset)) diagnostics.push("graph preset must be an object");
    else {
      const preset = graph.preset as unknown as Record<string, unknown>;
      if (!["adaptive", "balanced", "deliberation", "confidence", "throughput", "resilience", "direct"].includes(String(preset.intent))
        || !boundedText(preset.summary, 4_000) || !boundedText(preset.recommendedFor, 4_000)
        || !["minimal", "low", "moderate", "high", "adaptive"].includes(String(preset.cost))
        || !["fast", "moderate", "deliberate", "adaptive"].includes(String(preset.latency))
        || !["off", "passive", "selective", "intensive"].includes(String(preset.learning))) {
        diagnostics.push("graph preset metadata is incomplete or invalid");
      }
      if (!Array.isArray(preset.stages) || preset.stages.length === 0 || preset.stages.length > 32
        || !preset.stages.every((stage) => Boolean(boundedText(stage, 500)))) diagnostics.push("graph preset requires 1–32 bounded stage labels");
      if (preset.stageNodeIds !== undefined && (!Array.isArray(preset.stageNodeIds)
        || !preset.stageNodeIds.every((stage) => Array.isArray(stage) && stage.every((id) => typeof id === "string")))) {
        diagnostics.push("graph preset stageNodeIds must be an array of node-id arrays");
      } else if (Array.isArray(preset.stageNodeIds) && Array.isArray(preset.stages)) {
        const nodeIds = new Set(graph.nodes.filter(isObject).map((node) => node.id).filter((id): id is string => typeof id === "string"));
        if (preset.stageNodeIds.length !== preset.stages.length
          || preset.stageNodeIds.some((stage) => !Array.isArray(stage) || stage.length === 0 || stage.some((id) => !nodeIds.has(String(id))))) {
          diagnostics.push("graph preset stageNodeIds must parallel stages and name existing nodes");
        }
      }
      if (preset.categories !== undefined && (!Array.isArray(preset.categories) || preset.categories.length > 16
        || !preset.categories.every((category) => Boolean(boundedText(category, 100)))
        || new Set(preset.categories).size !== preset.categories.length)) diagnostics.push("graph preset categories must be at most 16 unique bounded strings");
    }
  }
  return diagnostics;
}

function designerMetadataProblems(graph: Graph): string[] {
  const diagnostics: string[] = [];
  const preset = isObject(graph.preset) ? graph.preset as unknown as Record<string, unknown> : undefined;
  if (!preset) return ["designer graph requires complete preset metadata"];
  if (!["adaptive", "balanced", "deliberation", "confidence", "throughput", "resilience", "direct"].includes(String(preset.intent))
    || !boundedText(preset.summary, 4_000) || !boundedText(preset.recommendedFor, 4_000)
    || !["minimal", "low", "moderate", "high", "adaptive"].includes(String(preset.cost))
    || !["fast", "moderate", "deliberate", "adaptive"].includes(String(preset.latency))
    || !["off", "passive", "selective", "intensive"].includes(String(preset.learning))) {
    diagnostics.push("designer graph requires complete bounded intent, summary, recommendation, cost, latency, and learning metadata");
  }
  if (!Array.isArray(preset.categories) || preset.categories.length === 0) diagnostics.push("designer graph requires at least one preset category tag");
  if (!Array.isArray(preset.stages) || !Array.isArray(preset.stageNodeIds) || preset.stageNodeIds.length !== preset.stages.length) {
    diagnostics.push("designer graph requires preset stages and parallel stageNodeIds");
  } else {
    const nodeIds = new Set(graph.nodes.filter(isObject).map((node) => node.id).filter((id): id is string => typeof id === "string"));
    for (const stage of preset.stageNodeIds) {
      if (!Array.isArray(stage) || stage.length === 0 || stage.some((id) => typeof id !== "string" || !nodeIds.has(id))) {
        diagnostics.push("designer graph stageNodeIds must name at least one existing node per stage");
        break;
      }
    }
  }
  if (!Array.isArray(graph.postures) || graph.postures.length < 2 || graph.postures.length > 4) {
    diagnostics.push("designer graph requires 2–4 valid postures");
  }
  return diagnostics;
}

export function parseStewardEnvelope(text: string): { envelope?: StewardEnvelope; diagnostics: string[] } {
  if (Buffer.byteLength(text, "utf8") > MAX_MACHINE_OUTPUT_BYTES) {
    return { diagnostics: ["steward output exceeds the host byte limit"] };
  }
  const matched = text.trim().match(/^<flow-steward>\s*([\s\S]*?)\s*<\/flow-steward>$/i);
  if (!matched?.[1]) return { diagnostics: ["steward did not return exactly one <flow-steward> JSON envelope"] };
  let decoded: unknown;
  try { decoded = JSON.parse(matched[1]); }
  catch { return { diagnostics: ["the <flow-steward> envelope did not contain valid JSON"] }; }
  const diagnostics: string[] = [];
  for (const source of [decoded]) {
    if (!isObject(source)) continue;
    const keys = Object.keys(source);
    if (keys.some((key) => !["verdict", "knobPatches", "structuralGraph", "rationale", "evidenceCited"].includes(key))) {
      diagnostics.push("steward envelope contains unsupported fields");
      continue;
    }
    if (!["healthy", "tune", "repair", "redesign"].includes(String(source.verdict))) {
      diagnostics.push("steward verdict is invalid");
      continue;
    }
    if (!Array.isArray(source.knobPatches) || source.knobPatches.length > 32) {
      diagnostics.push("steward knobPatches must be an array of at most 32 patches");
      continue;
    }
    const patches: StewardEnvelope["knobPatches"] = [];
    let malformed = false;
    for (const patch of source.knobPatches) {
      if (!isObject(patch) || typeof patch.nodeId !== "string" || !isObject(patch.config)
        || Object.keys(patch.config).length === 0 || Object.keys(patch.config).length > 16) {
        malformed = true;
        break;
      }
      patches.push({ nodeId: patch.nodeId, config: patch.config });
    }
    if (malformed) { diagnostics.push("steward knob patch is malformed"); continue; }
    const rationale = boundedText(source.rationale, 16_000);
    const sourceEvidence = Array.isArray(source.evidenceCited) ? source.evidenceCited : undefined;
    const evidenceCited = sourceEvidence
      ? sourceEvidence.map((item) => boundedText(item, 2_000)).filter((item): item is string => Boolean(item)).slice(0, 64)
      : undefined;
    if (!rationale || !evidenceCited || !sourceEvidence || evidenceCited.length === 0 || evidenceCited.length !== sourceEvidence.length) {
      diagnostics.push("steward rationale/evidenceCited is malformed");
      continue;
    }
    if (source.structuralGraph !== null && !graphLike(source.structuralGraph)) {
      diagnostics.push("steward structuralGraph must be a complete graph or null");
      continue;
    }
    if (source.verdict === "healthy" && (patches.length > 0 || source.structuralGraph !== null)) {
      diagnostics.push("a healthy steward verdict cannot carry graph changes");
      continue;
    }
    return {
      envelope: {
        verdict: source.verdict as StewardEnvelope["verdict"],
        knobPatches: patches,
        structuralGraph: source.structuralGraph as Graph | null,
        rationale,
        evidenceCited,
      },
      diagnostics,
    };
  }
  return { diagnostics: diagnostics.length ? diagnostics : ["no valid <flow-steward> JSON envelope was found"] };
}

export function validateMachineKnobPatches(
  graph: Graph,
  patches: Array<{ nodeId: string; config: Record<string, unknown> }>,
): { graph?: Graph; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const nodes = new Set(graph.nodes.map((node) => node.id));
  for (const patch of patches) {
    if (!nodes.has(patch.nodeId)) diagnostics.push(`patch names unknown node “${patch.nodeId}”`);
    for (const key of Object.keys(patch.config)) {
      if (!POSTURE_PATCH_KEYS.has(key)) diagnostics.push(`patch key “${key}” is outside the posture allowlist`);
    }
  }
  if (diagnostics.length) return { diagnostics };
  const candidate = applyGraphConfigPatches(graph, patches);
  try {
    diagnostics.push(...validateRoutingGraph(candidate).filter((item) => item.severity === "error").map((item) => item.message));
    diagnostics.push(...validateGraphPostures(candidate));
  } catch {
    diagnostics.push("machine knob patch produced a malformed graph configuration");
  }
  return diagnostics.length ? { diagnostics } : { graph: candidate, diagnostics: [] };
}

function machineStructuralProblems(base: Graph | undefined, candidate: Graph): string[] {
  const diagnostics = machineGraphShapeProblems(candidate);
  if (diagnostics.length) return [...new Set(diagnostics)];
  if (candidate.evolutionExempt) diagnostics.push("machine-authored graphs cannot opt out of stewardship");
  if (candidate.nodes.length > MAX_MACHINE_GRAPH_NODES) diagnostics.push(`graph exceeds ${MAX_MACHINE_GRAPH_NODES} nodes`);
  if (candidate.edges.length > MAX_MACHINE_GRAPH_EDGES) diagnostics.push(`graph exceeds ${MAX_MACHINE_GRAPH_EDGES} edges`);
  const baseNodes = new Map((base?.nodes ?? []).map((node) => [node.id, node]));
  const candidateNodeIds = new Set(candidate.nodes.map((node) => node.id));
  for (const before of base?.nodes ?? []) {
    if (candidateNodeIds.has(before.id)) continue;
    for (const key of FORBIDDEN_MACHINE_CONFIG_KEYS) {
      if (before.config[key] !== undefined) diagnostics.push(`machine-authored graph removes node “${before.id}” carrying forbidden ${key}`);
    }
    for (const path of FORBIDDEN_MACHINE_CONFIG_PATHS) {
      const [holder, leaf] = path.split(".") as [keyof Graph["nodes"][number]["config"], string | undefined];
      const holderValue = before.config[holder];
      const value = leaf && isObject(holderValue) ? (holderValue as Record<string, unknown>)[leaf] : holderValue;
      if (value !== undefined) diagnostics.push(`machine-authored graph removes node “${before.id}” carrying forbidden ${path}`);
    }
  }
  for (const node of candidate.nodes) {
    const before = baseNodes.get(node.id);
    for (const key of Object.keys(node.config)) {
      if (!MACHINE_CONFIG_KEYS.has(key)) diagnostics.push(`machine-authored graph uses unsupported config key “${key}” on node “${node.id}”`);
    }
    for (const key of FORBIDDEN_MACHINE_CONFIG_KEYS) {
      const afterValue = node.config[key];
      const beforeValue = before?.config[key];
      const changed = before
        ? afterValue === undefined || beforeValue === undefined
          ? afterValue !== beforeValue
          : canonicalJson(afterValue) !== canonicalJson(beforeValue)
        : afterValue !== undefined;
      if (changed) {
        diagnostics.push(`machine-authored graph changes forbidden ${key} on node “${node.id}”`);
      }
    }
    for (const path of FORBIDDEN_MACHINE_CONFIG_PATHS) {
      const [holder, leaf] = path.split(".") as [keyof Graph["nodes"][number]["config"], string | undefined];
      const afterHolder = node.config[holder];
      const beforeHolder = before?.config[holder];
      const afterValue = leaf && isObject(afterHolder) ? (afterHolder as Record<string, unknown>)[leaf] : afterHolder;
      const beforeValue = leaf && isObject(beforeHolder) ? (beforeHolder as Record<string, unknown>)[leaf] : beforeHolder;
      const changed = afterValue === undefined || beforeValue === undefined
        ? afterValue !== beforeValue
        : canonicalJson(afterValue) !== canonicalJson(beforeValue);
      if (changed) diagnostics.push(`machine-authored graph changes forbidden ${path} on node “${node.id}”`);
    }
  }
  try {
    diagnostics.push(...validateRoutingGraph(candidate).filter((item) => item.severity === "error").map((item) => item.message));
    diagnostics.push(...validateGraphPostures(candidate));
  } catch {
    diagnostics.push("machine-authored graph contains a malformed node configuration");
  }
  return [...new Set(diagnostics)];
}

function customCopyId(base: Graph, projectId?: string): string {
  const existing = listGraphs(projectId).find((graph) => graph.sourceGraphId === base.id && graph.projectId === projectId);
  if (existing) return existing.id;
  const suffix = projectId ? projectId.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 24) : "global";
  const seed = `${base.id}-${suffix}-custom`.replace(/[^a-z0-9._-]+/gi, "-").slice(0, 100);
  if (!getGraph(seed)) return seed;
  return `${seed}-${sha256(`${base.id}:${projectId ?? "global"}`).slice(0, 8)}`;
}

export function customizeGraphForProject(base: Graph, projectId: string): Graph {
  if (!getProject(projectId)) throw new Error("project not found");
  if (base.projectId === projectId && !base.builtin) return base;
  if (base.projectId) throw new Error("only builtin or global flows can be customized into another project scope");
  const id = customCopyId(base, projectId);
  const existing = getGraph(id);
  if (existing && !existing.builtin && existing.projectId === projectId && existing.sourceGraphId === base.id) {
    return existing;
  }
  return {
    ...structuredClone(base),
    id,
    name: `${base.name} · ${getProject(projectId)!.name}`,
    builtin: false,
    projectId,
    sourceGraphId: base.id,
    evolutionStatus: "active",
  };
}

function customizeBuiltin(base: Graph, projectId?: string): Graph {
  if (projectId) return customizeGraphForProject(base, projectId);
  const id = customCopyId(base);
  const existing = getGraph(id);
  if (existing && !existing.builtin && !existing.projectId && existing.sourceGraphId === base.id) return existing;
  return {
    ...structuredClone(base),
    id,
    name: `${base.name} · Custom`,
    builtin: false,
    sourceGraphId: base.id,
    evolutionStatus: "active",
  };
}

function normalizeStructuralCandidate(base: Graph, candidate: Graph, projectId?: string): Graph {
  const identity = base.builtin
    ? { id: customCopyId(base, projectId), name: `${candidate.name || base.name} · Custom`, sourceGraphId: base.id }
    : { id: base.id, name: candidate.name, sourceGraphId: base.sourceGraphId };
  return {
    ...structuredClone(candidate),
    ...identity,
    builtin: false,
    evolutionExempt: false,
    ...(base.builtin && projectId ? { projectId } : base.projectId ? { projectId: base.projectId } : {}),
    evolutionStatus: "active",
  };
}

function proposalId(input: unknown): string {
  return `flowprop_${sha256(canonicalJson({ input, nonce: randomUUID() }))}`;
}

function recordProposal(input: Omit<FlowProposal, "proposalId" | "createdAt" | "updatedAt">, at = Date.now()): FlowProposal {
  const proposal: FlowProposal = { ...input, proposalId: proposalId(input), createdAt: at, updatedAt: at };
  saveFlowProposal(proposal);
  return proposal;
}

function targetGraphSha256(graph: Graph): string | null {
  const current = getGraph(graph.id);
  return current ? graphSha256(current) : null;
}

function rejectedProposal(input: {
  marker: Extract<EvolutionMarker, { kind: "steward" }>;
  taskId: string;
  diagnostics: string[];
  rationale?: string;
  evidenceDigest?: string;
}): FlowProposal {
  const graph = getGraph(input.marker.graphId);
  const proposalProjectId = graph?.projectId ?? (graph?.builtin ? input.marker.projectId : undefined);
  return recordProposal({
    graphId: input.marker.graphId,
    scope: proposalProjectId ? "project" : "global",
    ...(proposalProjectId ? { projectId: proposalProjectId } : {}),
    taskId: input.taskId,
    authoredBy: "steward",
    kind: "structural",
    verdict: "repair",
    status: "rejected",
    rationale: input.rationale ?? "Machine-authored steward output failed host admission.",
    evidenceCited: [],
    evidenceDigest: input.evidenceDigest ?? sha256(canonicalJson(input.diagnostics)),
    diagnostics: input.diagnostics,
  });
}

function settleStewardRun(run: RunRecord, marker: Extract<EvolutionMarker, { kind: "steward" }>): EvolutionRunSettlement {
  const target = getGraph(marker.graphId);
  if (!target) {
    const rejected = rejectedProposal({ marker, taskId: run.id, diagnostics: ["target flow no longer exists"] });
    return { outcome: "needs_operator", message: "Target flow no longer exists.", proposalIds: [rejected.proposalId], revisionIds: [] };
  }
  if (target.evolutionExempt) {
    const rejected = rejectedProposal({ marker, taskId: run.id, diagnostics: ["meta-flows are steward-exempt"] });
    return { outcome: "needs_operator", message: "Meta-flows cannot tune themselves.", proposalIds: [rejected.proposalId], revisionIds: [] };
  }
  if (graphSha256(target) !== marker.baseSha256) {
    const rejected = rejectedProposal({ marker, taskId: run.id, diagnostics: ["target flow changed after steward admission; regenerate against the latest revision"] });
    return { outcome: "needs_operator", message: "The target flow changed while the steward was running.", proposalIds: [rejected.proposalId], revisionIds: [] };
  }
  if (!marker.manual) {
    const context = projectPolicy(marker.projectId);
    const due = assessFlowDue({
      graphId: target.id,
      projectKey: target.projectId ? context.projectKey : undefined,
      dueRuns: context.project?.flowStewardDueRuns,
      maxAgeDays: context.project?.flowStewardMaxAgeDays,
    });
    if (!due.due) {
      return {
        outcome: "delivered",
        message: "Scheduled flow check found no post-revision evidence threshold due; no proposal or revision was recorded.",
        proposalIds: [],
        revisionIds: [],
      };
    }
  }
  const parsed = parseStewardEnvelope(run.finalOutput);
  if (!parsed.envelope) {
    const rejected = rejectedProposal({ marker, taskId: run.id, diagnostics: parsed.diagnostics });
    return { outcome: "needs_operator", message: parsed.diagnostics.join("; "), proposalIds: [rejected.proposalId], revisionIds: [] };
  }
  const envelope = parsed.envelope;
  const evidenceDigest = sha256(canonicalJson({ evidence: envelope.evidenceCited, baseSha256: marker.baseSha256 }));
  const { policy } = projectPolicy(marker.projectId);
  const proposals: FlowProposal[] = [];
  const revisions: FlowRevision[] = [];

  const knobBase = target.builtin ? customizeBuiltin(target, marker.projectId) : target;
  const admittedKnobs = validateMachineKnobPatches(knobBase, envelope.knobPatches);
  if (admittedKnobs.diagnostics.length) {
    const rejected = rejectedProposal({ marker, taskId: run.id, diagnostics: admittedKnobs.diagnostics, rationale: envelope.rationale, evidenceDigest });
    proposals.push(rejected);
  } else if (envelope.knobPatches.length > 0 && admittedKnobs.graph) {
    const graph = admittedKnobs.graph;
    if (policy === "manual") {
      proposals.push(recordProposal({
        graphId: target.id,
        scope: graphScope(graph),
        ...(graph.projectId ? { projectId: graph.projectId } : {}),
        taskId: run.id,
        authoredBy: "steward",
        kind: "knob",
        verdict: envelope.verdict,
        status: "pending",
        rationale: envelope.rationale,
        evidenceCited: envelope.evidenceCited,
        evidenceDigest,
        baseGraphSha256: graphSha256(target),
        targetGraphSha256: targetGraphSha256(graph),
        knobPatches: envelope.knobPatches,
        structuralGraph: graph,
      }));
    } else {
      const saved = saveGraphRevision({ graph, authoredBy: { kind: "steward", taskId: run.id }, reason: envelope.rationale, evidenceDigest, patchSummary: `${envelope.knobPatches.length} admitted knob patch${envelope.knobPatches.length === 1 ? "" : "es"}` });
      revisions.push(saved.revision);
    }
  }

  if (envelope.structuralGraph) {
    let candidate = normalizeStructuralCandidate(target, envelope.structuralGraph, marker.projectId);
    const shapeProblems = machineGraphShapeProblems(candidate);
    const candidateNodeIds = new Set(candidate.nodes.filter(isObject).map((node) => node.id).filter((id): id is string => typeof id === "string"));
    const missingPatchNodes = envelope.knobPatches.filter((patch) => !candidateNodeIds.has(patch.nodeId));
    if (shapeProblems.length === 0 && missingPatchNodes.length === 0 && envelope.knobPatches.length > 0) {
      candidate = applyGraphConfigPatches(candidate, envelope.knobPatches);
    }
    const structuralBase = getGraph(candidate.id) ?? target;
    const diagnostics = [
      ...missingPatchNodes.map((patch) => `structural graph removed knob-patched node “${patch.nodeId}”`),
      ...(shapeProblems.length ? shapeProblems : machineStructuralProblems(structuralBase, candidate)),
    ];
    if (diagnostics.length) {
      proposals.push(rejectedProposal({ marker, taskId: run.id, diagnostics, rationale: envelope.rationale, evidenceDigest }));
    } else if (policy === "autonomous") {
      const saved = saveGraphRevision({ graph: candidate, authoredBy: { kind: "steward", taskId: run.id }, reason: envelope.rationale, evidenceDigest, patchSummary: diffSummary(structuralBase, candidate) });
      revisions.push(saved.revision);
    } else {
      proposals.push(recordProposal({
        graphId: revisions.length > 0 ? candidate.id : target.id,
        scope: graphScope(candidate),
        ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
        taskId: run.id,
        authoredBy: "steward",
        kind: "structural",
        verdict: envelope.verdict,
        status: "pending",
        rationale: envelope.rationale,
        evidenceCited: envelope.evidenceCited,
        evidenceDigest,
        baseGraphSha256: graphSha256(revisions.at(-1)?.graph ?? target),
        targetGraphSha256: targetGraphSha256(candidate),
        structuralGraph: candidate,
      }));
    }
  }

  if (envelope.verdict === "healthy" && envelope.knobPatches.length === 0 && !envelope.structuralGraph) {
    const graph = target.builtin
      ? customizeBuiltin(target, marker.projectId)
      : target;
    if (policy === "manual") {
      proposals.push(recordProposal({
        graphId: target.id,
        scope: graphScope(graph),
        ...(graph.projectId ? { projectId: graph.projectId } : {}),
        taskId: run.id,
        authoredBy: "steward",
        kind: "knob",
        verdict: "healthy",
        status: "pending",
        rationale: envelope.rationale,
        evidenceCited: envelope.evidenceCited,
        evidenceDigest,
        baseGraphSha256: graphSha256(target),
        targetGraphSha256: targetGraphSha256(graph),
        knobPatches: [],
        structuralGraph: graph,
      }));
    } else {
      const saved = saveGraphRevision({ graph, authoredBy: { kind: "steward", taskId: run.id }, reason: envelope.rationale, evidenceDigest, patchSummary: "steward health review: no change" });
      revisions.push(saved.revision);
    }
  }

  const rejected = proposals.filter((proposal) => proposal.status === "rejected");
  const successful = revisions.length > 0 || proposals.some((proposal) => proposal.status === "pending");
  return {
    outcome: successful && rejected.length === 0 ? "delivered" : "needs_operator",
    message: revisions.length
      ? `Applied ${revisions.length} recorded flow revision${revisions.length === 1 ? "" : "s"}.`
      : proposals.some((proposal) => proposal.status === "pending")
        ? `Recorded ${proposals.filter((proposal) => proposal.status === "pending").length} pending flow proposal${proposals.length === 1 ? "" : "s"}.`
        : rejected.map((proposal) => proposal.diagnostics?.join("; ")).filter(Boolean).join("; ") || "No admitted steward change.",
    proposalIds: proposals.map((proposal) => proposal.proposalId),
    revisionIds: revisions.map((revision) => revision.revisionId),
  };
}

function designCandidatesFromValue(value: unknown): Array<{ graph: Graph; rationale: string }> {
  const output: Array<{ graph: Graph; rationale: string }> = [];
  const visit = (candidate: unknown): void => {
    if (graphLike(candidate)) { output.push({ graph: candidate, rationale: "Complete machine-authored graph candidate." }); return; }
    if (!isObject(candidate)) return;
    if (graphLike(candidate.graph)) {
      output.push({ graph: candidate.graph, rationale: boundedText(candidate.rationale, 16_000) ?? "Complete machine-authored graph candidate." });
    }
    if (Array.isArray(candidate.candidates)) candidate.candidates.slice(0, 16).forEach(visit);
  };
  for (const parsed of JSONCandidates(typeof value === "string" ? value : canonicalJson(value))) visit(parsed);
  return output;
}

export function parseDesignerCandidates(run: Pick<RunRecord, "finalOutput" | "events">): Array<{ graph: Graph; rationale: string }> {
  const candidates = designCandidatesFromValue(run.finalOutput);
  for (const event of run.events) {
    if (event.type !== "routing-value" || event.port !== "results" || !isObject(event.value) || !Array.isArray(event.value.items)) continue;
    for (const item of event.value.items.slice(0, 16)) {
      if (!isObject(item) || !isObject(item.value) || typeof item.value.output !== "string") continue;
      candidates.push(...designCandidatesFromValue(item.value.output));
    }
  }
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const digest = graphSha256(candidate.graph);
    if (seen.has(digest)) return false;
    seen.add(digest);
    return true;
  }).slice(0, 32);
}

function designerGraphId(graph: Graph, projectId: string, taskId: string): string {
  const slug = (graph.id || graph.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "designed-flow";
  const scoped = `${slug}-${projectId.replace(/[^a-z0-9]+/gi, "-").slice(0, 20)}`.slice(0, 96);
  return getGraph(scoped) ? `${scoped}-${taskId.replace(/-/g, "").slice(0, 8)}` : scoped;
}

function settleDesignerRun(run: RunRecord, marker: Extract<EvolutionMarker, { kind: "designer" }>): EvolutionRunSettlement {
  const project = getProject(marker.projectId);
  if (!project) return { outcome: "needs_operator", message: "Designer project no longer exists.", proposalIds: [], revisionIds: [] };
  const candidates = parseDesignerCandidates(run);
  const rejected: FlowProposal[] = [];
  const admitted: Array<{ graph: Graph; rationale: string }> = [];
  for (const candidate of candidates) {
    const graph: Graph = {
      ...structuredClone(candidate.graph),
      id: designerGraphId(candidate.graph, project.id, run.id),
      builtin: false,
      projectId: project.id,
      sourceGraphId: undefined,
      evolutionExempt: false,
      evolutionStatus: project.flowEvolution === "autonomous" ? "active" : "draft",
    };
    const diagnostics = machineStructuralProblems(undefined, graph);
    diagnostics.push(...designerMetadataProblems(graph));
    if (diagnostics.length) {
      rejected.push(recordProposal({
        graphId: graph.id,
        scope: "project",
        projectId: project.id,
        taskId: run.id,
        authoredBy: "designer",
        kind: "designer",
        verdict: "design",
        status: "rejected",
        rationale: candidate.rationale,
        evidenceCited: [],
        evidenceDigest: sha256(canonicalJson({ originalTaskSha256: marker.originalTaskSha256, graph: graphSha256(graph) })),
        structuralGraph: graph,
        diagnostics,
      }));
      continue;
    }
    admitted.push({ graph, rationale: candidate.rationale });
  }
  const selected = admitted[0];
  if (!selected) {
    if (rejected.length === 0) {
      rejected.push(recordProposal({
        graphId: "unsaved-designer-candidate",
        scope: "project",
        projectId: project.id,
        taskId: run.id,
        authoredBy: "designer",
        kind: "designer",
        verdict: "design",
        status: "rejected",
        rationale: "No complete graph envelope was found.",
        evidenceCited: [],
        evidenceDigest: sha256(marker.originalTaskSha256),
        diagnostics: ["no compiling designer candidate; zero graphs saved"],
      }));
    }
    return { outcome: "needs_operator", message: "No designer candidate passed host compilation; zero graphs were saved.", proposalIds: rejected.map((item) => item.proposalId), revisionIds: [] };
  }
  const evidenceDigest = sha256(canonicalJson({ originalTaskSha256: marker.originalTaskSha256, graph: graphSha256(selected.graph) }));
  const saved = saveGraphRevision({
    graph: selected.graph,
    authoredBy: { kind: "designer", taskId: run.id },
    reason: selected.rationale,
    evidenceDigest,
    patchSummary: "compiled prompt-designed project flow",
  });
  const proposals = [...rejected];
  if (project.flowEvolution !== "autonomous") {
    proposals.push(recordProposal({
      graphId: saved.graph.id,
      scope: "project",
      projectId: project.id,
      taskId: run.id,
      authoredBy: "designer",
      kind: "designer",
      verdict: "design",
      status: "pending",
      rationale: selected.rationale,
      evidenceCited: [`compiled graph ${saved.revision.graphSha256}`],
      evidenceDigest,
      baseGraphSha256: saved.revision.graphSha256,
      targetGraphSha256: saved.revision.graphSha256,
      structuralGraph: { ...saved.graph, evolutionStatus: "active" },
    }));
  }
  return {
    outcome: "delivered",
    message: project.flowEvolution === "autonomous"
      ? `Saved and activated ${saved.graph.name}.`
      : `Saved ${saved.graph.name} as a compiled draft pending operator activation.`,
    proposalIds: proposals.map((item) => item.proposalId),
    revisionIds: [saved.revision.revisionId],
  };
}

/** Called at the task terminal boundary before the run-end event is committed. */
export function settleFlowEvolutionRun(run: RunRecord): EvolutionRunSettlement | undefined {
  const marker = markerFromPrompt(run.prompt);
  if (!marker) return undefined;
  if (run.status !== "ok") return { outcome: "needs_operator", message: "Flow evolution task did not complete successfully.", proposalIds: [], revisionIds: [] };
  return marker.kind === "steward" ? settleStewardRun(run, marker) : settleDesignerRun(run, marker);
}

export function applyFlowProposal(id: string, at = Date.now()): { proposal: FlowProposal; revision: FlowRevision; graph: Graph } {
  const proposal = getFlowProposal(id);
  if (!proposal) throw new Error("flow proposal not found");
  if (proposal.status !== "pending") throw new Error(`flow proposal is ${proposal.status}`);
  const current = getGraph(proposal.graphId);
  if (proposal.baseGraphSha256 && (!current || graphSha256(current) !== proposal.baseGraphSha256)) {
    throw new Error("flow proposal is stale because the target changed or disappeared after it was authored");
  }
  let graph: Graph | undefined = proposal.structuralGraph ? structuredClone(proposal.structuralGraph) : undefined;
  if (!graph && proposal.knobPatches && current) graph = validateMachineKnobPatches(current, proposal.knobPatches).graph;
  if (!graph) throw new Error("flow proposal has no admitted graph payload");
  if (proposal.targetGraphSha256 !== undefined) {
    const target = getGraph(graph.id);
    const targetDigest = target ? graphSha256(target) : null;
    if (targetDigest !== proposal.targetGraphSha256) {
      throw new Error("flow proposal is stale because its write target changed after it was authored");
    }
  }
  const writeTarget = getGraph(graph.id);
  const diagnostics = proposal.kind === "knob"
    ? validateMachineKnobPatches(writeTarget ?? current ?? graph, proposal.knobPatches ?? []).diagnostics
    : machineStructuralProblems(writeTarget ?? current, graph);
  if (diagnostics.length) throw new Error(`proposal no longer passes host admission: ${diagnostics.join("; ")}`);
  const saved = saveGraphRevision({
    graph,
    authoredBy: proposal.authoredBy === "designer" ? { kind: "designer", taskId: proposal.taskId } : { kind: "steward", taskId: proposal.taskId },
    reason: proposal.rationale,
    evidenceDigest: proposal.evidenceDigest,
    patchSummary: proposal.kind === "knob" ? `${proposal.knobPatches?.length ?? 0} operator-approved knob patches` : diffSummary(current, graph),
    at,
  });
  const applied: FlowProposal = { ...proposal, status: "applied", appliedRevisionId: saved.revision.revisionId, updatedAt: at };
  saveFlowProposal(applied);
  return { proposal: applied, revision: saved.revision, graph: saved.graph };
}

export function dismissFlowProposal(id: string, at = Date.now()): FlowProposal {
  const proposal = getFlowProposal(id);
  if (!proposal) throw new Error("flow proposal not found");
  if (proposal.status !== "pending") throw new Error(`flow proposal is ${proposal.status}`);
  const dismissed: FlowProposal = { ...proposal, status: "dismissed", updatedAt: at };
  saveFlowProposal(dismissed);
  return dismissed;
}

export function rollbackFlowRevision(revisionId: string, reason?: string): { graph: Graph; revision: FlowRevision } {
  const target = getFlowRevision(revisionId);
  if (!target) throw new Error("flow revision not found");
  return saveGraphRevision({
    graph: { ...structuredClone(target.graph), builtin: false },
    authoredBy: { kind: "operator" },
    reason: reason ?? `Rollback to ${revisionId}`,
    evidenceDigest: target.evidenceDigest,
    patchSummary: `rollback to ${revisionId}`,
  });
}

function subsequentOutcomeSummary(revision: FlowRevision, all: RunRecord[], nextRevisionAt?: number): {
  runs: number;
  deliveredRate: number;
  beforeRuns: number;
  beforeDeliveredRate?: number;
} | undefined {
  const runs = all
    .filter((run) => {
      const at = run.endedAt ?? run.updatedAt ?? run.startedAt;
      return at > revision.createdAt && (nextRevisionAt === undefined || at <= nextRevisionAt);
    });
  if (runs.length < 3) return undefined;
  const before = all
    .filter((run) => (run.endedAt ?? run.updatedAt ?? run.startedAt) <= revision.createdAt)
    .sort((left, right) => (left.endedAt ?? left.startedAt) - (right.endedAt ?? right.startedAt))
    .slice(-runs.length);
  return {
    runs: runs.length,
    deliveredRate: rates(runs).deliveredRate,
    beforeRuns: before.length,
    ...(before.length ? { beforeDeliveredRate: rates(before).deliveredRate } : {}),
  };
}

export function flowEvolutionView(graphId: string, projectId?: string): {
  graph: Graph;
  policy: FlowEvolutionPolicy;
  due: FlowDueAssessment;
  tuning: FlowTuningReport;
  revisions: Array<FlowRevision & { subsequent?: { runs: number; deliveredRate: number; beforeRuns: number; beforeDeliveredRate?: number } }>;
  proposals: FlowProposal[];
} {
  const graph = getGraph(graphId);
  if (!graph) throw new Error("flow not found");
  const effectiveProjectId = projectId ?? graph.projectId;
  const { project, policy, projectKey } = projectPolicy(effectiveProjectId);
  const evidenceProjectKey = graph.projectId ? projectKey : undefined;
  if (graph.projectId && graph.projectId !== project?.id) throw new Error("project flow is outside the selected project");
  const revisions = listFlowRevisions(graph.id, 200);
  const outcomeRuns = relevantRuns(graph.id, evidenceProjectKey);
  return {
    graph,
    policy,
    due: assessFlowDue({
      graphId: graph.id,
      projectKey: evidenceProjectKey,
      dueRuns: project?.flowStewardDueRuns,
      maxAgeDays: project?.flowStewardMaxAgeDays,
    }),
    tuning: buildFlowTuningReport({ graphId: graph.id, projectKey: evidenceProjectKey }),
    revisions: revisions.map((revision, index) => {
      const subsequent = subsequentOutcomeSummary(revision, outcomeRuns, revisions[index - 1]?.createdAt);
      return { ...revision, ...(subsequent ? { subsequent } : {}) };
    }),
    proposals: listFlowProposals({
      graphId: graph.id,
      ...(graph.projectId ? { projectId: graph.projectId } : graph.builtin && effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      limit: 300,
    }),
  };
}
