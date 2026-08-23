import fs from "node:fs";
import path from "node:path";
import type {
  AgentProfileCatalogEntry,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionRecord,
  AutomationCommandEnvelope,
  AutomationCommandRecord,
  AutomationEventEnvelope,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationRevisionRecord,
  FileCheckpointBundle,
  FileCheckpointRecord,
  FlowProposal,
  FlowRevision,
  Graph,
  KnowledgeEntry,
  McpRegistryCommandEnvelope,
  McpRegistryCommandResult,
  McpServerEntry,
  ModelObservation,
  MutationPreviewRecord,
  PluginHookTrustBinding,
  PluginInspection,
  PluginInstallationRecord,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandResult,
  PluginRevisionRecord,
  TaskHookActivationDetail,
  TaskHookActivationList,
  PromptQueueItemRecord,
  ProjectRecord,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandError,
  TaskCommandRecord,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskControlView,
  TaskEventEnvelope,
  TaskReferenceRecord,
  TaskGoalDetail,
  TaskGoalList,
  TaskGoalRecord,
  TaskLineageView,
  TaskTurnRecord,
  UploadRecord,
} from "./types.js";
import type { WsEvent } from "./types.js";
import { GRAPHS_DIR, RUNS_DIR, STATE_DB_PATH, ensureDataDirs } from "./config.js";
import { TEMPLATES } from "./templates.js";
import {
  DurableStore,
  type EffectPreparation,
  type AutomationCommandExecutionResult,
  type AutomationOccurrenceClaim,
  type AutomationFreshAdmissionInput,
  type AutomationSchedulerFence,
  type AutomationSlotMaterializationInput,
  type AutomationSlotMaterializationResult,
  type PreparedAutomationDefinition,
  type PreparedAgentProfileMutation,
  type StoredAgentProfileCommand,
  type AgentSessionRecord,
  type CommandClaim,
  type CommandSettlement,
  type KnowledgeFilter,
  type ObservationFilter,
  type ProviderStateRecord,
  type SchedulerRecoveryStart,
  type SchedulerWorkCommit,
  type SchedulerWorkStart,
  type UploadClaim,
  type EnqueuePromptInput,
  type QueuedTurnAdmission,
  type TaskControlCommandResult,
  type TaskTurnSettlement,
  type TaskTurnTarget,
  type TaskTurnReplaySeed,
  type CompleteGitCommandInput,
  type PrepareGitCommandInput,
  type PrepareTaskForkInput,
  type PrepareTaskTurnSteerInput,
  type PrepareHookActivationInput,
  type PreparedHookActivation,
  type SettleHookActivationInput,
  type SettleHookRunInput,
  type PreparedMcpPut,
  type PreparedMcpRejection,
  type PreparedPluginPut,
  type PreparedPluginRejection,
  type StoredPluginCommand,
  type TaskForkPreparation,
  type TaskTurnSteerIdentity,
  type TaskTurnSteerEffectivePromptBinding,
  type TaskTurnSteerPreparation,
} from "./durableStore.js";
import type {
  EffectState,
  EffectTransitionRecord,
  ExecutionCheckpointRecord,
  ExecutionGenerationRecord,
  PrepareEffectInput,
  RuntimeEffectRecord,
  RuntimeExecutionState,
  RuntimeRecoveryState,
  SchedulerGenerationRecord,
  SchedulerRecoveryAssessment,
  StructuredSchedulerFrontier,
  SchedulerWorkItemRecord,
  TaskRuntimeRecord,
} from "./runtimeJournal.js";
import { touchRunLifecycle, withRunLifecycleDefaults } from "./taskLifecycle.js";

let durable: DurableStore | undefined;
let testDurable: DurableStore | undefined;

/**
 * Test-only dependency seam. While installed, every durable-store read and
 * write is isolated from both STATE_DB_PATH and the production legacy run
 * mirror in RUNS_DIR.
 */
export function installDurableStoreForTests(next: DurableStore): () => void {
  if (testDurable) throw new Error("a test durable store is already installed");
  testDurable = next;
  let restored = false;
  return () => {
    if (restored) return;
    if (testDurable !== next) throw new Error("test durable store binding changed before restore");
    testDurable = undefined;
    restored = true;
  };
}

function db(): DurableStore {
  if (testDurable) return testDurable;
  ensureDataDirs();
  durable ??= new DurableStore(STATE_DB_PATH);
  return durable;
}

function readJsonFile<T>(p: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(p: string, value: unknown): void {
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, p);
}

function graphPath(id: string): string {
  // Guard against path traversal in ids coming from the API.
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(GRAPHS_DIR, `${safe}.json`);
}

