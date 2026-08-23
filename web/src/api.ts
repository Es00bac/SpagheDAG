// Thin REST client for the SpagheDAG backend (CONTRACT.md §REST).
// Every call throws an Error with a readable message; callers catch and
// render the failure inline so the UI stays usable when the server is down.

import type {
  AppliedTaskCommand,
} from "./taskCommands";
import {
  createTaskCommandUuid,
  dispatchTaskCommand,
} from "./taskCommands";
import { parseRunInstructionResolution } from "./instructions";
import { parseTaskEventEnvelope, type RawTaskEvent } from "./taskEvents";
import { parseTaskControlView } from "./taskControl";
import {
  parseTaskContextRevisionDetail,
  parseTaskContextView,
  parseTaskGoalDetail,
  parseTaskGoalList,
  parseTaskLineageView,
} from "./sessionLifecycle";
import {
  parseExtensionCatalog,
  parseExtensionDetail,
  parseExtensionInvocations,
} from "./extensions";
import { parseMcpCatalog, parseMcpServerResponse } from "./mcp";
import {
  parsePluginCatalog,
  parsePluginDetailResource,
  parsePluginInspection,
  parsePluginInspectionRequest,
  parsePluginRevisionResource,
  parseTaskPluginCatalog,
} from "./plugins";
import {
  parseAutomationList,
  parseAutomationNotificationList,
  parseAutomationOccurrence,
  parseAutomationOccurrenceList,
  parseAutomationRecord,
  parseAutomationRevision,
  parseAutomationSchedulePreview,
  parseAutomationTaskProvenance,
} from "./automations";
import {
  parseTaskHookActivationDetail,
  parseTaskHookActivationList,
  parseTaskHookView,
} from "./hooks";
import {
  parseAgentProfileCatalog,
  parseAgentProfileDetailResource,
  parseAgentProfileRevisionResource,
  parseTaskAgentProfileCatalog,
} from "./agentProfiles";
import type {
  AgentProfileCatalog,
  AgentProfileDetailResource,
  AgentProfileRevisionResource,
  AgentProfileSelection,
  AmbientMcpCandidate,
  AutomationListView,
  AutomationNotificationListView,
  AutomationOccurrenceListView,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationRevisionView,
  AutomationScheduleInput,
  AutomationSchedulePreviewView,
  BrowserAction,
  BrowserSnapshot,
  Graph,
  KnowledgeEntry,
  KnowledgeKind,
  KnowledgeOverview,
  KnowledgeScope,
  KnowledgeStatus,
  McpCatalog,
  McpSelection,
  McpServerEntry,
  PluginCatalog,
  PluginDetailResource,
  PluginInspection,
  PluginInspectionRequest,
  PluginLimits,
  PluginRevisionResource,
  PluginSelection,
  ProviderInfo,
  ProviderSchedule,
  ProjectIsolation,
  ProjectRecord,
  PromptCancelResult,
  PromptEnqueueResult,
  QueueAdmissionMutationResult,
  ResolvedTaskReference,
  RunInstructionResolution,
  RunRecord,
  RuntimeAuditRecord,
  RunSummary,
  SchedulerWorkItemRecord,
  EffectTransitionAudit,
  ExtensionCatalog,
  ExtensionDetailResponse,
  ExtensionInvocationsResponse,
  ExtensionSelection,
  FileCheckpointCreateResult,
  FileCheckpointDetail,
  FileCheckpointList,
  FileCheckpointRestoreResult,
  FlowEvolutionView,
  FlowFitResult,
  FlowProposal,
  FlowRevision,
  FlowTuningReport,
  GitCommitMutationResult,
  GitDiffScope,
  GitDiscardMutationResult,
  GitIndexMutationResult,
  GitMutationPreview,
  TerminalSnapshot,
  TaskGitDiff,
  TaskGitStatus,
  TaskCommandIntent,
  TaskPermissionMode,
  TaskReferenceInput,
  TaskEventEnvelope,
  TaskControlView,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskForkGoalInheritance,
  TaskForkResult,
  TaskGoalBudget,
  TaskGoalDetail,
  TaskGoalList,
  TaskGoalRecord,
  TaskGoalState,
  TaskGoalVerificationStatus,
  TaskHookActivationDetail,
  TaskHookActivationList,
  TaskHookView,
  TaskLineageView,
  TaskPluginCatalogView,
  TaskAgentProfileCatalogView,
  TurnInterruptResult,
  TaskTurnSteerResult,
  UploadReferenceMetadata,
  WorkspaceChanges,
  WorkspaceDiff,
  WorkspaceFile,
  WorkspaceTree,
} from "./types";

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      headers: init?.body ? { "Content-Type": "application/json" } : undefined,
      ...init,
    });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new Error("server unreachable (is the backend running on :4173?)");
  }
  if (!res.ok) {
    let detail = "";
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string | { code?: string; message?: string }; message?: string; code?: string };
      if (typeof body.error === "string") detail = body.error;
      else if (body.error) {
        detail = body.error.message ?? "";
        code = body.error.code;
      }
      detail ||= body.message ?? "";
      code ??= body.code;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiRequestError(res.status, `${res.status} ${res.statusText}${detail ? ` — ${detail}` : ""}`, code);
  }
  return (await res.json()) as T;
}

export function getProviders(): Promise<ProviderInfo[]> {
  return request<ProviderInfo[]>("/api/providers");
}

export function getScheduler(): Promise<ProviderSchedule[]> {
  return request<ProviderSchedule[]>("/api/scheduler");
}

export function clearProviderCooldown(provider: string): Promise<unknown> {
  return request<unknown>(`/api/scheduler/${encodeURIComponent(provider)}/clear`, {
    method: "POST",
  });
}

