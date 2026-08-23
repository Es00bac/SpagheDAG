import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { AUTOMATION_LIMITS } from "./types.js";
import type {
  AgentProfileCatalogEntry,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionRecord,
  AutomationCommandEnvelope,
  AutomationCommandAppliedResult,
  AutomationCommandRecord,
  AutomationDefinition,
  AutomationEventEnvelope,
  AutomationEventPayload,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationRevisionRecord,
  ExtensionInvocationRecord,
  GoalEvidence,
  HookActivationStatus,
  HookCoverageEvidence,
  HookDecisionEvidence,
  HookJsonValue,
  HookRunStatus,
  PluginHookInput,
  PluginHookOutput,
  PluginLifecycleEvent,
  FileCheckpointBundle,
  FileCheckpointRecord,
  FlowProposal,
  FlowRevision,
  KnowledgeEntry,
  KnowledgeKind,
  KnowledgeStatus,
  McpRegistryCommandEnvelope,
  McpRegistryCommandResult,
  McpServerEntry,
  McpServerInput,
  ModelObservation,
  MutationPreviewRecord,
  PluginCatalogEntry,
  PluginHookTrustBinding,
  PluginInspection,
  PluginInstallationRecord,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandResult,
  PluginRevisionRecord,
  ProjectRecord,
  ProviderId,
  PromptQueueItemRecord,
  RunDeliverableEvidence,
  RunOutcome,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandError,
  TaskCommandRecord,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskControlView,
  TaskEventEnvelope,
  TaskForkLineageEntry,
  TaskForkResult,
  TaskGoalDetail,
  TaskGoalList,
  TaskGoalRecord,
  TaskGoalState,
  TaskHookActivationDetail,
  TaskHookActivationList,
  TaskHookActivationSummary,
  TaskHookPlanEntry,
  TaskHookLimits,
  TaskHookRunEvidence,
  TaskHookView,
  TaskQueueAdmission,
  TaskQueueMode,
  TaskReferenceRecord,
  TaskTurnRecord,
  TaskTurnSteerResult,
  TaskLineageView,
  TerminalTaskTurnStatus,
  UploadRecord,
  WsEvent,
} from "./types.js";
import {
  EXECUTION_CHECKPOINT_PROTOCOL,
  EXECUTION_CHECKPOINT_VERSION,
  DURABLE_LINEAR_CHECKPOINT_COVERAGE,
  DURABLE_SCHEDULER_MODE,
  DURABLE_STRUCTURED_CHECKPOINT_COVERAGE,
  DURABLE_STRUCTURED_SCHEDULER_MODE,
  OBSERVATIONAL_CHECKPOINT_COVERAGE,
  canonicalJson,
  checkpointStateHash,
  compileDeterministicSchedulerPlan,
  compileRecoverableSchedulerPlan,
  compileDurableStructuredSchedulerPlan,
  effectIntentHash,
  runtimeEffectId,
  sha256,
  validateStructuredSchedulerFrontier,
  type EffectState,
  type EffectTransitionRecord,
  type ExecutionCheckpointRecord,
  type ExecutionCheckpointState,
  type ExecutionGenerationRecord,
  type SchedulerGenerationRecord,
  type SchedulerPlan,
  type SchedulerRecoveryAssessment,
  type StructuredSchedulerFrontier,
  type SchedulerWorkItemRecord,
  type SchedulerWorkItemState,
  type PrepareEffectInput,
  type RuntimeEffectRecord,
  type RuntimeExecutionState,
  type RuntimeRecoveryState,
  type TaskRuntimeRecord,
} from "./runtimeJournal.js";
import { reduceHookCohort } from "./hookReducer.js";

interface JsonRow {
  record_json: string;
}

interface EventRow {
  payload_json: string;
}

interface EventEnvelopeRow extends EventRow {
  seq: number;
  ts: number;
  event_id: string;
  turn_id: string;
  parent_event_id: string | null;
}

interface EventMigrationRow extends EventRow {
  id: number;
  run_id: string;
  seq: number;
  ts: number;
  event_id: string | null;
  turn_id: string | null;
  parent_event_id: string | null;
}

interface CommandRow {
  command_id: string;
  task_id: string;
  actor: string;
  expected_revision: number;
  intent_type: TaskCommandRecord["intentType"];
  intent_json: string;
  status: TaskCommandRecord["status"];
  revision_before: number | null;
  revision_after: number | null;
  http_status: number | null;
  result_json: string | null;
  error_json: string | null;
  created_at: number;
  completed_at: number | null;
}

interface HookActivationRow {
  seq: number;
  activation_id: string;
  task_id: string;
  event: string;
  subject_id: string;
  subject_sha256: string;
  scope_key: string;
  predecessor_seq: number | null;
  status: HookActivationStatus;
  hook_plan_digest: string;
  public_json: string;
  subject_json: string;
  private_decision_json: string | null;
  prepared_at: number;
  started_at: number | null;
  settled_at: number | null;
}

interface HookRunRow {
  run_id: string;
  activation_id: string;
  frozen_order: number;
  status: HookRunStatus;
  public_json: string;
  private_input_json: string;
  private_env_json: string;
  private_output_json: string | null;
  prepared_at: number;
  dispatched_at: number | null;
  settled_at: number | null;
}

export interface PrepareHookActivationInput {
  activationId: string;
  taskId: string;
  event: PluginLifecycleEvent;
  subjectId: string;
  subjectSha256: string;
  scopeKey: string;
  turnId?: string;
  nodeId?: string;
  logicalSessionId?: string;
  sessionGeneration?: number;
  dispatchId?: string;
  contextRevisionId?: string;
  coverage: HookCoverageEvidence;
  sourcePluginDigest: string;
  hookPlanDigest: string;
  originalInputSha256: string;
  originalInput: HookJsonValue;
  limits: TaskHookLimits;
  subject: PluginHookInput["subject"];
  cohort: Array<{
    entry: TaskHookPlanEntry;
    inputSha256: string;
    inputBytes: number;
    input: PluginHookInput;
    environment: Record<string, string>;
  }>;
}

export interface PreparedHookActivation {
  detail: TaskHookActivationDetail;
  replay: boolean;
  privateDecision?: unknown;
}

export interface SettleHookRunInput {
  runId: string;
  status: Extract<HookRunStatus, "succeeded" | "failed" | "timed_out" | "uncertain">;
  stdoutSha256?: string;
  stdoutBytes?: number;
  stderrSha256?: string;
  stderrBytes?: number;
  outputAction?: PluginHookOutput["action"];
  reason: string;
  privateOutput?: PluginHookOutput;
}

export interface SettleHookActivationInput {
  activationId: string;
  status: Extract<HookActivationStatus, "settled" | "needs_operator">;
  decision: HookDecisionEvidence;
  privateDecision?: unknown;
  deferredArtifacts?: Array<{
    artifactId: string;
    taskId: string;
    turnId?: string;
    dispatchId?: string;
    logicalSessionId?: string;
    kind: "next_provider_prompt" | "stop_continuation";
    contentSha256: string;
    contentBytes: number;
    content: unknown;
  }>;
}

interface AutomationCommandRow {
  command_id: string;
  automation_id: string;
  actor: string;
  expected_revision: number;
  intent_type: AutomationCommandRecord["intent"]["type"];
  envelope_json: string;
  status: AutomationCommandRecord["status"];
  revision_before: number | null;
  revision_after: number | null;
  http_status: number | null;
  result_json: string | null;
  error_json: string | null;
  created_at: number;
  completed_at: number | null;
}

interface AutomationEventRow {
  cursor: number;
  seq: number;
  event_id: string;
  automation_id: string;
  occurrence_id: string | null;
  ts: number;
  event_type: AutomationEventPayload["type"];
  payload_json: string;
  notification: number;
}

interface UploadRow {
  record_json: string;
}

interface TaskReferenceRow {
  record_json: string;
}

interface FileCheckpointRow {
  record_json: string;
  payload_json: string;
}

interface FileCheckpointBlobRow {
  sha256: string;
  content: Uint8Array;
}

interface MutationPreviewRow {
  record_json: string;
  consumed_by_command_id: string | null;
}

interface RuntimeRow {
  task_id: string;
  generation: number;
  execution_state: RuntimeExecutionState;
  recovery_state: RuntimeRecoveryState;
  recovery_reason: string | null;
  scheduler_revision: number;
  current_checkpoint_id: string | null;
  graph_hash: string;
  created_at: number;
  updated_at: number;
}

interface GenerationRow {
  task_id: string;
  generation: number;
  graph_hash: string;
  graph_json: string;
  engine_version: string;
  context_revision: number;
  permission_profile_json: string;
  budget_json: string;
  created_at: number;
  ended_at: number | null;
  terminal_state: RuntimeExecutionState | null;
}

interface CheckpointRow {
  checkpoint_id: string;
  task_id: string;
  generation: number;
  ordinal: number;
  scheduler_revision: number;
  schema_version: 1;
  reason: string;
  restorable: 0 | 1;
  coverage_json: string;
  state_json: string;
  state_hash: string;
  last_event_seq: number;
  created_at: number;
}

interface SchedulerGenerationRow {
  task_id: string;
  generation: number;
  mode: SchedulerGenerationRecord["mode"];
  status: SchedulerGenerationRecord["status"];
  plan_json: string;
  frontier_json: string | null;
  unavailable_reason: string | null;
  final_output: string | null;
  created_at: number;
  updated_at: number;
}

interface SchedulerWorkItemRow {
  task_id: string;
  generation: number;
  ordinal: number;
  node_id: string;
  status: SchedulerWorkItemState;
  inputs_json: string;
  outputs_json: string | null;
  next_node_id: string | null;
  started_at: number | null;
  completed_at: number | null;
}

interface EffectRow {
  effect_id: string;
  task_id: string;
  generation: number;
  attempt_id: string;
  source_kind: string;
  source_call_id: string;
  operation: string;
  recovery_class: RuntimeEffectRecord["recoveryClass"];
  state: EffectState;
  intent_hash: string;
  redacted_intent_json: string;
  result_json: string | null;
  evidence_json: string | null;
  dispatch_count: number;
  prepared_at: number;
  dispatched_at: number | null;
  settled_at: number | null;
  updated_at: number;
}

interface EffectTransitionRow {
  effect_id: string;
  ordinal: number;
  from_state: EffectState | null;
  to_state: EffectState;
  actor: string;
  reason: string;
  evidence_json: string | null;
  created_at: number;
}

interface TaskControlRow {
  task_id: string;
  queue_mode: TaskQueueMode;
  next_queue_ordinal: number;
  next_turn_ordinal: number;
  active_turn_id: string | null;
  blocked_reason: string | null;
  updated_at: number;
}

interface PromptQueueRow {
  queue_item_id: string;
  task_id: string;
  ordinal: number;
  node_id: string;
  session_key: string;
  prompt: string;
  prompt_sha256: string;
  reference_ids_json: string;
  extension_invocation_ids_json: string;
  graph_extension_invocation_ids_json: string;
  extension_implicit: "allow" | "deny";
  context_revision_id: string | null;
  goal_id: string | null;
  status: PromptQueueItemRecord["status"];
  admitted_turn_id: string | null;
  created_by_command_id: string;
  created_at: number;
  updated_at: number;
}

interface TaskTurnRow {
  turn_id: string;
  task_id: string;
  ordinal: number;
  queue_item_id: string | null;
  node_id: string;
  generation: number;
  status: TaskTurnRecord["status"];
  dispatch_state: TaskTurnRecord["dispatchState"];
  prompt_sha256: string;
  provider: ProviderId | null;
  model: string | null;
  effort: string | null;
  context_revision_id: string | null;
  goal_id: string | null;
  operator_prompt: string | null;
  context_replay_required: 0 | 1;
  context_replay_from_seq: number | null;
  context_replay_to_seq: number | null;
  context_replay_sha256: string | null;
  usage_baseline_input: number;
  usage_baseline_output: number;
  hook_activation_id: string | null;
  start_seq: number | null;
  end_seq: number | null;
  started_at: number | null;
  ended_at: number | null;
  reason: string | null;
}

interface TaskGoalRow {
  goal_id: string;
  task_id: string;
  state: TaskGoalState;
  record_json: string;
  created_at: number;
  updated_at: number;
}

interface TaskContextRow {
  task_id: string;
  active_revision_id: string;
  next_ordinal: number;
  updated_at: number;
}

interface ContextRevisionRow {
  context_revision_id: string;
  task_id: string;
  ordinal: number;
  parent_revision_id: string | null;
  kind: TaskContextRevisionDetail["kind"];
  dispatch_mode: TaskContextRevisionDetail["dispatchMode"];
  source_from_seq: number;
  source_to_seq: number;
  source_sha256: string;
  record_json: string;
  created_at: number;
}

interface TaskForkPreparationRow {
  command_id: string;
  parent_task_id: string;
  child_task_id: string;
  child_project_id: string;
  project_id: string;
  source_root: string;
  worktree_path: string;
  child_root: string;
  head_oid: string;
  base_turn_id: string;
  base_event_seq: number;
  expected_head_seq: number;
  state: "prepared" | "succeeded" | "uncertain";
  record_json: string;
  created_at: number;
  updated_at: number;
}

export interface TaskForkPreparation {
  commandId: string;
  parentTaskId: string;
  childTaskId: string;
  childProjectId: string;
  projectId: string;
  sourceRoot: string;
  worktreePath: string;
  childRoot: string;
  headOid: string;
  baseTurnId: string;
  baseEventSeq: number;
  expectedHeadSeq: number;
  state: TaskForkPreparationRow["state"];
  createdAt: number;
  updatedAt: number;
}

export interface PrepareTaskForkInput {
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "task.fork" }> };
  workspace: {
    childProjectId: string;
    projectId: string;
    sourceRoot: string;
    worktreePath: string;
    childRoot: string;
    headOid: string;
  };
  at?: number;
}

interface TaskForkPreparationSnapshot extends TaskForkPreparation {
  contextSummary: string;
  contextSource: { fromSeq: number; toSeq: number; eventCount: number; sha256: string; bytes: number };
  retained: TaskContextRevisionDetail["retained"];
  configDigest: string;
}

export interface EffectPreparation {
  created: boolean;
  record: RuntimeEffectRecord;
}

export interface SchedulerWorkStart {
  item: SchedulerWorkItemRecord;
  events: TaskEventEnvelope[];
  checkpoint?: ExecutionCheckpointRecord;
}

export interface SchedulerWorkCommit {
  item: SchedulerWorkItemRecord;
  next?: SchedulerWorkItemRecord;
  events: TaskEventEnvelope[];
  checkpoint: ExecutionCheckpointRecord;
  terminal: boolean;
}

export interface SchedulerRecoveryStart {
  assessment: SchedulerRecoveryAssessment;
  event: TaskEventEnvelope;
  checkpoint: ExecutionCheckpointRecord;
  command?: TaskCommandRecord;
}

type SchedulerFrontierValidation =
  | {
      ok: true;
      frontier: SchedulerWorkItemRecord;
      structuredFrontier?: StructuredSchedulerFrontier;
    }
  | { ok: false; reason: string };

export interface CommandClaim {
  created: boolean;
  record: TaskCommandRecord;
}

export interface UploadClaim {
  created: boolean;
  record: UploadRecord;
}

export interface TaskControlCommandResult {
  command: TaskCommandRecord;
  replayed: boolean;
  events: TaskEventEnvelope[];
  automationEvents?: AutomationEventEnvelope[];
}

/** Private composite identity copied from the exact live ACP dispatch. */
export interface TaskTurnSteerIdentity {
  taskId: string;
  turnId: string;
  nodeId: string;
  sessionKey: string;
  backend: ProviderId;
  sessionId: string;
  dispatchId: string;
  generation: number;
}

export interface PrepareTaskTurnSteerInput {
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "turn.steer" }> };
  target?: TaskTurnSteerIdentity & {
    mode: "immediate" | "unsupported";
    availability: "ready" | "busy" | "unsupported";
    reason?: "steer_in_flight" | "capability_not_advertised" | "adapter_not_fail_closed";
  };
  at?: number;
}

export interface TaskTurnSteerPreparation extends TaskControlCommandResult {
  effect?: RuntimeEffectRecord;
  target?: TaskTurnSteerIdentity;
  shouldDispatch: boolean;
}

export interface TaskTurnSteerEffectivePromptBinding {
  hookActivationId: string;
  effectivePromptSha256: string;
  effectivePromptBytes: number;
}

export interface EnqueuePromptInput {
  envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "prompt.enqueue" }> };
  referenceIds: string[];
  /** Immutable records captured outside SQLite and committed with admission. */
  referenceRecords?: TaskReferenceRecord[];
  extensionInvocations: ExtensionInvocationRecord[];
  activeExtensionInvocationIds: string[];
  graphExtensionInvocationIds: Record<string, string[]>;
  extensionImplicit: "allow" | "deny";
  automation?: {
    occurrenceId: string;
    schedulerOwnerId: string;
    schedulerGeneration: number;
    taskSnapshotDigest: string;
    /** Actual preflight snapshot time; capture I/O occurs before the SQLite transaction. */
    capturedAt: number;
    /** Exact dynamic existing-task boundary captured for this occurrence. */
    taskRevision?: number;
    contextRevisionId?: string;
  };
  at?: number;
}

export interface QueuedTurnAdmission {
  item: PromptQueueItemRecord;
  turn: TaskTurnRecord;
  run: RunRecord;
  events: TaskEventEnvelope[];
  automationEvents?: AutomationEventEnvelope[];
}

export interface TaskTurnTarget {
  nodeId: string;
  provider?: ProviderId;
  model?: string;
  effort?: string;
  /** True only when this dispatch will create/recreate a context-scoped ACP session. */
  contextReplayRequired?: boolean;
  /**
   * True when admission is starting a FRESH execution over the same workspace
   * because no session could be continued. The queue row is retargeted onto
   * this write-capable seat and its new session key, durably, so the admitted
   * turn still names exactly the lane that will run.
   */
  freshMission?: boolean;
  /** Exact durable session key for a fresh-mission dispatch. */
  sessionKey?: string;
}

export interface TaskTurnReplaySeed {
  contextRevisionId: string;
  fromSeq: number;
  toSeq: number;
  sourceSha256: string;
  transcript: string;
}

export interface TaskTurnSettlement {
  taskId: string;
  turnId: string;
  status: "succeeded" | "failed" | "interrupted";
  finalOutput: string;
  totalUsage: { inputTokens: number; outputTokens: number };
  usageKnown?: { inputTokens: boolean; outputTokens: boolean };
  reason?: string;
  recoveryState?: "none" | "unavailable" | "recoverable" | "needs_operator";
  /** Terminal delivery axis stamped by the engine; forwarded onto run-end. */
  runOutcome?: RunOutcome;
  runDeliverableEvidence?: RunDeliverableEvidence;
  at?: number;
}

export interface PrepareGitCommandInput {
  commandId: string;
  projectId: string;
  effect: PrepareEffectInput;
  event: Extract<WsEvent, { type: "git-operation" }>;
  preview?: {
    token: string;
    action: MutationPreviewRecord["action"];
    taskRevision: number;
    workspaceHash: string;
    selectionHash: string;
    confirmation: string;
  };
  safetyCheckpoint?: FileCheckpointBundle;
  checkpointEvent?: Extract<WsEvent, { type: "file-checkpoint" }>;
  at?: number;
}

export interface CompleteGitCommandInput {
  commandId: string;
  effectId: string;
  run: RunRecord;
  result: unknown;
  event: Extract<WsEvent, { type: "git-operation" }>;
  at?: number;
}

export interface CommandSettlement {
  status: "applied" | "rejected";
  revisionBefore?: number;
  revisionAfter?: number;
  httpStatus: number;
  result?: unknown;
  error?: TaskCommandError;
}

export interface PreparedAutomationDefinition {
  definition: AutomationDefinition;
  snapshot: AutomationRevisionRecord["snapshot"];
  nextFireAt?: number;
}

export interface AutomationCommandExecutionResult {
  command: AutomationCommandRecord;
  replayed: boolean;
  automation?: AutomationRecord;
  occurrence?: AutomationOccurrenceRecord;
  events: AutomationEventEnvelope[];
  /** Target-specific cancellation that the caller must perform after commit. */
  interrupt?:
    | { mode: "turn"; taskId: string; turnId: string }
    | { mode: "task"; taskId: string };
}

export interface AutomationSchedulerFence {
  ownerId: string;
  generation: number;
  leaseExpiresAt: number;
}

export interface AutomationSlotMaterializationInput {
  fence: AutomationSchedulerFence;
  automationId: string;
  expectedDefinitionRevision: number;
  expectedNextFireAt: number;
  scheduledFor: number[];
  /** Scheduler-owned terminal disposition for selected slots (misfire/scan failure). */
  forceDispositions?: Array<{
    scheduledFor: number;
    status: "skipped" | "needs_attention";
    reason: string;
  }>;
  systemPauseReason?: string;
  nextFireAt?: number;
  misfire?: {
    missedFrom: number;
    missedThrough: number;
    missedCount: number;
  };
  at?: number;
}

export interface AutomationSlotMaterializationResult {
  automation: AutomationRecord;
  occurrences: AutomationOccurrenceRecord[];
  events: AutomationEventEnvelope[];
  replayed: boolean;
}

export interface AutomationOccurrenceClaim {
  occurrence: AutomationOccurrenceRecord;
  revision: AutomationRevisionRecord;
  automation: AutomationRecord;
  events: AutomationEventEnvelope[];
}

export interface AutomationOccurrencePreparation {
  occurrenceId: string;
  taskId: string;
  commandId: string;
  records: TaskReferenceRecord[];
  capturedAt: number;
  taskSnapshotDigest: string;
  /** Present for existing-task targets; binds dynamic-latest context truth. */
  taskRevision?: number;
  contextRevisionId?: string;
  createdAt: number;
}

export interface AutomationFreshAdmissionInput {
  occurrenceId: string;
  taskCommandId: string;
  schedulerOwnerId: string;
  schedulerGeneration: number;
  taskSnapshotDigest: string;
  capturedAt: number;
  /** Immutable records captured outside SQLite and committed with admission. */
  referenceRecords?: TaskReferenceRecord[];
  /** Deterministic isolated-worktree project committed with the task. */
  projectRecord?: ProjectRecord;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function durableUuid(value: string | null): string | undefined {
  return value && UUID_PATTERN.test(value) ? value : undefined;
}

function deterministicUuid(...parts: string[]): string {
  const hex = sha256(canonicalJson(parts)).slice(0, 32).split("");
  hex[12] = "5";
  const variant = Number.parseInt(hex[16]!, 16);
  hex[16] = ((variant & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function taskEventEnvelope(
  taskId: string,
  row: EventEnvelopeRow,
): TaskEventEnvelope {
  const raw = JSON.parse(row.payload_json) as WsEvent;
  const payload: TaskEventEnvelope["payload"] = raw.type === "run-end"
    ? { ...raw, lastSettledSeq: row.seq }
    : raw;
  return {
    protocol: "spaghedag.task-events",
    version: 1,
    eventId: row.event_id,
    taskId,
    turnId: row.turn_id,
    seq: row.seq,
    parentEventId: row.parent_event_id,
    timestamp: new Date(row.ts).toISOString(),
    type: raw.type,
    payload,
    schema: `spaghedag.task-events/${raw.type}@1`,
  };
}

function automationEventEnvelope(row: AutomationEventRow): AutomationEventEnvelope {
  const payload = JSON.parse(row.payload_json) as AutomationEventPayload;
  return {
    protocol: "spaghedag.automation-events",
    version: 1,
    cursor: row.cursor,
    seq: row.seq,
    eventId: row.event_id,
    automationId: row.automation_id,
    ...(row.occurrence_id ? { occurrenceId: row.occurrence_id } : {}),
    timestamp: new Date(row.ts).toISOString(),
    type: payload.type,
    payload,
    notification: row.notification === 1,
    schema: `spaghedag.automation-events/${payload.type}@1`,
  };
}

function automationCommandRecord(row: AutomationCommandRow): AutomationCommandRecord {
  const envelope = JSON.parse(row.envelope_json) as AutomationCommandEnvelope;
  return {
    ...envelope,
    status: row.status,
    ...(row.revision_before !== null ? { revisionBefore: row.revision_before } : {}),
    ...(row.revision_after !== null ? { revisionAfter: row.revision_after } : {}),
    ...(row.http_status !== null ? { httpStatus: row.http_status } : {}),
    ...(row.result_json !== null
      ? { result: JSON.parse(row.result_json) as AutomationCommandAppliedResult }
      : {}),
    ...(row.error_json !== null ? { error: JSON.parse(row.error_json) as TaskCommandError } : {}),
    createdAt: row.created_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  };
}

function automationOccurrenceOutcome(
  status: AutomationOccurrenceRecord["status"],
): AutomationOccurrenceRecord["outcome"] | undefined {
  if (status === "succeeded") {
    return { executionStatus: "completed", verificationStatus: "unverified" };
  }
  if (status === "failed") return { executionStatus: "failed", verificationStatus: "not_configured" };
  if (status === "interrupted") return { executionStatus: "interrupted", verificationStatus: "unknown" };
  if (status === "cancelled") return { executionStatus: "cancelled", verificationStatus: "not_configured" };
  if (status === "skipped") return { executionStatus: "skipped", verificationStatus: "not_configured" };
  if (status === "needs_attention") return { executionStatus: "needs_attention", verificationStatus: "unknown" };
  return undefined;
}

function taskRuntimeRecord(row: RuntimeRow): TaskRuntimeRecord {
  return {
    taskId: row.task_id,
    generation: row.generation,
    executionState: row.execution_state,
    recoveryState: row.recovery_state,
    ...(row.recovery_reason !== null ? { recoveryReason: row.recovery_reason } : {}),
    schedulerRevision: row.scheduler_revision,
    ...(row.current_checkpoint_id !== null
      ? { currentCheckpointId: row.current_checkpoint_id }
      : {}),
    graphHash: row.graph_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function executionGenerationRecord(row: GenerationRow): ExecutionGenerationRecord {
  return {
    taskId: row.task_id,
    generation: row.generation,
    graphHash: row.graph_hash,
    graph: JSON.parse(row.graph_json) as unknown,
    engineVersion: row.engine_version,
    contextRevision: row.context_revision,
    permissionProfile: JSON.parse(row.permission_profile_json) as unknown,
    budget: JSON.parse(row.budget_json) as unknown,
    createdAt: row.created_at,
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
    ...(row.terminal_state !== null ? { terminalState: row.terminal_state } : {}),
  };
}

function executionCheckpointRecord(row: CheckpointRow): ExecutionCheckpointRecord {
  return {
    checkpointId: row.checkpoint_id,
    taskId: row.task_id,
    generation: row.generation,
    ordinal: row.ordinal,
    schedulerRevision: row.scheduler_revision,
    schemaVersion: row.schema_version,
    reason: row.reason,
    restorable: row.restorable === 1,
    coverage: JSON.parse(row.coverage_json) as Record<string, boolean>,
    state: JSON.parse(row.state_json) as ExecutionCheckpointState,
    stateHash: row.state_hash,
    lastEventSeq: row.last_event_seq,
    createdAt: row.created_at,
  };
}

function schedulerGenerationRecord(row: SchedulerGenerationRow): SchedulerGenerationRecord {
  return {
    taskId: row.task_id,
    generation: row.generation,
    mode: row.mode,
    status: row.status,
    plan: JSON.parse(row.plan_json) as SchedulerPlan,
    ...(row.frontier_json !== null
      ? { frontier: JSON.parse(row.frontier_json) as StructuredSchedulerFrontier }
      : {}),
    ...(row.unavailable_reason !== null ? { unavailableReason: row.unavailable_reason } : {}),
    ...(row.final_output !== null ? { finalOutput: row.final_output } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function schedulerWorkItemRecord(row: SchedulerWorkItemRow): SchedulerWorkItemRecord {
  return {
    taskId: row.task_id,
    generation: row.generation,
    ordinal: row.ordinal,
    nodeId: row.node_id,
    status: row.status,
    inputs: JSON.parse(row.inputs_json) as string[],
    ...(row.outputs_json !== null ? { outputs: JSON.parse(row.outputs_json) as string[] } : {}),
    ...(row.next_node_id !== null ? { nextNodeId: row.next_node_id } : {}),
    ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  };
}

function runtimeEffectRecord(row: EffectRow): RuntimeEffectRecord {
  return {
    effectId: row.effect_id,
    taskId: row.task_id,
    generation: row.generation,
    attemptId: row.attempt_id,
    sourceKind: row.source_kind,
    sourceCallId: row.source_call_id,
    operation: row.operation,
    recoveryClass: row.recovery_class,
    state: row.state,
    intentHash: row.intent_hash,
    redactedIntent: JSON.parse(row.redacted_intent_json) as unknown,
    ...(row.result_json !== null ? { result: JSON.parse(row.result_json) as unknown } : {}),
    ...(row.evidence_json !== null ? { evidence: JSON.parse(row.evidence_json) as unknown } : {}),
    dispatchCount: row.dispatch_count,
    preparedAt: row.prepared_at,
    ...(row.dispatched_at !== null ? { dispatchedAt: row.dispatched_at } : {}),
    ...(row.settled_at !== null ? { settledAt: row.settled_at } : {}),
    updatedAt: row.updated_at,
  };
}

function effectTransitionRecord(row: EffectTransitionRow): EffectTransitionRecord {
  return {
    effectId: row.effect_id,
    ordinal: row.ordinal,
    ...(row.from_state !== null ? { fromState: row.from_state } : {}),
    toState: row.to_state,
    actor: row.actor,
    reason: row.reason,
    ...(row.evidence_json !== null ? { evidence: JSON.parse(row.evidence_json) as unknown } : {}),
    createdAt: row.created_at,
  };
}

function promptQueueItemRecord(row: PromptQueueRow): PromptQueueItemRecord {
  return {
    queueItemId: row.queue_item_id,
    taskId: row.task_id,
    ordinal: row.ordinal,
    nodeId: row.node_id,
    sessionKey: row.session_key,
    prompt: row.prompt,
    promptSha256: row.prompt_sha256,
    referenceIds: JSON.parse(row.reference_ids_json) as string[],
    extensionInvocationIds: JSON.parse(row.extension_invocation_ids_json) as string[],
    graphExtensionInvocationIds: JSON.parse(row.graph_extension_invocation_ids_json) as Record<string, string[]>,
    extensionImplicit: row.extension_implicit,
    ...(row.context_revision_id !== null ? { contextRevisionId: row.context_revision_id } : {}),
    ...(row.goal_id !== null ? { goalId: row.goal_id } : {}),
    status: row.status,
    ...(row.admitted_turn_id !== null ? { admittedTurnId: row.admitted_turn_id } : {}),
    createdByCommandId: row.created_by_command_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function taskTurnRecord(row: TaskTurnRow): TaskTurnRecord {
  return {
    turnId: row.turn_id,
    taskId: row.task_id,
    ordinal: row.ordinal,
    ...(row.queue_item_id !== null ? { queueItemId: row.queue_item_id } : {}),
    nodeId: row.node_id,
    generation: row.generation,
    status: row.status,
    dispatchState: row.dispatch_state,
    promptSha256: row.prompt_sha256,
    ...(row.provider !== null ? { provider: row.provider } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.effort !== null ? { effort: row.effort } : {}),
    ...(row.context_revision_id !== null ? { contextRevisionId: row.context_revision_id } : {}),
    ...(row.goal_id !== null ? { goalId: row.goal_id } : {}),
    ...(row.hook_activation_id !== null ? { hookActivationId: row.hook_activation_id } : {}),
    ...(row.start_seq !== null ? { startSeq: row.start_seq } : {}),
    ...(row.end_seq !== null ? { endSeq: row.end_seq } : {}),
    ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
  };
}

export interface AgentSessionRecord {
  key: string;
  runId: string;
  nodeId: string;
  backend: ProviderId;
  agentSessionId: string;
  cwd: string;
  status: "idle" | "running" | "closed" | "error";
  protocolVersion: number;
  capabilities: unknown;
  /** Last effective ACP session mode, used to preserve restored policy exactly. */
  sessionMode?: string;
  /** Exact non-secret MCP configuration identity used to create/resume this session. */
  mcpConfigurationDigest?: string;
  createdAt: number;
  updatedAt: number;
}

/** Provider-advertised durable reload capability used by control/admission. */
/**
 * Deliberation stages whose lane policy is hard-forced to `deny` at spawn.
 * A continuation can never be usefully targeted at one: the seat cannot write,
 * so "make it so" sent there is guaranteed to produce advice, not work.
 */
const READ_ONLY_CONTINUATION_STAGES = new Set(["plan", "propose", "judge", "verify"]);

export type ContinuationSeatKind = "execute" | "read-only" | "unknown";

/**
 * Classify a durable session's seat from the frozen graph. Fixed agent nodes
 * declare themselves; synthetic adaptive/model-map lane ids carry their stage
 * in the id (`exec-work/execute-1`), which is the only place that truth lives.
 */
export function continuationSeatKind(
  graph: { nodes: Array<{ id: string; type: string }> },
  nodeId: string,
): ContinuationSeatKind {
  const fixed = graph.nodes.find((node) => node.id === nodeId);
  if (fixed) {
    if (fixed.type === "model") return "execute";
    if (fixed.type === "review") return "read-only";
    return "unknown";
  }
  const parent = graph.nodes
    .filter((node) => nodeId.startsWith(`${node.id}/`))
    .sort((left, right) => right.id.length - left.id.length)[0];
  if (!parent) return "unknown";
  const suffix = nodeId.slice(parent.id.length + 1);
  const stage = /^(plan|propose|judge|execute|verify)-\d+(?:-\d+)?$/.exec(suffix)?.[1];
  if (!stage) return "unknown";
  return READ_ONLY_CONTINUATION_STAGES.has(stage) ? "read-only" : "execute";
}

/**
 * Order sessions the way a continuation with no client-chosen node should
 * prefer them: write-capable execute seats first, then unclassifiable seats,
 * and read-only deliberation lanes last — never silently, always still listed
 * so an explicit operator choice remains possible. Recency breaks ties, which
 * is the previous behaviour for any single tier.
 */
export function preferContinuationSessions(
  graph: { nodes: Array<{ id: string; type: string }> },
  sessions: AgentSessionRecord[],
): AgentSessionRecord[] {
  const rank = (session: AgentSessionRecord): number => {
    const kind = continuationSeatKind(graph, session.nodeId);
    return kind === "execute" ? 0 : kind === "unknown" ? 1 : 2;
  };
  return [...sessions].sort((left, right) =>
    rank(left) - rank(right)
    || right.updatedAt - left.updatedAt
    || right.key.localeCompare(left.key));
}

export function agentSessionSupportsDurableResume(session: AgentSessionRecord): boolean {
  const capabilities = session.capabilities as {
    sessionCapabilities?: { resume?: unknown };
    loadSession?: unknown;
  } | undefined;
  return session.backend !== "kimi-api"
    && Boolean(capabilities?.sessionCapabilities?.resume || capabilities?.loadSession);
}

export interface ProviderStateRecord {
  provider: ProviderId;
  cooldownUntil?: number;
  lastLimitAt?: number;
  lastLimitMessage?: string;
  lastSuccessAt?: number;
}

interface AgentSessionRow {
  session_key: string;
  run_id: string;
  node_id: string;
  backend: ProviderId;
  agent_session_id: string;
  cwd: string;
  status: AgentSessionRecord["status"];
  protocol_version: number;
  capabilities_json: string;
  session_mode: string | null;
  mcp_configuration_digest: string | null;
  created_at: number;
  updated_at: number;
}

interface ProviderStateRow {
  provider: ProviderId;
  cooldown_until: number | null;
  last_limit_at: number | null;
  last_limit_message: string | null;
  last_success_at: number | null;
}

interface McpServerRow {
  record_json: string;
}

interface McpCommandRow {
  envelope_json: string;
  result_json: string;
}

interface PluginJsonRow {
  record_json: string;
}

interface PluginCommandRow {
  envelope_json: string;
  result_json: string;
}

interface AgentProfileCommandRow {
  envelope_json: string;
  result_json: string;
}

export interface StoredAgentProfileCommand {
  envelopeJson: string;
  result: AgentProfileRegistryCommandResult;
}

export interface PreparedAgentProfileMutation {
  profileId: string;
  revision?: AgentProfileRevisionRecord;
  maxRegistryProfiles: number;
}

export interface PreparedPluginPut {
  inspectionId: string;
  revision: PluginRevisionRecord;
  maxRegistryPlugins: number;
}

export interface PreparedPluginRejection {
  code: string;
  message: string;
}

export interface StoredPluginCommand {
  envelopeJson: string;
  result: PluginRegistryCommandResult;
}

export interface PreparedMcpPut {
  server: McpServerInput;
  configDigest: string;
  readiness: McpServerEntry["readiness"];
  maxRegistryServers: number;
}

export interface PreparedMcpRejection {
  code: string;
  message: string;
}

function mcpConfigDigest(server: McpServerInput): string {
  return sha256(canonicalJson({
    serverId: server.serverId,
    name: server.name,
    scope: server.scope,
    ...(server.projectId ? { projectId: server.projectId } : {}),
    enabled: server.enabled,
    transport: server.transport,
    timeoutMs: server.timeoutMs,
  }));
}

function currentMcpReadiness(server: McpServerInput, checkedAt: number): McpServerEntry["readiness"] {
  const bindings = server.transport.type === "stdio" ? server.transport.env : server.transport.headers;
  const missingEnvironmentVariables = [...new Set(bindings
    .filter((binding) => binding.required && !process.env[binding.source.variable])
    .map((binding) => binding.source.variable))].sort();
  return {
    state: missingEnvironmentVariables.length > 0 ? "missing_credentials" : "ready",
    missingEnvironmentVariables,
    evidence: "static_validation",
    checkedAt,
    ...(missingEnvironmentVariables.length > 0
      ? { reason: "one or more required environment references are unavailable" }
      : {}),
  };
}

interface KnowledgeRow {
  record_json: string;
}

interface ObservationRow {
  record_json: string;
}

interface ProjectRow {
  record_json: string;
}

interface FlowRevisionRow {
  record_json: string;
}

interface FlowProposalRow {
  record_json: string;
}

export interface KnowledgeFilter {
  projectKey?: string;
  kind?: KnowledgeKind;
  status?: KnowledgeStatus;
  query?: string;
  limit?: number;
  includeGlobal?: boolean;
}

export interface ObservationFilter {
  runId?: string;
  projectKey?: string;
  provider?: ProviderId;
  model?: string;
  taskKind?: string;
  taskCategory?: string;
  projectArea?: string;
  effort?: string;
  stage?: string;
  since?: number;
  limit?: number;
  includeOtherProjects?: boolean;
}

/**
 * Durable, append-only runtime storage. JSON run files remain as a compatibility
 * export, but this database is the authoritative source for event ordering and
 * native ACP session identity.
 */
export class DurableStore {
  private readonly db: DatabaseSync;
  private readonly taskEventListeners = new Map<string, Set<(event: TaskEventEnvelope) => void>>();
  private readonly automationEventListeners = new Map<string, Set<(event: AutomationEventEnvelope) => void>>();
  private readonly globalAutomationEventListeners = new Set<(event: AutomationEventEnvelope) => void>();

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    // Journal prepares must survive a power loss before any external effect
    // can be dispatched. NORMAL is insufficient for that promise.
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:" && process.platform !== "win32") {
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        if (!fs.existsSync(file)) continue;
        fs.chmodSync(file, 0o600);
        if ((fs.statSync(file).mode & 0o077) !== 0) {
          throw new Error("durable_private_store_permissions_unsafe");
        }
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        record_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        event_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        parent_event_id TEXT,
        UNIQUE(run_id, seq)
      );
      CREATE INDEX IF NOT EXISTS run_events_run_seq
        ON run_events(run_id, seq);
      CREATE TABLE IF NOT EXISTS task_commands (
        command_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        expected_revision INTEGER NOT NULL,
        intent_type TEXT NOT NULL,
        intent_json TEXT NOT NULL,
        status TEXT NOT NULL,
        revision_before INTEGER,
        revision_after INTEGER,
        http_status INTEGER,
        result_json TEXT,
        error_json TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS task_commands_task_created
        ON task_commands(task_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS automation_commands (
        command_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
        intent_type TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rejected')),
        revision_before INTEGER,
        revision_after INTEGER,
        http_status INTEGER,
        result_json TEXT,
        error_json TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS automation_commands_automation_created
        ON automation_commands(automation_id, created_at DESC, command_id);
      CREATE TABLE IF NOT EXISTS automations (
        automation_id TEXT PRIMARY KEY,
        project_id TEXT,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'deleted')),
        next_fire_at INTEGER,
        next_fire_definition_revision INTEGER,
        cursor INTEGER NOT NULL CHECK (cursor >= 0),
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS automations_due
        ON automations(status, next_fire_at, automation_id);
      CREATE INDEX IF NOT EXISTS automations_cursor
        ON automations(cursor, automation_id);
      CREATE TABLE IF NOT EXISTS automation_revisions (
        automation_id TEXT NOT NULL,
        definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
        template_digest TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (automation_id, definition_revision)
      );
      CREATE TABLE IF NOT EXISTS automation_occurrences (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        occurrence_id TEXT NOT NULL UNIQUE,
        occurrence_key TEXT NOT NULL UNIQUE,
        automation_id TEXT NOT NULL,
        definition_revision INTEGER NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
        target_kind TEXT NOT NULL CHECK (target_kind IN ('fresh_task', 'existing_task')),
        scheduled_for INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'queued', 'preparing', 'admitted', 'running', 'cancelling',
          'succeeded', 'failed', 'interrupted', 'needs_attention',
          'skipped', 'cancelled'
        )),
        dispatch_state TEXT NOT NULL CHECK (dispatch_state IN (
          'not_dispatched', 'in_flight', 'settled', 'uncertain'
        )),
        task_id TEXT,
        task_command_id TEXT UNIQUE,
        queue_item_id TEXT UNIQUE,
        turn_id TEXT,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS automation_occurrences_frontier
        ON automation_occurrences(automation_id, status, scheduled_for, cursor);
      CREATE INDEX IF NOT EXISTS automation_occurrences_claim
        ON automation_occurrences(status, lease_expires_at, scheduled_for, cursor);
      CREATE UNIQUE INDEX IF NOT EXISTS automation_occurrences_scheduled_slot
        ON automation_occurrences(automation_id, scheduled_for)
        WHERE trigger = 'scheduled';
      CREATE UNIQUE INDEX IF NOT EXISTS automation_occurrences_fresh_task
        ON automation_occurrences(task_id)
        WHERE target_kind = 'fresh_task' AND task_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS automation_occurrence_preparations (
        occurrence_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        command_id TEXT NOT NULL UNIQUE,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS automation_events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        automation_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 1),
        event_id TEXT NOT NULL UNIQUE,
        occurrence_id TEXT,
        ts INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        notification INTEGER NOT NULL CHECK (notification IN (0, 1)),
        UNIQUE (automation_id, seq)
      );
      CREATE INDEX IF NOT EXISTS automation_events_automation_seq
        ON automation_events(automation_id, seq);
      CREATE INDEX IF NOT EXISTS automation_events_notification_cursor
        ON automation_events(notification, cursor);
      CREATE TABLE IF NOT EXISTS automation_notification_commands (
        command_id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        command_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS automation_notification_cursors (
        actor TEXT PRIMARY KEY,
        through_cursor INTEGER NOT NULL CHECK (through_cursor >= 0),
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS automation_scheduler_lock (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        lease_expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_control (
        task_id TEXT PRIMARY KEY,
        queue_mode TEXT NOT NULL CHECK (queue_mode IN ('running', 'paused')),
        next_queue_ordinal INTEGER NOT NULL DEFAULT 1 CHECK (next_queue_ordinal >= 1),
        next_turn_ordinal INTEGER NOT NULL DEFAULT 1 CHECK (next_turn_ordinal >= 1),
        active_turn_id TEXT,
        blocked_reason TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prompt_queue (
        queue_item_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
        node_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        prompt TEXT NOT NULL,
        prompt_sha256 TEXT NOT NULL,
        reference_ids_json TEXT NOT NULL,
        extension_invocation_ids_json TEXT NOT NULL,
        graph_extension_invocation_ids_json TEXT NOT NULL,
        extension_implicit TEXT NOT NULL CHECK (extension_implicit IN ('allow', 'deny')),
        context_revision_id TEXT,
        goal_id TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'queued', 'admitted', 'running', 'succeeded', 'failed', 'interrupted', 'cancelled'
        )),
        admitted_turn_id TEXT,
        created_by_command_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(task_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS prompt_queue_task_frontier
        ON prompt_queue(task_id, status, ordinal);
      CREATE TABLE IF NOT EXISTS task_turns (
        turn_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
        queue_item_id TEXT,
        node_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        status TEXT NOT NULL CHECK (status IN (
          'admitted', 'dispatching', 'running', 'waiting_approval', 'waiting_hook', 'cancelling',
          'succeeded', 'failed', 'interrupted'
        )),
        dispatch_state TEXT NOT NULL CHECK (dispatch_state IN (
          'not_dispatched', 'in_flight', 'settled', 'uncertain'
        )),
        prompt_sha256 TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        effort TEXT,
        context_revision_id TEXT,
        goal_id TEXT,
        operator_prompt TEXT,
        context_replay_required INTEGER NOT NULL DEFAULT 0 CHECK (context_replay_required IN (0, 1)),
        context_replay_from_seq INTEGER,
        context_replay_to_seq INTEGER,
        context_replay_sha256 TEXT,
        hook_activation_id TEXT,
        usage_baseline_input INTEGER NOT NULL DEFAULT 0,
        usage_baseline_output INTEGER NOT NULL DEFAULT 0,
        start_seq INTEGER,
        end_seq INTEGER,
        started_at INTEGER,
        ended_at INTEGER,
        reason TEXT,
        UNIQUE(task_id, ordinal)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS task_turns_one_active
        ON task_turns(task_id)
        WHERE status IN ('admitted', 'dispatching', 'running', 'waiting_approval', 'cancelling');
      CREATE INDEX IF NOT EXISTS task_turns_task_ordinal
        ON task_turns(task_id, ordinal DESC);
      CREATE INDEX IF NOT EXISTS task_turns_queue_item
        ON task_turns(queue_item_id, ordinal DESC);
      CREATE TABLE IF NOT EXISTS task_goals (
        goal_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'blocked', 'complete', 'cancelled')),
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS task_goals_one_active
        ON task_goals(task_id) WHERE state = 'active';
      CREATE INDEX IF NOT EXISTS task_goals_task_updated
        ON task_goals(task_id, updated_at DESC, goal_id);
      CREATE TABLE IF NOT EXISTS goal_evidence (
        evidence_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (goal_id) REFERENCES task_goals(goal_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS goal_evidence_goal_created
        ON goal_evidence(goal_id, created_at, evidence_id);
      CREATE TABLE IF NOT EXISTS task_context (
        task_id TEXT PRIMARY KEY,
        active_revision_id TEXT NOT NULL,
        next_ordinal INTEGER NOT NULL CHECK (next_ordinal >= 2),
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS context_revisions (
        context_revision_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
        parent_revision_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('initial', 'manual_compaction', 'fork')),
        dispatch_mode TEXT NOT NULL CHECK (dispatch_mode IN ('native', 'fresh_replay')),
        source_from_seq INTEGER NOT NULL,
        source_to_seq INTEGER NOT NULL,
        source_sha256 TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(task_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS context_revisions_task_ordinal
        ON context_revisions(task_id, ordinal DESC);
      CREATE TABLE IF NOT EXISTS task_lineage (
        child_task_id TEXT PRIMARY KEY,
        parent_task_id TEXT NOT NULL,
        base_turn_id TEXT NOT NULL,
        base_event_seq INTEGER NOT NULL,
        command_id TEXT NOT NULL UNIQUE,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_lineage_parent_created
        ON task_lineage(parent_task_id, created_at, child_task_id);
      CREATE TABLE IF NOT EXISTS task_fork_preparations (
        command_id TEXT PRIMARY KEY,
        parent_task_id TEXT NOT NULL,
        child_task_id TEXT NOT NULL UNIQUE,
        child_project_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        source_root TEXT NOT NULL,
        worktree_path TEXT NOT NULL UNIQUE,
        child_root TEXT NOT NULL,
        head_oid TEXT NOT NULL,
        base_turn_id TEXT NOT NULL,
        base_event_seq INTEGER NOT NULL,
        expected_head_seq INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'succeeded', 'uncertain')),
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS uploads (
        upload_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS uploads_sha256
        ON uploads(sha256, created_at DESC);
      CREATE TABLE IF NOT EXISTS task_references (
        reference_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        association_id TEXT NOT NULL,
        command_id TEXT,
        node_id TEXT,
        reference_type TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_references_task_created
        ON task_references(task_id, created_at, reference_id);
      CREATE INDEX IF NOT EXISTS task_references_association
        ON task_references(task_id, association_id, created_at);
      CREATE TABLE IF NOT EXISTS file_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        automatic INTEGER NOT NULL CHECK (automatic IN (0, 1)),
        restorable INTEGER NOT NULL CHECK (restorable IN (0, 1)),
        record_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS file_checkpoints_task_created
        ON file_checkpoints(task_id, created_at DESC, checkpoint_id);
      CREATE TABLE IF NOT EXISTS file_checkpoint_blobs (
        checkpoint_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        content BLOB NOT NULL,
        PRIMARY KEY (checkpoint_id, sha256),
        FOREIGN KEY (checkpoint_id) REFERENCES file_checkpoints(checkpoint_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS mutation_previews (
        preview_token TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        action TEXT NOT NULL,
        workspace_hash TEXT NOT NULL,
        selection_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_by_command_id TEXT,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mutation_previews_task_created
        ON mutation_previews(task_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS project_mutation_leases (
        project_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        command_id TEXT NOT NULL UNIQUE,
        effect_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_runtime (
        task_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        execution_state TEXT NOT NULL,
        recovery_state TEXT NOT NULL,
        recovery_reason TEXT,
        scheduler_revision INTEGER NOT NULL DEFAULT 0,
        current_checkpoint_id TEXT,
        graph_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_generations (
        task_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        graph_hash TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        engine_version TEXT NOT NULL,
        context_revision INTEGER NOT NULL DEFAULT 0,
        permission_profile_json TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        ended_at INTEGER,
        terminal_state TEXT,
        PRIMARY KEY (task_id, generation)
      );
      CREATE TABLE IF NOT EXISTS execution_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        scheduler_revision INTEGER NOT NULL,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        reason TEXT NOT NULL,
        restorable INTEGER NOT NULL CHECK (restorable IN (0, 1)),
        coverage_json TEXT NOT NULL,
        state_json TEXT NOT NULL,
        state_hash TEXT NOT NULL,
        last_event_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (task_id, generation, ordinal)
      );
      CREATE INDEX IF NOT EXISTS execution_checkpoints_task_created
        ON execution_checkpoints(task_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS scheduler_generations (
        task_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        frontier_json TEXT,
        unavailable_reason TEXT,
        final_output TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, generation)
      );
      CREATE TABLE IF NOT EXISTS scheduler_work_items (
        task_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        inputs_json TEXT NOT NULL,
        outputs_json TEXT,
        next_node_id TEXT,
        started_at INTEGER,
        completed_at INTEGER,
        PRIMARY KEY (task_id, generation, ordinal)
      );
      CREATE INDEX IF NOT EXISTS scheduler_work_items_frontier
        ON scheduler_work_items(task_id, generation, status, ordinal);
      CREATE TABLE IF NOT EXISTS effects (
        effect_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        attempt_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_call_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        recovery_class TEXT NOT NULL,
        state TEXT NOT NULL,
        intent_hash TEXT NOT NULL,
        redacted_intent_json TEXT NOT NULL,
        result_json TEXT,
        evidence_json TEXT,
        dispatch_count INTEGER NOT NULL DEFAULT 0,
        prepared_at INTEGER NOT NULL,
        dispatched_at INTEGER,
        settled_at INTEGER,
        updated_at INTEGER NOT NULL,
        UNIQUE (
          task_id, generation, attempt_id,
          source_kind, source_call_id, operation
        )
      );
      CREATE INDEX IF NOT EXISTS effects_task_state
        ON effects(task_id, state, updated_at DESC);
      CREATE TABLE IF NOT EXISTS effect_transitions (
        effect_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        evidence_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (effect_id, ordinal)
      );
      CREATE TABLE IF NOT EXISTS agent_sessions (
        session_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        backend TEXT NOT NULL,
        agent_session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        protocol_version INTEGER NOT NULL,
        capabilities_json TEXT NOT NULL,
        session_mode TEXT,
        mcp_configuration_digest TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_sessions_run_node
        ON agent_sessions(run_id, node_id);
      CREATE TABLE IF NOT EXISTS provider_state (
        provider TEXT PRIMARY KEY,
        cooldown_until INTEGER,
        last_limit_at INTEGER,
        last_limit_message TEXT,
        last_success_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS mcp_registry_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO mcp_registry_state(singleton, revision, updated_at)
        VALUES (1, 0, 0);
      CREATE TABLE IF NOT EXISTS mcp_servers (
        server_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('user', 'project')),
        project_id TEXT,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        server_revision INTEGER NOT NULL CHECK (server_revision >= 1),
        config_digest TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (scope = 'user' AND project_id IS NULL)
          OR (scope = 'project' AND project_id IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS mcp_servers_scope_project_name
        ON mcp_servers(scope, project_id, name COLLATE NOCASE, server_id);
      CREATE TABLE IF NOT EXISTS mcp_commands (
        command_id TEXT PRIMARY KEY,
        envelope_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plugin_registry_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO plugin_registry_state(singleton, revision, updated_at)
        VALUES (1, 0, 0);
      CREATE TABLE IF NOT EXISTS plugin_inspections (
        inspection_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('ready', 'consumed')),
        scope TEXT NOT NULL CHECK (scope IN ('user', 'project')),
        project_id TEXT,
        bundle_sha256 TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (scope = 'user' AND project_id IS NULL)
          OR (scope = 'project' AND project_id IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS plugin_inspections_expiry
        ON plugin_inspections(status, expires_at);
      CREATE TABLE IF NOT EXISTS plugin_installations (
        plugin_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('user', 'project')),
        project_id TEXT,
        current_revision_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        deleted_at INTEGER,
        record_json TEXT NOT NULL,
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (scope = 'user' AND project_id IS NULL)
          OR (scope = 'project' AND project_id IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS plugin_installations_scope_project
        ON plugin_installations(scope, project_id, deleted_at, plugin_id);
      CREATE TABLE IF NOT EXISTS plugin_revisions (
        revision_id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        bundle_sha256 TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS plugin_revisions_plugin_created
        ON plugin_revisions(plugin_id, created_at DESC, revision_id);
      CREATE TABLE IF NOT EXISTS plugin_hook_trust (
        plugin_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        hook_id TEXT NOT NULL,
        hook_definition_digest TEXT NOT NULL,
        trusted INTEGER NOT NULL CHECK (trusted IN (0, 1)),
        command_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, revision_id, hook_id)
      );
      CREATE TABLE IF NOT EXISTS plugin_commands (
        command_id TEXT PRIMARY KEY,
        envelope_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_profile_registry_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO agent_profile_registry_state(singleton, revision, updated_at)
        VALUES (1, 0, 0);
      CREATE TABLE IF NOT EXISTS agent_profile_installations (
        profile_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('user', 'project')),
        project_id TEXT,
        current_revision_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        deleted_at INTEGER,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (scope = 'user' AND project_id IS NULL)
          OR (scope = 'project' AND project_id IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS agent_profile_installations_scope_project
        ON agent_profile_installations(scope, project_id, deleted_at, profile_id);
      CREATE TABLE IF NOT EXISTS agent_profile_revisions (
        profile_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        definition_digest TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, revision_id)
      );
      CREATE INDEX IF NOT EXISTS agent_profile_revisions_profile_created
        ON agent_profile_revisions(profile_id, created_at DESC, revision_id);
      CREATE TABLE IF NOT EXISTS agent_profile_commands (
        command_id TEXT PRIMARY KEY,
        envelope_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hook_activations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        activation_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        event TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        subject_sha256 TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        predecessor_seq INTEGER,
        status TEXT NOT NULL CHECK (status IN ('prepared', 'running', 'settled', 'needs_operator')),
        hook_plan_digest TEXT NOT NULL,
        public_json TEXT NOT NULL,
        subject_json TEXT NOT NULL,
        private_decision_json TEXT,
        prepared_at INTEGER NOT NULL,
        started_at INTEGER,
        settled_at INTEGER,
        UNIQUE(task_id, event, subject_id, subject_sha256, hook_plan_digest)
      );
      CREATE INDEX IF NOT EXISTS hook_activations_task_seq
        ON hook_activations(task_id, seq DESC);
      CREATE INDEX IF NOT EXISTS hook_activations_scope_state
        ON hook_activations(scope_key, status, seq);
      CREATE TABLE IF NOT EXISTS hook_runs (
        run_id TEXT PRIMARY KEY,
        activation_id TEXT NOT NULL,
        frozen_order INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'prepared', 'dispatched', 'succeeded', 'failed', 'timed_out', 'uncertain', 'skipped_untrusted'
        )),
        public_json TEXT NOT NULL,
        private_input_json TEXT NOT NULL,
        private_env_json TEXT NOT NULL,
        private_output_json TEXT,
        prepared_at INTEGER NOT NULL,
        dispatched_at INTEGER,
        settled_at INTEGER,
        UNIQUE(activation_id, frozen_order)
      );
      CREATE INDEX IF NOT EXISTS hook_runs_activation_order
        ON hook_runs(activation_id, frozen_order);
      CREATE TABLE IF NOT EXISTS hook_deferred_artifacts (
        artifact_id TEXT PRIMARY KEY,
        activation_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        turn_id TEXT,
        dispatch_id TEXT,
        logical_session_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('next_provider_prompt', 'stop_continuation')),
        state TEXT NOT NULL CHECK (state IN ('pending', 'dispatching', 'consumed', 'abandoned')),
        claimed_dispatch_id TEXT,
        content_sha256 TEXT NOT NULL,
        content_bytes INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS hook_deferred_task_state
        ON hook_deferred_artifacts(task_id, state, created_at, artifact_id);
      CREATE INDEX IF NOT EXISTS hook_deferred_session_state
        ON hook_deferred_artifacts(task_id, logical_session_id, state, created_at, artifact_id);
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        root TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        archived INTEGER NOT NULL,
        pinned INTEGER NOT NULL,
        last_opened_at INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS projects_recent
        ON projects(archived, pinned DESC, last_opened_at DESC);
      CREATE TABLE IF NOT EXISTS flow_revisions (
        revision_id TEXT PRIMARY KEY,
        graph_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('global','project')),
        project_id TEXT,
        authored_kind TEXT NOT NULL CHECK (authored_kind IN ('operator','deploy','steward','designer')),
        task_id TEXT,
        graph_sha256 TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS flow_revisions_graph_created
        ON flow_revisions(graph_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS flow_revisions_project_created
        ON flow_revisions(project_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS flow_proposals (
        proposal_id TEXT PRIMARY KEY,
        graph_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('global','project')),
        project_id TEXT,
        task_id TEXT NOT NULL,
        authored_kind TEXT NOT NULL CHECK (authored_kind IN ('steward','designer')),
        kind TEXT NOT NULL CHECK (kind IN ('knob','structural','designer')),
        status TEXT NOT NULL CHECK (status IN ('pending','applied','dismissed','rejected')),
        evidence_digest TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS flow_proposals_graph_status
        ON flow_proposals(graph_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS flow_proposals_project_status
        ON flow_proposals(project_id, status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS knowledge_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_key TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS knowledge_project_updated
        ON knowledge_entries(project_key, updated_at DESC);
      CREATE INDEX IF NOT EXISTS knowledge_kind_status
        ON knowledge_entries(kind, status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS model_observations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        task_kind TEXT NOT NULL,
        task_category TEXT,
        project_area TEXT,
        effort TEXT,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        quality REAL,
        comparison_id TEXT,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS observations_context
        ON model_observations(project_key, task_kind, stage, created_at DESC);
      CREATE INDEX IF NOT EXISTS observations_model
        ON model_observations(provider, model, created_at DESC);
      CREATE INDEX IF NOT EXISTS observations_comparison
        ON model_observations(comparison_id);
    `);
    this.migrateFlowRevisionDeployAuthorConstraint();
    this.migrateCheckpointRestorableConstraint();
    this.migrateRunEventEnvelopeMetadata();
    this.migrateTaskTurnQueueItemConstraint();
    this.migrateV11ControlColumns();
    this.migrateStructuredSchedulerColumns();
    this.migrateAgentSessionMcpColumns();
    this.migrateAutomationV1Schema();
    this.migrateHookV1Schema();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS run_events_turn_type
        ON run_events(run_id, turn_id, event_type, seq);
    `);
    const observationColumns = new Set(
      (this.db.prepare("PRAGMA table_info(model_observations)").all() as unknown as Array<{ name: string }>).map((row) => row.name),
    );
    for (const [name, definition] of [
      ["task_category", "TEXT"],
      ["project_area", "TEXT"],
      ["effort", "TEXT"],
    ] as const) {
      if (!observationColumns.has(name)) this.db.exec(`ALTER TABLE model_observations ADD COLUMN ${name} ${definition}`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS observations_detailed_context
        ON model_observations(project_key, task_kind, task_category, project_area, stage, effort, created_at DESC);
    `);
  }

  /** Admit code deployments as revision authors while preserving prior history. */
  private migrateFlowRevisionDeployAuthorConstraint(): void {
    const row = this.db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'flow_revisions'
    `).get() as { sql: string } | undefined;
    if (!row?.sql || row.sql.includes("'deploy'")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS flow_revisions_graph_created;
        DROP INDEX IF EXISTS flow_revisions_project_created;
        CREATE TABLE flow_revisions_deploy_author_v1 (
          revision_id TEXT PRIMARY KEY,
          graph_id TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('global','project')),
          project_id TEXT,
          authored_kind TEXT NOT NULL CHECK (authored_kind IN ('operator','deploy','steward','designer')),
          task_id TEXT,
          graph_sha256 TEXT NOT NULL,
          record_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO flow_revisions_deploy_author_v1
        SELECT * FROM flow_revisions;
        DROP TABLE flow_revisions;
        ALTER TABLE flow_revisions_deploy_author_v1 RENAME TO flow_revisions;
        CREATE INDEX flow_revisions_graph_created
          ON flow_revisions(graph_id, created_at DESC);
        CREATE INDEX flow_revisions_project_created
          ON flow_revisions(project_id, created_at DESC);
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  subscribeTaskEvents(taskId: string, listener: (event: TaskEventEnvelope) => void): () => void {
    const listeners = this.taskEventListeners.get(taskId) ?? new Set<(event: TaskEventEnvelope) => void>();
    listeners.add(listener);
    this.taskEventListeners.set(taskId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.taskEventListeners.delete(taskId);
    };
  }

  private publishTaskEvents(events: TaskEventEnvelope[]): void {
    for (const event of events) {
      for (const listener of this.taskEventListeners.get(event.taskId) ?? []) {
        try {
          listener(event);
        } catch {
          // A transport listener must never affect already committed state.
        }
      }
    }
  }

  subscribeAutomationEvents(
    automationId: string | undefined,
    listener: (event: AutomationEventEnvelope) => void,
  ): () => void {
    if (automationId === undefined) {
      this.globalAutomationEventListeners.add(listener);
      return () => this.globalAutomationEventListeners.delete(listener);
    }
    const listeners = this.automationEventListeners.get(automationId)
      ?? new Set<(event: AutomationEventEnvelope) => void>();
    listeners.add(listener);
    this.automationEventListeners.set(automationId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.automationEventListeners.delete(automationId);
    };
  }

  private publishAutomationEvents(events: AutomationEventEnvelope[]): void {
    for (const event of events) {
      for (const listener of this.globalAutomationEventListeners) {
        try { listener(event); } catch { /* committed state is authoritative */ }
      }
      for (const listener of this.automationEventListeners.get(event.automationId) ?? []) {
        try { listener(event); } catch { /* committed state is authoritative */ }
      }
    }
  }

  /** Caller must hold a write transaction. */
  private appendAutomationEventInTransaction(
    automationId: string,
    payload: AutomationEventPayload,
    options: { occurrenceId?: string; notification?: boolean; at?: number } = {},
  ): AutomationEventEnvelope {
    const seq = (this.db.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS seq FROM automation_events WHERE automation_id = ?
    `).get(automationId) as { seq: number }).seq + 1;
    const eventId = randomUUID();
    const at = options.at ?? Date.now();
    this.db.prepare(`
      INSERT INTO automation_events(
        automation_id, seq, event_id, occurrence_id, ts,
        event_type, payload_json, notification
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      automationId,
      seq,
      eventId,
      options.occurrenceId ?? null,
      at,
      payload.type,
      JSON.stringify(payload),
      options.notification ? 1 : 0,
    );
    const row = this.db.prepare(`
      SELECT * FROM automation_events WHERE event_id = ?
    `).get(eventId) as AutomationEventRow | undefined;
    if (!row) throw new Error("automation event disappeared after insert");
    return automationEventEnvelope(row);
  }

  listAutomationEvents(
    automationId: string | undefined,
    after: number,
    limit = 100,
  ): AutomationEventEnvelope[] {
    const cursor = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const bounded = Math.max(1, Math.min(1_000, Math.trunc(limit)));
    const rows = automationId === undefined
      ? this.db.prepare(`
          SELECT * FROM automation_events WHERE cursor > ? ORDER BY cursor LIMIT ?
        `).all(cursor, bounded) as unknown as AutomationEventRow[]
      : this.db.prepare(`
          SELECT * FROM automation_events
          WHERE automation_id = ? AND seq > ? ORDER BY seq LIMIT ?
        `).all(automationId, cursor, bounded) as unknown as AutomationEventRow[];
    return rows.map(automationEventEnvelope);
  }

  close(): void {
    this.db.close();
  }

  private migrateV11ControlColumns(): void {
    const promptColumns = new Set(
      (this.db.prepare("PRAGMA table_info(prompt_queue)").all() as unknown as Array<{ name: string }>)
        .map((row) => row.name),
    );
    if (!promptColumns.has("context_revision_id")) {
      this.db.exec("ALTER TABLE prompt_queue ADD COLUMN context_revision_id TEXT");
    }
    if (!promptColumns.has("goal_id")) {
      this.db.exec("ALTER TABLE prompt_queue ADD COLUMN goal_id TEXT");
    }
    const turnColumns = new Set(
      (this.db.prepare("PRAGMA table_info(task_turns)").all() as unknown as Array<{ name: string }>)
        .map((row) => row.name),
    );
    for (const [name, definition] of [
      ["context_revision_id", "TEXT"],
      ["goal_id", "TEXT"],
      ["usage_baseline_input", "INTEGER NOT NULL DEFAULT 0"],
      ["usage_baseline_output", "INTEGER NOT NULL DEFAULT 0"],
      ["hook_activation_id", "TEXT"],
      ["operator_prompt", "TEXT"],
      ["context_replay_required", "INTEGER NOT NULL DEFAULT 0"],
      ["context_replay_from_seq", "INTEGER"],
      ["context_replay_to_seq", "INTEGER"],
      ["context_replay_sha256", "TEXT"],
    ] as const) {
      if (!turnColumns.has(name)) this.db.exec(`ALTER TABLE task_turns ADD COLUMN ${name} ${definition}`);
    }
  }

  private migrateStructuredSchedulerColumns(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(scheduler_generations)").all() as unknown as Array<{ name: string }>)
        .map((row) => row.name),
    );
    if (!columns.has("frontier_json")) {
      this.db.exec("ALTER TABLE scheduler_generations ADD COLUMN frontier_json TEXT");
    }
  }

  /** Add the explicit required-hook wait state without rewriting turn history. */
  private migrateHookV1Schema(): void {
    const deferredColumns = new Set(
      (this.db.prepare("PRAGMA table_info(hook_deferred_artifacts)").all() as unknown as Array<{ name: string }>)
        .map((column) => column.name),
    );
    if (!deferredColumns.has("claimed_dispatch_id")) {
      this.db.exec("ALTER TABLE hook_deferred_artifacts ADD COLUMN claimed_dispatch_id TEXT");
    }
    if (!deferredColumns.has("logical_session_id")) {
      this.db.exec("ALTER TABLE hook_deferred_artifacts ADD COLUMN logical_session_id TEXT");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS hook_deferred_session_state
      ON hook_deferred_artifacts(task_id, logical_session_id, state, created_at, artifact_id)
    `);
    const runColumns = new Set(
      (this.db.prepare("PRAGMA table_info(hook_runs)").all() as unknown as Array<{ name: string }>)
        .map((column) => column.name),
    );
    if (!runColumns.has("private_input_json")) {
      this.db.exec("ALTER TABLE hook_runs ADD COLUMN private_input_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!runColumns.has("private_env_json")) {
      this.db.exec("ALTER TABLE hook_runs ADD COLUMN private_env_json TEXT NOT NULL DEFAULT '{}'");
    }
    const row = this.db.prepare(`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_turns'
    `).get() as { sql: string } | undefined;
    if (!row?.sql || row.sql.includes("'waiting_hook'")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS task_turns_one_active;
        DROP INDEX IF EXISTS task_turns_task_ordinal;
        DROP INDEX IF EXISTS task_turns_queue_item;
        ALTER TABLE task_turns RENAME TO task_turns_pre_hook_v1;
        CREATE TABLE task_turns (
          turn_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
          queue_item_id TEXT,
          node_id TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK (generation >= 1),
          status TEXT NOT NULL CHECK (status IN (
            'admitted', 'dispatching', 'running', 'waiting_approval', 'waiting_hook', 'cancelling',
            'succeeded', 'failed', 'interrupted'
          )),
          dispatch_state TEXT NOT NULL CHECK (dispatch_state IN (
            'not_dispatched', 'in_flight', 'settled', 'uncertain'
          )),
          prompt_sha256 TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          effort TEXT,
          context_revision_id TEXT,
          goal_id TEXT,
          operator_prompt TEXT,
          context_replay_required INTEGER NOT NULL DEFAULT 0 CHECK (context_replay_required IN (0, 1)),
          context_replay_from_seq INTEGER,
          context_replay_to_seq INTEGER,
          context_replay_sha256 TEXT,
          usage_baseline_input INTEGER NOT NULL DEFAULT 0,
          usage_baseline_output INTEGER NOT NULL DEFAULT 0,
          hook_activation_id TEXT,
          start_seq INTEGER,
          end_seq INTEGER,
          started_at INTEGER,
          ended_at INTEGER,
          reason TEXT,
          UNIQUE(task_id, ordinal)
        );
        INSERT INTO task_turns(
          turn_id, task_id, ordinal, queue_item_id, node_id, generation, status,
          dispatch_state, prompt_sha256, provider, model, effort,
          context_revision_id, goal_id, operator_prompt,
          context_replay_required, context_replay_from_seq, context_replay_to_seq,
          context_replay_sha256, usage_baseline_input, usage_baseline_output,
          hook_activation_id, start_seq, end_seq, started_at, ended_at, reason
        ) SELECT
          turn_id, task_id, ordinal, queue_item_id, node_id, generation, status,
          dispatch_state, prompt_sha256, provider, model, effort,
          context_revision_id, goal_id, operator_prompt,
          context_replay_required, context_replay_from_seq, context_replay_to_seq,
          context_replay_sha256, usage_baseline_input, usage_baseline_output,
          hook_activation_id, start_seq, end_seq, started_at, ended_at, reason
        FROM task_turns_pre_hook_v1;
        DROP TABLE task_turns_pre_hook_v1;
        CREATE UNIQUE INDEX task_turns_one_active
          ON task_turns(task_id)
          WHERE status IN ('admitted', 'dispatching', 'running', 'waiting_approval', 'waiting_hook', 'cancelling');
        CREATE INDEX task_turns_task_ordinal ON task_turns(task_id, ordinal DESC);
        CREATE INDEX task_turns_queue_item ON task_turns(queue_item_id, ordinal DESC);
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private migrateAgentSessionMcpColumns(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(agent_sessions)").all() as unknown as Array<{ name: string }>)
        .map((row) => row.name),
    );
    if (!columns.has("mcp_configuration_digest")) {
      this.db.exec("ALTER TABLE agent_sessions ADD COLUMN mcp_configuration_digest TEXT");
    }
    if (!columns.has("session_mode")) {
      this.db.exec("ALTER TABLE agent_sessions ADD COLUMN session_mode TEXT");
    }
  }

  private migrateAutomationV1Schema(): void {
    const automationColumns = new Set(
      (this.db.prepare("PRAGMA table_info(automations)").all() as unknown as Array<{ name: string }>)
        .map((row) => row.name),
    );
    if (!automationColumns.has("project_id")) {
      this.db.exec("ALTER TABLE automations ADD COLUMN project_id TEXT");
      const rows = this.db.prepare("SELECT automation_id, record_json FROM automations")
        .all() as unknown as Array<{ automation_id: string; record_json: string }>;
      const update = this.db.prepare("UPDATE automations SET project_id = ? WHERE automation_id = ?");
      for (const row of rows) {
        const record = JSON.parse(row.record_json) as AutomationRecord;
        const projectId = record.definition.target.projectId;
        if (typeof projectId === "string" && projectId) update.run(projectId, row.automation_id);
      }
    }

    const indexes = this.db.prepare("PRAGMA index_list(automation_occurrences)")
      .all() as unknown as Array<{ name: string; unique: number }>;
    const hasLegacyTaskIdUniqueness = indexes.some((index) => {
      if (index.unique !== 1) return false;
      const columns = this.db.prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`)
        .all() as unknown as Array<{ name: string }>;
      return columns.length === 1 && columns[0]?.name === "task_id"
        && index.name !== "automation_occurrences_fresh_task";
    });
    if (!hasLegacyTaskIdUniqueness) return;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS automation_occurrences_frontier;
        DROP INDEX IF EXISTS automation_occurrences_claim;
        DROP INDEX IF EXISTS automation_occurrences_scheduled_slot;
        DROP INDEX IF EXISTS automation_occurrences_fresh_task;
        ALTER TABLE automation_occurrences RENAME TO automation_occurrences_legacy_v1;
        CREATE TABLE automation_occurrences (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          occurrence_id TEXT NOT NULL UNIQUE,
          occurrence_key TEXT NOT NULL UNIQUE,
          automation_id TEXT NOT NULL,
          definition_revision INTEGER NOT NULL,
          trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
          target_kind TEXT NOT NULL CHECK (target_kind IN ('fresh_task', 'existing_task')),
          scheduled_for INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN (
            'queued', 'preparing', 'admitted', 'running', 'cancelling',
            'succeeded', 'failed', 'interrupted', 'needs_attention',
            'skipped', 'cancelled'
          )),
          dispatch_state TEXT NOT NULL CHECK (dispatch_state IN (
            'not_dispatched', 'in_flight', 'settled', 'uncertain'
          )),
          task_id TEXT,
          task_command_id TEXT UNIQUE,
          queue_item_id TEXT UNIQUE,
          turn_id TEXT,
          lease_owner TEXT,
          lease_expires_at INTEGER,
          record_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO automation_occurrences(
          cursor, occurrence_id, occurrence_key, automation_id, definition_revision,
          trigger, target_kind, scheduled_for, status, dispatch_state, task_id,
          task_command_id, queue_item_id, turn_id, lease_owner, lease_expires_at,
          record_json, created_at, updated_at
        ) SELECT
          cursor, occurrence_id, occurrence_key, automation_id, definition_revision,
          trigger, target_kind, scheduled_for, status, dispatch_state, task_id,
          task_command_id, queue_item_id, turn_id, lease_owner, lease_expires_at,
          record_json, created_at, updated_at
        FROM automation_occurrences_legacy_v1;
        DROP TABLE automation_occurrences_legacy_v1;
        CREATE INDEX automation_occurrences_frontier
          ON automation_occurrences(automation_id, status, scheduled_for, cursor);
        CREATE INDEX automation_occurrences_claim
          ON automation_occurrences(status, lease_expires_at, scheduled_for, cursor);
        CREATE UNIQUE INDEX automation_occurrences_scheduled_slot
          ON automation_occurrences(automation_id, scheduled_for)
          WHERE trigger = 'scheduled';
        CREATE UNIQUE INDEX automation_occurrences_fresh_task
          ON automation_occurrences(task_id)
          WHERE target_kind = 'fresh_task' AND task_id IS NOT NULL;
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Upgrade the original observational-only CHECK constraint without losing history. */
  private migrateCheckpointRestorableConstraint(): void {
    const row = this.db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'execution_checkpoints'
    `).get() as { sql: string } | undefined;
    if (!row?.sql || !/restorable\s*=\s*0/i.test(row.sql)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS execution_checkpoints_task_created;
        CREATE TABLE execution_checkpoints_recovery_v1 (
          checkpoint_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          ordinal INTEGER NOT NULL,
          scheduler_revision INTEGER NOT NULL,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          reason TEXT NOT NULL,
          restorable INTEGER NOT NULL CHECK (restorable IN (0, 1)),
          coverage_json TEXT NOT NULL,
          state_json TEXT NOT NULL,
          state_hash TEXT NOT NULL,
          last_event_seq INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (task_id, generation, ordinal)
        );
        INSERT INTO execution_checkpoints_recovery_v1
        SELECT * FROM execution_checkpoints;
        DROP TABLE execution_checkpoints;
        ALTER TABLE execution_checkpoints_recovery_v1 RENAME TO execution_checkpoints;
        CREATE INDEX execution_checkpoints_task_created
          ON execution_checkpoints(task_id, created_at DESC);
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Allow one durable queue item to retain multiple crash/retry turn attempts. */
  private migrateTaskTurnQueueItemConstraint(): void {
    const row = this.db.prepare(`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_turns'
    `).get() as { sql: string } | undefined;
    if (!row?.sql || !/queue_item_id\s+TEXT\s+UNIQUE/i.test(row.sql)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS task_turns_one_active;
        DROP INDEX IF EXISTS task_turns_task_ordinal;
        DROP INDEX IF EXISTS task_turns_queue_item;
        CREATE TABLE task_turns_fifo_v1 (
          turn_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
          queue_item_id TEXT,
          node_id TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK (generation >= 1),
          status TEXT NOT NULL CHECK (status IN (
            'admitted', 'dispatching', 'running', 'waiting_approval', 'cancelling',
            'succeeded', 'failed', 'interrupted'
          )),
          dispatch_state TEXT NOT NULL CHECK (dispatch_state IN (
            'not_dispatched', 'in_flight', 'settled', 'uncertain'
          )),
          prompt_sha256 TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          effort TEXT,
          start_seq INTEGER,
          end_seq INTEGER,
          started_at INTEGER,
          ended_at INTEGER,
          reason TEXT,
          UNIQUE(task_id, ordinal)
        );
        INSERT INTO task_turns_fifo_v1 SELECT * FROM task_turns;
        DROP TABLE task_turns;
        ALTER TABLE task_turns_fifo_v1 RENAME TO task_turns;
        CREATE UNIQUE INDEX task_turns_one_active
          ON task_turns(task_id)
          WHERE status IN ('admitted', 'dispatching', 'running', 'waiting_approval', 'cancelling');
        CREATE INDEX task_turns_task_ordinal ON task_turns(task_id, ordinal DESC);
        CREATE INDEX task_turns_queue_item ON task_turns(queue_item_id, ordinal DESC);
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Add and backfill v1 envelope metadata without rewriting raw payloads. */
  private migrateRunEventEnvelopeMetadata(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const eventColumns = new Set(
        (this.db.prepare("PRAGMA table_info(run_events)").all() as unknown as Array<{ name: string }>).map((row) => row.name),
      );
      for (const [name, definition] of [
        ["event_id", "TEXT"],
        ["turn_id", "TEXT"],
        ["parent_event_id", "TEXT"],
      ] as const) {
        if (!eventColumns.has(name)) this.db.exec(`ALTER TABLE run_events ADD COLUMN ${name} ${definition}`);
      }
      const rows = this.db
        .prepare(`
          SELECT id, run_id, seq, ts, payload_json, event_id, turn_id, parent_event_id
          FROM run_events
          ORDER BY run_id, seq
        `)
        .all() as unknown as EventMigrationRow[];
      const update = this.db.prepare(`
        UPDATE run_events
        SET event_id = ?, turn_id = ?, parent_event_id = ?
        WHERE id = ?
      `);
      const seenEventIds = new Set<string>();
      let runId: string | undefined;
      let turnId: string | undefined;
      let parentEventId: string | null = null;

      for (const row of rows) {
        const startsTask = row.run_id !== runId;
        if (startsTask) {
          runId = row.run_id;
          turnId = undefined;
          parentEventId = null;
        }
        const payload = JSON.parse(row.payload_json) as WsEvent;
        const storedEventId = durableUuid(row.event_id);
        const eventId = storedEventId && !seenEventIds.has(storedEventId)
          ? storedEventId
          : randomUUID();
        seenEventIds.add(eventId);
        const startsContinuedTurn = payload.type === "agent-turn-start" && payload.continued;
        const storedTurnId = durableUuid(row.turn_id);
        if (storedTurnId) {
          // A current writer may begin a continued turn before agent-turn-start
          // (for example while journaling admitted extension invocations). Once
          // persisted, that explicit boundary is authoritative across reopen.
          turnId = storedTurnId;
        } else if (startsTask || !turnId || startsContinuedTurn) {
          // Legacy rows have no envelope metadata, so retain the original
          // inference rule while backfilling them.
          turnId = randomUUID();
        }
        const durableParent = parentEventId;
        if (
          row.event_id !== eventId
          || row.turn_id !== turnId
          || row.parent_event_id !== durableParent
        ) {
          update.run(eventId, turnId, durableParent, row.id);
        }
        parentEventId = eventId;
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS run_events_event_id
        ON run_events(event_id)
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveRun(run: RunRecord): void {
    this.db
      .prepare(`
        INSERT INTO runs(id, status, started_at, ended_at, record_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          started_at = excluded.started_at,
          ended_at = excluded.ended_at,
          record_json = excluded.record_json,
          updated_at = excluded.updated_at
      `)
      .run(
        run.id,
        run.status,
        run.startedAt,
        run.endedAt ?? null,
        JSON.stringify(run),
        Date.now(),
      );
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM runs WHERE id = ?").get(id) as
      | JsonRow
      | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record_json) as RunRecord;
    const events = this.listRunEvents(id);
    if (events.length > 0) record.events = events;
    return record;
  }

  listRuns(): RunRecord[] {
    const rows = this.db
      .prepare("SELECT record_json FROM runs ORDER BY started_at DESC")
      .all() as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as RunRecord);
  }

  /** Caller must already hold a write transaction. */
  private appendTaskEventInTransaction(
    taskId: string,
    event: WsEvent,
    timestamp = Date.now(),
    turnIdOverride?: string,
  ): TaskEventEnvelope {
    const previous = this.db
      .prepare(`
        SELECT seq, event_id, turn_id
        FROM run_events
        WHERE run_id = ?
        ORDER BY seq DESC
        LIMIT 1
      `)
      .get(taskId) as { seq: number; event_id: string; turn_id: string } | undefined;
    const seq = (previous?.seq ?? 0) + 1;
    const eventId = randomUUID();
    const explicitTurnId = turnIdOverride === undefined ? undefined : durableUuid(turnIdOverride);
    if (turnIdOverride !== undefined && !explicitTurnId) {
      throw new Error("task event turn id must be a UUID");
    }
    const turnId = explicitTurnId
      ?? (!previous || (event.type === "agent-turn-start" && event.continued)
        ? randomUUID()
        : previous.turn_id);
    const parentEventId = previous?.event_id ?? null;
    const payloadJson = JSON.stringify(event);
    this.db
      .prepare(`
        INSERT INTO run_events(
          run_id, seq, ts, event_type, payload_json,
          event_id, turn_id, parent_event_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        taskId,
        seq,
        timestamp,
        event.type,
        payloadJson,
        eventId,
        turnId,
        parentEventId,
      );
    return taskEventEnvelope(taskId, {
      seq,
      ts: timestamp,
      payload_json: payloadJson,
      event_id: eventId,
      turn_id: turnId,
      parent_event_id: parentEventId,
    });
  }

  appendTaskEvent(taskId: string, event: WsEvent, turnId?: string): TaskEventEnvelope {
    let envelope: TaskEventEnvelope;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      envelope = this.appendTaskEventInTransaction(taskId, event, Date.now(), turnId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents([envelope]);
    return envelope;
  }

  /** Compatibility append API used by legacy callers. */
  appendRunEvent(runId: string, event: WsEvent): number {
    return this.appendTaskEvent(runId, event).seq;
  }

  listRunEvents(runId: string): WsEvent[] {
    const rows = this.db
      .prepare("SELECT payload_json FROM run_events WHERE run_id = ? ORDER BY seq")
      .all(runId) as unknown as EventRow[];
    return rows.map((row) => JSON.parse(row.payload_json) as WsEvent);
  }

  listTaskEvents(taskId: string, afterSeq = 0): TaskEventEnvelope[] {
    const cursor = Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    const rows = this.db
      .prepare(`
        SELECT seq, ts, payload_json, event_id, turn_id, parent_event_id
        FROM run_events
        WHERE run_id = ? AND seq > ?
        ORDER BY seq
      `)
      .all(taskId, cursor) as unknown as EventEnvelopeRow[];
    return rows.map((row) => taskEventEnvelope(taskId, row));
  }

  getTaskEvent(taskId: string, seq: number): TaskEventEnvelope | undefined {
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
    const row = this.db
      .prepare(`
        SELECT seq, ts, payload_json, event_id, turn_id, parent_event_id
        FROM run_events
        WHERE run_id = ? AND seq = ?
      `)
      .get(taskId, seq) as EventEnvelopeRow | undefined;
    return row ? taskEventEnvelope(taskId, row) : undefined;
  }

  private hookActivationDetail(row: HookActivationRow): TaskHookActivationDetail {
    const activation = JSON.parse(row.public_json) as TaskHookActivationSummary;
    const runs = this.db.prepare(`
      SELECT * FROM hook_runs WHERE activation_id = ? ORDER BY frozen_order
    `).all(row.activation_id) as unknown as HookRunRow[];
    return {
      protocol: "spaghedag.task-hook-activation",
      version: 1,
      taskId: row.task_id,
      activation,
      runs: runs.map((run) => JSON.parse(run.public_json) as TaskHookRunEvidence),
    };
  }

  getTaskHookActivation(taskId: string, activationId: string): TaskHookActivationDetail | undefined {
    const row = this.db.prepare(`
      SELECT * FROM hook_activations WHERE task_id = ? AND activation_id = ?
    `).get(taskId, activationId) as HookActivationRow | undefined;
    return row ? this.hookActivationDetail(row) : undefined;
  }

  listTaskHookActivations(input: {
    taskId: string;
    beforeSeq?: number;
    afterSeq?: number;
    limit?: number;
  }): TaskHookActivationList {
    if (input.beforeSeq !== undefined && input.afterSeq !== undefined) {
      throw new Error("hook_activation_cursor_conflict");
    }
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 50)));
    const rows = input.afterSeq !== undefined
      ? this.db.prepare(`
          SELECT * FROM hook_activations
          WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
        `).all(input.taskId, input.afterSeq, limit) as unknown as HookActivationRow[]
      : input.beforeSeq !== undefined
        ? this.db.prepare(`
            SELECT * FROM hook_activations
            WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?
          `).all(input.taskId, input.beforeSeq, limit) as unknown as HookActivationRow[]
        : this.db.prepare(`
            SELECT * FROM hook_activations
            WHERE task_id = ? ORDER BY seq DESC LIMIT ?
          `).all(input.taskId, limit) as unknown as HookActivationRow[];
    const items = rows.map((row) => JSON.parse(row.public_json) as TaskHookActivationSummary);
    return {
      protocol: "spaghedag.task-hook-activations",
      version: 1,
      taskId: input.taskId,
      order: input.afterSeq !== undefined ? "asc" : "desc",
      items,
      ...(items.length > 0 ? {
        previousSeq: Math.min(...items.map((item) => item.seq)),
        nextSeq: Math.max(...items.map((item) => item.seq)),
      } : {}),
      limits: { maxItems: 100 },
    };
  }

  getTaskHookActivationCounts(taskId: string): TaskHookView["activationCounts"] & { latestSeq: number } {
    const rows = this.db.prepare(`
      SELECT status, COUNT(*) AS count FROM hook_activations WHERE task_id = ? GROUP BY status
    `).all(taskId) as unknown as Array<{ status: HookActivationStatus; count: number }>;
    const counts = new Map(rows.map((row) => [row.status, row.count]));
    const latest = this.db.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS seq FROM hook_activations WHERE task_id = ?
    `).get(taskId) as { seq: number };
    return {
      total: rows.reduce((sum, row) => sum + row.count, 0),
      prepared: counts.get("prepared") ?? 0,
      running: counts.get("running") ?? 0,
      settled: counts.get("settled") ?? 0,
      needsOperator: counts.get("needs_operator") ?? 0,
      latestSeq: latest.seq,
    };
  }

  prepareHookActivation(input: PrepareHookActivationInput, at = Date.now()): PreparedHookActivation {
    const events: TaskEventEnvelope[] = [];
    let result!: PreparedHookActivation;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare(`
        SELECT * FROM hook_activations WHERE activation_id = ?
      `).get(input.activationId) as HookActivationRow | undefined;
      if (existing) {
        const summary = JSON.parse(existing.public_json) as TaskHookActivationSummary;
        const privateSubject = JSON.parse(existing.subject_json) as {
          originalInputSha256: string;
        };
        const stablePromptSubject = input.subject.type === "prompt";
        if (existing.task_id !== input.taskId
          || existing.event !== input.event
          || existing.subject_id !== input.subjectId
          || existing.subject_sha256 !== input.subjectSha256
          || (!stablePromptSubject && existing.scope_key !== input.scopeKey)
          || existing.hook_plan_digest !== input.hookPlanDigest
          || summary.sourcePluginDigest !== input.sourcePluginDigest
          || canonicalJson(summary.coverage) !== canonicalJson(input.coverage)
          || summary.nodeId !== input.nodeId
          || summary.contextRevisionId !== input.contextRevisionId
          || (!stablePromptSubject && summary.turnId !== input.turnId)
          || (!stablePromptSubject && summary.logicalSessionId !== input.logicalSessionId)
          || (!stablePromptSubject && summary.sessionGeneration !== input.sessionGeneration)
          || (!stablePromptSubject && summary.dispatchId !== input.dispatchId)
          || privateSubject.originalInputSha256 !== input.originalInputSha256) {
          throw new Error("hook_activation_identity_conflict");
        }
        result = {
          detail: this.hookActivationDetail(existing),
          replay: true,
          ...(existing.private_decision_json
            ? { privateDecision: JSON.parse(existing.private_decision_json) as unknown }
            : {}),
        };
        this.db.exec("COMMIT");
        return result;
      }
      if (input.cohort.length > input.limits.maxEntries
        || input.cohort.some((item) => item.entry.support !== "ready")
        || input.cohort.some((item) => item.inputBytes < 1)
        || input.cohort.reduce((sum, item) => sum + item.inputBytes, 0) > input.limits.maxInputBytes) {
        throw new Error("hook_activation_limit_or_support_invalid");
      }
      if (input.turnId) {
        const count = this.db.prepare(`
          SELECT COUNT(*) AS count FROM hook_activations WHERE task_id = ?
            AND json_extract(public_json, '$.turnId') = ?
        `).get(input.taskId, input.turnId) as { count: number };
        if (count.count >= input.limits.maxActivationsPerTurn) throw new Error("hook_activation_turn_limit");
      }
      if (!this.db.prepare("SELECT 1 FROM runs WHERE id = ?").get(input.taskId)) {
        throw new Error("hook_task_not_found");
      }
      const predecessor = this.db.prepare(`
        SELECT seq, status FROM hook_activations WHERE scope_key = ? ORDER BY seq DESC LIMIT 1
      `).get(input.scopeKey) as { seq: number; status: HookActivationStatus } | undefined;
      if (predecessor && predecessor.status !== "settled") {
        throw new Error("hook_predecessor_unsettled");
      }
      const requiredCount = input.cohort.filter((item) => item.entry.required).length;
      const base: Omit<TaskHookActivationSummary, "seq"> = {
        activationId: input.activationId,
        taskId: input.taskId,
        event: input.event,
        subjectId: input.subjectId,
        subjectSha256: input.subjectSha256,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.logicalSessionId ? { logicalSessionId: input.logicalSessionId } : {}),
        ...(input.sessionGeneration !== undefined ? { sessionGeneration: input.sessionGeneration } : {}),
        ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
        ...(input.contextRevisionId ? { contextRevisionId: input.contextRevisionId } : {}),
        ...(predecessor ? { predecessorSeq: predecessor.seq } : {}),
        status: "prepared",
        coverage: structuredClone(input.coverage),
        sourcePluginDigest: input.sourcePluginDigest,
        hookPlanDigest: input.hookPlanDigest,
        reducerVersion: "spaghedag.hook-reducer/1",
        cohortSize: input.cohort.length,
        requiredCount,
        reason: "Exact hook cohort prepared before any subprocess dispatch",
        preparedAt: at,
      };
      const insert = this.db.prepare(`
        INSERT INTO hook_activations(
          activation_id, task_id, event, subject_id, subject_sha256, scope_key,
          predecessor_seq, status, hook_plan_digest, public_json, subject_json,
          prepared_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, '{}', ?, ?)
      `).run(
        input.activationId, input.taskId, input.event, input.subjectId, input.subjectSha256,
        input.scopeKey, predecessor?.seq ?? null, input.hookPlanDigest,
        JSON.stringify({ originalInputSha256: input.originalInputSha256 }), at,
      );
      const seq = Number(insert.lastInsertRowid);
      const activation: TaskHookActivationSummary = { seq, ...base };
      this.db.prepare("UPDATE hook_activations SET public_json = ? WHERE activation_id = ?")
        .run(JSON.stringify(activation), input.activationId);
      const runs: TaskHookRunEvidence[] = [];
      for (const item of input.cohort) {
        const runId = `hookrun_${sha256(canonicalJson({
          domain: "spaghedag.hook-run/1",
          activationId: input.activationId,
          frozenOrder: item.entry.frozenOrder,
          hookDefinitionDigest: item.entry.hookDefinitionDigest,
        }))}`;
        const status: HookRunStatus = "prepared";
        const run: TaskHookRunEvidence = {
          runId,
          activationId: input.activationId,
          frozenOrder: item.entry.frozenOrder,
          pluginId: item.entry.pluginId,
          revisionId: item.entry.revisionId,
          hookId: item.entry.hookId,
          hookDefinitionDigest: item.entry.hookDefinitionDigest,
          ...(item.entry.executor ? { executorIdentityDigest: item.entry.executor.identityDigest } : {}),
          trust: item.entry.trust,
          required: item.entry.required,
          status,
          inputSha256: item.inputSha256,
          inputBytes: item.inputBytes,
          reason: "Trusted immutable hook run prepared",
          preparedAt: at,
        };
        this.db.prepare(`
          INSERT INTO hook_runs(
            run_id, activation_id, frozen_order, status, public_json, private_input_json, private_env_json,
            prepared_at, settled_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(runId, input.activationId, item.entry.frozenOrder, status, JSON.stringify(run),
          JSON.stringify({ hookInput: item.input, originalInput: input.originalInput }),
          JSON.stringify(item.environment), at,
          null);
        runs.push(run);
      }
      events.push(this.appendTaskEventInTransaction(input.taskId, {
        type: "hook-activation", phase: "prepared", activationId: input.activationId,
        event: input.event, subjectId: input.subjectId, subjectSha256: input.subjectSha256,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.logicalSessionId ? { logicalSessionId: input.logicalSessionId } : {}),
        ...(input.sessionGeneration !== undefined ? { sessionGeneration: input.sessionGeneration } : {}),
        ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
        ...(predecessor ? { predecessorSeq: predecessor.seq } : {}),
        coverage: input.coverage.coverage, coveragePath: input.coverage.path,
        sourcePluginDigest: input.sourcePluginDigest, hookPlanDigest: input.hookPlanDigest,
        cohortSize: input.cohort.length, requiredCount,
        reason: activation.reason, ts: at,
      }, at, input.turnId));
      for (const run of runs) {
        events.push(this.appendTaskEventInTransaction(input.taskId, {
          type: "hook-run", phase: run.status, activationId: input.activationId,
          runId: run.runId, frozenOrder: run.frozenOrder, pluginId: run.pluginId,
          revisionId: run.revisionId, hookId: run.hookId,
          hookDefinitionDigest: run.hookDefinitionDigest,
          ...(run.executorIdentityDigest ? { executorIdentityDigest: run.executorIdentityDigest } : {}),
          trust: run.trust, required: run.required, inputSha256: run.inputSha256,
          inputBytes: run.inputBytes, reason: run.reason, ts: at,
        }, at, input.turnId));
      }
      result = { detail: { protocol: "spaghedag.task-hook-activation", version: 1, taskId: input.taskId, activation, runs }, replay: false };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    return result;
  }

  markHookActivationDispatched(
    activationId: string,
    at = Date.now(),
  ): { detail: TaskHookActivationDetail; claimed: boolean } {
    const events: TaskEventEnvelope[] = [];
    let detail!: TaskHookActivationDetail;
    let claimed = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM hook_activations WHERE activation_id = ?")
        .get(activationId) as HookActivationRow | undefined;
      if (!row) throw new Error("hook_activation_not_found");
      if (row.status === "settled" || row.status === "needs_operator" || row.status === "running") {
        detail = this.hookActivationDetail(row);
        this.db.exec("COMMIT");
        return { detail, claimed: false };
      }
      if (row.predecessor_seq !== null) {
        const predecessor = this.db.prepare("SELECT status FROM hook_activations WHERE seq = ?")
          .get(row.predecessor_seq) as { status: HookActivationStatus } | undefined;
        if (!predecessor || predecessor.status !== "settled") throw new Error("hook_predecessor_unsettled");
      }
      const activation = JSON.parse(row.public_json) as TaskHookActivationSummary;
      activation.status = "running";
      activation.startedAt = at;
      activation.reason = "Subprocess dispatch boundary committed; crash recovery will not replay";
      this.db.prepare(`
        UPDATE hook_activations SET status = 'running', public_json = ?, started_at = ?
        WHERE activation_id = ? AND status = 'prepared'
      `).run(JSON.stringify(activation), at, activationId);
      claimed = true;
      const runs = this.db.prepare("SELECT * FROM hook_runs WHERE activation_id = ? ORDER BY frozen_order")
        .all(activationId) as unknown as HookRunRow[];
      for (const runRow of runs) {
        if (runRow.status !== "prepared") continue;
        const run = JSON.parse(runRow.public_json) as TaskHookRunEvidence;
        run.status = "dispatched";
        run.dispatchedAt = at;
        run.reason = "Dispatch boundary committed before subprocess spawn";
        this.db.prepare(`
          UPDATE hook_runs SET status = 'dispatched', public_json = ?, dispatched_at = ?
          WHERE run_id = ? AND status = 'prepared'
        `).run(JSON.stringify(run), at, run.runId);
        events.push(this.appendTaskEventInTransaction(row.task_id, {
          type: "hook-run", phase: "dispatched", activationId, runId: run.runId,
          frozenOrder: run.frozenOrder, pluginId: run.pluginId, revisionId: run.revisionId,
          hookId: run.hookId, hookDefinitionDigest: run.hookDefinitionDigest,
          ...(run.executorIdentityDigest ? { executorIdentityDigest: run.executorIdentityDigest } : {}),
          trust: run.trust, required: run.required, inputSha256: run.inputSha256,
          inputBytes: run.inputBytes, reason: run.reason, ts: at,
        }, at, activation.turnId));
      }
      events.push(this.appendTaskEventInTransaction(row.task_id, {
        type: "hook-activation", phase: "running", activationId,
        event: activation.event, subjectId: activation.subjectId, subjectSha256: activation.subjectSha256,
        ...(activation.nodeId ? { nodeId: activation.nodeId } : {}),
        ...(activation.logicalSessionId ? { logicalSessionId: activation.logicalSessionId } : {}),
        ...(activation.sessionGeneration !== undefined ? { sessionGeneration: activation.sessionGeneration } : {}),
        ...(activation.dispatchId ? { dispatchId: activation.dispatchId } : {}),
        ...(activation.predecessorSeq !== undefined ? { predecessorSeq: activation.predecessorSeq } : {}),
        coverage: activation.coverage.coverage, coveragePath: activation.coverage.path,
        sourcePluginDigest: activation.sourcePluginDigest, hookPlanDigest: activation.hookPlanDigest,
        cohortSize: activation.cohortSize, requiredCount: activation.requiredCount,
        reason: activation.reason, ts: at,
      }, at, activation.turnId));
      const updated = this.db.prepare("SELECT * FROM hook_activations WHERE activation_id = ?")
        .get(activationId) as unknown as HookActivationRow;
      detail = this.hookActivationDetail(updated);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    return { detail, claimed };
  }

  settleHookRun(input: SettleHookRunInput, at = Date.now()): TaskHookRunEvidence {
    let event: TaskEventEnvelope | undefined;
    let settled!: TaskHookRunEvidence;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM hook_runs WHERE run_id = ?")
        .get(input.runId) as HookRunRow | undefined;
      if (!row) throw new Error("hook_run_not_found");
      const safePreparedFailure = row.status === "prepared" && input.status === "failed";
      if (row.status !== "dispatched" && !safePreparedFailure) {
        settled = JSON.parse(row.public_json) as TaskHookRunEvidence;
        this.db.exec("COMMIT");
        return settled;
      }
      settled = JSON.parse(row.public_json) as TaskHookRunEvidence;
      settled.status = input.status;
      settled.reason = input.reason;
      settled.settledAt = at;
      if (input.stdoutSha256) settled.stdoutSha256 = input.stdoutSha256;
      if (input.stdoutBytes !== undefined) settled.stdoutBytes = input.stdoutBytes;
      if (input.stderrSha256) settled.stderrSha256 = input.stderrSha256;
      if (input.stderrBytes !== undefined) settled.stderrBytes = input.stderrBytes;
      if (input.outputAction) settled.outputAction = input.outputAction;
      this.db.prepare(`
        UPDATE hook_runs SET status = ?, public_json = ?, private_output_json = ?, settled_at = ?
        WHERE run_id = ? AND status = ?
      `).run(input.status, JSON.stringify(settled), input.privateOutput ? JSON.stringify(input.privateOutput) : null,
        at, input.runId, safePreparedFailure ? "prepared" : "dispatched");
      const activation = this.db.prepare("SELECT * FROM hook_activations WHERE activation_id = ?")
        .get(row.activation_id) as unknown as HookActivationRow;
      const summary = JSON.parse(activation.public_json) as TaskHookActivationSummary;
      event = this.appendTaskEventInTransaction(activation.task_id, {
        type: "hook-run", phase: input.status, activationId: row.activation_id,
        runId: settled.runId, frozenOrder: settled.frozenOrder, pluginId: settled.pluginId,
        revisionId: settled.revisionId, hookId: settled.hookId,
        hookDefinitionDigest: settled.hookDefinitionDigest,
        ...(settled.executorIdentityDigest ? { executorIdentityDigest: settled.executorIdentityDigest } : {}),
        trust: settled.trust, required: settled.required, inputSha256: settled.inputSha256,
        inputBytes: settled.inputBytes,
        ...(settled.stdoutSha256 ? { stdoutSha256: settled.stdoutSha256 } : {}),
        ...(settled.stdoutBytes !== undefined ? { stdoutBytes: settled.stdoutBytes } : {}),
        ...(settled.stderrSha256 ? { stderrSha256: settled.stderrSha256 } : {}),
        ...(settled.stderrBytes !== undefined ? { stderrBytes: settled.stderrBytes } : {}),
        ...(settled.outputAction ? { outputAction: settled.outputAction } : {}),
        reason: settled.reason, ts: at,
      }, at, summary.turnId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (event) this.publishTaskEvents([event]);
    return settled;
  }

  settleHookActivation(input: SettleHookActivationInput, at = Date.now()): TaskHookActivationDetail {
    const events: TaskEventEnvelope[] = [];
    let detail!: TaskHookActivationDetail;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM hook_activations WHERE activation_id = ?")
        .get(input.activationId) as HookActivationRow | undefined;
      if (!row) throw new Error("hook_activation_not_found");
      if (row.status === "settled" || row.status === "needs_operator") {
        detail = this.hookActivationDetail(row);
        this.db.exec("COMMIT");
        return detail;
      }
      const pending = this.db.prepare(`
        SELECT 1 FROM hook_runs WHERE activation_id = ? AND status IN ('prepared', 'dispatched') LIMIT 1
      `).get(input.activationId);
      if (pending) throw new Error("hook_runs_unsettled");
      const activation = JSON.parse(row.public_json) as TaskHookActivationSummary;
      activation.status = input.status;
      activation.decision = structuredClone(input.decision);
      activation.reason = input.decision.reason;
      activation.settledAt = at;
      if (input.status === "needs_operator") activation.resolution = "task_stop_only";
      this.db.prepare(`
        UPDATE hook_activations
        SET status = ?, public_json = ?, private_decision_json = ?, settled_at = ?
        WHERE activation_id = ?
      `).run(input.status, JSON.stringify(activation),
        input.privateDecision === undefined ? null : JSON.stringify(input.privateDecision), at, input.activationId);
      for (const artifact of input.deferredArtifacts ?? []) {
        if (artifact.kind === "next_provider_prompt" && !artifact.logicalSessionId) {
          throw new Error("hook_deferred_session_identity_required");
        }
        this.db.prepare(`
          INSERT OR IGNORE INTO hook_deferred_artifacts(
            artifact_id, activation_id, task_id, turn_id, dispatch_id, logical_session_id, kind,
            state, content_sha256, content_bytes, content_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        `).run(
          artifact.artifactId, input.activationId, artifact.taskId, artifact.turnId ?? null,
          artifact.dispatchId ?? null, artifact.logicalSessionId ?? null, artifact.kind, artifact.contentSha256,
          artifact.contentBytes, JSON.stringify(artifact.content), at,
        );
      }
      if (input.status === "needs_operator") {
        this.db.prepare(`
          UPDATE task_control SET blocked_reason = 'hook_needs_operator', updated_at = ? WHERE task_id = ?
        `).run(at, row.task_id);
        const blockedTurnId = activation.event === "UserPromptSubmit"
          ? (this.db.prepare("SELECT active_turn_id FROM task_control WHERE task_id = ?")
              .get(row.task_id) as { active_turn_id: string | null } | undefined)?.active_turn_id ?? activation.turnId
          : activation.turnId;
        if (blockedTurnId) {
          this.db.prepare(`
            UPDATE task_turns
            SET status = 'waiting_hook', hook_activation_id = ?, reason = ?
            WHERE turn_id = ? AND status IN ('admitted', 'dispatching', 'running', 'waiting_approval')
          `).run(input.activationId, input.decision.reason, blockedTurnId);
        }
      }
      events.push(this.appendTaskEventInTransaction(row.task_id, {
        type: "hook-decision", activationId: input.activationId, event: activation.event,
        subjectId: activation.subjectId, subjectSha256: activation.subjectSha256,
        outcome: input.decision.outcome, permission: input.decision.permission,
        contextCount: input.decision.contextCount,
        ...(input.decision.contextSha256 ? { contextSha256: input.decision.contextSha256 } : {}),
        contextBytes: input.decision.contextBytes,
        ...(input.decision.replacementSha256 ? { replacementSha256: input.decision.replacementSha256 } : {}),
        ...(input.decision.replacementBytes !== undefined ? { replacementBytes: input.decision.replacementBytes } : {}),
        ...(input.decision.continuationSha256 ? { continuationSha256: input.decision.continuationSha256 } : {}),
        ...(input.decision.continuationBytes !== undefined ? { continuationBytes: input.decision.continuationBytes } : {}),
        continuationConsumed: input.decision.continuationConsumed,
        originalInputSha256: input.decision.originalInputSha256,
        effectiveInputSha256: input.decision.effectiveInputSha256,
        requiredFailure: input.decision.requiredFailure,
        reducerVersion: input.decision.reducerVersion,
        reason: input.decision.reason, ts: at,
      }, at, activation.turnId));
      events.push(this.appendTaskEventInTransaction(row.task_id, {
        type: "hook-activation", phase: input.status, activationId: input.activationId,
        event: activation.event, subjectId: activation.subjectId, subjectSha256: activation.subjectSha256,
        ...(activation.nodeId ? { nodeId: activation.nodeId } : {}),
        ...(activation.logicalSessionId ? { logicalSessionId: activation.logicalSessionId } : {}),
        ...(activation.sessionGeneration !== undefined ? { sessionGeneration: activation.sessionGeneration } : {}),
        ...(activation.dispatchId ? { dispatchId: activation.dispatchId } : {}),
        ...(activation.predecessorSeq !== undefined ? { predecessorSeq: activation.predecessorSeq } : {}),
        coverage: activation.coverage.coverage, coveragePath: activation.coverage.path,
        sourcePluginDigest: activation.sourcePluginDigest, hookPlanDigest: activation.hookPlanDigest,
        cohortSize: activation.cohortSize, requiredCount: activation.requiredCount,
        ...(input.status === "needs_operator" ? { resolution: "task_stop_only" as const } : {}),
        reason: activation.reason, ts: at,
      }, at, activation.turnId));
      const updated = this.db.prepare("SELECT * FROM hook_activations WHERE activation_id = ?")
        .get(input.activationId) as unknown as HookActivationRow;
      detail = this.hookActivationDetail(updated);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    return detail;
  }

  getHookPrivateOutputs(activationId: string): Array<{ run: TaskHookRunEvidence; output?: PluginHookOutput }> {
    const rows = this.db.prepare("SELECT * FROM hook_runs WHERE activation_id = ? ORDER BY frozen_order")
      .all(activationId) as unknown as HookRunRow[];
    return rows.map((row) => ({
      run: JSON.parse(row.public_json) as TaskHookRunEvidence,
      ...(row.private_output_json ? { output: JSON.parse(row.private_output_json) as PluginHookOutput } : {}),
    }));
  }

  getHookPrivateInputs(activationId: string): Array<{
    runId: string;
    input: PluginHookInput;
    originalInput: HookJsonValue;
    environment: Record<string, string>;
  }> {
    const rows = this.db.prepare(`
      SELECT run_id, private_input_json, private_env_json FROM hook_runs WHERE activation_id = ? ORDER BY frozen_order
    `).all(activationId) as unknown as Array<{ run_id: string; private_input_json: string; private_env_json: string }>;
    return rows.map((row) => {
      const parsed = JSON.parse(row.private_input_json) as
        | PluginHookInput
        | { hookInput: PluginHookInput; originalInput: HookJsonValue };
      const wrapped = "hookInput" in parsed;
      const input = wrapped ? parsed.hookInput : parsed;
      const fallbackOriginal: HookJsonValue = input.subject.type === "prompt"
        ? input.subject.prompt
        : input.subject.type === "tool" ? input.subject.input ?? null : null;
      return {
        runId: row.run_id,
        input,
        originalInput: wrapped ? parsed.originalInput : fallbackOriginal,
        environment: JSON.parse(row.private_env_json) as Record<string, string>,
      };
    });
  }

  getHookPrivateDecision(activationId: string): unknown {
    const row = this.db.prepare("SELECT private_decision_json FROM hook_activations WHERE activation_id = ?")
      .get(activationId) as { private_decision_json: string | null } | undefined;
    return row?.private_decision_json ? JSON.parse(row.private_decision_json) as unknown : undefined;
  }

  claimHookDeferredArtifacts(input: {
    taskId: string;
    kind: "next_provider_prompt" | "stop_continuation";
    turnId?: string;
    dispatchId?: string;
    /** Optional source dispatch filter; distinct from the consuming dispatch identity. */
    sourceDispatchId?: string;
    /** Exact logical provider session/lane for next-prompt context. */
    logicalSessionId?: string;
  }, at = Date.now()): Array<{ artifactId: string; content: unknown; contentSha256: string; contentBytes: number }> {
    if (!input.dispatchId) throw new Error("hook_deferred_dispatch_id_required");
    const claimed: Array<{ artifactId: string; content: unknown; contentSha256: string; contentBytes: number }> = [];
    const events: TaskEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const hookLimits = this.getRun(input.taskId)?.plugins?.hooks.limits;
      const maximumArtifacts = input.kind === "next_provider_prompt"
        ? (hookLimits?.maxEntries ?? 128)
        : 1;
      const rows = this.db.prepare(`
        SELECT artifact_id, activation_id, content_json, content_sha256, content_bytes
        FROM hook_deferred_artifacts
        WHERE task_id = ? AND kind = ?
          AND (state = 'pending' OR (state = 'dispatching' AND claimed_dispatch_id = ?))
          AND (? IS NULL OR turn_id = ?)
          AND (? IS NULL OR dispatch_id = ?)
          AND (? IS NULL OR logical_session_id = ?)
        ORDER BY created_at, artifact_id
        LIMIT ?
      `).all(
        input.taskId, input.kind, input.dispatchId,
        input.turnId ?? null, input.turnId ?? null,
        input.sourceDispatchId ?? null, input.sourceDispatchId ?? null,
        input.logicalSessionId ?? null, input.logicalSessionId ?? null,
        maximumArtifacts + 1,
      ) as unknown as Array<{ artifact_id: string; activation_id: string; content_json: string; content_sha256: string; content_bytes: number }>;
      if (rows.length > maximumArtifacts) throw new Error("hook_deferred_delivery_count_limit");
      if (input.kind === "next_provider_prompt") {
        let deliveredBytes = 0;
        for (const row of rows) {
          const content = JSON.parse(row.content_json) as unknown;
          if (!Array.isArray(content) || !content.every((item) => typeof item === "string")) {
            throw new Error("hook_next_prompt_artifact_invalid");
          }
          deliveredBytes += content.reduce((sum, item) => sum + Buffer.byteLength(item, "utf8"), 0);
          if (deliveredBytes > (hookLimits?.maxContextBytes ?? 128 * 1024)) {
            throw new Error("hook_deferred_delivery_byte_limit");
          }
        }
      }
      const update = this.db.prepare(`
        UPDATE hook_deferred_artifacts
        SET state = 'dispatching', claimed_dispatch_id = ?, consumed_at = ?
        WHERE artifact_id = ? AND state = 'pending'
      `);
      for (const row of rows) {
        const current = this.db.prepare(`
          SELECT state, claimed_dispatch_id FROM hook_deferred_artifacts WHERE artifact_id = ?
        `).get(row.artifact_id) as { state: string; claimed_dispatch_id: string | null };
        if (current.state === "pending") {
          if (update.run(input.dispatchId, at, row.artifact_id).changes !== 1) continue;
          if (input.kind === "stop_continuation") {
            const activationRow = this.db.prepare("SELECT * FROM hook_activations WHERE activation_id = ?")
              .get(row.activation_id) as HookActivationRow | undefined;
            if (!activationRow) throw new Error("hook_continuation_activation_missing");
            const activation = JSON.parse(activationRow.public_json) as TaskHookActivationSummary;
            if (!activation.decision?.continuationSha256) throw new Error("hook_continuation_decision_missing");
            activation.decision.continuationConsumed = true;
            this.db.prepare("UPDATE hook_activations SET public_json = ? WHERE activation_id = ?")
              .run(JSON.stringify(activation), row.activation_id);
            events.push(this.appendTaskEventInTransaction(input.taskId, {
              type: "hook-decision", activationId: row.activation_id, event: activation.event,
              subjectId: activation.subjectId, subjectSha256: activation.subjectSha256,
              outcome: activation.decision.outcome, permission: activation.decision.permission,
              contextCount: activation.decision.contextCount,
              ...(activation.decision.contextSha256 ? { contextSha256: activation.decision.contextSha256 } : {}),
              contextBytes: activation.decision.contextBytes,
              ...(activation.decision.replacementSha256 ? { replacementSha256: activation.decision.replacementSha256 } : {}),
              ...(activation.decision.replacementBytes !== undefined ? { replacementBytes: activation.decision.replacementBytes } : {}),
              continuationSha256: activation.decision.continuationSha256,
              ...(activation.decision.continuationBytes !== undefined ? { continuationBytes: activation.decision.continuationBytes } : {}),
              continuationConsumed: true,
              originalInputSha256: activation.decision.originalInputSha256,
              effectiveInputSha256: activation.decision.effectiveInputSha256,
              requiredFailure: activation.decision.requiredFailure,
              reducerVersion: activation.decision.reducerVersion,
              reason: "Hook continuation dispatch boundary committed", ts: at,
            }, at, activation.turnId));
          }
        } else if (current.claimed_dispatch_id !== input.dispatchId) continue;
        claimed.push({ artifactId: row.artifact_id, content: JSON.parse(row.content_json) as unknown,
          contentSha256: row.content_sha256, contentBytes: row.content_bytes });
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    return claimed;
  }

  /**
   * A dispatching artifact crossed its conservative provider-send boundary.
   * After restart it is terminalized without replay because delivery cannot
   * be disproven. The returned IDs are safe opaque recovery evidence.
   */
  reconcileHookDeferredArtifactsAtStartup(at = Date.now()): string[] {
    const rows = this.db.prepare(`
      SELECT artifact_id FROM hook_deferred_artifacts
      WHERE state = 'dispatching' ORDER BY created_at, artifact_id
    `).all() as unknown as Array<{ artifact_id: string }>;
    if (rows.length === 0) return [];
    this.db.prepare(`
      UPDATE hook_deferred_artifacts
      SET state = 'consumed', consumed_at = ?
      WHERE state = 'dispatching'
    `).run(at);
    return rows.map((row) => row.artifact_id);
  }

  settleHookDeferredArtifacts(artifactIds: string[], consumed: boolean, at = Date.now()): void {
    if (artifactIds.length === 0) return;
    const status = consumed ? "consumed" : "abandoned";
    const update = this.db.prepare(consumed ? `
      UPDATE hook_deferred_artifacts SET state = ?, consumed_at = ?
      WHERE artifact_id = ? AND state = 'dispatching'
    ` : `
      UPDATE hook_deferred_artifacts SET state = ?, consumed_at = ?
      WHERE artifact_id = ? AND state IN ('pending', 'dispatching')
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const artifactId of artifactIds) update.run(status, at, artifactId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveUpload(record: UploadRecord): UploadClaim {
    const inserted = this.db
      .prepare(`
        INSERT OR IGNORE INTO uploads(
          upload_id, name, mime_type, size, sha256, record_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.uploadId,
        record.name,
        record.mimeType,
        record.size,
        record.sha256,
        JSON.stringify(record),
        record.createdAt,
      );
    const current = this.getUpload(record.uploadId);
    if (!current) throw new Error("failed to save upload metadata");
    return { created: inserted.changes === 1, record: current };
  }

  getUpload(uploadId: string): UploadRecord | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM uploads WHERE upload_id = ?")
      .get(uploadId) as UploadRow | undefined;
    return row ? JSON.parse(row.record_json) as UploadRecord : undefined;
  }

  private saveTaskReferencesInTransaction(records: TaskReferenceRecord[]): void {
    if (records.length === 0) return;
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO task_references(
        reference_id, task_id, association_id, command_id, node_id,
        reference_type, record_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const record of records) {
      const inserted = insert.run(
        record.id,
        record.taskId,
        record.association.associationId,
        record.association.commandId ?? null,
        record.association.nodeId ?? null,
        record.type,
        JSON.stringify(record),
        record.snapshot.capturedAt,
      );
      if (inserted.changes === 1) continue;
      const existing = this.getTaskReference(record.id);
      if (!existing || JSON.stringify(existing) !== JSON.stringify(record)) {
        throw new Error(`reference id is already bound to another immutable snapshot: ${record.id}`);
      }
    }
  }

  saveTaskReferences(records: TaskReferenceRecord[]): void {
    if (records.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.saveTaskReferencesInTransaction(records);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getTaskReference(referenceId: string): TaskReferenceRecord | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM task_references WHERE reference_id = ?")
      .get(referenceId) as TaskReferenceRow | undefined;
    return row ? JSON.parse(row.record_json) as TaskReferenceRecord : undefined;
  }

  listTaskReferences(taskId: string, associationId?: string): TaskReferenceRecord[] {
    const rows = associationId
      ? this.db
          .prepare(`
            SELECT record_json FROM task_references
            WHERE task_id = ? AND association_id = ?
            ORDER BY created_at, reference_id
          `)
          .all(taskId, associationId) as unknown as TaskReferenceRow[]
      : this.db
          .prepare(`
            SELECT record_json FROM task_references
            WHERE task_id = ?
            ORDER BY created_at, reference_id
          `)
          .all(taskId) as unknown as TaskReferenceRow[];
    return rows.map((row) => JSON.parse(row.record_json) as TaskReferenceRecord);
  }

  private insertFileCheckpointInTransaction(bundle: FileCheckpointBundle): void {
    const inserted = this.db.prepare(`
      INSERT OR IGNORE INTO file_checkpoints(
        checkpoint_id, task_id, project_id, automatic, restorable,
        record_json, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      bundle.checkpoint.checkpointId,
      bundle.checkpoint.taskId,
      bundle.checkpoint.projectId,
      bundle.checkpoint.automatic ? 1 : 0,
      bundle.checkpoint.restorable ? 1 : 0,
      JSON.stringify(bundle.checkpoint),
      JSON.stringify(bundle.payload),
      bundle.checkpoint.createdAt,
    );
    if (inserted.changes !== 1) {
      const existing = this.getFileCheckpoint(bundle.checkpoint.checkpointId);
      if (
        !existing
        || canonicalJson(existing.checkpoint) !== canonicalJson(bundle.checkpoint)
        || canonicalJson(existing.payload) !== canonicalJson(bundle.payload)
      ) {
        throw new Error("file checkpoint id is already bound to different content");
      }
      return;
    }
    const insertBlob = this.db.prepare(`
      INSERT INTO file_checkpoint_blobs(checkpoint_id, sha256, size, content)
      VALUES (?, ?, ?, ?)
    `);
    for (const blob of bundle.blobs) {
      insertBlob.run(
        bundle.checkpoint.checkpointId,
        blob.sha256,
        blob.bytes.byteLength,
        blob.bytes,
      );
    }
  }

  saveFileCheckpoint(bundle: FileCheckpointBundle): FileCheckpointRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.insertFileCheckpointInTransaction(bundle);
      this.db.exec("COMMIT");
      return bundle.checkpoint;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getFileCheckpoint(checkpointId: string): FileCheckpointBundle | undefined {
    const row = this.db.prepare(`
      SELECT record_json, payload_json FROM file_checkpoints WHERE checkpoint_id = ?
    `).get(checkpointId) as FileCheckpointRow | undefined;
    if (!row) return undefined;
    const blobs = this.db.prepare(`
      SELECT sha256, content FROM file_checkpoint_blobs
      WHERE checkpoint_id = ? ORDER BY sha256
    `).all(checkpointId) as unknown as FileCheckpointBlobRow[];
    return {
      checkpoint: JSON.parse(row.record_json) as FileCheckpointRecord,
      payload: JSON.parse(row.payload_json) as FileCheckpointBundle["payload"],
      blobs: blobs.map((blob) => ({
        sha256: blob.sha256,
        bytes: Buffer.from(blob.content),
      })),
    };
  }

  listFileCheckpoints(taskId: string): FileCheckpointRecord[] {
    const rows = this.db.prepare(`
      SELECT record_json FROM file_checkpoints
      WHERE task_id = ? ORDER BY created_at DESC, checkpoint_id
    `).all(taskId) as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as FileCheckpointRecord);
  }

  saveMutationPreview(preview: MutationPreviewRecord): MutationPreviewRecord {
    const inserted = this.db.prepare(`
      INSERT OR IGNORE INTO mutation_previews(
        preview_token, task_id, action, workspace_hash, selection_hash,
        expires_at, consumed_by_command_id, record_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      preview.previewToken,
      preview.taskId,
      preview.action,
      preview.workspaceHash,
      preview.selectionHash,
      preview.expiresAt,
      JSON.stringify(preview),
      preview.createdAt,
    );
    const existing = this.getMutationPreview(preview.previewToken);
    if (!existing) throw new Error("mutation preview was not persisted");
    if (inserted.changes !== 1 && canonicalJson(existing) !== canonicalJson(preview)) {
      throw new Error("mutation preview token is already bound to different content");
    }
    return existing;
  }

  getMutationPreview(previewToken: string): MutationPreviewRecord | undefined {
    const row = this.db.prepare(`
      SELECT record_json, consumed_by_command_id
      FROM mutation_previews WHERE preview_token = ?
    `).get(previewToken) as MutationPreviewRow | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record_json) as MutationPreviewRecord;
    return {
      ...record,
      ...(row.consumed_by_command_id !== null
        ? { consumedByCommandId: row.consumed_by_command_id }
        : {}),
    };
  }

  hasUnsettledGitMutation(taskId: string, exceptCommandId?: string): boolean {
    const effect = this.db.prepare(`
      SELECT 1 FROM effects
      WHERE task_id = ? AND source_kind = 'git-command'
        AND state IN ('prepared', 'in_flight', 'uncertain', 'needs_operator')
      LIMIT 1
    `).get(taskId);
    if (effect) return true;
    const command = this.db.prepare(`
      SELECT 1 FROM task_commands
      WHERE task_id = ? AND status = 'pending'
        AND (intent_type LIKE 'git.%' OR intent_type LIKE 'checkpoint.%')
        AND (? IS NULL OR command_id <> ?)
      LIMIT 1
    `).get(taskId, exceptCommandId ?? null, exceptCommandId ?? null);
    return command !== undefined;
  }

  hasProjectMutationLease(projectId: string, exceptCommandId?: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM project_mutation_leases
      WHERE project_id = ? AND (? IS NULL OR command_id <> ?)
      LIMIT 1
    `).get(projectId, exceptCommandId ?? null, exceptCommandId ?? null);
    return row !== undefined;
  }

  /**
   * Atomically consumes any destructive preview, persists an optional safety
   * checkpoint, prepares the probeable effect, and appends the pre-dispatch
   * audit event. No Git process may be invoked before this returns.
   */
  prepareGitCommand(input: PrepareGitCommandInput): {
    effect: RuntimeEffectRecord;
    events: TaskEventEnvelope[];
    safetyCheckpoint?: FileCheckpointRecord;
  } {
    const at = input.at ?? Date.now();
    const effectId = runtimeEffectId(input.effect);
    const intentHash = effectIntentHash(input.effect.intent);
    let result: {
      effect: RuntimeEffectRecord;
      events: TaskEventEnvelope[];
      safetyCheckpoint?: FileCheckpointRecord;
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(input.commandId) as CommandRow | undefined;
      if (!command || command.status !== "pending" || command.task_id !== input.effect.taskId) {
        throw new Error("Git command is missing, settled, or bound to another task");
      }
      const runtime = this.db.prepare("SELECT generation FROM task_runtime WHERE task_id = ?")
        .get(input.effect.taskId) as { generation: number } | undefined;
      if (!runtime || runtime.generation !== input.effect.generation) {
        throw new Error("Git effect generation does not match the task runtime");
      }
      const existingLease = this.db.prepare(`
        SELECT task_id, command_id FROM project_mutation_leases WHERE project_id = ?
      `).get(input.projectId) as { task_id: string; command_id: string } | undefined;
      if (existingLease && existingLease.command_id !== input.commandId) {
        throw new Error("project_mutation_busy: trusted project has another active or uncertain Git mutation");
      }
      if (input.preview) {
        const row = this.db.prepare(`
          SELECT record_json, consumed_by_command_id FROM mutation_previews
          WHERE preview_token = ?
        `).get(input.preview.token) as MutationPreviewRow | undefined;
        if (!row) throw new Error("preview_invalid: destructive preview was not found");
        const preview = JSON.parse(row.record_json) as MutationPreviewRecord;
        const { selectionHash, consumedByCommandId: _consumed, ...base } = preview;
        if (
          selectionHash !== sha256(canonicalJson(base))
          || preview.action !== input.preview.action
          || preview.taskId !== input.effect.taskId
          || preview.taskRevision !== input.preview.taskRevision
          || preview.workspaceHash !== input.preview.workspaceHash
          || preview.selectionHash !== input.preview.selectionHash
          || preview.confirmationText !== input.preview.confirmation
          || preview.expiresAt < at
          || (row.consumed_by_command_id !== null && row.consumed_by_command_id !== input.commandId)
        ) {
          throw new Error("preview_invalid: preview is expired, consumed, corrupt, or does not match the command");
        }
        const consumed = this.db.prepare(`
          UPDATE mutation_previews SET consumed_by_command_id = ?
          WHERE preview_token = ? AND consumed_by_command_id IS NULL
        `).run(input.commandId, input.preview.token);
        if (consumed.changes !== 1 && row.consumed_by_command_id !== input.commandId) {
          throw new Error("preview_invalid: preview was consumed by another command");
        }
      }
      if (this.db.prepare("SELECT 1 FROM effects WHERE effect_id = ?").get(effectId)) {
        throw new Error("Git effect identity is already in use");
      }
      this.db.prepare(`
        INSERT INTO project_mutation_leases(
          project_id, task_id, command_id, effect_id, state, acquired_at, updated_at
        ) VALUES (?, ?, ?, ?, 'prepared', ?, ?)
      `).run(input.projectId, input.effect.taskId, input.commandId, effectId, at, at);
      let safetyCheckpoint: FileCheckpointRecord | undefined;
      const events: TaskEventEnvelope[] = [];
      if (input.safetyCheckpoint) {
        if (!input.safetyCheckpoint.checkpoint.restorable || !input.checkpointEvent) {
          throw new Error("destructive Git command requires a restorable safety checkpoint and event");
        }
        this.insertFileCheckpointInTransaction(input.safetyCheckpoint);
        safetyCheckpoint = input.safetyCheckpoint.checkpoint;
        events.push(this.appendTaskEventInTransaction(input.effect.taskId, input.checkpointEvent, at));
      }
      this.db.prepare(`
        INSERT INTO effects(
          effect_id, task_id, generation, attempt_id, source_kind,
          source_call_id, operation, recovery_class, state, intent_hash,
          redacted_intent_json, evidence_json, dispatch_count,
          prepared_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, 0, ?, ?)
      `).run(
        effectId,
        input.effect.taskId,
        input.effect.generation,
        input.effect.attemptId,
        input.effect.sourceKind,
        input.effect.sourceCallId,
        input.effect.operation,
        input.effect.recoveryClass,
        intentHash,
        canonicalJson(input.effect.redactedIntent),
        input.effect.evidence === undefined ? null : canonicalJson(input.effect.evidence),
        at,
        at,
      );
      this.db.prepare(`
        INSERT INTO effect_transitions(
          effect_id, ordinal, from_state, to_state, actor, reason,
          evidence_json, created_at
        ) VALUES (?, 1, NULL, 'prepared', 'git-command', 'effect prepared', ?, ?)
      `).run(
        effectId,
        input.effect.evidence === undefined ? null : canonicalJson(input.effect.evidence),
        at,
      );
      events.push(this.appendTaskEventInTransaction(input.effect.taskId, input.event, at));
      const effect = this.getEffect(effectId);
      if (!effect) throw new Error("prepared Git effect disappeared");
      this.db.exec("COMMIT");
      result = { effect, events, ...(safetyCheckpoint ? { safetyCheckpoint } : {}) };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  /** Atomic success boundary for effect, task revision, receipt, and audit event. */
  completeGitCommand(input: CompleteGitCommandInput): TaskCommandRecord {
    const at = input.at ?? Date.now();
    let result: TaskCommandRecord;
    let event: TaskEventEnvelope;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const effect = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?")
        .get(input.effectId) as EffectRow | undefined;
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(input.commandId) as CommandRow | undefined;
      if (!effect || effect.state !== "in_flight" || !command || command.status !== "pending") {
        throw new Error("Git completion boundary requires an in-flight effect and pending command");
      }
      if (effect.task_id !== input.run.id || command.task_id !== input.run.id) {
        throw new Error("Git completion task identity mismatch");
      }
      const revisionBefore = command.expected_revision;
      const revisionAfter = Number.isSafeInteger(input.run.revision) ? input.run.revision as number : 0;
      if (revisionAfter !== revisionBefore + 1) throw new Error("Git completion task revision mismatch");
      const transitionOrdinal = (this.db.prepare(`
        SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM effect_transitions WHERE effect_id = ?
      `).get(input.effectId) as { ordinal: number }).ordinal + 1;
      this.db.prepare(`
        UPDATE effects SET state = 'succeeded', result_json = ?, evidence_json = ?,
          settled_at = ?, updated_at = ? WHERE effect_id = ? AND state = 'in_flight'
      `).run(canonicalJson(input.result), canonicalJson({ postcondition: input.event.after }), at, at, input.effectId);
      const released = this.db.prepare(`
        DELETE FROM project_mutation_leases WHERE effect_id = ? AND command_id = ?
      `).run(input.effectId, input.commandId);
      if (released.changes !== 1) throw new Error("Git completion lost its project mutation lease");
      this.db.prepare(`
        INSERT INTO effect_transitions(
          effect_id, ordinal, from_state, to_state, actor, reason, evidence_json, created_at
        ) VALUES (?, ?, 'in_flight', 'succeeded', 'git-command',
          'verified Git postcondition and command settlement', ?, ?)
      `).run(input.effectId, transitionOrdinal, canonicalJson({ postcondition: input.event.after }), at);
      const runUpdated = this.db.prepare(`
        UPDATE runs SET status = ?, ended_at = ?, record_json = ?, updated_at = ? WHERE id = ?
      `).run(
        input.run.status,
        input.run.endedAt ?? null,
        JSON.stringify(input.run),
        at,
        input.run.id,
      );
      if (runUpdated.changes !== 1) throw new Error("Git completion lost its task row");
      event = this.appendTaskEventInTransaction(input.run.id, input.event, at);
      const settled = this.db.prepare(`
        UPDATE task_commands
        SET status = 'applied', revision_before = ?, revision_after = ?,
          http_status = 200, result_json = ?, error_json = NULL, completed_at = ?
        WHERE command_id = ? AND status = 'pending'
      `).run(revisionBefore, revisionAfter, JSON.stringify(input.result), at, input.commandId);
      if (settled.changes !== 1) throw new Error("Git command receipt could not be settled atomically");
      const record = this.getCommand(input.commandId);
      if (!record) throw new Error("settled Git command disappeared");
      this.db.exec("COMMIT");
      result = record;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents([event]);
    return result;
  }

  settleFailedGitCommand(
    effectId: string,
    commandId: string,
    error: TaskCommandError,
    at = Date.now(),
  ): TaskCommandRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const effect = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as EffectRow | undefined;
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?").get(commandId) as CommandRow | undefined;
      if (!effect || effect.state !== "in_flight" || !command || command.status !== "pending") {
        throw new Error("failed Git settlement requires an in-flight effect and pending command");
      }
      const ordinal = (this.db.prepare(`
        SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM effect_transitions WHERE effect_id = ?
      `).get(effectId) as { ordinal: number }).ordinal + 1;
      this.db.prepare(`
        UPDATE effects SET state = 'failed', result_json = ?, settled_at = ?, updated_at = ?
        WHERE effect_id = ? AND state = 'in_flight'
      `).run(canonicalJson({ error }), at, at, effectId);
      const released = this.db.prepare(`
        DELETE FROM project_mutation_leases WHERE effect_id = ? AND command_id = ?
      `).run(effectId, commandId);
      if (released.changes !== 1) throw new Error("failed Git command lost its project mutation lease");
      this.db.prepare(`
        INSERT INTO effect_transitions(effect_id, ordinal, from_state, to_state, actor, reason, evidence_json, created_at)
        VALUES (?, ?, 'in_flight', 'failed', 'git-command', 'Git rejected without changing the verified workspace', ?, ?)
      `).run(effectId, ordinal, canonicalJson({ error }), at);
      const settled = this.db.prepare(`
        UPDATE task_commands SET status = 'rejected', revision_before = ?, revision_after = ?,
          http_status = 409, result_json = NULL, error_json = ?, completed_at = ?
        WHERE command_id = ? AND status = 'pending'
      `).run(
        command.expected_revision,
        command.expected_revision,
        JSON.stringify(error),
        at,
        commandId,
      );
      if (settled.changes !== 1) throw new Error("failed Git command could not be settled");
      const record = this.getCommand(commandId);
      if (!record) throw new Error("failed Git command disappeared");
      this.db.exec("COMMIT");
      return record;
    } catch (failure) {
      this.db.exec("ROLLBACK");
      throw failure;
    }
  }

  markGitCommandUncertain(
    effectId: string,
    commandId: string,
    reason: string,
    at = Date.now(),
  ): TaskCommandRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const effect = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as EffectRow | undefined;
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?").get(commandId) as CommandRow | undefined;
      if (!effect || effect.state !== "in_flight" || !command || command.status !== "pending") {
        throw new Error("uncertain Git settlement requires an in-flight effect and pending command");
      }
      const ordinal = (this.db.prepare(`
        SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM effect_transitions WHERE effect_id = ?
      `).get(effectId) as { ordinal: number }).ordinal + 1;
      this.db.prepare(`
        UPDATE effects SET state = 'uncertain', result_json = ?, evidence_json = ?, updated_at = ?
        WHERE effect_id = ? AND state = 'in_flight'
      `).run(canonicalJson({ uncertain: true, reason }), canonicalJson({ reason }), at, effectId);
      const leaseUpdated = this.db.prepare(`
        UPDATE project_mutation_leases SET state = 'uncertain', updated_at = ?
        WHERE effect_id = ? AND command_id = ?
      `).run(at, effectId, commandId);
      if (leaseUpdated.changes !== 1) throw new Error("uncertain Git command lost its project mutation lease");
      this.db.prepare(`
        INSERT INTO effect_transitions(effect_id, ordinal, from_state, to_state, actor, reason, evidence_json, created_at)
        VALUES (?, ?, 'in_flight', 'uncertain', 'git-command', ?, ?, ?)
      `).run(effectId, ordinal, reason, canonicalJson({ reason }), at);
      this.db.prepare(`
        UPDATE task_runtime SET recovery_state = 'needs_operator', recovery_reason = 'unsettled_effects', updated_at = ?
        WHERE task_id = ?
      `).run(at, effect.task_id);
      const result = { effectId, uncertain: true, reason };
      this.db.prepare(`
        UPDATE task_commands SET result_json = ? WHERE command_id = ? AND status = 'pending'
      `).run(JSON.stringify(result), commandId);
      const record = this.getCommand(commandId);
      if (!record) throw new Error("uncertain Git command disappeared");
      this.db.exec("COMMIT");
      return record;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  settleCheckpointCommand(
    commandId: string,
    run: RunRecord,
    bundle: FileCheckpointBundle,
    event: Extract<WsEvent, { type: "file-checkpoint" }>,
    result: unknown,
    at = Date.now(),
  ): TaskCommandRecord {
    let settledRecord: TaskCommandRecord;
    let envelope: TaskEventEnvelope;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?").get(commandId) as CommandRow | undefined;
      if (!command || command.status !== "pending" || command.task_id !== run.id) {
        throw new Error("checkpoint command is missing, settled, or bound to another task");
      }
      if (this.hasProjectMutationLease(bundle.checkpoint.projectId, commandId)) {
        throw new Error("project_mutation_busy: trusted project has an active or uncertain Git mutation");
      }
      const revisionAfter = Number.isSafeInteger(run.revision) ? run.revision as number : 0;
      if (revisionAfter !== command.expected_revision + 1) throw new Error("checkpoint task revision mismatch");
      this.insertFileCheckpointInTransaction(bundle);
      const runUpdated = this.db.prepare(`
        UPDATE runs SET status = ?, ended_at = ?, record_json = ?, updated_at = ? WHERE id = ?
      `).run(run.status, run.endedAt ?? null, JSON.stringify(run), at, run.id);
      if (runUpdated.changes !== 1) throw new Error("checkpoint command lost its task row");
      envelope = this.appendTaskEventInTransaction(run.id, event, at);
      const settled = this.db.prepare(`
        UPDATE task_commands SET status = 'applied', revision_before = ?, revision_after = ?,
          http_status = 200, result_json = ?, error_json = NULL, completed_at = ?
        WHERE command_id = ? AND status = 'pending'
      `).run(command.expected_revision, revisionAfter, JSON.stringify(result), at, commandId);
      if (settled.changes !== 1) throw new Error("checkpoint receipt could not be settled atomically");
      const record = this.getCommand(commandId);
      if (!record) throw new Error("settled checkpoint command disappeared");
      this.db.exec("COMMIT");
      settledRecord = record;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents([envelope]);
    return settledRecord;
  }

  /**
   * Durably claim a command ID before applying its intent. Existing rows are
   * returned verbatim so callers can replay settled outcomes or surface an
   * uncertain, crash-left `pending` command without applying it again.
   */
  claimCommand(envelope: TaskCommandEnvelope, at = Date.now()): CommandClaim {
    const foreignDomains = this.getCommandIdDomains(envelope.commandId)
      .filter((domain) => domain !== "task");
    if (foreignDomains.length > 0) {
      throw new Error("command_id_domain_conflict");
    }
    const inserted = this.db
      .prepare(`
        INSERT OR IGNORE INTO task_commands(
          command_id, task_id, actor, expected_revision, intent_type,
          intent_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `)
      .run(
        envelope.commandId,
        envelope.taskId,
        envelope.actor,
        envelope.expectedRevision,
        envelope.intent.type,
        JSON.stringify(envelope.intent),
        at,
      );
    const record = this.getCommand(envelope.commandId);
    if (!record) throw new Error("failed to claim durable command");
    return { created: inserted.changes === 1, record };
  }

  settleCommand(
    commandId: string,
    settlement: CommandSettlement,
    at = Date.now(),
  ): TaskCommandRecord {
    const updated = this.db
      .prepare(`
        UPDATE task_commands
        SET status = ?, revision_before = ?, revision_after = ?,
            http_status = ?, result_json = ?, error_json = ?, completed_at = ?
        WHERE command_id = ? AND status = 'pending'
      `)
      .run(
        settlement.status,
        settlement.revisionBefore ?? null,
        settlement.revisionAfter ?? null,
        settlement.httpStatus,
        settlement.result === undefined ? null : JSON.stringify(settlement.result),
        settlement.error === undefined ? null : JSON.stringify(settlement.error),
        at,
        commandId,
      );
    if (updated.changes !== 1) {
      throw new Error("command is not pending or does not exist");
    }
    const record = this.getCommand(commandId);
    if (!record) throw new Error("settled command disappeared");
    return record;
  }

  getCommand(commandId: string): TaskCommandRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM task_commands WHERE command_id = ?")
      .get(commandId) as CommandRow | undefined;
    if (!row) return undefined;
    const intent = JSON.parse(row.intent_json) as TaskCommandRecord["intent"];
    return {
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: row.command_id,
      taskId: row.task_id,
      actor: row.actor,
      expectedRevision: row.expected_revision,
      intent,
      intentType: row.intent_type,
      status: row.status,
      ...(row.revision_before !== null ? { revisionBefore: row.revision_before } : {}),
      ...(row.revision_after !== null ? { revisionAfter: row.revision_after } : {}),
      ...(row.http_status !== null ? { httpStatus: row.http_status } : {}),
      ...(row.result_json !== null ? { result: JSON.parse(row.result_json) as unknown } : {}),
      ...(row.error_json !== null ? { error: JSON.parse(row.error_json) as TaskCommandError } : {}),
      createdAt: row.created_at,
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    };
  }

  getCommandIdDomains(commandId: string): Array<"task" | "mcp" | "plugin" | "agent-profile" | "automation" | "automation-notification"> {
    const domains: Array<"task" | "mcp" | "plugin" | "agent-profile" | "automation" | "automation-notification"> = [];
    if (this.db.prepare("SELECT 1 FROM task_commands WHERE command_id = ?").get(commandId)) domains.push("task");
    if (this.db.prepare("SELECT 1 FROM mcp_commands WHERE command_id = ?").get(commandId)) domains.push("mcp");
    if (this.db.prepare("SELECT 1 FROM plugin_commands WHERE command_id = ?").get(commandId)) domains.push("plugin");
    if (this.db.prepare("SELECT 1 FROM agent_profile_commands WHERE command_id = ?").get(commandId)) domains.push("agent-profile");
    if (this.db.prepare("SELECT 1 FROM automation_commands WHERE command_id = ?").get(commandId)) domains.push("automation");
    if (this.db.prepare("SELECT 1 FROM automation_notification_commands WHERE command_id = ?").get(commandId)) {
      domains.push("automation-notification");
    }
    return domains;
  }

  getAutomationCommand(commandId: string): AutomationCommandRecord | undefined {
    const row = this.db.prepare("SELECT * FROM automation_commands WHERE command_id = ?")
      .get(commandId) as AutomationCommandRow | undefined;
    return row ? automationCommandRecord(row) : undefined;
  }

  acquireAutomationSchedulerLock(
    ownerId: string,
    leaseMs: number,
    at = Date.now(),
    processLockHeld = false,
  ): AutomationSchedulerFence | undefined {
    let result: AutomationSchedulerFence | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(`
        SELECT owner_id, generation, lease_expires_at FROM automation_scheduler_lock WHERE singleton = 1
      `).get() as { owner_id: string; generation: number; lease_expires_at: number } | undefined;
      if (row && row.owner_id !== ownerId && row.lease_expires_at > at && !processLockHeld) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const generation = row?.owner_id === ownerId ? row.generation : (row?.generation ?? 0) + 1;
      const leaseExpiresAt = at + Math.max(1_000, Math.min(60_000, Math.trunc(leaseMs)));
      this.db.prepare(`
        INSERT INTO automation_scheduler_lock(singleton, owner_id, generation, lease_expires_at, updated_at)
        VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          owner_id = excluded.owner_id,
          generation = excluded.generation,
          lease_expires_at = excluded.lease_expires_at,
          updated_at = excluded.updated_at
      `).run(ownerId, generation, leaseExpiresAt, at);
      result = { ownerId, generation, leaseExpiresAt };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  renewAutomationSchedulerLock(
    fence: AutomationSchedulerFence,
    leaseMs: number,
    at = Date.now(),
  ): AutomationSchedulerFence | undefined {
    const leaseExpiresAt = at + Math.max(1_000, Math.min(60_000, Math.trunc(leaseMs)));
    const updated = this.db.prepare(`
      UPDATE automation_scheduler_lock
      SET lease_expires_at = ?, updated_at = ?
      WHERE singleton = 1 AND owner_id = ? AND generation = ? AND lease_expires_at > ?
    `).run(leaseExpiresAt, at, fence.ownerId, fence.generation, at);
    return updated.changes === 1 ? { ...fence, leaseExpiresAt } : undefined;
  }

  releaseAutomationSchedulerLock(fence: AutomationSchedulerFence): boolean {
    return this.db.prepare(`
      DELETE FROM automation_scheduler_lock
      WHERE singleton = 1 AND owner_id = ? AND generation = ?
    `).run(fence.ownerId, fence.generation).changes === 1;
  }

  assertAutomationSchedulerFenceInTransaction(
    ownerId: string,
    generation: number,
    at: number,
  ): void {
    const row = this.db.prepare(`
      SELECT 1 FROM automation_scheduler_lock
      WHERE singleton = 1 AND owner_id = ? AND generation = ? AND lease_expires_at > ?
    `).get(ownerId, generation, at);
    if (!row) throw new Error("automation_scheduler_fence_lost");
  }

  getAutomation(automationId: string): AutomationRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM automations WHERE automation_id = ?")
      .get(automationId) as JsonRow | undefined;
    return row ? JSON.parse(row.record_json) as AutomationRecord : undefined;
  }

  listAutomations(options: {
    afterCursor?: number;
    beforeCursor?: number;
    limit?: number;
    status?: AutomationRecord["status"];
    projectId?: string;
  } = {}): AutomationRecord[] {
    const limit = Math.max(1, Math.min(101, Math.trunc(options.limit ?? 50)));
    const after = Number.isSafeInteger(options.afterCursor) && (options.afterCursor ?? -1) >= 0
      ? options.afterCursor as number
      : undefined;
    const before = Number.isSafeInteger(options.beforeCursor) && (options.beforeCursor ?? 0) > 0
      ? options.beforeCursor as number
      : Number.MAX_SAFE_INTEGER;
    const rows = (after !== undefined ? this.db.prepare(`
      SELECT record_json FROM automations
      WHERE cursor > ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR project_id = ?)
      ORDER BY cursor, automation_id
      LIMIT ?
    `).all(
      after,
      options.status ?? null,
      options.status ?? null,
      options.projectId ?? null,
      options.projectId ?? null,
      limit,
    ) : this.db.prepare(`
      SELECT record_json FROM automations
      WHERE cursor < ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR project_id = ?)
      ORDER BY cursor DESC, automation_id DESC
      LIMIT ?
    `).all(
      before,
      options.status ?? null,
      options.status ?? null,
      options.projectId ?? null,
      options.projectId ?? null,
      limit,
    )) as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as AutomationRecord);
  }

  getAutomationRevision(
    automationId: string,
    definitionRevision: number,
  ): AutomationRevisionRecord | undefined {
    const row = this.db.prepare(`
      SELECT record_json FROM automation_revisions
      WHERE automation_id = ? AND definition_revision = ?
    `).get(automationId, definitionRevision) as JsonRow | undefined;
    return row ? JSON.parse(row.record_json) as AutomationRevisionRecord : undefined;
  }

  getAutomationOccurrence(occurrenceId: string): AutomationOccurrenceRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM automation_occurrences WHERE occurrence_id = ?")
      .get(occurrenceId) as JsonRow | undefined;
    return row ? JSON.parse(row.record_json) as AutomationOccurrenceRecord : undefined;
  }

  isAutomationTaskTurn(taskId: string, turnId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM automation_occurrences
      WHERE task_id = ? AND turn_id = ? LIMIT 1
    `).get(taskId, turnId));
  }

  getAutomationOccurrencePreparation(occurrenceId: string): AutomationOccurrencePreparation | undefined {
    const row = this.db.prepare(`
      SELECT record_json FROM automation_occurrence_preparations WHERE occurrence_id = ?
    `).get(occurrenceId) as JsonRow | undefined;
    return row ? JSON.parse(row.record_json) as AutomationOccurrencePreparation : undefined;
  }

  prepareAutomationOccurrenceCapture(input: {
    fence: AutomationSchedulerFence;
    preparation: AutomationOccurrencePreparation;
    at?: number;
  }): AutomationOccurrencePreparation {
    const at = input.at ?? Date.now();
    const prepared = structuredClone(input.preparation);
    if (prepared.occurrenceId.length < 1
      || prepared.taskId.length < 1
      || prepared.commandId.length < 1
      || !Number.isSafeInteger(prepared.capturedAt)
      || prepared.capturedAt < 0
      || prepared.capturedAt > at
      || !/^[0-9a-f]{64}$/u.test(prepared.taskSnapshotDigest)
      || (prepared.taskRevision !== undefined
        && (!Number.isSafeInteger(prepared.taskRevision) || prepared.taskRevision < 0))
      || (prepared.contextRevisionId !== undefined && !durableUuid(prepared.contextRevisionId))) {
      throw new Error("automation_occurrence_preparation_invalid");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(input.fence.ownerId, input.fence.generation, at);
      const occurrence = this.getAutomationOccurrence(prepared.occurrenceId);
      if (!occurrence || occurrence.status !== "preparing" || occurrence.dispatchState !== "not_dispatched") {
        throw new Error("automation_occurrence_preparation_boundary_changed");
      }
      const existing = this.getAutomationOccurrencePreparation(prepared.occurrenceId);
      if (existing) {
        if (canonicalJson(existing) !== canonicalJson(prepared)) {
          throw new Error("automation_occurrence_preparation_conflict");
        }
        this.db.exec("COMMIT");
        return existing;
      }
      this.db.prepare(`
        INSERT INTO automation_occurrence_preparations(
          occurrence_id, task_id, command_id, record_json, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        prepared.occurrenceId,
        prepared.taskId,
        prepared.commandId,
        JSON.stringify(prepared),
        prepared.createdAt,
      );
      this.db.exec("COMMIT");
      return prepared;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listAutomationOccurrences(
    automationId: string,
    afterCursor?: number,
    limit = 50,
    beforeCursor?: number,
  ): AutomationOccurrenceRecord[] {
    const bounded = Math.max(1, Math.min(101, Math.trunc(limit)));
    const after = Number.isSafeInteger(afterCursor) && (afterCursor ?? -1) >= 0
      ? afterCursor as number
      : undefined;
    const before = Number.isSafeInteger(beforeCursor) && (beforeCursor ?? 0) > 0
      ? beforeCursor as number
      : Number.MAX_SAFE_INTEGER;
    const rows = (after !== undefined ? this.db.prepare(`
      SELECT record_json FROM automation_occurrences
      WHERE automation_id = ? AND cursor > ? ORDER BY cursor LIMIT ?
    `).all(automationId, after, bounded) : this.db.prepare(`
      SELECT record_json FROM automation_occurrences
      WHERE automation_id = ? AND cursor < ? ORDER BY cursor DESC LIMIT ?
    `).all(automationId, before, bounded)) as unknown as JsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as AutomationOccurrenceRecord);
  }

  private saveAutomationInTransaction(record: AutomationRecord): void {
    this.db.prepare(`
      INSERT INTO automations(
        automation_id, project_id, revision, definition_revision, status, next_fire_at,
        next_fire_definition_revision, cursor, record_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(automation_id) DO UPDATE SET
        project_id = excluded.project_id,
        revision = excluded.revision,
        definition_revision = excluded.definition_revision,
        status = excluded.status,
        next_fire_at = excluded.next_fire_at,
        next_fire_definition_revision = excluded.next_fire_definition_revision,
        cursor = excluded.cursor,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `).run(
      record.automationId,
      record.definition.target.projectId,
      record.revision,
      record.definitionRevision,
      record.status,
      record.nextFireAt ?? null,
      record.nextFireDefinitionRevision ?? null,
      record.cursor,
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt,
    );
  }

  /** Caller holds the write transaction and supplies the event accumulator. */
  private completeSettledOneShotInTransaction(
    automationId: string,
    events: AutomationEventEnvelope[],
    at: number,
  ): AutomationRecord | undefined {
    const current = this.getAutomation(automationId);
    if (!current
      || current.status !== "active"
      || current.definition.schedule.kind !== "at"
      || current.nextFireAt !== undefined) return current;
    const outstanding = (this.db.prepare(`
      SELECT COUNT(*) AS count FROM automation_occurrences
      WHERE automation_id = ? AND status IN ('queued','preparing','admitted','running','cancelling')
    `).get(automationId) as { count: number }).count;
    if (outstanding > 0) return current;
    const event = this.appendAutomationEventInTransaction(automationId, {
      type: "automation-state",
      action: "completed",
      status: "completed",
      definitionRevision: current.definitionRevision,
      ts: at,
    }, { at });
    events.push(event);
    const completed: AutomationRecord = {
      ...current,
      status: "completed",
      revision: current.revision + 1,
      cursor: event.cursor,
      updatedAt: at,
    };
    this.saveAutomationInTransaction(completed);
    return completed;
  }

  private insertAutomationOccurrenceInTransaction(
    record: AutomationOccurrenceRecord,
    occurrenceKey: string,
  ): AutomationOccurrenceRecord {
    const inserted = this.db.prepare(`
      INSERT INTO automation_occurrences(
        occurrence_id, occurrence_key, automation_id, definition_revision,
        trigger, target_kind, scheduled_for, status, dispatch_state,
        task_id, task_command_id, queue_item_id, turn_id,
        lease_owner, lease_expires_at, record_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.occurrenceId,
      occurrenceKey,
      record.automationId,
      record.definitionRevision,
      record.trigger,
      record.targetKind,
      record.scheduledFor,
      record.status,
      record.dispatchState,
      record.taskId ?? null,
      record.taskCommandId ?? null,
      record.queueItemId ?? null,
      record.turnId ?? null,
      record.leaseOwner ?? null,
      record.leaseExpiresAt ?? null,
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt,
    );
    const persisted = { ...record, cursor: Number(inserted.lastInsertRowid) };
    this.db.prepare("UPDATE automation_occurrences SET record_json = ? WHERE occurrence_id = ?")
      .run(JSON.stringify(persisted), persisted.occurrenceId);
    return persisted;
  }

  private updateAutomationOccurrenceInTransaction(record: AutomationOccurrenceRecord): void {
    const updated = this.db.prepare(`
      UPDATE automation_occurrences SET
        status = ?, dispatch_state = ?, task_id = ?, task_command_id = ?,
        queue_item_id = ?, turn_id = ?, lease_owner = ?, lease_expires_at = ?,
        record_json = ?, updated_at = ?
      WHERE occurrence_id = ?
    `).run(
      record.status,
      record.dispatchState,
      record.taskId ?? null,
      record.taskCommandId ?? null,
      record.queueItemId ?? null,
      record.turnId ?? null,
      record.leaseOwner ?? null,
      record.leaseExpiresAt ?? null,
      JSON.stringify(record),
      record.updatedAt,
      record.occurrenceId,
    );
    if (updated.changes !== 1) throw new Error("automation occurrence disappeared");
    if (record.dispatchState === "settled"
      && ["succeeded", "failed", "interrupted", "cancelled", "skipped", "needs_attention"].includes(record.status)) {
      this.db.prepare("DELETE FROM automation_occurrence_preparations WHERE occurrence_id = ?")
        .run(record.occurrenceId);
    }
  }

  private automationNotificationSelected(
    automation: AutomationRecord,
    status: AutomationOccurrenceRecord["status"],
  ): boolean {
    const key = status === "succeeded" ? "success"
      : status === "needs_attention" ? "needs_attention"
        : status === "skipped" ? "skipped"
          : ["failed", "interrupted", "cancelled"].includes(status) ? "failure"
            : undefined;
    return key !== undefined && automation.definition.notifications.notifyOn.includes(
      key as "success" | "failure" | "needs_attention" | "skipped",
    );
  }

  /** Caller holds BEGIN IMMEDIATE. Gives a due persisted frontier an auditable disposition. */
  private disposeDueAutomationFrontierInTransaction(
    automation: AutomationRecord,
    disposition: "hold" | "supersede" | "delete",
    events: AutomationEventEnvelope[],
    at: number,
  ): void {
    const scheduledFor = automation.nextFireAt;
    if (scheduledFor === undefined
      || scheduledFor > at
      || automation.nextFireDefinitionRevision !== automation.definitionRevision) return;
    const existing = this.db.prepare(`
      SELECT 1 FROM automation_occurrences
      WHERE automation_id = ? AND trigger = 'scheduled' AND scheduled_for = ?
    `).get(automation.automationId, scheduledFor);
    if (existing) return;
    const status: AutomationOccurrenceRecord["status"] = disposition === "hold"
      ? "queued" : disposition === "delete" ? "cancelled" : "skipped";
    const reason = disposition === "hold"
      ? "paused_before_materialization"
      : disposition === "delete" ? "automation_deleted_before_materialization"
        : "definition_updated_before_materialization";
    const terminal = status !== "queued";
    const occurrence = this.insertAutomationOccurrenceInTransaction({
      protocol: "spaghedag.automation-occurrence",
      version: 1,
      cursor: 0,
      occurrenceId: deterministicUuid("automation-occurrence", automation.automationId, String(scheduledFor)),
      automationId: automation.automationId,
      definitionRevision: automation.definitionRevision,
      trigger: "scheduled",
      targetKind: automation.definition.target.kind,
      scheduledFor,
      scheduledUtc: scheduledFor,
      status,
      dispatchState: terminal ? "settled" : "not_dispatched",
      templateDigest: automation.frozen.templateDigest,
      selectorDigest: automation.frozen.mutableReferencePolicyDigest,
      reason,
      ...(terminal ? { outcome: automationOccurrenceOutcome(status) } : {}),
      createdAt: at,
      updatedAt: at,
      ...(terminal ? { endedAt: at } : {}),
    }, `scheduled:${automation.automationId}:${scheduledFor}`);
    events.push(this.appendAutomationEventInTransaction(automation.automationId, {
      type: "occurrence-state",
      occurrenceId: occurrence.occurrenceId,
      definitionRevision: occurrence.definitionRevision,
      trigger: "scheduled",
      scheduledFor,
      status,
      reason,
      ts: at,
    }, {
      occurrenceId: occurrence.occurrenceId,
      notification: terminal && this.automationNotificationSelected(automation, status),
      at,
    }));
  }

  executeAutomationCommand(input: {
    envelope: AutomationCommandEnvelope;
    prepared?: PreparedAutomationDefinition;
    resumeNextFireAt?: number;
    at?: number;
  }): AutomationCommandExecutionResult {
    const { envelope } = input;
    const at = input.at ?? Date.now();
    const events: AutomationEventEnvelope[] = [];
    let automation: AutomationRecord | undefined;
    let occurrence: AutomationOccurrenceRecord | undefined;
    let interrupt: AutomationCommandExecutionResult["interrupt"];
    let command: AutomationCommandRecord;
    let replayed = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.getCommandIdDomains(envelope.commandId).some((domain) => domain !== "automation")) {
        throw new Error("command_id_domain_conflict");
      }
      const inserted = this.db.prepare(`
        INSERT OR IGNORE INTO automation_commands(
          command_id, automation_id, actor, expected_revision, intent_type,
          envelope_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        envelope.commandId,
        envelope.automationId,
        envelope.actor,
        envelope.expectedRevision,
        envelope.intent.type,
        JSON.stringify(envelope),
        at,
      );
      const existingRow = this.db.prepare("SELECT * FROM automation_commands WHERE command_id = ?")
        .get(envelope.commandId) as AutomationCommandRow | undefined;
      if (!existingRow) throw new Error("automation command claim disappeared");
      if (inserted.changes === 0) {
        const existingEnvelope = JSON.parse(existingRow.envelope_json) as AutomationCommandEnvelope;
        if (canonicalJson(existingEnvelope) !== canonicalJson(envelope)) {
          throw new Error("automation_command_id_conflict");
        }
        command = automationCommandRecord(existingRow);
        automation = this.getAutomation(envelope.automationId);
        const result = command.result as { occurrenceId?: string } | undefined;
        occurrence = result?.occurrenceId ? this.getAutomationOccurrence(result.occurrenceId) : undefined;
        replayed = true;
        this.db.exec("COMMIT");
        return { command, replayed, automation, occurrence, events };
      }

      const reject = (code: string, message: string, httpStatus = 409): void => {
        const current = this.getAutomation(envelope.automationId);
        const revision = current?.revision ?? 0;
        this.db.prepare(`
          UPDATE automation_commands SET
            status = 'rejected', revision_before = ?, revision_after = ?,
            http_status = ?, error_json = ?, completed_at = ?
          WHERE command_id = ? AND status = 'pending'
        `).run(revision, revision, httpStatus, JSON.stringify({ code, message }), at, envelope.commandId);
      };
      const current = this.getAutomation(envelope.automationId);
      const intent = envelope.intent;
      if (intent.type === "automation.create") {
        if (envelope.expectedRevision !== 0) reject("automation_revision_conflict", "create expectedRevision must be 0");
        else if (current) reject("automation_id_conflict", "automation id already exists");
        else if (!input.prepared) reject("automation_definition_unprepared", "automation definition was not prepared", 400);
        else if ((this.db.prepare("SELECT COUNT(*) AS count FROM automations WHERE status != 'deleted'")
          .get() as { count: number }).count >= AUTOMATION_LIMITS.maxAutomations) {
          reject("automation_registry_full", "automation registry limit is reached");
        }
        else {
          const definitionRevision = 1;
          this.saveTaskReferencesInTransaction(
            input.prepared.snapshot.freshTask?.staticReferences
              ?? input.prepared.snapshot.existingTask?.staticReferences
              ?? [],
          );
          const record: AutomationRecord = {
            protocol: "spaghedag.automation",
            version: 1,
            cursor: 0,
            automationId: envelope.automationId,
            revision: 1,
            definitionRevision,
            status: "active",
            definition: input.prepared.definition,
            frozen: input.prepared.snapshot.digests,
            ...((input.prepared.snapshot.freshTask?.safetyProof ?? input.prepared.snapshot.existingTask?.safetyProof)
              ? { safetyProof: input.prepared.snapshot.freshTask?.safetyProof ?? input.prepared.snapshot.existingTask?.safetyProof }
              : {}),
            ...(input.prepared.nextFireAt !== undefined ? { nextFireAt: input.prepared.nextFireAt } : {}),
            ...(input.prepared.nextFireAt !== undefined ? { nextFireDefinitionRevision: definitionRevision } : {}),
            createdByCommandId: envelope.commandId,
            createdAt: at,
            updatedAt: at,
            capabilities: {
              executionHost: "local_host",
              requiresServerRunning: true,
              providerNativeSchedule: false,
              unattendedWrite: "unsupported",
              externalNotifications: false,
              approvalPolicy: "deny_only",
              sharedWritableWorkspace: false,
              successSemantics: "execution_completed_unverified",
            },
          };
          this.saveAutomationInTransaction(record);
          const revision: AutomationRevisionRecord = {
            automationId: record.automationId,
            definitionRevision,
            definition: record.definition,
            snapshot: input.prepared.snapshot,
            createdByCommandId: envelope.commandId,
            createdAt: at,
          };
          this.db.prepare(`
            INSERT INTO automation_revisions(
              automation_id, definition_revision, template_digest, record_json, created_at
            ) VALUES (?, ?, ?, ?, ?)
          `).run(record.automationId, definitionRevision, record.frozen.templateDigest, JSON.stringify(revision), at);
          const event = this.appendAutomationEventInTransaction(record.automationId, {
            type: "automation-state",
            action: "created",
            status: record.status,
            definitionRevision,
            ...(record.nextFireAt !== undefined ? { nextFireAt: record.nextFireAt } : {}),
            commandId: envelope.commandId,
            ts: at,
          }, { at });
          events.push(event);
          record.cursor = event.cursor;
          this.saveAutomationInTransaction(record);
          automation = record;
          this.db.prepare(`
            UPDATE automation_commands SET status = 'applied', revision_before = 0,
              revision_after = 1, http_status = 201, result_json = ?, completed_at = ?
            WHERE command_id = ? AND status = 'pending'
          `).run(JSON.stringify({ type: "automation.created", automationId: record.automationId, definitionRevision, templateDigest: record.frozen.templateDigest }), at, envelope.commandId);
        }
      } else if (!current) {
        reject("automation_not_found", "automation not found", 404);
      } else if (envelope.expectedRevision !== current.revision) {
        reject("automation_revision_conflict", "automation revision does not match expectedRevision");
      } else if (current.status === "deleted") {
        reject("automation_deleted", "automation is deleted");
      } else if (intent.type === "automation.update") {
        if (!input.prepared) reject("automation_definition_unprepared", "automation definition was not prepared", 400);
        else {
          if (current.status === "active") {
            this.disposeDueAutomationFrontierInTransaction(current, "supersede", events, at);
          }
          const definitionRevision = current.definitionRevision + 1;
          this.saveTaskReferencesInTransaction(
            input.prepared.snapshot.freshTask?.staticReferences
              ?? input.prepared.snapshot.existingTask?.staticReferences
              ?? [],
          );
          automation = {
            ...current,
            revision: current.revision + 1,
            definitionRevision,
            status: current.status === "paused" ? "paused" : "active",
            definition: input.prepared.definition,
            frozen: input.prepared.snapshot.digests,
            ...((input.prepared.snapshot.freshTask?.safetyProof ?? input.prepared.snapshot.existingTask?.safetyProof)
              ? { safetyProof: input.prepared.snapshot.freshTask?.safetyProof ?? input.prepared.snapshot.existingTask?.safetyProof }
              : { safetyProof: undefined }),
            ...(current.status === "paused"
              ? { nextFireAt: undefined, nextFireDefinitionRevision: undefined }
              : {
                  nextFireAt: input.prepared.nextFireAt,
                  nextFireDefinitionRevision: input.prepared.nextFireAt === undefined ? undefined : definitionRevision,
                }),
            ...(current.status === "paused"
              ? { pausedAt: current.pausedAt ?? at, pauseReason: current.pauseReason ?? "operator" }
              : { pausedAt: undefined, pauseReason: undefined }),
            updatedAt: at,
          };
          const revision: AutomationRevisionRecord = {
            automationId: current.automationId,
            definitionRevision,
            definition: automation.definition,
            snapshot: input.prepared.snapshot,
            createdByCommandId: envelope.commandId,
            createdAt: at,
          };
          this.db.prepare(`
            INSERT INTO automation_revisions(
              automation_id, definition_revision, template_digest, record_json, created_at
            ) VALUES (?, ?, ?, ?, ?)
          `).run(current.automationId, definitionRevision, automation.frozen.templateDigest, JSON.stringify(revision), at);
          const event = this.appendAutomationEventInTransaction(current.automationId, {
            type: "automation-state", action: "updated", status: automation.status,
            definitionRevision, ...(automation.nextFireAt !== undefined ? { nextFireAt: automation.nextFireAt } : {}),
            commandId: envelope.commandId, ts: at,
          }, { at });
          events.push(event);
          automation.cursor = event.cursor;
          this.saveAutomationInTransaction(automation);
          this.db.prepare(`
            UPDATE automation_commands SET status = 'applied', revision_before = ?, revision_after = ?,
              http_status = 200, result_json = ?, completed_at = ? WHERE command_id = ? AND status = 'pending'
          `).run(current.revision, automation.revision, JSON.stringify({ type: "automation.updated", automationId: automation.automationId, definitionRevision, templateDigest: automation.frozen.templateDigest }), at, envelope.commandId);
        }
      } else if (intent.type === "automation.pause" || intent.type === "automation.resume" || intent.type === "automation.delete") {
        if ((intent.type === "automation.pause" || intent.type === "automation.resume") && current.status === "completed") {
          reject("automation_state_transition_invalid", "completed automations require a definition update before cadence can resume");
        } else if (intent.type === "automation.pause" && current.status !== "active") {
          reject("automation_state_transition_invalid", "only active automations can be paused");
        } else if (intent.type === "automation.resume" && current.status !== "paused") {
          reject("automation_state_transition_invalid", "only paused automations can be resumed");
        } else {
        if (intent.type === "automation.pause") {
          this.disposeDueAutomationFrontierInTransaction(current, "hold", events, at);
        } else if (intent.type === "automation.delete") {
          this.disposeDueAutomationFrontierInTransaction(current, "delete", events, at);
        }
        const status = intent.type === "automation.pause" ? "paused"
          : intent.type === "automation.resume" ? "active" : "deleted";
        automation = {
          ...current,
          revision: current.revision + 1,
          status,
          ...(status === "paused" ? { pausedAt: at, pauseReason: "operator" as const } : {}),
          ...(status === "active" && input.resumeNextFireAt !== undefined ? { nextFireAt: input.resumeNextFireAt } : {}),
          ...(status === "active" && input.resumeNextFireAt !== undefined
            ? { nextFireDefinitionRevision: current.definitionRevision }
            : {}),
          updatedAt: at,
        };
        if (status !== "paused") {
          delete automation.pausedAt;
          delete automation.pauseReason;
        }
        if (status !== "active") {
          delete automation.nextFireAt;
          delete automation.nextFireDefinitionRevision;
        }
        if (status === "deleted") {
          const queuedRows = this.db.prepare(`
            SELECT record_json FROM automation_occurrences
            WHERE automation_id = ? AND status IN ('queued', 'preparing') AND dispatch_state = 'not_dispatched'
          `).all(current.automationId) as unknown as JsonRow[];
          for (const row of queuedRows) {
            const item = JSON.parse(row.record_json) as AutomationOccurrenceRecord;
            item.status = "cancelled";
            item.dispatchState = "settled";
            item.reason = "automation_deleted";
            item.outcome = automationOccurrenceOutcome("cancelled");
            item.updatedAt = at;
            item.endedAt = at;
            this.updateAutomationOccurrenceInTransaction(item);
            const event = this.appendAutomationEventInTransaction(current.automationId, {
              type: "occurrence-state", occurrenceId: item.occurrenceId,
              definitionRevision: item.definitionRevision, trigger: item.trigger,
              scheduledFor: item.scheduledFor, status: item.status,
              reason: item.reason, ts: at,
            }, { occurrenceId: item.occurrenceId, notification: this.automationNotificationSelected(current, item.status), at });
            events.push(event);
          }
        }
        const action = intent.type === "automation.pause" ? "paused"
          : intent.type === "automation.resume" ? "resumed" : "deleted";
        const event = this.appendAutomationEventInTransaction(current.automationId, {
          type: "automation-state", action, status: automation.status,
          definitionRevision: automation.definitionRevision,
          ...(automation.nextFireAt !== undefined ? { nextFireAt: automation.nextFireAt } : {}),
          commandId: envelope.commandId, ts: at,
        }, { at });
        events.push(event);
        automation.cursor = event.cursor;
        this.saveAutomationInTransaction(automation);
        this.db.prepare(`
          UPDATE automation_commands SET status = 'applied', revision_before = ?, revision_after = ?,
            http_status = 200, result_json = ?, completed_at = ? WHERE command_id = ? AND status = 'pending'
        `).run(current.revision, automation.revision, JSON.stringify({ type: "automation.state_changed", automationId: automation.automationId, status: automation.status }), at, envelope.commandId);
        }
      } else if (intent.type === "automation.trigger") {
        const active = (this.db.prepare(`
          SELECT COUNT(*) AS count FROM automation_occurrences
          WHERE automation_id = ? AND status IN ('preparing','admitted','running','cancelling')
        `).get(current.automationId) as { count: number }).count;
        const pendingManual = (this.db.prepare(`
          SELECT COUNT(*) AS count FROM automation_occurrences
          WHERE automation_id = ? AND trigger = 'manual'
            AND status = 'queued' AND dispatch_state = 'not_dispatched'
        `).get(current.automationId) as { count: number }).count;
        let existingTargetUnavailable = false;
        if (current.definition.target.kind === "existing_task") {
          const targetRun = this.getRun(current.definition.target.taskId);
          const targetControl = targetRun
            ? this.ensureTaskControlInTransaction(targetRun.id, at)
            : undefined;
          const targetRuntime = targetRun ? this.getTaskRuntime(targetRun.id) : undefined;
          const operational = targetRun
            ? (this.db.prepare(`
                SELECT COUNT(*) AS count FROM prompt_queue
                WHERE task_id = ? AND status IN ('queued','admitted','running')
              `).get(targetRun.id) as { count: number }).count
            : 0;
          existingTargetUnavailable = !targetRun
            || targetRun.archived === true
            || targetRun.status === "running"
            || targetRun.status === "interrupted"
            || targetControl?.queue_mode !== "running"
            || targetControl?.active_turn_id !== null
            || targetControl?.blocked_reason !== null
            || operational > 0
            || targetRuntime?.recoveryState === "needs_operator";
        }
        if (active >= current.definition.concurrencyPolicy.maxActive
          || pendingManual > 0
          || existingTargetUnavailable) {
          reject("automation_run_now_unavailable", "run-now cannot begin immediately under the active concurrency boundary");
        } else {
          const occurrenceId = deterministicUuid("automation-occurrence", current.automationId, envelope.commandId);
          occurrence = this.insertAutomationOccurrenceInTransaction({
            protocol: "spaghedag.automation-occurrence", version: 1, cursor: 0,
            occurrenceId, automationId: current.automationId,
            definitionRevision: current.definitionRevision, trigger: "manual",
            targetKind: current.definition.target.kind, scheduledFor: at,
            scheduledUtc: at,
            status: "queued", dispatchState: "not_dispatched",
            templateDigest: current.frozen.templateDigest,
            selectorDigest: current.frozen.mutableReferencePolicyDigest,
            createdAt: at, updatedAt: at,
          }, `manual:${current.automationId}:${envelope.commandId}`);
          const event = this.appendAutomationEventInTransaction(current.automationId, {
            type: "occurrence-state", occurrenceId, definitionRevision: occurrence.definitionRevision,
            trigger: occurrence.trigger, scheduledFor: occurrence.scheduledFor, status: occurrence.status, ts: at,
          }, { occurrenceId, at });
          events.push(event);
          automation = { ...current, revision: current.revision + 1, cursor: event.cursor, updatedAt: at };
          this.saveAutomationInTransaction(automation);
          this.db.prepare(`
            UPDATE automation_commands SET status = 'applied', revision_before = ?, revision_after = ?,
              http_status = 202, result_json = ?, completed_at = ? WHERE command_id = ? AND status = 'pending'
          `).run(current.revision, automation.revision, JSON.stringify({ type: "automation.triggered", automationId: current.automationId, occurrenceId, status: occurrence.status }), at, envelope.commandId);
        }
      } else if (intent.type === "occurrence.cancel") {
        occurrence = this.getAutomationOccurrence(intent.occurrenceId);
        if (!occurrence || occurrence.automationId !== current.automationId) {
          reject("automation_occurrence_not_found", "automation occurrence not found", 404);
        } else {
          const terminal = ["succeeded", "failed", "interrupted", "needs_attention", "skipped", "cancelled"].includes(occurrence.status);
          if (!terminal) {
            if (["queued", "preparing"].includes(occurrence.status) && occurrence.dispatchState === "not_dispatched") {
              occurrence = {
                ...occurrence,
                status: "cancelled",
                dispatchState: "settled",
                reason: "operator_cancelled",
                outcome: automationOccurrenceOutcome("cancelled"),
                updatedAt: at,
                endedAt: at,
              };
            } else {
              occurrence = { ...occurrence, status: "cancelling", reason: "operator_cancel_requested", updatedAt: at };
              if (occurrence.targetKind === "existing_task" && occurrence.taskId && occurrence.turnId) {
                interrupt = { mode: "turn", taskId: occurrence.taskId, turnId: occurrence.turnId };
              } else if (occurrence.targetKind === "fresh_task" && occurrence.taskId) {
                interrupt = { mode: "task", taskId: occurrence.taskId };
              }
            }
            this.updateAutomationOccurrenceInTransaction(occurrence);
            const event = this.appendAutomationEventInTransaction(current.automationId, {
              type: "occurrence-state", occurrenceId: occurrence.occurrenceId,
              definitionRevision: occurrence.definitionRevision, trigger: occurrence.trigger,
              scheduledFor: occurrence.scheduledFor, status: occurrence.status,
              ...(occurrence.taskId ? { taskId: occurrence.taskId } : {}),
              ...(occurrence.queueItemId ? { queueItemId: occurrence.queueItemId } : {}),
              ...(occurrence.turnId ? { turnId: occurrence.turnId } : {}),
              reason: occurrence.reason, ts: at,
            }, { occurrenceId: occurrence.occurrenceId, notification: occurrence.status === "cancelled" && this.automationNotificationSelected(current, occurrence.status), at });
            events.push(event);
          }
          automation = { ...current, revision: current.revision + 1, cursor: events.at(-1)?.cursor ?? current.cursor, updatedAt: at };
          this.saveAutomationInTransaction(automation);
          automation = this.completeSettledOneShotInTransaction(current.automationId, events, at) ?? automation;
          this.db.prepare(`
            UPDATE automation_commands SET status = 'applied', revision_before = ?, revision_after = ?,
              http_status = 200, result_json = ?, completed_at = ? WHERE command_id = ? AND status = 'pending'
          `).run(current.revision, automation.revision, JSON.stringify({
            type: "occurrence.cancelled",
            automationId: current.automationId,
            occurrenceId: occurrence.occurrenceId,
            status: occurrence.status,
            noOp: terminal,
            interruptPending: interrupt !== undefined,
          }), at, envelope.commandId);
        }
      }
      const row = this.db.prepare("SELECT * FROM automation_commands WHERE command_id = ?")
        .get(envelope.commandId) as AutomationCommandRow | undefined;
      if (!row) throw new Error("automation command disappeared before commit");
      command = automationCommandRecord(row);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return { command, replayed, automation, occurrence, events, ...(interrupt ? { interrupt } : {}) };
  }

  getAutomationNotificationCursor(actor: string): number {
    const row = this.db.prepare(`
      SELECT through_cursor FROM automation_notification_cursors WHERE actor = ?
    `).get(actor) as { through_cursor: number } | undefined;
    return row?.through_cursor ?? 0;
  }

  getAutomationNotificationReadResult(commandId: string): AutomationNotificationReadResult | undefined {
    const row = this.db.prepare(`
      SELECT result_json FROM automation_notification_commands WHERE command_id = ?
    `).get(commandId) as { result_json: string } | undefined;
    return row ? JSON.parse(row.result_json) as AutomationNotificationReadResult : undefined;
  }

  listAutomationNotifications(input: {
    actor: string;
    afterCursor?: number;
    beforeCursor?: number;
    unreadOnly?: boolean;
    limit?: number;
  }): { readThroughCursor: number; items: AutomationEventEnvelope[] } {
    const readThroughCursor = this.getAutomationNotificationCursor(input.actor);
    const limit = Math.max(1, Math.min(101, Math.trunc(input.limit ?? 50)));
    const after = input.afterCursor !== undefined
      ? Math.max(Number.isSafeInteger(input.afterCursor) ? input.afterCursor : 0, input.unreadOnly ? readThroughCursor : 0)
      : undefined;
    const before = Number.isSafeInteger(input.beforeCursor) && (input.beforeCursor ?? 0) > 0
      ? input.beforeCursor as number
      : Number.MAX_SAFE_INTEGER;
    const rows = (after !== undefined ? this.db.prepare(`
      SELECT * FROM automation_events
      WHERE notification = 1 AND cursor > ? ORDER BY cursor LIMIT ?
    `).all(after, limit) : this.db.prepare(`
      SELECT * FROM automation_events
      WHERE notification = 1 AND cursor < ?
        AND (? = 0 OR cursor > ?)
      ORDER BY cursor DESC LIMIT ?
    `).all(before, input.unreadOnly ? 1 : 0, readThroughCursor, limit)) as unknown as AutomationEventRow[];
    return { readThroughCursor, items: rows.map(automationEventEnvelope) };
  }

  executeAutomationNotificationReadCommand(
    command: AutomationNotificationReadCommand,
    at = Date.now(),
  ): AutomationNotificationReadResult {
    let result: AutomationNotificationReadResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.getCommandIdDomains(command.commandId).some((domain) => domain !== "automation-notification")) {
        throw new Error("command_id_domain_conflict");
      }
      const existing = this.db.prepare(`
        SELECT command_json, result_json FROM automation_notification_commands WHERE command_id = ?
      `).get(command.commandId) as { command_json: string; result_json: string } | undefined;
      if (existing) {
        if (canonicalJson(JSON.parse(existing.command_json) as unknown) !== canonicalJson(command)) {
          throw new Error("automation_notification_command_id_conflict");
        }
        result = { ...(JSON.parse(existing.result_json) as AutomationNotificationReadResult), replayed: true };
        this.db.exec("COMMIT");
        return result;
      }
      const maximum = (this.db.prepare(`
        SELECT COALESCE(MAX(cursor), 0) AS cursor FROM automation_events
      `).get() as { cursor: number }).cursor;
      const previousCursor = this.getAutomationNotificationCursor(command.actor);
      const throughCursor = Math.max(previousCursor, Math.min(command.throughCursor, maximum));
      this.db.prepare(`
        INSERT INTO automation_notification_cursors(actor, through_cursor, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(actor) DO UPDATE SET
          through_cursor = MAX(through_cursor, excluded.through_cursor),
          updated_at = excluded.updated_at
      `).run(command.actor, throughCursor, at);
      result = {
        protocol: "spaghedag.automation-notification-results",
        version: 1,
        commandId: command.commandId,
        actor: command.actor,
        previousCursor,
        throughCursor,
        replayed: false,
      };
      this.db.prepare(`
        INSERT INTO automation_notification_commands(
          command_id, actor, command_json, result_json, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(command.commandId, command.actor, JSON.stringify(command), JSON.stringify(result), at);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  materializeAutomationSlots(input: AutomationSlotMaterializationInput): AutomationSlotMaterializationResult {
    const at = input.at ?? Date.now();
    const uniqueSlots = [...new Set(input.scheduledFor)]
      .filter((slot) => Number.isSafeInteger(slot) && slot >= 0)
      .sort((left, right) => left - right);
    if (uniqueSlots.length !== input.scheduledFor.length || uniqueSlots.length > AUTOMATION_LIMITS.maxCatchUpOccurrences) {
      throw new Error("automation_slot_plan_invalid");
    }
    const forced = new Map<number, { status: "skipped" | "needs_attention"; reason: string }>();
    for (const disposition of input.forceDispositions ?? []) {
      if (!uniqueSlots.includes(disposition.scheduledFor)
        || forced.has(disposition.scheduledFor)
        || disposition.reason.length < 1
        || disposition.reason.length > 200) {
        throw new Error("automation_slot_disposition_invalid");
      }
      forced.set(disposition.scheduledFor, {
        status: disposition.status,
        reason: disposition.reason,
      });
    }
    let automation: AutomationRecord;
    const occurrences: AutomationOccurrenceRecord[] = [];
    const events: AutomationEventEnvelope[] = [];
    let replayed = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(input.fence.ownerId, input.fence.generation, at);
      const current = this.getAutomation(input.automationId);
      if (!current) throw new Error("automation_not_found");
      if (current.status !== "active") throw new Error("automation_not_active");
      if (current.definitionRevision !== input.expectedDefinitionRevision
        || current.nextFireDefinitionRevision !== input.expectedDefinitionRevision) {
        throw new Error("automation_definition_frontier_changed");
      }
      if (current.nextFireAt !== input.expectedNextFireAt) {
        const existing = uniqueSlots.map((slot) => this.db.prepare(`
          SELECT record_json FROM automation_occurrences
          WHERE automation_id = ? AND trigger = 'scheduled' AND scheduled_for = ?
        `).get(input.automationId, slot) as JsonRow | undefined);
        if (existing.every(Boolean)) {
          occurrences.push(...existing.map((row) => JSON.parse(row!.record_json) as AutomationOccurrenceRecord));
          automation = current;
          replayed = true;
          this.db.exec("COMMIT");
          return { automation, occurrences, events, replayed };
        }
        throw new Error("automation_schedule_frontier_changed");
      }

      const activeCount = (): number => (this.db.prepare(`
        SELECT COUNT(*) AS count FROM automation_occurrences
        WHERE automation_id = ? AND status IN ('preparing','admitted','running','cancelling')
      `).get(current.automationId) as { count: number }).count;
      const pendingCount = (): number => (this.db.prepare(`
        SELECT COUNT(*) AS count FROM automation_occurrences
        WHERE automation_id = ? AND trigger = 'scheduled'
          AND status = 'queued' AND dispatch_state = 'not_dispatched'
      `).get(current.automationId) as { count: number }).count;
      const appendOccurrenceEvent = (record: AutomationOccurrenceRecord): void => {
        events.push(this.appendAutomationEventInTransaction(current.automationId, {
          type: "occurrence-state",
          occurrenceId: record.occurrenceId,
          definitionRevision: record.definitionRevision,
          trigger: record.trigger,
          scheduledFor: record.scheduledFor,
          status: record.status,
          ...(record.reason ? { reason: record.reason } : {}),
          ts: at,
        }, {
          occurrenceId: record.occurrenceId,
          notification: this.automationNotificationSelected(current, record.status),
          at,
        }));
      };
      for (const scheduledFor of uniqueSlots) {
        const existing = this.db.prepare(`
          SELECT record_json FROM automation_occurrences
          WHERE automation_id = ? AND trigger = 'scheduled' AND scheduled_for = ?
        `).get(current.automationId, scheduledFor) as JsonRow | undefined;
        if (existing) {
          occurrences.push(JSON.parse(existing.record_json) as AutomationOccurrenceRecord);
          continue;
        }
        const forcedDisposition = forced.get(scheduledFor);
        let status: AutomationOccurrenceRecord["status"] = forcedDisposition?.status ?? "queued";
        let reason: string | undefined = forcedDisposition?.reason;
        let coalescedCount: number | undefined;
        const concurrency = current.definition.concurrencyPolicy;
        const atCapacity = activeCount() >= concurrency.maxActive;
        if (!forcedDisposition && atCapacity && concurrency.overlap === "skip") {
          status = "skipped";
          reason = "overlap_active";
        } else if (!forcedDisposition && pendingCount() >= concurrency.maxPending) {
          if (concurrency.overlap === "coalesce_latest") {
            const candidateRow = this.db.prepare(`
              SELECT record_json FROM automation_occurrences
              WHERE automation_id = ? AND trigger = 'scheduled'
                AND status = 'queued' AND dispatch_state = 'not_dispatched'
              ORDER BY scheduled_for DESC, cursor DESC LIMIT 1
            `).get(current.automationId) as JsonRow | undefined;
            if (candidateRow) {
              const candidate = JSON.parse(candidateRow.record_json) as AutomationOccurrenceRecord;
              const superseded: AutomationOccurrenceRecord = {
                ...candidate,
                status: "skipped",
                dispatchState: "settled",
                reason: "coalesced_by_later_slot",
                outcome: automationOccurrenceOutcome("skipped"),
                updatedAt: at,
                endedAt: at,
              };
              coalescedCount = (candidate.coalescedCount ?? 0) + 1;
              this.updateAutomationOccurrenceInTransaction(superseded);
              appendOccurrenceEvent(superseded);
            } else {
              status = "skipped";
              reason = "backlog_full";
            }
          } else {
            status = "skipped";
            reason = "backlog_full";
          }
        }
        const occurrenceId = deterministicUuid("automation-occurrence", current.automationId, String(scheduledFor));
        const terminal = status === "skipped" || status === "needs_attention";
        const record = this.insertAutomationOccurrenceInTransaction({
          protocol: "spaghedag.automation-occurrence",
          version: 1,
          cursor: 0,
          occurrenceId,
          automationId: current.automationId,
          definitionRevision: current.definitionRevision,
          trigger: "scheduled",
          targetKind: current.definition.target.kind,
          scheduledFor,
          scheduledUtc: scheduledFor,
          status,
          dispatchState: terminal ? "settled" : "not_dispatched",
          templateDigest: current.frozen.templateDigest,
          selectorDigest: current.frozen.mutableReferencePolicyDigest,
          ...(reason ? { reason } : {}),
          ...(coalescedCount !== undefined ? { coalescedCount } : {}),
          createdAt: at,
          updatedAt: at,
          ...(terminal ? { endedAt: at } : {}),
          ...(terminal ? { outcome: automationOccurrenceOutcome(status) } : {}),
          ...(status === "needs_attention" ? { recoveryState: "needs_operator" as const } : {}),
        }, `scheduled:${current.automationId}:${scheduledFor}`);
        occurrences.push(record);
        appendOccurrenceEvent(record);
      }
      if (input.misfire && input.misfire.missedCount > 0) {
        events.push(this.appendAutomationEventInTransaction(current.automationId, {
          type: "automation-misfire",
          policy: current.definition.misfirePolicy.mode,
          missedFrom: input.misfire.missedFrom,
          missedThrough: input.misfire.missedThrough,
          missedCount: input.misfire.missedCount,
          materializedCount: occurrences.filter((item) => item.status === "queued").length,
          ts: at,
        }, { at }));
      }
      automation = {
        ...current,
        ...(input.systemPauseReason
          ? { status: "paused" as const, pausedAt: at, pauseReason: "system_attention" as const }
          : {}),
        ...(input.nextFireAt === undefined || input.systemPauseReason
          ? { nextFireAt: undefined, nextFireDefinitionRevision: undefined }
          : { nextFireAt: input.nextFireAt, nextFireDefinitionRevision: current.definitionRevision }),
        cursor: events.at(-1)?.cursor ?? current.cursor,
        updatedAt: at,
      };
      if (input.systemPauseReason) {
        const event = this.appendAutomationEventInTransaction(current.automationId, {
          type: "automation-state",
          action: "system-paused",
          status: "paused",
          definitionRevision: current.definitionRevision,
          reason: input.systemPauseReason,
          ts: at,
        }, { at });
        events.push(event);
        automation = {
          ...automation,
          revision: current.revision + 1,
          cursor: event.cursor,
        };
      }
      this.saveAutomationInTransaction(automation);
      automation = this.completeSettledOneShotInTransaction(automation.automationId, events, at) ?? automation;
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return { automation, occurrences, events, replayed };
  }

  claimNextAutomationOccurrence(
    fence: AutomationSchedulerFence,
    leaseMs: number,
    at = Date.now(),
    excludedAutomationIds: readonly string[] = [],
  ): AutomationOccurrenceClaim | undefined {
    let result: AutomationOccurrenceClaim | undefined;
    const events: AutomationEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(fence.ownerId, fence.generation, at);
      const excluded = new Set(excludedAutomationIds);
      for (const trigger of ["manual", "scheduled"] as const) {
        let afterCursor = 0;
        while (!result) {
          const candidates = this.db.prepare(`
            SELECT occurrence.cursor AS cursor, occurrence.record_json AS record_json
            FROM automation_occurrences AS occurrence
            JOIN automations AS automation
              ON automation.automation_id = occurrence.automation_id
            WHERE occurrence.trigger = ?
              AND occurrence.status = 'queued'
              AND occurrence.dispatch_state = 'not_dispatched'
              AND occurrence.cursor > ?
              AND automation.status != 'deleted'
              AND (? = 'manual' OR automation.status = 'active')
            ORDER BY occurrence.cursor LIMIT 100
          `).all(trigger, afterCursor, trigger) as unknown as Array<JsonRow & { cursor: number }>;
          if (candidates.length === 0) break;
          for (const row of candidates) {
            afterCursor = row.cursor;
            const occurrence = JSON.parse(row.record_json) as AutomationOccurrenceRecord;
            if (excluded.has(occurrence.automationId)) continue;
            const automation = this.getAutomation(occurrence.automationId);
            if (!automation || automation.status === "deleted") continue;
            if (occurrence.trigger === "scheduled" && automation.status !== "active") continue;
            const active = (this.db.prepare(`
              SELECT COUNT(*) AS count FROM automation_occurrences
              WHERE automation_id = ? AND status IN ('preparing','admitted','running','cancelling')
            `).get(occurrence.automationId) as { count: number }).count;
            if (active >= automation.definition.concurrencyPolicy.maxActive) continue;
            const revision = this.getAutomationRevision(occurrence.automationId, occurrence.definitionRevision);
            if (!revision || revision.snapshot.digests.templateDigest !== occurrence.templateDigest) {
              const corrupt: AutomationOccurrenceRecord = {
                ...occurrence,
                status: "needs_attention",
                dispatchState: "settled",
                recoveryState: "needs_operator",
                reason: "frozen_revision_unavailable",
                outcome: automationOccurrenceOutcome("needs_attention"),
                updatedAt: at,
                endedAt: at,
              };
              this.updateAutomationOccurrenceInTransaction(corrupt);
              events.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
                type: "occurrence-state",
                occurrenceId: occurrence.occurrenceId,
                definitionRevision: occurrence.definitionRevision,
                trigger: occurrence.trigger,
                scheduledFor: occurrence.scheduledFor,
                status: "needs_attention",
                reason: "frozen_revision_unavailable",
                ts: at,
              }, { occurrenceId: occurrence.occurrenceId, notification: true, at }));
              if (automation.status === "active") {
                const paused = this.appendAutomationEventInTransaction(automation.automationId, {
                  type: "automation-state",
                  action: "system-paused",
                  status: "paused",
                  definitionRevision: automation.definitionRevision,
                  reason: "frozen_revision_unavailable",
                  ts: at,
                }, { at });
                events.push(paused);
                this.saveAutomationInTransaction({
                  ...automation,
                  status: "paused",
                  revision: automation.revision + 1,
                  nextFireAt: undefined,
                  nextFireDefinitionRevision: undefined,
                  pausedAt: at,
                  pauseReason: "system_attention",
                  cursor: paused.cursor,
                  updatedAt: at,
                });
              }
              continue;
            }
            if (trigger === "scheduled" && revision.snapshot.targetKind === "existing_task") {
              const existing = revision.snapshot.existingTask;
              const targetRun = existing ? this.getRun(existing.taskId) : undefined;
              if (targetRun) {
                const targetControl = this.ensureTaskControlInTransaction(targetRun.id, at);
                const targetRuntime = this.getTaskRuntime(targetRun.id);
                const operational = (this.db.prepare(`
                  SELECT COUNT(*) AS count FROM prompt_queue
                  WHERE task_id = ? AND status IN ('queued','admitted','running')
                `).get(targetRun.id) as { count: number }).count;
                const busy = targetRun.status === "running"
                  || targetRun.status === "interrupted"
                  || targetControl.queue_mode !== "running"
                  || targetControl.active_turn_id !== null
                  || targetControl.blocked_reason !== null
                  || operational > 0
                  || targetRuntime?.recoveryState === "needs_operator";
                if (busy) continue;
              }
            }
            const leaseExpiresAt = at + Math.max(5_000, Math.min(300_000, Math.trunc(leaseMs)));
            const claimed: AutomationOccurrenceRecord = {
              ...occurrence,
              status: "preparing",
              leaseOwner: fence.ownerId,
              leaseExpiresAt,
              startedAt: occurrence.startedAt ?? at,
              updatedAt: at,
            };
            const updated = this.db.prepare(`
              UPDATE automation_occurrences
              SET status = 'preparing', lease_owner = ?, lease_expires_at = ?, record_json = ?, updated_at = ?
              WHERE occurrence_id = ? AND status = 'queued' AND dispatch_state = 'not_dispatched'
            `).run(fence.ownerId, leaseExpiresAt, JSON.stringify(claimed), at, occurrence.occurrenceId);
            if (updated.changes !== 1) continue;
            events.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
              type: "occurrence-state",
              occurrenceId: occurrence.occurrenceId,
              definitionRevision: occurrence.definitionRevision,
              trigger: occurrence.trigger,
              scheduledFor: occurrence.scheduledFor,
              status: "preparing",
              ts: at,
            }, { occurrenceId: occurrence.occurrenceId, at }));
            result = { occurrence: claimed, revision, automation, events };
            break;
          }
          if (candidates.length < 100) break;
        }
        if (result) break;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return result;
  }

  settleAutomationOccurrenceBeforeDispatch(input: {
    fence: AutomationSchedulerFence;
    occurrenceId: string;
    status: "failed" | "needs_attention" | "skipped" | "cancelled";
    reason: string;
    systemPause?: boolean;
    at?: number;
  }): AutomationOccurrenceRecord {
    const at = input.at ?? Date.now();
    const events: AutomationEventEnvelope[] = [];
    let result: AutomationOccurrenceRecord;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(input.fence.ownerId, input.fence.generation, at);
      const occurrence = this.getAutomationOccurrence(input.occurrenceId);
      if (!occurrence) throw new Error("automation_occurrence_not_found");
      if (occurrence.dispatchState !== "not_dispatched" || !["queued", "preparing"].includes(occurrence.status)) {
        throw new Error("automation_occurrence_already_dispatched");
      }
      result = {
        ...occurrence,
        status: input.status,
        dispatchState: "settled",
        reason: input.reason,
        recoveryState: input.status === "needs_attention" ? "needs_operator" : "none",
        outcome: automationOccurrenceOutcome(input.status),
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: at,
        endedAt: at,
      };
      this.updateAutomationOccurrenceInTransaction(result);
      this.db.prepare("DELETE FROM automation_occurrence_preparations WHERE occurrence_id = ?")
        .run(result.occurrenceId);
      const automation = this.getAutomation(occurrence.automationId);
      events.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
        type: "occurrence-state",
        occurrenceId: occurrence.occurrenceId,
        definitionRevision: occurrence.definitionRevision,
        trigger: occurrence.trigger,
        scheduledFor: occurrence.scheduledFor,
        status: input.status,
        reason: input.reason,
        ts: at,
      }, {
        occurrenceId: occurrence.occurrenceId,
        notification: automation ? this.automationNotificationSelected(automation, input.status) : false,
        at,
      }));
      if (automation && input.systemPause && automation.status === "active") {
        const pausedEvent = this.appendAutomationEventInTransaction(automation.automationId, {
          type: "automation-state",
          action: "system-paused",
          status: "paused",
          definitionRevision: automation.definitionRevision,
          reason: input.reason,
          ts: at,
        }, { at });
        events.push(pausedEvent);
        this.saveAutomationInTransaction({
          ...automation,
          status: "paused",
          revision: automation.revision + 1,
          nextFireAt: undefined,
          nextFireDefinitionRevision: undefined,
          pausedAt: at,
          pauseReason: "system_attention",
          cursor: pausedEvent.cursor,
          updatedAt: at,
        });
      }
      if (!input.systemPause && automation) {
        this.completeSettledOneShotInTransaction(automation.automationId, events, at);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return result;
  }

  pauseAutomationForSchedulerAttention(
    fence: AutomationSchedulerFence,
    automationId: string,
    reason: string,
    at = Date.now(),
  ): AutomationRecord | undefined {
    if (reason.length < 1 || reason.length > 200) throw new Error("automation_pause_reason_invalid");
    const events: AutomationEventEnvelope[] = [];
    let result: AutomationRecord | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(fence.ownerId, fence.generation, at);
      const current = this.getAutomation(automationId);
      if (!current || current.status === "deleted" || current.status === "completed") {
        result = current;
      } else if (current.status === "paused" && current.pauseReason === "system_attention") {
        result = current;
      } else {
        const event = this.appendAutomationEventInTransaction(automationId, {
          type: "automation-state",
          action: "system-paused",
          status: "paused",
          definitionRevision: current.definitionRevision,
          reason,
          ts: at,
        }, { at });
        events.push(event);
        result = {
          ...current,
          status: "paused",
          revision: current.revision + 1,
          nextFireAt: undefined,
          nextFireDefinitionRevision: undefined,
          pausedAt: at,
          pauseReason: "system_attention",
          cursor: event.cursor,
          updatedAt: at,
        };
        this.saveAutomationInTransaction(result);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return result;
  }

  requeueAutomationOccurrenceBeforeDispatch(
    fence: AutomationSchedulerFence,
    occurrenceId: string,
    reason: string,
    at = Date.now(),
    retainPreparation = true,
  ): AutomationOccurrenceRecord {
    const events: AutomationEventEnvelope[] = [];
    let result: AutomationOccurrenceRecord;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(fence.ownerId, fence.generation, at);
      const occurrence = this.getAutomationOccurrence(occurrenceId);
      if (!occurrence || occurrence.status !== "preparing" || occurrence.dispatchState !== "not_dispatched") {
        throw new Error("automation_occurrence_not_safely_requeueable");
      }
      result = {
        ...occurrence,
        status: "queued",
        reason,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: at,
      };
      this.updateAutomationOccurrenceInTransaction(result);
      if (!retainPreparation) {
        const preparation = this.getAutomationOccurrencePreparation(occurrenceId);
        if (preparation) {
          this.db.prepare(`
            DELETE FROM task_commands
            WHERE command_id = ? AND status = 'rejected' AND intent_type = 'prompt.enqueue'
          `).run(preparation.commandId);
        }
        this.db.prepare("DELETE FROM automation_occurrence_preparations WHERE occurrence_id = ?")
          .run(occurrenceId);
      }
      events.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
        type: "occurrence-state",
        occurrenceId,
        definitionRevision: occurrence.definitionRevision,
        trigger: occurrence.trigger,
        scheduledFor: occurrence.scheduledFor,
        status: "queued",
        reason,
        ts: at,
      }, { occurrenceId, at }));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return result;
  }

  reconcileAutomationOccurrencesAtStartup(
    fence: AutomationSchedulerFence,
    at = Date.now(),
  ): AutomationOccurrenceRecord[] {
    const events: AutomationEventEnvelope[] = [];
    const reconciled: AutomationOccurrenceRecord[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertAutomationSchedulerFenceInTransaction(fence.ownerId, fence.generation, at);
      const rows = this.db.prepare(`
        SELECT record_json FROM automation_occurrences
        WHERE status = 'preparing' AND dispatch_state = 'not_dispatched'
        ORDER BY cursor
      `).all() as unknown as JsonRow[];
      for (const row of rows) {
        const occurrence = JSON.parse(row.record_json) as AutomationOccurrenceRecord;
        const automation = this.getAutomation(occurrence.automationId);
        const definitionTerminal = !automation
          || automation.status === "deleted"
          || automation.status === "completed";
        const next: AutomationOccurrenceRecord = definitionTerminal
          ? {
              ...occurrence,
              status: "cancelled",
              dispatchState: "settled",
              reason: "automation_definition_terminal_during_restart",
              recoveryState: "none",
              outcome: automationOccurrenceOutcome("cancelled"),
              leaseOwner: undefined,
              leaseExpiresAt: undefined,
              schedulerOwnerId: undefined,
              schedulerGeneration: undefined,
              updatedAt: at,
              endedAt: at,
            }
          : {
              ...occurrence,
              status: "queued",
              reason: "startup_requeued_before_dispatch",
              leaseOwner: undefined,
              leaseExpiresAt: undefined,
              schedulerOwnerId: undefined,
              schedulerGeneration: undefined,
              updatedAt: at,
            };
        this.updateAutomationOccurrenceInTransaction(next);
        reconciled.push(next);
        events.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
          type: "occurrence-state",
          occurrenceId: occurrence.occurrenceId,
          definitionRevision: occurrence.definitionRevision,
          trigger: occurrence.trigger,
          scheduledFor: occurrence.scheduledFor,
          status: next.status,
          reason: next.reason,
          ts: at,
        }, {
          occurrenceId: occurrence.occurrenceId,
          notification: Boolean(automation && definitionTerminal
            && this.automationNotificationSelected(automation, "cancelled")),
          at,
        }));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishAutomationEvents(events);
    return reconciled;
  }

  private commandRowMatches(row: CommandRow, envelope: TaskCommandEnvelope): boolean {
    return row.task_id === envelope.taskId
      && row.actor === envelope.actor
      && row.expected_revision === envelope.expectedRevision
      && canonicalJson(JSON.parse(row.intent_json) as unknown) === canonicalJson(envelope.intent);
  }

  /** Caller must already hold a write transaction. */
  private settleControlCommandInTransaction(
    commandId: string,
    settlement: CommandSettlement,
    at: number,
  ): TaskCommandRecord {
    const updated = this.db.prepare(`
      UPDATE task_commands
      SET status = ?, revision_before = ?, revision_after = ?, http_status = ?,
          result_json = ?, error_json = ?, completed_at = ?
      WHERE command_id = ? AND status = 'pending'
    `).run(
      settlement.status,
      settlement.revisionBefore ?? null,
      settlement.revisionAfter ?? null,
      settlement.httpStatus,
      settlement.result === undefined ? null : JSON.stringify(settlement.result),
      settlement.error === undefined ? null : JSON.stringify(settlement.error),
      at,
      commandId,
    );
    if (updated.changes !== 1) throw new Error("control command could not be settled atomically");
    const record = this.getCommand(commandId);
    if (!record) throw new Error("settled control command disappeared");
    return record;
  }

  /** Caller must already hold a write transaction. */
  private beginControlCommandInTransaction(
    envelope: TaskCommandEnvelope,
    at: number,
  ):
    | { kind: "ready"; run: RunRecord; revisionBefore: number }
    | { kind: "settled"; command: TaskCommandRecord; replayed: boolean } {
    const inserted = this.db.prepare(`
      INSERT OR IGNORE INTO task_commands(
        command_id, task_id, actor, expected_revision, intent_type,
        intent_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      envelope.commandId,
      envelope.taskId,
      envelope.actor,
      envelope.expectedRevision,
      envelope.intent.type,
      JSON.stringify(envelope.intent),
      at,
    );
    const row = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
      .get(envelope.commandId) as CommandRow | undefined;
    if (!row) throw new Error("control command claim disappeared");
    if (inserted.changes === 0) {
      if (!this.commandRowMatches(row, envelope)) {
        throw new Error("commandId is already bound to a different task, actor, revision, or intent");
      }
      const command = this.getCommand(envelope.commandId);
      if (!command) throw new Error("replayed control command disappeared");
      return { kind: "settled", command, replayed: true };
    }
    const run = this.getRun(envelope.taskId);
    if (!run) {
      return {
        kind: "settled",
        replayed: false,
        command: this.settleControlCommandInTransaction(envelope.commandId, {
          status: "rejected",
          httpStatus: 404,
          error: { code: "task_not_found", message: "run not found" },
        }, at),
      };
    }
    const revisionBefore = Number.isSafeInteger(run.revision) && (run.revision ?? -1) >= 0
      ? run.revision as number
      : 0;
    if (revisionBefore !== envelope.expectedRevision) {
      return {
        kind: "settled",
        replayed: false,
        command: this.settleControlCommandInTransaction(envelope.commandId, {
          status: "rejected",
          revisionBefore,
          revisionAfter: revisionBefore,
          httpStatus: 409,
          error: {
            code: "revision_conflict",
            message: `expected task revision ${envelope.expectedRevision}, but current revision is ${revisionBefore}`,
          },
        }, at),
      };
    }
    return { kind: "ready", run, revisionBefore };
  }

  /** Caller must already hold a write transaction. */
  private ensureTaskControlInTransaction(taskId: string, at: number): TaskControlRow {
    this.db.prepare(`
      INSERT OR IGNORE INTO task_control(
        task_id, queue_mode, next_queue_ordinal, next_turn_ordinal,
        active_turn_id, blocked_reason, updated_at
      ) VALUES (?, 'running', 1, 1, NULL, NULL, ?)
    `).run(taskId, at);
    const row = this.db.prepare("SELECT * FROM task_control WHERE task_id = ?")
      .get(taskId) as TaskControlRow | undefined;
    if (!row) throw new Error("task control row was not persisted");
    return row;
  }

  /** Caller must already hold a write transaction. */
  private persistControlRunInTransaction(run: RunRecord, revision: number, at: number): void {
    run.revision = revision;
    run.updatedAt = at;
    const updated = this.db.prepare(`
      UPDATE runs SET status = ?, ended_at = ?, record_json = ?, updated_at = ? WHERE id = ?
    `).run(run.status, run.endedAt ?? null, JSON.stringify(run), at, run.id);
    if (updated.changes !== 1) throw new Error("task run could not be updated atomically");
  }

  /** Caller must already hold a write transaction. */
  private applyControlCommandInTransaction(
    envelope: TaskCommandEnvelope,
    run: RunRecord,
    revisionBefore: number,
    result: unknown,
    httpStatus: number,
    at: number,
  ): TaskCommandRecord {
    const revisionAfter = revisionBefore + 1;
    this.persistControlRunInTransaction(run, revisionAfter, at);
    return this.settleControlCommandInTransaction(envelope.commandId, {
      status: "applied",
      revisionBefore,
      revisionAfter,
      httpStatus,
      result,
    }, at);
  }

  private taskGoalRecord(row: TaskGoalRow): TaskGoalRecord {
    return JSON.parse(row.record_json) as TaskGoalRecord;
  }

  private assertGoalEvidenceRecord(evidence: GoalEvidence): string {
    const sourced = evidence.kind === "event" || evidence.kind === "artifact";
    if (
      (evidence.sourceTaskId !== undefined
        && (!sourced || evidence.sourceTaskId === evidence.taskId))
      || (evidence.kind === "event"
        && (evidence.eventSeq === undefined || evidence.artifactId !== undefined))
      || (evidence.kind === "artifact"
        && (evidence.artifactId === undefined || evidence.eventSeq !== undefined))
      || (!sourced && (evidence.eventSeq !== undefined || evidence.artifactId !== undefined))
    ) throw new Error("goal evidence has noncanonical durable source provenance");
    const sourceTaskId = evidence.sourceTaskId ?? evidence.taskId;
    if (evidence.kind === "event" && !this.getTaskEvent(sourceTaskId, evidence.eventSeq!)) {
      throw new Error("goal event evidence source does not resolve");
    }
    if (evidence.kind === "artifact") {
      const file = this.db.prepare("SELECT task_id FROM file_checkpoints WHERE checkpoint_id = ?")
        .get(evidence.artifactId!) as { task_id: string } | undefined;
      const context = this.db.prepare("SELECT task_id FROM context_revisions WHERE context_revision_id = ?")
        .get(evidence.artifactId!) as { task_id: string } | undefined;
      if (file?.task_id !== sourceTaskId && context?.task_id !== sourceTaskId) {
        throw new Error("goal artifact evidence source does not resolve");
      }
    }
    return sourceTaskId;
  }

  getTaskGoal(goalId: string): TaskGoalDetail | undefined {
    const row = this.db.prepare("SELECT * FROM task_goals WHERE goal_id = ?")
      .get(goalId) as TaskGoalRow | undefined;
    if (!row) return undefined;
    const record = this.taskGoalRecord(row);
    const evidence = this.db.prepare(`
      SELECT record_json FROM goal_evidence
      WHERE goal_id = ? ORDER BY created_at, evidence_id LIMIT 501
    `).all(goalId) as unknown as JsonRow[];
    if (evidence.length > 500) throw new Error("goal evidence exceeds its durable bound");
    return {
      ...record,
      evidence: evidence.map((item) => {
        const parsed = JSON.parse(item.record_json) as GoalEvidence;
        this.assertGoalEvidenceRecord(parsed);
        return parsed;
      }),
    };
  }

  getActiveTaskGoal(taskId: string): TaskGoalRecord | undefined {
    const row = this.db.prepare("SELECT * FROM task_goals WHERE task_id = ? AND state = 'active'")
      .get(taskId) as TaskGoalRow | undefined;
    return row ? this.taskGoalRecord(row) : undefined;
  }

  getTaskGoalList(taskId: string): TaskGoalList | undefined {
    const run = this.getRun(taskId);
    if (!run) return undefined;
    const rows = this.db.prepare(`
      SELECT * FROM task_goals WHERE task_id = ?
      ORDER BY updated_at DESC, goal_id LIMIT 101
    `).all(taskId) as unknown as TaskGoalRow[];
    if (rows.length > 100) throw new Error("task goal history exceeds its durable bound");
    const goals = rows.map((row) => this.taskGoalRecord(row));
    const activeGoalId = goals.find((goal) => goal.state === "active")?.goalId;
    return {
      protocol: "spaghedag.task-goals",
      version: 1,
      taskId,
      taskRevision: Number.isSafeInteger(run.revision) ? run.revision ?? 0 : 0,
      ...(activeGoalId ? { activeGoalId } : {}),
      goals,
      updatedAt: goals.reduce((latest, goal) => Math.max(latest, goal.updatedAt), run.updatedAt ?? run.startedAt),
    };
  }

  setGoalCommand(
    envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "goal.set" }> },
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const reject = (code: string, message: string): TaskCommandRecord =>
          this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: 409,
            error: { code, message },
          }, at);
        const existing = this.db.prepare("SELECT task_id FROM task_goals WHERE goal_id = ?")
          .get(envelope.intent.goalId) as { task_id: string } | undefined;
        const active = this.getActiveTaskGoal(envelope.taskId);
        const count = (this.db.prepare("SELECT COUNT(*) AS count FROM task_goals WHERE task_id = ?")
          .get(envelope.taskId) as { count: number }).count;
        if (existing) {
          result = { command: reject("goal_id_conflict", "goalId already exists"), replayed: false, events: [] };
        } else if (active) {
          result = { command: reject("active_goal_exists", `task already has active goal ${active.goalId}`), replayed: false, events: [] };
        } else if (count >= 100) {
          result = { command: reject("goal_limit_reached", "task may contain at most 100 goals"), replayed: false, events: [] };
        } else {
          const record: TaskGoalRecord = {
            goalId: envelope.intent.goalId,
            taskId: envelope.taskId,
            objective: envelope.intent.objective,
            state: "active",
            budget: envelope.intent.budget,
            usage: {
              turns: 0,
              inputTokens: 0,
              outputTokens: 0,
              elapsedMs: 0,
              inputTokensKnown: false,
              outputTokensKnown: false,
              elapsedKnown: true,
            },
            verification: {
              required: envelope.intent.verification.required,
              criteria: envelope.intent.verification.criteria,
              status: "pending",
              evidenceIds: [],
            },
            evidenceCount: 0,
            createdByCommandId: envelope.commandId,
            createdAt: at,
            updatedAt: at,
          };
          this.db.prepare(`
            INSERT INTO task_goals(goal_id, task_id, state, record_json, created_at, updated_at)
            VALUES (?, ?, 'active', ?, ?, ?)
          `).run(record.goalId, record.taskId, JSON.stringify(record), at, at);
          const event = this.appendTaskEventInTransaction(envelope.taskId, {
            type: "goal-state",
            goalId: record.goalId,
            state: "active",
            commandId: envelope.commandId,
            ts: at,
          }, at);
          const command = this.applyControlCommandInTransaction(
            envelope,
            begun.run,
            begun.revisionBefore,
            record,
            201,
            at,
          );
          result = { command, replayed: false, events: [event] };
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  updateGoalCommand(
    envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "goal.update" }> },
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const reject = (code: string, message: string, httpStatus = 409): TaskCommandRecord =>
          this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus,
            error: { code, message },
          }, at);
        const row = this.db.prepare("SELECT * FROM task_goals WHERE goal_id = ? AND task_id = ?")
          .get(envelope.intent.goalId, envelope.taskId) as TaskGoalRow | undefined;
        if (!row) {
          result = { command: reject("goal_not_found", "goal not found", 404), replayed: false, events: [] };
        } else {
          const record = structuredClone(this.taskGoalRecord(row));
          const terminal = record.state === "complete" || record.state === "cancelled";
          if (terminal) {
            result = { command: reject("goal_terminal", "completed or cancelled goals are immutable"), replayed: false, events: [] };
          } else {
            const intent = envelope.intent;
            let invalid: { code: string; message: string } | undefined;
            if (intent.state === "active") {
              const active = this.getActiveTaskGoal(envelope.taskId);
              if (active && active.goalId !== record.goalId) {
                invalid = { code: "active_goal_exists", message: `task already has active goal ${active.goalId}` };
              }
            }
            let newEvidence: GoalEvidence | undefined;
            if (!invalid && intent.evidence) {
              const evidenceCount = (this.db.prepare("SELECT COUNT(*) AS count FROM goal_evidence WHERE goal_id = ?")
                .get(record.goalId) as { count: number }).count;
              if (evidenceCount >= 500) {
                invalid = { code: "goal_evidence_limit", message: "goal may contain at most 500 evidence records" };
              } else {
                const evidence = intent.evidence;
                const duplicate = this.db.prepare("SELECT goal_id FROM goal_evidence WHERE evidence_id = ?")
                  .get(evidence.evidenceId) as { goal_id: string } | undefined;
                if (duplicate) {
                  invalid = { code: "evidence_id_conflict", message: "evidenceId already exists" };
                } else if (
                  (evidence.kind === "event" && (evidence.eventSeq === undefined || evidence.artifactId !== undefined))
                  || (evidence.kind === "artifact" && (evidence.artifactId === undefined || evidence.eventSeq !== undefined))
                  || ((evidence.kind === "test" || evidence.kind === "operator_note")
                    && (evidence.eventSeq !== undefined || evidence.artifactId !== undefined))
                ) {
                  invalid = { code: "goal_evidence_invalid", message: "evidence kind does not match its durable source fields" };
                } else if (evidence.kind === "event" && !this.getTaskEvent(envelope.taskId, evidence.eventSeq!)) {
                  invalid = { code: "goal_evidence_invalid", message: "event evidence must resolve to this task ledger" };
                } else if (evidence.kind === "artifact") {
                  const file = this.db.prepare("SELECT task_id FROM file_checkpoints WHERE checkpoint_id = ?")
                    .get(evidence.artifactId!) as { task_id: string } | undefined;
                  const context = this.db.prepare("SELECT task_id FROM context_revisions WHERE context_revision_id = ?")
                    .get(evidence.artifactId!) as { task_id: string } | undefined;
                  if (file?.task_id !== envelope.taskId && context?.task_id !== envelope.taskId) {
                    invalid = { code: "goal_evidence_invalid", message: "artifact evidence must resolve to this task" };
                  }
                }
                if (!invalid) {
                  newEvidence = {
                    evidenceId: evidence.evidenceId,
                    goalId: record.goalId,
                    taskId: record.taskId,
                    kind: evidence.kind,
                    summary: evidence.summary,
                    outcome: evidence.outcome,
                    ...(evidence.eventSeq !== undefined ? { eventSeq: evidence.eventSeq } : {}),
                    ...(evidence.artifactId !== undefined ? { artifactId: evidence.artifactId } : {}),
                    createdByCommandId: envelope.commandId,
                    createdAt: at,
                  };
                }
              }
            }
            if (!invalid && intent.verification) {
              if (new Set(intent.verification.evidenceIds).size !== intent.verification.evidenceIds.length) {
                invalid = { code: "goal_verification_evidence_invalid", message: "verification evidenceIds must be unique" };
              }
              for (const evidenceId of intent.verification.evidenceIds) {
                if (invalid) break;
                if (newEvidence?.evidenceId === evidenceId) continue;
                const evidence = this.db.prepare("SELECT goal_id FROM goal_evidence WHERE evidence_id = ?")
                  .get(evidenceId) as { goal_id: string } | undefined;
                if (evidence?.goal_id !== record.goalId) {
                  invalid = {
                    code: "goal_verification_evidence_invalid",
                    message: "verification evidence must belong to this goal",
                  };
                }
              }
              if (!invalid) {
                record.verification = {
                  ...record.verification,
                  status: intent.verification.status,
                  evidenceIds: intent.verification.evidenceIds,
                  ...(intent.verification.summary !== undefined ? { summary: intent.verification.summary } : {}),
                  updatedAt: at,
                };
              }
            }
            const previousState = record.state;
            const nextState = intent.state ?? previousState;
            if (!invalid && nextState === "complete" && record.verification.required && record.verification.status !== "verified") {
              invalid = { code: "goal_verification_required", message: "goal requires verified evidence before completion" };
            }
            if (invalid) {
              result = { command: reject(invalid.code, invalid.message), replayed: false, events: [] };
            } else {
              const events: TaskEventEnvelope[] = [];
              if (newEvidence) {
                this.db.prepare(`
                  INSERT INTO goal_evidence(evidence_id, goal_id, task_id, record_json, created_at)
                  VALUES (?, ?, ?, ?, ?)
                `).run(newEvidence.evidenceId, record.goalId, record.taskId, JSON.stringify(newEvidence), at);
                record.evidenceCount += 1;
                events.push(this.appendTaskEventInTransaction(envelope.taskId, {
                  type: "goal-evidence",
                  goalId: record.goalId,
                  evidenceId: newEvidence.evidenceId,
                  kind: newEvidence.kind,
                  outcome: newEvidence.outcome,
                  summary: newEvidence.summary,
                  commandId: envelope.commandId,
                  ts: at,
                }, at));
              }
              if (intent.verification) {
                events.push(this.appendTaskEventInTransaction(envelope.taskId, {
                  type: "goal-verification",
                  goalId: record.goalId,
                  status: intent.verification.status,
                  evidenceIds: intent.verification.evidenceIds,
                  ...(intent.verification.summary !== undefined ? { summary: intent.verification.summary } : {}),
                  commandId: envelope.commandId,
                  ts: at,
                }, at));
              }
              if (intent.budget) record.budget = intent.budget.limits;
              let effectiveState = nextState;
              let effectiveReason = intent.reason;
              let budgetBlocked = false;
              const exhausted = this.exhaustedGoalBudget(record);
              if (effectiveState === "active" && exhausted.length > 0) {
                effectiveState = "blocked";
                effectiveReason = `budget_exhausted:${exhausted.join(",")}`;
                budgetBlocked = true;
              }
              if (effectiveReason !== undefined) record.stateReason = effectiveReason;
              record.state = effectiveState;
              record.updatedAt = at;
              this.db.prepare(`
                UPDATE task_goals SET state = ?, record_json = ?, updated_at = ?
                WHERE goal_id = ? AND task_id = ?
              `).run(record.state, JSON.stringify(record), at, record.goalId, record.taskId);
              if (previousState !== record.state || effectiveReason !== undefined || budgetBlocked) {
                events.push(this.appendTaskEventInTransaction(envelope.taskId, {
                  type: "goal-state",
                  goalId: record.goalId,
                  state: record.state,
                  previousState,
                  ...(effectiveReason !== undefined ? { reason: effectiveReason } : {}),
                  ...(budgetBlocked ? { budgetBlocked: true } : {}),
                  commandId: envelope.commandId,
                  ts: at,
                }, at));
              }
              const detail = this.getTaskGoal(record.goalId);
              if (!detail) throw new Error("updated goal disappeared");
              const command = this.applyControlCommandInTransaction(
                envelope,
                begun.run,
                begun.revisionBefore,
                detail,
                200,
                at,
              );
              result = { command, replayed: false, events };
            }
          }
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  private retainedContextDigests(run: RunRecord): TaskContextRevisionDetail["retained"] {
    // These are semantic snapshot digests, not database-identity digests. A
    // fork gives references/goals deterministic child-owned primary keys, but
    // the immutable content represented by the digest must remain comparable
    // across that ownership boundary.
    const references = (run.referenceIds ?? []).flatMap((referenceId) => {
      const reference = this.getTaskReference(referenceId);
      if (!reference || reference.taskId !== run.id) return [];
      return [{
        type: reference.type,
        ...(reference.label ? { label: reference.label } : {}),
        association: {
          kind: reference.association.kind,
          ...(reference.association.nodeId ? { nodeId: reference.association.nodeId } : {}),
        },
        provenance: reference.provenance,
        snapshot: reference.snapshot,
        deliveryPolicy: reference.deliveryPolicy,
      }];
    }).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
    const goalRows = this.db.prepare(`
      SELECT * FROM task_goals WHERE task_id = ? ORDER BY goal_id
    `).all(run.id) as unknown as TaskGoalRow[];
    const goals = goalRows.map((row) => {
      const goal = this.taskGoalRecord(row);
      const evidenceRows = this.db.prepare(`
        SELECT record_json FROM goal_evidence WHERE goal_id = ? ORDER BY evidence_id
      `).all(goal.goalId) as unknown as JsonRow[];
      const evidence = evidenceRows.map((evidenceRow) => {
        const item = JSON.parse(evidenceRow.record_json) as GoalEvidence;
        const sourceTaskId = this.assertGoalEvidenceRecord(item);
        return {
          kind: item.kind,
          summary: item.summary,
          outcome: item.outcome,
          ...((item.kind === "event" || item.kind === "artifact")
            ? { sourceTaskId }
            : {}),
          ...(item.eventSeq !== undefined ? { eventSeq: item.eventSeq } : {}),
          ...(item.artifactId !== undefined ? { artifactId: item.artifactId } : {}),
        };
      }).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
      return {
        objective: goal.objective,
        state: goal.state,
        budget: goal.budget,
        usage: goal.usage,
        verification: {
          required: goal.verification.required,
          criteria: goal.verification.criteria,
          status: goal.verification.status,
          ...(goal.verification.summary !== undefined ? { summary: goal.verification.summary } : {}),
        },
        evidence,
        ...(goal.stateReason !== undefined ? { stateReason: goal.stateReason } : {}),
      };
    }).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
    return {
      ...(run.instructions?.digest ? { instructionDigest: run.instructions.digest } : {}),
      ...(run.extensions?.digest ? { extensionDigest: run.extensions.digest } : {}),
      ...(run.mcp?.digest ? { mcpDigest: run.mcp.digest } : {}),
      ...(run.plugins?.digest ? { pluginDigest: run.plugins.digest } : {}),
      ...(run.agentProfiles?.digest ? { agentProfileDigest: run.agentProfiles.digest } : {}),
      referenceDigest: sha256(canonicalJson(references)),
      ...(goals.length > 0
        ? { goalDigest: sha256(canonicalJson(goals)) }
        : {}),
    };
  }

  private exhaustedGoalBudget(goal: TaskGoalRecord): string[] {
    const exhausted: string[] = [];
    if (goal.budget.maxTurns !== undefined && goal.usage.turns >= goal.budget.maxTurns) {
      exhausted.push("maxTurns");
    }
    if (
      goal.budget.maxElapsedMs !== undefined
      && goal.usage.elapsedKnown
      && goal.usage.elapsedMs >= goal.budget.maxElapsedMs
    ) exhausted.push("maxElapsedMs");
    if (
      goal.budget.maxInputTokens !== undefined
      && goal.usage.inputTokensKnown
      && goal.usage.inputTokens >= goal.budget.maxInputTokens
    ) exhausted.push("maxInputTokens");
    if (
      goal.budget.maxOutputTokens !== undefined
      && goal.usage.outputTokensKnown
      && goal.usage.outputTokens >= goal.budget.maxOutputTokens
    ) exhausted.push("maxOutputTokens");
    return exhausted;
  }

  private nodeHasFreshReplayTarget(node: RunRecord["graph"]["nodes"][number] | undefined): boolean {
    if (!node || !["classify", "model", "review"].includes(node.type)) return false;
    const config = node.config as {
      runtime?: string;
      provider?: ProviderId;
      model?: string;
      classifierModel?: { provider?: ProviderId; model?: string };
    };
    const target = node.type === "classify"
      ? config.classifierModel
      : config.provider && config.model ? { provider: config.provider, model: config.model } : undefined;
    return config.runtime === "acp" && Boolean(target?.provider && target.model && target.provider !== "kimi-api");
  }

  private hasFreshReplayTarget(run: RunRecord): boolean {
    return run.graph.nodes.some((node) => this.nodeHasFreshReplayTarget(node));
  }

  private contextSource(taskId: string, fromSeq: number, toSeq: number): {
    eventCount: number;
    sha256: string;
    bytes: number;
  } {
    const bounds = this.db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(payload_json)), 0) AS bytes
      FROM run_events WHERE run_id = ? AND seq BETWEEN ? AND ?
    `).get(taskId, fromSeq, toSeq) as { count: number; bytes: number };
    if (bounds.count > 50_000 || bounds.bytes > 32 * 1024 * 1024) {
      throw new Error("context_source_too_large");
    }
    const rows = toSeq < fromSeq
      ? []
      : this.db.prepare(`
          SELECT seq, event_id, turn_id, event_type, payload_json
          FROM run_events WHERE run_id = ? AND seq BETWEEN ? AND ? ORDER BY seq
        `).all(taskId, fromSeq, toSeq) as unknown as Array<{
          seq: number;
          event_id: string;
          turn_id: string;
          event_type: string;
          payload_json: string;
        }>;
    const canonical = canonicalJson(rows.map((row) => ({
      seq: row.seq,
      eventId: row.event_id,
      turnId: row.turn_id,
      type: row.event_type,
      payload: JSON.parse(row.payload_json) as unknown,
    })));
    return { eventCount: rows.length, sha256: sha256(canonical), bytes: Buffer.byteLength(canonical) };
  }

  private verifiedContextChainSource(
    taskId: string,
    revision: TaskContextRevisionDetail,
    headSeq: number,
  ): {
    source: { fromSeq: number; toSeq: number; eventCount: number; sha256: string; bytes: number };
    delta: { fromSeq: number; toSeq: number; eventCount: number; sha256: string; bytes: number };
  } {
    if (
      revision.verification.status !== "structurally_verified"
      || !revision.verification.sourceHashVerified
      || !revision.verification.summaryHashVerified
      || sha256(revision.summary.text) !== revision.summary.sha256
      || revision.source.toSeq > headSeq
    ) throw new Error("context_revision_unverified");
    const fromSeq = revision.source.toSeq + 1;
    const delta = { fromSeq, toSeq: headSeq, ...this.contextSource(taskId, fromSeq, headSeq) };
    return {
      delta,
      source: {
        fromSeq: 1,
        toSeq: headSeq,
        eventCount: revision.source.eventCount + delta.eventCount,
        bytes: revision.summary.bytes + delta.bytes,
        sha256: sha256(canonicalJson({
          protocol: "spaghedag.context-chain",
          version: 1,
          base: {
            contextRevisionId: revision.contextRevisionId,
            source: revision.source,
            summarySha256: revision.summary.sha256,
          },
          delta: {
            fromSeq,
            toSeq: headSeq,
            eventCount: delta.eventCount,
            sha256: delta.sha256,
          },
        })),
      },
    };
  }

  /**
   * Freeze the post-compaction ledger range that a newly-created ACP session
   * must replay. The range ends at a terminal turn boundary, never at a live
   * event head, so admission cannot accidentally absorb concurrent output.
   */
  private contextReplayPlan(
    taskId: string,
    revision: TaskContextRevisionDetail,
    required: boolean,
  ): { required: 0 | 1; fromSeq: number | null; toSeq: number | null; sha256: string | null } {
    if (!required) return { required: 0, fromSeq: null, toSeq: null, sha256: null };
    if (revision.dispatchMode !== "fresh_replay") throw new Error("context_replay_not_applicable");
    const terminal = this.db.prepare(`
      SELECT COALESCE(MAX(end_seq), ?) AS end_seq FROM task_turns
      WHERE task_id = ? AND end_seq IS NOT NULL
        AND status IN ('succeeded', 'failed', 'interrupted') AND end_seq > ?
    `).get(revision.source.toSeq, taskId, revision.source.toSeq) as { end_seq: number };
    const fromSeq = revision.source.toSeq + 1;
    const toSeq = terminal.end_seq;
    const source = this.contextSource(taskId, fromSeq, toSeq);
    if (source.eventCount > 10_000 || source.bytes > 4 * 1024 * 1024) {
      throw new Error("context_replay_delta_too_large");
    }
    return { required: 1, fromSeq, toSeq, sha256: source.sha256 };
  }

  /**
   * Reconstruct a bounded operator-visible delta and verify it against the
   * exact ledger hash frozen during admission. Transcript rows are immutable;
   * any mismatch fails closed before provider dispatch.
   */
  getTaskTurnReplaySeed(turnId: string): TaskTurnReplaySeed | undefined {
    const row = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
      .get(turnId) as TaskTurnRow | undefined;
    if (!row || row.context_replay_required !== 1) return undefined;
    if (
      !row.context_revision_id
      || row.context_replay_from_seq === null
      || row.context_replay_to_seq === null
      || !row.context_replay_sha256
    ) throw new Error("context replay admission record is incomplete");
    const source = this.contextSource(
      row.task_id,
      row.context_replay_from_seq,
      row.context_replay_to_seq,
    );
    if (source.sha256 !== row.context_replay_sha256) {
      throw new Error("context_replay_source_mismatch");
    }
    if (source.eventCount > 10_000 || source.bytes > 4 * 1024 * 1024) {
      throw new Error("context_replay_delta_too_large");
    }
    const turns = this.db.prepare(`
      SELECT turn_id, ordinal, operator_prompt, end_seq FROM task_turns
      WHERE task_id = ? AND end_seq BETWEEN ? AND ?
        AND status IN ('succeeded', 'failed', 'interrupted')
      ORDER BY ordinal
    `).all(row.task_id, row.context_replay_from_seq, row.context_replay_to_seq) as unknown as Array<{
      turn_id: string;
      ordinal: number;
      operator_prompt: string | null;
      end_seq: number;
    }>;
    const blocks = turns.map((turn) => {
      const terminal = this.db.prepare(`
        SELECT payload_json FROM run_events
        WHERE run_id = ? AND turn_id = ? AND event_type = 'turn-end'
        ORDER BY seq DESC LIMIT 1
      `).get(row.task_id, turn.turn_id) as { payload_json: string } | undefined;
      const terminalPayload = terminal ? JSON.parse(terminal.payload_json) as {
        status?: string;
        finalOutput?: string;
        reason?: string;
      } : undefined;
      let prompt = turn.operator_prompt;
      if (prompt === null) {
        const start = this.db.prepare(`
          SELECT payload_json FROM run_events
          WHERE run_id = ? AND turn_id = ? AND event_type = 'agent-turn-start'
          ORDER BY seq LIMIT 1
        `).get(row.task_id, turn.turn_id) as { payload_json: string } | undefined;
        prompt = start
          ? (JSON.parse(start.payload_json) as { prompt?: string }).prompt ?? "[prompt unavailable]"
          : "[prompt unavailable]";
      }
      return [
        `[Completed turn ${turn.ordinal} ${turn.turn_id}]`,
        `[Operator prompt]\n${prompt}`,
        `[Assistant result: ${terminalPayload?.status ?? "unknown"}]\n${terminalPayload?.finalOutput ?? ""}`,
        terminalPayload?.reason ? `[Terminal reason]\n${terminalPayload.reason}` : "",
      ].filter(Boolean).join("\n\n");
    });
    const transcript = blocks.join("\n\n");
    if (Buffer.byteLength(transcript, "utf8") > 4 * 1024 * 1024) {
      throw new Error("context_replay_delta_too_large");
    }
    return {
      contextRevisionId: row.context_revision_id,
      fromSeq: row.context_replay_from_seq,
      toSeq: row.context_replay_to_seq,
      sourceSha256: row.context_replay_sha256,
      transcript,
    };
  }

  private contextRevisionRecord(row: ContextRevisionRow): TaskContextRevisionDetail {
    return JSON.parse(row.record_json) as TaskContextRevisionDetail;
  }

  /** Caller must hold a write transaction. Legacy tasks receive a truthful empty base artifact. */
  private ensureTaskContextInTransaction(run: RunRecord, at: number): TaskContextRow {
    const existing = this.db.prepare("SELECT * FROM task_context WHERE task_id = ?")
      .get(run.id) as TaskContextRow | undefined;
    if (existing) return existing;
    const contextRevisionId = randomUUID();
    const source = this.contextSource(run.id, 1, 0);
    const record: TaskContextRevisionDetail = {
      contextRevisionId,
      taskId: run.id,
      ordinal: 1,
      kind: "initial",
      dispatchMode: "native",
      source: { fromSeq: 1, toSeq: 0, eventCount: source.eventCount, sha256: source.sha256 },
      summary: {
        text: "",
        sha256: sha256(""),
        bytes: 0,
        origin: "operator",
      },
      retained: this.retainedContextDigests(run),
      estimate: { beforeTokens: 0, afterTokens: 0, method: "bytes_div_4" },
      verification: {
        status: "structurally_verified",
        sourceHashVerified: true,
        summaryHashVerified: true,
        semanticStatus: "unverified",
        verifiedAt: at,
      },
      createdAt: at,
    };
    this.db.prepare(`
      INSERT INTO context_revisions(
        context_revision_id, task_id, ordinal, parent_revision_id, kind,
        dispatch_mode, source_from_seq, source_to_seq, source_sha256,
        record_json, created_at
      ) VALUES (?, ?, 1, NULL, 'initial', 'native', 1, 0, ?, ?, ?)
    `).run(contextRevisionId, run.id, source.sha256, JSON.stringify(record), at);
    this.db.prepare(`
      INSERT INTO task_context(task_id, active_revision_id, next_ordinal, updated_at)
      VALUES (?, ?, 2, ?)
    `).run(run.id, contextRevisionId, at);
    return {
      task_id: run.id,
      active_revision_id: contextRevisionId,
      next_ordinal: 2,
      updated_at: at,
    };
  }

  ensureTaskContext(taskId: string, at = Date.now()): TaskContextRevisionDetail | undefined {
    let revision: TaskContextRevisionDetail | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const run = this.getRun(taskId);
      if (run) {
        const context = this.ensureTaskContextInTransaction(run, at);
        const row = this.db.prepare("SELECT * FROM context_revisions WHERE context_revision_id = ?")
          .get(context.active_revision_id) as ContextRevisionRow | undefined;
        if (!row) throw new Error("active context revision disappeared");
        revision = this.contextRevisionRecord(row);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return revision;
  }

  getTaskContextRevision(contextRevisionId: string): TaskContextRevisionDetail | undefined {
    const row = this.db.prepare("SELECT * FROM context_revisions WHERE context_revision_id = ?")
      .get(contextRevisionId) as ContextRevisionRow | undefined;
    return row ? this.contextRevisionRecord(row) : undefined;
  }

  getActiveTaskContext(taskId: string): TaskContextRevisionDetail | undefined {
    const row = this.db.prepare(`
      SELECT cr.* FROM task_context tc
      JOIN context_revisions cr ON cr.context_revision_id = tc.active_revision_id
      WHERE tc.task_id = ?
    `).get(taskId) as ContextRevisionRow | undefined;
    return row ? this.contextRevisionRecord(row) : undefined;
  }

  listTaskContextRevisions(taskId: string): TaskContextRevisionDetail[] {
    const rows = this.db.prepare(`
      SELECT * FROM context_revisions WHERE task_id = ? ORDER BY ordinal LIMIT 1001
    `).all(taskId) as unknown as ContextRevisionRow[];
    if (rows.length > 1000) throw new Error("task context revision export exceeds its durable bound");
    return rows.map((row) => this.contextRevisionRecord(row));
  }

  private unresolvedContextReason(taskId: string): string | undefined {
    const control = this.db.prepare("SELECT * FROM task_control WHERE task_id = ?")
      .get(taskId) as TaskControlRow | undefined;
    if (control?.queue_mode !== "paused") return "compaction_requires_paused_queue";
    if (control.active_turn_id) return "active_turn";
    const operational = (this.db.prepare(`
      SELECT COUNT(*) AS count FROM prompt_queue
      WHERE task_id = ? AND status IN ('queued', 'admitted', 'running')
    `).get(taskId) as { count: number }).count;
    if (operational > 0) return "queued_work";
    const run = this.getRun(taskId);
    if (run?.status === "running") return "legacy_turn_active";
    if (run?.status === "interrupted") return "unresolved_recovery";
    const runtime = this.getTaskRuntime(taskId);
    if (runtime?.recoveryState === "needs_operator" || runtime?.recoveryState === "recoverable") {
      return "unresolved_recovery";
    }
    if (this.pendingApprovalIds(taskId).length > 0) return "unresolved_approvals";
    const effects = this.db.prepare(`
      SELECT COUNT(*) AS count FROM effects
      WHERE task_id = ? AND state IN ('prepared', 'in_flight', 'uncertain', 'needs_operator')
    `).get(taskId) as { count: number };
    if (effects.count > 0) return "unresolved_effects";
    return undefined;
  }

  getTaskContextView(taskId: string): TaskContextView | undefined {
    const run = this.getRun(taskId);
    if (!run) return undefined;
    const active = this.ensureTaskContext(taskId);
    if (!active) return undefined;
    const rows = this.db.prepare(`
      SELECT * FROM context_revisions WHERE task_id = ? ORDER BY ordinal DESC LIMIT 50
    `).all(taskId) as unknown as ContextRevisionRow[];
    const reason = this.unresolvedContextReason(taskId);
    const headSeq = this.currentEventSeq(taskId);
    return {
      protocol: "spaghedag.task-context",
      version: 1,
      taskId,
      taskRevision: Number.isSafeInteger(run.revision) ? run.revision ?? 0 : 0,
      activeContextRevisionId: active.contextRevisionId,
      revisions: rows.map((row) => {
        const detail = this.contextRevisionRecord(row);
        const { text: _text, ...summary } = detail.summary;
        return { ...detail, summary, active: detail.contextRevisionId === active.contextRevisionId };
      }),
      eligibility: {
        canCompact: reason === undefined,
        ...(reason ? { reason } : {}),
        headSeq,
        requiredQueueMode: "paused",
      },
      capabilities: {
        manualCompaction: this.hasFreshReplayTarget(run),
        automaticCompaction: false,
        deletesTranscript: false,
        providerContextReduction: this.hasFreshReplayTarget(run) ? "fresh_session_replay" : "unsupported",
        combinedRewind: false,
      },
      updatedAt: Math.max(active.createdAt, run.updatedAt ?? run.startedAt),
    };
  }

  private summaryProvenance(
    taskId: string,
    eventSeq: number,
    summary: string,
  ): Pick<TaskContextRevisionDetail["summary"], "origin" | "provider" | "model" | "effort" | "eventSeq"> {
    const event = this.getTaskEvent(taskId, eventSeq);
    if (!event) throw new Error("summary_source_invalid");
    const payload = event.payload as WsEvent;
    const text = payload.type === "text"
      ? payload.delta
      : payload.type === "agent-turn-end"
        ? payload.output
        : payload.type === "run-end" || payload.type === "turn-end"
          ? payload.finalOutput
          : undefined;
    if (text === undefined || text !== summary) throw new Error("summary_source_invalid");
    const nodeId = "nodeId" in payload && typeof payload.nodeId === "string" ? payload.nodeId : undefined;
    const start = nodeId
      ? this.listTaskEvents(taskId, 0)
          .filter((candidate) => candidate.seq <= eventSeq && candidate.turnId === event.turnId
            && candidate.payload.type === "node-start"
            && candidate.payload.nodeId === nodeId)
          .at(-1)?.payload as Extract<WsEvent, { type: "node-start" }> | undefined
      : undefined;
    const turn = this.db.prepare(`
      SELECT provider, model, effort FROM task_turns WHERE turn_id = ? AND task_id = ?
    `).get(event.turnId, taskId) as Pick<TaskTurnRow, "provider" | "model" | "effort"> | undefined;
    return {
      origin: "task_event",
      ...(start?.provider ?? turn?.provider ? { provider: (start?.provider ?? turn!.provider)! } : {}),
      ...(start?.model ?? turn?.model ? { model: (start?.model ?? turn!.model)! } : {}),
      ...(start?.effort ?? turn?.effort ? { effort: (start?.effort ?? turn!.effort)! } : {}),
      eventSeq,
    };
  }

  compactContextCommand(
    envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "context.compact" }> },
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const reject = (code: string, message: string): TaskCommandRecord =>
          this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: 409,
            error: { code, message },
          }, at);
        const context = this.ensureTaskContextInTransaction(begun.run, at);
        const intent = envelope.intent;
        const duplicate = this.db.prepare("SELECT task_id FROM context_revisions WHERE context_revision_id = ?")
          .get(intent.contextRevisionId) as { task_id: string } | undefined;
        const quiescence = this.unresolvedContextReason(envelope.taskId);
        const headSeq = this.currentEventSeq(envelope.taskId);
        if (!this.hasFreshReplayTarget(begun.run)) {
          result = { command: reject("context_replay_unsupported", "task graph has no controlled ACP target for fresh context replay"), replayed: false, events: [] };
        } else if (duplicate) {
          result = { command: reject("context_revision_id_conflict", "contextRevisionId already exists"), replayed: false, events: [] };
        } else if (context.active_revision_id !== intent.baseContextRevisionId) {
          result = { command: reject("context_revision_conflict", "base context revision is no longer active"), replayed: false, events: [] };
        } else if (headSeq !== intent.expectedHeadSeq) {
          result = { command: reject("event_head_conflict", `expected event head ${intent.expectedHeadSeq}, current head is ${headSeq}`), replayed: false, events: [] };
        } else if (quiescence) {
          const code = quiescence === "compaction_requires_paused_queue"
            ? quiescence
            : quiescence.startsWith("unresolved_") ? quiescence : "compaction_not_quiescent";
          result = { command: reject(code, `context is not quiescent: ${quiescence}`), replayed: false, events: [] };
        } else {
          let provenance: ReturnType<DurableStore["summaryProvenance"]> = { origin: "operator" };
          if (intent.summarySourceEventSeq !== undefined) {
            try {
              provenance = this.summaryProvenance(envelope.taskId, intent.summarySourceEventSeq, intent.summary);
            } catch {
              result = { command: reject("summary_source_invalid", "summary source event is absent, unsupported, or does not exactly match summary bytes"), replayed: false, events: [] };
              this.db.exec("COMMIT");
              this.publishTaskEvents([]);
              return result;
            }
          }
          const baseRevision = this.getTaskContextRevision(context.active_revision_id);
          if (!baseRevision) throw new Error("active context revision disappeared during compaction");
          let source: ReturnType<DurableStore["verifiedContextChainSource"]>["source"];
          try {
            source = this.verifiedContextChainSource(envelope.taskId, baseRevision, headSeq).source;
          } catch (error) {
            if (error instanceof Error && error.message === "context_source_too_large") {
              result = { command: reject("context_source_too_large", "post-revision context delta exceeds the bounded compaction inventory limit"), replayed: false, events: [] };
              this.db.exec("COMMIT");
              this.publishTaskEvents([]);
              return result;
            }
            if (error instanceof Error && error.message === "context_revision_unverified") {
              result = { command: reject("context_revision_unverified", "active context revision failed structural verification"), replayed: false, events: [] };
              this.db.exec("COMMIT");
              this.publishTaskEvents([]);
              return result;
            }
            throw error;
          }
          const bytes = Buffer.byteLength(intent.summary, "utf8");
          const record: TaskContextRevisionDetail = {
            contextRevisionId: intent.contextRevisionId,
            taskId: envelope.taskId,
            ordinal: context.next_ordinal,
            parentContextRevisionId: context.active_revision_id,
            kind: "manual_compaction",
            dispatchMode: "fresh_replay",
            source: { fromSeq: 1, toSeq: headSeq, eventCount: source.eventCount, sha256: source.sha256 },
            summary: {
              text: intent.summary,
              sha256: sha256(intent.summary),
              bytes,
              ...provenance,
            },
            retained: this.retainedContextDigests(begun.run),
            estimate: {
              beforeTokens: Math.ceil(source.bytes / 4),
              afterTokens: Math.ceil(bytes / 4),
              method: "bytes_div_4",
            },
            verification: {
              status: "structurally_verified",
              sourceHashVerified: true,
              summaryHashVerified: true,
              semanticStatus: "unverified",
              verifiedAt: at,
            },
            createdByCommandId: envelope.commandId,
            createdAt: at,
          };
          this.db.prepare(`
            INSERT INTO context_revisions(
              context_revision_id, task_id, ordinal, parent_revision_id, kind,
              dispatch_mode, source_from_seq, source_to_seq, source_sha256,
              record_json, created_at
            ) VALUES (?, ?, ?, ?, 'manual_compaction', 'fresh_replay', 1, ?, ?, ?, ?)
          `).run(
            record.contextRevisionId,
            record.taskId,
            record.ordinal,
            intent.baseContextRevisionId,
            headSeq,
            source.sha256,
            JSON.stringify(record),
            at,
          );
          this.db.prepare(`
            UPDATE task_context SET active_revision_id = ?, next_ordinal = ?, updated_at = ?
            WHERE task_id = ? AND active_revision_id = ?
          `).run(record.contextRevisionId, record.ordinal + 1, at, envelope.taskId, intent.baseContextRevisionId);
          const compacted = this.appendTaskEventInTransaction(envelope.taskId, {
            type: "context-revision",
            contextRevisionId: record.contextRevisionId,
            parentContextRevisionId: record.parentContextRevisionId,
            action: "compacted",
            kind: record.kind,
            sourceFromSeq: 1,
            sourceToSeq: headSeq,
            sourceSha256: source.sha256,
            commandId: envelope.commandId,
            ts: at,
          }, at);
          const activated = this.appendTaskEventInTransaction(envelope.taskId, {
            type: "context-revision",
            contextRevisionId: record.contextRevisionId,
            parentContextRevisionId: record.parentContextRevisionId,
            action: "activated",
            kind: record.kind,
            sourceFromSeq: 1,
            sourceToSeq: headSeq,
            sourceSha256: source.sha256,
            commandId: envelope.commandId,
            ts: at,
          }, at);
          const command = this.applyControlCommandInTransaction(
            envelope,
            begun.run,
            begun.revisionBefore,
            record,
            201,
            at,
          );
          result = { command, replayed: false, events: [compacted, activated] };
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  private taskConfigDigest(run: RunRecord): string {
    return sha256(canonicalJson({ graphId: run.graphId, graph: run.graph }));
  }

  private latestTerminalTurnRow(taskId: string): TaskTurnRow | undefined {
    return this.db.prepare(`
      SELECT * FROM task_turns WHERE task_id = ?
        AND status IN ('succeeded', 'failed', 'interrupted') AND end_seq IS NOT NULL
      ORDER BY ordinal DESC LIMIT 1
    `).get(taskId) as TaskTurnRow | undefined;
  }

  private forkContextSnapshot(
    taskId: string,
    headSeq: number,
  ): Pick<TaskForkPreparationSnapshot, "contextSummary" | "contextSource" | "retained" | "configDigest"> {
    const run = this.getRun(taskId);
    if (!run) throw new Error("task_not_found");
    const active = this.ensureTaskContextInTransaction(run, Date.now());
    const revision = this.getTaskContextRevision(active.active_revision_id);
    if (!revision) throw new Error("active context revision disappeared");
    // Never re-materialize the full ledger once a verified active revision
    // already owns its prefix. That would make “compact, then fork” an
    // impossible recovery path for long histories. The fork source is a
    // deterministic parent-summary chain plus only the bounded ledger delta.
    let chain: ReturnType<DurableStore["verifiedContextChainSource"]>;
    try {
      chain = this.verifiedContextChainSource(taskId, revision, headSeq);
    } catch (error) {
      if (error instanceof Error && error.message === "context_revision_unverified") {
        throw new Error("fork_context_revision_unverified");
      }
      throw error;
    }
    const { source, delta } = chain;
    const afterSeq = delta.fromSeq;
    const turns = this.db.prepare(`
      SELECT turn_id, ordinal, operator_prompt, status, end_seq FROM task_turns
      WHERE task_id = ? AND end_seq BETWEEN ? AND ?
        AND status IN ('succeeded', 'failed', 'interrupted')
      ORDER BY ordinal
    `).all(taskId, afterSeq, headSeq) as unknown as Array<{
      turn_id: string;
      ordinal: number;
      operator_prompt: string | null;
      status: string;
      end_seq: number;
    }>;
    const projection = turns.map((turn) => {
      const terminal = this.db.prepare(`
        SELECT payload_json FROM run_events
        WHERE run_id = ? AND turn_id = ? AND event_type = 'turn-end'
        ORDER BY seq DESC LIMIT 1
      `).get(taskId, turn.turn_id) as { payload_json: string } | undefined;
      const payload = terminal
        ? JSON.parse(terminal.payload_json) as { finalOutput?: string; reason?: string }
        : undefined;
      return [
        `[Parent completed turn ${turn.ordinal} ${turn.turn_id}]`,
        `[Operator prompt]\n${turn.operator_prompt ?? "[prompt unavailable]"}`,
        `[Assistant result: ${turn.status}]\n${payload?.finalOutput ?? ""}`,
        payload?.reason ? `[Terminal reason]\n${payload.reason}` : "",
      ].filter(Boolean).join("\n\n");
    }).join("\n\n");
    const contextSummary = [
      `[Forked immutable context from task ${taskId} through ledger event ${headSeq}; context-chain sha256 ${source.sha256}.]`,
      `[Verified active source 1-${revision.source.toSeq}; sha256 ${revision.source.sha256}. Bounded delta ${afterSeq}-${headSeq}; sha256 ${delta.sha256}.]`,
      revision.summary.text
        ? `[Active parent context revision ${revision.contextRevisionId} through event ${revision.source.toSeq}]\n${revision.summary.text}`
        : "",
      projection,
    ].filter(Boolean).join("\n\n");
    if (Buffer.byteLength(contextSummary, "utf8") > 500_000) {
      throw new Error("fork_context_too_large");
    }
    return {
      contextSummary,
      contextSource: source,
      retained: this.retainedContextDigests(run),
      configDigest: this.taskConfigDigest(run),
    };
  }

  private forkPreparationRecord(row: TaskForkPreparationRow): TaskForkPreparationSnapshot {
    return JSON.parse(row.record_json) as TaskForkPreparationSnapshot;
  }

  getTaskLineageView(
    taskId: string,
    workspace?: { eligible: boolean; reason?: string },
  ): TaskLineageView | undefined {
    const run = this.getRun(taskId);
    if (!run) return undefined;
    const context = this.ensureTaskContext(taskId);
    if (!context) return undefined;
    const parentRow = this.db.prepare("SELECT record_json FROM task_lineage WHERE child_task_id = ?")
      .get(taskId) as JsonRow | undefined;
    const childRows = this.db.prepare(`
      SELECT record_json FROM task_lineage WHERE parent_task_id = ?
      ORDER BY created_at, child_task_id LIMIT 101
    `).all(taskId) as unknown as JsonRow[];
    if (childRows.length > 100) throw new Error("task fork history exceeds its durable bound");
    const parent = parentRow ? JSON.parse(parentRow.record_json) as TaskForkLineageEntry : undefined;
    const children = childRows.map((row) => JSON.parse(row.record_json) as TaskForkLineageEntry);
    const boundary = this.latestTerminalTurnRow(taskId);
    const headSeq = this.currentEventSeq(taskId);
    const stateReason = this.unresolvedContextReason(taskId);
    const reason = workspace?.eligible === false
      ? workspace.reason ?? "fork_workspace_ineligible"
      : stateReason ?? (!boundary ? "fork_requires_completed_turn" : undefined);
    const retained = this.retainedContextDigests(run);
    return {
      protocol: "spaghedag.task-lineage",
      version: 1,
      taskId,
      taskRevision: Number.isSafeInteger(run.revision) ? run.revision ?? 0 : 0,
      headSeq,
      ...(parent ? { parent } : {}),
      children,
      ...(parent ? {
        workspace: {
          isolation: parent.isolation,
          projectId: parent.childProjectId,
          path: parent.worktree.path,
          headOid: parent.worktree.headOid,
          branch: null,
        },
        contextRevisionId: parent.contextRevisionId,
        goalInheritance: parent.goalInheritance,
        inheritedGoalIds: parent.inheritedGoalIds,
        createdAt: parent.createdAt,
      } : { inheritedGoalIds: [] }),
      frozen: {
        configDigest: this.taskConfigDigest(run),
        ...(retained.instructionDigest ? { instructionDigest: retained.instructionDigest } : {}),
        ...(retained.extensionDigest ? { extensionDigest: retained.extensionDigest } : {}),
        ...(retained.mcpDigest ? { mcpDigest: retained.mcpDigest } : {}),
        ...(retained.pluginDigest ? { pluginDigest: retained.pluginDigest } : {}),
        ...(retained.agentProfileDigest ? { agentProfileDigest: retained.agentProfileDigest } : {}),
        referenceDigest: retained.referenceDigest,
        contextRevisionId: context.contextRevisionId,
      },
      ...(boundary ? {
        eligibleBoundary: {
          baseTurnId: boundary.turn_id,
          baseEventSeq: boundary.end_seq!,
          headSeq,
        },
      } : {}),
      eligibility: { canFork: reason === undefined, ...(reason ? { reason } : {}) },
      capabilities: {
        isolatedGitWorktree: Boolean(run.projectId && workspace?.eligible !== false),
        sharedWritable: false,
      },
    };
  }

  prepareTaskForkCommand(input: PrepareTaskForkInput): {
    command: TaskCommandRecord;
    replayed: boolean;
    preparation?: TaskForkPreparation;
  } {
    const at = input.at ?? Date.now();
    const envelope = input.envelope;
    let result: { command: TaskCommandRecord; replayed: boolean; preparation?: TaskForkPreparation };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        const row = begun.command.status === "pending"
          ? this.db.prepare("SELECT * FROM task_fork_preparations WHERE command_id = ?")
              .get(envelope.commandId) as TaskForkPreparationRow | undefined
          : undefined;
        result = {
          command: begun.command,
          replayed: begun.replayed,
          ...(row ? { preparation: this.forkPreparationRecord(row) } : {}),
        };
      } else {
        const reject = (code: string, message: string): TaskCommandRecord =>
          this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: 409,
            error: { code, message },
          }, at);
        const control = this.ensureTaskControlInTransaction(envelope.taskId, at);
        const boundary = this.latestTerminalTurnRow(envelope.taskId);
        const headSeq = this.currentEventSeq(envelope.taskId);
        const quiescence = this.unresolvedContextReason(envelope.taskId);
        const childExists = this.db.prepare(`
          SELECT 1 FROM runs WHERE id = ? UNION ALL
          SELECT 1 FROM task_lineage WHERE child_task_id = ? UNION ALL
          SELECT 1 FROM task_fork_preparations WHERE child_task_id = ? LIMIT 1
        `).get(envelope.intent.childTaskId, envelope.intent.childTaskId, envelope.intent.childTaskId);
        const projectBusy = this.db.prepare("SELECT 1 FROM project_mutation_leases WHERE project_id = ?")
          .get(input.workspace.projectId);
        if (envelope.intent.isolation && envelope.intent.isolation !== "isolated_git_worktree") {
          result = { command: reject("fork_isolation_unsupported", "only isolated_git_worktree is supported"), replayed: false };
        } else if (input.workspace.childProjectId !== `fork-${envelope.intent.childTaskId.replace(/[^a-zA-Z0-9._-]/g, "_")}`) {
          result = { command: reject("fork_identity_invalid", "child project identity is not deterministic"), replayed: false };
        } else if (childExists) {
          result = { command: reject("child_task_id_conflict", "child task or fork identity already exists"), replayed: false };
        } else if (projectBusy) {
          result = { command: reject("project_mutation_busy", "trusted project has another active mutation"), replayed: false };
        } else if (!boundary || boundary.turn_id !== envelope.intent.baseTurnId) {
          result = { command: reject("fork_boundary_conflict", "baseTurnId is not the latest completed turn boundary"), replayed: false };
        } else if (headSeq !== envelope.intent.expectedHeadSeq) {
          result = { command: reject("event_head_conflict", `expected event head ${envelope.intent.expectedHeadSeq}, current head is ${headSeq}`), replayed: false };
        } else if (quiescence || control.queue_mode !== "paused") {
          result = { command: reject("fork_not_quiescent", `fork is not quiescent: ${quiescence ?? "queue_not_paused"}`), replayed: false };
        } else {
          let snapshot: ReturnType<DurableStore["forkContextSnapshot"]>;
          try {
            snapshot = this.forkContextSnapshot(envelope.taskId, headSeq);
          } catch (error) {
            if (error instanceof Error && ["fork_context_too_large", "context_source_too_large"].includes(error.message)) {
              result = { command: reject(error.message, "fork context exceeds its fail-closed bound; compact first"), replayed: false };
              this.db.exec("COMMIT");
              return result;
            }
            throw error;
          }
          const preparation: TaskForkPreparationSnapshot = {
            commandId: envelope.commandId,
            parentTaskId: envelope.taskId,
            childTaskId: envelope.intent.childTaskId,
            childProjectId: input.workspace.childProjectId,
            projectId: input.workspace.projectId,
            sourceRoot: input.workspace.sourceRoot,
            worktreePath: input.workspace.worktreePath,
            childRoot: input.workspace.childRoot,
            headOid: input.workspace.headOid,
            baseTurnId: envelope.intent.baseTurnId,
            baseEventSeq: boundary.end_seq!,
            expectedHeadSeq: headSeq,
            state: "prepared",
            contextSummary: snapshot.contextSummary,
            contextSource: snapshot.contextSource,
            retained: snapshot.retained,
            configDigest: snapshot.configDigest,
            createdAt: at,
            updatedAt: at,
          };
          this.db.prepare(`
            INSERT INTO task_fork_preparations(
              command_id, parent_task_id, child_task_id, child_project_id,
              project_id, source_root, worktree_path, child_root, head_oid,
              base_turn_id, base_event_seq, expected_head_seq, state,
              record_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?)
          `).run(
            preparation.commandId, preparation.parentTaskId, preparation.childTaskId,
            preparation.childProjectId, preparation.projectId, preparation.sourceRoot,
            preparation.worktreePath, preparation.childRoot, preparation.headOid,
            preparation.baseTurnId, preparation.baseEventSeq, preparation.expectedHeadSeq,
            JSON.stringify(preparation), at, at,
          );
          this.db.prepare(`
            INSERT INTO project_mutation_leases(
              project_id, task_id, command_id, effect_id, state, acquired_at, updated_at
            ) VALUES (?, ?, ?, ?, 'prepared', ?, ?)
          `).run(preparation.projectId, envelope.taskId, envelope.commandId, `fork:${envelope.commandId}`, at, at);
          result = { command: this.getCommand(envelope.commandId)!, replayed: false, preparation };
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  /**
   * Record a deterministic fork preflight rejection before any external Git
   * effect is prepared. This keeps malformed workspace state on the same
   * command-v1 idempotency boundary as database-level fork rejections.
   */
  rejectTaskForkCommand(
    envelope: TaskCommandEnvelope & { intent: Extract<TaskCommandEnvelope["intent"], { type: "task.fork" }> },
    code: string,
    message: string,
    httpStatus = 409,
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const command = this.settleControlCommandInTransaction(envelope.commandId, {
          status: "rejected",
          revisionBefore: begun.revisionBefore,
          revisionAfter: begun.revisionBefore,
          httpStatus,
          error: { code, message },
        }, at);
        result = { command, replayed: false, events: [] };
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  markTaskForkUncertain(commandId: string, reason: string, at = Date.now()): TaskCommandRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM task_fork_preparations WHERE command_id = ?")
        .get(commandId) as TaskForkPreparationRow | undefined;
      const command = this.getCommand(commandId);
      if (!row || !command || command.status !== "pending") throw new Error("fork preparation is not pending");
      const record = { ...this.forkPreparationRecord(row), state: "uncertain" as const, updatedAt: at };
      this.db.prepare(`
        UPDATE task_fork_preparations SET state = 'uncertain', record_json = ?, updated_at = ?
        WHERE command_id = ?
      `).run(JSON.stringify({ ...record, failureReason: reason }), at, commandId);
      this.db.prepare(`
        UPDATE project_mutation_leases SET state = 'uncertain', updated_at = ? WHERE command_id = ?
      `).run(at, commandId);
      this.db.exec("COMMIT");
      return command;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  completeTaskForkCommand(commandId: string, at = Date.now()): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const command = this.getCommand(commandId);
      const prepRow = this.db.prepare("SELECT * FROM task_fork_preparations WHERE command_id = ?")
        .get(commandId) as TaskForkPreparationRow | undefined;
      if (!command || command.intent.type !== "task.fork" || !prepRow) throw new Error("fork preparation not found");
      if (command.status === "applied") {
        this.db.exec("COMMIT");
        return { command, replayed: true, events: [] };
      }
      if (command.status !== "pending") throw new Error("fork command is not pending");
      const prep = this.forkPreparationRecord(prepRow);
      const parent = this.getRun(prep.parentTaskId);
      if (!parent) throw new Error("fork parent disappeared");
      const parentRevision = Number.isSafeInteger(parent.revision) ? parent.revision ?? 0 : 0;
      const boundary = this.latestTerminalTurnRow(parent.id);
      if (
        parentRevision !== command.expectedRevision
        || this.currentEventSeq(parent.id) !== prep.expectedHeadSeq
        || boundary?.turn_id !== prep.baseTurnId
        || boundary.end_seq !== prep.baseEventSeq
        || this.unresolvedContextReason(parent.id) !== undefined
      ) throw new Error("fork_parent_changed_after_prepare");
      if (this.getRun(prep.childTaskId) || this.getProject(prep.childProjectId)) {
        throw new Error("fork_child_identity_conflict");
      }

      const childReferenceIds: string[] = [];
      for (const referenceId of parent.referenceIds ?? []) {
        const reference = this.getTaskReference(referenceId);
        if (!reference || reference.taskId !== parent.id) continue;
        const id = deterministicUuid("fork-reference", commandId, reference.id);
        const clone: TaskReferenceRecord = {
          ...structuredClone(reference),
          id,
          taskId: prep.childTaskId,
          association: {
            ...structuredClone(reference.association),
            associationId: deterministicUuid("fork-reference-association", commandId, reference.id),
            commandId,
          },
        };
        this.db.prepare(`
          INSERT INTO task_references(
            reference_id, task_id, association_id, command_id, node_id,
            reference_type, record_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          clone.id, clone.taskId, clone.association.associationId, commandId,
          clone.association.nodeId ?? null, clone.type, JSON.stringify(clone), clone.snapshot.capturedAt,
        );
        childReferenceIds.push(id);
      }

      const goalRows = command.intent.goalInheritance === "none"
        ? []
        : this.db.prepare(`
            SELECT * FROM task_goals WHERE task_id = ?
              ${command.intent.goalInheritance === "active" ? "AND state = 'active'" : ""}
            ORDER BY created_at, goal_id
          `).all(parent.id) as unknown as TaskGoalRow[];
      const inheritedGoalIds: string[] = [];
      for (const sourceRow of goalRows) {
        const sourceGoal = this.taskGoalRecord(sourceRow);
        const goalId = deterministicUuid("fork-goal", commandId, sourceGoal.goalId);
        const evidenceRows = this.db.prepare(`
          SELECT record_json FROM goal_evidence WHERE goal_id = ? ORDER BY created_at, evidence_id
        `).all(sourceGoal.goalId) as unknown as JsonRow[];
        const evidenceIdMap = new Map<string, string>();
        for (const evidenceRow of evidenceRows) {
          const evidence = JSON.parse(evidenceRow.record_json) as GoalEvidence;
          evidenceIdMap.set(evidence.evidenceId, deterministicUuid("fork-goal-evidence", commandId, evidence.evidenceId));
        }
        const clonedGoal: TaskGoalRecord = {
          ...structuredClone(sourceGoal),
          goalId,
          taskId: prep.childTaskId,
          verification: {
            ...structuredClone(sourceGoal.verification),
            evidenceIds: sourceGoal.verification.evidenceIds.flatMap((id) => {
              const mapped = evidenceIdMap.get(id);
              return mapped ? [mapped] : [];
            }),
          },
          createdByCommandId: commandId,
          updatedAt: at,
        };
        this.db.prepare(`
          INSERT INTO task_goals(goal_id, task_id, state, record_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(goalId, prep.childTaskId, clonedGoal.state, JSON.stringify(clonedGoal), clonedGoal.createdAt, at);
        for (const evidenceRow of evidenceRows) {
          const evidence = JSON.parse(evidenceRow.record_json) as GoalEvidence;
          const sourceTaskId = this.assertGoalEvidenceRecord(evidence);
          const clonedEvidence: GoalEvidence = {
            ...structuredClone(evidence),
            evidenceId: evidenceIdMap.get(evidence.evidenceId)!,
            goalId,
            taskId: prep.childTaskId,
            ...((evidence.kind === "event" || evidence.kind === "artifact")
              ? { sourceTaskId }
              : { sourceTaskId: undefined }),
            createdByCommandId: commandId,
          };
          this.db.prepare(`
            INSERT INTO goal_evidence(evidence_id, goal_id, task_id, record_json, created_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(clonedEvidence.evidenceId, goalId, prep.childTaskId, JSON.stringify(clonedEvidence), clonedEvidence.createdAt);
        }
        inheritedGoalIds.push(goalId);
      }

      const childExtensions = parent.extensions
        ? { ...structuredClone(parent.extensions), taskId: prep.childTaskId }
        : undefined;
      const childMcp = parent.mcp
        ? { ...structuredClone(parent.mcp), taskId: prep.childTaskId, frozen: true as const }
        : undefined;
      const childPlugins = parent.plugins
        ? {
            ...structuredClone(parent.plugins),
            taskId: prep.childTaskId,
            frozen: true as const,
            hooks: { ...structuredClone(parent.plugins.hooks), taskId: prep.childTaskId },
          }
        : undefined;
      const childAgentProfiles = parent.agentProfiles
        ? { ...structuredClone(parent.agentProfiles), taskId: prep.childTaskId, frozen: true as const }
        : undefined;
      const childRetained = this.retainedContextDigests({
        ...parent,
        id: prep.childTaskId,
        referenceIds: childReferenceIds,
        ...(childExtensions ? { extensions: childExtensions } : { extensions: undefined }),
        ...(childMcp ? { mcp: childMcp } : { mcp: undefined }),
        ...(childPlugins ? { plugins: childPlugins } : { plugins: undefined }),
        ...(childAgentProfiles ? { agentProfiles: childAgentProfiles } : { agentProfiles: undefined }),
      });
      const contextRevisionId = deterministicUuid("fork-context", commandId, prep.childTaskId);
      const summaryBytes = Buffer.byteLength(prep.contextSummary, "utf8");
      const emptyChildSourceSha256 = sha256(canonicalJson([]));
      const contextRecord: TaskContextRevisionDetail = {
        contextRevisionId,
        taskId: prep.childTaskId,
        ordinal: 1,
        kind: "fork",
        dispatchMode: "fresh_replay",
        // The parent ledger uses a different sequence coordinate. Its exact
        // cutoff/hash lives in the immutable summary + lineage; the child's
        // own replay delta therefore begins at its local origin (1..0).
        source: { fromSeq: 1, toSeq: 0, eventCount: 0, sha256: emptyChildSourceSha256 },
        summary: {
          text: prep.contextSummary,
          sha256: sha256(prep.contextSummary),
          bytes: summaryBytes,
          origin: "task_event",
        },
        retained: childRetained,
        estimate: {
          beforeTokens: Math.ceil(prep.contextSource.bytes / 4),
          afterTokens: Math.ceil(summaryBytes / 4),
          method: "bytes_div_4",
        },
        verification: {
          status: "structurally_verified",
          sourceHashVerified: true,
          summaryHashVerified: true,
          semanticStatus: "unverified",
          verifiedAt: at,
        },
        createdByCommandId: commandId,
        createdAt: at,
      };
      const parentProject = this.getProject(prep.projectId);
      if (!parentProject) throw new Error("fork parent project disappeared");
      const childProject: ProjectRecord = {
        id: prep.childProjectId,
        name: `${parentProject.name} · fork`,
        root: prep.childRoot,
        trust: "trusted",
        trustedAt: at,
        ...(parentProject.defaultGraphId ? { defaultGraphId: parentProject.defaultGraphId } : {}),
        isolation: "git-worktree",
        repositoryRoot: prep.worktreePath,
        color: parentProject.color,
        pinned: false,
        archived: false,
        createdAt: at,
        updatedAt: at,
        lastOpenedAt: at,
      };
      this.saveProject(childProject);
      const child: RunRecord = {
        ...structuredClone(parent),
        id: prep.childTaskId,
        projectId: prep.childProjectId,
        cwd: prep.childRoot,
        learningProjectKey: parent.learningProjectKey ?? parent.cwd,
        title: `${parent.title ?? "Task"} · fork`,
        revision: 0,
        createdByCommandId: commandId,
        referenceIds: childReferenceIds,
        ...(childExtensions ? { extensions: childExtensions } : {}),
        ...(childMcp ? { mcp: childMcp } : {}),
        ...(childPlugins ? { plugins: childPlugins } : {}),
        ...(childAgentProfiles
          ? { agentProfiles: childAgentProfiles, agentProfileDigest: childAgentProfiles.digest }
          : { agentProfiles: undefined, agentProfileDigest: undefined }),
        extensionInvocations: structuredClone(parent.extensionInvocations ?? []),
        activeExtensionInvocationIds: [],
        graphExtensionInvocationIds: {},
        status: "stopped",
        events: [],
        finalOutput: "",
        totalUsage: { inputTokens: 0, outputTokens: 0 },
        startedAt: at,
        updatedAt: at,
        endedAt: at,
        error: undefined,
        automation: undefined,
      };
      this.saveRun(child);
      this.db.prepare(`
        INSERT INTO task_control(
          task_id, queue_mode, next_queue_ordinal, next_turn_ordinal,
          active_turn_id, blocked_reason, updated_at
        ) VALUES (?, 'running', 1, 1, NULL, NULL, ?)
      `).run(child.id, at);
      this.db.prepare(`
        INSERT INTO context_revisions(
          context_revision_id, task_id, ordinal, parent_revision_id, kind,
          dispatch_mode, source_from_seq, source_to_seq, source_sha256,
          record_json, created_at
        ) VALUES (?, ?, 1, NULL, 'fork', 'fresh_replay', ?, ?, ?, ?, ?)
      `).run(
        contextRevisionId, child.id, contextRecord.source.fromSeq, contextRecord.source.toSeq,
        contextRecord.source.sha256, JSON.stringify(contextRecord), at,
      );
      this.db.prepare(`
        INSERT INTO task_context(task_id, active_revision_id, next_ordinal, updated_at)
        VALUES (?, ?, 2, ?)
      `).run(child.id, contextRevisionId, at);

      const lineage: TaskForkLineageEntry = {
        parentTaskId: parent.id,
        childTaskId: child.id,
        childProjectId: childProject.id,
        baseTurnId: prep.baseTurnId,
        baseEventSeq: prep.baseEventSeq,
        commandId,
        isolation: "isolated_git_worktree",
        worktree: { path: prep.worktreePath, headOid: prep.headOid, branch: null },
        contextRevisionId,
        goalInheritance: command.intent.goalInheritance,
        inheritedGoalIds,
        configDigest: prep.configDigest,
        ...(prep.retained.instructionDigest ? { instructionDigest: prep.retained.instructionDigest } : {}),
        ...(prep.retained.extensionDigest ? { extensionDigest: prep.retained.extensionDigest } : {}),
        ...(prep.retained.mcpDigest ? { mcpDigest: prep.retained.mcpDigest } : {}),
        ...(prep.retained.pluginDigest ? { pluginDigest: prep.retained.pluginDigest } : {}),
        ...(prep.retained.agentProfileDigest ? { agentProfileDigest: prep.retained.agentProfileDigest } : {}),
        referenceDigest: prep.retained.referenceDigest,
        createdAt: at,
      };
      this.db.prepare(`
        INSERT INTO task_lineage(
          child_task_id, parent_task_id, base_turn_id, base_event_seq,
          command_id, record_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(child.id, parent.id, prep.baseTurnId, prep.baseEventSeq, commandId, JSON.stringify(lineage), at);

      const parentEvent = this.appendTaskEventInTransaction(parent.id, {
        type: "task-fork", action: "created", parentTaskId: parent.id, childTaskId: child.id,
        baseTurnId: prep.baseTurnId, baseEventSeq: prep.baseEventSeq,
        isolation: "isolated_git_worktree", contextRevisionId,
        goalInheritance: command.intent.goalInheritance, commandId, ts: at,
      }, at, prep.baseTurnId);
      const childTurnId = child.id;
      const childOrigin = this.appendTaskEventInTransaction(child.id, {
        type: "task-fork", action: "origin", parentTaskId: parent.id, childTaskId: child.id,
        baseTurnId: prep.baseTurnId, baseEventSeq: prep.baseEventSeq,
        isolation: "isolated_git_worktree", contextRevisionId,
        goalInheritance: command.intent.goalInheritance, commandId, ts: at,
      }, at, childTurnId);
      const childPlugin = childPlugins && childExtensions && childMcp
        ? this.appendTaskEventInTransaction(child.id, {
            type: "plugin-session-configuration",
            phase: "activated",
            taskId: child.id,
            pluginDigest: childPlugins.digest,
            sourcePluginDigest: childPlugins.sourcePluginDigest,
            hookPlanDigest: childPlugins.hooks.hookPlanDigest,
            sourceCatalogDigest: childPlugins.sourceCatalogDigest,
            extensionCatalogDigest: childExtensions.digest,
            mcpCatalogDigest: childMcp.digest,
            selectionMode: childPlugins.selectionMode,
            selectedPluginIds: [...childPlugins.selectedPluginIds],
            revisions: childPlugins.revisions.map((revision) => ({
              pluginId: revision.pluginId,
              revisionId: revision.revisionId,
              bundleSha256: revision.bundleSha256,
              componentDigest: revision.componentDigest,
              hookDigest: revision.hookDigest,
              trustDigest: revision.trustDigest,
              materializationDigest: revision.materializationDigest,
            })),
            materializedExtensionIds: [...childPlugins.materializedExtensionIds],
            materializedMcpServerIds: [...childPlugins.materializedMcpServerIds],
            plannedHookIds: childPlugins.hooks.entries
              .filter((entry) => entry.support === "ready")
              .map((entry) => entry.hookId),
            skippedComponents: childPlugins.revisions.flatMap((revision) => revision.components.flatMap((component) =>
              component.status === "skipped" && (component.kind === "hook" || component.kind === "agent-profile")
                ? [{ componentId: component.componentId, kind: component.kind, reason: component.reason ?? "not_materializable" }]
                : [])),
            capabilities: structuredClone(childPlugins.capabilities),
            reason: "Fork inherited the parent's exact task-frozen plugin revisions; no live plugin registry lookup or component execution occurred.",
            ts: at,
          }, at, childTurnId)
        : undefined;
      const childContext = this.appendTaskEventInTransaction(child.id, {
        type: "context-revision", contextRevisionId, action: "forked", kind: "fork",
        sourceFromSeq: contextRecord.source.fromSeq, sourceToSeq: contextRecord.source.toSeq,
        sourceSha256: contextRecord.source.sha256, commandId, ts: at,
      }, at, childTurnId);
      const childActivated = this.appendTaskEventInTransaction(child.id, {
        type: "context-revision", contextRevisionId, action: "activated", kind: "fork",
        sourceFromSeq: contextRecord.source.fromSeq, sourceToSeq: contextRecord.source.toSeq,
        sourceSha256: contextRecord.source.sha256, commandId, ts: at,
      }, at, childTurnId);
      parent.events.push(parentEvent.payload as WsEvent);
      parent.revision = command.expectedRevision + 1;
      parent.updatedAt = at;
      child.events = [
        childOrigin.payload as WsEvent,
        ...(childPlugin ? [childPlugin.payload as WsEvent] : []),
        childContext.payload as WsEvent,
        childActivated.payload as WsEvent,
      ];
      this.saveRun(parent);
      this.saveRun(child);
      const forkResult: TaskForkResult = {
        parentTaskId: parent.id,
        childTaskId: child.id,
        childProjectId: childProject.id,
        baseTurnId: prep.baseTurnId,
        baseEventSeq: prep.baseEventSeq,
        parentRevisionAfter: command.expectedRevision + 1,
        childRevision: 0,
        isolation: "isolated_git_worktree",
        worktree: lineage.worktree,
        contextRevisionId,
        goalInheritance: command.intent.goalInheritance,
        inheritedGoalIds,
        configDigest: prep.configDigest,
        ...(prep.retained.instructionDigest ? { instructionDigest: prep.retained.instructionDigest } : {}),
        ...(prep.retained.extensionDigest ? { extensionDigest: prep.retained.extensionDigest } : {}),
        ...(prep.retained.mcpDigest ? { mcpDigest: prep.retained.mcpDigest } : {}),
        ...(prep.retained.pluginDigest ? { pluginDigest: prep.retained.pluginDigest } : {}),
        ...(prep.retained.agentProfileDigest ? { agentProfileDigest: prep.retained.agentProfileDigest } : {}),
        referenceDigest: prep.retained.referenceDigest,
      };
      const settled = this.settleControlCommandInTransaction(commandId, {
        status: "applied",
        revisionBefore: command.expectedRevision,
        revisionAfter: command.expectedRevision + 1,
        httpStatus: 201,
        result: forkResult,
      }, at);
      const completedPrep = { ...prep, state: "succeeded" as const, updatedAt: at };
      this.db.prepare(`
        UPDATE task_fork_preparations SET state = 'succeeded', record_json = ?, updated_at = ?
        WHERE command_id = ?
      `).run(JSON.stringify(completedPrep), at, commandId);
      this.db.prepare("DELETE FROM project_mutation_leases WHERE command_id = ?").run(commandId);
      result = {
        command: settled,
        replayed: false,
        events: [parentEvent, childOrigin, ...(childPlugin ? [childPlugin] : []), childContext, childActivated],
      };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  enqueuePromptCommand(input: EnqueuePromptInput): TaskControlCommandResult {
    const { envelope } = input;
    const at = input.at ?? Date.now();
    let result: TaskControlCommandResult;
    const automationEvents: AutomationEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
        this.db.exec("COMMIT");
      } else {
        const { run, revisionBefore } = begun;
        const intent = envelope.intent;
        let automationOccurrence: AutomationOccurrenceRecord | undefined;
        if (input.automation) {
          if (!Number.isSafeInteger(input.automation.capturedAt)
            || input.automation.capturedAt < 0
            || input.automation.capturedAt > at) {
            throw new Error("automation_capture_timestamp_invalid");
          }
          this.assertAutomationSchedulerFenceInTransaction(
            input.automation.schedulerOwnerId,
            input.automation.schedulerGeneration,
            at,
          );
          automationOccurrence = this.getAutomationOccurrence(input.automation.occurrenceId);
          const revision = automationOccurrence
            ? this.getAutomationRevision(automationOccurrence.automationId, automationOccurrence.definitionRevision)
            : undefined;
          if (!automationOccurrence
            || automationOccurrence.status !== "preparing"
            || automationOccurrence.dispatchState !== "not_dispatched"
            || automationOccurrence.targetKind !== "existing_task"
            || revision?.snapshot.targetKind !== "existing_task"
            || revision.snapshot.existingTask?.taskId !== run.id
            || revision.snapshot.existingTask.nodeId !== intent.nodeId) {
            throw new Error("automation_occurrence_admission_invalid");
          }
        }
        const control = this.ensureTaskControlInTransaction(run.id, at);
        const context = this.ensureTaskContextInTransaction(run, at);
        const activeContext = this.getTaskContextRevision(context.active_revision_id);
        if (!activeContext) throw new Error("active context revision disappeared during enqueue");
        if (input.automation && (
          input.automation.taskRevision === undefined
          || input.automation.contextRevisionId === undefined
          || input.automation.taskRevision !== revisionBefore
          || input.automation.contextRevisionId !== activeContext.contextRevisionId
        )) {
          throw new Error("automation_existing_task_snapshot_changed");
        }
        const queueCounts = (this.db.prepare(`
          SELECT COUNT(*) AS operational,
                 COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued
          FROM prompt_queue
          WHERE task_id = ? AND status IN ('queued', 'admitted', 'running')
        `).get(run.id) as { operational: number; queued: number });
        const runtime = this.getTaskRuntime(run.id);
        const automationTargetBlocked = input.automation !== undefined && (
          control.queue_mode !== "running"
          || control.active_turn_id !== null
          || control.blocked_reason !== null
          || queueCounts.operational > 0
          || run.status === "running"
          || run.status === "interrupted"
          || runtime?.recoveryState === "needs_operator"
        );
        if (automationTargetBlocked && automationOccurrence?.trigger === "scheduled") {
          // A busy existing task is ordinary serialization, not operator
          // attention. Roll back the uncommitted deterministic task command;
          // the scheduler durably requeues the occurrence and retains its exact
          // captured snapshot for a later admission boundary.
          throw new Error("automation_target_temporarily_busy");
        }
        if (automationTargetBlocked && automationOccurrence) {
          const reason = "existing_task_not_queue_eligible";
          const command = this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore,
            revisionAfter: revisionBefore,
            httpStatus: 409,
            error: {
              code: "automation_target_not_eligible",
              message: "existing task is not at an idle, unblocked queue boundary",
            },
          }, at);
          const blockedOccurrence: AutomationOccurrenceRecord = {
            ...automationOccurrence,
            status: "needs_attention",
            dispatchState: "settled",
            reason,
            recoveryState: "needs_operator",
            outcome: automationOccurrenceOutcome("needs_attention"),
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            updatedAt: at,
            endedAt: at,
          };
          this.updateAutomationOccurrenceInTransaction(blockedOccurrence);
          automationEvents.push(this.appendAutomationEventInTransaction(blockedOccurrence.automationId, {
            type: "occurrence-state",
            occurrenceId: blockedOccurrence.occurrenceId,
            definitionRevision: blockedOccurrence.definitionRevision,
            trigger: blockedOccurrence.trigger,
            scheduledFor: blockedOccurrence.scheduledFor,
            status: blockedOccurrence.status,
            reason,
            ts: at,
          }, { occurrenceId: blockedOccurrence.occurrenceId, notification: true, at }));
          const automation = this.getAutomation(blockedOccurrence.automationId);
          if (automation?.status === "active") {
            const paused = this.appendAutomationEventInTransaction(automation.automationId, {
              type: "automation-state",
              action: "system-paused",
              status: "paused",
              definitionRevision: automation.definitionRevision,
              reason,
              ts: at,
            }, { at });
            automationEvents.push(paused);
            this.saveAutomationInTransaction({
              ...automation,
              status: "paused",
              revision: automation.revision + 1,
              nextFireAt: undefined,
              nextFireDefinitionRevision: undefined,
              pausedAt: at,
              pauseReason: "system_attention",
              cursor: paused.cursor,
              updatedAt: at,
            });
          }
          this.db.prepare("DELETE FROM automation_occurrence_preparations WHERE occurrence_id = ?")
            .run(blockedOccurrence.occurrenceId);
          result = { command, replayed: false, events: [], automationEvents };
          this.db.exec("COMMIT");
        } else if (queueCounts.operational >= 100) {
          const command = this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore,
            revisionAfter: revisionBefore,
            httpStatus: 409,
            error: { code: "queue_full", message: "task prompt queue is full" },
          }, at);
          result = { command, replayed: false, events: [] };
          this.db.exec("COMMIT");
        } else {
          const fixed = run.graph.nodes.find((node) => node.id === intent.nodeId);
          const session = this.db.prepare(`
            SELECT session_key FROM agent_sessions WHERE run_id = ? AND node_id = ?
            ORDER BY updated_at DESC, session_key DESC LIMIT 1
          `).get(run.id, intent.nodeId) as { session_key: string } | undefined;
          const fixedAcp = fixed
            && ["classify", "model", "review"].includes(fixed.type)
            && (fixed.config as { runtime?: string }).runtime === "acp";
          if (!session && !fixedAcp) {
            const command = this.settleControlCommandInTransaction(envelope.commandId, {
              status: "rejected",
              revisionBefore,
              revisionAfter: revisionBefore,
              httpStatus: 409,
              error: {
                code: "continuation_target_invalid",
                message: "node is not a resumable ACP target in this task",
              },
            }, at);
            result = { command, replayed: false, events: [] };
            this.db.exec("COMMIT");
          } else {
            this.saveTaskReferencesInTransaction(input.referenceRecords ?? []);
            for (const referenceId of input.referenceIds) {
              const reference = this.db.prepare(`
                SELECT task_id, association_id FROM task_references WHERE reference_id = ?
              `).get(referenceId) as { task_id: string; association_id: string } | undefined;
              if (!reference || reference.task_id !== run.id || reference.association_id !== envelope.commandId) {
                throw new Error("queued prompt reference snapshot is missing or bound to another command");
              }
            }
            const existingInvocations = new Map(
              (run.extensionInvocations ?? []).map((record) => [record.invocationId, record]),
            );
            for (const invocation of input.extensionInvocations) {
              const existing = existingInvocations.get(invocation.invocationId);
              if (existing && canonicalJson(existing) !== canonicalJson(invocation)) {
                throw new Error("extension invocation id is already bound to different frozen content");
              }
              existingInvocations.set(invocation.invocationId, structuredClone(invocation));
            }
            run.extensionInvocations = [...existingInvocations.values()].sort((left, right) =>
              left.createdAt - right.createdAt || left.invocationId.localeCompare(right.invocationId));
            run.referenceIds = [...new Set([...(run.referenceIds ?? []), ...input.referenceIds])];
            const queueItemId = automationOccurrence
              ? deterministicUuid("automation-queue-item", automationOccurrence.occurrenceId)
              : randomUUID();
            const ordinal = control.next_queue_ordinal;
            const promptSha256 = sha256(intent.prompt);
            const sessionKey = activeContext.dispatchMode === "fresh_replay"
              ? `${run.id}:${intent.nodeId}:${activeContext.contextRevisionId}`
              : session?.session_key ?? `${run.id}:${intent.nodeId}`;
            this.db.prepare(`
              INSERT INTO prompt_queue(
                queue_item_id, task_id, ordinal, node_id, session_key, prompt,
                prompt_sha256, reference_ids_json, extension_invocation_ids_json,
                graph_extension_invocation_ids_json, extension_implicit,
                context_revision_id, goal_id, status,
                admitted_turn_id, created_by_command_id, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?)
            `).run(
              queueItemId,
              run.id,
              ordinal,
              intent.nodeId,
              sessionKey,
              intent.prompt,
              promptSha256,
              canonicalJson(input.referenceIds),
              canonicalJson(input.activeExtensionInvocationIds),
              canonicalJson(input.graphExtensionInvocationIds),
              input.extensionImplicit,
              activeContext.contextRevisionId,
              null,
              envelope.commandId,
              at,
              at,
            );
            this.db.prepare(`
              UPDATE task_control SET next_queue_ordinal = ?, updated_at = ? WHERE task_id = ?
            `).run(ordinal + 1, at, run.id);
            const event = this.appendTaskEventInTransaction(run.id, {
              type: "prompt-queue",
              action: "enqueued",
              queueItemId,
              ordinal,
              nodeId: intent.nodeId,
              commandId: envelope.commandId,
              contextRevisionId: activeContext.contextRevisionId,
              ts: at,
            }, at, control.active_turn_id ?? undefined);
            const command = this.applyControlCommandInTransaction(envelope, run, revisionBefore, {
              queueItemId,
              ordinal,
              position: queueCounts.queued + 1,
              status: "queued",
              nodeId: intent.nodeId,
              promptSha256,
              contextRevisionId: activeContext.contextRevisionId,
              referenceIds: input.referenceIds,
              invocationIds: input.extensionInvocations.map((record) => record.invocationId),
            }, 202, at);
            if (automationOccurrence && input.automation) {
              automationOccurrence = {
                ...automationOccurrence,
                status: "admitted",
                taskId: run.id,
                taskCommandId: envelope.commandId,
                queueItemId,
                taskSnapshotDigest: input.automation.taskSnapshotDigest,
                capturedAt: input.automation.capturedAt,
                schedulerOwnerId: input.automation.schedulerOwnerId,
                schedulerGeneration: input.automation.schedulerGeneration,
                leaseOwner: undefined,
                leaseExpiresAt: undefined,
                updatedAt: at,
              };
              this.updateAutomationOccurrenceInTransaction(automationOccurrence);
              automationEvents.push(this.appendAutomationEventInTransaction(automationOccurrence.automationId, {
                type: "occurrence-state",
                occurrenceId: automationOccurrence.occurrenceId,
                definitionRevision: automationOccurrence.definitionRevision,
                trigger: automationOccurrence.trigger,
                scheduledFor: automationOccurrence.scheduledFor,
                status: automationOccurrence.status,
                taskId: run.id,
                queueItemId,
                ts: at,
              }, { occurrenceId: automationOccurrence.occurrenceId, at }));
              this.db.prepare("DELETE FROM automation_occurrence_preparations WHERE occurrence_id = ?")
                .run(automationOccurrence.occurrenceId);
            }
            result = {
              command,
              replayed: false,
              events: [event],
              ...(automationEvents.length ? { automationEvents } : {}),
            };
            this.db.exec("COMMIT");
          }
        }
      }
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    this.publishAutomationEvents(result.automationEvents ?? []);
    return result;
  }

  cancelPromptCommand(envelope: TaskCommandEnvelope, at = Date.now()): TaskControlCommandResult {
    if (envelope.intent.type !== "prompt.cancel") throw new Error("prompt.cancel intent is required");
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const itemRow = this.db.prepare("SELECT * FROM prompt_queue WHERE queue_item_id = ?")
          .get(envelope.intent.queueItemId) as PromptQueueRow | undefined;
        if (!itemRow || itemRow.task_id !== envelope.taskId || itemRow.status !== "queued") {
          const command = this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: itemRow ? 409 : 404,
            error: {
              code: itemRow ? "queue_item_not_cancellable" : "queue_item_not_found",
              message: itemRow ? "only a queued prompt can be cancelled" : "queued prompt not found",
            },
          }, at);
          result = { command, replayed: false, events: [] };
        } else {
          this.db.prepare(`
            UPDATE prompt_queue SET status = 'cancelled', updated_at = ?
            WHERE queue_item_id = ? AND status = 'queued'
          `).run(at, itemRow.queue_item_id);
          const control = this.ensureTaskControlInTransaction(envelope.taskId, at);
          const event = this.appendTaskEventInTransaction(envelope.taskId, {
            type: "prompt-queue",
            action: "cancelled",
            queueItemId: itemRow.queue_item_id,
            ordinal: itemRow.ordinal,
            nodeId: itemRow.node_id,
            commandId: envelope.commandId,
            ts: at,
          }, at, control.active_turn_id ?? undefined);
          const command = this.applyControlCommandInTransaction(
            envelope,
            begun.run,
            begun.revisionBefore,
            { queueItemId: itemRow.queue_item_id, status: "cancelled" },
            200,
            at,
          );
          result = { command, replayed: false, events: [event] };
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  setQueueModeCommand(envelope: TaskCommandEnvelope, at = Date.now()): TaskControlCommandResult {
    if (envelope.intent.type !== "queue.pause" && envelope.intent.type !== "queue.resume") {
      throw new Error("queue.pause or queue.resume intent is required");
    }
    const mode: TaskQueueMode = envelope.intent.type === "queue.pause" ? "paused" : "running";
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const control = this.ensureTaskControlInTransaction(envelope.taskId, at);
        this.db.prepare(`
          UPDATE task_control SET queue_mode = ?, updated_at = ? WHERE task_id = ?
        `).run(mode, at, envelope.taskId);
        const queued = (this.db.prepare(`
          SELECT COUNT(*) AS count FROM prompt_queue WHERE task_id = ? AND status = 'queued'
        `).get(envelope.taskId) as { count: number }).count;
        let admission: TaskQueueAdmission = "eligible";
        let reason: string | undefined;
        if (mode === "paused") {
          admission = "paused";
          reason = "queue_paused";
        } else if (control.active_turn_id) {
          admission = "blocked";
          reason = "turn_active";
        } else if (begun.run.status === "running") {
          admission = "blocked";
          reason = "legacy_turn_active";
        } else {
          const runtime = this.getTaskRuntime(envelope.taskId);
          if (runtime?.recoveryState === "needs_operator" || begun.run.status === "interrupted") {
            admission = "blocked";
            reason = runtime?.recoveryReason ?? "task_interrupted";
          } else if (control.blocked_reason) {
            admission = "blocked";
            reason = control.blocked_reason;
          } else {
            const head = this.db.prepare(`
              SELECT session_key, context_revision_id, node_id FROM prompt_queue
              WHERE task_id = ? AND status = 'queued'
              ORDER BY ordinal LIMIT 1
            `).get(envelope.taskId) as {
              session_key: string;
              context_revision_id: string | null;
              node_id: string;
            } | undefined;
            const revision = head?.context_revision_id
              ? this.getTaskContextRevision(head.context_revision_id)
              : undefined;
            const node = head ? begun.run.graph.nodes.find((candidate) => candidate.id === head.node_id) : undefined;
            const canReplay = revision?.dispatchMode === "fresh_replay"
              && this.nodeHasFreshReplayTarget(node);
            if (head && !this.getAgentSession(head.session_key) && !canReplay) {
              admission = "blocked";
              reason = "session_unavailable";
            }
          }
        }
        const event = this.appendTaskEventInTransaction(envelope.taskId, {
          type: "queue-state",
          mode,
          admission,
          ...(reason ? { reason } : {}),
          commandId: envelope.commandId,
          ts: at,
        }, at, control.active_turn_id ?? undefined);
        const command = this.applyControlCommandInTransaction(
          envelope,
          begun.run,
          begun.revisionBefore,
          {
            mode,
            admission: { state: admission, ...(reason ? { reason } : {}) },
            queued,
            ...(control.active_turn_id ? { activeTurnId: control.active_turn_id } : {}),
          },
          200,
          at,
        );
        result = { command, replayed: false, events: [event] };
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  requestTurnInterruptCommand(envelope: TaskCommandEnvelope, at = Date.now()): TaskControlCommandResult {
    if (envelope.intent.type !== "turn.interrupt") throw new Error("turn.interrupt intent is required");
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
      } else {
        const control = this.ensureTaskControlInTransaction(envelope.taskId, at);
        const turnRow = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
          .get(envelope.intent.turnId) as TaskTurnRow | undefined;
        const active = turnRow
          && turnRow.task_id === envelope.taskId
          && control.active_turn_id === turnRow.turn_id
          && ["admitted", "dispatching", "running", "waiting_approval", "cancelling"].includes(turnRow.status);
        const hookBlocked = turnRow?.task_id === envelope.taskId
          && (turnRow.status === "waiting_hook" || control.blocked_reason === "hook_needs_operator");
        if (hookBlocked) {
          const command = this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: 409,
            error: {
              code: "hook_task_stop_required",
              message: "a hook-blocked turn can be resolved only by stopping the task",
            },
          }, at);
          result = { command, replayed: false, events: [] };
        } else if (!active) {
          const command = this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: 409,
            error: { code: "turn_not_active", message: "turnId is not the task's exact active turn" },
          }, at);
          result = { command, replayed: false, events: [] };
        } else if (turnRow.status === "cancelling") {
          const command = this.applyControlCommandInTransaction(
            envelope,
            begun.run,
            begun.revisionBefore,
            { turnId: turnRow.turn_id, status: "cancelling", accepted: true, noOp: true },
            202,
            at,
          );
          result = { command, replayed: false, events: [] };
        } else {
          this.db.prepare(`
            UPDATE task_turns SET status = 'cancelling', reason = 'operator_interrupt_requested'
            WHERE turn_id = ?
          `).run(turnRow.turn_id);
          const event = this.appendTaskEventInTransaction(envelope.taskId, {
            type: "turn-control",
            turnId: turnRow.turn_id,
            action: "interrupt-requested",
            commandId: envelope.commandId,
            ts: at,
          }, at, turnRow.turn_id);
          const command = this.applyControlCommandInTransaction(
            envelope,
            begun.run,
            begun.revisionBefore,
            { turnId: turnRow.turn_id, status: "cancelling", accepted: true },
            202,
            at,
          );
          result = { command, replayed: false, events: [event] };
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  /** Resolve a restart-surviving required-hook block when no engine run exists. */
  stopHookBlockedTaskCommand(envelope: TaskCommandEnvelope, at = Date.now()): TaskControlCommandResult {
    if (envelope.intent.type !== "task.stop") throw new Error("task.stop intent is required");
    const events: TaskEventEnvelope[] = [];
    let result!: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        result = { command: begun.command, replayed: begun.replayed, events: [] };
        this.db.exec("COMMIT");
        return result;
      }
      const control = this.ensureTaskControlInTransaction(envelope.taskId, at);
      const blocked = this.db.prepare(`
        SELECT * FROM hook_activations
        WHERE task_id = ? AND status = 'needs_operator'
        ORDER BY seq DESC LIMIT 1
      `).get(envelope.taskId) as HookActivationRow | undefined;
      if (!blocked || control.blocked_reason !== "hook_needs_operator") {
        const command = this.settleControlCommandInTransaction(envelope.commandId, {
          status: "rejected",
          revisionBefore: begun.revisionBefore,
          revisionAfter: begun.revisionBefore,
          httpStatus: 409,
          error: { code: "task_not_running", message: "run is not active or hook-blocked" },
        }, at);
        result = { command, replayed: false, events: [] };
        this.db.exec("COMMIT");
        return result;
      }
      const turn = control.active_turn_id
        ? this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
            .get(control.active_turn_id) as TaskTurnRow | undefined
        : undefined;
      if (turn?.status === "waiting_hook") {
        const turnEnd = this.appendTaskEventInTransaction(envelope.taskId, {
          type: "turn-end",
          turnId: turn.turn_id,
          ...(turn.queue_item_id ? { queueItemId: turn.queue_item_id } : {}),
          status: "interrupted",
          reason: "hook_block_resolved_by_task_stop",
          finalOutput: begun.run.finalOutput,
          totalUsage: begun.run.totalUsage,
          recoveryState: "none",
          ...(turn.context_revision_id ? { contextRevisionId: turn.context_revision_id } : {}),
          ...(turn.goal_id ? { goalId: turn.goal_id } : {}),
          ts: at,
        }, at, turn.turn_id);
        events.push(turnEnd);
        this.db.prepare(`
          UPDATE task_turns
          SET status = 'interrupted', dispatch_state = 'settled', end_seq = ?, ended_at = ?,
              reason = 'hook_block_resolved_by_task_stop'
          WHERE turn_id = ? AND status = 'waiting_hook'
        `).run(turnEnd.seq, at, turn.turn_id);
        if (turn.queue_item_id) {
          this.db.prepare(`
            UPDATE prompt_queue SET status = 'interrupted', updated_at = ? WHERE queue_item_id = ?
          `).run(at, turn.queue_item_id);
        }
      }
      this.db.prepare(`
        UPDATE task_control SET active_turn_id = NULL, blocked_reason = NULL, updated_at = ?
        WHERE task_id = ?
      `).run(at, envelope.taskId);
      this.db.prepare(`
        UPDATE task_runtime
        SET execution_state = 'stopped', recovery_state = 'none', recovery_reason = NULL, updated_at = ?
        WHERE task_id = ?
      `).run(at, envelope.taskId);
      this.db.prepare(`
        UPDATE scheduler_generations SET status = 'stopped', ended_at = ?, updated_at = ?
        WHERE task_id = ? AND status IN ('running', 'interrupted')
      `).run(at, at, envelope.taskId);
      begun.run.status = "stopped";
      begun.run.endedAt = at;
      begun.run.updatedAt = at;
      delete begun.run.error;
      const runEnd = this.appendTaskEventInTransaction(envelope.taskId, {
        type: "run-end",
        status: "error",
        finalOutput: begun.run.finalOutput,
        totalUsage: begun.run.totalUsage,
      }, at, turn?.turn_id);
      events.push(runEnd);
      const command = this.applyControlCommandInTransaction(
        envelope,
        begun.run,
        begun.revisionBefore,
        { ok: true, hookActivationId: blocked.activation_id, resolution: "task_stop_only" },
        200,
        at,
      );
      result = { command, replayed: false, events };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    return result;
  }

  private steerPromptEvidence(prompt: string): { promptSha256: string; promptBytes: number } {
    const bytes = Buffer.from(prompt, "utf8");
    return { promptSha256: sha256(bytes), promptBytes: bytes.byteLength };
  }

  private steerEffectRow(commandId: string): EffectRow | undefined {
    return this.db.prepare(`
      SELECT * FROM effects
      WHERE source_kind = 'turn-steer' AND source_call_id = ? AND operation = 'turn.steer'
    `).get(commandId) as EffectRow | undefined;
  }

  private steerEffectEvidence(row: EffectRow): TaskTurnSteerIdentity & {
    promptSha256: string;
    promptBytes: number;
    hookActivationId?: string;
    effectivePromptSha256?: string;
    effectivePromptBytes?: number;
  } {
    const parsed = JSON.parse(row.redacted_intent_json) as Record<string, unknown>;
    return {
      taskId: String(parsed.taskId),
      turnId: String(parsed.turnId),
      nodeId: String(parsed.nodeId),
      sessionKey: String(parsed.sessionKey),
      backend: parsed.backend as ProviderId,
      sessionId: String(parsed.sessionId),
      dispatchId: String(parsed.dispatchId),
      generation: Number(parsed.generation),
      promptSha256: String(parsed.promptSha256),
      promptBytes: Number(parsed.promptBytes),
      ...(typeof parsed.hookActivationId === "string" ? { hookActivationId: parsed.hookActivationId } : {}),
      ...(typeof parsed.effectivePromptSha256 === "string"
        ? { effectivePromptSha256: parsed.effectivePromptSha256 }
        : {}),
      ...(typeof parsed.effectivePromptBytes === "number"
        ? { effectivePromptBytes: parsed.effectivePromptBytes }
        : {}),
    };
  }

  bindTaskTurnSteerEffectivePrompt(
    commandId: string,
    binding: TaskTurnSteerEffectivePromptBinding,
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(commandId) as CommandRow | undefined;
      const effect = this.steerEffectRow(commandId);
      if (!command || command.status !== "pending" || !effect || effect.state !== "prepared") {
        throw new Error("steer preparation is no longer bindable");
      }
      if (!/^hookact_[0-9a-f]{64}$/.test(binding.hookActivationId)
        || !/^[0-9a-f]{64}$/.test(binding.effectivePromptSha256)
        || !Number.isSafeInteger(binding.effectivePromptBytes)
        || binding.effectivePromptBytes < 0) {
        throw new Error("steer effective prompt evidence is invalid");
      }
      const parsed = JSON.parse(effect.redacted_intent_json) as Record<string, unknown>;
      const existing = this.steerEffectEvidence(effect);
      if (existing.effectivePromptSha256) {
        if (existing.hookActivationId !== binding.hookActivationId
          || existing.effectivePromptSha256 !== binding.effectivePromptSha256
          || existing.effectivePromptBytes !== binding.effectivePromptBytes) {
          throw new Error("steer effective prompt binding changed");
        }
      } else {
        const bound = { ...parsed, ...binding };
        this.db.prepare(`
          UPDATE effects SET redacted_intent_json = ?, evidence_json = ?, updated_at = ?
          WHERE effect_id = ? AND state = 'prepared'
        `).run(canonicalJson(bound), canonicalJson({
          promptSha256: existing.promptSha256,
          promptBytes: existing.promptBytes,
          ...binding,
        }), at, effect.effect_id);
      }
      const current = this.getCommand(commandId);
      if (!current) throw new Error("steer command disappeared after effective prompt binding");
      result = { command: current, replayed: Boolean(existing.effectivePromptSha256), events: [] };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  prepareTaskTurnSteerCommand(input: PrepareTaskTurnSteerInput): TaskTurnSteerPreparation {
    const at = input.at ?? Date.now();
    const envelope = input.envelope;
    const prompt = this.steerPromptEvidence(envelope.intent.prompt);
    let result: TaskTurnSteerPreparation;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const begun = this.beginControlCommandInTransaction(envelope, at);
      if (begun.kind === "settled") {
        const effectRow = this.steerEffectRow(envelope.commandId);
        result = {
          command: begun.command,
          replayed: begun.replayed,
          events: [],
          ...(effectRow ? { effect: runtimeEffectRecord(effectRow) } : {}),
          shouldDispatch: false,
        };
      } else {
        const control = this.ensureTaskControlInTransaction(envelope.taskId, at);
        const turn = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
          .get(envelope.intent.turnId) as TaskTurnRow | undefined;
        const events: TaskEventEnvelope[] = [];
        const reject = (
          code: string,
          message: string,
          target?: Partial<TaskTurnSteerIdentity>,
        ): TaskCommandRecord => {
          events.push(this.appendTaskEventInTransaction(envelope.taskId, {
            type: "turn-control",
            turnId: envelope.intent.turnId,
            action: "steer-rejected",
            commandId: envelope.commandId,
            nodeId: envelope.intent.nodeId,
            promptSha256: prompt.promptSha256,
            promptBytes: prompt.promptBytes,
            ...(target?.sessionId ? { sessionId: target.sessionId } : {}),
            ...(target?.backend ? { backend: target.backend } : {}),
            reason: code,
            ts: at,
          }, at, envelope.intent.turnId));
          return this.settleControlCommandInTransaction(envelope.commandId, {
            status: "rejected",
            revisionBefore: begun.revisionBefore,
            revisionAfter: begun.revisionBefore,
            httpStatus: 409,
            error: { code, message },
          }, at);
        };
        const target = input.target;
        const activeTurn = turn
          && turn.task_id === envelope.taskId
          && control.active_turn_id === turn.turn_id
          && ["dispatching", "running", "waiting_approval"].includes(turn.status);
        if (!activeTurn) {
          result = {
            command: reject("turn_not_active", "turnId is not the task's exact active turn"),
            replayed: false,
            events,
            shouldDispatch: false,
          };
        } else if (!target || target.taskId !== envelope.taskId
          || target.turnId !== envelope.intent.turnId || target.nodeId !== envelope.intent.nodeId) {
          result = {
            command: reject("steer_node_not_active", "nodeId is not an exact live provider dispatch in this turn"),
            replayed: false,
            events,
            shouldDispatch: false,
          };
        } else if (target.generation !== turn.generation) {
          result = {
            command: reject("steer_target_changed", "provider dispatch generation does not match the active turn", target),
            replayed: false,
            events,
            shouldDispatch: false,
          };
        } else if (target.mode !== "immediate") {
          const code = target.reason === "capability_not_advertised"
            ? "steer_capability_not_advertised"
            : "steer_adapter_unsupported";
          result = {
            command: reject(
              code,
              code === "steer_capability_not_advertised"
                ? "the live initialized session does not advertise steering support"
                : "the pinned adapter is not audited for fail-closed same-turn steering",
              target,
            ),
            replayed: false,
            events,
            shouldDispatch: false,
          };
        } else if (target.availability !== "ready") {
          result = {
            command: reject("steer_busy", "another steer is already in flight for this provider dispatch", target),
            replayed: false,
            events,
            shouldDispatch: false,
          };
        } else {
          const busy = this.db.prepare(`
            SELECT 1 FROM effects
            WHERE task_id = ? AND generation = ? AND attempt_id = ?
              AND source_kind = 'turn-steer'
              AND state IN ('prepared', 'in_flight', 'uncertain', 'needs_operator')
            LIMIT 1
          `).get(envelope.taskId, target.generation, target.dispatchId);
          if (busy) {
            result = {
              command: reject("steer_busy", "another steer is already pending for this provider dispatch", target),
              replayed: false,
              events,
              shouldDispatch: false,
            };
          } else {
            const frozenTarget: TaskTurnSteerIdentity = {
              taskId: target.taskId,
              turnId: target.turnId,
              nodeId: target.nodeId,
              sessionKey: target.sessionKey,
              backend: target.backend,
              sessionId: target.sessionId,
              dispatchId: target.dispatchId,
              generation: target.generation,
            };
            const effectInput: PrepareEffectInput = {
              taskId: envelope.taskId,
              generation: target.generation,
              attemptId: target.dispatchId,
              sourceKind: "turn-steer",
              sourceCallId: envelope.commandId,
              operation: "turn.steer",
              recoveryClass: "manual",
              intent: { ...frozenTarget, prompt: envelope.intent.prompt },
              redactedIntent: { ...frozenTarget, ...prompt },
            };
            const effectId = runtimeEffectId(effectInput);
            this.db.prepare(`
              INSERT INTO effects(
                effect_id, task_id, generation, attempt_id, source_kind,
                source_call_id, operation, recovery_class, state, intent_hash,
                redacted_intent_json, evidence_json, dispatch_count,
                prepared_at, updated_at
              ) VALUES (?, ?, ?, ?, 'turn-steer', ?, 'turn.steer', 'manual',
                        'prepared', ?, ?, ?, 0, ?, ?)
            `).run(
              effectId,
              envelope.taskId,
              target.generation,
              target.dispatchId,
              envelope.commandId,
              effectIntentHash(effectInput.intent),
              canonicalJson(effectInput.redactedIntent),
              canonicalJson(prompt),
              at,
              at,
            );
            this.db.prepare(`
              INSERT INTO effect_transitions(
                effect_id, ordinal, from_state, to_state, actor, reason,
                evidence_json, created_at
              ) VALUES (?, 1, NULL, 'prepared', 'runtime', 'steer prepared', ?, ?)
            `).run(effectId, canonicalJson(prompt), at);
            events.push(this.appendTaskEventInTransaction(envelope.taskId, {
              type: "turn-control",
              turnId: target.turnId,
              action: "steer-prepared",
              commandId: envelope.commandId,
              nodeId: target.nodeId,
              ...prompt,
              effectId,
              sessionId: target.sessionId,
              backend: target.backend,
              ts: at,
            }, at, target.turnId));
            const revisionAfter = begun.revisionBefore + 1;
            this.persistControlRunInTransaction(begun.run, revisionAfter, at);
            const updated = this.db.prepare(`
              UPDATE task_commands
              SET revision_before = ?, revision_after = ?, http_status = 409
              WHERE command_id = ? AND status = 'pending'
            `).run(begun.revisionBefore, revisionAfter, envelope.commandId);
            if (updated.changes !== 1) throw new Error("steer command revision reservation failed");
            const command = this.getCommand(envelope.commandId);
            const effect = this.getEffect(effectId);
            if (!command || !effect) throw new Error("prepared steer disappeared");
            result = {
              command,
              replayed: false,
              events,
              effect,
              target: frozenTarget,
              shouldDispatch: true,
            };
          }
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  markTaskTurnSteerDispatched(
    commandId: string,
    target: TaskTurnSteerIdentity,
    prompt: { promptSha256: string; promptBytes: number },
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const command = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(commandId) as CommandRow | undefined;
      const effect = this.steerEffectRow(commandId);
      if (!command || command.status !== "pending" || !effect || effect.state !== "prepared") {
        throw new Error("steer preparation is no longer dispatchable");
      }
      const frozen = this.steerEffectEvidence(effect);
      const dispatchedIdentity: TaskTurnSteerIdentity = {
        taskId: target.taskId,
        turnId: target.turnId,
        nodeId: target.nodeId,
        sessionKey: target.sessionKey,
        backend: target.backend,
        sessionId: target.sessionId,
        dispatchId: target.dispatchId,
        generation: target.generation,
      };
      const frozenIdentity = {
        taskId: frozen.taskId, turnId: frozen.turnId, nodeId: frozen.nodeId,
        sessionKey: frozen.sessionKey, backend: frozen.backend, sessionId: frozen.sessionId,
        dispatchId: frozen.dispatchId, generation: frozen.generation,
      };
      if (canonicalJson(frozenIdentity) !== canonicalJson(dispatchedIdentity)) {
        throw new Error("steer target changed before dispatch");
      }
      const expectedPrompt = frozen.effectivePromptSha256
        ? { promptSha256: frozen.effectivePromptSha256, promptBytes: frozen.effectivePromptBytes }
        : { promptSha256: frozen.promptSha256, promptBytes: frozen.promptBytes };
      if (canonicalJson(expectedPrompt) !== canonicalJson(prompt)) {
        throw new Error("steer effective prompt evidence changed before dispatch");
      }
      const control = this.ensureTaskControlInTransaction(target.taskId, at);
      const turn = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
        .get(target.turnId) as TaskTurnRow | undefined;
      if (!turn || turn.task_id !== target.taskId || turn.generation !== target.generation
        || control.active_turn_id !== target.turnId
        || !["dispatching", "running", "waiting_approval"].includes(turn.status)) {
        throw new Error("steer target changed before dispatch");
      }
      const transitioned = this.transitionEffectInTransaction(effect, "in_flight", {
        actor: "runtime",
        reason: "adapter steering request dispatch started",
        evidence: {
          promptSha256: frozen.promptSha256,
          promptBytes: frozen.promptBytes,
          ...(frozen.hookActivationId ? { hookActivationId: frozen.hookActivationId } : {}),
          ...(frozen.effectivePromptSha256 ? {
            effectivePromptSha256: frozen.effectivePromptSha256,
            effectivePromptBytes: frozen.effectivePromptBytes,
          } : {}),
        },
      }, at);
      const event = this.appendTaskEventInTransaction(target.taskId, {
        type: "turn-control",
        turnId: target.turnId,
        action: "steer-dispatched",
        commandId,
        nodeId: target.nodeId,
        promptSha256: frozen.promptSha256,
        promptBytes: frozen.promptBytes,
        ...(frozen.hookActivationId ? { hookActivationId: frozen.hookActivationId } : {}),
        ...(frozen.effectivePromptSha256 ? {
          effectivePromptSha256: frozen.effectivePromptSha256,
          effectivePromptBytes: frozen.effectivePromptBytes,
        } : {}),
        effectId: transitioned.effectId,
        sessionId: target.sessionId,
        backend: target.backend,
        ts: at,
      }, at, target.turnId);
      const current = this.getCommand(commandId);
      if (!current) throw new Error("steer command disappeared after dispatch");
      result = { command: current, replayed: false, events: [event] };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  settleTaskTurnSteerInjected(commandId: string, at = Date.now()): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(commandId) as CommandRow | undefined;
      const effect = this.steerEffectRow(commandId);
      if (!row || row.status !== "pending" || !effect || effect.state !== "in_flight") {
        throw new Error("dispatched steer is not pending settlement");
      }
      const frozen = this.steerEffectEvidence(effect);
      const applied: TaskTurnSteerResult = {
        turnId: frozen.turnId,
        nodeId: frozen.nodeId,
        sessionId: frozen.sessionId,
        effectId: effect.effect_id,
        promptSha256: frozen.promptSha256,
        promptBytes: frozen.promptBytes,
        ...(frozen.hookActivationId ? { hookActivationId: frozen.hookActivationId } : {}),
        ...(frozen.effectivePromptSha256 ? {
          effectivePromptSha256: frozen.effectivePromptSha256,
          effectivePromptBytes: frozen.effectivePromptBytes,
        } : {}),
        outcome: "injected",
        delivery: "adapter_accepted",
      };
      this.transitionEffectInTransaction(effect, "succeeded", {
        actor: "runtime",
        reason: "adapter accepted same-turn steering text",
        result: applied,
        evidence: { outcome: "injected", delivery: "adapter_accepted" },
      }, at);
      const event = this.appendTaskEventInTransaction(frozen.taskId, {
        type: "turn-control",
        turnId: frozen.turnId,
        action: "steer-injected",
        commandId,
        nodeId: frozen.nodeId,
        promptSha256: frozen.promptSha256,
        promptBytes: frozen.promptBytes,
        ...(frozen.hookActivationId ? { hookActivationId: frozen.hookActivationId } : {}),
        ...(frozen.effectivePromptSha256 ? {
          effectivePromptSha256: frozen.effectivePromptSha256,
          effectivePromptBytes: frozen.effectivePromptBytes,
        } : {}),
        effectId: effect.effect_id,
        sessionId: frozen.sessionId,
        backend: frozen.backend,
        outcome: "injected",
        delivery: "adapter_accepted",
        ts: at,
      }, at, frozen.turnId);
      const command = this.settleControlCommandInTransaction(commandId, {
        status: "applied",
        revisionBefore: row.revision_before ?? undefined,
        revisionAfter: row.revision_after ?? undefined,
        httpStatus: 200,
        result: applied,
      }, at);
      result = { command, replayed: false, events: [event] };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  rejectTaskTurnSteer(
    commandId: string,
    code: string,
    message: string,
    opts: { outcome?: "promptRequired"; at?: number } = {},
  ): TaskControlCommandResult {
    const at = opts.at ?? Date.now();
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(commandId) as CommandRow | undefined;
      const effect = this.steerEffectRow(commandId);
      if (!row || row.status !== "pending" || !effect
        || (effect.state !== "prepared" && effect.state !== "in_flight")) {
        throw new Error("steer is not safely rejectable");
      }
      const frozen = this.steerEffectEvidence(effect);
      const toState: EffectState = effect.state === "prepared" ? "abandoned" : "failed";
      this.transitionEffectInTransaction(effect, toState, {
        actor: "runtime",
        reason: code,
        evidence: { code, ...(opts.outcome ? { outcome: opts.outcome } : {}) },
      }, at);
      const event = this.appendTaskEventInTransaction(frozen.taskId, {
        type: "turn-control",
        turnId: frozen.turnId,
        action: "steer-rejected",
        commandId,
        nodeId: frozen.nodeId,
        promptSha256: frozen.promptSha256,
        promptBytes: frozen.promptBytes,
        ...(frozen.hookActivationId ? { hookActivationId: frozen.hookActivationId } : {}),
        ...(frozen.effectivePromptSha256 ? {
          effectivePromptSha256: frozen.effectivePromptSha256,
          effectivePromptBytes: frozen.effectivePromptBytes,
        } : {}),
        effectId: effect.effect_id,
        sessionId: frozen.sessionId,
        backend: frozen.backend,
        ...(opts.outcome ? { outcome: opts.outcome } : {}),
        reason: code,
        ts: at,
      }, at, frozen.turnId);
      const command = this.settleControlCommandInTransaction(commandId, {
        status: "rejected",
        revisionBefore: row.revision_before ?? undefined,
        revisionAfter: row.revision_after ?? undefined,
        httpStatus: 409,
        error: { code, message },
      }, at);
      result = { command, replayed: false, events: [event] };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  markTaskTurnSteerUncertain(
    commandId: string,
    reason = "adapter steering dispatch outcome is uncertain",
    at = Date.now(),
  ): TaskControlCommandResult {
    let result: TaskControlCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM task_commands WHERE command_id = ?")
        .get(commandId) as CommandRow | undefined;
      let effect = this.steerEffectRow(commandId);
      if (!row || row.status !== "pending" || !effect) {
        throw new Error("steer is not pending uncertain settlement");
      }
      if (effect.state === "in_flight") {
        this.transitionEffectInTransaction(effect, "uncertain", {
          actor: "runtime",
          reason,
          evidence: { code: "steer_dispatch_uncertain" },
        }, at);
        effect = this.steerEffectRow(commandId)!;
      }
      if (effect.state === "uncertain") {
        this.transitionEffectInTransaction(effect, "needs_operator", {
          actor: "runtime",
          reason: "operator reconciliation is required; steering is never retried",
          evidence: { code: "steer_reconciliation_required" },
        }, at);
        effect = this.steerEffectRow(commandId)!;
      }
      if (effect.state !== "needs_operator") throw new Error("steer uncertainty state is invalid");
      const frozen = this.steerEffectEvidence(effect);
      this.db.prepare(`
        UPDATE task_commands
        SET http_status = 409, error_json = ?
        WHERE command_id = ? AND status = 'pending'
      `).run(JSON.stringify({
        code: "steer_dispatch_uncertain",
        message: "adapter acceptance is uncertain; this steer will not be retried",
      }), commandId);
      this.db.prepare(`
        UPDATE task_control SET blocked_reason = 'steer_reconciliation_required', updated_at = ?
        WHERE task_id = ?
      `).run(at, frozen.taskId);
      const event = this.appendTaskEventInTransaction(frozen.taskId, {
        type: "turn-control",
        turnId: frozen.turnId,
        action: "steer-uncertain",
        commandId,
        nodeId: frozen.nodeId,
        promptSha256: frozen.promptSha256,
        promptBytes: frozen.promptBytes,
        ...(frozen.hookActivationId ? { hookActivationId: frozen.hookActivationId } : {}),
        ...(frozen.effectivePromptSha256 ? {
          effectivePromptSha256: frozen.effectivePromptSha256,
          effectivePromptBytes: frozen.effectivePromptBytes,
        } : {}),
        effectId: effect.effect_id,
        sessionId: frozen.sessionId,
        backend: frozen.backend,
        reason: "steer_dispatch_uncertain",
        ts: at,
      }, at, frozen.turnId);
      const command = this.getCommand(commandId);
      if (!command) throw new Error("uncertain steer command disappeared");
      result = { command, replayed: false, events: [event] };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  getPromptQueueItem(queueItemId: string): PromptQueueItemRecord | undefined {
    const row = this.db.prepare("SELECT * FROM prompt_queue WHERE queue_item_id = ?")
      .get(queueItemId) as PromptQueueRow | undefined;
    return row ? promptQueueItemRecord(row) : undefined;
  }

  listPromptQueue(taskId: string): PromptQueueItemRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM prompt_queue WHERE task_id = ? ORDER BY ordinal
    `).all(taskId) as unknown as PromptQueueRow[];
    return rows.map(promptQueueItemRecord);
  }

  listOperationalPromptQueue(taskId: string): PromptQueueItemRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM prompt_queue
      WHERE task_id = ? AND status IN ('queued', 'admitted', 'running')
      ORDER BY ordinal LIMIT 101
    `).all(taskId) as unknown as PromptQueueRow[];
    if (rows.length > 100) throw new Error("task operational prompt queue exceeds its durable bound");
    return rows.map(promptQueueItemRecord);
  }

  getTaskTurn(turnId: string): TaskTurnRecord | undefined {
    const row = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
      .get(turnId) as TaskTurnRow | undefined;
    return row ? taskTurnRecord(row) : undefined;
  }

  getLatestTaskTurn(taskId: string): TaskTurnRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM task_turns WHERE task_id = ? ORDER BY ordinal DESC LIMIT 1
    `).get(taskId) as TaskTurnRow | undefined;
    return row ? taskTurnRecord(row) : undefined;
  }

  getActiveTaskTurn(taskId: string): TaskTurnRecord | undefined {
    const row = this.db.prepare(`
      SELECT tt.* FROM task_control tc
      JOIN task_turns tt ON tt.turn_id = tc.active_turn_id
      WHERE tc.task_id = ?
    `).get(taskId) as TaskTurnRow | undefined;
    return row ? taskTurnRecord(row) : undefined;
  }

  getTaskControlView(taskId: string): TaskControlView | undefined {
    const run = this.getRun(taskId);
    if (!run) return undefined;
    const control = this.db.prepare("SELECT * FROM task_control WHERE task_id = ?")
      .get(taskId) as TaskControlRow | undefined;
    // Terminal queue history is already in the append-only event ledger. Keep
    // this operational view bounded to at most 100 total prompt rows.
    const items = this.listOperationalPromptQueue(taskId);
    const activeTurn = control?.active_turn_id ? this.getTaskTurn(control.active_turn_id) : undefined;
    const queuedItems = items.filter((item) => item.status === "queued");
    let admission: TaskQueueAdmission = "eligible";
    let reason: string | undefined;
    if (control?.queue_mode === "paused") {
      admission = "paused";
      reason = "queue_paused";
    } else if (activeTurn) {
      admission = "blocked";
      reason = "turn_active";
    } else if (run.status === "running") {
      admission = "blocked";
      reason = "legacy_turn_active";
    } else {
      const runtime = this.getTaskRuntime(taskId);
      if (runtime?.recoveryState === "needs_operator" || run.status === "interrupted") {
        admission = "blocked";
        reason = runtime?.recoveryReason ?? "task_interrupted";
      } else if (control?.blocked_reason) {
        admission = "blocked";
        reason = control.blocked_reason;
      } else {
        const head = queuedItems[0];
        const headContext = head?.contextRevisionId
          ? this.getTaskContextRevision(head.contextRevisionId)
          : undefined;
        const headNode = head ? run.graph.nodes.find((node) => node.id === head.nodeId) : undefined;
        const headCanReplay = headContext?.dispatchMode === "fresh_replay"
          && this.nodeHasFreshReplayTarget(headNode);
        if (head && !this.getAgentSession(head.sessionKey) && !headCanReplay) {
          admission = "blocked";
          reason = "session_unavailable";
        }
      }
    }
    const positions = new Map(queuedItems.map((item, index) => [item.queueItemId, index + 1]));
    const taskContext = this.getActiveTaskContext(taskId);
    const boundContextId = activeTurn?.contextRevisionId
      ?? queuedItems[0]?.contextRevisionId
      ?? taskContext?.contextRevisionId;
    const boundContext = boundContextId ? this.getTaskContextRevision(boundContextId) : undefined;
    const activeNodeSession = activeTurn
      ? this.db.prepare(`
          SELECT session_key FROM agent_sessions
          WHERE run_id = ? AND node_id = ?
          ORDER BY updated_at DESC, session_key DESC LIMIT 1
        `).get(taskId, activeTurn.nodeId) as { session_key: string } | undefined
      : undefined;
    const activeSessionKey = activeTurn
      ? boundContext?.dispatchMode === "fresh_replay"
        ? `${taskId}:${activeTurn.nodeId}:${boundContext.contextRevisionId}`
        : activeNodeSession?.session_key ?? `${taskId}:${activeTurn.nodeId}`
      : undefined;
    const targetSession = activeSessionKey
      ? this.getAgentSession(activeSessionKey)
      : queuedItems[0] ? this.getAgentSession(queuedItems[0].sessionKey) : undefined;
    // With no client-chosen node the host picks the seat itself, and it never
    // picks a read-only deliberation lane: that is exactly how an operator's
    // "make it so" reached a judge and produced nothing (§6c).
    const resumeSession = targetSession
      ?? preferContinuationSessions(run.graph, this.listAgentSessions(taskId))
        .find(agentSessionSupportsDurableResume);
    const replayCapable = this.hasFreshReplayTarget(run);
    let hookBlock = activeTurn?.hookActivationId
      ? this.getTaskHookActivation(taskId, activeTurn.hookActivationId)?.activation
      : undefined;
    if (!hookBlock && control?.blocked_reason === "hook_needs_operator") {
      const row = this.db.prepare(`
        SELECT * FROM hook_activations
        WHERE task_id = ? AND status = 'needs_operator'
        ORDER BY seq DESC LIMIT 1
      `).get(taskId) as HookActivationRow | undefined;
      hookBlock = row ? this.hookActivationDetail(row).activation : undefined;
    }
    return {
      protocol: "spaghedag.task-control",
      version: 1,
      taskId,
      taskRevision: Number.isSafeInteger(run.revision) && (run.revision ?? -1) >= 0 ? run.revision as number : 0,
      queue: {
        mode: control?.queue_mode ?? "running",
        admission,
        ...(reason ? { reason } : {}),
        queued: queuedItems.length,
        items: items.map(({ taskId: _taskId, sessionKey: _sessionKey, graphExtensionInvocationIds: _graph, ...item }) => ({
          ...item,
          ...(positions.has(item.queueItemId) ? { position: positions.get(item.queueItemId) } : {}),
        })),
      },
      ...(activeTurn
        ? { activeTurn: (({ taskId: _taskId, ...turn }) => turn)(activeTurn) }
        : {}),
      ...(hookBlock?.status === "needs_operator" ? {
        hookBlock: {
          activationId: hookBlock.activationId,
          event: hookBlock.event,
          reason: hookBlock.reason,
          resolution: "task_stop_only" as const,
        },
      } : {}),
      // The durable store cannot claim provider liveness. The engine overlays
      // this with exact, runtime-observed targets for the HTTP control view.
      steerTargets: [],
      capabilities: {
        queueItemEdit: false,
        steerMode: "unsupported",
        interruptMode: activeTurn || targetSession ? "session_cancel" : "unsupported",
        sessionResume: boundContext?.dispatchMode === "fresh_replay" && replayCapable
          ? "replay"
          : resumeSession && agentSessionSupportsDurableResume(resumeSession)
            ? "native"
            : "unsupported",
        goalMode: "host_bound",
        goalAutoDrive: "unsupported",
        forkModes: run.projectId ? ["isolated_git_worktree"] : [],
        sharedWritableFork: false,
        contextCompaction: replayCapable ? "manual_fresh_replay" : "unsupported",
        combinedRewind: false,
        hookResolution: "task_stop_only",
      },
      updatedAt: control?.updated_at ?? run.updatedAt ?? run.startedAt,
    };
  }

  /** Persist dispatcher-derived admission truth without changing task revision. */
  setTaskQueueBlockedReason(
    taskId: string,
    reason: string | undefined,
    at = Date.now(),
  ): TaskEventEnvelope | undefined {
    let event: TaskEventEnvelope | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const run = this.getRun(taskId);
      if (!run) throw new Error("run not found");
      const control = this.ensureTaskControlInTransaction(taskId, at);
      const normalized = reason?.trim() || null;
      // A blocked admission always announces itself, even when the reason has
      // not changed: the operator queued another message and was refused
      // again, and silence is what made the observed dead end invisible.
      // Clearing a block still emits only on change, so nothing spams.
      if (control.blocked_reason !== normalized || normalized !== null) {
        this.db.prepare(`
          UPDATE task_control SET blocked_reason = ?, updated_at = ? WHERE task_id = ?
        `).run(normalized, at, taskId);
        const admission: TaskQueueAdmission = control.queue_mode === "paused"
          ? "paused"
          : normalized ? "blocked" : "eligible";
        event = this.appendTaskEventInTransaction(taskId, {
          type: "queue-state",
          mode: control.queue_mode,
          admission,
          ...(normalized ? { reason: normalized } : {}),
          commandId: "system:queue-dispatcher",
          ts: at,
        }, at, control.active_turn_id ?? undefined);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (event) this.publishTaskEvents([event]);
    return event;
  }

  beginInitialTaskTurn(
    run: RunRecord,
    turnId: string,
    target: TaskTurnTarget,
    at = Date.now(),
    automationInput?: AutomationFreshAdmissionInput,
  ): QueuedTurnAdmission {
    if (!durableUuid(turnId)) throw new Error("initial task turn id must be a UUID");
    let result: QueuedTurnAdmission;
    const automationEvents: AutomationEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let automationOccurrence: AutomationOccurrenceRecord | undefined;
      if (automationInput) {
        if (!Number.isSafeInteger(automationInput.capturedAt)
          || automationInput.capturedAt < 0
          || automationInput.capturedAt > at) {
          throw new Error("automation_capture_timestamp_invalid");
        }
        this.assertAutomationSchedulerFenceInTransaction(
          automationInput.schedulerOwnerId,
          automationInput.schedulerGeneration,
          at,
        );
        automationOccurrence = this.getAutomationOccurrence(automationInput.occurrenceId);
        const automationRevision = automationOccurrence
          ? this.getAutomationRevision(automationOccurrence.automationId, automationOccurrence.definitionRevision)
          : undefined;
        if (!automationOccurrence
          || automationOccurrence.targetKind !== "fresh_task"
          || automationOccurrence.status !== "preparing"
          || automationOccurrence.dispatchState !== "not_dispatched"
          || automationRevision?.snapshot.targetKind !== "fresh_task"
          || automationRevision.snapshot.digests.templateDigest !== automationOccurrence.templateDigest) {
          throw new Error("automation_occurrence_admission_invalid");
        }
        run.revision = Math.max(1, run.revision ?? 0);
        run.createdByCommandId = automationInput.taskCommandId;
        run.automation = {
          automationId: automationOccurrence.automationId,
          definitionRevision: automationOccurrence.definitionRevision,
          occurrenceId: automationOccurrence.occurrenceId,
          trigger: automationOccurrence.trigger,
          scheduledFor: automationOccurrence.scheduledFor,
          scheduledUtc: automationOccurrence.scheduledUtc,
          capturedAt: automationInput.capturedAt,
          targetKind: "fresh_task",
          templateDigest: automationOccurrence.templateDigest,
          selectorDigest: automationOccurrence.selectorDigest,
          taskSnapshotDigest: automationInput.taskSnapshotDigest,
        };
        if (automationInput.projectRecord) {
          const project = automationInput.projectRecord;
          if (run.projectId !== project.id || run.cwd !== project.root || project.trust !== "trusted") {
            throw new Error("automation_prepared_project_mismatch");
          }
          const existingProject = this.getProject(project.id);
          if (existingProject && canonicalJson(existingProject) !== canonicalJson(project)) {
            throw new Error("automation_prepared_project_conflict");
          }
          this.saveProject(project);
        }
        this.saveTaskReferencesInTransaction(automationInput.referenceRecords ?? []);
      }
      this.saveRun(run);
      const control = this.ensureTaskControlInTransaction(run.id, at);
      const context = this.ensureTaskContextInTransaction(run, at);
      const goal = this.getActiveTaskGoal(run.id);
      if (control.active_turn_id) throw new Error("task already has an active control turn");
      const generation = this.beginExecutionGeneration({
        taskId: run.id,
        graph: run.graph,
        lastEventSeq: this.currentEventSeq(run.id),
        observed: { boundary: "task-started", turnId },
        scheduler: { mode: "graph" },
        at,
      }).runtime.generation;
      const ordinal = control.next_turn_ordinal;
      this.db.prepare(`
        INSERT INTO task_turns(
          turn_id, task_id, ordinal, queue_item_id, node_id, generation,
          status, dispatch_state, prompt_sha256, provider, model, effort,
          context_revision_id, goal_id, operator_prompt,
          context_replay_required, context_replay_from_seq, context_replay_to_seq,
          context_replay_sha256, usage_baseline_input, usage_baseline_output,
          started_at
        ) VALUES (?, ?, ?, NULL, ?, ?, 'admitted', 'not_dispatched', ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?)
      `).run(
        turnId,
        run.id,
        ordinal,
        target.nodeId,
        generation,
        sha256(run.prompt),
        target.provider ?? null,
        target.model ?? null,
        target.effort ?? null,
        context.active_revision_id,
        goal?.goalId ?? null,
        run.prompt,
        run.totalUsage.inputTokens,
        run.totalUsage.outputTokens,
        at,
      );
      this.db.prepare(`
        UPDATE task_control
        SET active_turn_id = ?, next_turn_ordinal = ?, blocked_reason = NULL, updated_at = ?
        WHERE task_id = ?
      `).run(turnId, ordinal + 1, at, run.id);
      const event = this.appendTaskEventInTransaction(run.id, {
        type: "turn-state",
        turnId,
        status: "admitted",
        nodeId: target.nodeId,
        contextRevisionId: context.active_revision_id,
        ...(goal ? { goalId: goal.goalId } : {}),
        ts: at,
      }, at, turnId);
      this.db.prepare("UPDATE task_turns SET start_seq = ? WHERE turn_id = ?")
        .run(event.seq, turnId);
      if (automationOccurrence && automationInput) {
        const admittedOccurrence: AutomationOccurrenceRecord = {
          ...automationOccurrence,
          status: "admitted",
          taskId: run.id,
          taskCommandId: automationInput.taskCommandId,
          turnId,
          taskSnapshotDigest: automationInput.taskSnapshotDigest,
          capturedAt: automationInput.capturedAt,
          schedulerOwnerId: automationInput.schedulerOwnerId,
          schedulerGeneration: automationInput.schedulerGeneration,
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          updatedAt: at,
        };
        this.updateAutomationOccurrenceInTransaction(admittedOccurrence);
        this.db.prepare("DELETE FROM automation_occurrence_preparations WHERE occurrence_id = ?")
          .run(admittedOccurrence.occurrenceId);
        automationEvents.push(this.appendAutomationEventInTransaction(automationOccurrence.automationId, {
          type: "occurrence-state",
          occurrenceId: automationOccurrence.occurrenceId,
          definitionRevision: automationOccurrence.definitionRevision,
          trigger: automationOccurrence.trigger,
          scheduledFor: automationOccurrence.scheduledFor,
          status: "admitted",
          taskId: run.id,
          turnId,
          ts: at,
        }, { occurrenceId: automationOccurrence.occurrenceId, at }));
        const intent = {
          type: "task.start" as const,
          prompt: run.prompt,
          graph: run.graph,
          ...(run.projectId ? { projectId: run.projectId } : {}),
        };
        const inserted = this.db.prepare(`
          INSERT OR IGNORE INTO task_commands(
            command_id, task_id, actor, expected_revision, intent_type, intent_json,
            status, revision_before, revision_after, http_status, result_json,
            created_at, completed_at
          ) VALUES (?, ?, 'automation-scheduler', 0, 'task.start', ?,
            'applied', 0, ?, 201, ?, ?, ?)
        `).run(
          automationInput.taskCommandId,
          run.id,
          JSON.stringify(intent),
          run.revision ?? 1,
          JSON.stringify({
            runId: run.id,
            turnId,
            automationId: automationOccurrence.automationId,
            occurrenceId: automationOccurrence.occurrenceId,
            referenceIds: run.referenceIds ?? [],
            ...(run.extensions ? { catalogDigest: run.extensions.digest } : {}),
            ...(run.mcp ? { mcpDigest: run.mcp.digest } : {}),
            ...(run.plugins ? { pluginDigest: run.plugins.digest } : {}),
            ...(run.agentProfiles ? { agentProfileDigest: run.agentProfiles.digest } : {}),
          }),
          at,
          at,
        );
        if (inserted.changes !== 1) throw new Error("automation_task_command_id_conflict");
      }
      const turn = this.getTaskTurn(turnId);
      if (!turn) throw new Error("initial task turn disappeared");
      result = {
        item: {
          queueItemId: turnId,
          taskId: run.id,
          ordinal: 0,
          nodeId: target.nodeId,
          sessionKey: `${run.id}:${target.nodeId}`,
          prompt: run.prompt,
          promptSha256: sha256(run.prompt),
          referenceIds: run.referenceIds ?? [],
          extensionInvocationIds: run.activeExtensionInvocationIds ?? [],
          graphExtensionInvocationIds: run.graphExtensionInvocationIds ?? {},
          extensionImplicit: run.activeExtensionImplicit ?? "allow",
          contextRevisionId: context.active_revision_id,
          ...(goal ? { goalId: goal.goalId } : {}),
          status: "admitted",
          admittedTurnId: turnId,
          createdByCommandId: run.createdByCommandId ?? turnId,
          createdAt: at,
          updatedAt: at,
        },
        turn,
        run,
        events: [event],
        ...(automationEvents.length ? { automationEvents } : {}),
      };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    this.publishAutomationEvents(result.automationEvents ?? []);
    return result;
  }

  beginDirectTaskTurn(
    run: RunRecord,
    turnId: string,
    prompt: string,
    target: TaskTurnTarget,
    at = Date.now(),
  ): { turn: TaskTurnRecord; run: RunRecord; events: TaskEventEnvelope[] } {
    if (!durableUuid(turnId)) throw new Error("continued task turn id must be a UUID");
    let result: { turn: TaskTurnRecord; run: RunRecord; events: TaskEventEnvelope[] };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const control = this.ensureTaskControlInTransaction(run.id, at);
      const context = this.ensureTaskContextInTransaction(run, at);
      const contextRevision = this.getTaskContextRevision(context.active_revision_id);
      if (!contextRevision) throw new Error("active task context disappeared");
      const goal = this.getActiveTaskGoal(run.id);
      if (control.active_turn_id || run.status === "running") {
        throw new Error("task already has an active turn");
      }
      const generation = this.beginExecutionGeneration({
        taskId: run.id,
        graph: run.graph,
        lastEventSeq: this.currentEventSeq(run.id),
        observed: { boundary: "turn-continued", turnId, nodeId: target.nodeId },
        scheduler: { mode: "unsupported", reason: "native_continuation_frontier_not_captured" },
        at,
      }).runtime.generation;
      run.status = "running";
      run.endedAt = undefined;
      run.updatedAt = at;
      delete run.error;
      this.saveRun(run);
      const ordinal = control.next_turn_ordinal;
      const replay = this.contextReplayPlan(run.id, contextRevision, target.contextReplayRequired === true);
      this.db.prepare(`
        INSERT INTO task_turns(
          turn_id, task_id, ordinal, queue_item_id, node_id, generation,
          status, dispatch_state, prompt_sha256, provider, model, effort,
          context_revision_id, goal_id, operator_prompt,
          context_replay_required, context_replay_from_seq, context_replay_to_seq,
          context_replay_sha256, usage_baseline_input, usage_baseline_output,
          started_at
        ) VALUES (?, ?, ?, NULL, ?, ?, 'admitted', 'not_dispatched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        turnId,
        run.id,
        ordinal,
        target.nodeId,
        generation,
        sha256(prompt),
        target.provider ?? null,
        target.model ?? null,
        target.effort ?? null,
        context.active_revision_id,
        goal?.goalId ?? null,
        prompt,
        replay.required,
        replay.fromSeq,
        replay.toSeq,
        replay.sha256,
        run.totalUsage.inputTokens,
        run.totalUsage.outputTokens,
        at,
      );
      this.db.prepare(`
        UPDATE task_control
        SET active_turn_id = ?, next_turn_ordinal = ?, blocked_reason = NULL, updated_at = ?
        WHERE task_id = ?
      `).run(turnId, ordinal + 1, at, run.id);
      const event = this.appendTaskEventInTransaction(run.id, {
        type: "turn-state",
        turnId,
        status: "admitted",
        nodeId: target.nodeId,
        contextRevisionId: context.active_revision_id,
        ...(goal ? { goalId: goal.goalId } : {}),
        ts: at,
      }, at, turnId);
      this.db.prepare("UPDATE task_turns SET start_seq = ? WHERE turn_id = ?")
        .run(event.seq, turnId);
      const turn = this.getTaskTurn(turnId);
      if (!turn) throw new Error("continued task turn disappeared");
      result = { turn, run, events: [event] };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  admitQueuedPrompt(
    taskId: string,
    queueItemId: string,
    target: TaskTurnTarget,
    at = Date.now(),
  ): QueuedTurnAdmission | undefined {
    let result: QueuedTurnAdmission | undefined;
    const automationEvents: AutomationEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const control = this.ensureTaskControlInTransaction(taskId, at);
      const run = this.getRun(taskId);
      const row = this.db.prepare(`
        SELECT * FROM prompt_queue
        WHERE task_id = ? AND status = 'queued'
        ORDER BY ordinal LIMIT 1
      `).get(taskId) as PromptQueueRow | undefined;
      const runtime = this.getTaskRuntime(taskId);
      // A fresh mission retargets the queued message onto a write-capable seat
      // and a brand-new session, and records that retarget durably before the
      // admission checks read the row. The operator's message is never
      // rewritten — only the lane that will hear it.
      if (run && row && row.queue_item_id === queueItemId && target.freshMission && target.sessionKey
        && continuationSeatKind(run.graph, target.nodeId) === "execute") {
        this.db.prepare(`
          UPDATE prompt_queue SET node_id = ?, session_key = ? WHERE queue_item_id = ?
        `).run(target.nodeId, target.sessionKey, queueItemId);
        row.node_id = target.nodeId;
        row.session_key = target.sessionKey;
      }
      if (
        !run
        || !row
        || row.queue_item_id !== queueItemId
        || row.node_id !== target.nodeId
        || control.queue_mode !== "running"
        || control.active_turn_id !== null
        || control.blocked_reason !== null
        || run.status === "running"
        || run.status === "interrupted"
        || runtime?.recoveryState === "needs_operator"
      ) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const session = this.getAgentSession(row.session_key);
      const activeGoal = this.getActiveTaskGoal(taskId);
      const revision = row.context_revision_id
        ? this.getTaskContextRevision(row.context_revision_id)
        : undefined;
      const fixed = run.graph.nodes.find((node) => node.id === row.node_id);
      const replayTarget = revision?.dispatchMode === "fresh_replay"
        && this.nodeHasFreshReplayTarget(fixed);
      // A fresh mission has no session by definition: that is why it exists.
      // Blocking it here is precisely the silent dead end §6c named.
      const freshMission = target.freshMission === true
        && continuationSeatKind(run.graph, row.node_id) === "execute";
      if ((!session && !replayTarget && !freshMission)
        || (session && (session.runId !== taskId || session.nodeId !== row.node_id))) {
        this.db.prepare(`
          UPDATE task_control SET blocked_reason = 'session_unavailable', updated_at = ? WHERE task_id = ?
        `).run(at, taskId);
        this.db.exec("COMMIT");
        return undefined;
      }
      if (target.contextReplayRequired && !revision) {
        this.db.prepare(`
          UPDATE task_control SET blocked_reason = 'context_replay_unsupported', updated_at = ? WHERE task_id = ?
        `).run(at, taskId);
        this.db.exec("COMMIT");
        return undefined;
      }
      const replay = revision
        ? this.contextReplayPlan(taskId, revision, target.contextReplayRequired === true)
        : { required: 0 as const, fromSeq: null, toSeq: null, sha256: null };
      const turnId = randomUUID();
      const generation = this.beginExecutionGeneration({
        taskId,
        graph: run.graph,
        lastEventSeq: this.currentEventSeq(taskId),
        observed: { boundary: "prompt-admitted", queueItemId, turnId, nodeId: row.node_id },
        scheduler: { mode: "unsupported", reason: "native_continuation_frontier_not_captured" },
        at,
      }).runtime.generation;
      const referenceIds = JSON.parse(row.reference_ids_json) as string[];
      run.referenceIds = [...new Set([...(run.referenceIds ?? []), ...referenceIds])];
      run.activeExtensionInvocationIds = JSON.parse(row.extension_invocation_ids_json) as string[];
      run.graphExtensionInvocationIds = {
        ...(run.graphExtensionInvocationIds ?? {}),
        ...(JSON.parse(row.graph_extension_invocation_ids_json) as Record<string, string[]>),
      };
      run.activeExtensionImplicit = row.extension_implicit;
      run.status = "running";
      run.endedAt = undefined;
      run.updatedAt = at;
      delete run.error;
      this.saveRun(run);
      const ordinal = control.next_turn_ordinal;
      this.db.prepare(`
        INSERT INTO task_turns(
          turn_id, task_id, ordinal, queue_item_id, node_id, generation,
          status, dispatch_state, prompt_sha256, provider, model, effort,
          context_revision_id, goal_id, operator_prompt,
          context_replay_required, context_replay_from_seq, context_replay_to_seq,
          context_replay_sha256, usage_baseline_input, usage_baseline_output,
          started_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'admitted', 'not_dispatched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        turnId,
        taskId,
        ordinal,
        queueItemId,
        row.node_id,
        generation,
        row.prompt_sha256,
        target.provider ?? null,
        target.model ?? null,
        target.effort ?? null,
        row.context_revision_id,
        activeGoal?.goalId ?? null,
        row.prompt,
        replay.required,
        replay.fromSeq,
        replay.toSeq,
        replay.sha256,
        run.totalUsage.inputTokens,
        run.totalUsage.outputTokens,
        at,
      );
      this.db.prepare(`
        UPDATE prompt_queue
        SET status = 'admitted', admitted_turn_id = ?, goal_id = ?, updated_at = ?
        WHERE queue_item_id = ? AND status = 'queued'
      `).run(turnId, activeGoal?.goalId ?? null, at, queueItemId);
      this.db.prepare(`
        UPDATE task_control
        SET active_turn_id = ?, next_turn_ordinal = ?, blocked_reason = NULL, updated_at = ?
        WHERE task_id = ?
      `).run(turnId, ordinal + 1, at, taskId);
      const admitted = this.appendTaskEventInTransaction(taskId, {
        type: "prompt-queue",
        action: "admitted",
        queueItemId,
        ordinal: row.ordinal,
        nodeId: row.node_id,
        turnId,
        ...(row.context_revision_id ? { contextRevisionId: row.context_revision_id } : {}),
        ...(activeGoal ? { goalId: activeGoal.goalId } : {}),
        ts: at,
      }, at, turnId);
      const state = this.appendTaskEventInTransaction(taskId, {
        type: "turn-state",
        turnId,
        queueItemId,
        status: "admitted",
        nodeId: row.node_id,
        ...(row.context_revision_id ? { contextRevisionId: row.context_revision_id } : {}),
        ...(activeGoal ? { goalId: activeGoal.goalId } : {}),
        ts: at,
      }, at, turnId);
      this.db.prepare("UPDATE task_turns SET start_seq = ? WHERE turn_id = ?")
        .run(admitted.seq, turnId);
      const item = this.getPromptQueueItem(queueItemId);
      const turn = this.getTaskTurn(turnId);
      if (!item || !turn) throw new Error("admitted queued turn disappeared");
      const automationRow = this.db.prepare(`
        SELECT record_json FROM automation_occurrences
        WHERE queue_item_id = ? AND target_kind = 'existing_task'
      `).get(queueItemId) as JsonRow | undefined;
      if (automationRow) {
        const occurrence = JSON.parse(automationRow.record_json) as AutomationOccurrenceRecord;
        if (occurrence.status !== "admitted" || occurrence.taskId !== taskId) {
          throw new Error("automation occurrence queue ownership is inconsistent");
        }
        const updatedOccurrence: AutomationOccurrenceRecord = {
          ...occurrence,
          turnId,
          startedAt: occurrence.startedAt ?? at,
          updatedAt: at,
        };
        this.updateAutomationOccurrenceInTransaction(updatedOccurrence);
        automationEvents.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
          type: "occurrence-state",
          occurrenceId: occurrence.occurrenceId,
          definitionRevision: occurrence.definitionRevision,
          trigger: occurrence.trigger,
          scheduledFor: occurrence.scheduledFor,
          status: "admitted",
          taskId,
          queueItemId,
          turnId,
          ts: at,
        }, { occurrenceId: occurrence.occurrenceId, at }));
      }
      result = {
        item,
        turn,
        run,
        events: [admitted, state],
        ...(automationEvents.length ? { automationEvents } : {}),
      };
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (result) {
      this.publishTaskEvents(result.events);
      this.publishAutomationEvents(result.automationEvents ?? []);
    }
    return result;
  }

  markTaskTurnDispatched(taskId: string, turnId: string, at = Date.now()): TaskEventEnvelope[] {
    let events: TaskEventEnvelope[] = [];
    const automationEvents: AutomationEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turn = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
        .get(turnId) as TaskTurnRow | undefined;
      if (!turn || turn.task_id !== taskId || turn.status !== "admitted" || turn.dispatch_state !== "not_dispatched") {
        throw new Error("task turn is not safely dispatchable");
      }
      this.db.prepare(`
        UPDATE task_turns SET status = 'running', dispatch_state = 'in_flight', started_at = ?
        WHERE turn_id = ? AND status = 'admitted' AND dispatch_state = 'not_dispatched'
      `).run(at, turnId);
      if (turn.queue_item_id) {
        this.db.prepare(`
          UPDATE prompt_queue SET status = 'running', updated_at = ?
          WHERE queue_item_id = ? AND status = 'admitted'
        `).run(at, turn.queue_item_id);
      }
      const automationRow = turn.queue_item_id
        ? this.db.prepare(`
            SELECT record_json FROM automation_occurrences
            WHERE queue_item_id = ? AND target_kind = 'existing_task'
          `).get(turn.queue_item_id) as JsonRow | undefined
        : this.db.prepare(`
            SELECT record_json FROM automation_occurrences
            WHERE task_id = ? AND target_kind = 'fresh_task' AND status = 'admitted'
          `).get(taskId) as JsonRow | undefined;
      const automationOccurrence = automationRow
        ? JSON.parse(automationRow.record_json) as AutomationOccurrenceRecord
        : undefined;
      if (automationOccurrence) {
        if (automationOccurrence.turnId !== turnId
          || automationOccurrence.taskId !== taskId
          || automationOccurrence.status !== "admitted") {
          throw new Error("automation occurrence turn ownership is inconsistent");
        }
        if (automationOccurrence.capturedAt === undefined || !automationOccurrence.taskSnapshotDigest) {
          throw new Error("automation occurrence snapshot provenance is incomplete");
        }
        if (!automationOccurrence.schedulerOwnerId || automationOccurrence.schedulerGeneration === undefined) {
          throw new Error("automation occurrence scheduler fence is missing");
        }
        // The scheduler fence owns only pre-admission capture/commit. Once the
        // occurrence, deterministic task command, queue/turn, and snapshot are
        // atomically linked, that ownership tuple—not an expiring lease—owns
        // provider dispatch. This also permits exact restart of a proven
        // admitted/not-dispatched fresh turn under a newer scheduler generation.
        const capturedAt = automationOccurrence.capturedAt;
        const taskSnapshotDigest = automationOccurrence.taskSnapshotDigest;
        const runningOccurrence: AutomationOccurrenceRecord = {
          ...automationOccurrence,
          status: "running",
          dispatchState: "in_flight",
          dispatchedAt: at,
          updatedAt: at,
        };
        this.updateAutomationOccurrenceInTransaction(runningOccurrence);
        const automationRun = this.getRun(taskId);
        if (automationRun?.automation?.occurrenceId === runningOccurrence.occurrenceId) {
          automationRun.automation = { ...automationRun.automation, dispatchedAt: at };
          automationRun.updatedAt = at;
          this.saveRun(automationRun);
        }
        events.push(this.appendTaskEventInTransaction(taskId, {
          type: "automation-origin",
          automationId: runningOccurrence.automationId,
          definitionRevision: runningOccurrence.definitionRevision,
          occurrenceId: runningOccurrence.occurrenceId,
          trigger: runningOccurrence.trigger,
          scheduledFor: runningOccurrence.scheduledFor,
          scheduledUtc: runningOccurrence.scheduledUtc,
          capturedAt,
          dispatchedAt: at,
          targetKind: runningOccurrence.targetKind,
          templateDigest: runningOccurrence.templateDigest,
          selectorDigest: runningOccurrence.selectorDigest,
          taskSnapshotDigest,
          ts: at,
        }, at, turnId));
        automationEvents.push(this.appendAutomationEventInTransaction(runningOccurrence.automationId, {
          type: "occurrence-state",
          occurrenceId: runningOccurrence.occurrenceId,
          definitionRevision: runningOccurrence.definitionRevision,
          trigger: runningOccurrence.trigger,
          scheduledFor: runningOccurrence.scheduledFor,
          status: "running",
          taskId,
          ...(runningOccurrence.queueItemId ? { queueItemId: runningOccurrence.queueItemId } : {}),
          turnId,
          ts: at,
        }, { occurrenceId: runningOccurrence.occurrenceId, at }));
      }
      events.push(
        this.appendTaskEventInTransaction(taskId, {
          type: "turn-state",
          turnId,
          ...(turn.queue_item_id ? { queueItemId: turn.queue_item_id } : {}),
          status: "dispatching",
          nodeId: turn.node_id,
          ...(turn.context_revision_id ? { contextRevisionId: turn.context_revision_id } : {}),
          ...(turn.goal_id ? { goalId: turn.goal_id } : {}),
          ts: at,
        }, at, turnId),
        this.appendTaskEventInTransaction(taskId, {
          type: "turn-state",
          turnId,
          ...(turn.queue_item_id ? { queueItemId: turn.queue_item_id } : {}),
          status: "running",
          nodeId: turn.node_id,
          ...(turn.context_revision_id ? { contextRevisionId: turn.context_revision_id } : {}),
          ...(turn.goal_id ? { goalId: turn.goal_id } : {}),
          ts: at,
        }, at, turnId),
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    this.publishAutomationEvents(automationEvents);
    return events;
  }

  recordTurnInterruptSent(
    taskId: string,
    turnId: string,
    commandId: string,
    at = Date.now(),
  ): TaskEventEnvelope | undefined {
    let event: TaskEventEnvelope | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turn = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
        .get(turnId) as TaskTurnRow | undefined;
      if (turn?.task_id === taskId && turn.status === "cancelling") {
        event = this.appendTaskEventInTransaction(taskId, {
          type: "turn-control",
          turnId,
          action: "interrupt-sent",
          commandId,
          ts: at,
        }, at, turnId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (event) this.publishTaskEvents([event]);
    return event;
  }

  settleTaskTurn(input: TaskTurnSettlement): TaskEventEnvelope[] {
    const at = input.at ?? Date.now();
    let events: TaskEventEnvelope[] = [];
    const automationEvents: AutomationEventEnvelope[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turnRow = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
        .get(input.turnId) as TaskTurnRow | undefined;
      if (!turnRow || turnRow.task_id !== input.taskId) throw new Error("task turn not found");
      if (["succeeded", "failed", "interrupted"].includes(turnRow.status)) {
        this.db.exec("COMMIT");
        return [];
      }
      const run = this.getRun(input.taskId);
      if (!run) throw new Error("task turn run not found");
      const needsOperatorEffect = this.db.prepare(`
        SELECT 1 FROM effects
        WHERE task_id = ? AND generation = ?
          AND state IN ('uncertain', 'needs_operator')
        LIMIT 1
      `).get(input.taskId, turnRow.generation);
      const recoveryState = needsOperatorEffect
        ? "needs_operator" as const
        : input.recoveryState ?? "none";
      const recoveryReason = needsOperatorEffect
        ? "steer_reconciliation_required"
        : input.reason ?? (recoveryState === "none" ? undefined : recoveryState);
      const existingRunEnd = this.db.prepare(`
        SELECT payload_json FROM run_events
        WHERE run_id = ? AND turn_id = ? AND event_type = 'run-end'
        ORDER BY seq DESC LIMIT 1
      `).get(input.taskId, input.turnId) as { payload_json: string } | undefined;
      if (!existingRunEnd) {
        events.push(this.appendTaskEventInTransaction(input.taskId, {
          type: "run-end",
          status: input.status === "succeeded" ? "ok" : "error",
          finalOutput: input.finalOutput,
          totalUsage: input.totalUsage,
          ...(input.runOutcome ? { outcome: input.runOutcome } : {}),
          ...(input.runDeliverableEvidence ? { deliverableEvidence: input.runDeliverableEvidence } : {}),
        }, at, input.turnId));
      }
      if (turnRow.goal_id) {
        const goalRow = this.db.prepare("SELECT * FROM task_goals WHERE goal_id = ? AND task_id = ?")
          .get(turnRow.goal_id, input.taskId) as TaskGoalRow | undefined;
        if (goalRow) {
          const goal = this.taskGoalRecord(goalRow);
          const elapsedKnown = turnRow.started_at !== null;
          const priorTurns = goal.usage.turns;
          goal.usage.turns += 1;
          goal.usage.inputTokens += Math.max(0, input.totalUsage.inputTokens - turnRow.usage_baseline_input);
          goal.usage.outputTokens += Math.max(0, input.totalUsage.outputTokens - turnRow.usage_baseline_output);
          goal.usage.elapsedMs += elapsedKnown ? Math.max(0, at - turnRow.started_at!) : 0;
          // A cumulative counter is known only when every contributing turn
          // came from explicit provider usage fields. Placeholder zeroes never
          // acquire provenance merely by being numeric.
          goal.usage.inputTokensKnown = priorTurns === 0
            ? input.usageKnown?.inputTokens === true
            : goal.usage.inputTokensKnown && input.usageKnown?.inputTokens === true;
          goal.usage.outputTokensKnown = priorTurns === 0
            ? input.usageKnown?.outputTokens === true
            : goal.usage.outputTokensKnown && input.usageKnown?.outputTokens === true;
          goal.usage.elapsedKnown = goal.usage.elapsedKnown && elapsedKnown;
          const exhausted = this.exhaustedGoalBudget(goal);
          const previousState = goal.state;
          if (goal.state === "active" && exhausted.length > 0) {
            goal.state = "blocked";
            goal.stateReason = `budget_exhausted:${exhausted.join(",")}`;
            events.push(this.appendTaskEventInTransaction(input.taskId, {
              type: "goal-state",
              goalId: goal.goalId,
              state: "blocked",
              previousState,
              reason: goal.stateReason,
              budgetBlocked: true,
              ts: at,
            }, at, input.turnId));
          }
          goal.updatedAt = at;
          this.db.prepare(`
            UPDATE task_goals SET state = ?, record_json = ?, updated_at = ?
            WHERE goal_id = ? AND task_id = ?
          `).run(goal.state, JSON.stringify(goal), at, goal.goalId, goal.taskId);
        }
      }
      const turnEnd = this.appendTaskEventInTransaction(input.taskId, {
        type: "turn-end",
        turnId: input.turnId,
        ...(turnRow.queue_item_id ? { queueItemId: turnRow.queue_item_id } : {}),
        status: input.status,
        ...(recoveryReason ? { reason: recoveryReason } : {}),
        finalOutput: input.finalOutput,
        totalUsage: input.totalUsage,
        recoveryState,
        ...(turnRow.context_revision_id ? { contextRevisionId: turnRow.context_revision_id } : {}),
        ...(turnRow.goal_id ? { goalId: turnRow.goal_id } : {}),
        ts: at,
      }, at, input.turnId);
      events.push(turnEnd);
      this.db.prepare(`
        UPDATE task_turns
        SET status = ?, dispatch_state = ?, end_seq = ?, ended_at = ?, reason = ?
        WHERE turn_id = ?
      `).run(
        input.status,
        recoveryState === "needs_operator" ? "uncertain" : "settled",
        turnEnd.seq,
        at,
        recoveryReason ?? null,
        input.turnId,
      );
      if (turnRow.queue_item_id) {
        this.db.prepare(`
          UPDATE prompt_queue SET status = ?, updated_at = ? WHERE queue_item_id = ?
        `).run(input.status, at, turnRow.queue_item_id);
      }
      this.db.prepare(`
        UPDATE task_control
        SET active_turn_id = NULL, blocked_reason = ?, updated_at = ?
        WHERE task_id = ? AND active_turn_id = ?
      `).run(recoveryState === "none" ? null : recoveryReason ?? recoveryState, at, input.taskId, input.turnId);
      const confirmedOperatorStop = input.status === "interrupted" && recoveryState === "none";
      run.status = input.status === "succeeded"
        ? "ok"
        : input.status === "interrupted"
          ? confirmedOperatorStop ? "stopped" : "interrupted"
          : "error";
      run.finalOutput = input.finalOutput;
      run.totalUsage = input.totalUsage;
      run.endedAt = at;
      run.updatedAt = at;
      if (recoveryReason) run.error = recoveryReason;
      else delete run.error;
      const durableRunEndPayload = existingRunEnd
        ? JSON.parse(existingRunEnd.payload_json) as Extract<TaskEventEnvelope["payload"], { type: "run-end" }>
        : events.find((event) => event.payload.type === "run-end")?.payload as
          | Extract<TaskEventEnvelope["payload"], { type: "run-end" }>
          | undefined;
      if (durableRunEndPayload) {
        const { lastSettledSeq: _lastSettledSeq, ...rawRunEnd } = durableRunEndPayload;
        if (!run.events.some((event) => event.type === "run-end" && canonicalJson(event) === canonicalJson(rawRunEnd))) {
          run.events.push(rawRunEnd as WsEvent);
        }
      }
      for (const event of events) {
        if (event.payload.type === "goal-state") run.events.push(event.payload as WsEvent);
      }
      // The engine stamps the delivery axis on its in-memory record right
      // before settlement; the settlement input is authoritative here because
      // this run copy was loaded before the stamp.
      if (input.runOutcome) run.outcome = input.runOutcome;
      if (input.runDeliverableEvidence) run.deliverableEvidence = input.runDeliverableEvidence;
      if (input.status !== "succeeded") {
        run.outcome = undefined;
        run.deliverableEvidence = undefined;
      }
      run.events.push(turnEnd.payload as WsEvent);
      this.saveRun(run);
      const executionState: RuntimeExecutionState = input.status === "succeeded"
        ? "succeeded"
        : input.status === "interrupted"
          ? confirmedOperatorStop ? "stopped" : "interrupted"
          : "failed";
      this.db.prepare(`
        UPDATE task_runtime
        SET execution_state = ?, recovery_state = ?, recovery_reason = ?, updated_at = ?
        WHERE task_id = ? AND generation = ?
      `).run(
        executionState,
        recoveryState,
        recoveryState === "none" ? null : recoveryReason ?? recoveryState,
        at,
        input.taskId,
        turnRow.generation,
      );
      if (recoveryState === "recoverable") {
        this.db.prepare(`
          UPDATE scheduler_generations SET status = 'interrupted', updated_at = ?
          WHERE task_id = ? AND generation = ? AND status = 'running'
        `).run(at, input.taskId, turnRow.generation);
        // The recovery checkpoint created at process-interruption predates the
        // authoritative control-plane turn boundary appended above. Advance
        // the verified cursor in this same transaction so the durable
        // turn-end does not make an otherwise-safe deterministic frontier
        // appear stale after restart.
        this.recordSchedulerCheckpointInTransaction({
          taskId: input.taskId,
          reason: "recoverable-turn-settled",
          lastEventSeq: turnEnd.seq,
          observed: {
            boundary: "recoverable-turn-settled",
            turnId: input.turnId,
            checkpointRestorable: true,
          },
          restorable: true,
          executionState: "interrupted",
          recoveryState: "recoverable",
          recoveryReason: recoveryReason ?? "verified_deterministic_frontier",
          at,
        });
      } else {
        this.db.prepare(`
          UPDATE execution_generations SET ended_at = ?, terminal_state = ?
          WHERE task_id = ? AND generation = ?
        `).run(at, executionState, input.taskId, turnRow.generation);
        this.db.prepare(`
          UPDATE scheduler_generations SET status = ?, updated_at = ?
          WHERE task_id = ? AND generation = ? AND status = 'running'
        `).run(input.status === "succeeded" ? "completed" : "abandoned", at, input.taskId, turnRow.generation);
      }
      if (turnRow.queue_item_id) {
        const automationRow = this.db.prepare(`
          SELECT record_json FROM automation_occurrences
          WHERE queue_item_id = ? AND target_kind = 'existing_task'
        `).get(turnRow.queue_item_id) as JsonRow | undefined;
        if (automationRow) {
          const occurrence = JSON.parse(automationRow.record_json) as AutomationOccurrenceRecord;
          if (occurrence.taskId !== input.taskId || occurrence.turnId !== input.turnId) {
            throw new Error("automation occurrence settlement ownership is inconsistent");
          }
          const status: AutomationOccurrenceRecord["status"] = recoveryState === "needs_operator"
            ? "needs_attention"
            : occurrence.status === "cancelling" && input.status === "interrupted"
              ? "cancelled"
              : input.status === "succeeded" ? "succeeded"
                : input.status === "interrupted" ? "interrupted" : "failed";
          const settledOccurrence: AutomationOccurrenceRecord = {
            ...occurrence,
            status,
            dispatchState: recoveryState === "needs_operator" ? "uncertain" : "settled",
            recoveryState: recoveryState === "none" ? "none" : recoveryState,
            outcome: automationOccurrenceOutcome(status),
            ...(input.reason ? { reason: input.reason } : {}),
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            updatedAt: at,
            endedAt: at,
          };
          this.updateAutomationOccurrenceInTransaction(settledOccurrence);
          const automation = this.getAutomation(occurrence.automationId);
          automationEvents.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
            type: "occurrence-state",
            occurrenceId: occurrence.occurrenceId,
            definitionRevision: occurrence.definitionRevision,
            trigger: occurrence.trigger,
            scheduledFor: occurrence.scheduledFor,
            status,
            taskId: input.taskId,
            queueItemId: turnRow.queue_item_id,
            turnId: input.turnId,
            ...(input.reason ? { reason: input.reason } : {}),
            ts: at,
          }, {
            occurrenceId: occurrence.occurrenceId,
            notification: automation ? this.automationNotificationSelected(automation, status) : false,
            at,
          }));
          if (automation
            && automation.status === "active"
            && automation.definitionRevision === occurrence.definitionRevision
            && automation.definition.schedule.kind === "at"
            && automation.nextFireAt === undefined) {
            const completedEvent = this.appendAutomationEventInTransaction(automation.automationId, {
              type: "automation-state",
              action: "completed",
              status: "completed",
              definitionRevision: automation.definitionRevision,
              reason: "one_shot_settled",
              ts: at,
            }, { at });
            automationEvents.push(completedEvent);
            this.saveAutomationInTransaction({
              ...automation,
              status: "completed",
              revision: automation.revision + 1,
              cursor: completedEvent.cursor,
              updatedAt: at,
            });
          }
        }
      } else if (run.automation?.targetKind === "fresh_task") {
        const automationRow = this.db.prepare(`
          SELECT record_json FROM automation_occurrences
          WHERE task_id = ? AND target_kind = 'fresh_task'
        `).get(input.taskId) as JsonRow | undefined;
        if (!automationRow) throw new Error("fresh automation occurrence link is missing");
        const occurrence = JSON.parse(automationRow.record_json) as AutomationOccurrenceRecord;
        if (occurrence.occurrenceId !== run.automation.occurrenceId || occurrence.turnId !== input.turnId) {
          throw new Error("fresh automation occurrence settlement ownership is inconsistent");
        }
        const unsettledEffects = (this.db.prepare(`
          SELECT COUNT(*) AS count FROM effects
          WHERE task_id = ? AND state IN ('prepared','in_flight','uncertain','needs_operator')
        `).get(input.taskId) as { count: number }).count;
        const status: AutomationOccurrenceRecord["status"] = unsettledEffects > 0
          || recoveryState !== "none"
          ? "needs_attention"
          : occurrence.status === "cancelling" && input.status === "interrupted"
            ? "cancelled"
            : input.status === "succeeded" ? "succeeded"
              : input.status === "interrupted" ? "interrupted" : "failed";
        const reason = unsettledEffects > 0
          ? "task_terminal_with_unsettled_effects"
          : recoveryState !== "none" ? input.reason ?? recoveryState : input.reason;
        const settledOccurrence: AutomationOccurrenceRecord = {
          ...occurrence,
          status,
          dispatchState: status === "needs_attention" ? "uncertain" : "settled",
          recoveryState: status === "needs_attention" ? "needs_operator" : "none",
          outcome: automationOccurrenceOutcome(status),
          ...(reason ? { reason } : {}),
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          updatedAt: at,
          endedAt: at,
        };
        this.updateAutomationOccurrenceInTransaction(settledOccurrence);
        const automation = this.getAutomation(occurrence.automationId);
        automationEvents.push(this.appendAutomationEventInTransaction(occurrence.automationId, {
          type: "occurrence-state",
          occurrenceId: occurrence.occurrenceId,
          definitionRevision: occurrence.definitionRevision,
          trigger: occurrence.trigger,
          scheduledFor: occurrence.scheduledFor,
          status,
          taskId: input.taskId,
          turnId: input.turnId,
          ...(reason ? { reason } : {}),
          ts: at,
        }, {
          occurrenceId: occurrence.occurrenceId,
          notification: automation ? this.automationNotificationSelected(automation, status) : false,
          at,
        }));
        if (automation
          && automation.status === "active"
          && automation.definitionRevision === occurrence.definitionRevision
          && automation.definition.schedule.kind === "at"
          && automation.nextFireAt === undefined) {
          const completedEvent = this.appendAutomationEventInTransaction(automation.automationId, {
            type: "automation-state",
            action: "completed",
            status: "completed",
            definitionRevision: automation.definitionRevision,
            reason: "one_shot_settled",
            ts: at,
          }, { at });
          automationEvents.push(completedEvent);
          this.saveAutomationInTransaction({
            ...automation,
            status: "completed",
            revision: automation.revision + 1,
            cursor: completedEvent.cursor,
            updatedAt: at,
          });
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(events);
    this.publishAutomationEvents(automationEvents);
    return events;
  }

  beginExecutionGeneration(opts: {
    taskId: string;
    graph: unknown;
    lastEventSeq?: number;
    permissionProfile?: unknown;
    budget?: unknown;
    observed?: Record<string, unknown>;
    scheduler?: { mode: "graph" } | { mode: "unsupported"; reason: string };
    at?: number;
  }): { runtime: TaskRuntimeRecord; generation: ExecutionGenerationRecord; checkpoint: ExecutionCheckpointRecord } {
    const at = opts.at ?? Date.now();
    const graphJson = canonicalJson(opts.graph);
    const graphHash = sha256(graphJson);
    // A savepoint lets task-control admission include generation creation in
    // its wider transaction while preserving this method's standalone atomicity.
    this.db.exec("SAVEPOINT begin_execution_generation");
    try {
      const previous = this.db
        .prepare("SELECT * FROM task_runtime WHERE task_id = ?")
        .get(opts.taskId) as RuntimeRow | undefined;
      const generation = (previous?.generation ?? 0) + 1;
      const schedulerRevision = (previous?.scheduler_revision ?? 0) + 1;
      const checkpointId = randomUUID();
      const plan = opts.scheduler?.mode === "graph"
        ? compileRecoverableSchedulerPlan(opts.graph)
        : {
            mode: "unsupported" as const,
            reason: opts.scheduler?.reason ?? "execution_frontier_not_captured",
          };
      const recoverablePlan = plan.mode !== "unsupported";
      const run = recoverablePlan ? this.getRun(opts.taskId) : undefined;
      if (recoverablePlan && !run) {
        throw new Error("durable scheduler task is missing its persisted input");
      }
      const initialFrontier: StructuredSchedulerFrontier | undefined = plan.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
        ? {
            protocol: "spaghedag.structured-frontier",
            version: 1,
            nodeId: plan.control.entryNodeId,
            inputs: [run!.prompt],
            valueCache: {},
            controlSteps: 0,
            loopStack: [],
          }
        : undefined;
      const initialWorkItem: SchedulerWorkItemRecord | undefined = recoverablePlan
        ? {
            taskId: opts.taskId,
            generation,
            ordinal: 1,
            nodeId: plan.mode === DURABLE_SCHEDULER_MODE
              ? plan.nodeIds[0] as string
              : plan.control.entryNodeId,
            status: "pending",
            inputs: [run!.prompt],
          }
        : undefined;
      const state: ExecutionCheckpointState = {
        protocol: EXECUTION_CHECKPOINT_PROTOCOL,
        version: EXECUTION_CHECKPOINT_VERSION,
        taskId: opts.taskId,
        generation,
        graphHash,
        schedulerRevision,
        observational: !recoverablePlan,
        observed: opts.observed ?? { boundary: "task-started" },
        unsettledEffectIds: [],
        ...(recoverablePlan
          ? {
              scheduler: {
                mode: plan.mode,
                status: "running",
                plan,
                workItems: initialWorkItem ? [initialWorkItem] : [],
                ...(initialFrontier ? { frontier: initialFrontier } : {}),
              },
            }
          : {}),
      };
      this.db.prepare(`
        INSERT INTO execution_generations(
          task_id, generation, graph_hash, graph_json, engine_version,
          context_revision, permission_profile_json, budget_json, created_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
      `).run(
        opts.taskId,
        generation,
        graphHash,
        graphJson,
        "spaghedag-engine/0.1",
        canonicalJson(opts.permissionProfile ?? {}),
        canonicalJson(opts.budget ?? {}),
        at,
      );
      this.db.prepare(`
        INSERT INTO scheduler_generations(
          task_id, generation, mode, status, plan_json,
          frontier_json, unavailable_reason, created_at, updated_at
        ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)
      `).run(
        opts.taskId,
        generation,
        plan.mode,
        canonicalJson(plan),
        initialFrontier ? canonicalJson(initialFrontier) : null,
        plan.mode === "unsupported" ? plan.reason : null,
        at,
        at,
      );
      if (initialWorkItem) {
        this.db.prepare(`
          INSERT INTO scheduler_work_items(
            task_id, generation, ordinal, node_id, status, inputs_json
          ) VALUES (?, ?, 1, ?, 'pending', ?)
        `).run(
          opts.taskId,
          generation,
          initialWorkItem.nodeId,
          canonicalJson(initialWorkItem.inputs),
        );
      }
      this.db.prepare(`
        INSERT INTO task_runtime(
          task_id, generation, execution_state, recovery_state,
          recovery_reason, scheduler_revision, current_checkpoint_id,
          graph_hash, created_at, updated_at
        ) VALUES (?, ?, 'running', 'none', NULL, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          generation = excluded.generation,
          execution_state = excluded.execution_state,
          recovery_state = excluded.recovery_state,
          recovery_reason = NULL,
          scheduler_revision = excluded.scheduler_revision,
          current_checkpoint_id = excluded.current_checkpoint_id,
          graph_hash = excluded.graph_hash,
          updated_at = excluded.updated_at
      `).run(
        opts.taskId,
        generation,
        schedulerRevision,
        checkpointId,
        graphHash,
        previous?.created_at ?? at,
        at,
      );
      this.db.prepare(`
        INSERT INTO execution_checkpoints(
          checkpoint_id, task_id, generation, ordinal, scheduler_revision,
          schema_version, reason, restorable, coverage_json, state_json,
          state_hash, last_event_seq, created_at
        ) VALUES (?, ?, ?, 1, ?, 1, 'task-started', ?, ?, ?, ?, ?, ?)
      `).run(
        checkpointId,
        opts.taskId,
        generation,
        schedulerRevision,
        recoverablePlan ? 1 : 0,
        canonicalJson(recoverablePlan
          ? plan.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
            ? DURABLE_STRUCTURED_CHECKPOINT_COVERAGE
            : DURABLE_LINEAR_CHECKPOINT_COVERAGE
          : OBSERVATIONAL_CHECKPOINT_COVERAGE),
        canonicalJson(state),
        checkpointStateHash(state),
        Math.max(0, opts.lastEventSeq ?? 0),
        at,
      );
      const runtime = this.getTaskRuntime(opts.taskId);
      const generationRecord = this.listExecutionGenerations(opts.taskId).at(-1);
      const checkpoint = this.getExecutionCheckpoint(checkpointId);
      if (!runtime || !generationRecord || !checkpoint) throw new Error("execution generation was not persisted");
      this.db.exec("RELEASE SAVEPOINT begin_execution_generation");
      return { runtime, generation: generationRecord, checkpoint };
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT begin_execution_generation");
      this.db.exec("RELEASE SAVEPOINT begin_execution_generation");
      throw error;
    }
  }

  getTaskRuntime(taskId: string): TaskRuntimeRecord | undefined {
    const row = this.db.prepare("SELECT * FROM task_runtime WHERE task_id = ?").get(taskId) as
      | RuntimeRow
      | undefined;
    return row ? taskRuntimeRecord(row) : undefined;
  }

  listExecutionGenerations(taskId: string): ExecutionGenerationRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM execution_generations WHERE task_id = ? ORDER BY generation")
      .all(taskId) as unknown as GenerationRow[];
    return rows.map(executionGenerationRecord);
  }

  getExecutionCheckpoint(checkpointId: string): ExecutionCheckpointRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM execution_checkpoints WHERE checkpoint_id = ?")
      .get(checkpointId) as CheckpointRow | undefined;
    return row ? executionCheckpointRecord(row) : undefined;
  }

  listExecutionCheckpoints(taskId: string): ExecutionCheckpointRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM execution_checkpoints WHERE task_id = ? ORDER BY generation, ordinal")
      .all(taskId) as unknown as CheckpointRow[];
    return rows.map(executionCheckpointRecord);
  }

  getSchedulerGeneration(
    taskId: string,
    generation?: number,
  ): SchedulerGenerationRecord | undefined {
    const row = generation === undefined
      ? this.db.prepare(`
          SELECT * FROM scheduler_generations
          WHERE task_id = ? ORDER BY generation DESC LIMIT 1
        `).get(taskId)
      : this.db.prepare(`
          SELECT * FROM scheduler_generations
          WHERE task_id = ? AND generation = ?
        `).get(taskId, generation);
    return row ? schedulerGenerationRecord(row as unknown as SchedulerGenerationRow) : undefined;
  }

  listSchedulerGenerations(taskId: string): SchedulerGenerationRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM scheduler_generations
      WHERE task_id = ? ORDER BY generation
    `).all(taskId) as unknown as SchedulerGenerationRow[];
    return rows.map(schedulerGenerationRecord);
  }

  listSchedulerWorkItems(taskId: string, generation?: number): SchedulerWorkItemRecord[] {
    const activeGeneration = generation ?? this.getTaskRuntime(taskId)?.generation;
    if (activeGeneration === undefined) return [];
    const rows = this.db.prepare(`
      SELECT * FROM scheduler_work_items
      WHERE task_id = ? AND generation = ? ORDER BY ordinal
    `).all(taskId, activeGeneration) as unknown as SchedulerWorkItemRow[];
    return rows.map(schedulerWorkItemRecord);
  }

  private currentEventSeq(taskId: string): number {
    return (this.db.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?
    `).get(taskId) as { seq: number }).seq;
  }

  private pendingApprovalIds(taskId: string): string[] {
    const pending = new Set<string>();
    for (const event of this.listRunEvents(taskId)) {
      if (event.type === "approval-request") pending.add(event.requestId);
      if (event.type === "approval-resolved") pending.delete(event.requestId);
    }
    return [...pending].sort();
  }

  /** Caller must already hold a write transaction. */
  private recordSchedulerCheckpointInTransaction(opts: {
    taskId: string;
    reason: string;
    lastEventSeq: number;
    observed: Record<string, unknown>;
    restorable: boolean;
    executionState: RuntimeExecutionState;
    recoveryState: RuntimeRecoveryState;
    recoveryReason?: string;
    terminal?: boolean;
    at: number;
  }): ExecutionCheckpointRecord {
    const runtimeRow = this.db.prepare(`
      SELECT * FROM task_runtime WHERE task_id = ?
    `).get(opts.taskId) as RuntimeRow | undefined;
    if (!runtimeRow) throw new Error("task has no runtime generation");
    const schedulerRow = this.db.prepare(`
      SELECT * FROM scheduler_generations WHERE task_id = ? AND generation = ?
    `).get(opts.taskId, runtimeRow.generation) as SchedulerGenerationRow | undefined;
    if (!schedulerRow || schedulerRow.mode === "unsupported") {
      throw new Error("task has no recoverable scheduler generation");
    }
    const scheduler = schedulerGenerationRecord(schedulerRow);
    if (scheduler.plan.mode === "unsupported" || scheduler.plan.mode !== scheduler.mode) {
      throw new Error("recoverable scheduler plan is invalid");
    }
    const workItems = this.listSchedulerWorkItems(opts.taskId, runtimeRow.generation);
    const effectRows = this.db.prepare(`
      SELECT effect_id FROM effects WHERE task_id = ? AND generation = ? ORDER BY effect_id
    `).all(opts.taskId, runtimeRow.generation) as unknown as Array<{ effect_id: string }>;
    if (opts.restorable && effectRows.length > 0) {
      throw new Error("a scheduler checkpoint with effects cannot be marked restorable");
    }
    if (opts.restorable && this.pendingApprovalIds(opts.taskId).length > 0) {
      throw new Error("a scheduler checkpoint with a pending approval cannot be marked restorable");
    }
    const schedulerRevision = runtimeRow.scheduler_revision + 1;
    const state: ExecutionCheckpointState = {
      protocol: EXECUTION_CHECKPOINT_PROTOCOL,
      version: EXECUTION_CHECKPOINT_VERSION,
      taskId: opts.taskId,
      generation: runtimeRow.generation,
      graphHash: runtimeRow.graph_hash,
      schedulerRevision,
      observational: false,
      observed: opts.observed,
      unsettledEffectIds: effectRows.map((row) => row.effect_id),
      scheduler: {
        mode: scheduler.mode,
        status: scheduler.status,
        plan: scheduler.plan,
        workItems,
        ...(scheduler.frontier ? { frontier: scheduler.frontier } : {}),
      },
    };
    const ordinal = (this.db.prepare(`
      SELECT COALESCE(MAX(ordinal), 0) AS ordinal
      FROM execution_checkpoints WHERE task_id = ? AND generation = ?
    `).get(opts.taskId, runtimeRow.generation) as { ordinal: number }).ordinal + 1;
    const checkpointId = randomUUID();
    this.db.prepare(`
      INSERT INTO execution_checkpoints(
        checkpoint_id, task_id, generation, ordinal, scheduler_revision,
        schema_version, reason, restorable, coverage_json, state_json,
        state_hash, last_event_seq, created_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      checkpointId,
      opts.taskId,
      runtimeRow.generation,
      ordinal,
      schedulerRevision,
      opts.reason,
      opts.restorable ? 1 : 0,
      canonicalJson(scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
        ? DURABLE_STRUCTURED_CHECKPOINT_COVERAGE
        : DURABLE_LINEAR_CHECKPOINT_COVERAGE),
      canonicalJson(state),
      checkpointStateHash(state),
      Math.max(0, opts.lastEventSeq),
      opts.at,
    );
    this.db.prepare(`
      UPDATE task_runtime
      SET execution_state = ?, recovery_state = ?, recovery_reason = ?,
          scheduler_revision = ?, current_checkpoint_id = ?, updated_at = ?
      WHERE task_id = ?
    `).run(
      opts.executionState,
      opts.recoveryState,
      opts.recoveryReason ?? null,
      schedulerRevision,
      checkpointId,
      opts.at,
      opts.taskId,
    );
    if (opts.terminal) {
      this.db.prepare(`
        UPDATE execution_generations
        SET ended_at = ?, terminal_state = ?
        WHERE task_id = ? AND generation = ?
      `).run(opts.at, opts.executionState, opts.taskId, runtimeRow.generation);
    }
    const checkpoint = this.getExecutionCheckpoint(checkpointId);
    if (!checkpoint) throw new Error("scheduler checkpoint was not persisted");
    return checkpoint;
  }

  beginSchedulerWorkItem(taskId: string, at = Date.now()): SchedulerWorkStart {
    let result: SchedulerWorkStart;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runtime = this.getTaskRuntime(taskId);
      if (!runtime) throw new Error("task has no runtime generation");
      const scheduler = this.getSchedulerGeneration(taskId, runtime.generation);
      if (!scheduler || scheduler.mode === "unsupported" || scheduler.status !== "running") {
        throw new Error("task is not using a running recoverable scheduler");
      }
      const row = this.db.prepare(`
        SELECT * FROM scheduler_work_items
        WHERE task_id = ? AND generation = ? AND status != 'completed'
        ORDER BY ordinal LIMIT 1
      `).get(taskId, runtime.generation) as SchedulerWorkItemRow | undefined;
      if (!row) throw new Error("durable scheduler has no frontier item");
      if (scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE) {
        if (scheduler.plan.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE) {
          throw new Error("structured scheduler plan is invalid");
        }
        const validation = validateStructuredSchedulerFrontier(scheduler.plan, scheduler.frontier);
        if (!validation.ok
          || validation.frontier.nodeId !== row.node_id
          || canonicalJson(validation.frontier.inputs) !== canonicalJson(JSON.parse(row.inputs_json))) {
          throw new Error(`structured scheduler frontier is invalid${validation.ok ? "" : `: ${validation.reason}`}`);
        }
      }
      if (row.status === "running") {
        result = { item: schedulerWorkItemRecord(row), events: [] };
        this.db.exec("COMMIT");
      } else {
        const updated = this.db.prepare(`
          UPDATE scheduler_work_items SET status = 'running', started_at = ?
          WHERE task_id = ? AND generation = ? AND ordinal = ? AND status = 'pending'
        `).run(at, taskId, runtime.generation, row.ordinal);
        if (updated.changes !== 1) throw new Error("scheduler frontier changed while starting work");
        const structuredFrontier = scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
          ? scheduler.frontier
          : undefined;
        const activeFrame = structuredFrontier?.loopStack.at(-1);
        const transfer = scheduler.plan.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
          ? scheduler.plan.control.transfers.find((candidate) => candidate.nodeId === row.node_id)
          : undefined;
        const targetFrame = transfer
          ? structuredFrontier?.loopStack.find((frame) => frame.loopId === transfer.targetLoopId)
          : undefined;
        const activationId = structuredFrontier?.pendingActivationId
          ?? targetFrame?.activationId
          ?? activeFrame?.activationId;
        const event = this.appendTaskEventInTransaction(taskId, {
          type: "node-start",
          nodeId: row.node_id,
          ...(activationId ? { activationId } : {}),
          ...(activeFrame?.iterationId ? { iterationId: activeFrame.iterationId } : {}),
          ...(structuredFrontier && structuredFrontier.loopStack.length > 0
            ? {
                loopStack: structuredFrontier.loopStack.map((frame) => ({
                  loopId: frame.loopId,
                  iteration: frame.iteration,
                  iterationId: frame.iterationId,
                })),
              }
            : {}),
          ts: at,
        }, at);
        const checkpoint = this.recordSchedulerCheckpointInTransaction({
          taskId,
          reason: "scheduler-node-start",
          lastEventSeq: event.seq,
          observed: { boundary: "scheduler-node-start", nodeId: row.node_id, ordinal: row.ordinal },
          restorable: true,
          executionState: "running",
          recoveryState: "none",
          at,
        });
        const item = this.listSchedulerWorkItems(taskId, runtime.generation)
          .find((candidate) => candidate.ordinal === row.ordinal);
        if (!item) throw new Error("started scheduler item disappeared");
        result = { item, events: [event], checkpoint };
        this.db.exec("COMMIT");
      }
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  commitSchedulerWorkItem(opts: {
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
    const at = opts.at ?? Date.now();
    let result: SchedulerWorkCommit;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runtime = this.getTaskRuntime(opts.taskId);
      if (!runtime) throw new Error("task has no runtime generation");
      const scheduler = this.getSchedulerGeneration(opts.taskId, runtime.generation);
      if (
        !scheduler
        || scheduler.mode === "unsupported"
        || scheduler.status !== "running"
        || scheduler.plan.mode !== scheduler.mode
      ) {
        throw new Error("task is not using the running recoverable scheduler");
      }
      const row = this.db.prepare(`
        SELECT * FROM scheduler_work_items
        WHERE task_id = ? AND generation = ? AND ordinal = ?
      `).get(opts.taskId, runtime.generation, opts.ordinal) as SchedulerWorkItemRow | undefined;
      if (!row || row.status !== "running" || row.node_id !== opts.nodeId) {
        throw new Error("scheduler work item is not the active running item");
      }
      let terminal: boolean;
      let activeNodeRequiresEnd = true;
      if (scheduler.mode === DURABLE_SCHEDULER_MODE) {
        if (scheduler.plan.mode !== DURABLE_SCHEDULER_MODE || opts.nextFrontier) {
          throw new Error("deterministic scheduler transition supplied a structured frontier");
        }
        const expectedNodeId = scheduler.plan.nodeIds[opts.ordinal - 1];
        const expectedNextNodeId = scheduler.plan.nodeIds[opts.ordinal];
        if (expectedNodeId !== opts.nodeId || expectedNextNodeId !== opts.nextNodeId) {
          throw new Error("scheduler transition does not match the persisted deterministic plan");
        }
        terminal = expectedNextNodeId === undefined;
      } else {
        if (scheduler.plan.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE) {
          throw new Error("structured scheduler plan is invalid");
        }
        const current = validateStructuredSchedulerFrontier(scheduler.plan, scheduler.frontier);
        if (!current.ok
          || current.frontier.nodeId !== opts.nodeId
          || canonicalJson(current.frontier.inputs) !== canonicalJson(JSON.parse(row.inputs_json))) {
          throw new Error(`structured scheduler current frontier is invalid${current.ok ? "" : `: ${current.reason}`}`);
        }
        if (opts.nextFrontier) {
          const next = validateStructuredSchedulerFrontier(scheduler.plan, opts.nextFrontier);
          if (!next.ok) throw new Error(`structured scheduler next frontier is invalid: ${next.reason}`);
          if (opts.nextNodeId !== next.frontier.nodeId
            || next.frontier.controlSteps !== current.frontier.controlSteps + 1
            || canonicalJson(opts.outputs) !== canonicalJson(next.frontier.inputs)) {
            throw new Error("structured scheduler transition does not match its persisted frontier");
          }
          const enteringLoop = scheduler.plan.control.loops.some((loop) => loop.loopId === next.frontier.nodeId);
          if (enteringLoop !== Boolean(next.frontier.pendingActivationId)) {
            throw new Error("structured loop entry must persist exactly one pending activation identity");
          }
        } else if (opts.nextNodeId !== undefined) {
          throw new Error("structured scheduler next node is missing its frontier");
        }
        terminal = opts.nextFrontier === undefined;
        activeNodeRequiresEnd = !scheduler.plan.control.loops.some((loop) => loop.loopId === opts.nodeId);
      }
      if (terminal !== Boolean(opts.terminalRun)) {
        throw new Error("terminal scheduler transition must atomically persist the terminal run");
      }
      if (opts.terminalRun && (opts.terminalRun.id !== opts.taskId || opts.terminalRun.status === "running")) {
        throw new Error("terminal run snapshot is invalid");
      }
      const nodeEnd = opts.events.find(
        (event) => event.type === "node-end" && event.nodeId === opts.nodeId,
      );
      if (activeNodeRequiresEnd && nodeEnd?.type !== "node-end") {
        throw new Error("scheduler commit requires a node-end event for the active item");
      }
      if (opts.events.some((event) => event.type === "node-start" && event.nodeId === opts.nodeId)) {
        throw new Error("scheduler commit cannot append a second node-start event");
      }
      const runEndCount = opts.events.filter((event) => event.type === "run-end").length;
      if ((terminal && runEndCount !== 1) || (!terminal && runEndCount !== 0)) {
        throw new Error("scheduler terminal event boundary is invalid");
      }
      const completed = this.db.prepare(`
        UPDATE scheduler_work_items
        SET status = 'completed', outputs_json = ?, next_node_id = ?, completed_at = ?
        WHERE task_id = ? AND generation = ? AND ordinal = ? AND status = 'running'
      `).run(
        canonicalJson(opts.outputs),
        opts.nextNodeId ?? null,
        at,
        opts.taskId,
        runtime.generation,
        opts.ordinal,
      );
      if (completed.changes !== 1) throw new Error("scheduler work item completion was not persisted");
      let next: SchedulerWorkItemRecord | undefined;
      if (opts.nextNodeId) {
        this.db.prepare(`
          INSERT INTO scheduler_work_items(
            task_id, generation, ordinal, node_id, status, inputs_json
          ) VALUES (?, ?, ?, ?, 'pending', ?)
        `).run(
          opts.taskId,
          runtime.generation,
          opts.ordinal + 1,
          opts.nextNodeId,
          canonicalJson(opts.nextFrontier?.inputs ?? opts.outputs),
        );
        if (scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE) {
          this.db.prepare(`
            UPDATE scheduler_generations
            SET frontier_json = ?, updated_at = ?
            WHERE task_id = ? AND generation = ? AND status = 'running'
          `).run(
            canonicalJson(opts.nextFrontier),
            at,
            opts.taskId,
            runtime.generation,
          );
        }
      } else {
        this.db.prepare(`
          UPDATE scheduler_generations
          SET status = 'completed', final_output = ?, frontier_json = NULL, updated_at = ?
          WHERE task_id = ? AND generation = ?
        `).run(opts.outputs.join("\n\n"), at, opts.taskId, runtime.generation);
      }
      const events = opts.events.map((event) =>
        this.appendTaskEventInTransaction(opts.taskId, event, at),
      );
      if (opts.terminalRun) {
        this.db.prepare(`
          UPDATE runs
          SET status = ?, started_at = ?, ended_at = ?, record_json = ?, updated_at = ?
          WHERE id = ?
        `).run(
          opts.terminalRun.status,
          opts.terminalRun.startedAt,
          opts.terminalRun.endedAt ?? at,
          JSON.stringify(opts.terminalRun),
          at,
          opts.taskId,
        );
      }
      const checkpoint = this.recordSchedulerCheckpointInTransaction({
        taskId: opts.taskId,
        reason: terminal ? "scheduler-terminal" : "scheduler-node-complete",
        lastEventSeq: events.at(-1)?.seq ?? this.currentEventSeq(opts.taskId),
        observed: {
          boundary: terminal ? "scheduler-terminal" : "scheduler-node-complete",
          nodeId: opts.nodeId,
          ordinal: opts.ordinal,
          ...(opts.nextNodeId ? { nextNodeId: opts.nextNodeId } : {}),
        },
        restorable: !terminal,
        executionState: terminal
          ? opts.terminalRun?.status === "ok" ? "succeeded" : "failed"
          : "running",
        recoveryState: "none",
        terminal,
        at,
      });
      const item = this.listSchedulerWorkItems(opts.taskId, runtime.generation)
        .find((candidate) => candidate.ordinal === opts.ordinal);
      if (!item) throw new Error("completed scheduler item disappeared");
      if (opts.nextNodeId) {
        next = this.listSchedulerWorkItems(opts.taskId, runtime.generation)
          .find((candidate) => candidate.ordinal === opts.ordinal + 1);
        if (!next) throw new Error("next scheduler item was not persisted");
      }
      this.db.exec("COMMIT");
      result = { item, ...(next ? { next } : {}), events, checkpoint, terminal };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents(result.events);
    return result;
  }

  private validateDeterministicFrontier(
    taskId: string,
    generation: number,
  ): { ok: true; frontier: SchedulerWorkItemRecord } | { ok: false; reason: string } {
    const run = this.getRun(taskId);
    if (!run) return { ok: false, reason: "task_missing" };
    const scheduler = this.getSchedulerGeneration(taskId, generation);
    if (!scheduler || scheduler.mode !== DURABLE_SCHEDULER_MODE || scheduler.plan.mode !== DURABLE_SCHEDULER_MODE) {
      return { ok: false, reason: scheduler?.unavailableReason ?? "durable_scheduler_unavailable" };
    }
    const generationRecord = this.listExecutionGenerations(taskId)
      .find((candidate) => candidate.generation === generation);
    if (!generationRecord) return { ok: false, reason: "execution_generation_missing" };
    const compiled = compileDeterministicSchedulerPlan(generationRecord.graph);
    if (
      compiled.mode !== DURABLE_SCHEDULER_MODE
      || canonicalJson(compiled) !== canonicalJson(scheduler.plan)
    ) {
      return { ok: false, reason: "persisted_scheduler_plan_mismatch" };
    }
    const items = this.listSchedulerWorkItems(taskId, generation);
    if (items.length < 1 || items.length > scheduler.plan.nodeIds.length) {
      return { ok: false, reason: "scheduler_worklist_shape_invalid" };
    }
    let frontier: SchedulerWorkItemRecord | undefined;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || item.ordinal !== index + 1 || item.nodeId !== scheduler.plan.nodeIds[index]) {
        return { ok: false, reason: "scheduler_worklist_order_invalid" };
      }
      if (frontier) return { ok: false, reason: "scheduler_has_work_after_frontier" };
      if (item.status === "completed") {
        if (!item.outputs) return { ok: false, reason: "completed_scheduler_output_missing" };
        const expectedNext = scheduler.plan.nodeIds[index + 1];
        if (item.nextNodeId !== expectedNext) {
          return { ok: false, reason: "completed_scheduler_transition_invalid" };
        }
        continue;
      }
      frontier = item;
      if (index !== items.length - 1) {
        return { ok: false, reason: "scheduler_frontier_not_last" };
      }
      const expectedInputs = index === 0 ? [run.prompt] : items[index - 1]?.outputs;
      if (canonicalJson(item.inputs) !== canonicalJson(expectedInputs ?? [])) {
        return { ok: false, reason: "scheduler_frontier_inputs_invalid" };
      }
    }
    if (!frontier) return { ok: false, reason: "scheduler_has_no_recovery_frontier" };
    const firstCheckpoint = this.listExecutionCheckpoints(taskId)
      .find((checkpoint) => checkpoint.generation === generation && checkpoint.ordinal === 1);
    if (!firstCheckpoint) return { ok: false, reason: "scheduler_initial_checkpoint_missing" };
    const actualBoundaries = this.listTaskEvents(taskId, firstCheckpoint.lastEventSeq)
      .filter((event) => event.type === "node-start" || event.type === "node-end")
      .map((event) => `${event.type}:${"nodeId" in event.payload ? event.payload.nodeId : ""}`);
    const expectedBoundaries = items.flatMap((item) => {
      if (item.status === "completed") {
        return [`node-start:${item.nodeId}`, `node-end:${item.nodeId}`];
      }
      return item.status === "running" ? [`node-start:${item.nodeId}`] : [];
    });
    if (canonicalJson(actualBoundaries) !== canonicalJson(expectedBoundaries)) {
      return { ok: false, reason: "scheduler_event_boundary_mismatch" };
    }
    return { ok: true, frontier };
  }

  private validateStructuredFrontier(
    taskId: string,
    generation: number,
  ): SchedulerFrontierValidation {
    const run = this.getRun(taskId);
    if (!run) return { ok: false, reason: "task_missing" };
    const scheduler = this.getSchedulerGeneration(taskId, generation);
    if (!scheduler
      || scheduler.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE
      || scheduler.plan.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE) {
      return { ok: false, reason: scheduler?.unavailableReason ?? "structured_scheduler_unavailable" };
    }
    const generationRecord = this.listExecutionGenerations(taskId)
      .find((candidate) => candidate.generation === generation);
    if (!generationRecord) return { ok: false, reason: "execution_generation_missing" };
    const compiled = compileDurableStructuredSchedulerPlan(generationRecord.graph);
    if (compiled.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE
      || canonicalJson(compiled) !== canonicalJson(scheduler.plan)) {
      return { ok: false, reason: "persisted_scheduler_plan_mismatch" };
    }
    const validated = validateStructuredSchedulerFrontier(scheduler.plan, scheduler.frontier);
    if (!validated.ok) return validated;
    const items = this.listSchedulerWorkItems(taskId, generation);
    if (items.length < 1 || items.length > scheduler.plan.control.maxControlSteps) {
      return { ok: false, reason: "scheduler_worklist_shape_invalid" };
    }
    if (items[0]?.nodeId !== scheduler.plan.control.entryNodeId
      || canonicalJson(items[0]?.inputs ?? []) !== canonicalJson([run.prompt])) {
      return { ok: false, reason: "structured_scheduler_entry_invalid" };
    }
    let frontier: SchedulerWorkItemRecord | undefined;
    let completed = 0;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || item.ordinal !== index + 1) {
        return { ok: false, reason: "scheduler_worklist_order_invalid" };
      }
      if (frontier) return { ok: false, reason: "scheduler_has_work_after_frontier" };
      if (item.status === "completed") {
        completed += 1;
        if (!item.outputs || !item.nextNodeId) {
          return { ok: false, reason: "completed_scheduler_transition_invalid" };
        }
        const next = items[index + 1];
        if (!next
          || next.nodeId !== item.nextNodeId
          || canonicalJson(next.inputs) !== canonicalJson(item.outputs)) {
          return { ok: false, reason: "completed_scheduler_frontier_link_invalid" };
        }
        continue;
      }
      frontier = item;
      if (index !== items.length - 1) return { ok: false, reason: "scheduler_frontier_not_last" };
      if (item.outputs || item.nextNodeId) return { ok: false, reason: "scheduler_frontier_already_settled" };
    }
    if (!frontier) return { ok: false, reason: "scheduler_has_no_recovery_frontier" };
    if (validated.frontier.nodeId !== frontier.nodeId
      || validated.frontier.controlSteps !== completed
      || canonicalJson(validated.frontier.inputs) !== canonicalJson(frontier.inputs)) {
      return { ok: false, reason: "structured_frontier_worklist_mismatch" };
    }
    const firstCheckpoint = this.listExecutionCheckpoints(taskId)
      .find((checkpoint) => checkpoint.generation === generation && checkpoint.ordinal === 1);
    if (!firstCheckpoint) return { ok: false, reason: "scheduler_initial_checkpoint_missing" };
    const workItemNodeIds = new Set(items.map((item) => item.nodeId));
    const actualStarts = this.listTaskEvents(taskId, firstCheckpoint.lastEventSeq)
      .filter((event) => event.type === "node-start")
      .map((event) => event.payload.type === "node-start" ? event.payload.nodeId : "")
      .filter((nodeId) => workItemNodeIds.has(nodeId));
    const expectedStarts = items
      .filter((item) => item.status === "completed" || item.status === "running")
      .map((item) => item.nodeId);
    if (canonicalJson(actualStarts) !== canonicalJson(expectedStarts)) {
      return { ok: false, reason: "scheduler_event_boundary_mismatch" };
    }
    return { ok: true, frontier, structuredFrontier: validated.frontier };
  }

  private validateRecoverableFrontier(
    taskId: string,
    generation: number,
  ): SchedulerFrontierValidation {
    const scheduler = this.getSchedulerGeneration(taskId, generation);
    return scheduler?.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
      ? this.validateStructuredFrontier(taskId, generation)
      : this.validateDeterministicFrontier(taskId, generation);
  }

  assessSchedulerRecovery(taskId: string): SchedulerRecoveryAssessment {
    const runtime = this.getTaskRuntime(taskId);
    if (!runtime) return { taskId, state: "unavailable", reason: "runtime_missing" };
    const base = { taskId, generation: runtime.generation };
    const run = this.getRun(taskId);
    if (!run) return { ...base, state: "unavailable", reason: "task_missing" };
    if (run.status !== "interrupted" || runtime.executionState !== "interrupted") {
      return { ...base, state: "unavailable", reason: "task_not_interrupted" };
    }
    const scheduler = this.getSchedulerGeneration(taskId, runtime.generation);
    if (!scheduler || scheduler.mode === "unsupported") {
      return {
        ...base,
        state: "unavailable",
        reason: scheduler?.unavailableReason ?? "durable_scheduler_unavailable",
      };
    }
    if (scheduler.status !== "interrupted") {
      return { ...base, state: "unavailable", reason: "scheduler_not_interrupted" };
    }
    const effects = this.listEffects(taskId).filter((effect) => effect.generation === runtime.generation);
    if (effects.length > 0) {
      const ambiguous = effects.some((effect) =>
        effect.state === "prepared"
        || effect.state === "in_flight"
        || effect.state === "uncertain"
        || effect.state === "needs_operator",
      );
      return {
        ...base,
        state: ambiguous ? "needs_operator" : "unavailable",
        reason: ambiguous ? "unsettled_effects" : "effects_not_captured_by_scheduler",
      };
    }
    if (this.pendingApprovalIds(taskId).length > 0) {
      return { ...base, state: "needs_operator", reason: "approval_state_not_captured" };
    }
    const generationRecord = this.listExecutionGenerations(taskId)
      .find((candidate) => candidate.generation === runtime.generation);
    const graphHash = generationRecord ? sha256(canonicalJson(generationRecord.graph)) : undefined;
    if (
      !generationRecord
      || graphHash !== generationRecord.graphHash
      || graphHash !== runtime.graphHash
      || sha256(canonicalJson(run.graph)) !== runtime.graphHash
    ) {
      return { ...base, state: "unavailable", reason: "graph_hash_mismatch" };
    }
    const checkpoint = runtime.currentCheckpointId
      ? this.getExecutionCheckpoint(runtime.currentCheckpointId)
      : undefined;
    if (
      !checkpoint
      || !checkpoint.restorable
      || checkpoint.generation !== runtime.generation
      || checkpoint.stateHash !== checkpointStateHash(checkpoint.state)
      || checkpoint.state.graphHash !== runtime.graphHash
    ) {
      return { ...base, state: "unavailable", reason: "verified_checkpoint_missing" };
    }
    if (checkpoint.lastEventSeq !== this.currentEventSeq(taskId)) {
      return { ...base, state: "unavailable", reason: "checkpoint_event_cursor_mismatch" };
    }
    const requiredCoverage = [
      "eventSequence",
      "graphHash",
      "observedBoundary",
      "effectIds",
      "durableWorklist",
      "branchJoinState",
      "inputArtifacts",
      "atomicNodeCommit",
      ...(scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
        ? ["structuredControlCursor", "loopStack", "loopBounds", "activationIdentity"]
        : []),
    ];
    for (const field of requiredCoverage) {
      if (checkpoint.coverage[field] !== true) {
        return { ...base, state: "unavailable", reason: `checkpoint_coverage_missing:${field}` };
      }
    }
    const validation = this.validateRecoverableFrontier(taskId, runtime.generation);
    if (!validation.ok) return { ...base, state: "unavailable", reason: validation.reason };
    const expectedSchedulerState = {
      mode: scheduler.mode,
      status: scheduler.status,
      plan: scheduler.plan,
      workItems: this.listSchedulerWorkItems(taskId, runtime.generation),
      ...(scheduler.frontier ? { frontier: scheduler.frontier } : {}),
    };
    if (canonicalJson(checkpoint.state.scheduler) !== canonicalJson(expectedSchedulerState)) {
      return { ...base, state: "unavailable", reason: "checkpoint_worklist_mismatch" };
    }
    return {
      ...base,
      state: "recoverable",
      reason: scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
        ? "verified_structured_frontier"
        : "verified_deterministic_frontier",
      checkpointId: checkpoint.checkpointId,
      frontier: validation.frontier,
      ...(validation.structuredFrontier ? { structuredFrontier: validation.structuredFrontier } : {}),
    };
  }

  beginSchedulerRecovery(
    taskId: string,
    run: RunRecord,
    opts: { commandId?: string; at?: number } = {},
  ): SchedulerRecoveryStart {
    const at = opts.at ?? Date.now();
    let result: SchedulerRecoveryStart;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const assessment = this.assessSchedulerRecovery(taskId);
      if (assessment.state !== "recoverable") {
        throw new Error(`task recovery is ${assessment.state}: ${assessment.reason}`);
      }
      const runtime = this.getTaskRuntime(taskId);
      if (!runtime) throw new Error("task runtime disappeared");
      let commandRow: CommandRow | undefined;
      if (opts.commandId) {
        commandRow = this.db.prepare(`
          SELECT * FROM task_commands WHERE command_id = ?
        `).get(opts.commandId) as CommandRow | undefined;
        if (
          !commandRow
          || commandRow.status !== "pending"
          || commandRow.task_id !== taskId
          || commandRow.intent_type !== "task.recover"
        ) {
          throw new Error("task.recover command is missing, settled, or bound to another task");
        }
        const revision = Number.isSafeInteger(run.revision) && (run.revision ?? -1) >= 0
          ? run.revision as number
          : 0;
        if (commandRow.expected_revision !== revision) {
          throw new Error("task.recover command revision no longer matches the task");
        }
        run.revision = revision + 1;
      }
      const schedulerUpdated = this.db.prepare(`
        UPDATE scheduler_generations SET status = 'running', updated_at = ?
        WHERE task_id = ? AND generation = ? AND status = 'interrupted'
      `).run(at, taskId, runtime.generation);
      if (schedulerUpdated.changes !== 1) throw new Error("interrupted scheduler could not be resumed");
      run.status = "running";
      run.endedAt = undefined;
      run.updatedAt = at;
      delete run.error;
      const runUpdated = this.db.prepare(`
        UPDATE runs
        SET status = 'running', ended_at = NULL, record_json = ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(run), at, taskId);
      if (runUpdated.changes !== 1) throw new Error("interrupted task could not be marked running");
      const event = this.appendTaskEventInTransaction(taskId, {
        type: "recovery",
        runId: taskId,
        action: "resumed",
        message: assessment.structuredFrontier
          ? "resumed from verified structured-control scheduler frontier"
          : "resumed from verified deterministic scheduler frontier",
        ts: at,
      }, at);
      const checkpoint = this.recordSchedulerCheckpointInTransaction({
        taskId,
        reason: "scheduler-recovered",
        lastEventSeq: event.seq,
        observed: {
          boundary: "scheduler-recovered",
          checkpointId: assessment.checkpointId,
          frontierOrdinal: assessment.frontier?.ordinal,
          frontierNodeId: assessment.frontier?.nodeId,
          ...(assessment.structuredFrontier
            ? {
                structuredControlSteps: assessment.structuredFrontier.controlSteps,
                structuredLoopStack: assessment.structuredFrontier.loopStack.map((frame) => ({
                  loopId: frame.loopId,
                  activationId: frame.activationId,
                  iteration: frame.iteration,
                  iterationId: frame.iterationId,
                })),
              }
            : {}),
        },
        restorable: true,
        executionState: "running",
        recoveryState: "none",
        at,
      });
      let command: TaskCommandRecord | undefined;
      if (commandRow) {
        const result = {
          runId: taskId,
          recoveredFromCheckpointId: assessment.checkpointId,
          // The complete durable work item is intentional public provenance,
          // not an abbreviated node/ordinal projection.
          frontier: assessment.frontier,
          ...(assessment.structuredFrontier
            ? { structuredFrontier: assessment.structuredFrontier }
            : {}),
        };
        const settled = this.db.prepare(`
          UPDATE task_commands
          SET status = 'applied', revision_before = ?, revision_after = ?,
              http_status = 202, result_json = ?, error_json = NULL, completed_at = ?
          WHERE command_id = ? AND status = 'pending'
        `).run(
          commandRow.expected_revision,
          commandRow.expected_revision + 1,
          JSON.stringify(result),
          at,
          commandRow.command_id,
        );
        if (settled.changes !== 1) throw new Error("task.recover command could not be settled atomically");
        command = this.getCommand(commandRow.command_id);
        if (!command) throw new Error("settled task.recover command disappeared");
      }
      this.db.exec("COMMIT");
      result = { assessment, event, checkpoint, ...(command ? { command } : {}) };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents([result.event]);
    return result;
  }

  recordObservationalCheckpoint(opts: {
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
    const at = opts.at ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runtimeRow = this.db
        .prepare("SELECT * FROM task_runtime WHERE task_id = ?")
        .get(opts.taskId) as RuntimeRow | undefined;
      if (!runtimeRow) throw new Error("task has no runtime generation");
      const ordinalRow = this.db.prepare(`
        SELECT COALESCE(MAX(ordinal), 0) AS ordinal
        FROM execution_checkpoints
        WHERE task_id = ? AND generation = ?
      `).get(opts.taskId, runtimeRow.generation) as { ordinal: number };
      const effectRows = this.db.prepare(`
        SELECT effect_id, state FROM effects
        WHERE task_id = ? AND generation = ?
          AND state IN ('prepared', 'in_flight', 'uncertain', 'needs_operator')
        ORDER BY prepared_at, effect_id
      `).all(opts.taskId, runtimeRow.generation) as unknown as Array<{
        effect_id: string;
        state: EffectState;
      }>;
      const hasAmbiguousEffect = effectRows.some((row) =>
        row.state === "in_flight" || row.state === "uncertain" || row.state === "needs_operator",
      );
      const requestedRecoveryState = opts.recoveryState ?? runtimeRow.recovery_state;
      const recoveryState = hasAmbiguousEffect
        ? "needs_operator"
        : opts.terminal && effectRows.length > 0 && requestedRecoveryState === "none"
          ? "unavailable"
          : requestedRecoveryState;
      const recoveryReason = hasAmbiguousEffect
        ? "unsettled_effects"
        : opts.terminal && effectRows.length > 0 && requestedRecoveryState === "none"
          ? "checkpoint_unavailable"
          : opts.recoveryReason ?? runtimeRow.recovery_reason;
      const schedulerRevision = runtimeRow.scheduler_revision + 1;
      const checkpointId = randomUUID();
      const state: ExecutionCheckpointState = {
        protocol: EXECUTION_CHECKPOINT_PROTOCOL,
        version: EXECUTION_CHECKPOINT_VERSION,
        taskId: opts.taskId,
        generation: runtimeRow.generation,
        graphHash: runtimeRow.graph_hash,
        schedulerRevision,
        observational: true,
        observed: opts.observed,
        unsettledEffectIds: effectRows.map((row) => row.effect_id),
      };
      this.db.prepare(`
        INSERT INTO execution_checkpoints(
          checkpoint_id, task_id, generation, ordinal, scheduler_revision,
          schema_version, reason, restorable, coverage_json, state_json,
          state_hash, last_event_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, 0, ?, ?, ?, ?, ?)
      `).run(
        checkpointId,
        opts.taskId,
        runtimeRow.generation,
        ordinalRow.ordinal + 1,
        schedulerRevision,
        opts.reason,
        canonicalJson(OBSERVATIONAL_CHECKPOINT_COVERAGE),
        canonicalJson(state),
        checkpointStateHash(state),
        Math.max(0, opts.lastEventSeq),
        at,
      );
      this.db.prepare(`
        UPDATE task_runtime
        SET execution_state = ?, recovery_state = ?, recovery_reason = ?,
            scheduler_revision = ?, current_checkpoint_id = ?, updated_at = ?
        WHERE task_id = ?
      `).run(
        opts.executionState ?? runtimeRow.execution_state,
        recoveryState,
        recoveryReason,
        schedulerRevision,
        checkpointId,
        at,
        opts.taskId,
      );
      if (opts.terminal) {
        this.db.prepare(`
          UPDATE execution_generations
          SET ended_at = ?, terminal_state = ?
          WHERE task_id = ? AND generation = ?
        `).run(
          at,
          opts.executionState ?? runtimeRow.execution_state,
          opts.taskId,
          runtimeRow.generation,
        );
        const schedulerStatus = (opts.executionState ?? runtimeRow.execution_state) === "interrupted"
          ? "interrupted"
          : (opts.executionState ?? runtimeRow.execution_state) === "succeeded"
            ? "completed"
            : "abandoned";
        this.db.prepare(`
          UPDATE scheduler_generations
          SET status = ?, updated_at = ?
          WHERE task_id = ? AND generation = ?
        `).run(schedulerStatus, at, opts.taskId, runtimeRow.generation);
      }
      const checkpoint = this.getExecutionCheckpoint(checkpointId);
      if (!checkpoint) throw new Error("checkpoint was not persisted");
      this.db.exec("COMMIT");
      return checkpoint;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  prepareEffect(input: PrepareEffectInput, at = Date.now()): EffectPreparation {
    const effectId = runtimeEffectId(input);
    const intentHash = effectIntentHash(input.intent);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runtime = this.db
        .prepare("SELECT generation FROM task_runtime WHERE task_id = ?")
        .get(input.taskId) as { generation: number } | undefined;
      if (!runtime || runtime.generation !== input.generation) {
        throw new Error("effect generation does not match the active task runtime");
      }
      const existing = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as
        | EffectRow
        | undefined;
      if (existing) {
        if (existing.intent_hash !== intentHash) {
          throw new Error("effect identity was reused with a different intent");
        }
        this.db.exec("COMMIT");
        return { created: false, record: runtimeEffectRecord(existing) };
      }
      this.db.prepare(`
        INSERT INTO effects(
          effect_id, task_id, generation, attempt_id, source_kind,
          source_call_id, operation, recovery_class, state, intent_hash,
          redacted_intent_json, evidence_json, dispatch_count,
          prepared_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, 0, ?, ?)
      `).run(
        effectId,
        input.taskId,
        input.generation,
        input.attemptId,
        input.sourceKind,
        input.sourceCallId,
        input.operation,
        input.recoveryClass,
        intentHash,
        canonicalJson(input.redactedIntent),
        input.evidence === undefined ? null : canonicalJson(input.evidence),
        at,
        at,
      );
      this.db.prepare(`
        INSERT INTO effect_transitions(
          effect_id, ordinal, from_state, to_state, actor, reason,
          evidence_json, created_at
        ) VALUES (?, 1, NULL, 'prepared', 'runtime', 'effect prepared', ?, ?)
      `).run(
        effectId,
        input.evidence === undefined ? null : canonicalJson(input.evidence),
        at,
      );
      const record = this.getEffect(effectId);
      if (!record) throw new Error("prepared effect was not persisted");
      this.db.exec("COMMIT");
      return { created: true, record };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Caller must already hold a write transaction. */
  private transitionEffectInTransaction(
    current: EffectRow,
    toState: EffectState,
    opts: { actor?: string; reason: string; result?: unknown; evidence?: unknown },
    at: number,
  ): RuntimeEffectRecord {
    const allowed: Record<EffectState, EffectState[]> = {
      prepared: ["in_flight", "abandoned"],
      in_flight: ["succeeded", "failed", "uncertain"],
      succeeded: [],
      failed: [],
      uncertain: ["needs_operator", "succeeded", "failed", "abandoned"],
      needs_operator: ["succeeded", "failed", "abandoned"],
      abandoned: [],
    };
    if (!allowed[current.state].includes(toState)) {
      throw new Error(`invalid effect transition ${current.state} -> ${toState}`);
    }
    const ordinal = (this.db.prepare(`
        SELECT COALESCE(MAX(ordinal), 0) AS ordinal
        FROM effect_transitions WHERE effect_id = ?
      `).get(current.effect_id) as { ordinal: number }).ordinal + 1;
    const dispatchCount = current.dispatch_count + (toState === "in_flight" ? 1 : 0);
    const dispatchedAt = toState === "in_flight" ? at : current.dispatched_at;
    const settledAt = ["succeeded", "failed", "abandoned"].includes(toState)
      ? at
      : current.settled_at;
    this.db.prepare(`
        UPDATE effects
        SET state = ?, result_json = COALESCE(?, result_json),
            evidence_json = COALESCE(?, evidence_json), dispatch_count = ?,
            dispatched_at = ?, settled_at = ?, updated_at = ?
        WHERE effect_id = ?
      `).run(
        toState,
        opts.result === undefined ? null : canonicalJson(opts.result),
        opts.evidence === undefined ? null : canonicalJson(opts.evidence),
        dispatchCount,
        dispatchedAt,
        settledAt,
        at,
        current.effect_id,
      );
    if (current.source_kind === "git-command") {
      if (toState === "succeeded" || toState === "failed" || toState === "abandoned") {
        this.db.prepare("DELETE FROM project_mutation_leases WHERE effect_id = ?").run(current.effect_id);
      } else {
        this.db.prepare(`
            UPDATE project_mutation_leases SET state = ?, updated_at = ? WHERE effect_id = ?
          `).run(toState, at, current.effect_id);
      }
    }
    this.db.prepare(`
        INSERT INTO effect_transitions(
          effect_id, ordinal, from_state, to_state, actor, reason,
          evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        current.effect_id,
        ordinal,
        current.state,
        toState,
        opts.actor ?? "runtime",
        opts.reason,
        opts.evidence === undefined ? null : canonicalJson(opts.evidence),
        at,
      );
    if (toState === "uncertain" || toState === "needs_operator") {
      this.db.prepare(`
          UPDATE task_runtime
          SET recovery_state = 'needs_operator',
              recovery_reason = 'unsettled_effects', updated_at = ?
          WHERE task_id = ?
        `).run(at, current.task_id);
    }
    const record = this.getEffect(current.effect_id);
    if (!record) throw new Error("transitioned effect disappeared");
    return record;
  }

  transitionEffect(
    effectId: string,
    toState: EffectState,
    opts: { actor?: string; reason: string; result?: unknown; evidence?: unknown; at?: number },
  ): RuntimeEffectRecord {
    const at = opts.at ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as
        | EffectRow
        | undefined;
      if (!current) throw new Error("effect not found");
      const record = this.transitionEffectInTransaction(current, toState, opts, at);
      this.db.exec("COMMIT");
      return record;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getEffect(effectId: string): RuntimeEffectRecord | undefined {
    const row = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as
      | EffectRow
      | undefined;
    return row ? runtimeEffectRecord(row) : undefined;
  }

  listEffects(taskId: string): RuntimeEffectRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM effects WHERE task_id = ? ORDER BY prepared_at, effect_id")
      .all(taskId) as unknown as EffectRow[];
    return rows.map(runtimeEffectRecord);
  }

  listEffectTransitions(effectId: string): EffectTransitionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM effect_transitions WHERE effect_id = ? ORDER BY ordinal")
      .all(effectId) as unknown as EffectTransitionRow[];
    return rows.map(effectTransitionRecord);
  }

  /**
   * Low-level runtime-journal transition used by focused effect tests. Startup
   * admission must use interruptRunAtStartup so the run row and event share
   * the same transaction as this state.
   */
  markTaskRuntimeInterrupted(taskId: string, lastEventSeq: number, at = Date.now()): TaskRuntimeRecord | undefined {
    const inFlight = this.listEffects(taskId).filter((effect) => effect.state === "in_flight");
    for (const effect of inFlight) {
      this.transitionEffect(effect.effectId, "uncertain", {
        actor: "startup-recovery",
        reason: "server process ended after dispatch and before settlement",
        evidence: { recoveredAt: new Date(at).toISOString() },
        at,
      });
    }
    const runtime = this.getTaskRuntime(taskId);
    if (!runtime) return undefined;
    const generationEffects = this.listEffects(taskId).filter((effect) => effect.generation === runtime.generation);
    const uncertain = generationEffects.filter((effect) =>
      effect.state === "prepared"
      || effect.state === "in_flight"
      || effect.state === "uncertain"
      || effect.state === "needs_operator",
    );
    const scheduler = this.getSchedulerGeneration(taskId, runtime.generation);
    const frontier = this.validateRecoverableFrontier(taskId, runtime.generation);
    const pendingApprovals = this.pendingApprovalIds(taskId);
    if (
      scheduler?.mode !== undefined
      && scheduler.mode !== "unsupported"
      && generationEffects.length === 0
      && pendingApprovals.length === 0
      && frontier.ok
    ) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const updated = this.db.prepare(`
          UPDATE scheduler_generations
          SET status = 'interrupted', updated_at = ?
          WHERE task_id = ? AND generation = ? AND status = 'running'
        `).run(at, taskId, runtime.generation);
        if (updated.changes !== 1) throw new Error("scheduler was not running at process interruption");
        this.recordSchedulerCheckpointInTransaction({
          taskId,
          reason: "process-interrupted",
          lastEventSeq,
          observed: {
            boundary: "process-interrupted",
            checkpointRestorable: true,
            frontierOrdinal: frontier.frontier.ordinal,
            frontierNodeId: frontier.frontier.nodeId,
          },
          restorable: true,
          executionState: "interrupted",
          recoveryState: "recoverable",
          recoveryReason: scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
            ? "verified_structured_frontier"
            : "verified_deterministic_frontier",
          at,
        });
        this.db.exec("COMMIT");
        return this.getTaskRuntime(taskId);
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    this.db.prepare(`
      UPDATE scheduler_generations
      SET status = 'interrupted', updated_at = ?
      WHERE task_id = ? AND generation = ? AND status = 'running'
    `).run(at, taskId, runtime.generation);
    const reason = uncertain.length > 0
      ? "unsettled_effects"
      : generationEffects.length > 0
        ? "effects_not_captured_by_scheduler"
        : pendingApprovals.length > 0
          ? "approval_state_not_captured"
        : scheduler?.unavailableReason ?? (frontier.ok ? "checkpoint_unavailable" : frontier.reason);
    this.recordObservationalCheckpoint({
      taskId,
      reason: "process-interrupted",
      lastEventSeq,
      observed: {
        boundary: "process-interrupted",
        uncertainEffectIds: uncertain.map((effect) => effect.effectId),
        checkpointRestorable: false,
      },
      executionState: "interrupted",
      recoveryState: uncertain.length > 0 || pendingApprovals.length > 0 ? "needs_operator" : "unavailable",
      recoveryReason: reason,
      terminal: true,
      at,
    });
    return this.getTaskRuntime(taskId);
  }

  /**
   * Atomically admits a previously live task into startup recovery. Effect
   * dispatches are first made uncertain; that preliminary transition is safe
   * to repeat because the run remains `running` and will be admitted again.
   */
  private interruptRunAtStartup(record: RunRecord, at: number): TaskRuntimeRecord {
    const inFlight = this.listEffects(record.id).filter((effect) => effect.state === "in_flight");
    for (const effect of inFlight) {
      this.transitionEffect(effect.effectId, "uncertain", {
        actor: "startup-recovery",
        reason: "server process ended after dispatch and before settlement",
        evidence: { recoveredAt: new Date(at).toISOString() },
        at,
      });
    }

    let result: TaskRuntimeRecord;
    let publishedInterruption: TaskEventEnvelope | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runtime = this.getTaskRuntime(record.id);
      if (!runtime) throw new Error("task runtime is missing during startup admission");
      const previousCheckpoint = runtime.currentCheckpointId
        ? this.getExecutionCheckpoint(runtime.currentCheckpointId)
        : undefined;
      const afterCheckpoint = this.listTaskEvents(
        record.id,
        previousCheckpoint?.lastEventSeq ?? 0,
      );
      const lastUncheckpointed = afterCheckpoint.at(-1);

      record.status = "interrupted";
      record.error = "server restarted while run was active";
      record.endedAt = at;
      record.updatedAt = at;
      const runUpdated = this.db.prepare(`
        UPDATE runs
        SET status = 'interrupted', ended_at = ?, record_json = ?, updated_at = ?
        WHERE id = ? AND status IN ('running', 'interrupted')
      `).run(at, JSON.stringify(record), at, record.id);
      if (runUpdated.changes !== 1) throw new Error("startup task admission lost its run row");

      const existingInterruption = lastUncheckpointed?.type === "recovery"
        && lastUncheckpointed.payload.type === "recovery"
        && lastUncheckpointed.payload.action === "interrupted"
        ? lastUncheckpointed
        : undefined;
      const interruption = existingInterruption ?? this.appendTaskEventInTransaction(record.id, {
        type: "recovery",
        runId: record.id,
        action: "interrupted",
        message: record.error,
        ts: at,
      }, at);
      if (!existingInterruption) publishedInterruption = interruption;

      this.db.prepare(`
        UPDATE scheduler_generations
        SET status = 'interrupted', updated_at = ?
        WHERE task_id = ? AND generation = ? AND status IN ('running', 'interrupted')
      `).run(at, record.id, runtime.generation);

      const generationEffects = this.listEffects(record.id)
        .filter((effect) => effect.generation === runtime.generation);
      const unsettled = generationEffects.filter((effect) =>
        effect.state === "prepared"
        || effect.state === "in_flight"
        || effect.state === "uncertain"
        || effect.state === "needs_operator",
      );
      const scheduler = this.getSchedulerGeneration(record.id, runtime.generation);
      const frontier = this.validateRecoverableFrontier(record.id, runtime.generation);
      const pendingApprovals = this.pendingApprovalIds(record.id);

      if (
        scheduler?.mode !== undefined
        && scheduler.mode !== "unsupported"
        && generationEffects.length === 0
        && pendingApprovals.length === 0
        && frontier.ok
      ) {
        this.recordSchedulerCheckpointInTransaction({
          taskId: record.id,
          reason: "process-interrupted",
          lastEventSeq: interruption.seq,
          observed: {
            boundary: "process-interrupted",
            checkpointRestorable: true,
            frontierOrdinal: frontier.frontier.ordinal,
            frontierNodeId: frontier.frontier.nodeId,
          },
          restorable: true,
          executionState: "interrupted",
          recoveryState: "recoverable",
          recoveryReason: scheduler.mode === DURABLE_STRUCTURED_SCHEDULER_MODE
            ? "verified_structured_frontier"
            : "verified_deterministic_frontier",
          at,
        });
      } else {
        const reason = unsettled.length > 0
          ? "unsettled_effects"
          : generationEffects.length > 0
            ? "effects_not_captured_by_scheduler"
            : pendingApprovals.length > 0
              ? "approval_state_not_captured"
              : scheduler?.unavailableReason ?? (frontier.ok
                  ? "checkpoint_unavailable"
                  : frontier.reason);
        const ordinal = (this.db.prepare(`
          SELECT COALESCE(MAX(ordinal), 0) AS ordinal
          FROM execution_checkpoints WHERE task_id = ? AND generation = ?
        `).get(record.id, runtime.generation) as { ordinal: number }).ordinal + 1;
        const schedulerRevision = runtime.schedulerRevision + 1;
        const checkpointId = randomUUID();
        const state: ExecutionCheckpointState = {
          protocol: EXECUTION_CHECKPOINT_PROTOCOL,
          version: EXECUTION_CHECKPOINT_VERSION,
          taskId: record.id,
          generation: runtime.generation,
          graphHash: runtime.graphHash,
          schedulerRevision,
          observational: true,
          observed: {
            boundary: "process-interrupted",
            uncertainEffectIds: unsettled.map((effect) => effect.effectId),
            checkpointRestorable: false,
          },
          unsettledEffectIds: unsettled.map((effect) => effect.effectId),
        };
        this.db.prepare(`
          INSERT INTO execution_checkpoints(
            checkpoint_id, task_id, generation, ordinal, scheduler_revision,
            schema_version, reason, restorable, coverage_json, state_json,
            state_hash, last_event_seq, created_at
          ) VALUES (?, ?, ?, ?, ?, 1, 'process-interrupted', 0, ?, ?, ?, ?, ?)
        `).run(
          checkpointId,
          record.id,
          runtime.generation,
          ordinal,
          schedulerRevision,
          canonicalJson(OBSERVATIONAL_CHECKPOINT_COVERAGE),
          canonicalJson(state),
          checkpointStateHash(state),
          interruption.seq,
          at,
        );
        this.db.prepare(`
          UPDATE task_runtime
          SET execution_state = 'interrupted', recovery_state = ?, recovery_reason = ?,
              scheduler_revision = ?, current_checkpoint_id = ?, updated_at = ?
          WHERE task_id = ?
        `).run(
          unsettled.length > 0 || pendingApprovals.length > 0
            ? "needs_operator"
            : "unavailable",
          reason,
          schedulerRevision,
          checkpointId,
          at,
          record.id,
        );
        this.db.prepare(`
          UPDATE execution_generations
          SET ended_at = ?, terminal_state = 'interrupted'
          WHERE task_id = ? AND generation = ?
        `).run(at, record.id, runtime.generation);
      }
      const recovered = this.getTaskRuntime(record.id);
      if (!recovered) throw new Error("startup task admission lost its runtime row");
      result = recovered;
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (publishedInterruption) this.publishTaskEvents([publishedInterruption]);
    return result;
  }

  upsertAgentSession(record: AgentSessionRecord): void {
    this.db
      .prepare(`
        INSERT INTO agent_sessions(
          session_key, run_id, node_id, backend, agent_session_id, cwd,
          status, protocol_version, capabilities_json, session_mode,
          mcp_configuration_digest, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          agent_session_id = excluded.agent_session_id,
          cwd = excluded.cwd,
          status = excluded.status,
          protocol_version = excluded.protocol_version,
          capabilities_json = excluded.capabilities_json,
          session_mode = excluded.session_mode,
          mcp_configuration_digest = excluded.mcp_configuration_digest,
          updated_at = excluded.updated_at
      `)
      .run(
        record.key,
        record.runId,
        record.nodeId,
        record.backend,
        record.agentSessionId,
        record.cwd,
        record.status,
        record.protocolVersion,
        JSON.stringify(record.capabilities ?? {}),
        record.sessionMode ?? null,
        record.mcpConfigurationDigest ?? null,
        record.createdAt,
        record.updatedAt,
      );
  }

  getAgentSession(key: string): AgentSessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM agent_sessions WHERE session_key = ?")
      .get(key) as AgentSessionRow | undefined;
    if (!row) return undefined;
    return {
      key: row.session_key,
      runId: row.run_id,
      nodeId: row.node_id,
      backend: row.backend,
      agentSessionId: row.agent_session_id,
      cwd: row.cwd,
      status: row.status,
      protocolVersion: row.protocol_version,
      capabilities: JSON.parse(row.capabilities_json) as unknown,
      ...(row.session_mode ? { sessionMode: row.session_mode } : {}),
      ...(row.mcp_configuration_digest ? { mcpConfigurationDigest: row.mcp_configuration_digest } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAgentSessions(runId?: string): AgentSessionRecord[] {
    const rows = (runId
      ? this.db
          .prepare("SELECT * FROM agent_sessions WHERE run_id = ? ORDER BY updated_at DESC")
          .all(runId)
      : this.db.prepare("SELECT * FROM agent_sessions ORDER BY updated_at DESC").all()) as unknown as AgentSessionRow[];
    return rows.map((row) => ({
      key: row.session_key,
      runId: row.run_id,
      nodeId: row.node_id,
      backend: row.backend,
      agentSessionId: row.agent_session_id,
      cwd: row.cwd,
      status: row.status,
      protocolVersion: row.protocol_version,
      capabilities: JSON.parse(row.capabilities_json) as unknown,
      ...(row.session_mode ? { sessionMode: row.session_mode } : {}),
      ...(row.mcp_configuration_digest ? { mcpConfigurationDigest: row.mcp_configuration_digest } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Sessions in continuation-preference order for one task: write-capable
   * execute seats first. Clients that name no node take the head of this list
   * and land on a worker instead of the newest judge.
   */
  listContinuationSessions(runId: string): AgentSessionRecord[] {
    const run = this.getRun(runId);
    const sessions = this.listAgentSessions(runId);
    return run ? preferContinuationSessions(run.graph, sessions) : sessions;
  }

  saveProviderState(record: ProviderStateRecord): void {
    this.db
      .prepare(`
        INSERT INTO provider_state(
          provider, cooldown_until, last_limit_at, last_limit_message, last_success_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET
          cooldown_until = excluded.cooldown_until,
          last_limit_at = excluded.last_limit_at,
          last_limit_message = excluded.last_limit_message,
          last_success_at = excluded.last_success_at
      `)
      .run(
        record.provider,
        record.cooldownUntil ?? null,
        record.lastLimitAt ?? null,
        record.lastLimitMessage ?? null,
        record.lastSuccessAt ?? null,
      );
  }

  listProviderStates(): ProviderStateRecord[] {
    const rows = this.db.prepare("SELECT * FROM provider_state").all() as unknown as ProviderStateRow[];
    return rows.map((row) => ({
      provider: row.provider,
      ...(row.cooldown_until ? { cooldownUntil: row.cooldown_until } : {}),
      ...(row.last_limit_at ? { lastLimitAt: row.last_limit_at } : {}),
      ...(row.last_limit_message ? { lastLimitMessage: row.last_limit_message } : {}),
      ...(row.last_success_at ? { lastSuccessAt: row.last_success_at } : {}),
    }));
  }

  getMcpRegistryRevision(): number {
    const row = this.db.prepare(
      "SELECT revision FROM mcp_registry_state WHERE singleton = 1",
    ).get() as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  getMcpServer(serverId: string): McpServerEntry | undefined {
    const row = this.db.prepare(
      "SELECT record_json FROM mcp_servers WHERE server_id = ?",
    ).get(serverId) as McpServerRow | undefined;
    return row ? JSON.parse(row.record_json) as McpServerEntry : undefined;
  }

  listMcpServers(projectId?: string): McpServerEntry[] {
    const rows = (projectId
      ? this.db.prepare(`
          SELECT record_json FROM mcp_servers
          WHERE scope = 'user' OR (scope = 'project' AND project_id = ?)
          ORDER BY name COLLATE NOCASE, scope, server_id
        `).all(projectId)
      : this.db.prepare(`
          SELECT record_json FROM mcp_servers
          WHERE scope = 'user'
          ORDER BY name COLLATE NOCASE, server_id
        `).all()) as unknown as McpServerRow[];
    return rows.map((row) => JSON.parse(row.record_json) as McpServerEntry);
  }

  executeMcpRegistryCommand(
    envelope: McpRegistryCommandEnvelope,
    preparedPut?: PreparedMcpPut,
    preparedRejection?: PreparedMcpRejection,
  ): McpRegistryCommandResult {
    if (this.getCommandIdDomains(envelope.commandId).some((domain) => domain !== "mcp")) {
      throw new Error("mcp_command_domain_conflict");
    }
    const envelopeJson = canonicalJson(envelope);
    const prior = this.db.prepare(
      "SELECT envelope_json, result_json FROM mcp_commands WHERE command_id = ?",
    ).get(envelope.commandId) as McpCommandRow | undefined;
    if (prior) {
      if (prior.envelope_json !== envelopeJson) throw new Error("mcp_command_id_conflict");
      return { ...(JSON.parse(prior.result_json) as McpRegistryCommandResult), replayed: true };
    }

    let result!: McpRegistryCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const concurrent = this.db.prepare(
        "SELECT envelope_json, result_json FROM mcp_commands WHERE command_id = ?",
      ).get(envelope.commandId) as McpCommandRow | undefined;
      if (concurrent) {
        if (concurrent.envelope_json !== envelopeJson) throw new Error("mcp_command_id_conflict");
        result = { ...(JSON.parse(concurrent.result_json) as McpRegistryCommandResult), replayed: true };
        this.db.exec("COMMIT");
        return result;
      }
      const revisionBefore = this.getMcpRegistryRevision();
      const reject = (code: string, message: string): McpRegistryCommandResult => ({
        protocol: "spaghedag.mcp-command-results",
        version: 1,
        commandId: envelope.commandId,
        intentType: envelope.intent.type,
        status: "rejected",
        replayed: false,
        revisionBefore,
        revisionAfter: revisionBefore,
        error: { code, message },
      });
      if (envelope.expectedRevision !== revisionBefore) {
        result = reject(
          "mcp_revision_conflict",
          `MCP registry revision changed (expected ${envelope.expectedRevision}, current ${revisionBefore})`,
        );
      } else if (envelope.intent.type === "mcp.put") {
        if (preparedRejection) {
          result = reject(preparedRejection.code, preparedRejection.message);
        } else if (!preparedPut || preparedPut.server.serverId !== envelope.intent.server.serverId) {
          throw new Error("prepared MCP server does not match the command intent");
        } else {
          const existing = this.getMcpServer(preparedPut.server.serverId);
          const pluginOwner = this.activePluginComponentOwner(preparedPut.server.serverId);
          const count = this.db.prepare("SELECT COUNT(*) AS count FROM mcp_servers")
            .get() as { count: number };
          const nameCollision = this.db.prepare(`
            SELECT server_id FROM mcp_servers
            WHERE scope = ? AND project_id IS ? AND name = ? COLLATE NOCASE
              AND server_id <> ?
            LIMIT 1
          `).get(
            preparedPut.server.scope,
            preparedPut.server.projectId ?? null,
            preparedPut.server.name,
            preparedPut.server.serverId,
          ) as { server_id: string } | undefined;
          if (pluginOwner) {
            result = reject(
              "mcp_plugin_owned",
              "This stable MCP server ID is reserved by an installed plugin component",
            );
          } else if (nameCollision) {
            result = reject(
              "mcp_name_conflict",
              "another MCP server in this scope already uses that case-insensitive name",
            );
          } else if (!existing && count.count >= preparedPut.maxRegistryServers) {
            result = reject(
              "mcp_catalog_full",
              `MCP registry is limited to ${preparedPut.maxRegistryServers} entries`,
            );
          } else {
            const now = Date.now();
            const server: McpServerEntry = {
              ...structuredClone(preparedPut.server),
              source: "configured",
              serverRevision: (existing?.serverRevision ?? 0) + 1,
              configDigest: preparedPut.configDigest,
              readiness: structuredClone(preparedPut.readiness),
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            };
            this.db.prepare(`
              INSERT INTO mcp_servers(
                server_id, scope, project_id, name, enabled, server_revision,
                config_digest, record_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(server_id) DO UPDATE SET
                scope = excluded.scope,
                project_id = excluded.project_id,
                name = excluded.name,
                enabled = excluded.enabled,
                server_revision = excluded.server_revision,
                config_digest = excluded.config_digest,
                record_json = excluded.record_json,
                updated_at = excluded.updated_at
            `).run(
              server.serverId,
              server.scope,
              server.projectId ?? null,
              server.name,
              server.enabled ? 1 : 0,
              server.serverRevision,
              server.configDigest,
              canonicalJson(server),
              server.createdAt,
              server.updatedAt,
            );
            result = {
              protocol: "spaghedag.mcp-command-results",
              version: 1,
              commandId: envelope.commandId,
              intentType: envelope.intent.type,
              status: "applied",
              replayed: false,
              revisionBefore,
              revisionAfter: revisionBefore + 1,
              result: { server },
            };
          }
        }
      } else {
        const pluginOwner = this.activePluginComponentOwner(envelope.intent.serverId);
        const existing = this.getMcpServer(envelope.intent.serverId);
        if (pluginOwner) {
          result = reject(
            "mcp_plugin_owned",
            "Plugin-owned MCP identities cannot be edited through ordinary MCP commands",
          );
        } else if (!existing) {
          result = reject("mcp_server_not_found", "MCP server not found");
        } else if (envelope.intent.type === "mcp.delete") {
          this.db.prepare("DELETE FROM mcp_servers WHERE server_id = ?").run(existing.serverId);
          result = {
            protocol: "spaghedag.mcp-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { deletedServerId: existing.serverId },
          };
        } else {
          const now = Date.now();
          const server: McpServerEntry = {
            ...existing,
            enabled: envelope.intent.enabled,
            serverRevision: existing.serverRevision + 1,
            configDigest: mcpConfigDigest({ ...existing, enabled: envelope.intent.enabled }),
            readiness: currentMcpReadiness(existing, now),
            updatedAt: now,
          };
          this.db.prepare(`
            UPDATE mcp_servers
            SET enabled = ?, server_revision = ?, config_digest = ?, record_json = ?, updated_at = ?
            WHERE server_id = ?
          `).run(
            server.enabled ? 1 : 0,
            server.serverRevision,
            server.configDigest,
            canonicalJson(server),
            now,
            server.serverId,
          );
          result = {
            protocol: "spaghedag.mcp-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { server },
          };
        }
      }
      if (result.status === "applied") {
        this.db.prepare(`
          UPDATE mcp_registry_state SET revision = ?, updated_at = ? WHERE singleton = 1
        `).run(result.revisionAfter, Date.now());
      }
      this.db.prepare(`
        INSERT INTO mcp_commands(command_id, envelope_json, result_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(envelope.commandId, envelopeJson, canonicalJson(result), Date.now());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  getAgentProfileRegistryRevision(): number {
    const row = this.db.prepare(
      "SELECT revision FROM agent_profile_registry_state WHERE singleton = 1",
    ).get() as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  getNativeAgentProfileEntry(profileId: string): AgentProfileCatalogEntry | undefined {
    const row = this.db.prepare(
      "SELECT record_json FROM agent_profile_installations WHERE profile_id = ?",
    ).get(profileId) as PluginJsonRow | undefined;
    return row ? JSON.parse(row.record_json) as AgentProfileCatalogEntry : undefined;
  }

  listNativeAgentProfileEntries(projectId?: string): AgentProfileCatalogEntry[] {
    const rows = (projectId
      ? this.db.prepare(`
          SELECT record_json FROM agent_profile_installations
          WHERE deleted_at IS NULL AND (scope = 'user' OR (scope = 'project' AND project_id = ?))
          ORDER BY profile_id
        `).all(projectId)
      : this.db.prepare(`
          SELECT record_json FROM agent_profile_installations
          WHERE deleted_at IS NULL AND scope = 'user'
          ORDER BY profile_id
        `).all()) as unknown as PluginJsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as AgentProfileCatalogEntry);
  }

  getNativeAgentProfileRevision(profileId: string, revisionId: string): AgentProfileRevisionRecord | undefined {
    const row = this.db.prepare(`
      SELECT record_json FROM agent_profile_revisions
      WHERE profile_id = ? AND revision_id = ?
    `).get(profileId, revisionId) as PluginJsonRow | undefined;
    return row ? JSON.parse(row.record_json) as AgentProfileRevisionRecord : undefined;
  }

  listNativeAgentProfileRevisions(profileId: string): AgentProfileRevisionRecord[] {
    const rows = this.db.prepare(`
      SELECT record_json FROM agent_profile_revisions
      WHERE profile_id = ? ORDER BY created_at DESC, revision_id
    `).all(profileId) as unknown as PluginJsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as AgentProfileRevisionRecord);
  }

  getAgentProfileRegistryCommand(commandId: string): StoredAgentProfileCommand | undefined {
    const row = this.db.prepare(`
      SELECT envelope_json, result_json FROM agent_profile_commands WHERE command_id = ?
    `).get(commandId) as AgentProfileCommandRow | undefined;
    return row ? {
      envelopeJson: row.envelope_json,
      result: JSON.parse(row.result_json) as AgentProfileRegistryCommandResult,
    } : undefined;
  }

  executeAgentProfileRegistryCommand(
    envelope: AgentProfileRegistryCommandEnvelope,
    prepared?: PreparedAgentProfileMutation,
    at = Date.now(),
  ): AgentProfileRegistryCommandResult {
    const envelopeJson = canonicalJson(envelope);
    const prior = this.getAgentProfileRegistryCommand(envelope.commandId);
    if (prior) {
      if (prior.envelopeJson !== envelopeJson) throw new Error("agent_profile_command_id_conflict");
      return { ...prior.result, replayed: true };
    }
    if (this.getCommandIdDomains(envelope.commandId).some((domain) => domain !== "agent-profile")) {
      throw new Error("agent_profile_command_domain_conflict");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const concurrent = this.getAgentProfileRegistryCommand(envelope.commandId);
      if (concurrent) {
        if (concurrent.envelopeJson !== envelopeJson) throw new Error("agent_profile_command_id_conflict");
        this.db.exec("COMMIT");
        return { ...concurrent.result, replayed: true };
      }
      if (this.getCommandIdDomains(envelope.commandId).some((domain) => domain !== "agent-profile")) {
        throw new Error("agent_profile_command_domain_conflict");
      }
      const revisionBefore = this.getAgentProfileRegistryRevision();
      const reject = (code: string, message: string): AgentProfileRegistryCommandResult => ({
        protocol: "spaghedag.agent-profile-command-results",
        version: 1,
        commandId: envelope.commandId,
        intentType: envelope.intent.type,
        status: "rejected",
        replayed: false,
        revisionBefore,
        revisionAfter: revisionBefore,
        error: { code, message },
      });
      let result: AgentProfileRegistryCommandResult;
      if (envelope.expectedRevision !== revisionBefore) {
        result = reject(
          "agent_profile_revision_conflict",
          `Agent profile registry revision changed (expected ${envelope.expectedRevision}, current ${revisionBefore})`,
        );
      } else if (envelope.intent.type === "agent-profile.create") {
        if (!prepared?.revision || prepared.profileId !== prepared.revision.profileId) {
          throw new Error("prepared agent profile does not match create intent");
        }
        const existing = this.getNativeAgentProfileEntry(prepared.profileId);
        const count = this.db.prepare(`
          SELECT COUNT(*) AS count FROM agent_profile_installations WHERE deleted_at IS NULL
        `).get() as { count: number };
        if (existing) {
          result = reject("agent_profile_id_conflict", "Agent profile identity is already allocated");
        } else if (count.count >= prepared.maxRegistryProfiles) {
          result = reject("agent_profile_catalog_full", `Agent profile registry is limited to ${prepared.maxRegistryProfiles} entries`);
        } else {
          const revision = prepared.revision;
          this.db.prepare(`
            INSERT INTO agent_profile_revisions(
              profile_id, revision_id, definition_digest, record_json, created_at
            ) VALUES (?, ?, ?, ?, ?)
          `).run(revision.profileId, revision.revisionId, revision.definitionDigest, canonicalJson(revision), revision.createdAt);
          const source = revision.source;
          if (source.type !== "native") throw new Error("native registry cannot store plugin profile source");
          const entry: AgentProfileCatalogEntry = {
            profileId: revision.profileId,
            scope: source.scope,
            ...(source.projectId ? { projectId: source.projectId } : {}),
            currentRevisionId: revision.revisionId,
            enabled: envelope.intent.enabled,
            mutable: true,
            sourceType: "native",
            revision,
            createdAt: at,
            updatedAt: at,
          };
          this.db.prepare(`
            INSERT INTO agent_profile_installations(
              profile_id, scope, project_id, current_revision_id, enabled,
              deleted_at, record_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
          `).run(
            entry.profileId,
            entry.scope,
            entry.projectId ?? null,
            entry.currentRevisionId,
            entry.enabled ? 1 : 0,
            canonicalJson(entry),
            entry.createdAt,
            entry.updatedAt,
          );
          result = {
            protocol: "spaghedag.agent-profile-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { entry },
          };
        }
      } else {
        const existing = this.getNativeAgentProfileEntry(envelope.intent.profileId);
        if (!existing || existing.deletedAt !== undefined) {
          result = reject("agent_profile_not_found", "Agent profile not found");
        } else if (existing.currentRevisionId !== envelope.intent.expectedProfileRevisionId) {
          result = reject("agent_profile_revision_stale", "Agent profile revision is stale");
        } else if (envelope.intent.type === "agent-profile.update") {
          if (!prepared?.revision || prepared.profileId !== existing.profileId
            || prepared.revision.profileId !== existing.profileId) {
            throw new Error("prepared agent profile does not match update intent");
          }
          if (prepared.revision.revisionId === existing.currentRevisionId) {
            result = reject("agent_profile_revision_unchanged", "Agent profile already points to this immutable definition");
          } else {
            const stored = this.getNativeAgentProfileRevision(existing.profileId, prepared.revision.revisionId);
            if (stored) {
              const semanticRevision = (revision: AgentProfileRevisionRecord): unknown => {
                const { createdAt: _createdAt, createdByCommandId: _createdByCommandId, ...semantic } = revision;
                return semantic;
              };
              if (canonicalJson(semanticRevision(stored)) !== canonicalJson(semanticRevision(prepared.revision))) {
                throw new Error("immutable agent profile revision id conflict");
              }
            }
            if (!stored) {
              this.db.prepare(`
                INSERT INTO agent_profile_revisions(
                  profile_id, revision_id, definition_digest, record_json, created_at
                ) VALUES (?, ?, ?, ?, ?)
              `).run(
                prepared.revision.profileId,
                prepared.revision.revisionId,
                prepared.revision.definitionDigest,
                canonicalJson(prepared.revision),
                prepared.revision.createdAt,
              );
            }
            const entry: AgentProfileCatalogEntry = {
              ...existing,
              currentRevisionId: (stored ?? prepared.revision).revisionId,
              // A semantic revert repoints to the originally retained
              // immutable record and preserves its creation provenance.
              revision: stored ?? prepared.revision,
              updatedAt: at,
            };
            this.db.prepare(`
              UPDATE agent_profile_installations
              SET current_revision_id = ?, record_json = ?, updated_at = ?
              WHERE profile_id = ?
            `).run(entry.currentRevisionId, canonicalJson(entry), at, entry.profileId);
            result = {
              protocol: "spaghedag.agent-profile-command-results",
              version: 1,
              commandId: envelope.commandId,
              intentType: envelope.intent.type,
              status: "applied",
              replayed: false,
              revisionBefore,
              revisionAfter: revisionBefore + 1,
              result: { entry },
            };
          }
        } else if (envelope.intent.type === "agent-profile.set-enabled") {
          const entry: AgentProfileCatalogEntry = {
            ...existing,
            enabled: envelope.intent.enabled,
            updatedAt: at,
          };
          this.db.prepare(`
            UPDATE agent_profile_installations
            SET enabled = ?, record_json = ?, updated_at = ? WHERE profile_id = ?
          `).run(entry.enabled ? 1 : 0, canonicalJson(entry), at, entry.profileId);
          result = {
            protocol: "spaghedag.agent-profile-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { entry },
          };
        } else {
          const deleted: AgentProfileCatalogEntry = {
            ...existing,
            enabled: false,
            updatedAt: at,
            deletedAt: at,
          };
          this.db.prepare(`
            UPDATE agent_profile_installations
            SET enabled = 0, deleted_at = ?, record_json = ?, updated_at = ? WHERE profile_id = ?
          `).run(at, canonicalJson(deleted), at, deleted.profileId);
          result = {
            protocol: "spaghedag.agent-profile-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { deletedProfileId: deleted.profileId },
          };
        }
      }
      if (result.status === "applied") {
        this.db.prepare(`
          UPDATE agent_profile_registry_state SET revision = ?, updated_at = ? WHERE singleton = 1
        `).run(result.revisionAfter, at);
      }
      this.db.prepare(`
        INSERT INTO agent_profile_commands(command_id, envelope_json, result_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(envelope.commandId, envelopeJson, canonicalJson(result), at);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  savePluginInspection(record: PluginInspection): void {
    if (record.status !== "ready") throw new Error("new plugin inspection must be ready");
    const existing = this.db.prepare(
      "SELECT record_json FROM plugin_inspections WHERE inspection_id = ?",
    ).get(record.inspectionId) as PluginJsonRow | undefined;
    const recordJson = canonicalJson(record);
    if (existing) {
      if (existing.record_json !== recordJson) throw new Error("plugin inspection id conflict");
      return;
    }
    this.db.prepare(`
      INSERT INTO plugin_inspections(
        inspection_id, status, scope, project_id, bundle_sha256, expires_at,
        record_json, created_at, updated_at
      ) VALUES (?, 'ready', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.inspectionId,
      record.scope,
      record.projectId ?? null,
      record.bundleSha256,
      record.expiresAt,
      recordJson,
      record.createdAt,
      record.createdAt,
    );
  }

  getPluginInspection(inspectionId: string): PluginInspection | undefined {
    const row = this.db.prepare(
      "SELECT record_json FROM plugin_inspections WHERE inspection_id = ?",
    ).get(inspectionId) as PluginJsonRow | undefined;
    return row ? JSON.parse(row.record_json) as PluginInspection : undefined;
  }

  getPluginRegistryRevision(): number {
    const row = this.db.prepare(
      "SELECT revision FROM plugin_registry_state WHERE singleton = 1",
    ).get() as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  getPluginInstallation(pluginId: string): PluginInstallationRecord | undefined {
    const row = this.db.prepare(
      "SELECT record_json FROM plugin_installations WHERE plugin_id = ?",
    ).get(pluginId) as PluginJsonRow | undefined;
    return row ? JSON.parse(row.record_json) as PluginInstallationRecord : undefined;
  }

  listPluginInstallations(projectId?: string): PluginInstallationRecord[] {
    const rows = (projectId
      ? this.db.prepare(`
          SELECT record_json FROM plugin_installations
          WHERE scope = 'user' OR (scope = 'project' AND project_id = ?)
          ORDER BY plugin_id
        `).all(projectId)
      : this.db.prepare(`
          SELECT record_json FROM plugin_installations
          WHERE scope = 'user'
          ORDER BY plugin_id
        `).all()) as unknown as PluginJsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as PluginInstallationRecord);
  }

  getPluginRevision(revisionId: string): PluginRevisionRecord | undefined {
    const row = this.db.prepare(
      "SELECT record_json FROM plugin_revisions WHERE revision_id = ?",
    ).get(revisionId) as PluginJsonRow | undefined;
    return row ? JSON.parse(row.record_json) as PluginRevisionRecord : undefined;
  }

  listPluginRevisions(pluginId: string): PluginRevisionRecord[] {
    const rows = this.db.prepare(`
      SELECT record_json FROM plugin_revisions
      WHERE plugin_id = ?
      ORDER BY created_at DESC, revision_id
    `).all(pluginId) as unknown as PluginJsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as PluginRevisionRecord);
  }

  listPluginHookTrustBindings(pluginId: string, revisionId: string): PluginHookTrustBinding[] {
    const rows = this.db.prepare(`
      SELECT record_json FROM plugin_hook_trust
      WHERE plugin_id = ? AND revision_id = ?
      ORDER BY hook_id
    `).all(pluginId, revisionId) as unknown as PluginJsonRow[];
    return rows.map((row) => JSON.parse(row.record_json) as PluginHookTrustBinding);
  }

  getPluginRegistryCommand(commandId: string): StoredPluginCommand | undefined {
    const row = this.db.prepare(
      "SELECT envelope_json, result_json FROM plugin_commands WHERE command_id = ?",
    ).get(commandId) as PluginCommandRow | undefined;
    return row ? {
      envelopeJson: row.envelope_json,
      result: JSON.parse(row.result_json) as PluginRegistryCommandResult,
    } : undefined;
  }

  private pluginHookTrustView(revision: PluginRevisionRecord): PluginCatalogEntry["hookTrust"] {
    if (revision.hookDefinitions.length === 0) {
      return { state: "not_applicable", trustedHookIds: [], bindings: [] };
    }
    const definitionById = new Map(
      revision.hookDefinitions.map((hook) => [hook.hookId, hook.definitionDigest]),
    );
    const bindings = this.listPluginHookTrustBindings(revision.pluginId, revision.revisionId)
      .filter((binding) => definitionById.get(binding.hookId) === binding.hookDefinitionDigest);
    const trustedHookIds = bindings.filter((binding) => binding.trusted).map((binding) => binding.hookId);
    return {
      state: trustedHookIds.length === 0
        ? "none"
        : trustedHookIds.length === revision.hookDefinitions.length ? "complete" : "partial",
      trustedHookIds,
      bindings,
    };
  }

  private activePluginComponentOwner(componentId: string): {
    pluginId: string;
    revisionId: string;
  } | undefined {
    const rows = this.db.prepare(`
      SELECT record_json FROM plugin_installations
      WHERE deleted_at IS NULL
      ORDER BY plugin_id
    `).all() as unknown as PluginJsonRow[];
    for (const row of rows) {
      const installation = JSON.parse(row.record_json) as PluginInstallationRecord;
      const revision = this.getPluginRevision(installation.currentRevisionId);
      if (revision?.components.some((component) => component.componentId === componentId)) {
        return { pluginId: installation.pluginId, revisionId: installation.currentRevisionId };
      }
    }
    return undefined;
  }

  private pluginEntry(pluginId: string): PluginCatalogEntry {
    const installation = this.getPluginInstallation(pluginId);
    if (!installation || installation.deletedAt !== undefined) {
      throw new Error("plugin installation is unavailable");
    }
    const revision = this.getPluginRevision(installation.currentRevisionId);
    if (!revision) throw new Error("plugin revision is unavailable");
    return {
      ...revision,
      enabled: installation.enabled,
      hookTrust: this.pluginHookTrustView(revision),
      installedAt: installation.installedAt,
      updatedAt: installation.updatedAt,
    };
  }

  executePluginRegistryCommand(
    envelope: PluginRegistryCommandEnvelope,
    preparedPut?: PreparedPluginPut,
    preparedRejection?: PreparedPluginRejection,
    at = Date.now(),
  ): PluginRegistryCommandResult {
    const envelopeJson = canonicalJson(envelope);
    const prior = this.getPluginRegistryCommand(envelope.commandId);
    if (prior) {
      if (prior.envelopeJson !== envelopeJson) throw new Error("plugin_command_id_conflict");
      return { ...prior.result, replayed: true };
    }

    let result!: PluginRegistryCommandResult;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const concurrent = this.getPluginRegistryCommand(envelope.commandId);
      if (concurrent) {
        if (concurrent.envelopeJson !== envelopeJson) throw new Error("plugin_command_id_conflict");
        result = { ...concurrent.result, replayed: true };
        this.db.exec("COMMIT");
        return result;
      }
      const revisionBefore = this.getPluginRegistryRevision();
      const reject = (code: string, message: string): PluginRegistryCommandResult => ({
        protocol: "spaghedag.plugin-command-results",
        version: 1,
        commandId: envelope.commandId,
        intentType: envelope.intent.type,
        status: "rejected",
        replayed: false,
        revisionBefore,
        revisionAfter: revisionBefore,
        error: { code, message },
      });
      if (envelope.expectedRevision !== revisionBefore) {
        result = reject(
          "plugin_revision_conflict",
          `Plugin registry revision changed (expected ${envelope.expectedRevision}, current ${revisionBefore})`,
        );
      } else if (envelope.intent.type === "plugin.put") {
        if (preparedRejection) {
          result = reject(preparedRejection.code, preparedRejection.message);
        } else if (!preparedPut
          || preparedPut.inspectionId !== envelope.intent.inspectionId
          || preparedPut.revision.pluginId !== envelope.intent.pluginId
          || preparedPut.revision.bundleSha256 !== envelope.intent.expectedBundleSha256) {
          throw new Error("prepared plugin revision does not match command intent");
        } else {
          const inspection = this.getPluginInspection(preparedPut.inspectionId);
          const existing = this.getPluginInstallation(envelope.intent.pluginId);
          const activeCount = this.db.prepare(
            "SELECT COUNT(*) AS count FROM plugin_installations WHERE deleted_at IS NULL",
          ).get() as { count: number };
          if (!inspection || inspection.status !== "ready") {
            result = reject("plugin_inspection_consumed", "Plugin inspection is no longer ready");
          } else if (inspection.bundleSha256 !== preparedPut.revision.bundleSha256) {
            result = reject("plugin_bundle_digest_mismatch", "Prepared revision does not match inspected bytes");
          } else if (existing && (existing.scope !== preparedPut.revision.scope
            || existing.projectId !== preparedPut.revision.projectId)) {
            result = reject("plugin_scope_immutable", "A stable plugin ID cannot move between ownership scopes");
          } else if ((!existing || existing.deletedAt !== undefined)
            && activeCount.count >= preparedPut.maxRegistryPlugins) {
            result = reject("plugin_catalog_full", `Plugin registry is limited to ${preparedPut.maxRegistryPlugins} entries`);
          } else if (existing && existing.deletedAt === undefined
            && existing.currentRevisionId === preparedPut.revision.revisionId) {
            result = reject("plugin_revision_unchanged", "Installed plugin already points to these immutable bytes");
          } else {
            const componentConflict = preparedPut.revision.components.find((component) => {
              const owner = this.activePluginComponentOwner(component.componentId);
              return (owner !== undefined && owner.pluginId !== preparedPut.revision.pluginId)
                || (component.kind === "mcp" && this.getMcpServer(component.componentId) !== undefined);
            });
            const storedRevision = this.getPluginRevision(preparedPut.revision.revisionId);
            const reinstallingSameRevision = existing?.deletedAt !== undefined
              && existing.currentRevisionId === preparedPut.revision.revisionId;
            if (componentConflict) {
              result = reject(
                "plugin_component_owned",
                "A discovered component stable ID is already owned by another plugin or configured MCP entry",
              );
            } else if (storedRevision && !reinstallingSameRevision) {
              result = reject("plugin_revision_already_exists", "Plugin update must create a new immutable revision");
            } else {
              if (storedRevision) {
                const {
                  createdAt: _storedCreatedAt,
                  createdByCommandId: _storedCreatedBy,
                  ...storedIdentity
                } = storedRevision;
                const {
                  createdAt: _preparedCreatedAt,
                  createdByCommandId: _preparedCreatedBy,
                  ...preparedIdentity
                } = preparedPut.revision;
                if (storedIdentity.materialization.parserVersion === "spaghedag.plugin-components/2"
                  && preparedIdentity.materialization.parserVersion === "spaghedag.plugin-components/2") {
                  storedIdentity.materialization = {
                    ...storedIdentity.materialization,
                    agentProfileDefinitions: storedIdentity.materialization.agentProfileDefinitions.map((definition) => ({
                      ...definition,
                      profile: { ...definition.profile, createdAt: 0 },
                    })),
                  };
                  preparedIdentity.materialization = {
                    ...preparedIdentity.materialization,
                    agentProfileDefinitions: preparedIdentity.materialization.agentProfileDefinitions.map((definition) => ({
                      ...definition,
                      profile: { ...definition.profile, createdAt: 0 },
                    })),
                  };
                }
                if (canonicalJson(storedIdentity) !== canonicalJson(preparedIdentity)) {
                  throw new Error("immutable plugin revision id conflict");
                }
              }
              if (!storedRevision) {
                this.db.prepare(`
                  INSERT INTO plugin_revisions(revision_id, plugin_id, bundle_sha256, record_json, created_at)
                  VALUES (?, ?, ?, ?, ?)
                `).run(
                  preparedPut.revision.revisionId,
                  preparedPut.revision.pluginId,
                  preparedPut.revision.bundleSha256,
                  canonicalJson(preparedPut.revision),
                  preparedPut.revision.createdAt,
                );
              }
              const installation: PluginInstallationRecord = {
                pluginId: envelope.intent.pluginId,
                scope: preparedPut.revision.scope,
                ...(preparedPut.revision.projectId ? { projectId: preparedPut.revision.projectId } : {}),
                currentRevisionId: preparedPut.revision.revisionId,
                enabled: envelope.intent.enabled,
                installedAt: existing?.installedAt ?? at,
                updatedAt: at,
              };
              this.db.prepare(`
                INSERT INTO plugin_installations(
                  plugin_id, scope, project_id, current_revision_id, enabled,
                  deleted_at, record_json, installed_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
                ON CONFLICT(plugin_id) DO UPDATE SET
                  scope = excluded.scope,
                  project_id = excluded.project_id,
                  current_revision_id = excluded.current_revision_id,
                  enabled = excluded.enabled,
                  deleted_at = NULL,
                  record_json = excluded.record_json,
                  updated_at = excluded.updated_at
              `).run(
                installation.pluginId,
                installation.scope,
                installation.projectId ?? null,
                installation.currentRevisionId,
                installation.enabled ? 1 : 0,
                canonicalJson(installation),
                installation.installedAt,
                installation.updatedAt,
              );
              const consumed: PluginInspection = {
                ...inspection,
                status: "consumed",
                consumedBy: {
                  pluginId: installation.pluginId,
                  revisionId: installation.currentRevisionId,
                },
              };
              this.db.prepare(`
                UPDATE plugin_inspections
                SET status = 'consumed', record_json = ?, updated_at = ?
                WHERE inspection_id = ? AND status = 'ready'
              `).run(canonicalJson(consumed), at, inspection.inspectionId);
              result = {
                protocol: "spaghedag.plugin-command-results",
                version: 1,
                commandId: envelope.commandId,
                intentType: envelope.intent.type,
                status: "applied",
                replayed: false,
                revisionBefore,
                revisionAfter: revisionBefore + 1,
                result: { entry: this.pluginEntry(installation.pluginId) },
              };
            }
          }
        }
      } else {
        const installation = this.getPluginInstallation(envelope.intent.pluginId);
        if (!installation || installation.deletedAt !== undefined) {
          result = reject("plugin_not_found", "Plugin not found");
        } else if (envelope.intent.type === "plugin.delete") {
          const deleted: PluginInstallationRecord = {
            ...installation,
            enabled: false,
            updatedAt: at,
            deletedAt: at,
          };
          this.db.prepare(`
            UPDATE plugin_installations
            SET enabled = 0, deleted_at = ?, record_json = ?, updated_at = ?
            WHERE plugin_id = ?
          `).run(at, canonicalJson(deleted), at, installation.pluginId);
          result = {
            protocol: "spaghedag.plugin-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { deletedPluginId: installation.pluginId },
          };
        } else if (envelope.intent.type === "plugin.set-enabled") {
          const updated: PluginInstallationRecord = {
            ...installation,
            enabled: envelope.intent.enabled,
            updatedAt: at,
          };
          this.db.prepare(`
            UPDATE plugin_installations
            SET enabled = ?, record_json = ?, updated_at = ?
            WHERE plugin_id = ?
          `).run(updated.enabled ? 1 : 0, canonicalJson(updated), at, installation.pluginId);
          result = {
            protocol: "spaghedag.plugin-command-results",
            version: 1,
            commandId: envelope.commandId,
            intentType: envelope.intent.type,
            status: "applied",
            replayed: false,
            revisionBefore,
            revisionAfter: revisionBefore + 1,
            result: { entry: this.pluginEntry(installation.pluginId) },
          };
        } else {
          const revision = this.getPluginRevision(envelope.intent.revisionId);
          if (!revision || revision.pluginId !== installation.pluginId) {
            result = reject("plugin_revision_foreign", "Hook trust revision does not belong to this plugin");
          } else if (installation.currentRevisionId !== envelope.intent.revisionId) {
            result = reject("plugin_revision_stale", "Hook trust can bind only the current immutable revision");
          } else {
            const hookById = new Map(revision.hookDefinitions.map((hook) => [hook.hookId, hook]));
            let trustError: PluginRegistryCommandResult | undefined;
            for (const reviewed of envelope.intent.hooks) {
              const hook = hookById.get(reviewed.hookId);
              if (!hook) {
                trustError = reject("plugin_hook_foreign", "Reviewed hook does not belong to this revision");
                break;
              }
              if (hook.definitionDigest !== reviewed.hookDefinitionDigest) {
                trustError = reject("plugin_hook_digest_stale", "Reviewed hook definition digest is stale");
                break;
              }
              if (!hook.valid || hook.executor.type === "unsupported") {
                trustError = reject("plugin_hook_unsupported", "Unsupported hook definitions cannot be trusted for execution");
                break;
              }
            }
            if (trustError) {
              result = trustError;
            } else {
              for (const reviewed of envelope.intent.hooks) {
                const binding: PluginHookTrustBinding = {
                  hookId: reviewed.hookId,
                  hookDefinitionDigest: reviewed.hookDefinitionDigest,
                  trusted: envelope.intent.trusted,
                  commandId: envelope.commandId,
                  updatedAt: at,
                };
                this.db.prepare(`
                  INSERT INTO plugin_hook_trust(
                    plugin_id, revision_id, hook_id, hook_definition_digest,
                    trusted, command_id, record_json, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(plugin_id, revision_id, hook_id) DO UPDATE SET
                    hook_definition_digest = excluded.hook_definition_digest,
                    trusted = excluded.trusted,
                    command_id = excluded.command_id,
                    record_json = excluded.record_json,
                    updated_at = excluded.updated_at
                `).run(
                  installation.pluginId,
                  revision.revisionId,
                  binding.hookId,
                  binding.hookDefinitionDigest,
                  binding.trusted ? 1 : 0,
                  binding.commandId,
                  canonicalJson(binding),
                  binding.updatedAt,
                );
              }
              const entry = this.pluginEntry(installation.pluginId);
              result = {
                protocol: "spaghedag.plugin-command-results",
                version: 1,
                commandId: envelope.commandId,
                intentType: envelope.intent.type,
                status: "applied",
                replayed: false,
                revisionBefore,
                revisionAfter: revisionBefore + 1,
                result: { entry, trustedHookIds: entry.hookTrust.trustedHookIds },
              };
            }
          }
        }
      }
      if (result.status === "applied") {
        this.db.prepare(`
          UPDATE plugin_registry_state SET revision = ?, updated_at = ? WHERE singleton = 1
        `).run(result.revisionAfter, at);
      }
      this.db.prepare(`
        INSERT INTO plugin_commands(command_id, envelope_json, result_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(envelope.commandId, envelopeJson, canonicalJson(result), at);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  saveProject(project: ProjectRecord): void {
    this.db
      .prepare(`
        INSERT INTO projects(
          id, root, name, archived, pinned, last_opened_at,
          record_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          archived = excluded.archived,
          pinned = excluded.pinned,
          last_opened_at = excluded.last_opened_at,
          record_json = excluded.record_json,
          updated_at = excluded.updated_at
      `)
      .run(
        project.id,
        project.root,
        project.name,
        project.archived ? 1 : 0,
        project.pinned ? 1 : 0,
        project.lastOpenedAt,
        JSON.stringify(project),
        project.createdAt,
        project.updatedAt,
      );
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM projects WHERE id = ?").get(id) as
      | ProjectRow
      | undefined;
    return row ? JSON.parse(row.record_json) as ProjectRecord : undefined;
  }

  findProjectByRoot(root: string): ProjectRecord | undefined {
    const row = this.db.prepare("SELECT record_json FROM projects WHERE root = ?").get(root) as
      | ProjectRow
      | undefined;
    return row ? JSON.parse(row.record_json) as ProjectRecord : undefined;
  }

  listProjects(includeArchived = false): ProjectRecord[] {
    const rows = this.db
      .prepare(`SELECT record_json FROM projects${includeArchived ? "" : " WHERE archived = 0"} ORDER BY pinned DESC, last_opened_at DESC, name COLLATE NOCASE`)
      .all() as unknown as ProjectRow[];
    return rows.map((row) => JSON.parse(row.record_json) as ProjectRecord);
  }

  appendFlowRevision(revision: FlowRevision): void {
    this.db.prepare(`
      INSERT INTO flow_revisions(
        revision_id, graph_id, scope, project_id, authored_kind, task_id,
        graph_sha256, record_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      revision.revisionId,
      revision.graphId,
      revision.scope,
      revision.projectId ?? null,
      revision.authoredBy.kind,
      "taskId" in revision.authoredBy ? revision.authoredBy.taskId : null,
      revision.graphSha256,
      JSON.stringify(revision),
      revision.createdAt,
    );
  }

  getFlowRevision(revisionId: string): FlowRevision | undefined {
    const row = this.db.prepare("SELECT record_json FROM flow_revisions WHERE revision_id = ?")
      .get(revisionId) as FlowRevisionRow | undefined;
    return row ? JSON.parse(row.record_json) as FlowRevision : undefined;
  }

  listFlowRevisions(graphId: string, limit = 200): FlowRevision[] {
    const bounded = Math.max(1, Math.min(1_000, Math.trunc(limit)));
    const rows = this.db.prepare(`
      SELECT record_json FROM flow_revisions
      WHERE graph_id = ? ORDER BY created_at DESC, revision_id DESC LIMIT ?
    `).all(graphId, bounded) as unknown as FlowRevisionRow[];
    return rows.map((row) => JSON.parse(row.record_json) as FlowRevision);
  }

  saveFlowProposal(proposal: FlowProposal): void {
    this.db.prepare(`
      INSERT INTO flow_proposals(
        proposal_id, graph_id, scope, project_id, task_id, authored_kind,
        kind, status, evidence_digest, record_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET
        status = excluded.status,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `).run(
      proposal.proposalId,
      proposal.graphId,
      proposal.scope,
      proposal.projectId ?? null,
      proposal.taskId,
      proposal.authoredBy,
      proposal.kind,
      proposal.status,
      proposal.evidenceDigest,
      JSON.stringify(proposal),
      proposal.createdAt,
      proposal.updatedAt,
    );
  }

  getFlowProposal(proposalId: string): FlowProposal | undefined {
    const row = this.db.prepare("SELECT record_json FROM flow_proposals WHERE proposal_id = ?")
      .get(proposalId) as FlowProposalRow | undefined;
    return row ? JSON.parse(row.record_json) as FlowProposal : undefined;
  }

  listFlowProposals(filter: {
    graphId?: string;
    projectId?: string;
    status?: FlowProposal["status"];
    limit?: number;
  } = {}): FlowProposal[] {
    const where: string[] = [];
    const values: Array<string | number> = [];
    if (filter.graphId) { where.push("graph_id = ?"); values.push(filter.graphId); }
    if (filter.projectId) { where.push("project_id = ?"); values.push(filter.projectId); }
    if (filter.status) { where.push("status = ?"); values.push(filter.status); }
    const bounded = Math.max(1, Math.min(1_000, Math.trunc(filter.limit ?? 300)));
    values.push(bounded);
    const rows = this.db.prepare(`SELECT record_json FROM flow_proposals${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, proposal_id DESC LIMIT ?`)
      .all(...values) as unknown as FlowProposalRow[];
    return rows.map((row) => JSON.parse(row.record_json) as FlowProposal);
  }

  saveKnowledgeEntry(entry: KnowledgeEntry): void {
    this.db
      .prepare(`
        INSERT INTO knowledge_entries(
          id, scope, project_key, kind, status, title, body,
          record_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          project_key = excluded.project_key,
          kind = excluded.kind,
          status = excluded.status,
          title = excluded.title,
          body = excluded.body,
          record_json = excluded.record_json,
          updated_at = excluded.updated_at
      `)
      .run(
        entry.id,
        entry.scope,
        entry.projectKey ?? null,
        entry.kind,
        entry.status,
        entry.title,
        entry.body,
        JSON.stringify(entry),
        entry.createdAt,
        entry.updatedAt,
      );
  }

  getKnowledgeEntry(id: string): KnowledgeEntry | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM knowledge_entries WHERE id = ?")
      .get(id) as KnowledgeRow | undefined;
    return row ? JSON.parse(row.record_json) as KnowledgeEntry : undefined;
  }

  listKnowledgeEntries(filter: KnowledgeFilter = {}): KnowledgeEntry[] {
    const where: string[] = [];
    const values: Array<string | number> = [];
    if (filter.projectKey) {
      if (filter.includeGlobal) {
        where.push("(project_key = ? OR scope = 'global')");
      } else {
        where.push("project_key = ?");
      }
      values.push(filter.projectKey);
    }
    if (filter.kind) {
      where.push("kind = ?");
      values.push(filter.kind);
    }
    if (filter.status) {
      where.push("status = ?");
      values.push(filter.status);
    }
    if (filter.query?.trim()) {
      where.push("(lower(title) LIKE ? OR lower(body) LIKE ? OR lower(record_json) LIKE ?)");
      const query = `%${filter.query.trim().toLowerCase()}%`;
      values.push(query, query, query);
    }
    const limit = Math.max(1, Math.min(2_000, filter.limit ?? 300));
    const sql = `SELECT record_json FROM knowledge_entries${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY CASE status WHEN 'pinned' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`;
    values.push(limit);
    const rows = this.db.prepare(sql).all(...values) as unknown as KnowledgeRow[];
    return rows.map((row) => JSON.parse(row.record_json) as KnowledgeEntry);
  }

  saveModelObservation(observation: ModelObservation): void {
    this.db
      .prepare(`
        INSERT INTO model_observations(
          id, run_id, node_id, project_key, provider, model, task_kind,
          task_category, project_area, effort, stage, status, quality,
          comparison_id, record_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          quality = excluded.quality,
          comparison_id = excluded.comparison_id,
          record_json = excluded.record_json
      `)
      .run(
        observation.id,
        observation.runId,
        observation.nodeId,
        observation.projectKey,
        observation.provider,
        observation.model,
        observation.taskKind,
        observation.taskCategory ?? null,
        observation.projectArea ?? null,
        observation.effort ?? null,
        observation.stage,
        observation.status,
        observation.quality ?? null,
        observation.comparisonId ?? null,
        JSON.stringify(observation),
        observation.createdAt,
      );
  }

  /** Rewrite only the full record_json of an existing observation row. */
  updateModelObservationRecord(observation: ModelObservation): void {
    this.db
      .prepare("UPDATE model_observations SET record_json = ? WHERE id = ?")
      .run(JSON.stringify(observation), observation.id);
  }

  listModelObservations(filter: ObservationFilter = {}): ModelObservation[] {
    const where: string[] = [];
    const values: Array<string | number> = [];
    if (filter.runId) {
      where.push("run_id = ?");
      values.push(filter.runId);
    }
    if (filter.projectKey && !filter.includeOtherProjects) {
      where.push("project_key = ?");
      values.push(filter.projectKey);
    }
    if (filter.provider) {
      where.push("provider = ?");
      values.push(filter.provider);
    }
    if (filter.model) {
      where.push("model = ?");
      values.push(filter.model);
    }
    if (filter.taskKind) {
      where.push("task_kind = ?");
      values.push(filter.taskKind);
    }
    if (filter.taskCategory) {
      where.push("task_category = ?");
      values.push(filter.taskCategory);
    }
    if (filter.projectArea) {
      where.push("project_area = ?");
      values.push(filter.projectArea);
    }
    if (filter.effort) {
      where.push("effort = ?");
      values.push(filter.effort);
    }
    if (filter.stage) {
      where.push("stage = ?");
      values.push(filter.stage);
    }
    if (filter.since) {
      where.push("created_at >= ?");
      values.push(filter.since);
    }
    const limit = Math.max(1, Math.min(20_000, filter.limit ?? 5_000));
    const sql = `SELECT record_json FROM model_observations${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    values.push(limit);
    const rows = this.db.prepare(sql).all(...values) as unknown as ObservationRow[];
    return rows.map((row) => JSON.parse(row.record_json) as ModelObservation);
  }

  /**
   * Reconcile explicit control turns around startup admission. A committed
   * same-turn run-end is proof that provider execution reached its legacy
   * terminal boundary; an admitted/not-dispatched turn is proof that no
   * provider dispatch occurred. Every other orphan remains interrupted and is
   * classified from the runtime/effect journal after normal startup recovery.
   */
  private requeueUndispatchedPromptTurnAtStartup(
    row: TaskTurnRow,
    run: RunRecord,
    at: number,
  ): TaskEventEnvelope {
    if (!row.queue_item_id || row.status !== "admitted" || row.dispatch_state !== "not_dispatched") {
      throw new Error("only an undispatched queued turn can be returned to FIFO");
    }
    let event: TaskEventEnvelope;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT * FROM task_turns WHERE turn_id = ?")
        .get(row.turn_id) as TaskTurnRow | undefined;
      if (!current || current.status !== "admitted" || current.dispatch_state !== "not_dispatched") {
        throw new Error("queued turn changed before startup requeue");
      }
      const previous = this.db.prepare(`
        SELECT status FROM task_turns
        WHERE task_id = ? AND ordinal < ? AND status IN ('succeeded', 'failed', 'interrupted')
        ORDER BY ordinal DESC LIMIT 1
      `).get(row.task_id, row.ordinal) as { status: TerminalTaskTurnStatus } | undefined;
      const previousRunEnd = this.db.prepare(`
        SELECT payload_json FROM run_events
        WHERE run_id = ? AND event_type = 'run-end' AND seq < COALESCE(?, 9223372036854775807)
        ORDER BY seq DESC LIMIT 1
      `).get(row.task_id, row.start_seq) as { payload_json: string } | undefined;
      event = this.appendTaskEventInTransaction(row.task_id, {
        type: "turn-end",
        turnId: row.turn_id,
        queueItemId: row.queue_item_id,
        status: "interrupted",
        reason: "crash_before_dispatch_requeued",
        finalOutput: run.finalOutput,
        totalUsage: run.totalUsage,
        recoveryState: "unavailable",
        ts: at,
      }, at, row.turn_id);
      this.db.prepare(`
        UPDATE task_turns
        SET status = 'interrupted', dispatch_state = 'settled', end_seq = ?, ended_at = ?,
            reason = 'crash_before_dispatch_requeued'
        WHERE turn_id = ? AND status = 'admitted' AND dispatch_state = 'not_dispatched'
      `).run(event.seq, at, row.turn_id);
      this.db.prepare(`
        UPDATE prompt_queue
        SET status = 'queued', admitted_turn_id = NULL, updated_at = ?
        WHERE queue_item_id = ? AND status = 'admitted' AND admitted_turn_id = ?
      `).run(at, row.queue_item_id, row.turn_id);
      this.db.prepare(`
        UPDATE task_control
        SET active_turn_id = NULL, blocked_reason = NULL, updated_at = ?
        WHERE task_id = ? AND active_turn_id = ?
      `).run(at, row.task_id, row.turn_id);
      const previousRunEndStatus = previousRunEnd
        ? (JSON.parse(previousRunEnd.payload_json) as Extract<WsEvent, { type: "run-end" }>).status
        : undefined;
      run.status = previous?.status === "succeeded"
        ? "ok"
        : previous?.status === "failed"
          ? "error"
          : previous?.status === "interrupted"
            ? "stopped"
            : previousRunEndStatus === "ok" ? "ok" : "error";
      run.endedAt = at;
      run.updatedAt = at;
      if (run.status === "ok") delete run.error;
      else run.error = "server restarted before queued prompt dispatch";
      run.events.push(event.payload as WsEvent);
      this.saveRun(run);
      this.db.prepare(`
        UPDATE task_runtime
        SET execution_state = 'interrupted', recovery_state = 'unavailable',
            recovery_reason = 'crash_before_dispatch_requeued', updated_at = ?
        WHERE task_id = ? AND generation = ?
      `).run(at, row.task_id, row.generation);
      this.db.prepare(`
        UPDATE execution_generations SET ended_at = ?, terminal_state = 'interrupted'
        WHERE task_id = ? AND generation = ?
      `).run(at, row.task_id, row.generation);
      this.db.prepare(`
        UPDATE scheduler_generations SET status = 'abandoned', updated_at = ?
        WHERE task_id = ? AND generation = ? AND status = 'running'
      `).run(at, row.task_id, row.generation);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.publishTaskEvents([event]);
    return event;
  }

  private reconcileTaskTurnsAtStartup(
    phase: "before-run-recovery" | "after-run-recovery",
    at = Date.now(),
  ): string[] {
    const rows = this.db.prepare(`
      SELECT * FROM task_turns
      WHERE status IN ('admitted', 'dispatching', 'running', 'waiting_approval', 'cancelling')
      ORDER BY task_id, ordinal
    `).all() as unknown as TaskTurnRow[];
    const reconciled = new Set<string>();
    for (const row of rows) {
      const run = this.getRun(row.task_id);
      if (!run) continue;
      const runEnd = this.db.prepare(`
        SELECT payload_json FROM run_events
        WHERE run_id = ? AND turn_id = ? AND event_type = 'run-end'
        ORDER BY seq DESC LIMIT 1
      `).get(row.task_id, row.turn_id) as { payload_json: string } | undefined;
      const uncertainEffects = this.listEffects(row.task_id).filter((effect) =>
        effect.generation === row.generation
        && ["prepared", "in_flight", "uncertain", "needs_operator"].includes(effect.state));
      const pendingApprovals = this.pendingApprovalIds(row.task_id);

      if (!runEnd
        && row.status === "admitted"
        && row.dispatch_state === "not_dispatched"
        && !row.queue_item_id
        && this.isUndispatchedFreshAutomationTurn(row.task_id, row.turn_id)) {
        continue;
      }

      if (phase === "before-run-recovery") {
        if (runEnd) {
          const event = JSON.parse(runEnd.payload_json) as Extract<WsEvent, { type: "run-end" }>;
          const operatorInterrupted = row.status === "cancelling";
          const ambiguous = uncertainEffects.length > 0 || pendingApprovals.length > 0;
          this.settleTaskTurn({
            taskId: row.task_id,
            turnId: row.turn_id,
            status: operatorInterrupted || ambiguous
              ? "interrupted"
              : event.status === "ok" ? "succeeded" : "failed",
            finalOutput: event.finalOutput,
            totalUsage: event.totalUsage,
            ...(operatorInterrupted
              ? { reason: "operator_interrupt" }
              : ambiguous ? { reason: "terminal_boundary_has_unsettled_effects" } : {}),
            recoveryState: ambiguous ? "needs_operator" : "none",
            at,
          });
          reconciled.add(row.task_id);
        } else if (row.status === "admitted" && row.dispatch_state === "not_dispatched") {
          if (row.queue_item_id) {
            this.requeueUndispatchedPromptTurnAtStartup(row, run, at);
          } else {
            this.settleTaskTurn({
              taskId: row.task_id,
              turnId: row.turn_id,
              status: "interrupted",
              finalOutput: run.finalOutput,
              totalUsage: run.totalUsage,
              reason: "crash_before_dispatch",
              recoveryState: "unavailable",
              at,
            });
          }
          reconciled.add(row.task_id);
        }
        continue;
      }

      if (runEnd) continue;
      const runtime = this.getTaskRuntime(row.task_id);
      const recoveryState = runtime?.recoveryState === "recoverable"
        ? "recoverable"
        : runtime?.recoveryState === "needs_operator"
          ? "needs_operator"
          : "unavailable";
      this.settleTaskTurn({
        taskId: row.task_id,
        turnId: row.turn_id,
        status: "interrupted",
        finalOutput: run.finalOutput,
        totalUsage: run.totalUsage,
        reason: runtime?.recoveryReason ?? "server_restarted_during_turn",
        recoveryState,
        at,
      });
      reconciled.add(row.task_id);
    }
    return [...reconciled];
  }

  private isUndispatchedFreshAutomationTurn(taskId: string, turnId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1
      FROM automation_occurrences AS occurrence
      JOIN task_turns AS turn ON turn.turn_id = occurrence.turn_id
      WHERE occurrence.task_id = ?
        AND occurrence.turn_id = ?
        AND occurrence.target_kind = 'fresh_task'
        AND occurrence.status = 'admitted'
        AND occurrence.dispatch_state = 'not_dispatched'
        AND turn.status = 'admitted'
        AND turn.dispatch_state = 'not_dispatched'
        AND turn.queue_item_id IS NULL
    `).get(taskId, turnId));
  }

  listUndispatchedFreshAutomationTaskIds(): string[] {
    const rows = this.db.prepare(`
      SELECT occurrence.task_id AS task_id
      FROM automation_occurrences AS occurrence
      JOIN task_turns AS turn ON turn.turn_id = occurrence.turn_id
      WHERE occurrence.task_id IS NOT NULL
        AND occurrence.target_kind = 'fresh_task'
        AND occurrence.status = 'admitted'
        AND occurrence.dispatch_state = 'not_dispatched'
        AND turn.status = 'admitted'
        AND turn.dispatch_state = 'not_dispatched'
        AND turn.queue_item_id IS NULL
      ORDER BY occurrence.cursor
    `).all() as unknown as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  reconcileTaskTurnSteersAtStartup(): string[] {
    const rows = this.db.prepare(`
      SELECT source_call_id, state FROM effects
      WHERE source_kind = 'turn-steer'
        AND operation = 'turn.steer'
        AND state IN ('prepared', 'in_flight', 'uncertain')
      ORDER BY prepared_at, effect_id
    `).all() as unknown as Array<{ source_call_id: string; state: EffectState }>;
    const reconciled: string[] = [];
    for (const row of rows) {
      if (row.state === "prepared") {
        this.rejectTaskTurnSteer(
          row.source_call_id,
          "steer_not_dispatched_after_restart",
          "server restarted before adapter dispatch; the steer was safely abandoned",
        );
      } else {
        this.markTaskTurnSteerUncertain(
          row.source_call_id,
          "server restarted after the durable steering dispatch boundary",
        );
      }
      reconciled.push(row.source_call_id);
    }
    return reconciled;
  }

  /**
   * A subprocess may have produced arbitrary side effects after the durable
   * dispatch boundary. Startup therefore never replays a running hook. Each
   * run becomes uncertain; advisory cohorts visibly abstain, while a required
   * cohort blocks on the only V1 resolution (stopping the task).
   */
  reconcileHookActivationsAtStartup(at = Date.now()): string[] {
    const rows = this.db.prepare(`
      SELECT * FROM hook_activations WHERE status = 'running' ORDER BY seq
    `).all() as unknown as HookActivationRow[];
    const taskIds = new Set<string>();
    for (const row of rows) {
      const summary = JSON.parse(row.public_json) as TaskHookActivationSummary;
      const runs = this.db.prepare(`
        SELECT * FROM hook_runs WHERE activation_id = ? ORDER BY frozen_order
      `).all(row.activation_id) as unknown as HookRunRow[];
      for (const run of runs) {
        if (run.status !== "dispatched") continue;
        this.settleHookRun({
          runId: run.run_id,
          status: "uncertain",
          reason: "hook_subprocess_outcome_uncertain_after_restart",
        }, at);
      }
      const privateIdentity = JSON.parse(row.subject_json) as { originalInputSha256: string };
      const runRecord = this.getRun(row.task_id);
      const plan = runRecord?.plugins?.hooks;
      const privateInputs = this.getHookPrivateInputs(row.activation_id);
      const originalInput = privateInputs[0]?.originalInput;
      const outputRows = this.getHookPrivateOutputs(row.activation_id);
      let reduction: ReturnType<typeof reduceHookCohort>;
      try {
        if (!plan || originalInput === undefined) throw new Error("hook_recovery_private_input_unavailable");
        const entries = new Map(plan.entries.map((entry) => [entry.frozenOrder, entry]));
        reduction = reduceHookCohort({
          event: summary.event,
          originalInput,
          originalInputSha256: privateIdentity.originalInputSha256,
          outputs: outputRows.map(({ run, output }) => {
            const entry = entries.get(run.frozenOrder);
            if (!entry || entry.hookDefinitionDigest !== run.hookDefinitionDigest) {
              throw new Error("hook_recovery_plan_mismatch");
            }
            return {
              entry,
              ...(output ? { output } : {}),
              failed: run.status !== "succeeded",
            };
          }),
          maxContextBytes: plan.limits.maxContextBytes,
        });
      } catch {
        const requiredFailure = outputRows.some(({ run }) => run.required && run.status !== "succeeded");
        reduction = {
          evidence: {
            reducerVersion: "spaghedag.hook-reducer/1",
            outcome: requiredFailure ? "needs_operator" : "observed",
            permission: summary.event === "PermissionRequest" ? "abstain" : "not_applicable",
            contextCount: 0,
            contextBytes: 0,
            continuationConsumed: false,
            originalInputSha256: privateIdentity.originalInputSha256,
            effectiveInputSha256: privateIdentity.originalInputSha256,
            requiredFailure,
            reason: requiredFailure
              ? "required_hook_recovery_material_unavailable"
              : "advisory_hook_recovery_material_unavailable",
          },
          privateDecision: { contexts: [], effectiveInput: null },
          effectiveInput: null,
          contexts: [],
          needsOperator: requiredFailure,
          allowed: false,
        };
      }
      const deferredArtifacts: NonNullable<SettleHookActivationInput["deferredArtifacts"]> = [];
      if (summary.coverage.contextDelivery === "next_prompt" && reduction.contexts.length > 0) {
        deferredArtifacts.push({
          artifactId: `hookartifact_${sha256(canonicalJson({
            activationId: row.activation_id,
            kind: "next_provider_prompt",
            contexts: reduction.contexts,
          }))}`,
          taskId: row.task_id,
          ...(summary.turnId ? { turnId: summary.turnId } : {}),
          ...(summary.dispatchId ? { dispatchId: summary.dispatchId } : {}),
          ...(summary.logicalSessionId ? { logicalSessionId: summary.logicalSessionId } : {}),
          kind: "next_provider_prompt",
          contentSha256: sha256(canonicalJson(reduction.contexts)),
          contentBytes: Buffer.byteLength(canonicalJson(reduction.contexts), "utf8"),
          content: reduction.contexts,
        });
      }
      if (summary.coverage.contextDelivery === "continuation_prompt" && reduction.continuation) {
        deferredArtifacts.push({
          artifactId: `hookartifact_${sha256(canonicalJson({
            activationId: row.activation_id,
            kind: "stop_continuation",
            continuationSha256: reduction.evidence.continuationSha256,
          }))}`,
          taskId: row.task_id,
          ...(summary.turnId ? { turnId: summary.turnId } : {}),
          ...(summary.dispatchId ? { dispatchId: summary.dispatchId } : {}),
          kind: "stop_continuation",
          contentSha256: reduction.evidence.continuationSha256!,
          contentBytes: reduction.evidence.continuationBytes!,
          content: reduction.continuation,
        });
      }
      this.settleHookActivation({
        activationId: row.activation_id,
        status: reduction.needsOperator ? "needs_operator" : "settled",
        decision: reduction.evidence,
        privateDecision: { ...reduction.privateDecision, recoveredAfterRestart: true },
        deferredArtifacts,
      }, at);
      taskIds.add(row.task_id);
    }
    return [...taskIds];
  }

  markRunningRunsInterrupted(): string[] {
    this.reconcileTaskTurnSteersAtStartup();
    this.reconcileHookDeferredArtifactsAtStartup();
    const ids = new Set(this.reconcileHookActivationsAtStartup());
    const orphanedForks = this.db.prepare(`
      SELECT command_id FROM task_fork_preparations
      WHERE state = 'prepared' ORDER BY created_at, command_id
    `).all() as unknown as Array<{ command_id: string }>;
    for (const fork of orphanedForks) {
      this.markTaskForkUncertain(
        fork.command_id,
        "server process ended after fork preparation and before atomic child settlement",
      );
    }
    // Git commands are intentionally allowed only after a task has stopped,
    // so startup recovery must cover every dispatched effect, not only effects
    // attached to a still-running engine task.
    const orphanedDispatches = this.db.prepare(`
      SELECT effect_id FROM effects WHERE state = 'in_flight'
      ORDER BY prepared_at, effect_id
    `).all() as unknown as Array<{ effect_id: string }>;
    for (const effect of orphanedDispatches) {
      this.transitionEffect(effect.effect_id, "uncertain", {
        actor: "startup-recovery",
        reason: "server process ended after Git dispatch and before atomic command settlement",
        evidence: { recoveredAt: new Date().toISOString() },
      });
    }
    for (const id of this.reconcileTaskTurnsAtStartup("before-run-recovery")) ids.add(id);
    const running = this.db
      .prepare(`
        SELECT r.record_json
        FROM runs r
        LEFT JOIN task_runtime tr ON tr.task_id = r.id
        WHERE r.status = 'running'
           OR (
             r.status = 'interrupted'
             AND (
               tr.task_id IS NULL
               OR tr.execution_state = 'running'
               OR EXISTS (
                 SELECT 1 FROM scheduler_generations sg
                 WHERE sg.task_id = r.id
                   AND sg.generation = tr.generation
                   AND sg.status = 'running'
               )
             )
           )
      `)
      .all() as unknown as JsonRow[];
    for (const row of running) {
      const record = JSON.parse(row.record_json) as RunRecord;
      const hookBlocked = this.db.prepare(`
        SELECT 1 FROM task_control
        WHERE task_id = ? AND blocked_reason = 'hook_needs_operator'
      `).get(record.id);
      if (hookBlocked) continue;
      const activeTurn = this.db.prepare(`
        SELECT turn_id FROM task_turns
        WHERE task_id = ? AND status = 'admitted' AND dispatch_state = 'not_dispatched'
        ORDER BY ordinal DESC LIMIT 1
      `).get(record.id) as { turn_id: string } | undefined;
      if (activeTurn && this.isUndispatchedFreshAutomationTurn(record.id, activeTurn.turn_id)) {
        continue;
      }
      const interruptedAt = Date.now();
      if (!this.getTaskRuntime(record.id)) {
        this.beginExecutionGeneration({
          taskId: record.id,
          graph: record.graph,
          lastEventSeq: this.listRunEvents(record.id).length,
          observed: { boundary: "legacy-runtime-admission" },
          scheduler: { mode: "unsupported", reason: "legacy_execution_frontier_not_captured" },
          at: interruptedAt,
        });
      }
      this.interruptRunAtStartup(record, interruptedAt);
      ids.add(record.id);
    }
    for (const id of this.reconcileTaskTurnsAtStartup("after-run-recovery")) ids.add(id);
    this.db.prepare("UPDATE agent_sessions SET status = 'closed' WHERE status = 'running'").run();
    return [...ids];
  }
}