export function listGraphs(projectId?: string): Graph[] {
  ensureDataDirs();
  const user: Graph[] = [];
  for (const f of fs.readdirSync(GRAPHS_DIR)) {
    if (!f.endsWith(".json")) continue;
    const g = readJsonFile<Graph>(path.join(GRAPHS_DIR, f));
    if (g && (projectId === undefined || g.projectId === undefined || g.projectId === projectId)) user.push(g);
  }
  return user.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

export function getGraph(id: string): Graph | undefined {
  const t = TEMPLATES.find((t) => t.id === id);
  if (t) return t;
  ensureDataDirs();
  return readJsonFile<Graph>(graphPath(id));
}

export function saveGraph(g: Graph): Graph {
  ensureDataDirs();
  if (TEMPLATES.some((t) => t.id === g.id)) {
    throw new Error(`graph id "${g.id}" is reserved by a builtin template`);
  }
  const copy: Graph = { ...g, builtin: false };
  writeJsonAtomic(graphPath(g.id), copy);
  return copy;
}

export function deleteGraph(id: string): boolean {
  if (TEMPLATES.some((t) => t.id === id)) return false;
  const p = graphPath(id);
  if (!fs.existsSync(p)) return false;
  fs.unlinkSync(p);
  return true;
}

export function saveRun(run: RunRecord): void {
  const authoritative = db().getRun(run.id);
  if (authoritative) {
    // Once frozen, learning identity is authoritative even if an older live
    // ActiveRun snapshot is saved after a control-plane mutation or fork.
    if (authoritative.learningProjectKey) {
      run.learningProjectKey = authoritative.learningProjectKey;
    }
    const authoritativeRevision = Number.isSafeInteger(authoritative.revision)
      ? authoritative.revision ?? 0
      : 0;
    const candidateRevision = Number.isSafeInteger(run.revision) ? run.revision ?? 0 : 0;
    if (authoritativeRevision > candidateRevision) {
      run.revision = authoritativeRevision;
      run.title = authoritative.title;
      run.pinned = authoritative.pinned;
      run.archived = authoritative.archived;
    }
    run.referenceIds = [...new Set([...(authoritative.referenceIds ?? []), ...(run.referenceIds ?? [])])];
    const invocations = new Map(
      [...(authoritative.extensionInvocations ?? []), ...(run.extensionInvocations ?? [])]
        .map((record) => [record.invocationId, record]),
    );
    run.extensionInvocations = [...invocations.values()].sort((left, right) =>
      left.createdAt - right.createdAt || left.invocationId.localeCompare(right.invocationId));
    run.graphExtensionInvocationIds = {
      ...(authoritative.graphExtensionInvocationIds ?? {}),
      ...(run.graphExtensionInvocationIds ?? {}),
    };
  }
  touchRunLifecycle(run);
  db().saveRun(run);
  if (!testDurable) writeJsonAtomic(path.join(RUNS_DIR, `${run.id}.json`), run);
}

export function getRun(id: string): RunRecord | undefined {
  const current = db().getRun(id);
  if (current) return withRunLifecycleDefaults(current);
  if (testDurable) return undefined;
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const legacy = readJsonFile<RunRecord>(path.join(RUNS_DIR, `${safe}.json`));
  return legacy ? withRunLifecycleDefaults(legacy) : undefined;
}

export function listRuns(): RunRecord[] {
  const byId = new Map(db().listRuns().map((run) => [run.id, run]));
  if (testDurable) {
    return [...byId.values()].map(withRunLifecycleDefaults).sort((a, b) => b.startedAt - a.startedAt);
  }
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith(".json")) continue;
    const raw = readJsonFile<RunRecord>(path.join(RUNS_DIR, f));
    const r = raw ? withRunLifecycleDefaults(raw) : undefined;
    if (r && !byId.has(r.id)) byId.set(r.id, r);
  }
  return [...byId.values()].map(withRunLifecycleDefaults).sort((a, b) => b.startedAt - a.startedAt);
}

export function appendRunEvent(runId: string, event: WsEvent): number {
  return db().appendTaskEvent(runId, event).seq;
}

export function appendTaskEvent(taskId: string, event: WsEvent, turnId?: string): TaskEventEnvelope {
  return db().appendTaskEvent(taskId, event, turnId);
}

export function listTaskEvents(taskId: string, afterSeq = 0): TaskEventEnvelope[] {
  return db().listTaskEvents(taskId, afterSeq);
}

export function subscribeTaskEvents(
  taskId: string,
  listener: (event: TaskEventEnvelope) => void,
): () => void {
  return db().subscribeTaskEvents(taskId, listener);
}