export async function listAutomations(filters: {
  status?: AutomationRecord["status"];
  projectId?: string;
  afterCursor?: number;
  beforeCursor?: number;
  limit?: number;
} = {}): Promise<AutomationListView> {
  if (filters.afterCursor !== undefined && filters.beforeCursor !== undefined) throw new Error("Automation pagination accepts either afterCursor or beforeCursor, not both");
  const value = await request<unknown>(`/api/automations${query({
    status: filters.status,
    projectId: filters.projectId,
    afterCursor: filters.afterCursor === undefined ? undefined : String(filters.afterCursor),
    beforeCursor: filters.beforeCursor === undefined ? undefined : String(filters.beforeCursor),
    limit: filters.limit === undefined ? undefined : String(filters.limit),
  })}`);
  return parseAutomationList(value, {
    order: filters.afterCursor === undefined ? "descending" : "ascending",
    ...(filters.afterCursor !== undefined ? { afterCursor: filters.afterCursor } : {}),
    ...(filters.beforeCursor !== undefined ? { beforeCursor: filters.beforeCursor } : {}),
  });
}

export async function getAutomation(automationId: string): Promise<AutomationRecord> {
  const value = await request<unknown>(`/api/automations/${encodeURIComponent(automationId)}`);
  return parseAutomationRecord(value, automationId);
}

export async function getAutomationRevision(automationId: string, definitionRevision: number): Promise<AutomationRevisionView> {
  const value = await request<unknown>(`/api/automations/${encodeURIComponent(automationId)}/revisions/${definitionRevision}`);
  return parseAutomationRevision(value, automationId, definitionRevision);
}

export async function listAutomationOccurrences(
  automationId: string,
  filters: { afterCursor?: number; beforeCursor?: number; limit?: number } = {},
): Promise<AutomationOccurrenceListView> {
  if (filters.afterCursor !== undefined && filters.beforeCursor !== undefined) throw new Error("Occurrence pagination accepts either afterCursor or beforeCursor, not both");
  const value = await request<unknown>(`/api/automations/${encodeURIComponent(automationId)}/occurrences${query({
    afterCursor: filters.afterCursor === undefined ? undefined : String(filters.afterCursor),
    beforeCursor: filters.beforeCursor === undefined ? undefined : String(filters.beforeCursor),
    limit: filters.limit === undefined ? undefined : String(filters.limit),
  })}`);
  return parseAutomationOccurrenceList(value, automationId, {
    order: filters.afterCursor === undefined ? "descending" : "ascending",
    ...(filters.afterCursor !== undefined ? { afterCursor: filters.afterCursor } : {}),
    ...(filters.beforeCursor !== undefined ? { beforeCursor: filters.beforeCursor } : {}),
  });
}

export async function getAutomationOccurrence(occurrenceId: string): Promise<AutomationOccurrenceRecord> {
  const value = await request<unknown>(`/api/automation-occurrences/${encodeURIComponent(occurrenceId)}`);
  return parseAutomationOccurrence(value, occurrenceId);
}