export function getTaskEvent(taskId: string, seq: number): TaskEventEnvelope | undefined {
  return db().getTaskEvent(taskId, seq);
}

export function saveUpload(record: UploadRecord): UploadClaim {
  return db().saveUpload(record);
}

export function getUpload(uploadId: string): UploadRecord | undefined {
  return db().getUpload(uploadId);
}

export function saveTaskReferences(records: TaskReferenceRecord[]): void {
  db().saveTaskReferences(records);
}

export function getTaskReference(referenceId: string): TaskReferenceRecord | undefined {
  return db().getTaskReference(referenceId);
}

export function listTaskReferences(taskId: string, associationId?: string): TaskReferenceRecord[] {
  return db().listTaskReferences(taskId, associationId);
}

export function saveFileCheckpoint(bundle: FileCheckpointBundle): FileCheckpointRecord {
  return db().saveFileCheckpoint(bundle);
}

export function getFileCheckpoint(checkpointId: string): FileCheckpointBundle | undefined {
  return db().getFileCheckpoint(checkpointId);
}

export function listFileCheckpoints(taskId: string): FileCheckpointRecord[] {
  return db().listFileCheckpoints(taskId);
}

export function saveMutationPreview(preview: MutationPreviewRecord): MutationPreviewRecord {
  return db().saveMutationPreview(preview);
}

export function getMutationPreview(previewToken: string): MutationPreviewRecord | undefined {
  return db().getMutationPreview(previewToken);
}

export function hasUnsettledGitMutation(taskId: string, exceptCommandId?: string): boolean {
  return db().hasUnsettledGitMutation(taskId, exceptCommandId);
}

export function hasProjectMutationLease(projectId: string, exceptCommandId?: string): boolean {
  return db().hasProjectMutationLease(projectId, exceptCommandId);
}

export function prepareGitCommand(input: PrepareGitCommandInput): ReturnType<DurableStore["prepareGitCommand"]> {
  return db().prepareGitCommand(input);
}

export function completeGitCommand(input: CompleteGitCommandInput): TaskCommandRecord {
  return db().completeGitCommand(input);
}

export function settleFailedGitCommand(
  effectId: string,
  commandId: string,
  error: TaskCommandError,
): TaskCommandRecord {
  return db().settleFailedGitCommand(effectId, commandId, error);
}

export function markGitCommandUncertain(
  effectId: string,
  commandId: string,
  reason: string,
): TaskCommandRecord {
  return db().markGitCommandUncertain(effectId, commandId, reason);
}

export function settleCheckpointCommand(
  commandId: string,
  run: RunRecord,
  bundle: FileCheckpointBundle,
  event: Extract<WsEvent, { type: "file-checkpoint" }>,
  result: unknown,
): TaskCommandRecord {
  return db().settleCheckpointCommand(commandId, run, bundle, event, result);
}

export function beginExecutionGeneration(opts: {
  taskId: string;
  graph: unknown;
  lastEventSeq?: number;
  permissionProfile?: unknown;
  budget?: unknown;
  observed?: Record<string, unknown>;
  scheduler?: { mode: "graph" } | { mode: "unsupported"; reason: string };
  at?: number;
}): { runtime: TaskRuntimeRecord; generation: ExecutionGenerationRecord; checkpoint: ExecutionCheckpointRecord } {
  return db().beginExecutionGeneration(opts);
}

export function getTaskRuntime(taskId: string): TaskRuntimeRecord | undefined {
  return db().getTaskRuntime(taskId);
}

export function listExecutionGenerations(taskId: string): ExecutionGenerationRecord[] {
  return db().listExecutionGenerations(taskId);
}

export function listExecutionCheckpoints(taskId: string): ExecutionCheckpointRecord[] {
  return db().listExecutionCheckpoints(taskId);
}

export function getSchedulerGeneration(
  taskId: string,
  generation?: number,
): SchedulerGenerationRecord | undefined {
  return db().getSchedulerGeneration(taskId, generation);
}

export function listSchedulerGenerations(taskId: string): SchedulerGenerationRecord[] {
  return db().listSchedulerGenerations(taskId);
}

export function listSchedulerWorkItems(
  taskId: string,
  generation?: number,
): SchedulerWorkItemRecord[] {
  return db().listSchedulerWorkItems(taskId, generation);
}

export function beginSchedulerWorkItem(taskId: string): SchedulerWorkStart {
  return db().beginSchedulerWorkItem(taskId);
}

export function commitSchedulerWorkItem(opts: {
  taskId: string;
  ordinal: number;
  nodeId: string;
  outputs: string[];
  nextNodeId?: string;
  nextFrontier?: StructuredSchedulerFrontier;
  events: WsEvent[];
  terminalRun?: RunRecord;
  at?: number;
}): SchedulerWorkCommit {
  return db().commitSchedulerWorkItem(opts);
}