export async function previewAutomationSchedule(input: {
  schedule: AutomationScheduleInput;
  after?: number;
  count?: number;
}): Promise<AutomationSchedulePreviewView> {
  const value = await request<unknown>("/api/automations/schedule-preview", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return parseAutomationSchedulePreview(value);
}

export async function listAutomationNotifications(input: {
  actor: string;
  afterCursor?: number;
  beforeCursor?: number;
  unreadOnly?: boolean;
  limit?: number;
}): Promise<AutomationNotificationListView> {
  if (input.afterCursor !== undefined && input.beforeCursor !== undefined) throw new Error("Notification pagination accepts either afterCursor or beforeCursor, not both");
  const value = await request<unknown>(`/api/automation-notifications${query({
    actor: input.actor,
    afterCursor: input.afterCursor === undefined ? undefined : String(input.afterCursor),
    beforeCursor: input.beforeCursor === undefined ? undefined : String(input.beforeCursor),
    unreadOnly: input.unreadOnly === undefined ? undefined : String(input.unreadOnly),
    limit: input.limit === undefined ? undefined : String(input.limit),
  })}`);
  return parseAutomationNotificationList(value, input.actor, {
    order: input.afterCursor === undefined ? "descending" : "ascending",
    ...(input.afterCursor !== undefined ? { afterCursor: input.afterCursor } : {}),
    ...(input.beforeCursor !== undefined ? { beforeCursor: input.beforeCursor } : {}),
  });
}

export function getTemplates(): Promise<Graph[]> {
  return request<Graph[]>("/api/templates");
}

export function getGraphs(projectId?: string): Promise<Graph[]> {
  return request<Graph[]>(`/api/graphs${query({ projectId })}`);
}

export function getFlowFit(prompt: string, projectId?: string): Promise<FlowFitResult> {
  return request<FlowFitResult>("/api/flow-fit", {
    method: "POST",
    body: JSON.stringify({ prompt, projectId }),
  });
}

export function getFlowEvolution(graphId: string, projectId?: string): Promise<FlowEvolutionView> {
  return request<FlowEvolutionView>(`/api/graphs/${encodeURIComponent(graphId)}/evolution${query({ projectId })}`);
}

export function getFlowTuning(graphId: string, projectId?: string): Promise<FlowTuningReport> {
  return request<FlowTuningReport>(`/api/graphs/${encodeURIComponent(graphId)}/tuning${query({ projectId })}`);
}

export function tuneFlow(graphId: string, projectId?: string): Promise<{ graph: Graph; prompt: string }> {
  return request<{ graph: Graph; prompt: string }>(`/api/graphs/${encodeURIComponent(graphId)}/tune`, {
    method: "POST",
    body: JSON.stringify({ projectId }),
  });
}

export function designFlow(prompt: string, projectId: string): Promise<{ graph: Graph; prompt: string }> {
  return request<{ graph: Graph; prompt: string }>("/api/flow-design", {
    method: "POST",
    body: JSON.stringify({ prompt, projectId }),
  });
}

export function customizeFlow(graphId: string, projectId: string): Promise<{ graph: Graph; revision: FlowRevision }> {
  return request<{ graph: Graph; revision: FlowRevision }>(`/api/graphs/${encodeURIComponent(graphId)}/customize`, {
    method: "POST",
    body: JSON.stringify({ projectId }),
  });
}

export function scheduleFlowSteward(projectId: string, graphId: string, timezone?: string): Promise<{ graph: Graph; automation: AutomationRecord }> {
  return request<{ graph: Graph; automation: AutomationRecord }>(`/api/projects/${encodeURIComponent(projectId)}/flow-steward-automation`, {
    method: "POST",
    body: JSON.stringify({ graphId, timezone }),
  });
}

export function applyFlowProposal(proposalId: string): Promise<{ proposal: FlowProposal; revision: FlowRevision; graph: Graph }> {
  return request<{ proposal: FlowProposal; revision: FlowRevision; graph: Graph }>(`/api/flow-proposals/${encodeURIComponent(proposalId)}/apply`, { method: "POST" });
}

export function dismissFlowProposal(proposalId: string): Promise<FlowProposal> {
  return request<FlowProposal>(`/api/flow-proposals/${encodeURIComponent(proposalId)}/dismiss`, { method: "POST" });
}

export function rollbackFlowRevision(revisionId: string, reason?: string): Promise<{ graph: Graph; revision: FlowRevision }> {
  return request<{ graph: Graph; revision: FlowRevision }>(`/api/flow-revisions/${encodeURIComponent(revisionId)}/rollback`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

// The save endpoint may return the stored graph, { id }, or a bare ack;
// we surface whatever comes back and let the caller reconcile.
export function saveGraph(graph: Graph): Promise<unknown> {
  return request<unknown>("/api/graphs", {
    method: "POST",
    body: JSON.stringify(graph),
  });
}

export function deleteGraph(id: string): Promise<unknown> {
  return request<unknown>(`/api/graphs/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function getKnowledgeOverview(project?: string, q?: string): Promise<KnowledgeOverview> {
  return request<KnowledgeOverview>(`/api/knowledge/overview${query({ project, q })}`);
}

export function getKnowledgeEntry(id: string): Promise<KnowledgeEntry> {
  return request<KnowledgeEntry>(`/api/knowledge/${encodeURIComponent(id)}`);
}

export function createKnowledgeEntry(body: {
  scope?: KnowledgeScope;
  projectKey?: string;
  kind?: KnowledgeKind;
  title: string;
  body: string;
  tags?: string[];
  links?: string[];
  confidence?: number;
  status?: KnowledgeStatus;
}): Promise<KnowledgeEntry> {
  return request<KnowledgeEntry>("/api/knowledge", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateKnowledgeEntry(
  id: string,
  patch: Partial<Pick<KnowledgeEntry, "scope" | "projectKey" | "kind" | "title" | "body" | "tags" | "links" | "confidence" | "status">>,
): Promise<KnowledgeEntry> {
  return request<KnowledgeEntry>(`/api/knowledge/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

interface TaskStartBody {
  graphId?: string;
  graph?: Graph;
  prompt: string;
  projectId?: string;
  cwd?: string;
  permissionMode?: TaskPermissionMode;
  postureId?: string;
  references?: TaskReferenceInput[];
  extensions?: ExtensionSelection;
  mcp?: McpSelection;
  plugins?: PluginSelection;
  agentProfiles?: AgentProfileSelection;
}

/** Pure intent builder so the exact run-start payload stays testable. */
export function taskStartIntent(body: TaskStartBody): Extract<TaskCommandIntent, { type: "task.start" }> {
  return {
    type: "task.start",
    prompt: body.prompt,
    ...(body.graphId ? { graphId: body.graphId } : {}),
    ...(body.graph ? { graph: body.graph } : {}),
    ...(body.cwd ? { cwd: body.cwd } : {}),
    ...(body.projectId ? { projectId: body.projectId } : {}),
    ...(body.permissionMode ? { permissionMode: body.permissionMode } : {}),
    ...(body.postureId ? { postureId: body.postureId } : {}),
    ...(body.references?.length ? { references: body.references } : {}),
    ...(body.extensions ? { extensions: body.extensions } : {}),
    ...(body.mcp ? { mcp: body.mcp } : {}),
    ...(body.plugins ? { plugins: body.plugins } : {}),
    ...(body.agentProfiles ? { agentProfiles: body.agentProfiles } : {}),
  };
}

export function startRun(body: TaskStartBody): Promise<AppliedTaskCommand<{ runId: string; referenceIds: string[]; mcpDigest?: string; pluginDigest?: string; agentProfileDigest?: string }>> {
  const taskId = createTaskCommandUuid();
  return dispatchTaskCommand<{ runId?: string; referenceIds?: string[]; mcpDigest?: string; pluginDigest?: string; agentProfileDigest?: string }>({
    taskId,
    expectedRevision: 0,
    intent: taskStartIntent(body),
  }).then(({ value, receipt }) => ({
    value: {
      runId: value?.runId ?? taskId,
      referenceIds: value?.referenceIds ?? [],
      ...(typeof value?.mcpDigest === "string" ? { mcpDigest: value.mcpDigest } : {}),
      ...(typeof value?.pluginDigest === "string" ? { pluginDigest: value.pluginDigest } : {}),
      ...(typeof value?.agentProfileDigest === "string" ? { agentProfileDigest: value.agentProfileDigest } : {}),
    },
    receipt,
  }));
}

export async function getMcpCatalog(projectId?: string): Promise<McpCatalog> {
  const value = await request<unknown>(`/api/mcp${query({ projectId })}`);
  return parseMcpCatalog(value, projectId ? { projectId } : {});
}

function parseAmbientMcpCandidate(value: unknown): AmbientMcpCandidate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.name !== "string" || !row.name.trim()) return undefined;
  const transport = row.transport === "http" || row.transport === "sse" ? row.transport : "stdio";
  return {
    name: row.name,
    transport,
    ...(typeof row.command === "string" ? { command: row.command } : {}),
    ...(typeof row.url === "string" ? { url: row.url } : {}),
    args: Array.isArray(row.args) ? row.args.filter((item): item is string => typeof item === "string") : [],
    argsPreview: typeof row.argsPreview === "string" ? row.argsPreview : "",
    envReferences: Array.isArray(row.envReferences)
      ? row.envReferences.flatMap((item) => {
        if (typeof item !== "object" || item === null) return [];
        const reference = item as Record<string, unknown>;
        return typeof reference.name === "string"
          ? [{
            name: reference.name,
            valuePreview: typeof reference.valuePreview === "string" ? reference.valuePreview : "",
            secretShaped: reference.secretShaped === true,
          }]
          : [];
      })
      : [],
    sourcePath: typeof row.sourcePath === "string" ? row.sourcePath : "",
    source: row.source === "claude-project" || row.source === "codex-user" ? row.source : "claude-user",
    alreadyRegistered: row.alreadyRegistered === true,
    registrable: row.registrable !== false,
  };
}

export async function getMcpAmbientCandidates(): Promise<AmbientMcpCandidate[]> {
  const value = await request<unknown>("/api/mcp/ambient-candidates");
  if (typeof value !== "object" || value === null) return [];
  const candidates = (value as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((item) => {
    const parsed = parseAmbientMcpCandidate(item);
    return parsed ? [parsed] : [];
  });
}

export async function getMcpServer(serverId: string, projectId?: string): Promise<McpServerEntry> {
  const value = await request<unknown>(`/api/mcp/${encodeURIComponent(serverId)}${query({ projectId })}`);
  return parseMcpServerResponse(value, serverId).server;
}

export async function getRunMcp(taskId: string): Promise<McpCatalog> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(taskId)}/mcp`);
  return parseMcpCatalog(value, { taskId });
}

export async function getPluginCatalog(projectId?: string): Promise<PluginCatalog> {
  const value = await request<unknown>(`/api/plugins${query({ projectId })}`);
  return parsePluginCatalog(value, projectId);
}

export async function inspectPlugin(input: PluginInspectionRequest): Promise<PluginInspection> {
  const body = parsePluginInspectionRequest(input);
  const value = await request<unknown>("/api/plugins/inspections", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return parsePluginInspection(value);
}

export async function getPluginInspection(inspectionId: string): Promise<PluginInspection> {
  const value = await request<unknown>(`/api/plugins/inspections/${encodeURIComponent(inspectionId)}`);
  return parsePluginInspection(value, inspectionId);
}

export async function getPluginDetail(
  pluginId: string,
  limits: PluginLimits,
  projectId?: string,
): Promise<PluginDetailResource> {
  const value = await request<unknown>(`/api/plugins/${encodeURIComponent(pluginId)}${query({ projectId })}`);
  return parsePluginDetailResource(value, pluginId, limits);
}

export async function getPluginRevision(
  pluginId: string,
  revisionId: string,
  limits: PluginLimits,
  projectId?: string,
): Promise<PluginRevisionResource> {
  const value = await request<unknown>(`/api/plugins/${encodeURIComponent(pluginId)}/revisions/${encodeURIComponent(revisionId)}${query({ projectId })}`);
  return parsePluginRevisionResource(value, pluginId, revisionId, limits);
}

export async function getRunPlugins(taskId: string): Promise<TaskPluginCatalogView> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(taskId)}/plugins`);
  return parseTaskPluginCatalog(value, taskId);
}

export async function getAgentProfileCatalog(projectId?: string): Promise<AgentProfileCatalog> {
  const value = await request<unknown>(`/api/agent-profiles${query({ projectId })}`);
  return parseAgentProfileCatalog(value, projectId);
}

export async function getAgentProfileDetail(profileId: string, projectId?: string): Promise<AgentProfileDetailResource> {
  const value = await request<unknown>(`/api/agent-profiles/${encodeURIComponent(profileId)}${query({ projectId })}`);
  return parseAgentProfileDetailResource(value, profileId, projectId);
}

export async function getAgentProfileRevision(profileId: string, revisionId: string, projectId?: string): Promise<AgentProfileRevisionResource> {
  const value = await request<unknown>(`/api/agent-profiles/${encodeURIComponent(profileId)}/revisions/${encodeURIComponent(revisionId)}${query({ projectId })}`);
  return parseAgentProfileRevisionResource(value, profileId, revisionId);
}

export async function getRunAgentProfiles(taskId: string): Promise<TaskAgentProfileCatalogView> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(taskId)}/agent-profiles`);
  return parseTaskAgentProfileCatalog(value, taskId);
}

export async function getRunHooks(taskId: string): Promise<TaskHookView> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(taskId)}/hooks`);
  return parseTaskHookView(value, taskId);
}