export function assessSchedulerRecovery(taskId: string): SchedulerRecoveryAssessment {
  return db().assessSchedulerRecovery(taskId);
}

export function beginSchedulerRecovery(
  taskId: string,
  run: RunRecord,
  opts: { commandId?: string; at?: number } = {},
): SchedulerRecoveryStart {
  return db().beginSchedulerRecovery(taskId, run, opts);
}

export function recordObservationalCheckpoint(opts: {
  taskId: string;
  reason: string;
  lastEventSeq: number;
  observed: Record<string, unknown>;
  executionState?: RuntimeExecutionState;
  recoveryState?: RuntimeRecoveryState;
  recoveryReason?: string;
  terminal?: boolean;
  at?: number;
}): ExecutionCheckpointRecord {
  return db().recordObservationalCheckpoint(opts);
}

export function prepareEffect(input: PrepareEffectInput): EffectPreparation {
  return db().prepareEffect(input);
}

export function transitionEffect(
  effectId: string,
  toState: EffectState,
  opts: { actor?: string; reason: string; result?: unknown; evidence?: unknown; at?: number },
): RuntimeEffectRecord {
  return db().transitionEffect(effectId, toState, opts);
}

export function getEffect(effectId: string): RuntimeEffectRecord | undefined {
  return db().getEffect(effectId);
}

export function listEffects(taskId: string): RuntimeEffectRecord[] {
  return db().listEffects(taskId);
}

export function listEffectTransitions(effectId: string): EffectTransitionRecord[] {
  return db().listEffectTransitions(effectId);
}

export function claimCommand(envelope: TaskCommandEnvelope): CommandClaim {
  return db().claimCommand(envelope);
}

export function settleCommand(
  commandId: string,
  settlement: CommandSettlement,
): TaskCommandRecord {
  return db().settleCommand(commandId, settlement);
}

export function getCommand(commandId: string): TaskCommandRecord | undefined {
  return db().getCommand(commandId);
}

export function enqueuePromptCommand(input: EnqueuePromptInput): TaskControlCommandResult {
  return db().enqueuePromptCommand(input);
}

export function cancelPromptCommand(envelope: TaskCommandEnvelope): TaskControlCommandResult {
  return db().cancelPromptCommand(envelope);
}

export function setQueueModeCommand(envelope: TaskCommandEnvelope): TaskControlCommandResult {
  return db().setQueueModeCommand(envelope);
}

export function requestTurnInterruptCommand(envelope: TaskCommandEnvelope): TaskControlCommandResult {
  return db().requestTurnInterruptCommand(envelope);
}

export function prepareTaskTurnSteerCommand(
  input: PrepareTaskTurnSteerInput,
): TaskTurnSteerPreparation {
  return db().prepareTaskTurnSteerCommand(input);
}

export function markTaskTurnSteerDispatched(
  commandId: string,
  target: TaskTurnSteerIdentity,
  prompt: { promptSha256: string; promptBytes: number },
): TaskControlCommandResult {
  return db().markTaskTurnSteerDispatched(commandId, target, prompt);
}

export function bindTaskTurnSteerEffectivePrompt(
  commandId: string,
  binding: TaskTurnSteerEffectivePromptBinding,
): TaskControlCommandResult {
  return db().bindTaskTurnSteerEffectivePrompt(commandId, binding);
}

export function settleTaskTurnSteerInjected(commandId: string): TaskControlCommandResult {
  return db().settleTaskTurnSteerInjected(commandId);
}

export function rejectTaskTurnSteer(
  commandId: string,
  code: string,
  message: string,
  opts?: { outcome?: "promptRequired"; at?: number },
): TaskControlCommandResult {
  return db().rejectTaskTurnSteer(commandId, code, message, opts);
}

export function markTaskTurnSteerUncertain(
  commandId: string,
  reason?: string,
): TaskControlCommandResult {
  return db().markTaskTurnSteerUncertain(commandId, reason);
}

export function setGoalCommand(
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "goal.set" }> },
): TaskControlCommandResult {
  return db().setGoalCommand(envelope);
}

export function updateGoalCommand(
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "goal.update" }> },
): TaskControlCommandResult {
  return db().updateGoalCommand(envelope);
}

export function getTaskGoal(goalId: string): TaskGoalDetail | undefined {
  return db().getTaskGoal(goalId);
}

export function getActiveTaskGoal(taskId: string): TaskGoalRecord | undefined {
  return db().getActiveTaskGoal(taskId);
}