export async function getRunHookActivations(
  taskId: string,
  options: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
): Promise<TaskHookActivationList> {
  if (options.beforeSeq !== undefined && options.afterSeq !== undefined) {
    throw new Error("Hook activation history accepts either beforeSeq or afterSeq, never both.");
  }
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(taskId)}/hooks/activations${query({
    beforeSeq: options.beforeSeq === undefined ? undefined : String(options.beforeSeq),
    afterSeq: options.afterSeq === undefined ? undefined : String(options.afterSeq),
    limit: options.limit === undefined ? undefined : String(options.limit),
  })}`);
  return parseTaskHookActivationList(value, taskId, options.afterSeq !== undefined ? "asc" : "desc");
}

export async function getRunHookActivation(taskId: string, activationId: string): Promise<TaskHookActivationDetail> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(taskId)}/hooks/activations/${encodeURIComponent(activationId)}`);
  return parseTaskHookActivationDetail(value, taskId, activationId);
}

export function getProjects(includeArchived = false): Promise<ProjectRecord[]> {
  return request<ProjectRecord[]>(`/api/projects${includeArchived ? "?archived=true" : ""}`);
}

export function createProject(body: {
  root: string;
  name?: string;
  trusted: true;
  defaultGraphId?: string;
  isolation?: ProjectIsolation;
}): Promise<ProjectRecord> {
  return request<ProjectRecord>("/api/projects", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateProject(
  id: string,
  patch: Partial<Pick<ProjectRecord, "name" | "defaultGraphId" | "isolation" | "color" | "pinned" | "archived" | "mcpInheritance" | "flowEvolution" | "flowStewardDueRuns" | "flowStewardMaxAgeDays" | "flowStewardCadenceHours">>,
): Promise<ProjectRecord> {
  return request<ProjectRecord>(`/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export type RunArchiveFilter = "false" | "true" | "all";

export async function getRuns(options: {
  q?: string;
  projectId?: string;
  archived?: RunArchiveFilter;
} = {}): Promise<RunSummary[]> {
  // Accept either a bare array or a { runs: [] } wrapper.
  const data = await request<RunSummary[] | { runs: RunSummary[] }>(
    `/api/runs${query({
      q: options.q,
      projectId: options.projectId,
      archived: options.archived,
    })}`,
  );
  const runs = Array.isArray(data) ? data : (data.runs ?? []);
  return runs.map((run) => run.automation ? { ...run, automation: parseAutomationTaskProvenance(run.automation) } : run);
}

export async function getRun(id: string): Promise<RunRecord> {
  const run = await request<RunRecord>(`/api/runs/${encodeURIComponent(id)}`);
  return run.automation ? { ...run, automation: parseAutomationTaskProvenance(run.automation) } : run;
}

export async function getRunControl(id: string): Promise<TaskControlView> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/control`);
  return parseTaskControlView(value, id);
}

export async function getRunGoals(id: string): Promise<TaskGoalList> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/goals`);
  return parseTaskGoalList(value, id);
}

export async function getRunGoal(id: string, goalId: string): Promise<TaskGoalDetail> {
  const value = await request<unknown>(
    `/api/runs/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}`,
  );
  return parseTaskGoalDetail(value, id, goalId);
}

export function setRunGoal(input: {
  taskId: string;
  expectedRevision: number;
  goalId: string;
  objective: string;
  budget: TaskGoalBudget;
  verification: { required: boolean; criteria: string[] };
}): Promise<AppliedTaskCommand<TaskGoalRecord>> {
  return dispatchTaskCommand<TaskGoalRecord>({
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    intent: {
      type: "goal.set",
      goalId: input.goalId,
      objective: input.objective,
      budget: input.budget,
      verification: input.verification,
    },
  });
}

export function updateRunGoal(input: {
  taskId: string;
  expectedRevision: number;
  goalId: string;
  state?: TaskGoalState;
  reason?: string;
  budget?: { mode: "replace"; limits: TaskGoalBudget };
  evidence?: {
    evidenceId: string;
    kind: "event" | "test" | "artifact" | "operator_note";
    summary: string;
    outcome: "supports" | "contradicts" | "neutral";
    eventSeq?: number;
    artifactId?: string;
  };
  verification?: {
    status: TaskGoalVerificationStatus;
    summary?: string;
    evidenceIds: string[];
  };
}): Promise<AppliedTaskCommand<TaskGoalDetail>> {
  return dispatchTaskCommand<TaskGoalDetail>({
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    intent: {
      type: "goal.update",
      goalId: input.goalId,
      ...(input.state ? { state: input.state } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      ...(input.verification ? { verification: input.verification } : {}),
    },
  });
}

export async function getRunLineage(id: string): Promise<TaskLineageView> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/lineage`);
  return parseTaskLineageView(value, id);
}

export function forkRun(input: {
  taskId: string;
  expectedRevision: number;
  childTaskId: string;
  baseTurnId: string;
  expectedHeadSeq: number;
  goalInheritance: TaskForkGoalInheritance;
}): Promise<AppliedTaskCommand<TaskForkResult>> {
  return dispatchTaskCommand<TaskForkResult>({
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    intent: {
      type: "task.fork",
      childTaskId: input.childTaskId,
      baseTurnId: input.baseTurnId,
      expectedHeadSeq: input.expectedHeadSeq,
      goalInheritance: input.goalInheritance,
      isolation: "isolated_git_worktree",
    },
  });
}

export async function getRunContext(id: string): Promise<TaskContextView> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/context`);
  return parseTaskContextView(value, id);
}

export async function getRunContextRevision(
  id: string,
  revisionId: string,
): Promise<TaskContextRevisionDetail> {
  const value = await request<unknown>(
    `/api/runs/${encodeURIComponent(id)}/context/revisions/${encodeURIComponent(revisionId)}`,
  );
  return parseTaskContextRevisionDetail(value, id, revisionId);
}

export function compactRunContext(input: {
  taskId: string;
  expectedRevision: number;
  contextRevisionId: string;
  baseContextRevisionId: string;
  expectedHeadSeq: number;
  summary: string;
  reason?: string;
  summarySourceEventSeq?: number;
}): Promise<AppliedTaskCommand<TaskContextRevisionDetail>> {
  return dispatchTaskCommand<TaskContextRevisionDetail>({
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    intent: {
      type: "context.compact",
      contextRevisionId: input.contextRevisionId,
      baseContextRevisionId: input.baseContextRevisionId,
      expectedHeadSeq: input.expectedHeadSeq,
      summary: input.summary,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.summarySourceEventSeq !== undefined ? { summarySourceEventSeq: input.summarySourceEventSeq } : {}),
    },
  });
}

export async function getRunTaskEvent(id: string, seq: number): Promise<TaskEventEnvelope<RawTaskEvent>> {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("Task event sequence must be a positive safe integer.");
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/events/${seq}`);
  return parseTaskEventEnvelope(value, id);
}

export async function getRunTaskEventSuffix(id: string, afterSeq: number): Promise<TaskEventEnvelope<RawTaskEvent>[]> {
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("Task event cursor must be a non-negative safe integer.");
  const events: TaskEventEnvelope<RawTaskEvent>[] = [];
  for (let seq = afterSeq + 1; ; seq += 1) {
    try {
      events.push(await getRunTaskEvent(id, seq));
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) return events;
      throw error;
    }
  }
}

export async function getRunInstructions(id: string): Promise<RunInstructionResolution> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/instructions`);
  return parseRunInstructionResolution(value);
}

export async function getExtensionCatalog(options: {
  projectId?: string;
  cwd?: string;
}): Promise<ExtensionCatalog> {
  const value = await request<unknown>(`/api/extensions${query({
    projectId: options.projectId,
    cwd: options.projectId ? undefined : options.cwd,
  })}`);
  return parseExtensionCatalog(value);
}

export async function getRunExtensions(id: string): Promise<ExtensionCatalog> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/extensions`);
  return parseExtensionCatalog(value);
}

export async function getExtensionDetail(
  extensionId: string,
  options: { projectId?: string; cwd?: string },
): Promise<ExtensionDetailResponse> {
  const value = await request<unknown>(
    `/api/extensions/${encodeURIComponent(extensionId)}${query({
      projectId: options.projectId,
      cwd: options.projectId ? undefined : options.cwd,
    })}`,
  );
  return parseExtensionDetail(value);
}