export function getTaskGoalList(taskId: string): TaskGoalList | undefined {
  return db().getTaskGoalList(taskId);
}

export function compactContextCommand(
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "context.compact" }> },
): TaskControlCommandResult {
  return db().compactContextCommand(envelope);
}

export function ensureTaskContext(taskId: string): TaskContextRevisionDetail | undefined {
  return db().ensureTaskContext(taskId);
}

export function getTaskContextRevision(contextRevisionId: string): TaskContextRevisionDetail | undefined {
  return db().getTaskContextRevision(contextRevisionId);
}

export function getActiveTaskContext(taskId: string): TaskContextRevisionDetail | undefined {
  return db().getActiveTaskContext(taskId);
}

export function listTaskContextRevisions(taskId: string): TaskContextRevisionDetail[] {
  return db().listTaskContextRevisions(taskId);
}

export function getTaskContextView(taskId: string): TaskContextView | undefined {
  return db().getTaskContextView(taskId);
}

export function getTaskLineageView(
  taskId: string,
  workspace?: { eligible: boolean; reason?: string },
): TaskLineageView | undefined {
  return db().getTaskLineageView(taskId, workspace);
}

export function prepareTaskForkCommand(input: PrepareTaskForkInput): {
  command: TaskCommandRecord;
  replayed: boolean;
  preparation?: TaskForkPreparation;
} {
  return db().prepareTaskForkCommand(input);
}

export function rejectTaskForkCommand(
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "task.fork" }> },
  code: string,
  message: string,
  httpStatus = 409,
): TaskControlCommandResult {
  return db().rejectTaskForkCommand(envelope, code, message, httpStatus);
}

export function markTaskForkUncertain(commandId: string, reason: string): TaskCommandRecord {
  return db().markTaskForkUncertain(commandId, reason);
}

export function completeTaskForkCommand(commandId: string): TaskControlCommandResult {
  return db().completeTaskForkCommand(commandId);
}

export function getTaskControlView(taskId: string): TaskControlView | undefined {
  return db().getTaskControlView(taskId);
}

export function setTaskQueueBlockedReason(
  taskId: string,
  reason: string | undefined,
): TaskEventEnvelope | undefined {
  return db().setTaskQueueBlockedReason(taskId, reason);
}

export function getPromptQueueItem(queueItemId: string): PromptQueueItemRecord | undefined {
  return db().getPromptQueueItem(queueItemId);
}

export function listPromptQueue(taskId: string): PromptQueueItemRecord[] {
  return db().listPromptQueue(taskId);
}

export function getTaskTurn(turnId: string): TaskTurnRecord | undefined {
  return db().getTaskTurn(turnId);
}

export function getTaskTurnReplaySeed(turnId: string): TaskTurnReplaySeed | undefined {
  return db().getTaskTurnReplaySeed(turnId);
}

export function getLatestTaskTurn(taskId: string): TaskTurnRecord | undefined {
  return db().getLatestTaskTurn(taskId);
}

export function getActiveTaskTurn(taskId: string): TaskTurnRecord | undefined {
  return db().getActiveTaskTurn(taskId);
}

export function beginInitialTaskTurn(
  run: RunRecord,
  turnId: string,
  target: TaskTurnTarget,
  at?: number,
  automationInput?: AutomationFreshAdmissionInput,
): QueuedTurnAdmission {
  touchRunLifecycle(run);
  return db().beginInitialTaskTurn(run, turnId, target, at, automationInput);
}

export function beginDirectTaskTurn(
  run: RunRecord,
  turnId: string,
  prompt: string,
  target: TaskTurnTarget,
): { turn: TaskTurnRecord; run: RunRecord; events: TaskEventEnvelope[] } {
  return db().beginDirectTaskTurn(run, turnId, prompt, target);
}

export function admitQueuedPrompt(
  taskId: string,
  queueItemId: string,
  target: TaskTurnTarget,
): QueuedTurnAdmission | undefined {
  return db().admitQueuedPrompt(taskId, queueItemId, target);
}

export function markTaskTurnDispatched(taskId: string, turnId: string): TaskEventEnvelope[] {
  return db().markTaskTurnDispatched(taskId, turnId);
}

export function recordTurnInterruptSent(
  taskId: string,
  turnId: string,
  commandId: string,
): TaskEventEnvelope | undefined {
  return db().recordTurnInterruptSent(taskId, turnId, commandId);
}

export function settleTaskTurn(input: TaskTurnSettlement): TaskEventEnvelope[] {
  return db().settleTaskTurn(input);
}

export function saveAgentSession(record: AgentSessionRecord): void {
  db().upsertAgentSession(record);
}

export function getAgentSession(key: string): AgentSessionRecord | undefined {
  return db().getAgentSession(key);
}

export function listAgentSessions(runId?: string): AgentSessionRecord[] {
  return db().listAgentSessions(runId);
}

export function saveProviderState(record: ProviderStateRecord): void {
  db().saveProviderState(record);
}

export function listProviderStates(): ProviderStateRecord[] {
  return db().listProviderStates();
}

export function getMcpRegistryRevision(): number {
  return db().getMcpRegistryRevision();
}

export function getMcpServer(serverId: string): McpServerEntry | undefined {
  return db().getMcpServer(serverId);
}

export function listMcpServers(projectId?: string): McpServerEntry[] {
  return db().listMcpServers(projectId);
}

export function executeMcpRegistryCommand(
  envelope: McpRegistryCommandEnvelope,
  preparedPut?: PreparedMcpPut,
  preparedRejection?: PreparedMcpRejection,
): McpRegistryCommandResult {
  return db().executeMcpRegistryCommand(envelope, preparedPut, preparedRejection);
}

export function savePluginInspection(record: PluginInspection): void {
  db().savePluginInspection(record);
}

export function getPluginInspection(inspectionId: string): PluginInspection | undefined {
  return db().getPluginInspection(inspectionId);
}

export function getPluginRegistryRevision(): number {
  return db().getPluginRegistryRevision();
}

export function getPluginInstallation(pluginId: string): PluginInstallationRecord | undefined {
  return db().getPluginInstallation(pluginId);
}

export function listPluginInstallations(projectId?: string): PluginInstallationRecord[] {
  return db().listPluginInstallations(projectId);
}

export function getPluginRevision(revisionId: string): PluginRevisionRecord | undefined {
  return db().getPluginRevision(revisionId);
}

export function listPluginRevisions(pluginId: string): PluginRevisionRecord[] {
  return db().listPluginRevisions(pluginId);
}

export function listPluginHookTrustBindings(
  pluginId: string,
  revisionId: string,
): PluginHookTrustBinding[] {
  return db().listPluginHookTrustBindings(pluginId, revisionId);
}

export function getPluginRegistryCommand(commandId: string): StoredPluginCommand | undefined {
  return db().getPluginRegistryCommand(commandId);
}

export function getAgentProfileRegistryRevision(): number {
  return db().getAgentProfileRegistryRevision();
}

export function getNativeAgentProfileEntry(profileId: string): AgentProfileCatalogEntry | undefined {
  return db().getNativeAgentProfileEntry(profileId);
}

export function listNativeAgentProfileEntries(projectId?: string): AgentProfileCatalogEntry[] {
  return db().listNativeAgentProfileEntries(projectId);
}

export function getNativeAgentProfileRevision(
  profileId: string,
  revisionId: string,
): AgentProfileRevisionRecord | undefined {
  return db().getNativeAgentProfileRevision(profileId, revisionId);
}

export function listNativeAgentProfileRevisions(profileId: string): AgentProfileRevisionRecord[] {
  return db().listNativeAgentProfileRevisions(profileId);
}

export function getAgentProfileRegistryCommand(commandId: string): StoredAgentProfileCommand | undefined {
  return db().getAgentProfileRegistryCommand(commandId);
}

export function executeAgentProfileRegistryCommand(
  envelope: AgentProfileRegistryCommandEnvelope,
  prepared?: PreparedAgentProfileMutation,
  at?: number,
): AgentProfileRegistryCommandResult {
  return db().executeAgentProfileRegistryCommand(envelope, prepared, at);
}

export function getCommandIdDomains(
  commandId: string,
): Array<"task" | "mcp" | "plugin" | "agent-profile" | "automation" | "automation-notification"> {
  return db().getCommandIdDomains(commandId);
}

export function getAutomationCommand(commandId: string): AutomationCommandRecord | undefined {
  return db().getAutomationCommand(commandId);
}

export function getAutomation(automationId: string): AutomationRecord | undefined {
  return db().getAutomation(automationId);
}

export function listAutomations(options?: Parameters<DurableStore["listAutomations"]>[0]): AutomationRecord[] {
  return db().listAutomations(options);
}

export function getAutomationRevision(
  automationId: string,
  definitionRevision: number,
): AutomationRevisionRecord | undefined {
  return db().getAutomationRevision(automationId, definitionRevision);
}

export function getAutomationOccurrence(occurrenceId: string): AutomationOccurrenceRecord | undefined {
  return db().getAutomationOccurrence(occurrenceId);
}

export function isAutomationTaskTurn(taskId: string, turnId: string): boolean {
  return db().isAutomationTaskTurn(taskId, turnId);
}