export async function getRunExtensionDetail(
  id: string,
  extensionId: string,
): Promise<ExtensionDetailResponse> {
  const value = await request<unknown>(
    `/api/runs/${encodeURIComponent(id)}/extensions/${encodeURIComponent(extensionId)}`,
  );
  return parseExtensionDetail(value);
}

export async function getRunExtensionInvocations(id: string): Promise<ExtensionInvocationsResponse> {
  const value = await request<unknown>(`/api/runs/${encodeURIComponent(id)}/extension-invocations`);
  return parseExtensionInvocations(value);
}

export function getRunRuntime(id: string): Promise<RuntimeAuditRecord> {
  return request<RuntimeAuditRecord>(`/api/runs/${encodeURIComponent(id)}/runtime`);
}

export function getEffectTransitions(effectId: string): Promise<EffectTransitionAudit> {
  return request<EffectTransitionAudit>(
    `/api/effects/${encodeURIComponent(effectId)}/transitions`,
  );
}

export function updateRun(
  id: string,
  patch: Partial<Pick<RunRecord, "title" | "pinned" | "archived">>,
  expectedRevision: number,
): Promise<AppliedTaskCommand<RunSummary>> {
  const fields = Object.keys(patch).filter((key) => patch[key as keyof typeof patch] !== undefined);
  if (fields.length !== 1) {
    return Promise.reject(new Error("A task lifecycle command must change exactly one field"));
  }
  if (typeof patch.title === "string") {
    return dispatchTaskCommand<RunSummary>({
      taskId: id,
      expectedRevision,
      intent: { type: "task.rename", title: patch.title },
    });
  }
  if (typeof patch.pinned === "boolean") {
    return dispatchTaskCommand<RunSummary>({
      taskId: id,
      expectedRevision,
      intent: { type: "task.pin", pinned: patch.pinned },
    });
  }
  if (typeof patch.archived === "boolean") {
    return dispatchTaskCommand<RunSummary>({
      taskId: id,
      expectedRevision,
      intent: { type: patch.archived ? "task.archive" : "task.restore" },
    });
  }
  return Promise.reject(new Error("Unsupported task lifecycle command"));
}