export function getAutomationOccurrencePreparation(
  occurrenceId: string,
): ReturnType<DurableStore["getAutomationOccurrencePreparation"]> {
  return db().getAutomationOccurrencePreparation(occurrenceId);
}

export function prepareAutomationOccurrenceCapture(
  input: Parameters<DurableStore["prepareAutomationOccurrenceCapture"]>[0],
): ReturnType<DurableStore["prepareAutomationOccurrenceCapture"]> {
  return db().prepareAutomationOccurrenceCapture(input);
}

export function listAutomationOccurrences(
  automationId: string,
  afterCursor?: number,
  limit?: number,
  beforeCursor?: number,
): AutomationOccurrenceRecord[] {
  return db().listAutomationOccurrences(automationId, afterCursor, limit, beforeCursor);
}

export function executeAutomationCommand(input: {
  envelope: AutomationCommandEnvelope;
  prepared?: PreparedAutomationDefinition;
  resumeNextFireAt?: number;
  at?: number;
}): AutomationCommandExecutionResult {
  return db().executeAutomationCommand(input);
}

export function acquireAutomationSchedulerLock(
  ownerId: string,
  leaseMs: number,
  at?: number,
  processLockHeld?: boolean,
): AutomationSchedulerFence | undefined {
  return db().acquireAutomationSchedulerLock(ownerId, leaseMs, at, processLockHeld);
}

export function renewAutomationSchedulerLock(
  fence: AutomationSchedulerFence,
  leaseMs: number,
  at?: number,
): AutomationSchedulerFence | undefined {
  return db().renewAutomationSchedulerLock(fence, leaseMs, at);
}

export function releaseAutomationSchedulerLock(fence: AutomationSchedulerFence): boolean {
  return db().releaseAutomationSchedulerLock(fence);
}

export function materializeAutomationSlots(
  input: AutomationSlotMaterializationInput,
): AutomationSlotMaterializationResult {
  return db().materializeAutomationSlots(input);
}

export function claimNextAutomationOccurrence(
  fence: AutomationSchedulerFence,
  leaseMs: number,
  at?: number,
  excludedAutomationIds?: readonly string[],
): AutomationOccurrenceClaim | undefined {
  return db().claimNextAutomationOccurrence(fence, leaseMs, at, excludedAutomationIds);
}

export function settleAutomationOccurrenceBeforeDispatch(
  input: Parameters<DurableStore["settleAutomationOccurrenceBeforeDispatch"]>[0],
): AutomationOccurrenceRecord {
  return db().settleAutomationOccurrenceBeforeDispatch(input);
}

export function pauseAutomationForSchedulerAttention(
  fence: AutomationSchedulerFence,
  automationId: string,
  reason: string,
  at?: number,
): AutomationRecord | undefined {
  return db().pauseAutomationForSchedulerAttention(fence, automationId, reason, at);
}

export function requeueAutomationOccurrenceBeforeDispatch(
  fence: AutomationSchedulerFence,
  occurrenceId: string,
  reason: string,
  at?: number,
  retainPreparation?: boolean,
): AutomationOccurrenceRecord {
  return db().requeueAutomationOccurrenceBeforeDispatch(fence, occurrenceId, reason, at, retainPreparation);
}

export function reconcileAutomationOccurrencesAtStartup(
  fence: AutomationSchedulerFence,
  at?: number,
): AutomationOccurrenceRecord[] {
  return db().reconcileAutomationOccurrencesAtStartup(fence, at);
}

export function subscribeAutomationEvents(
  automationId: string | undefined,
  listener: (event: AutomationEventEnvelope) => void,
): () => void {
  return db().subscribeAutomationEvents(automationId, listener);
}

export function listAutomationEvents(
  automationId: string | undefined,
  after: number,
  limit?: number,
): AutomationEventEnvelope[] {
  return db().listAutomationEvents(automationId, after, limit);
}

export function listAutomationNotifications(
  input: Parameters<DurableStore["listAutomationNotifications"]>[0],
): ReturnType<DurableStore["listAutomationNotifications"]> {
  return db().listAutomationNotifications(input);
}

export function getAutomationNotificationReadResult(
  commandId: string,
): AutomationNotificationReadResult | undefined {
  return db().getAutomationNotificationReadResult(commandId);
}

export function executeAutomationNotificationReadCommand(
  command: AutomationNotificationReadCommand,
): AutomationNotificationReadResult {
  return db().executeAutomationNotificationReadCommand(command);
}

export function executePluginRegistryCommand(
  envelope: PluginRegistryCommandEnvelope,
  preparedPut?: PreparedPluginPut,
  preparedRejection?: PreparedPluginRejection,
  at?: number,
): PluginRegistryCommandResult {
  return db().executePluginRegistryCommand(envelope, preparedPut, preparedRejection, at);
}

export function saveProject(project: ProjectRecord): void {
  db().saveProject(project);
}

export function getProject(id: string): ProjectRecord | undefined {
  return db().getProject(id);
}

export function findProjectByRoot(root: string): ProjectRecord | undefined {
  return db().findProjectByRoot(root);
}

export function listProjects(includeArchived = false): ProjectRecord[] {
  return db().listProjects(includeArchived);
}

export function appendFlowRevision(revision: FlowRevision): void {
  db().appendFlowRevision(revision);
}

export function getFlowRevision(revisionId: string): FlowRevision | undefined {
  return db().getFlowRevision(revisionId);
}

export function listFlowRevisions(graphId: string, limit?: number): FlowRevision[] {
  return db().listFlowRevisions(graphId, limit);
}

export function saveFlowProposal(proposal: FlowProposal): void {
  db().saveFlowProposal(proposal);
}

export function getFlowProposal(proposalId: string): FlowProposal | undefined {
  return db().getFlowProposal(proposalId);
}

export function listFlowProposals(filter: Parameters<DurableStore["listFlowProposals"]>[0] = {}): FlowProposal[] {
  return db().listFlowProposals(filter);
}

export function saveKnowledgeEntry(entry: KnowledgeEntry): void {
  db().saveKnowledgeEntry(entry);
}

export function getKnowledgeEntry(id: string): KnowledgeEntry | undefined {
  return db().getKnowledgeEntry(id);
}

export function listKnowledgeEntries(filter: KnowledgeFilter = {}): KnowledgeEntry[] {
  return db().listKnowledgeEntries(filter);
}

export function saveModelObservation(observation: ModelObservation): void {
  db().saveModelObservation(observation);
}

export function updateModelObservationRecord(observation: ModelObservation): void {
  db().updateModelObservationRecord(observation);
}

export function listModelObservations(filter: ObservationFilter = {}): ModelObservation[] {
  return db().listModelObservations(filter);
}

export function recoverInterruptedRuns(): string[] {
  return db().markRunningRunsInterrupted();
}

export function reconcileTaskTurnSteersAtStartup(): string[] {
  return db().reconcileTaskTurnSteersAtStartup();
}

export function reconcileHookActivationsAtStartup(at?: number): string[] {
  return db().reconcileHookActivationsAtStartup(at);
}

export function stopHookBlockedTaskCommand(
  envelope: TaskCommandEnvelope,
  at?: number,
): TaskControlCommandResult {
  return db().stopHookBlockedTaskCommand(envelope, at);
}

export function listUndispatchedFreshAutomationTaskIds(): string[] {
  return db().listUndispatchedFreshAutomationTaskIds();
}

export function prepareHookActivation(input: PrepareHookActivationInput, at?: number): PreparedHookActivation {
  return db().prepareHookActivation(input, at);
}

export function markHookActivationDispatched(
  activationId: string,
  at?: number,
): { detail: TaskHookActivationDetail; claimed: boolean } {
  return db().markHookActivationDispatched(activationId, at);
}

export function settleHookRun(input: SettleHookRunInput, at?: number) {
  return db().settleHookRun(input, at);
}

export function settleHookActivation(input: SettleHookActivationInput, at?: number): TaskHookActivationDetail {
  return db().settleHookActivation(input, at);
}

export function getTaskHookActivation(taskId: string, activationId: string): TaskHookActivationDetail | undefined {
  return db().getTaskHookActivation(taskId, activationId);
}

export function listTaskHookActivations(
  input: Parameters<DurableStore["listTaskHookActivations"]>[0],
): TaskHookActivationList {
  return db().listTaskHookActivations(input);
}

export function getTaskHookActivationCounts(taskId: string) {
  return db().getTaskHookActivationCounts(taskId);
}

export function getHookPrivateOutputs(activationId: string) {
  return db().getHookPrivateOutputs(activationId);
}

export function getHookPrivateInputs(activationId: string) {
  return db().getHookPrivateInputs(activationId);
}

export function getHookPrivateDecision(activationId: string): unknown {
  return db().getHookPrivateDecision(activationId);
}

export function claimHookDeferredArtifacts(
  input: Parameters<DurableStore["claimHookDeferredArtifacts"]>[0],
  at?: number,
) {
  return db().claimHookDeferredArtifacts(input, at);
}

export function settleHookDeferredArtifacts(artifactIds: string[], consumed: boolean, at?: number): void {
  db().settleHookDeferredArtifacts(artifactIds, consumed, at);
}