export async function getRunExport(id: string): Promise<{ blob: Blob; filename: string }> {
  let response: Response;
  try {
    response = await fetch(`/api/runs/${encodeURIComponent(id)}/export`);
  } catch {
    throw new Error("server unreachable (is the backend running on :4173?)");
  }
  if (!response.ok) {
    let detail = "";
    try {
      const body = (await response.json()) as { error?: string; message?: string };
      detail = body.error ?? body.message ?? "";
    } catch {
      /* non-JSON error body */
    }
    throw new Error(`${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const encodedFilename = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plainFilename = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  let filename = `spaghedag-task-${id}.json`;
  try {
    filename = decodeURIComponent(encodedFilename ?? plainFilename ?? filename);
  } catch {
    filename = plainFilename ?? filename;
  }
  return { blob: await response.blob(), filename };
}

export function stopRun(id: string, expectedRevision: number): Promise<AppliedTaskCommand<{ ok: true }>> {
  return dispatchTaskCommand<{ ok: true }>({
    taskId: id,
    expectedRevision,
    intent: { type: "task.stop" },
  });
}

export function recoverRun(
  id: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<{
  runId: string;
  recoveredFromCheckpointId: string;
  frontier: SchedulerWorkItemRecord;
}>> {
  return dispatchTaskCommand<{
    runId: string;
    recoveredFromCheckpointId: string;
    frontier: SchedulerWorkItemRecord;
  }>({
    taskId: id,
    expectedRevision,
    intent: { type: "task.recover" },
  });
}

export function enqueueRunPrompt(
  id: string,
  nodeId: string,
  prompt: string,
  expectedRevision: number,
  references?: TaskReferenceInput[],
  extensions?: ExtensionSelection,
): Promise<AppliedTaskCommand<PromptEnqueueResult>> {
  return dispatchTaskCommand<PromptEnqueueResult>({
    taskId: id,
    expectedRevision,
    intent: {
      type: "prompt.enqueue",
      nodeId,
      prompt,
      ...(references?.length ? { references } : {}),
      ...(extensions ? { extensions } : {}),
    },
  });
}

export function cancelQueuedPrompt(
  id: string,
  queueItemId: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<PromptCancelResult>> {
  return dispatchTaskCommand<PromptCancelResult>({
    taskId: id,
    expectedRevision,
    intent: { type: "prompt.cancel", queueItemId },
  });
}

export function setRunQueuePaused(
  id: string,
  paused: boolean,
  expectedRevision: number,
): Promise<AppliedTaskCommand<QueueAdmissionMutationResult>> {
  return dispatchTaskCommand<QueueAdmissionMutationResult>({
    taskId: id,
    expectedRevision,
    intent: { type: paused ? "queue.pause" : "queue.resume" },
  });
}

export function interruptRunTurn(
  id: string,
  turnId: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<TurnInterruptResult>> {
  return dispatchTaskCommand<TurnInterruptResult>({
    taskId: id,
    expectedRevision,
    intent: { type: "turn.interrupt", turnId },
  });
}

export function steerRunTurn(
  id: string,
  turnId: string,
  nodeId: string,
  prompt: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<TaskTurnSteerResult>> {
  return dispatchTaskCommand<TaskTurnSteerResult>({
    taskId: id,
    expectedRevision,
    intent: { type: "turn.steer", turnId, nodeId, prompt },
  });
}

export function continueAcpTurn(
  runId: string,
  nodeId: string,
  prompt: string,
  expectedRevision: number,
  references?: TaskReferenceInput[],
  extensions?: ExtensionSelection,
): Promise<AppliedTaskCommand<{ runId: string; nodeId: string; referenceIds: string[] }>> {
  return dispatchTaskCommand<{ runId: string; nodeId: string; referenceIds?: string[] }>({
    taskId: runId,
    expectedRevision,
    intent: {
      type: "turn.continue",
      nodeId,
      prompt,
      ...(references?.length ? { references } : {}),
      ...(extensions ? { extensions } : {}),
    },
  }).then(({ value, receipt }) => ({
    value: { ...value, referenceIds: value.referenceIds ?? [] },
    receipt,
  }));
}

export async function putReferenceUpload(
  uploadId: string,
  file: File,
): Promise<UploadReferenceMetadata> {
  let response: Response;
  try {
    response = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
      method: "PUT",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "x-spaghedag-filename": encodeURIComponent(file.name),
        "x-spaghedag-upload-id": uploadId,
      },
      body: file,
    });
  } catch (cause) {
    throw new ReferenceUploadError(
      "uncertain",
      uploadId,
      "Upload delivery is uncertain. The same upload ID will be reconciled before any retry.",
      cause,
    );
  }
  let body: unknown;
  try {
    body = await response.json() as unknown;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const detail = typeof body === "object" && body !== null
      ? String((body as { error?: unknown; message?: unknown }).error ?? (body as { message?: unknown }).message ?? "")
      : "";
    throw new ReferenceUploadError(
      "rejected",
      uploadId,
      `${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`,
    );
  }
  if (!isUploadReferenceMetadata(body, uploadId)) {
    throw new ReferenceUploadError(
      "uncertain",
      uploadId,
      "The server accepted upload bytes but returned an invalid receipt. Reconcile the stable upload ID before retrying.",
    );
  }
  return body;
}

export type ReferenceUploadFailureKind = "rejected" | "uncertain";

export class ReferenceUploadError extends Error {
  constructor(
    readonly kind: ReferenceUploadFailureKind,
    readonly uploadId: string,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "ReferenceUploadError";
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

function isUploadReferenceMetadata(value: unknown, uploadId?: string): value is UploadReferenceMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Partial<UploadReferenceMetadata>;
  return typeof item.uploadId === "string"
    && (!uploadId || item.uploadId.toLocaleLowerCase() === uploadId.toLocaleLowerCase())
    && typeof item.name === "string"
    && typeof item.mimeType === "string"
    && Number.isSafeInteger(item.size)
    && (item.size ?? -1) >= 0
    && typeof item.sha256 === "string"
    && typeof item.createdAt === "number";
}

export async function getReferenceUpload(uploadId: string): Promise<UploadReferenceMetadata> {
  const value = await request<unknown>(`/api/uploads/${encodeURIComponent(uploadId)}`);
  if (!isUploadReferenceMetadata(value, uploadId)) throw new Error("server returned invalid upload metadata");
  return value;
}

export async function getRunReferences(taskId: string): Promise<ResolvedTaskReference[]> {
  const value = await request<unknown>(
    `/api/runs/${encodeURIComponent(taskId)}/references`,
  );
  return parseRunReferencesResponse(value);
}

export function parseRunReferencesResponse(value: unknown): ResolvedTaskReference[] {
  const list = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && Array.isArray((value as { references?: unknown }).references)
      ? (value as { references: unknown[] }).references
      : undefined;
  if (!list) throw new Error("server returned an invalid task context ledger");
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("server returned an invalid task context ledger entry");
    }
    const item = entry as Partial<ResolvedTaskReference>;
    const association = item.association as Partial<ResolvedTaskReference["association"]> | undefined;
    const snapshot = item.snapshot as Partial<ResolvedTaskReference["snapshot"]> | undefined;
    const delivery = item.deliveryPolicy as Partial<ResolvedTaskReference["deliveryPolicy"]> | undefined;
    if (
      typeof item.id !== "string"
      || typeof item.taskId !== "string"
      || !["project_file", "project_folder", "upload", "git_diff", "task_event"].includes(String(item.type))
      || !association
      || typeof association.associationId !== "string"
      || (association.kind !== "task_start" && association.kind !== "turn_continue")
      || !snapshot
      || typeof snapshot.sha256 !== "string"
      || typeof snapshot.size !== "number"
      || typeof snapshot.binary !== "boolean"
      || typeof snapshot.truncated !== "boolean"
      || typeof snapshot.capturedAt !== "number"
      || !delivery
      || typeof delivery.textFallback !== "string"
      || typeof delivery.acpEligible !== "string"
    ) {
      throw new Error("server returned an invalid task context ledger entry");
    }
  }
  return list as ResolvedTaskReference[];
}

export function closeAcpSession(runId: string, nodeId: string): Promise<unknown> {
  return request<unknown>(
    `/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/session/close`,
    { method: "POST" },
  );
}

export function resolveApproval(
  taskId: string,
  id: string,
  optionId: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<{ ok: true }>> {
  return dispatchTaskCommand<{ ok: true }>({
    taskId,
    expectedRevision,
    intent: { type: "approval.resolve", requestId: id, optionId },
  });
}

export function cancelApproval(
  taskId: string,
  id: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<{ ok: true }>> {
  return dispatchTaskCommand<{ ok: true }>({
    taskId,
    expectedRevision,
    intent: { type: "approval.cancel", requestId: id },
  });
}

function query(values: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(name, value);
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

export function getWorkspaceTree(cwd?: string, path?: string): Promise<WorkspaceTree> {
  return request<WorkspaceTree>(`/api/workspace/tree${query({ cwd, path })}`);
}

export function getWorkspaceFile(cwd: string | undefined, path: string): Promise<WorkspaceFile> {
  return request<WorkspaceFile>(`/api/workspace/file${query({ cwd, path })}`);
}

export function getWorkspaceChanges(cwd?: string): Promise<WorkspaceChanges> {
  return request<WorkspaceChanges>(`/api/workspace/changes${query({ cwd })}`);
}

export function getWorkspaceDiff(cwd: string | undefined, path: string): Promise<WorkspaceDiff> {
  return request<WorkspaceDiff>(`/api/workspace/diff${query({ cwd, path })}`);
}

export function getTaskGitStatus(taskId: string): Promise<TaskGitStatus> {
  return request<TaskGitStatus>(`/api/runs/${encodeURIComponent(taskId)}/git/status`);
}

export function getTaskGitDiff(taskId: string, path: string, scope: GitDiffScope): Promise<TaskGitDiff> {
  return request<TaskGitDiff>(
    `/api/runs/${encodeURIComponent(taskId)}/git/diff${query({ path, scope })}`,
  );
}

export function previewTaskGitDiscard(
  taskId: string,
  paths: string[],
  scope: "working" | "all",
): Promise<GitMutationPreview> {
  return request<GitMutationPreview>(`/api/runs/${encodeURIComponent(taskId)}/git/discard-preview`, {
    method: "POST",
    body: JSON.stringify({ paths, scope }),
  });
}

export function stageTaskFiles(
  taskId: string,
  paths: string[],
  expectedWorkspaceHash: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<GitIndexMutationResult>> {
  return dispatchTaskCommand<GitIndexMutationResult>({
    taskId,
    expectedRevision,
    intent: { type: "git.stage", paths, expectedWorkspaceHash },
  });
}

export function unstageTaskFiles(
  taskId: string,
  paths: string[],
  expectedWorkspaceHash: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<GitIndexMutationResult>> {
  return dispatchTaskCommand<GitIndexMutationResult>({
    taskId,
    expectedRevision,
    intent: { type: "git.unstage", paths, expectedWorkspaceHash },
  });
}

export function discardTaskFiles(
  taskId: string,
  input: { paths: string[]; scope: "working" | "all"; previewToken: string; confirmation: string },
  expectedRevision: number,
): Promise<AppliedTaskCommand<GitDiscardMutationResult>> {
  return dispatchTaskCommand<GitDiscardMutationResult>({
    taskId,
    expectedRevision,
    intent: { type: "git.discard", ...input },
  });
}

export function commitTaskFiles(
  taskId: string,
  message: string,
  expectedIndexTree: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<GitCommitMutationResult>> {
  return dispatchTaskCommand<GitCommitMutationResult>({
    taskId,
    expectedRevision,
    intent: { type: "git.commit", message, expectedIndexTree },
  });
}

export function listTaskFileCheckpoints(taskId: string): Promise<FileCheckpointList> {
  return request<FileCheckpointList>(`/api/runs/${encodeURIComponent(taskId)}/file-checkpoints`);
}

export function getTaskFileCheckpoint(taskId: string, checkpointId: string): Promise<FileCheckpointDetail> {
  return request<FileCheckpointDetail>(
    `/api/runs/${encodeURIComponent(taskId)}/file-checkpoints/${encodeURIComponent(checkpointId)}`,
  );
}

export function createTaskFileCheckpoint(
  taskId: string,
  label: string | undefined,
  expectedRevision: number,
): Promise<AppliedTaskCommand<FileCheckpointCreateResult>> {
  return dispatchTaskCommand<FileCheckpointCreateResult>({
    taskId,
    expectedRevision,
    intent: { type: "checkpoint.create", ...(label?.trim() ? { label: label.trim() } : {}) },
  });
}

export function previewTaskFileRestore(
  taskId: string,
  checkpointId: string,
  paths?: string[],
): Promise<GitMutationPreview> {
  return request<GitMutationPreview>(
    `/api/runs/${encodeURIComponent(taskId)}/file-checkpoints/${encodeURIComponent(checkpointId)}/restore-preview`,
    {
      method: "POST",
      body: JSON.stringify(paths ? { paths } : {}),
    },
  );
}

export function restoreTaskFiles(
  taskId: string,
  checkpointId: string,
  previewToken: string,
  confirmation: string,
  expectedRevision: number,
): Promise<AppliedTaskCommand<FileCheckpointRestoreResult>> {
  return dispatchTaskCommand<FileCheckpointRestoreResult>({
    taskId,
    expectedRevision,
    intent: { type: "checkpoint.restore-files", checkpointId, previewToken, confirmation },
  });
}

export function createTerminal(cwd?: string, cols = 100, rows = 30, signal?: AbortSignal): Promise<TerminalSnapshot> {
  return request<TerminalSnapshot>("/api/terminal/sessions", {
    method: "POST",
    body: JSON.stringify({ ...(cwd ? { cwd } : {}), cols, rows }),
    signal,
  });
}

export function getTerminalOutput(id: string, cursor: number, signal?: AbortSignal): Promise<TerminalSnapshot> {
  return request<TerminalSnapshot>(
    `/api/terminal/sessions/${encodeURIComponent(id)}/output${query({ cursor: String(cursor) })}`,
    { signal },
  );
}

export function writeTerminal(id: string, data: string, signal?: AbortSignal): Promise<unknown> {
  return request<unknown>(`/api/terminal/sessions/${encodeURIComponent(id)}/input`, {
    method: "POST",
    body: JSON.stringify({ data }),
    signal,
  });
}

export function resizeTerminal(id: string, cols: number, rows: number): Promise<unknown> {
  return request<unknown>(`/api/terminal/sessions/${encodeURIComponent(id)}/resize`, {
    method: "POST",
    body: JSON.stringify({ cols, rows }),
  });
}

export function closeTerminal(id: string): Promise<unknown> {
  return request<unknown>(`/api/terminal/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function createBrowser(url?: string): Promise<BrowserSnapshot> {
  return request<BrowserSnapshot>("/api/browser/sessions", {
    method: "POST",
    body: JSON.stringify({ ...(url ? { url } : {}) }),
  });
}

export function getBrowserState(id: string): Promise<BrowserSnapshot> {
  return request<BrowserSnapshot>(`/api/browser/sessions/${encodeURIComponent(id)}/state`);
}

export function navigateBrowser(id: string, url: string): Promise<BrowserSnapshot> {
  return request<BrowserSnapshot>(`/api/browser/sessions/${encodeURIComponent(id)}/navigate`, {
    method: "POST",
    body: JSON.stringify({ url }),
  });
}

export function actBrowser(id: string, action: BrowserAction): Promise<BrowserSnapshot> {
  return request<BrowserSnapshot>(`/api/browser/sessions/${encodeURIComponent(id)}/action`, {
    method: "POST",
    body: JSON.stringify(action),
  });
}

export function closeBrowser(id: string): Promise<unknown> {
  return request<unknown>(`/api/browser/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}
