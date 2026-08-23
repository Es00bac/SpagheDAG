import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  Graph,
  GraphEdge,
  GraphNode,
  ExtensionCatalog,
  ExtensionInvocationRecord,
  InstructionResolution,
  McpCatalog,
  FrozenTaskPluginCatalog,
  FrozenTaskAgentProfileCatalog,
  NodeEndStatus,
  OperatorDecision,
  PermissionPolicy,
  PromptQueueItemRecord,
  ProviderId,
  RunDeliverableEvidence,
  RunOutcome,
  RunRecord,
  RunResult,
  TaskPermissionMode,
  RoutingDataItem,
  RoutingDataType,
  RoutingEnvelopeValue,
  RoutingAssessmentValue,
  RoutingEvidenceRef,
  RoutingListValue,
  RoutingLoopConditionValue,
  RoutingLoopPlanValue,
  RoutingModelFitCandidate,
  RoutingModelFitSnapshot,
  RoutingModelResultValue,
  RoutingSynthesisValue,
  TaskEventEnvelope,
  TaskControlView,
  TaskContextRevisionDetail,
  TaskReferenceRecord,
  Usage,
  WsEvent,
} from "./types.js";
import { loadConfig, configSecretValues } from "./config.js";
import { redactSecrets } from "./secretRedaction.js";
import { TASK_PERMISSION_MODE_POLICY } from "./types.js";
import {
  ambientServerNamesFromFile,
  discoverAmbientMcpCandidates,
  registerAmbientCandidates,
} from "./ambientMcp.js";
import { pluginSessionConfigurationEvent } from "./pluginRegistry.js";
import {
  appendTaskEvent,
  admitQueuedPrompt,
  assessSchedulerRecovery,
  beginDirectTaskTurn,
  beginInitialTaskTurn,
  beginSchedulerRecovery,
  beginSchedulerWorkItem,
  commitSchedulerWorkItem,
  getAgentSession,
  getActiveTaskContext,
  getTaskContextRevision,
  getActiveTaskGoal,
  getTaskGoal,
  getPromptQueueItem,
  getRun,
  listTaskReferences,
  listAgentSessions,
  listTaskEvents,
  getSchedulerGeneration,
  getTaskRuntime,
  getTaskControlView,
  getTaskTurn,
  getProject,
  getTaskTurnReplaySeed,
  listMcpServers,
  markTaskTurnDispatched,
  recordTurnInterruptSent,
  recordObservationalCheckpoint,
  saveRun,
  setTaskQueueBlockedReason,
  settleTaskTurn,
} from "./store.js";
import { runProvider } from "./providers/index.js";
import { acpRuntime, adapterSupportsClientMcp } from "./acp/runtime.js";
import type { AcpBackendId } from "./acp/profiles.js";
import { approvalBroker } from "./acp/approvals.js";
import { deriveRunTitle } from "./taskLifecycle.js";
import { detectLimit, detectProviderUsageLimit } from "./providers/base.js";
import { providerScheduler } from "./scheduler.js";
import { createFanoutWorktree } from "./workspaces.js";
import {
  classifyTask,
  parseAdaptivePlan,
  profileForSubtask,
  rankModels,
  MODEL_CAPABILITIES,
  KIMI_API_CAPABILITIES,
  type AdaptiveSubtask,
  type AdaptiveStage,
  type RankedModel,
  type TaskProfile,
} from "./capabilities.js";
import { getProviderInfo } from "./providers/index.js";
import { mcpEntriesForNode } from "./mcpRegistry.js";
import {
  edgeChannel,
  inferOutputDataType,
  routingDataTypesCompatible,
  routingValueMatchesType,
  isRoutingLoopConditionValue,
  isRoutingLoopPlanValue,
  isRoutingModelFitSnapshot,
  isRoutingModelResultValue,
  legacyMergeOwnerFanout,
  validateRoutingGraph,
} from "./routingLanguage.js";
import {
  comparisonRecommendation,
  consolidateKnowledgeEntry,
  finalizeRunObservations,
  modelCompetence,
  parseReflectionEntries,
  projectKeyFor,
  recallForTask,
  recordComparison,
  recordModelObservation,
  reflectionDue,
  shouldRunComparison,
  workContextFor,
} from "./learning.js";
import {
  agentSessionSupportsDurableResume,
  continuationSeatKind,
  preferContinuationSessions,
  type AgentSessionRecord,
  type AutomationFreshAdmissionInput,
} from "./durableStore.js";
import { resolveWorkspaceRoot } from "./workspaceTools.js";
import {
  DURABLE_SCHEDULER_MODE,
  DURABLE_STRUCTURED_SCHEDULER_MODE,
  structuredSchedulerIterationId,
  canonicalJson,
  type StructuredSchedulerFrontier,
  type StructuredSchedulerLoopFrame,
  type StructuredSchedulerLoopStateRecord,
} from "./runtimeJournal.js";
import {
  compileStructuredControlGraph,
  type StructuredControlPlan,
} from "./structuredControl.js";
import {
  buildTextReferenceContext,
  referenceClassificationText,
  referenceNeedsVision,
  type ReferenceDeliveryPlan,
} from "./taskReferences.js";
import {
  emptyInstructionResolution,
  prepareInstructionDispatch,
} from "./instructions.js";
import {
  deliveredExtensionInvocationEvents,
  failedExtensionPreparationEvents,
  implicitPolicyForNode,
  invocationRecordsForNode,
  prepareExtensionDispatch,
  preparedExtensionInvocationEvents,
  settledExtensionInvocationEvents,
} from "./extensions.js";
import {
  controlValueFrameStack,
  isControlValueFrameStackVisible,
  type ControlValueFrameIdentity,
} from "./controlValueScope.js";
import { cancelTaskHooks, runLifecycleHooks } from "./hookRuntime.js";
import {
  applyAgentProfilePrompt,
  bindingForNode,
  effectiveProfileModel,
} from "./agentProfiles.js";
import { expandFlowEvolutionPrompt, settleFlowEvolutionRun } from "./flowSteward.js";

export type RunEventListener = (event: WsEvent, envelope: TaskEventEnvelope) => void;

interface ActiveRun {
  record: RunRecord;
  controller: AbortController;
  listeners: Set<RunEventListener>;
  /** Explicit durable turn boundary for an admitted ACP continuation. */
  eventTurnId?: string;
  persistTimer?: NodeJS.Timeout;
  completion?: Promise<void>;
  valueCache: Map<string, Record<string, unknown>>;
  /** Typed one-iteration delay registers, keyed by activationId:nodeId. */
  loopState: Map<string, StructuredSchedulerLoopStateRecord>;
  /** Values produced by model-bearing control stages for downstream typed edges. */
  controlValueCache: Map<string, {
    values: Record<string, unknown>;
    /** Complete producer scope, outermost first; root is the empty stack. */
    frameStack: ControlValueFrameIdentity[];
  }>;
  structuredControl?: {
    plan: StructuredControlPlan;
    controlSteps: number;
    loopStack: StructuredSchedulerLoopFrame[];
  };
  /**
   * Host-side goal-loop bookkeeping for execute lanes (§6c). Process-local by
   * design: the durable evidence is the transcript's host text and the lane
   * output's attempt trail. A run resumed in a fresh process therefore stamps
   * its outcome from durable evidence alone, never from a stale flag.
   */
  goalLoop?: {
    /** The lane that most recently ran its bounded goal loop. */
    nodeId: string;
    attempts: number;
    budget: number;
    exhausted: boolean;
    trail: string[];
  };
  /** Last text work item a `list-select` handed to the flow, for referee context. */
  currentWorkItem?: string;
  /** Pure structured-scheduler work buffers host events until the frontier,
   * work item, events, and checkpoint can commit in one SQLite transaction. */
  deferredEvents?: WsEvent[];
  stopReason?: "operator" | "shutdown";
  turnUsageProvenance?: {
    sawProvider: boolean;
    inputTokensKnown: boolean;
    outputTokensKnown: boolean;
  };
  /** Private provider-bound context produced by the exact UserPromptSubmit cohort. */
  hookPromptContexts?: string[];
  /** Stable prompt-submission identity shared by later lifecycle activations in this turn. */
  hookScopeKey?: string;
}

const active = new Map<string, ActiveRun>();

const MAX_HOPS = 100; // cycle guard

function exactProviderTurnId(run: ActiveRun): string {
  if (!run.eventTurnId) {
    throw new Error("provider dispatch requires an exact host control turnId");
  }
  return run.eventTurnId;
}

function agentLaneActivationId(
  run: ActiveRun,
  nodeId: string,
  bindingDigest: string,
  activationId?: string,
  iterationId?: string,
): string {
  const turnId = exactProviderTurnId(run);
  const ordinal = run.record.events.filter((event) =>
    event.type === "agent-profile-bound" && event.turnId === turnId && event.nodeId === nodeId).length + 1;
  return `lane_${crypto.createHash("sha256").update(canonicalJson({
    domain: "spaghedag.agent-profile-lane/1",
    taskId: run.record.id,
    turnId,
    nodeId,
    bindingDigest,
    activationId: activationId ?? null,
    iterationId: iterationId ?? null,
    ordinal,
  })).digest("hex")}`;
}

function agentProfileSessionKey(
  record: RunRecord,
  nodeId: string,
  bindingDigest: string,
  provider: ProviderId,
  model: string,
  effort?: string,
): string {
  const identity = crypto.createHash("sha256").update(canonicalJson({
    domain: "spaghedag.agent-profile-session/1",
    bindingDigest,
    provider,
    model,
    effort: effort ?? null,
  })).digest("hex");
  // The logical node prefix remains visible while the suffix prevents an
  // inherit-profile lane from reusing context after its candidate changes.
  return `${record.id}:${nodeId}:profile:${identity}`;
}

function agentProfileDispatchEvidence(input: {
  run: ActiveRun;
  node: GraphNode;
  laneActivationId: string;
  delivery: NonNullable<ReturnType<typeof applyAgentProfilePrompt>>;
  provider: ProviderId;
  model: string;
  effort?: string;
  runtime: "acp" | "legacy";
  cwd?: string;
}): Omit<
  Extract<WsEvent, { type: "agent-profile-bound" }>,
  "type" | "contextMode" | "session" | "phase" | "ts"
> {
  const turnId = exactProviderTurnId(input.run);
  const turn = getTaskTurn(turnId);
  return {
    laneActivationId: input.laneActivationId,
    nodeId: input.node.id,
    turnId,
    profileId: input.delivery.profile.profileId,
    profileRevisionId: input.delivery.profile.revisionId,
    definitionDigest: input.delivery.profile.definitionDigest,
    agentProfileDigest: input.run.record.agentProfileDigest!,
    bindingDigest: input.delivery.binding.bindingDigest,
    instructionSha256: input.delivery.binding.instructionSha256,
    instructionBytes: input.delivery.binding.instructionBytes,
    deliveryDigest: input.delivery.deliveryDigest,
    delegatedInputSha256: input.delivery.delegatedInputSha256,
    delegatedInputBytes: input.delivery.delegatedInputBytes,
    effectivePromptSha256: input.delivery.effectivePromptSha256,
    effectivePromptBytes: input.delivery.effectivePromptBytes,
    provider: input.provider,
    model: input.model,
    ...(input.effort ? { effort: input.effort } : {}),
    runtime: input.runtime,
    hostContextDigest: crypto.createHash("sha256").update(canonicalJson({
      domain: "spaghedag.agent-profile-host-context/1",
      taskId: input.run.record.id,
      turnId,
      contextRevisionId: turn?.contextRevisionId ?? null,
      goalId: turn?.goalId ?? null,
      instructionDigest: input.run.record.instructions?.digest ?? null,
      extensionDigest: input.run.record.extensions?.digest ?? null,
      mcpDigest: input.run.record.mcp?.digest ?? null,
      pluginDigest: input.run.record.plugins?.digest ?? null,
      agentProfileDigest: input.run.record.agentProfileDigest ?? null,
    })).digest("hex"),
    workspaceDigest: crypto.createHash("sha256").update(canonicalJson({
      domain: "spaghedag.agent-profile-workspace/1",
      projectId: input.run.record.projectId ?? null,
      cwd: input.cwd ?? input.run.record.cwd,
    })).digest("hex"),
    requiredExtensionIds: [...input.delivery.binding.requiredExtensionIds],
    requiredMcpServerIds: [...input.delivery.binding.requiredMcpServerIds],
    requirementEnforcement: "verified_subset",
    ambientRuntimeControl: input.runtime === "acp" ? "controlled" : "uncontrolled",
  };
}

function beginTurnUsageProvenance(run: ActiveRun): void {
  run.turnUsageProvenance = {
    sawProvider: false,
    inputTokensKnown: true,
    outputTokensKnown: true,
  };
}

function observeTurnUsage(
  run: ActiveRun,
  result: { usageKnown?: { inputTokens: boolean; outputTokens: boolean } },
): void {
  const state = run.turnUsageProvenance ?? {
    sawProvider: false,
    inputTokensKnown: true,
    outputTokensKnown: true,
  };
  state.sawProvider = true;
  state.inputTokensKnown &&= result.usageKnown?.inputTokens === true;
  state.outputTokensKnown &&= result.usageKnown?.outputTokens === true;
  run.turnUsageProvenance = state;
}

function providerPromptWithHookContext(run: ActiveRun, prompt: string): string {
  const contexts = run.hookPromptContexts ?? [];
  return contexts.length === 0 ? prompt : `${contexts.join("\n\n")}\n\n${prompt}`;
}

async function gateUserPromptSubmission(
  run: ActiveRun,
  input: {
    source: "task_start" | "prompt_queue" | "hook_continuation";
    associationId: string;
    prompt: string;
    nodeId?: string;
  },
): Promise<boolean> {
  const turnId = exactProviderTurnId(run);
  const bytes = Buffer.from(input.prompt, "utf8");
  const promptSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const scopeKey = `turn:${turnId}`;
  const turn = getTaskTurn(turnId);
  const result = await runLifecycleHooks({
    taskId: run.record.id,
    event: "UserPromptSubmit",
    path: "provider_prompt",
    subjectId: `prompt:${input.source}:${input.associationId}`,
    subject: {
      type: "prompt",
      associationId: input.associationId,
      source: input.source,
      prompt: input.prompt,
      promptSha256,
      promptBytes: bytes.byteLength,
    },
    matchKey: input.source,
    scopeKey,
    generation: getTaskRuntime(run.record.id)?.generation ?? 0,
    originalInput: input.prompt,
    turnId,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(turn?.contextRevisionId ? { contextRevisionId: turn.contextRevisionId } : {}),
    ...(turn?.goalId ? { goalId: turn.goalId } : {}),
  });
  run.hookScopeKey = scopeKey;
  run.hookPromptContexts = [...result.contexts];
  if (run.controller.signal.aborted && !result.allowed) {
    // Interrupt/stop owns the terminal disposition once it has cancelled the
    // exact turn-scoped hook cohort. A cancelled hook is not a policy denial,
    // and shutdown must retain its separately recoverable pre-dispatch state.
    if (run.stopReason !== "shutdown") {
      run.record.status = "stopped";
      settleControlledTurn(run, "interrupted", "operator_interrupt");
    }
    return false;
  }
  if (result.needsOperator) return false;
  if (result.allowed) return true;
  run.record.status = "error";
  run.record.error = result.decision?.reason ?? "hook_prompt_denied";
  settleControlledTurn(run, "failed", "hook_prompt_denied");
  return false;
}

function referencesForRecord(record: RunRecord): TaskReferenceRecord[] {
  if (!record.referenceIds?.length) return [];
  const allowed = new Set(record.referenceIds);
  return listTaskReferences(record.id).filter((reference) => allowed.has(reference.id));
}

function classifyRunTask(
  record: RunRecord,
  prompt = record.prompt,
  references = referencesForRecord(record),
): TaskProfile {
  return classifyTask(`${prompt}${referenceClassificationText(references)}`, {
    needsVision: referenceNeedsVision(references),
    referenceSignals: references.map((reference) => `reference:${reference.type}`),
  });
}

/**
 * Project-scoped learning follows the original task workspace across physical
 * fan-out/fork worktrees. Path classification deliberately follows the
 * current lane root instead. Legacy records without the frozen field retain
 * their recorded cwd as the learning identity.
 */
function learningScopeFor(record: RunRecord, cwd?: string): {
  projectKey: string;
  projectRoot: string;
} {
  return {
    projectKey: projectKeyFor(record.learningProjectKey ?? record.cwd),
    projectRoot: projectKeyFor(cwd ?? record.cwd),
  };
}

function learningWorkContext(
  record: RunRecord,
  options: {
    cwd?: string;
    task: TaskProfile;
    text?: string;
    stage?: string;
    toolEvidence?: unknown[];
  },
): ReturnType<typeof workContextFor> {
  const { cwd, ...context } = options;
  return workContextFor({ ...learningScopeFor(record, cwd), ...context });
}

function emitReferencePlans(
  run: ActiveRun,
  nodeId: string,
  provider: ProviderId,
  model: string,
  plans: ReferenceDeliveryPlan[],
): void {
  const ts = Date.now();
  for (const plan of plans) {
    emit(run, {
      type: "reference-delivery",
      nodeId,
      referenceId: plan.referenceId,
      referenceType: plan.referenceType,
      ...(plan.label ? { label: plan.label } : {}),
      provider,
      model,
      phase: "prepared",
      mode: plan.mode,
      reason: plan.reason,
      truncated: plan.truncated,
      ts,
    });
  }
}

function trackCompletion(run: ActiveRun, completion: Promise<void>): void {
  run.completion = completion;
  void completion.then(
    () => {
      if (run.completion === completion) run.completion = undefined;
    },
    () => {
      if (run.completion === completion) run.completion = undefined;
    },
  );
}

export interface AcpContinuationTarget {
  nodeId: string;
  parentNodeId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  sessionMode?: string;
  permissionPolicy?: PermissionPolicy;
  browserMode?: "off" | "headless" | "headed";
  timeoutSec?: number;
  stage: AdaptiveStage;
  effortReason: string;
  selectionReason: string;
  sessionKey?: string;
}

function mcpDispatchForNode(record: RunRecord, node: GraphNode | undefined): {
  catalogDigest: string;
  entries: ReturnType<typeof mcpEntriesForNode>;
} | undefined {
  if (!record.mcp) return undefined;
  return {
    catalogDigest: record.mcp.digest,
    entries: mcpEntriesForNode(record.mcp, node),
  };
}

/**
 * The MCP servers a lane actually worked with: the frozen task catalog
 * narrowed by the node, and only for runtimes that carry client MCP. Legacy
 * lanes never see the servers, so their observations stay tool-honest.
 */
function laneMcpServerIds(record: RunRecord, node: GraphNode | undefined, runtime: "acp" | "legacy"): string[] {
  if (runtime !== "acp" || !record.mcp) return [];
  return [...new Set(mcpEntriesForNode(record.mcp, node).map((entry) => entry.serverId))];
}

/** Content fingerprint of the workspace `.mcp.json`; null when absent. */
function mcpBootstrapSha(cwd: string | undefined): string | null | undefined {
  if (!cwd) return undefined;
  try {
    const content = fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8");
    return crypto.createHash("sha256").update(content).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Toolchain bootstrap pickup: when a run's workspace gained or modified
 * `.mcp.json`, surface it. The frozen catalog of the settled task is never
 * mutated; under the project's inherit policy the new definitions are
 * registered as recorded commands for the NEXT task.
 */
function detectMcpBootstrap(run: ActiveRun): void {
  try {
    const record = run.record;
    const current = mcpBootstrapSha(record.cwd);
    if (current === undefined || record.mcpBootstrapBaseline === undefined) return;
    if (current === record.mcpBootstrapBaseline.sha256) return;
    const file = path.join(record.cwd ?? "", ".mcp.json");
    const serverNames = ambientServerNamesFromFile(file);
    if (serverNames.length === 0) return;
    const project = record.projectId ? getProject(record.projectId) : undefined;
    if (project && !project.archived && project.mcpInheritance === "inherit") {
      const liveNames = new Set(listMcpServers(project.id).map((entry) => entry.name));
      const candidates = discoverAmbientMcpCandidates({
        trustedRoots: [project.root],
        registeredNames: liveNames,
      }).filter((candidate) => serverNames.includes(candidate.name));
      const outcome = registerAmbientCandidates({
        candidates,
        projectId: project.id,
        origin: { taskId: record.id },
      });
      emit(run, {
        type: "mcp-bootstrap",
        serverNames: outcome.registered.map((item) => item.name),
        registered: outcome.registered.length > 0,
        auto: true,
        ts: Date.now(),
      });
      return;
    }
    emit(run, {
      type: "mcp-bootstrap",
      serverNames,
      registered: false,
      auto: false,
      ts: Date.now(),
    });
  } catch {
    // Bootstrap pickup is advisory; it must never affect settlement.
  }
}

function resolveFreshReplayTarget(
  record: RunRecord,
  nodeId: string,
  prompt: string,
  sessionKey: string,
): AcpContinuationTarget {
  const fixed = record.graph.nodes.find((candidate) => candidate.id === nodeId);
  if (!fixed || !["classify", "model", "review"].includes(fixed.type)) {
    throw new Error("context_replay_unsupported");
  }
  const config = fixed.config as {
    runtime?: string;
    provider?: ProviderId;
    model?: string;
    classifierModel?: { provider: ProviderId; model: string };
  };
  const profile = fixed.type === "model" || fixed.type === "review"
    ? bindingForNode(record, fixed.id)
    : undefined;
  if (fixed.config.agentProfile && !profile) throw new Error("context_replay_agent_profile_corrupt");
  const configured = profile?.profile.definition.modelPolicy.mode === "exact"
    ? {
        provider: profile.profile.definition.modelPolicy.provider,
        model: profile.profile.definition.modelPolicy.model,
      }
    : fixed.type === "classify"
    ? config.classifierModel
    : config.provider && config.model ? { provider: config.provider, model: config.model } : undefined;
  if (config.runtime !== "acp" || !configured || configured.provider === "kimi-api") {
    throw new Error("context_replay_unsupported");
  }
  const synthetic: AgentSessionRecord = {
    key: sessionKey,
    runId: record.id,
    nodeId,
    backend: configured.provider,
    agentSessionId: "fresh-replay",
    cwd: record.cwd ?? "",
    status: "idle",
    protocolVersion: 1,
    capabilities: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const target = resolveAcpContinuationTarget(record, synthetic, prompt);
  return {
    ...target,
    ...(profile?.profile.definition.modelPolicy.mode === "exact"
      && profile.profile.definition.modelPolicy.effort
      ? { effort: profile.profile.definition.modelPolicy.effort }
      : {}),
    sessionKey,
  };
}

export interface FreshMissionSeat {
  nodeId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  parentNodeId: string;
}

/**
 * The write-capable seat a FRESH mission should run in when no session can be
 * continued. Preference order: the execute lane that most recently ran real
 * work in this task, then any fixed ACP model node in the frozen graph.
 * Read-only deliberation lanes are never eligible — a seat that cannot write
 * cannot carry out "make it so".
 */
export function freshMissionSeat(record: RunRecord): FreshMissionSeat | undefined {
  const parentOf = (nodeId: string): string => record.graph.nodes
    .filter((node) => nodeId.startsWith(`${node.id}/`))
    .sort((left, right) => right.id.length - left.id.length)[0]?.id ?? nodeId;
  for (let index = record.events.length - 1; index >= 0; index -= 1) {
    const event = record.events[index];
    if (event?.type !== "node-start") continue;
    if (!event.provider || !event.model || event.provider === "kimi-api") continue;
    if (continuationSeatKind(record.graph, event.nodeId) !== "execute") continue;
    return {
      nodeId: event.nodeId,
      provider: event.provider,
      model: event.model,
      ...(event.effort ? { effort: event.effort } : {}),
      parentNodeId: record.graph.nodes.some((node) => node.id === event.nodeId)
        ? event.nodeId
        : parentOf(event.nodeId),
    };
  }
  for (const node of record.graph.nodes) {
    if (node.type !== "model" || node.config.runtime !== "acp") continue;
    const provider = node.config.provider;
    const model = node.config.model;
    if (!provider || !model || provider === "kimi-api") continue;
    return {
      nodeId: node.id,
      provider,
      model,
      ...(node.config.effort ? { effort: node.config.effort } : {}),
      parentNodeId: node.id,
    };
  }
  return undefined;
}

/**
 * A brand-new provider session on a write-capable seat over the SAME
 * workspace. This is the difference between an operator message that dead-ends
 * and one that starts another generation of the work.
 */
function resolveFreshMissionTarget(
  record: RunRecord,
  seat: FreshMissionSeat,
  sessionKey: string,
): AcpContinuationTarget {
  const parent = record.graph.nodes.find((node) => node.id === seat.parentNodeId);
  return {
    nodeId: seat.nodeId,
    parentNodeId: seat.parentNodeId,
    sessionKey,
    provider: seat.provider,
    model: seat.model,
    ...(seat.effort ? { effort: seat.effort } : {}),
    // A fresh mission is a writing turn by construction; the node's own
    // authority ceiling still governs, and `deny` is never inherited here
    // because a denied seat could not have been chosen in the first place.
    permissionPolicy: parent?.config.permissionPolicy === "deny"
      ? "ask"
      : parent?.config.permissionPolicy ?? "ask",
    browserMode: parent?.config.browserMode ?? "off",
    ...(parent?.config.timeoutSec ? { timeoutSec: parent.config.timeoutSec } : {}),
    stage: "execute",
    effortReason: seat.effort
      ? "Reasoning level is retained from the lane this fresh mission continues the work of."
      : "The provider's default reasoning level is used for this fresh mission.",
    selectionReason: "No session could be resumed, so the work restarts on the most recent write-capable execution seat over the same workspace.",
  };
}

/** Frame an operator message as the goal of a brand-new mission generation. */
function freshMissionPrompt(record: RunRecord, prompt: string): string {
  return [
    "[SpagheDAG fresh mission] No prior provider session could be resumed, so this is a NEW session over the SAME workspace. Treat the operator message below as the mission goal.",
    `[Original task]\n${boundedUtf8(record.prompt ?? "", 8 * 1024).text}`,
    `[Workspace]\n${record.cwd ?? "unknown"}`,
    "You are the implementation agent. Inspect what already exists in the workspace before changing anything, then finish the work. The mission is not complete until the artifacts exist; report exactly what you produced, with paths.",
    `[Operator message]\n${prompt}`,
  ].join("\n\n");
}

function replayPrompt(
  revision: TaskContextRevisionDetail,
  goalId: string | undefined,
  prompt: string,
  replay: { fromSeq: number; toSeq: number; sourceSha256: string; transcript: string },
): string {
  const goal = goalId ? getTaskGoal(goalId) : undefined;
  return [
    `[SpagheDAG controlled context replay ${revision.contextRevisionId}]`,
    `This is a new provider session. Treat the following immutable host summary as prior task context through event ${revision.source.toSeq}.`,
    revision.summary.text,
    replay.transcript
      ? `[Hash-verified ledger range ${replay.fromSeq}-${replay.toSeq}; sha256 ${replay.sourceSha256}. Completed-turn projection follows.]\n${replay.transcript}`
      : `[No completed turns after the compacted boundary; delta sha256 ${replay.sourceSha256}.]`,
    goal ? `[Admission-bound host goal ${goal.goalId}; active when this turn was admitted]\n${goal.objective}` : "",
    "[Current operator prompt]",
    prompt,
  ].filter(Boolean).join("\n\n");
}

/**
 * The host goal active RIGHT NOW, for a graph lane about to be dispatched.
 *
 * Chat continuations bind their goal at admission; a graph lane has no
 * admission record of its own, so it binds the goal live at dispatch and
 * freezes it into the prompt string it sends. Turns already admitted keep the
 * text they were dispatched with — a goal set later never rewrites them.
 */
function activeHostGoalId(runId: string): string | undefined {
  try {
    return getActiveTaskGoal(runId)?.goalId;
  } catch {
    return undefined;
  }
}

function goalBoundPrompt(goalId: string | undefined, prompt: string): string {
  const goal = goalId ? getTaskGoal(goalId) : undefined;
  // goalId is an immutable admission snapshot. A later pause/block/cancel
  // affects future admission, never a turn that already owns this binding.
  if (!goal) return prompt;
  return `[Admission-bound host goal ${goal.goalId}; active when this turn was admitted]\n${goal.objective}\n\n[Current operator prompt]\n${prompt}`;
}

type NodeStartEvent = Extract<WsEvent, { type: "node-start" }>;
type AdaptiveDecisionEvent = Extract<WsEvent, { type: "adaptive-decision" }>;

function latestNodeStart(
  record: RunRecord,
  nodeId: string,
): { event: NodeStartEvent; index: number } | undefined {
  for (let index = record.events.length - 1; index >= 0; index -= 1) {
    const event = record.events[index];
    if (event?.type === "node-start" && event.nodeId === nodeId) return { event, index };
  }
  return undefined;
}

function syntheticStage(parentNodeId: string, nodeId: string): Exclude<AdaptiveStage, "route"> | undefined {
  if (!nodeId.startsWith(`${parentNodeId}/`)) return undefined;
  const suffix = nodeId.slice(parentNodeId.length + 1);
  const match = /^(plan|propose|judge|execute|verify)-\d+(?:-\d+)?$/.exec(suffix);
  return match?.[1] as Exclude<AdaptiveStage, "route"> | undefined;
}

function adaptiveChoiceBefore(
  record: RunRecord,
  parentNodeId: string,
  stage: Exclude<AdaptiveStage, "route">,
  provider: ProviderId,
  model: string,
  beforeIndex: number,
): NonNullable<AdaptiveDecisionEvent["selected"]> | undefined {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const event = record.events[index];
    if (event?.type !== "adaptive-decision" || event.nodeId !== parentNodeId) continue;
    if (event.stage !== stage) continue;
    const candidates = [event.selected, ...(event.alternatives ?? [])].filter(
      (candidate): candidate is NonNullable<AdaptiveDecisionEvent["selected"]> => Boolean(candidate),
    );
    const selected = candidates.find(
      (candidate) => candidate.provider === provider && candidate.model === model,
    );
    if (selected) return selected;
  }
  return undefined;
}

/**
 * Resolve the exact model turn represented by a durable ACP session.
 *
 * Fixed graph agents get their configuration from the graph snapshot. Adaptive,
 * experiment, and reflection agents instead have generated IDs (for example
 * `steady/execute-1`), so their provider/model selection must be recovered from
 * the durable session and node-start/adaptive-decision events.
 */
export function resolveAcpContinuationTarget(
  record: RunRecord,
  session: AgentSessionRecord,
  prompt: string,
  options: { hostChosen?: boolean } = {},
): AcpContinuationTarget {
  if (session.runId !== record.id) throw new Error("ACP session does not belong to this run");
  const nodeId = session.nodeId;
  // A seat the HOST picked (no client-named node) must never be a
  // plan/propose/judge/verify lane: their policy is hard-forced to deny at
  // spawn, so an operator's "make it so" sent there is guaranteed to produce
  // advice instead of work. An explicit client-chosen node is still honoured —
  // an operator may legitimately want to interrogate a judge — and stays
  // subject to every resumability check below.
  if (options.hostChosen === true && continuationSeatKind(record.graph, nodeId) === "read-only") {
    throw new Error("continuation_target_read_only");
  }
  const fixed = record.graph.nodes.find((candidate) => candidate.id === nodeId);
  const started = latestNodeStart(record, nodeId);

  if (fixed) {
    if (!["classify", "model", "review"].includes(fixed.type)) {
      throw new Error("node is not an agent node");
    }
    if (fixed.config.runtime !== "acp") throw new Error("node does not use the ACP runtime");
    const profile = fixed.type === "model" || fixed.type === "review"
      ? bindingForNode(record, fixed.id)
      : undefined;
    if (fixed.config.agentProfile && !profile) throw new Error("continued agent profile snapshot is corrupt");
    const configured = profile?.profile.definition.modelPolicy.mode === "exact"
      ? {
          provider: profile.profile.definition.modelPolicy.provider,
          model: profile.profile.definition.modelPolicy.model,
        }
      : fixed.type === "classify"
      ? fixed.config.classifierModel
      : fixed.config.provider && fixed.config.model
        ? { provider: fixed.config.provider, model: fixed.config.model }
        : undefined;
    const provider = started?.event.provider ?? configured?.provider;
    const model = started?.event.model ?? configured?.model;
    if (!provider || !model || provider === "kimi-api") {
      throw new Error("continued ACP node is missing a supported provider/model");
    }
    if (provider !== session.backend) {
      throw new Error("durable ACP session backend does not match the recorded model selection");
    }
    const effort = started?.event.effort
      ?? (profile?.profile.definition.modelPolicy.mode === "exact"
        ? profile.profile.definition.modelPolicy.effort
        : undefined)
      ?? fixed.config.effort;
    return {
      nodeId,
      parentNodeId: fixed.id,
      ...(session.key !== `${record.id}:${nodeId}` ? { sessionKey: session.key } : {}),
      provider,
      model,
      ...(effort ? { effort } : {}),
      ...(fixed.config.sessionMode ? { sessionMode: fixed.config.sessionMode } : {}),
      ...(fixed.config.permissionPolicy ? { permissionPolicy: fixed.config.permissionPolicy } : {}),
      ...(fixed.config.browserMode ? { browserMode: fixed.config.browserMode } : {}),
      ...(fixed.config.timeoutSec ? { timeoutSec: fixed.config.timeoutSec } : {}),
      stage: fixed.type === "classify" ? "route" : fixed.type === "review" ? "verify" : "execute",
      effortReason: effort
        ? "Reasoning level is explicitly retained from the original workflow turn."
        : "The provider's default reasoning level is retained for this workflow node.",
      selectionReason: "The continued session retains the model explicitly configured by the workflow node.",
    };
  }

  const parent = record.graph.nodes
    .filter((candidate) => nodeId.startsWith(`${candidate.id}/`))
    .sort((a, b) => b.id.length - a.id.length)[0];
  if (!parent || !["adaptive", "model-experiment", "reflection"].includes(parent.type)) {
    throw new Error("node is not a resumable adaptive agent node");
  }
  const stage = syntheticStage(parent.id, nodeId);
  if (!stage || !started?.event.model) {
    throw new Error("adaptive ACP session has no recorded model selection");
  }
  const provider = started.event.provider ?? session.backend;
  if (provider === "kimi-api" || provider !== session.backend) {
    throw new Error("durable ACP session backend does not match the recorded model selection");
  }
  const selected = adaptiveChoiceBefore(
    record,
    parent.id,
    stage,
    provider,
    started.event.model,
    started.index,
  );
  const effort = started.event.effort
    ?? selected?.effort
    ?? (parent.type === "reflection" ? parent.config.reflection?.effort : undefined);
  const readOnly = stage === "plan" || stage === "propose" || stage === "judge" || stage === "verify";
  const needsBrowser = classifyRunTask(record, prompt).needsBrowser;
  const browserMode = needsBrowser ? parent.config.browserMode ?? "headless" : "off";
  return {
    nodeId,
    parentNodeId: parent.id,
    ...(session.key !== `${record.id}:${nodeId}` ? { sessionKey: session.key } : {}),
    provider,
    model: started.event.model,
    ...(effort ? { effort } : {}),
    permissionPolicy: readOnly ? "deny" : parent.config.permissionPolicy ?? "ask",
    browserMode,
    ...(parent.config.timeoutSec ? { timeoutSec: parent.config.timeoutSec } : {}),
    stage,
    effortReason: effort
      ? "Reasoning level is retained from the adaptive model selection that created this session."
      : "The resumed native session retains its provider-default reasoning level.",
    selectionReason: "The continued session retains the exact model selected for this adaptive execution lane.",
  };
}

/**
 * Durable sessions in continuation-preference order: write-capable execute
 * seats first, read-only deliberation lanes last. A client that names no node
 * should take the head of this list and land on a worker.
 */
export function listPreferredContinuationSessions(runId: string): AgentSessionRecord[] {
  const record = getRun(runId);
  const sessions = listAgentSessions(runId);
  return record ? preferContinuationSessions(record.graph, sessions) : sessions;
}

/**
 * The seat a continuation should use when the CLIENT NAMES NO NODE. Prefers
 * write-capable execute-stage sessions, skips anything that cannot resume, and
 * never resolves onto a plan/propose/judge/verify lane. Returns undefined when
 * nothing is resumable — the caller then belongs on the fresh-mission path.
 */
export function resolveDefaultContinuationTarget(
  runId: string,
  prompt: string,
): AcpContinuationTarget | undefined {
  const record = getRun(runId);
  if (!record) return undefined;
  for (const session of listPreferredContinuationSessions(runId)) {
    if (!acpRuntime.hasLiveSession(session.key) && !agentSessionSupportsDurableResume(session)) continue;
    try {
      return resolveAcpContinuationTarget(record, session, prompt, { hostChosen: true });
    } catch {
      continue;
    }
  }
  return undefined;
}

// ---------- public API ----------

// model-map is included for its execute-stage lanes: read-only stages
// (plan/propose/judge/verify) force `deny` at lane spawn regardless of the
// node policy, so a task-level mode can only ever govern the writing lane.
const TASK_PERMISSION_LANE_NODE_TYPES = new Set<GraphNode["type"]>(["model", "review", "adaptive", "model-map"]);

// A facet router with absent assessment fields must route fail-closed:
// `unknown`/`none` branches, never a guessed delivery claim.
export function assessmentRouteBranch(node: GraphNode, assessment: RoutingAssessmentValue): string {
  const facet = node.config.verdictRouter?.facet ?? "verdict";
  if (facet === "completion") return assessment.completion ?? "unknown";
  if (facet === "objective") return assessment.objective ?? "unknown";
  // Only blocking decisions may halt a flow: follow-through is the default,
  // and preference-level choices are resolved in-flow as recorded assumptions.
  if (facet === "operator-decisions") {
    return (assessment.operatorDecisions ?? []).some((decision) => decision.blocking === true) ? "present" : "none";
  }
  return assessment.verdict;
}

/**
 * Apply a composer permission mode to the task's frozen graph copy. Only lane
 * execution nodes (model/review/adaptive) receive the mapped policy; classify
 * and judge/synthesis nodes keep whatever the flow pinned — a template's
 * `deny` examiner is never escalated by a task-level mode.
 */
export function applyTaskPermissionMode(graph: Graph, mode: TaskPermissionMode): Graph {
  const policy = TASK_PERMISSION_MODE_POLICY[mode];
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      TASK_PERMISSION_LANE_NODE_TYPES.has(node.type)
        ? { ...node, config: { ...node.config, permissionPolicy: policy } }
        : node,
    ),
  };
}

export function startRun(opts: {
  taskId?: string;
  createdByCommandId?: string;
  graph: Graph;
  graphId: string;
  prompt: string;
  cwd: string;
  projectId?: string;
  learningProjectKey?: string;
  referenceIds?: string[];
  instructions?: InstructionResolution;
  extensions?: ExtensionCatalog;
  extensionInvocations?: ExtensionInvocationRecord[];
  activeExtensionInvocationIds?: string[];
  activeExtensionImplicit?: "allow" | "deny";
  graphExtensionInvocationIds?: Record<string, string[]>;
  mcp?: McpCatalog;
  plugins?: FrozenTaskPluginCatalog;
  agentProfiles?: FrozenTaskAgentProfileCatalog;
  /** Host-owned occurrence link committed atomically with the initial task turn. */
  automation?: AutomationFreshAdmissionInput;
  turnId?: string;
  /** Composer-requested harness permission mode, stored for provenance. */
  permissionMode?: TaskPermissionMode;
  /** Composer-selected flow posture, stored for provenance. */
  postureId?: string;
}): RunRecord {
  const graphErrors = validateRoutingGraph(opts.graph).filter(
    (diagnostic) => diagnostic.severity === "error",
  );
  if (graphErrors.length > 0) {
    throw new Error(`routing program is invalid: ${graphErrors.map((item) => item.message).join("; ")}`);
  }
  const inputNode = opts.graph.nodes.find((node) => node.type === "input");
  if (!inputNode) throw new Error("graph has no input node");
  const prompt = expandFlowEvolutionPrompt(opts.prompt);
  const taskId = opts.taskId ?? crypto.randomUUID();
  if (active.has(taskId) || getRun(taskId)) throw new Error("task id already exists");
  const now = Date.now();
  const cwd = resolveWorkspaceRoot(opts.cwd);
  const record: RunRecord = {
    id: taskId,
    graphId: opts.graphId,
    graph: opts.graph,
    prompt,
    title: deriveRunTitle(prompt),
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    cwd,
    learningProjectKey: projectKeyFor(opts.learningProjectKey ?? cwd),
    pinned: false,
    archived: false,
    revision: 0,
    ...(opts.createdByCommandId ? { createdByCommandId: opts.createdByCommandId } : {}),
    ...(opts.referenceIds?.length ? { referenceIds: [...opts.referenceIds] } : {}),
    ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    ...(opts.postureId ? { postureId: opts.postureId } : {}),
    ...(opts.instructions ? { instructions: structuredClone(opts.instructions) } : {}),
    ...(opts.extensions ? { extensions: structuredClone(opts.extensions) } : {}),
    ...(opts.extensionInvocations?.length
      ? {
          extensionInvocations: structuredClone(opts.extensionInvocations),
          activeExtensionInvocationIds: [...(opts.activeExtensionInvocationIds
            ?? opts.extensionInvocations.map((record) => record.invocationId))],
        }
      : { extensionInvocations: [], activeExtensionInvocationIds: [] }),
    activeExtensionImplicit: opts.activeExtensionImplicit ?? "allow",
    ...(opts.graphExtensionInvocationIds
      ? { graphExtensionInvocationIds: structuredClone(opts.graphExtensionInvocationIds) }
      : {}),
    ...(opts.mcp ? { mcp: structuredClone(opts.mcp) } : {}),
    ...(opts.plugins ? { plugins: structuredClone(opts.plugins) } : {}),
    ...(opts.agentProfiles
      ? {
          agentProfiles: structuredClone(opts.agentProfiles),
          agentProfileDigest: opts.agentProfiles.digest,
        }
      : {}),
    status: "running",
    ...(() => {
      const baseline = mcpBootstrapSha(cwd);
      return baseline !== undefined ? { mcpBootstrapBaseline: { sha256: baseline } } : {};
    })(),
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: now,
    updatedAt: now,
  };
  const run: ActiveRun = {
    record,
    controller: new AbortController(),
    listeners: new Set(),
    valueCache: new Map(),
    loopState: new Map(),
    controlValueCache: new Map(),
  };
  run.eventTurnId = opts.turnId ?? crypto.randomUUID();
  const admission = beginInitialTaskTurn(
    record,
    run.eventTurnId,
    { nodeId: inputNode.id },
    now,
    opts.automation,
  );
  run.record = admission.run;
  beginTurnUsageProvenance(run);
  active.set(record.id, run);
  publishCommittedEvents(run, admission.events);
  if (run.record.plugins && run.record.extensions && run.record.mcp) {
    emit(run, pluginSessionConfigurationEvent(
      run.record.plugins,
      run.record.extensions.digest,
      run.record.mcp.digest,
    ));
  }
  const completion = (async () => {
    const allowed = await gateUserPromptSubmission(run, {
      source: "task_start",
      associationId: record.createdByCommandId ?? record.id,
      prompt: record.prompt,
      nodeId: inputNode.id,
    });
    if (!allowed) return;
    publishCommittedEvents(run, markTaskTurnDispatched(record.id, exactProviderTurnId(run)));
    for (const event of preparedExtensionInvocationEvents(opts.extensionInvocations ?? [])) emit(run, event);
    await executeRun(run);
  })().catch((error) => {
    if (getTaskControlView(record.id)?.hookBlock) return;
    run.record.status = "error";
    run.record.error = error instanceof Error ? error.message : String(error);
    settleControlledTurn(run, "failed", "hook_prompt_failed");
  }).finally(() => {
    saveRun(run.record);
  });
  trackCompletion(run, completion);
  // Return the authoritative in-memory projection after initial admission and
  // configuration events. Returning the pre-admission object lets the task
  // command finalizer overwrite those committed event projections.
  return run.record;
}

export function stopRun(id: string): boolean {
  const run = active.get(id);
  if (!run || run.record.status !== "running") return false;
  run.stopReason = "operator";
  run.controller.abort();
  cancelTaskHooks(id, run.eventTurnId);
  approvalBroker.cancelRun(id);
  return true;
}

/** Cancel exactly the caller-owned control turn; never infer a latest turn. */
export function interruptTaskTurn(taskId: string, turnId: string, commandId: string): boolean {
  const run = active.get(taskId);
  if (!run || run.record.status !== "running" || run.eventTurnId !== turnId) return false;
  run.stopReason = "operator";
  run.controller.abort();
  cancelTaskHooks(taskId, turnId);
  approvalBroker.cancelRun(taskId);
  recordTurnInterruptSent(taskId, turnId, commandId);
  return true;
}

function sessionCanResumeNatively(session: AgentSessionRecord): boolean {
  return agentSessionSupportsDurableResume(session);
}

const queuePumps = new Set<string>();

/**
 * Schedule at most one FIFO admission attempt for a task. A queued prompt is
 * never silently replayed into a fresh ACP conversation: admission requires
 * either the exact live process session or provider-advertised native resume.
 */
export function kickPromptQueue(taskId: string): void {
  if (queuePumps.has(taskId)) return;
  queuePumps.add(taskId);
  queueMicrotask(() => {
    void servicePromptQueue(taskId)
      .catch(() => {
        setTaskQueueBlockedReason(taskId, "continuation_target_unavailable");
      })
      .finally(() => queuePumps.delete(taskId));
  });
}

/**
 * Start a fresh execution over the same workspace for a queued message that no
 * session can carry, and admit it through the ordinary durable boundary so the
 * turn is a real generation with real events. If the frozen graph has no
 * write-capable seat, the queue still blocks — but it blocks LOUDLY, with its
 * queue-state event and the original reason, never in silence.
 */
async function startFreshMission(
  taskId: string,
  record: RunRecord,
  item: PromptQueueItemRecord,
  blockedReason: string,
): Promise<void> {
  const seat = freshMissionSeat(record);
  if (!seat) {
    setTaskQueueBlockedReason(taskId, blockedReason);
    return;
  }
  const sessionKey = `${taskId}:${seat.nodeId}:mission:${item.queueItemId}`;
  const admission = admitQueuedPrompt(taskId, item.queueItemId, {
    nodeId: seat.nodeId,
    provider: seat.provider,
    model: seat.model,
    ...(seat.effort ? { effort: seat.effort } : {}),
    freshMission: true,
    sessionKey,
  });
  if (!admission) {
    setTaskQueueBlockedReason(taskId, blockedReason);
    return;
  }
  const referenceIds = new Set(admission.item.referenceIds);
  const invocationIds = new Set(admission.item.extensionInvocationIds);
  const graphInvocationIds = new Set(Object.values(admission.item.graphExtensionInvocationIds).flat());
  const references = listTaskReferences(taskId).filter((reference) => referenceIds.has(reference.id));
  const allInvocations = admission.run.extensionInvocations ?? [];
  try {
    startAcpContinuation({
      runId: taskId,
      nodeId: admission.item.nodeId,
      sessionKey: admission.item.sessionKey,
      prompt: admission.item.prompt,
      references,
      extensionInvocations: allInvocations.filter((invocation) => invocationIds.has(invocation.invocationId)),
      graphExtensionInvocations: allInvocations.filter((invocation) => graphInvocationIds.has(invocation.invocationId)),
      graphExtensionInvocationIds: admission.item.graphExtensionInvocationIds,
      extensionImplicit: admission.item.extensionImplicit,
      admittedTurnId: admission.turn.turnId,
      ...(admission.item.goalId ? { goalId: admission.item.goalId } : {}),
      freshMission: true,
    });
  } catch (error) {
    setTaskQueueBlockedReason(
      taskId,
      error instanceof Error && error.message ? `fresh_mission_failed:${error.message}` : blockedReason,
    );
  }
}

async function servicePromptQueue(taskId: string): Promise<void> {
  let control = getTaskControlView(taskId);
  if (!control || control.queue.mode !== "running" || control.activeTurn) return;
  const item = control.queue.items.find((candidate) => candidate.status === "queued");
  if (!item) return;
  const durableItem = getPromptQueueItem(item.queueItemId);
  const record = getRun(taskId);
  if (!durableItem || !record) return;
  const context = durableItem.contextRevisionId
    ? getTaskContextRevision(durableItem.contextRevisionId)
    : undefined;
  const freshReplay = context?.dispatchMode === "fresh_replay";
  const session = getAgentSession(durableItem.sessionKey);
  // A queued operator message must never dead-end. When no session can carry
  // it, the host starts a FRESH EXECUTION over the same workspace with that
  // message as the goal — a new generation on the same task, emitting the
  // ordinary events. Blockage remains possible only when the frozen graph
  // offers no write-capable seat at all, and then it is always announced.
  if (!session && !freshReplay) {
    await startFreshMission(taskId, record, durableItem, "session_unavailable");
    return;
  }
  if (session && !freshReplay && !acpRuntime.hasLiveSession(session.key) && !sessionCanResumeNatively(session)) {
    await startFreshMission(taskId, record, durableItem, "session_not_resumable");
    return;
  }
  if (control.queue.reason === "session_unavailable" || control.queue.reason === "session_not_resumable") {
    setTaskQueueBlockedReason(taskId, undefined);
    control = getTaskControlView(taskId);
  }
  if (!control || control.queue.admission !== "eligible") return;

  let target: AcpContinuationTarget;
  const existingContextSession = freshReplay && session
    && (acpRuntime.hasLiveSession(session.key) || sessionCanResumeNatively(session));
  const contextReplayRequired = Boolean(freshReplay && !existingContextSession);
  try {
    target = contextReplayRequired
      ? resolveFreshReplayTarget(record, durableItem.nodeId, durableItem.prompt, durableItem.sessionKey)
      : resolveAcpContinuationTarget(record, session!, durableItem.prompt);
  } catch {
    await startFreshMission(taskId, record, durableItem, "context_replay_unsupported");
    return;
  }
  const admission = admitQueuedPrompt(taskId, durableItem.queueItemId, {
    nodeId: target.nodeId,
    provider: target.provider,
    model: target.model,
    ...(target.effort ? { effort: target.effort } : {}),
    ...(contextReplayRequired ? { contextReplayRequired: true } : {}),
  });
  if (!admission) return;
  const referenceIds = new Set(admission.item.referenceIds);
  const invocationIds = new Set(admission.item.extensionInvocationIds);
  const graphInvocationIds = new Set(Object.values(admission.item.graphExtensionInvocationIds).flat());
  const references = listTaskReferences(taskId).filter((reference) => referenceIds.has(reference.id));
  const allInvocations = admission.run.extensionInvocations ?? [];
  try {
    startAcpContinuation({
      runId: taskId,
      nodeId: admission.item.nodeId,
      sessionKey: admission.item.sessionKey,
      prompt: admission.item.prompt,
      references,
      extensionInvocations: allInvocations.filter((invocation) => invocationIds.has(invocation.invocationId)),
      graphExtensionInvocations: allInvocations.filter((invocation) => graphInvocationIds.has(invocation.invocationId)),
      graphExtensionInvocationIds: admission.item.graphExtensionInvocationIds,
      extensionImplicit: admission.item.extensionImplicit,
      admittedTurnId: admission.turn.turnId,
      contextRevisionId: admission.item.contextRevisionId,
      goalId: admission.item.goalId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const events = settleTaskTurn({
      taskId,
      turnId: admission.turn.turnId,
      status: "failed",
      finalOutput: admission.run.finalOutput,
      totalUsage: admission.run.totalUsage,
      reason: `dispatch_failed: ${message}`,
      recoveryState: "unavailable",
    });
    const live = active.get(taskId);
    if (live) {
      publishCommittedEvents(live, events);
      live.record = getRun(taskId) ?? live.record;
      live.eventTurnId = undefined;
    }
  }
}

/**
 * Quiesce every live turn before the server process exits. Shutdown aborts
 * provider children but deliberately leaves the task `running` so the next
 * process performs one atomic interruption admission. An earlier explicit
 * operator stop retains its distinct terminal `stopped` disposition.
 */
export async function shutdownActiveRuns(timeoutMs = 5_000): Promise<void> {
  const completions: Promise<void>[] = [];
  const shutdownIds: string[] = [];
  for (const [id, run] of active) {
    if (run.record.status !== "running") continue;
    if (run.stopReason !== "operator") run.stopReason = "shutdown";
    run.controller.abort();
    cancelTaskHooks(id, run.eventTurnId);
    approvalBroker.cancelRun(id);
    shutdownIds.push(id);
    if (run.completion) completions.push(run.completion);
  }
  if (completions.length === 0) {
    for (const id of shutdownIds) active.delete(id);
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled(completions).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(100, timeoutMs));
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    for (const id of shutdownIds) active.delete(id);
  }
}

export function getActiveRun(id: string): RunRecord | undefined {
  return active.get(id)?.record;
}

/** Refresh fields atomically changed by a control command before an active
 * engine save can persist an older revision snapshot. Call synchronously after
 * the command transaction commits and before yielding the event loop. */
export function synchronizeActiveRun(id: string): void {
  const run = active.get(id);
  if (!run) return;
  run.record = getRun(id) ?? run.record;
}

/** Combine durable queue/turn truth with process-local provider liveness. */
export function getLiveTaskControlView(id: string): TaskControlView | undefined {
  const control = getTaskControlView(id);
  if (!control) return undefined;
  const privateTargets = acpRuntime.listSteerTargets(id).filter((target) =>
    control.activeTurn?.turnId === target.turnId);
  const steerTargets = privateTargets.map(({ taskId: _taskId, sessionKey: _sessionKey, ...target }) => target);
  return {
    ...control,
    steerTargets,
    capabilities: {
      ...control.capabilities,
      steerMode: steerTargets.some((target) => target.mode === "immediate")
        ? "immediate"
        : "unsupported",
    },
    ...(steerTargets.length > 0 ? { updatedAt: Date.now() } : {}),
  };
}

/**
 * Start another prompt on the native ACP session created by a graph node.
 * The continuation is appended to the original durable task transcript, so a
 * client can disconnect, restart the server, and continue by run/node id.
 */
export function startAcpContinuation(opts: {
  runId: string;
  nodeId: string;
  prompt: string;
  references?: TaskReferenceRecord[];
  extensionInvocations?: ExtensionInvocationRecord[];
  graphExtensionInvocations?: ExtensionInvocationRecord[];
  graphExtensionInvocationIds?: Record<string, string[]>;
  extensionImplicit?: "allow" | "deny";
  contextRevisionId?: string;
  goalId?: string;
  /** Exact durable provider lane chosen at queue admission. */
  sessionKey?: string;
  /** Internal queue admission receipt. Omitted for direct legacy continuation. */
  admittedTurnId?: string;
  /**
   * Start a NEW provider session on a write-capable seat over the same
   * workspace, because no session could be continued. The operator's message
   * becomes the mission goal.
   */
  freshMission?: boolean;
}): RunRecord {
  let run = active.get(opts.runId);
  if (!run) {
    const record = getRun(opts.runId);
    if (!record) throw new Error("run not found");
    run = { record, controller: new AbortController(), listeners: new Set(), valueCache: new Map(), loopState: new Map(), controlValueCache: new Map() };
    active.set(opts.runId, run);
  }
  if (opts.admittedTurnId) {
    const admittedRun = getRun(opts.runId);
    if (!admittedRun) throw new Error("run not found");
    run.record = admittedRun;
  } else if (run.record.status === "running") {
    throw new Error("run already has an active turn");
  }
  let admittedRecord = opts.admittedTurnId ? getTaskTurn(opts.admittedTurnId) : undefined;
  const contextRevisionId = admittedRecord?.contextRevisionId
    ?? opts.contextRevisionId
    ?? getActiveTaskContext(opts.runId)?.contextRevisionId;
  const context = contextRevisionId ? getTaskContextRevision(contextRevisionId) : undefined;
  const freshReplay = context?.dispatchMode === "fresh_replay";
  const profileBinding = bindingForNode(run.record, opts.nodeId);
  const latestProfileSession = profileBinding
    ? listAgentSessions(opts.runId)
        .filter((candidate) => candidate.nodeId === opts.nodeId && candidate.key.includes(":profile:"))
        .sort((left, right) => right.updatedAt - left.updatedAt || right.key.localeCompare(left.key))[0]
    : undefined;
  const sessionKey = opts.sessionKey
    ?? (freshReplay && context
      ? `${opts.runId}:${opts.nodeId}:${context.contextRevisionId}`
      : latestProfileSession?.key ?? `${opts.runId}:${opts.nodeId}`);
  const session = getAgentSession(sessionKey);
  const missionSeat = opts.freshMission ? freshMissionSeat(run.record) : undefined;
  if (opts.freshMission && (!missionSeat || missionSeat.nodeId !== opts.nodeId)) {
    throw new Error("fresh mission target is not a write-capable execution seat");
  }
  if (!session && !freshReplay && !opts.freshMission) throw new Error("node has no durable ACP session to continue");
  const reusableContextSession = Boolean(
    freshReplay
    && session
    && (acpRuntime.hasLiveSession(session.key) || sessionCanResumeNatively(session)),
  );
  const directReplayRequired = Boolean(freshReplay && !reusableContextSession);
  for (const reference of opts.references ?? []) {
    if (reference.taskId !== run.record.id) throw new Error("reference does not belong to this task");
  }

  // Freeze direct-turn context before the atomic admission. Queue admission
  // already installed its immutable reference/extension snapshot.
  if (opts.references?.length) {
    run.record.referenceIds = [
      ...new Set([...(run.record.referenceIds ?? []), ...opts.references.map((reference) => reference.id)]),
    ];
  }
  const newInvocationRecords = [
    ...(opts.extensionInvocations ?? []),
    ...(opts.graphExtensionInvocations ?? []),
  ];
  if (newInvocationRecords.length > 0) {
    const existing = new Map((run.record.extensionInvocations ?? []).map((record) => [record.invocationId, record]));
    for (const record of newInvocationRecords) existing.set(record.invocationId, structuredClone(record));
    run.record.extensionInvocations = [...existing.values()].sort((left, right) =>
      left.createdAt - right.createdAt || left.invocationId.localeCompare(right.invocationId));
  }
  run.record.activeExtensionInvocationIds = (opts.extensionInvocations ?? []).map((record) => record.invocationId);
  if (opts.graphExtensionInvocationIds) {
    run.record.graphExtensionInvocationIds = {
      ...(run.record.graphExtensionInvocationIds ?? {}),
      ...structuredClone(opts.graphExtensionInvocationIds),
    };
  }
  run.record.activeExtensionImplicit = opts.extensionImplicit ?? "allow";
  const turnId = opts.admittedTurnId ?? crypto.randomUUID();
  if (opts.admittedTurnId) {
    const admitted = getTaskTurn(turnId);
    if (
      !admitted
      || admitted.taskId !== run.record.id
      || admitted.nodeId !== opts.nodeId
      || admitted.status !== "admitted"
      || admitted.dispatchState !== "not_dispatched"
    ) {
      throw new Error("queued task turn is not safely dispatchable");
    }
  } else {
    const targetPreview = missionSeat
      ? resolveFreshMissionTarget(run.record, missionSeat, sessionKey)
      : directReplayRequired
      ? resolveFreshReplayTarget(run.record, opts.nodeId, opts.prompt, sessionKey)
      : resolveAcpContinuationTarget(run.record, session!, opts.prompt);
    const admitted = beginDirectTaskTurn(run.record, turnId, opts.prompt, {
      nodeId: targetPreview.nodeId,
      provider: targetPreview.provider,
      model: targetPreview.model,
      ...(targetPreview.effort ? { effort: targetPreview.effort } : {}),
      ...(directReplayRequired ? { contextReplayRequired: true } : {}),
    });
    run.record = admitted.run;
    admittedRecord = admitted.turn;
    publishCommittedEvents(run, admitted.events);
  }
  const replaySeed = getTaskTurnReplaySeed(turnId);
  if (freshReplay && !replaySeed && !reusableContextSession) {
    throw new Error("context_session_lost_after_admission");
  }
  const target = missionSeat
    ? resolveFreshMissionTarget(run.record, missionSeat, sessionKey)
    : replaySeed
    ? resolveFreshReplayTarget(run.record, opts.nodeId, opts.prompt, sessionKey)
    : resolveAcpContinuationTarget(run.record, session!, opts.prompt);
  const boundGoalId = admittedRecord?.goalId ?? opts.goalId;
  const effectivePrompt = missionSeat
    ? goalBoundPrompt(boundGoalId, freshMissionPrompt(run.record, opts.prompt))
    : replaySeed && context
    ? replayPrompt(context, boundGoalId, opts.prompt, replaySeed)
    : goalBoundPrompt(boundGoalId, opts.prompt);
  // A fresh/recreated provider session has no prior attachment state. Replay
  // every immutable task-owned reference snapshot exactly once with the
  // controlled summary; a live native continuation receives only references
  // newly associated with this turn.
  const dispatchReferences = replaySeed || missionSeat
    ? [...new Map([
        ...referencesForRecord(run.record),
        ...(opts.references ?? []),
      ].map((reference) => [reference.id, reference])).values()]
    : opts.references ?? [];
  run.eventTurnId = turnId;
  beginTurnUsageProvenance(run);
  run.controller = new AbortController();
  run.stopReason = undefined;
  const queueItemId = getTaskTurn(turnId)?.queueItemId;
  const completion = (async () => {
    const allowed = await gateUserPromptSubmission(run!, {
      source: "prompt_queue",
      associationId: queueItemId ?? turnId,
      prompt: opts.prompt,
      nodeId: target.nodeId,
    });
    if (!allowed) return;
    publishCommittedEvents(run!, markTaskTurnDispatched(run!.record.id, exactProviderTurnId(run!)));
    for (const event of preparedExtensionInvocationEvents(newInvocationRecords)) emit(run!, event);
    await executeAcpContinuation(run!, target, effectivePrompt, dispatchReferences);
  })().catch((error) => {
    if (getTaskControlView(run!.record.id)?.hookBlock) return;
    run!.record.status = "error";
    run!.record.error = error instanceof Error ? error.message : String(error);
    settleControlledTurn(run!, "failed", "hook_prompt_failed");
  }).finally(() => saveRun(run!.record));
  trackCompletion(run, completion);
  return run.record;
}

/** Resume only a frontier proven complete by the durable deterministic scheduler. */
export function recoverDeterministicRun(id: string, commandId?: string): RunRecord {
  if (active.get(id)?.record.status === "running") throw new Error("run already has an active turn");
  const assessment = assessSchedulerRecovery(id);
  if (assessment.state !== "recoverable") {
    throw new Error(`task recovery is ${assessment.state}: ${assessment.reason}`);
  }
  const record = getRun(id);
  if (!record) throw new Error("run not found");
  const run: ActiveRun = {
    record,
    controller: new AbortController(),
    listeners: new Set(),
    valueCache: new Map(),
    loopState: new Map(),
    controlValueCache: new Map(),
  };
  const recovery = beginSchedulerRecovery(id, record, {
    ...(commandId ? { commandId } : {}),
  });
  publishCommittedEvents(run, [recovery.event]);
  active.set(id, run);
  const completion = executeRun(run).finally(() => saveRun(run.record));
  trackCompletion(run, completion);
  return run.record;
}

/**
 * Resume the exact initial turn of a fresh automation only when the durable
 * boundary proves provider dispatch never began. This is not conversation
 * replay and never allocates a second task, turn, or occurrence.
 */
export function resumeUndispatchedFreshAutomationRun(id: string): RunRecord {
  if (active.has(id)) throw new Error("run already active");
  const record = getRun(id);
  if (!record?.automation || record.automation.targetKind !== "fresh_task" || record.status !== "running") {
    throw new Error("automation_fresh_startup_boundary_invalid");
  }
  const control = getTaskControlView(id);
  const turnId = control?.activeTurn?.turnId;
  if (!turnId) throw new Error("automation_fresh_startup_turn_missing");
  const turn = getTaskTurn(turnId);
  if (!turn
    || turn.taskId !== id
    || turn.queueItemId !== undefined
    || turn.status !== "admitted"
    || turn.dispatchState !== "not_dispatched") {
    throw new Error("automation_fresh_startup_turn_not_safe");
  }
  const run: ActiveRun = {
    record,
    controller: new AbortController(),
    listeners: new Set(),
    valueCache: new Map(),
    loopState: new Map(),
    controlValueCache: new Map(),
    eventTurnId: turnId,
  };
  beginTurnUsageProvenance(run);
  active.set(id, run);
  const configured = listTaskEvents(id).some((event) =>
    event.turnId === turnId && event.payload.type === "plugin-session-configuration");
  if (!configured && record.plugins && record.extensions && record.mcp) {
    emit(run, pluginSessionConfigurationEvent(record.plugins, record.extensions.digest, record.mcp.digest));
  }
  const completion = (async () => {
    const allowed = await gateUserPromptSubmission(run, {
      source: "task_start",
      associationId: record.createdByCommandId ?? record.id,
      prompt: record.prompt,
      nodeId: turn.nodeId,
    });
    if (!allowed) return;
    publishCommittedEvents(run, markTaskTurnDispatched(id, exactProviderTurnId(run)));
    await executeRun(run);
  })().catch((error) => {
    if (getTaskControlView(id)?.hookBlock) return;
    run.record.status = "error";
    run.record.error = error instanceof Error ? error.message : String(error);
    settleControlledTurn(run, "failed", "hook_prompt_failed");
  }).finally(() => saveRun(run.record));
  trackCompletion(run, completion);
  return run.record;
}

/** Subscribe to future events only; websocket adapters own durable replay. */
export function subscribe(id: string, listener: RunEventListener): () => void {
  const run = active.get(id);
  if (!run) return () => undefined;
  run.listeners.add(listener);
  return () => run.listeners.delete(listener);
}

// ---------- internals ----------

function emit(run: ActiveRun, e: WsEvent): TaskEventEnvelope | undefined {
  // Single choke point for durable persistence and WS broadcast: no configured
  // secret may pass through as an exact string in any event payload.
  const secrets = configSecretValues();
  const event = secrets.length > 0 ? redactSecrets(e, secrets) as WsEvent : e;
  if (run.deferredEvents) {
    run.deferredEvents.push(event);
    return undefined;
  }
  const envelope = appendTaskEvent(run.record.id, event, run.eventTurnId);
  run.record.events.push(event);
  if (
    event.type === "node-start"
    || event.type === "node-end"
    || event.type === "approval-request"
    || event.type === "approval-resolved"
  ) {
    recordObservationalCheckpoint({
      taskId: run.record.id,
      reason: event.type,
      lastEventSeq: envelope.seq,
      observed: {
        boundary: event.type,
        ...(event.type === "node-start" || event.type === "node-end" ? { nodeId: event.nodeId } : {}),
        ...(event.type === "node-end" ? { status: event.status } : {}),
        ...(event.type === "approval-request" || event.type === "approval-resolved"
          ? { requestId: event.requestId }
          : {}),
      },
    });
  } else if (event.type === "run-end") {
    const executionState = run.record.status === "stopped"
      ? "stopped"
      : event.status === "ok" ? "succeeded" : "failed";
    recordObservationalCheckpoint({
      taskId: run.record.id,
      reason: "task-terminal",
      lastEventSeq: envelope.seq,
      observed: { boundary: "task-terminal", status: event.status },
      executionState,
      recoveryState: "none",
      terminal: true,
    });
  }
  for (const l of run.listeners) {
    try {
      l(event, envelope);
    } catch {
      /* listener errors must not kill a run */
    }
  }
  // Throttled persistence: text deltas can be frequent.
  if (!run.persistTimer) {
    run.persistTimer = setTimeout(() => {
      run.persistTimer = undefined;
      saveRun(run.record);
    }, 1000);
    run.persistTimer.unref();
  }
  return envelope;
}

function eventFromEnvelope(envelope: TaskEventEnvelope): WsEvent {
  if (envelope.type !== "run-end") return envelope.payload as WsEvent;
  const { lastSettledSeq: _lastSettledSeq, ...event } = envelope.payload as Extract<
    TaskEventEnvelope["payload"],
    { type: "run-end" }
  >;
  return event as WsEvent;
}

function publishCommittedEvents(run: ActiveRun, envelopes: TaskEventEnvelope[]): void {
  for (const envelope of envelopes) {
    const event = eventFromEnvelope(envelope);
    run.record.events.push(event);
    for (const listener of run.listeners) {
      try {
        listener(event, envelope);
      } catch {
        /* listener errors must not affect already committed scheduler state */
      }
    }
  }
}

/**
 * Scheduler commits bypass emit(), so payloads pushed directly into a
 * committed batch (run-end, deterministic text/node-end) and terminal
 * finalOutput must be scrubbed here before they are persisted or broadcast.
 */
function redactForCommit<T>(value: T): T {
  const secrets = configSecretValues();
  return secrets.length > 0 ? redactSecrets(value, secrets) as T : value;
}

function settleControlledTurn(
  run: ActiveRun,
  status: "succeeded" | "failed" | "interrupted",
  reason?: string,
  recoveryState: "none" | "unavailable" | "recoverable" | "needs_operator" = "none",
): boolean {
  const turnId = run.eventTurnId;
  if (!turnId || !getTaskTurn(turnId)) return false;
  if (getTaskControlView(run.record.id)?.hookBlock) {
    // The hook journal owns this unresolved boundary. Keep the task/turn
    // commandable only through the advertised task.stop resolution and never
    // overwrite waiting_hook with a generic provider failure.
    run.record.status = "running";
    return true;
  }
  const secrets = configSecretValues();
  const finalOutput = secrets.length > 0 && typeof run.record.finalOutput === "string"
    ? redactSecrets(run.record.finalOutput, secrets) as string
    : run.record.finalOutput;
  const events = settleTaskTurn({
    taskId: run.record.id,
    turnId,
    status,
    finalOutput,
    totalUsage: run.record.totalUsage,
    usageKnown: {
      inputTokens: run.turnUsageProvenance?.sawProvider === true
        && run.turnUsageProvenance.inputTokensKnown,
      outputTokens: run.turnUsageProvenance?.sawProvider === true
        && run.turnUsageProvenance.outputTokensKnown,
    },
    ...(reason ? { reason } : {}),
    recoveryState,
    ...(run.record.outcome ? { runOutcome: run.record.outcome } : {}),
    ...(run.record.deliverableEvidence ? { runDeliverableEvidence: run.record.deliverableEvidence } : {}),
  });
  publishCommittedEvents(run, events);
  run.record = getRun(run.record.id) ?? run.record;
  run.eventTurnId = undefined;
  kickPromptQueue(run.record.id);
  return true;
}

function toolEvidenceFor(run: ActiveRun, nodeId: string): unknown[] {
  return run.record.events.flatMap((event) => {
    if (!("nodeId" in event) || event.nodeId !== nodeId) return [];
    if (event.type === "tool-call") return [event.toolCall];
    if (event.type === "tool-call-update") return [event.update];
    return [];
  });
}

const MUTATING_TOOL_KINDS = new Set(["edit", "write", "delete", "move"]);

// Bounded same-session continuations for execute lanes whose provider turn
// ends at a budget ceiling (max_tokens / max_turn_requests) mid-mission.
const EXECUTE_LIMIT_CONTINUATIONS = 3;

// Bounded same-session continuations for execute lanes whose turn ended "ok"
// but produced no artifacts. This budget is deliberately SEPARATE from the
// limit budget above: a lane that keeps hitting provider ceilings and a lane
// that keeps declining to write are different failures and must not share a
// counter. Posture-patchable through `maxGoalContinuations`.
const EXECUTE_GOAL_CONTINUATIONS = 3;
const EXECUTE_GOAL_CONTINUATIONS_MAX = 8;

function executeGoalContinuationBudget(node: GraphNode): number {
  const configured = node.config.maxGoalContinuations;
  if (configured === undefined) return EXECUTE_GOAL_CONTINUATIONS;
  if (!Number.isSafeInteger(configured) || configured < 0) return EXECUTE_GOAL_CONTINUATIONS;
  return Math.min(configured, EXECUTE_GOAL_CONTINUATIONS_MAX);
}

function deliverableEvidenceFor(run: ActiveRun): RunDeliverableEvidence {
  let mutatingToolCalls = 0;
  let terminalCommands = 0;
  let totalToolCalls = 0;
  for (const event of run.record.events) {
    if (event.type !== "tool-call") continue;
    totalToolCalls += 1;
    const kind = (event.toolCall as { kind?: unknown } | null)?.kind;
    if (typeof kind === "string" && MUTATING_TOOL_KINDS.has(kind)) mutatingToolCalls += 1;
    if (kind === "execute") terminalCommands += 1;
  }
  return { mutatingToolCalls, terminalCommands, totalToolCalls };
}

/** Latest synthesis-judge assessment, which carries the accepted objective. */
function latestSynthesisAssessment(run: ActiveRun): RoutingAssessmentValue | undefined {
  for (let index = run.record.events.length - 1; index >= 0; index -= 1) {
    const event = run.record.events[index];
    if (event?.type === "synthesis-evaluated") return event.synthesis.assessment;
  }
  return undefined;
}

/** Latest rubric-examiner verdict, which is how the graph reports delivery. */
function latestExaminerAssessment(run: ActiveRun): RoutingAssessmentValue | undefined {
  for (let index = run.record.events.length - 1; index >= 0; index -= 1) {
    const event = run.record.events[index];
    if (event?.type === "examiner-evaluated") return event.assessment;
  }
  return undefined;
}

interface GoalContinuationDirective {
  /** Why the host believes the mission is unfinished. */
  reason: string;
  /** Exactly what the host can prove about the workspace right now. */
  facts: string;
}

/**
 * Decide whether an execute lane that ended "ok" has actually finished its
 * mission. The host never guesses: it continues only when its own evidence
 * shows nothing was written AND either the accepted objective is
 * artifact-shaped or the graph's execution examiner already returned a
 * not-delivered verdict. A lane that provably mutated the workspace is never
 * continued — quality is the examiner's job, not the host's.
 */
function goalContinuationDirective(run: ActiveRun, cwd: string | undefined): GoalContinuationDirective | undefined {
  const evidence = deliverableEvidenceFor(run);
  if (evidence.mutatingToolCalls > 0) return undefined;
  const objective = latestSynthesisAssessment(run)?.objective;
  const examiner = latestExaminerAssessment(run);
  const examinerNotDelivered = Boolean(examiner
    && (examiner.completion === "advisory" || examiner.verdict === "fail"));
  if (objective !== "artifact" && !examinerNotDelivered) return undefined;
  const reason = examinerNotDelivered && examiner?.reason
    ? `The execution examiner did not accept delivery: ${boundedUtf8(examiner.reason, 2_000).text}`
    : "The accepted objective asks for artifacts and none have been produced yet.";
  const facts = [
    `mutating tool calls observed in this run: ${evidence.mutatingToolCalls}`,
    `terminal commands observed: ${evidence.terminalCommands}`,
    `total tool calls observed: ${evidence.totalToolCalls}`,
    `workspace root: ${cwd ?? run.record.cwd ?? "unknown"}`,
  ].join("; ");
  return { reason, facts };
}

function goalContinuationPrompt(directive: GoalContinuationDirective, attempt: number, budget: number): string {
  return [
    `[host goal check ${attempt}/${budget}] ${directive.reason}`,
    `[workspace facts] ${directive.facts}`,
    "The mission is not complete until the artifacts exist; continue and finish.",
    "Create and modify the files the mission calls for in this workspace, then report exactly what you produced, with paths.",
  ].join("\n\n");
}

/**
 * Apply the outcome precedence to the run's latest synthesis assessment.
 * Runs without an assessment (direct/legacy/deterministic paths) get no
 * outcome, and neither do assessments carrying none of the v2 rubric
 * fields; the axis is never guessed.
 */
function terminalOutcomeFor(run: ActiveRun): { outcome: RunOutcome; evidence: RunDeliverableEvidence } | undefined {
  const synthesisEvent = [...run.record.events]
    .reverse()
    .find((event): event is Extract<WsEvent, { type: "synthesis-evaluated" }> => event.type === "synthesis-evaluated");
  const assessment = synthesisEvent?.synthesis.assessment;
  if (!assessment) return undefined;
  if (
    assessment.objective === undefined
    && assessment.completion === undefined
    && assessment.operatorDecisions === undefined
  ) {
    return undefined;
  }
  const evidence = deliverableEvidenceFor(run);
  // A delivered execution-loop exit is host-recorded control-flow evidence:
  // the delivery examiner passed and the loop broke through its delivered
  // gate. It outranks the deliberation judge's earlier advisory assessment,
  // which described the plan before any execution happened.
  const deliveredExit = run.record.events.some((event) =>
    event.type === "loop-exit" && event.exitId === "delivered");
  let outcome: RunOutcome;
  if ((assessment.operatorDecisions ?? []).some((decision) => decision.blocking === true)) {
    outcome = "needs_operator";
  } else if (deliveredExit && evidence.mutatingToolCalls > 0) {
    outcome = "delivered";
  } else if (run.goalLoop?.exhausted) {
    // The host said "the artifacts still do not exist; continue" as many times
    // as its budget allowed and the lane still produced nothing. That is not a
    // considered piece of advice — it is a mission the machine could not close,
    // and the operator owns what happens next. The attempt trail rides along in
    // the transcript and the lane output.
    outcome = "needs_operator";
  } else if (assessment.objective === "artifact" && evidence.mutatingToolCalls === 0 && (evidence.terminalCommands ?? 0) === 0) {
    // Fail-closed override, scoped to what the host can actually prove: a run
    // with zero mutating calls AND zero terminal commands cannot have produced
    // artifacts, whatever the judge claims. Terminal commands can write files
    // invisibly to tool-kind counting, so their presence defers to the judge's
    // evidence-cited completion verdict instead of overriding it.
    outcome = "advisory";
  } else if (assessment.completion === "advisory") {
    outcome = "advisory";
  } else {
    outcome = "delivered";
  }
  return { outcome, evidence };
}

/** Stamp the terminal delivery axis on the record before it is persisted. */
function stampTerminalOutcome(run: ActiveRun): RunOutcome | undefined {
  const stamped = terminalOutcomeFor(run);
  if (!stamped) {
    delete run.record.outcome;
    delete run.record.deliverableEvidence;
    return undefined;
  }
  run.record.outcome = stamped.outcome;
  run.record.deliverableEvidence = stamped.evidence;
  finalizeRunObservations(run.record.id, stamped.outcome);
  return stamped.outcome;
}

async function executeAcpContinuation(
  run: ActiveRun,
  target: AcpContinuationTarget,
  prompt: string,
  references: TaskReferenceRecord[],
): Promise<void> {
  const provider = target.provider;
  const model = target.model;
  const started = Date.now();
  const sessionKey = target.sessionKey ?? `${run.record.id}:${target.nodeId}`;
  const session = getAgentSession(sessionKey);
  const profileNode = run.record.graph.nodes.find((node) => node.id === target.nodeId);
  const profileResolution = profileNode ? bindingForNode(run.record, profileNode.id) : undefined;
  if (profileNode?.config.agentProfile && !profileResolution) {
    throw new Error("agent_profile_snapshot_missing_or_corrupt");
  }
  const laneActivationId = profileResolution
    ? agentLaneActivationId(run, target.nodeId, profileResolution.binding.bindingDigest)
    : undefined;
  emit(run, {
    type: "agent-turn-start",
    nodeId: target.nodeId,
    sessionId: session?.agentSessionId,
    prompt,
    continued: true,
    ts: started,
  });

  if (provider === "kimi-api") {
    const error = "continued ACP node is missing a supported provider/model";
    run.record.status = "error";
    run.record.error = error;
    emit(run, {
      type: "agent-turn-end",
      nodeId: target.nodeId,
      sessionId: session?.agentSessionId,
      status: "error",
      output: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: Date.now() - started,
      error,
    });
    settleControlledTurn(run, "failed", error);
    return;
  }

  const ns = makeNodeSignal(
    run.controller.signal,
    target.timeoutSec ?? loadConfig().defaults.timeoutSec,
  );
  let result;
  let extensionDelivery: ReturnType<typeof prepareExtensionDispatch> | undefined;
  let profileDelivery: ReturnType<typeof applyAgentProfilePrompt> | undefined;
  let extensionHandedOff = false;
  const extensionInvocations = invocationRecordsForNode(run.record, target.nodeId);
  try {
    result = await runScheduled(provider, ns.signal, () => {
      if (run.record.extensions) {
        extensionDelivery = prepareExtensionDispatch({
          catalog: run.record.extensions,
          invocations: extensionInvocations,
          taskPrompt: prompt,
          nodeId: target.nodeId,
          provider,
          model,
          ...(target.effort ? { effort: target.effort } : {}),
          runtime: "acp",
          implicit: implicitPolicyForNode(run.record, target.nodeId),
        });
        emit(run, extensionDelivery.event);
      }
      const instructionDispatch = prepareInstructionDispatch({
        resolution: run.record.instructions ?? emptyInstructionResolution(run.record.startedAt),
        taskPrompt: extensionDelivery?.prompt ?? prompt,
        nodeId: target.nodeId,
        provider,
        model,
      });
      emit(run, instructionDispatch.event);
      const hookedPrompt = providerPromptWithHookContext(run, instructionDispatch.prompt);
      profileDelivery = profileResolution
        ? applyAgentProfilePrompt(run.record, target.nodeId, hookedPrompt)
        : undefined;
      const providerPrompt = profileDelivery?.prompt ?? hookedPrompt;
      const profileEvidence = profileNode && laneActivationId && profileDelivery
        ? agentProfileDispatchEvidence({
            run,
            node: profileNode,
            laneActivationId,
            delivery: profileDelivery,
            provider,
            model,
            ...(target.effort ? { effort: target.effort } : {}),
            runtime: "acp",
            cwd: session?.cwd ?? run.record.cwd,
          })
        : undefined;
      if (extensionDelivery) {
        for (const event of deliveredExtensionInvocationEvents({
          records: extensionInvocations,
          nodeId: target.nodeId,
          provider,
          model,
          ...(target.effort ? { effort: target.effort } : {}),
          logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
          ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
        })) emit(run, event);
        extensionHandedOff = true;
      }
      return acpRuntime.runTurn({
        key: sessionKey,
        runId: run.record.id,
        turnId: exactProviderTurnId(run),
        nodeId: target.nodeId,
        backend: provider as AcpBackendId,
        prompt: providerPrompt,
        references,
        model,
        effort: target.effort,
        sessionMode: target.sessionMode,
        permissionPolicy: target.permissionPolicy,
        browserMode: target.browserMode,
        mcp: mcpDispatchForNode(
          run.record,
          run.record.graph.nodes.find((node) => node.id === target.parentNodeId),
        ),
        cwd: session?.cwd ?? run.record.cwd,
        signal: ns.signal,
        emit: (event) => emit(run, event),
        ...(profileEvidence ? { agentProfile: profileEvidence } : {}),
      });
    });
  } catch (error) {
    result = {
      status: "error" as const,
      text: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    ns.cleanup();
  }

  run.record.totalUsage.inputTokens += result.usage.inputTokens;
  run.record.totalUsage.outputTokens += result.usage.outputTokens;
  observeTurnUsage(run, result);
  run.record.finalOutput = result.text;
  const shuttingDown = run.controller.signal.aborted && run.stopReason === "shutdown";
  run.record.status = shuttingDown
    ? "running"
    : run.controller.signal.aborted
      ? "stopped"
    : result.status === "ok"
      ? "ok"
      : "error";
  if (result.error) run.record.error = result.error;
  if (!extensionHandedOff && extensionInvocations.length > 0 && result.status !== "ok") {
    for (const event of failedExtensionPreparationEvents({
      records: extensionInvocations,
      nodeId: target.nodeId,
      provider,
      model,
      ...(target.effort ? { effort: target.effort } : {}),
      runtime: "acp",
      error: result.error ?? "Extension delivery did not reach provider dispatch.",
    })) emit(run, event);
  }
  if (extensionDelivery && extensionHandedOff) {
    for (const event of settledExtensionInvocationEvents({
      records: extensionInvocations,
      nodeId: target.nodeId,
      provider,
      model,
      ...(target.effort ? { effort: target.effort } : {}),
      logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
      ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
      success: result.status === "ok",
      ...(result.error ? { error: result.error } : {}),
    })) emit(run, event);
  }
  const durationMs = Date.now() - started;
  const continuedTask = classifyRunTask(run.record, prompt, references);
  const continuedStage = target.stage;
  const continuedScope = learningScopeFor(run.record, session?.cwd);
  const continuedContext = learningWorkContext(run.record, {
    cwd: session?.cwd,
    task: continuedTask,
    text: prompt,
    stage: continuedStage,
    toolEvidence: toolEvidenceFor(run, target.nodeId),
  });
  recordModelObservation({
    runId: run.record.id,
    nodeId: target.nodeId,
    ...(profileResolution
      ? {
          agentProfileId: profileResolution.profile.profileId,
          agentProfileRevisionId: profileResolution.profile.revisionId,
          agentProfileBindingDigest: profileResolution.binding.bindingDigest,
        }
      : {}),
    projectKey: continuedScope.projectKey,
    provider,
    model,
    taskKind: continuedTask.kind,
    taskCategory: continuedContext.taskCategory,
    taskCategories: continuedContext.taskCategories,
    projectArea: continuedContext.projectArea,
    projectAreaSource: continuedContext.projectAreaSource,
    stage: continuedStage,
    ...(target.effort ? { effort: target.effort } : {}),
    effortReason: target.effortReason,
    selectionReason: target.selectionReason,
    status: result.status,
    ...(result.outcomeCause ? { outcomeCause: result.outcomeCause } : {}),
    ...(() => {
      const serverIds = laneMcpServerIds(
        run.record,
        run.record.graph.nodes.find((node) => node.id === target.parentNodeId),
        "acp",
      );
      return serverIds.length ? { mcpServerIds: serverIds } : {};
    })(),
    durationMs,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    ...(result.error ? { note: result.error } : {}),
  });
  if (profileResolution && laneActivationId) {
    const outputSha256 = crypto.createHash("sha256").update(result.text).digest("hex");
    const outputBytes = Buffer.byteLength(result.text, "utf8");
    emit(run, {
      type: "agent-lane-result",
      laneActivationId,
      nodeId: target.nodeId,
      turnId: exactProviderTurnId(run),
      profileId: profileResolution.profile.profileId,
      profileRevisionId: profileResolution.profile.revisionId,
      bindingDigest: profileResolution.binding.bindingDigest,
      provider,
      model,
      ...(target.effort ? { effort: target.effort } : {}),
      status: result.status,
      outputSha256,
      outputBytes,
      handoffSha256: outputSha256,
      handoffBytes: outputBytes,
      route: "terminal",
      edgeIds: [],
      usage: result.usage,
      usageKnown: result.usageKnown ?? { inputTokens: false, outputTokens: false },
      verificationStatus: "execution_completed_unverified",
      durationMs,
      ts: Date.now(),
    });
  }
  emit(run, {
    type: "agent-turn-end",
    nodeId: target.nodeId,
    sessionId: session?.agentSessionId,
    status: result.status,
    output: result.text,
    usage: result.usage,
    durationMs,
    ...(result.error ? { error: result.error } : {}),
  });
  if (shuttingDown) {
    if (run.persistTimer) {
      clearTimeout(run.persistTimer);
      run.persistTimer = undefined;
    }
    return;
  }
  settleControlledTurn(
    run,
    run.controller.signal.aborted ? "interrupted" : result.status === "ok" ? "succeeded" : "failed",
    run.controller.signal.aborted ? "operator_interrupt" : result.error,
  );
  if (run.persistTimer) {
    clearTimeout(run.persistTimer);
    run.persistTimer = undefined;
  }
}

interface ChainResult {
  ok: boolean;
  output: string;
  // Merge nodes reached at the tail of this chain (fanout convergence).
  mergeHits: Array<{ nodeId: string; inputs: string[] }>;
  controlTransfer?: {
    nodeId: string;
    action: "next" | "break" | "continue";
    targetLoopId: string;
    exitId?: string;
    assessmentId?: string;
    reason?: string;
  };
}

function edgesFrom(graph: Graph, nodeId: string, kind: GraphEdge["kind"]): GraphEdge[] {
  return graph.edges.filter(
    (e) => e.from === nodeId && e.kind === kind && edgeChannel(e) === "control",
  );
}

function branchEdges(graph: Graph, nodeId: string, branch: string): GraphEdge[] {
  return edgesFrom(graph, nodeId, "success").filter(
    (edge) => edge.sourceHandle === branch || edge.label?.toLowerCase() === branch.toLowerCase(),
  );
}

function structuredLoopStack(run: ActiveRun): Array<{ loopId: string; iteration: number; iterationId: string }> {
  return (run.structuredControl?.loopStack ?? []).map((frame) => ({
    loopId: frame.loopId,
    iteration: frame.iteration,
    iterationId: frame.iterationId,
  }));
}

function structuredIterationId(activationId: string, iteration: number): string {
  return `iteration_${crypto.createHash("sha256")
    .update("spaghedag.loop-iteration.v1")
    .update("\0")
    .update(activationId)
    .update("\0")
    .update(String(iteration))
    .digest("hex")}`;
}

async function observeSubagentLifecycle(
  run: ActiveRun,
  input: {
    invocationId: string;
    parentNodeId: string;
    nodeId: string;
    phase: "start" | "stop";
    status?: NodeEndStatus;
  },
): Promise<void> {
  const turnId = exactProviderTurnId(run);
  try {
    await runLifecycleHooks({
      taskId: run.record.id,
      event: input.phase === "start" ? "SubagentStart" : "SubagentStop",
      path: "host_subagent",
      subjectId: `subagent:${input.invocationId}:${input.phase}`,
      subject: {
        type: "subagent",
        invocationId: input.invocationId,
        parentNodeId: input.parentNodeId,
        nodeId: input.nodeId,
        phase: input.phase,
        ...(input.status ? { status: input.status } : {}),
      },
      matchKey: input.nodeId,
      scopeKey: `turn:${turnId}`,
      generation: getTaskRuntime(run.record.id)?.generation ?? 0,
      originalInput: {
        invocationId: input.invocationId,
        parentNodeId: input.parentNodeId,
        nodeId: input.nodeId,
        phase: input.phase,
        ...(input.status ? { status: input.status } : {}),
      },
      turnId,
      nodeId: input.nodeId,
      ...hookTurnContextForRun(run, turnId),
      observeOnly: true,
    });
  } catch {
    // Observation-only subagent hooks cannot reinterpret branch execution.
  }
}

function hookTurnContextForRun(run: ActiveRun, turnId: string): { contextRevisionId?: string; goalId?: string } {
  const turn = getTaskTurn(turnId);
  return turn?.taskId === run.record.id ? {
    ...(turn.contextRevisionId ? { contextRevisionId: turn.contextRevisionId } : {}),
    ...(turn.goalId ? { goalId: turn.goalId } : {}),
  } : {};
}

const MAX_LOOP_STATE_TOTAL_BYTES = 8 * 1024 * 1024;

function loopStateKey(activationId: string, nodeId: string): string {
  return `${activationId}:${nodeId}`;
}

function loopStateNodes(run: ActiveRun, loopId: string): GraphNode[] {
  return run.record.graph.nodes
    .filter((node) => node.type === "loop-state" && node.parentLoopId === loopId)
    .sort((left, right) => left.id.localeCompare(right.id));
}

function encodeLoopState(
  node: GraphNode,
  frame: StructuredSchedulerLoopFrame,
  value: unknown,
  committedIteration: number,
): StructuredSchedulerLoopStateRecord {
  const config = node.config.loopState;
  if (!config || node.parentLoopId !== frame.loopId) {
    throw new Error(`${node.label}: loop-state ownership is invalid`);
  }
  if (!routingValueMatchesType(value, config.valueType)) {
    throw new Error(`${node.label}: value does not match its configured loop-state type`);
  }
  let encoded: string;
  let current: unknown;
  try {
    encoded = canonicalJson(value);
    current = structuredClone(value);
  } catch {
    throw new Error(`${node.label}: loop state must be structured-cloneable JSON`);
  }
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > config.maxBytes) {
    throw new Error(`${node.label}: loop state is ${bytes} bytes, above its ${config.maxBytes}-byte limit`);
  }
  const valueSha256 = crypto.createHash("sha256").update(encoded).digest("hex");
  return {
    nodeId: node.id,
    loopId: frame.loopId,
    activationId: frame.activationId,
    valueType: structuredClone(config.valueType),
    current,
    valueId: `state_${valueSha256}`,
    valueSha256,
    bytes,
    committedIteration,
  };
}

function emitLoopState(
  run: ActiveRun,
  state: StructuredSchedulerLoopStateRecord,
  frame: StructuredSchedulerLoopFrame,
  phase: Extract<WsEvent, { type: "loop-state" }>["phase"],
  reason: string,
  toIteration?: number,
): void {
  emit(run, {
    type: "loop-state",
    nodeId: state.nodeId,
    loopId: state.loopId,
    activationId: state.activationId,
    iterationId: frame.iterationId,
    loopStack: structuredLoopStack(run),
    phase,
    valueType: structuredClone(state.valueType),
    valueId: state.valueId,
    valueSha256: state.valueSha256,
    bytes: state.bytes,
    fromIteration: frame.iteration,
    ...(toIteration !== undefined ? { toIteration } : {}),
    reason,
    ts: Date.now(),
  });
}

function ensureLoopState(
  run: ActiveRun,
  node: GraphNode,
  frame: StructuredSchedulerLoopFrame,
  stack = new Set<string>([node.id]),
): StructuredSchedulerLoopStateRecord {
  const key = loopStateKey(frame.activationId, node.id);
  const existing = run.loopState.get(key);
  if (existing) return existing;
  const initial = readDataInput(run, node, "initial", stack);
  const state = encodeLoopState(node, frame, initial, 0);
  const total = [...run.loopState.values()].reduce((sum, item) => sum + item.bytes, 0) + state.bytes;
  if (total > MAX_LOOP_STATE_TOTAL_BYTES) {
    throw new Error(`${node.label}: task loop-state frontier exceeds ${MAX_LOOP_STATE_TOTAL_BYTES} bytes`);
  }
  run.loopState.set(key, state);
  emitLoopState(run, state, frame, "initialized", "activation initial frozen", frame.iteration);
  return state;
}

/** Evaluate every proposal against the same old snapshot, then replace all
 * registers together. The enclosing durable scheduler commits this map and
 * the emitted events in its existing one-transaction work-item boundary. */
function commitLoopState(run: ActiveRun, frame: StructuredSchedulerLoopFrame): void {
  const nodes = loopStateNodes(run, frame.loopId);
  const proposals: StructuredSchedulerLoopStateRecord[] = [];
  for (const node of nodes) ensureLoopState(run, node, frame);
  for (const node of nodes) {
    const next = readDataInput(run, node, "next", new Set());
    proposals.push(encodeLoopState(node, frame, next, frame.iteration));
  }
  const retainedBytes = [...run.loopState.values()]
    .filter((state) => state.activationId !== frame.activationId)
    .reduce((sum, state) => sum + state.bytes, 0);
  const proposedBytes = proposals.reduce((sum, state) => sum + state.bytes, 0);
  if (retainedBytes + proposedBytes > MAX_LOOP_STATE_TOTAL_BYTES) {
    throw new Error(`loop ${frame.loopId}: atomic state proposal exceeds ${MAX_LOOP_STATE_TOTAL_BYTES} bytes`);
  }
  for (const state of proposals) run.loopState.set(loopStateKey(state.activationId, state.nodeId), state);
  for (const state of proposals) emitLoopState(run, state, frame, "committed", "Next/Continue committed the proposal atomically", frame.iteration + 1);
}

function closeLoopState(
  run: ActiveRun,
  frame: StructuredSchedulerLoopFrame,
  phase: "finalized" | "discarded",
  reason: string,
): void {
  const nodes = loopStateNodes(run, frame.loopId);
  if (phase === "finalized") for (const node of nodes) ensureLoopState(run, node, frame);
  for (const node of nodes) {
    const key = loopStateKey(frame.activationId, node.id);
    const state = run.loopState.get(key);
    if (!state) continue;
    emitLoopState(run, state, frame, phase, reason);
    run.loopState.delete(key);
  }
}

function structuredLoopEdge(
  graph: Graph,
  loopId: string,
  sourceHandle: string,
): GraphEdge {
  const edges = graph.edges.filter((edge) =>
    edgeChannel(edge) === "control"
    && edge.from === loopId
    && edge.sourceHandle === sourceHandle);
  if (edges.length !== 1 || !edges[0]) {
    throw new Error(`compiled loop ${loopId} lost its ${sourceHandle} route`);
  }
  return edges[0];
}

async function executeStructuredLoop(
  run: ActiveRun,
  node: GraphNode,
  inputs: string[],
  depth: number,
  cwd: string | undefined,
  incomingEdge?: GraphEdge,
): Promise<ChainResult> {
  const runtime = run.structuredControl;
  if (!runtime) throw new Error(`${node.label}: structured loop runtime is unavailable`);
  const plan = runtime.plan.loops.find((candidate) => candidate.loopId === node.id);
  if (!plan) throw new Error(`${node.label}: loop is missing from the compiled structured plan`);
  const incomingEntryId = incomingEdge?.targetHandle?.startsWith("enter:")
    ? incomingEdge.targetHandle.slice("enter:".length)
    : undefined;
  const entry = incomingEntryId
    ? plan.entries.find((candidate) => candidate.entryId === incomingEntryId)
    : plan.entries.length === 1 ? plan.entries[0] : undefined;
  if (!entry) throw new Error(`${node.label}: execution did not identify one named entry`);

  const planInput = readOptionalDataInput(run, node, "plan", new Set());
  let boundPlan: RoutingLoopPlanValue | undefined;
  if (planInput.connected) {
    if (!isRoutingLoopPlanValue(planInput.value)) throw new Error(`${node.label}: purpose-specific plan is invalid`);
    boundPlan = planInput.value as RoutingLoopPlanValue;
    if (boundPlan.targetLoopId !== node.id) throw new Error(`${node.label}: plan targets ${boundPlan.targetLoopId}`);
    if (boundPlan.entryId !== entry.entryId) throw new Error(`${node.label}: plan entry ${boundPlan.entryId} does not match control entry ${entry.entryId}`);
  }
  const maxIterations = Math.min(plan.maxIterations, boundPlan?.bounds.maxIterations ?? plan.maxIterations);
  const maxElapsedMs = plan.maxElapsedMs === undefined
    ? boundPlan?.bounds.maxElapsedMs
    : boundPlan?.bounds.maxElapsedMs === undefined
      ? plan.maxElapsedMs
      : Math.min(plan.maxElapsedMs, boundPlan.bounds.maxElapsedMs);

  const activationId = crypto.randomUUID();
  const enteredAt = Date.now();
  emit(run, { type: "node-start", nodeId: node.id, activationId, ts: enteredAt });
  if (boundPlan) {
    emit(run, {
      type: "loop-plan-bound",
      nodeId: node.id,
      loopId: node.id,
      activationId,
      planId: boundPlan.planId,
      purpose: boundPlan.purpose,
      entryId: boundPlan.entryId,
      maxIterations,
      ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
      conditionIds: boundPlan.conditions.map((condition) => condition.conditionId),
      workItemCount: boundPlan.workItems?.items.length ?? 0,
      modelCandidateCount: boundPlan.modelCandidates?.items.length ?? 0,
      ts: Date.now(),
    });
  }
  let iteration = 0;
  let currentInputs = [...inputs];
  let lastStack: Array<{ loopId: string; iteration: number; iterationId: string }> = structuredLoopStack(run);

  const finish = async (
    exitId: string,
    result: ChainResult,
    reason: string,
  ): Promise<ChainResult> => {
    const exit = plan.exits.find((candidate) => candidate.exitId === exitId);
    if (!exit) throw new Error(`${node.label}: compiled exit “${exitId}” is unavailable`);
    const at = Date.now();
    emit(run, {
      type: "loop-exit",
      nodeId: node.id,
      loopId: node.id,
      activationId,
      exitId: exit.exitId,
      exitLabel: exit.label,
      outcome: exit.kind,
      completedIterations: iteration,
      elapsedMs: at - enteredAt,
      loopStack: lastStack,
      reason,
      ts: at,
    });
    emit(run, {
      type: "node-end",
      nodeId: node.id,
      activationId,
      status: result.ok ? "ok" : "error",
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: at - enteredAt,
      ...(!result.ok ? { error: reason } : {}),
    });
    const edge = structuredLoopEdge(run.record.graph, node.id, `exit:${exitId}`);
    const nextInputs = result.output ? [result.output] : currentInputs;
    return executeChain(run, edge.to, nextInputs, depth + 1, cwd, edge);
  };

  while (true) {
    if (run.controller.signal.aborted) {
      return { ok: false, output: currentInputs.join("\n\n"), mergeHits: [] };
    }
    const elapsed = Date.now() - enteredAt;
    if (iteration >= maxIterations || (maxElapsedMs !== undefined && elapsed >= maxElapsedMs)) {
      const finalFrame = runtime.loopStack.find((candidate) => candidate.activationId === activationId)
        ?? {
          loopId: node.id,
          activationId,
          entryId: entry.entryId,
          iteration: Math.max(1, iteration),
          iterationId: structuredIterationId(activationId, Math.max(1, iteration)),
          enteredAt,
          maxIterations,
          ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
          currentInputs: [...currentInputs],
          ...(boundPlan ? { plan: boundPlan } : {}),
        };
      // An elapsed guard may fire before the first body activation. In that
      // case no loop-carried register has been initialized and there is no
      // iteration value to finalize.
      if (iteration > 0) {
        closeLoopState(run, finalFrame, "finalized", "loop guard exited with the last committed value");
      }
      run.valueCache.clear();
      return finish(plan.exhaustedExitId, {
        ok: true,
        output: currentInputs.join("\n\n"),
        mergeHits: [],
      }, iteration >= maxIterations ? "maximum iterations reached" : "loop elapsed-time guard reached");
    }

    iteration += 1;
    const iterationId = structuredIterationId(activationId, iteration);
    const frame: StructuredSchedulerLoopFrame = {
      loopId: node.id,
      activationId,
      entryId: entry.entryId,
      iteration,
      iterationId,
      enteredAt,
      maxIterations,
      ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
      currentInputs: [...currentInputs],
      ...(boundPlan ? { plan: boundPlan } : {}),
    };
    runtime.loopStack.push(frame);
    const stack = structuredLoopStack(run);
    lastStack = stack;
    if (iteration === 1) {
      emit(run, {
        type: "loop-enter",
        nodeId: node.id,
        loopId: node.id,
        entryId: entry.entryId,
        activationId,
        iteration,
        iterationId,
        loopStack: stack,
        maxIterations,
        ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
        ts: Date.now(),
      });
    }
    emit(run, {
      type: "loop-iteration",
      nodeId: node.id,
      loopId: node.id,
      activationId,
      phase: "started",
      iteration,
      iterationId,
      loopStack: stack,
      ts: Date.now(),
    });
    run.valueCache.clear();
    const bodyEdge = structuredLoopEdge(run.record.graph, node.id, `body:${entry.entryId}`);
    let result: ChainResult;
    try {
      result = await executeChain(run, bodyEdge.to, currentInputs, depth + 1, cwd, bodyEdge);
    } catch (error) {
      closeLoopState(run, frame, "discarded", "loop body failed before an iteration boundary");
      runtime.loopStack.pop();
      const message = error instanceof Error ? error.message : String(error);
      if (plan.errorExitId) {
        return finish(plan.errorExitId, { ok: false, output: message, mergeHits: [] }, message);
      }
      emit(run, {
        type: "loop-exit",
        nodeId: node.id,
        loopId: node.id,
        activationId,
        outcome: "error",
        completedIterations: iteration,
        elapsedMs: Date.now() - enteredAt,
        loopStack: stack,
        reason: message,
        ts: Date.now(),
      });
      throw error;
    }
    const transfer = result.controlTransfer;
    try {
      if (!transfer) throw new Error(`${node.label}: body ended without an explicit loop-control action`);
      if (transfer.targetLoopId !== node.id) {
        closeLoopState(run, frame, "discarded", `${transfer.action} unwound this inner activation`);
      } else if (transfer.action === "break") {
        closeLoopState(run, frame, "finalized", "Break preserved the current value and discarded the uncommitted proposal");
      } else {
        commitLoopState(run, frame);
      }
    } catch (error) {
      closeLoopState(run, frame, "discarded", "state proposal failed before atomic commit");
      runtime.loopStack.pop();
      const message = error instanceof Error ? error.message : String(error);
      if (plan.errorExitId) return finish(plan.errorExitId, { ...result, ok: false, output: message }, message);
      throw error;
    }
    emit(run, {
      type: "loop-iteration",
      nodeId: node.id,
      loopId: node.id,
      activationId,
      phase: "completed",
      iteration,
      iterationId,
      loopStack: stack,
      ts: Date.now(),
    });
    runtime.loopStack.pop();
    if (transfer.targetLoopId !== node.id) {
      emit(run, {
        type: "loop-exit",
        nodeId: node.id,
        loopId: node.id,
        activationId,
        outcome: "unwound",
        completedIterations: iteration,
        elapsedMs: Date.now() - enteredAt,
        loopStack: stack,
        reason: `${transfer.action} targets ancestor loop ${transfer.targetLoopId}`,
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId: node.id,
        activationId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - enteredAt,
      });
      return result;
    }
    if (transfer.action === "break") {
      if (!transfer.exitId) throw new Error(`${node.label}: break transfer omitted its named exit`);
      return finish(transfer.exitId, result, transfer.reason ?? "explicit loop break");
    }
    currentInputs = result.output ? [result.output] : currentInputs;
    run.valueCache.clear();
    // `next` and `continue` both start another iteration. Continue differs
    // only when it targets an ancestor, which is handled by unwinding above.
  }
}

function buildModelPrompt(role: string | undefined, original: string, upstream: string[]): string {
  const parts: string[] = [];
  if (role && role.trim()) parts.push(role.trim());
  parts.push("## Original task\n" + original);
  if (upstream.length > 0) {
    parts.push("## Upstream output\n" + upstream.join("\n\n---\n\n"));
  }
  return parts.join("\n\n");
}

const REVIEW_PREFIX =
  "You are a reviewer. Critically review the upstream work against the original task: " +
  "point out defects, gaps and risks; if it is sound, say so and summarize. Do not re-implement it.";

interface NodeSignal {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

function makeNodeSignal(runSignal: AbortSignal, timeoutSec: number): NodeSignal {
  const c = new AbortController();
  let timeout = false;
  const timer = setTimeout(() => {
    timeout = true;
    c.abort();
  }, timeoutSec * 1000);
  const onAbort = (): void => c.abort();
  if (runSignal.aborted) c.abort();
  else runSignal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: c.signal,
    timedOut: () => timeout,
    cleanup: () => {
      clearTimeout(timer);
      runSignal.removeEventListener("abort", onAbort);
    },
  };
}

function coerceLiteral(node: GraphNode): unknown {
  const kind = node.config.literalType ?? "text";
  const raw = node.config.literalValue ?? (kind === "boolean" ? false : kind === "number" ? 0 : kind === "json" ? {} : "");
  if (kind === "number") {
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value)) throw new Error(`${node.label}: literal is not a finite number`);
    return value;
  }
  if (kind === "boolean") {
    if (typeof raw === "boolean") return raw;
    return ["true", "1", "yes", "on"].includes(String(raw).trim().toLowerCase());
  }
  if (kind === "json") {
    if (typeof raw !== "string") return raw;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`${node.label}: literal is not valid JSON`);
    }
  }
  if (!["text", "number", "boolean", "json"].includes(kind)) {
    let value: unknown = raw;
    if (typeof raw === "string") {
      try { value = JSON.parse(raw) as unknown; }
      catch { throw new Error(`${node.label}: ${kind} literal must be valid JSON`); }
    }
    if (!routingValueMatchesType(value, kind)) {
      throw new Error(`${node.label}: literal does not match ${kind}`);
    }
    return value;
  }
  return String(raw);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (typeof left === "object" || typeof right === "object") {
    try {
      return JSON.stringify(left) === JSON.stringify(right);
    } catch {
      return false;
    }
  }
  return Object.is(left, right);
}

function cacheControlValues(
  run: ActiveRun,
  nodeId: string,
  values: Record<string, unknown>,
): void {
  run.controlValueCache.set(nodeId, {
    values,
    frameStack: controlValueFrameStack(run.structuredControl?.loopStack ?? []),
  });
}

function readCachedControlValue(
  run: ActiveRun,
  node: GraphNode,
  port: string,
  sourceNodeId: string,
  sourceHandle: string | null | undefined,
): { found: false } | { found: true; value: unknown } {
  const controlValue = run.controlValueCache.get(sourceNodeId);
  if (!controlValue) return { found: false };
  const currentStack = controlValueFrameStack(run.structuredControl?.loopStack ?? []);
  if (!isControlValueFrameStackVisible(controlValue.frameStack, currentStack)) {
    throw new Error(`${node.label}: ${port} refers to a model-bearing value outside the current loop activation or iteration`);
  }
  const handle = sourceHandle ?? "value";
  if (!(handle in controlValue.values)) {
    throw new Error(`${node.label}: upstream control value has no “${handle}” output`);
  }
  return { found: true, value: controlValue.values[handle] };
}

function compareRoutingValues(operator: NonNullable<GraphNode["config"]["comparison"]>["operator"], left: unknown, right: unknown): boolean {
  switch (operator) {
    case "equals": return valuesEqual(left, right);
    case "not-equals": return !valuesEqual(left, right);
    case "contains": return String(left).toLowerCase().includes(String(right).toLowerCase());
    case "greater-than": return Number(left) > Number(right);
    case "at-least": return Number(left) >= Number(right);
    case "less-than": return Number(left) < Number(right);
    case "at-most": return Number(left) <= Number(right);
  }
}

function readDataInput(
  run: ActiveRun,
  node: GraphNode,
  port: string,
  stack: Set<string>,
): unknown {
  const edge = run.record.graph.edges.find(
    (candidate) =>
      edgeChannel(candidate) === "data" &&
      candidate.to === node.id &&
      candidate.targetHandle === port,
  );
  if (!edge) throw new Error(`${node.label}: data input “${port}” is not connected`);
  const cached = readCachedControlValue(run, node, port, edge.from, edge.sourceHandle);
  if (cached.found) return cached.value;
  return evaluateDataNode(run, edge.from, stack)[edge.sourceHandle ?? "value"];
}

function readOptionalDataInput(
  run: ActiveRun,
  node: GraphNode,
  port: string,
  stack: Set<string>,
): { connected: boolean; value?: unknown } {
  const edge = run.record.graph.edges.find(
    (candidate) =>
      edgeChannel(candidate) === "data" &&
      candidate.to === node.id &&
      candidate.targetHandle === port,
  );
  if (!edge) return { connected: false };
  const cached = readCachedControlValue(run, node, port, edge.from, edge.sourceHandle);
  if (cached.found) return { connected: true, value: cached.value };
  return {
    connected: true,
    value: evaluateDataNode(run, edge.from, stack)[edge.sourceHandle ?? "value"],
  };
}

function requireTypedList(node: GraphNode, value: unknown): RoutingListValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${node.label}: list input is not a typed list`);
  }
  const candidate = value as Partial<RoutingListValue>;
  if (candidate.protocol !== "spaghedag.typed-list" || candidate.version !== 1 || typeof candidate.valueId !== "string" || !candidate.valueId || !Array.isArray(candidate.items)) {
    throw new Error(`${node.label}: list input has an unsupported typed-list envelope`);
  }
  return candidate as RoutingListValue;
}

function requireDataEnvelope(node: GraphNode, value: unknown): RoutingEnvelopeValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${node.label}: envelope input is not a data envelope`);
  }
  const candidate = value as Partial<RoutingEnvelopeValue>;
  if (candidate.protocol !== "spaghedag.data-envelope" || candidate.version !== 1 || typeof candidate.valueId !== "string" || !candidate.valueId || !Array.isArray(candidate.entries)) {
    throw new Error(`${node.label}: envelope input has an unsupported data-envelope version`);
  }
  return candidate as RoutingEnvelopeValue;
}

function unknownRoutingValue(reason: string): Record<string, unknown> {
  return { protocol: "spaghedag.unknown", version: 1, reason };
}

function isUnknownRoutingValue(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>).protocol === "spaghedag.unknown");
}

function stableDataItemId(nodeId: string, items: RoutingDataItem[], value: unknown): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(value) ?? "undefined";
  } catch {
    encoded = String(value);
  }
  const base = `item_${crypto.createHash("sha256")
    .update(nodeId)
    .update("\0")
    .update(encoded)
    .update("\0")
    .update(String(items.length))
    .digest("hex")
    .slice(0, 24)}`;
  const existing = new Set(items.map((item) => item.id));
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}_${suffix}`)) suffix += 1;
  return `${base}_${suffix}`;
}

function stableDataValueId(kind: "list" | "envelope" | "loop-plan" | "model-fit", nodeId: string, payload: unknown): string {
  let encoded: string;
  try { encoded = JSON.stringify(payload) ?? "undefined"; }
  catch { encoded = String(payload); }
  return `data_${crypto.createHash("sha256")
    .update(kind)
    .update("\0")
    .update(nodeId)
    .update("\0")
    .update(encoded)
    .digest("hex")}`;
}

function buildModelFitSnapshot(run: ActiveRun, node: GraphNode): RoutingModelFitSnapshot {
  const config = node.config.modelFit ?? {};
  const task = classifyRunTask(run.record);
  const stage = config.stage ?? "judge";
  const scope = config.scope ?? "both";
  const learningScope = learningScopeFor(run.record);
  const context = learningWorkContext(run.record, {
    task,
    text: run.record.prompt,
    stage,
  });
  const taskKind = config.taskKind?.trim() || task.kind;
  const taskCategory = config.taskCategory?.trim() || task.primaryCategory;
  const projectArea = config.projectArea?.trim() || context.projectArea;
  const mcpServerId = config.mcpServerId?.trim() || undefined;
  const evidence = modelCompetence({
    ...(scope === "global" ? {} : { projectKey: learningScope.projectKey }),
    taskKind,
    taskCategory,
    taskCategories: task.categories,
    projectArea,
    stage,
    ...(mcpServerId ? { mcpServerId } : {}),
  });
  const evidenceByModel = new Map<string, (typeof evidence)[number]>();
  for (const item of evidence) {
    const key = `${item.provider}/${item.model}`;
    const current = evidenceByModel.get(key);
    if (!current
      || item.exactSamples > current.exactSamples
      || (item.exactSamples === current.exactSamples && item.confidence > current.confidence)) {
      evidenceByModel.set(key, item);
    }
  }
  const allowedProviders = config.allowedProviders ? new Set(config.allowedProviders) : undefined;
  const allowedModels = config.allowedModels ? new Set(config.allowedModels) : undefined;
  const profileKeys = new Set<string>();
  const clientMcpExcluded: string[] = [];
  const profiles = [...MODEL_CAPABILITIES, ...KIMI_API_CAPABILITIES].filter((profile) => {
    const key = `${profile.provider}/${profile.id}`;
    if (profileKeys.has(key)) return false;
    profileKeys.add(key);
    if (allowedProviders && !allowedProviders.has(profile.provider)) return false;
    // A tool-scoped fit needs an adapter that actually materializes
    // client-supplied MCP servers; the legacy metered API carries none.
    if (mcpServerId && (profile.provider === "kimi-api" || !adapterSupportsClientMcp(profile.provider))) {
      clientMcpExcluded.push(key);
      return false;
    }
    return !allowedModels || allowedModels.has(profile.id) || allowedModels.has(key);
  });
  const candidates: RoutingModelFitCandidate[] = profiles.map((profile) => {
    const row = evidenceByModel.get(`${profile.provider}/${profile.id}`);
    const known = Boolean(row && (row.effectiveSamples > 0 || row.judgedSamples > 0));
    return {
      provider: profile.provider,
      model: profile.id,
      ...(row?.effort && row.effort !== "default" ? { effort: row.effort } : profile.defaultEffort ? { effort: profile.defaultEffort } : {}),
      adjustment: row?.adjustment ?? 0,
      confidence: row?.confidence ?? 0,
      effectiveSamples: row?.effectiveSamples ?? 0,
      exactSamples: row?.exactSamples ?? 0,
      judgedSamples: row?.judgedSamples ?? 0,
      projectSamples: row?.projectSamples ?? 0,
      crossProjectSamples: row?.crossProjectSamples ?? 0,
      ...(known ? {
        successRate: row!.successRate,
        successLow: row!.successLow,
        successHigh: row!.successHigh,
        quality: row!.quality,
        averageDurationMs: row!.averageDurationMs,
        averageTokens: row!.averageTokens,
      } : {}),
      known,
      reasons: known
        ? [
            `${row!.exactSamples} exact and ${row!.samples} contextual execution samples`,
            `${row!.judgedSamples} judged samples`,
            `observed outcome interval ${Math.round(row!.successLow * 100)}–${Math.round(row!.successHigh * 100)}%`,
            `${row!.projectSamples} project and ${row!.crossProjectSamples} cross-project contributors`,
          ]
        : ["No relevant durable evidence; declared capability prior remains available to the selector."],
    };
  }).sort((left, right) =>
    Number(right.known) - Number(left.known)
    || right.adjustment - left.adjustment
    || right.confidence - left.confidence
    || right.effectiveSamples - left.effectiveSamples
    || `${left.provider}/${left.model}`.localeCompare(`${right.provider}/${right.model}`));
  const preferredCandidate = candidates.find((candidate) => candidate.known);
  const asOf = Date.now();
  const costBasis = candidates.some((candidate) => candidate.known
    && ((candidate.averageDurationMs ?? 0) > 0 || (candidate.averageTokens ?? 0) > 0))
    ? "time-token-proxy" as const
    : "unavailable" as const;
  const payload = {
    asOf,
    projectKey: scope === "global" ? "global" : learningScope.projectKey,
    taskKind,
    taskCategory,
    projectArea,
    stage,
    scope,
    ...(mcpServerId ? { mcpServerId } : {}),
    candidates,
    ...(preferredCandidate ? { preferred: { provider: preferredCandidate.provider, model: preferredCandidate.model, ...(preferredCandidate.effort ? { effort: preferredCandidate.effort } : {}) } } : {}),
    costBasis,
    warnings: [
      "This snapshot records contextual evidence, not a calibrated success probability.",
      "Provider configuration and live availability are checked only when an examiner is admitted.",
      ...(clientMcpExcluded.length > 0
        ? [`${clientMcpExcluded.join(", ")} excluded: the adapter cannot carry client-supplied MCP servers for a tool-scoped fit.`]
        : []),
      ...(costBasis === "unavailable"
        ? ["No comparable observed time/token proxy is available; monetary cost is unknown."]
        : ["Observed time/token efficiency is only a proxy; monetary provider cost remains unknown."]),
    ],
  };
  const encoded = JSON.stringify(payload);
  const digest = crypto.createHash("sha256").update(encoded).digest("hex");
  return {
    protocol: "spaghedag.model-fit",
    version: 1,
    snapshotId: `modelfit_${digest}`,
    digest,
    ...payload,
  };
}

function evidenceFromOptionalInput(
  node: GraphNode,
  input: { connected: boolean; value?: unknown },
): RoutingEvidenceRef[] {
  if (!input.connected) return [];
  const list = requireTypedList(node, input.value);
  const evidence: RoutingEvidenceRef[] = [];
  for (const item of list.items) {
    const candidate = item.value as Partial<RoutingEvidenceRef> | undefined;
    if (!candidate || typeof candidate !== "object") continue;
    if (typeof candidate.evidenceId !== "string"
      || typeof candidate.summary !== "string"
      || !(["event", "test", "artifact", "assessment", "operator"] as const).includes(candidate.kind as RoutingEvidenceRef["kind"])) continue;
    evidence.push(candidate as RoutingEvidenceRef);
  }
  return evidence;
}

function conditionVerdict(
  operator: RoutingLoopConditionValue["operator"],
  missing: RoutingLoopConditionValue["missing"],
  actual: unknown,
  expected: unknown,
  label: string,
): RoutingAssessmentValue["verdict"] {
  const actualUnknown = actual === undefined || isUnknownRoutingValue(actual);
  const needsExpected = !(operator === "exists" || operator === "is-known" || operator === "is-unknown");
  const expectedMissing = needsExpected && expected === undefined;
  if ((actualUnknown || expectedMissing) && missing === "error" && operator !== "is-unknown") {
    throw new Error(`${label}: required fact is unavailable`);
  }
  if (operator === "is-unknown") return actualUnknown ? "pass" : "fail";
  if (operator === "is-known" || operator === "exists") return actualUnknown ? "fail" : "pass";
  if (actualUnknown || expectedMissing) return "unknown";
  return compareRoutingValues(operator, actual, expected) ? "pass" : "fail";
}

function listItemsMatch(mode: "deep-equal" | "text-case-insensitive", left: unknown, right: unknown): boolean {
  return mode === "text-case-insensitive"
    ? String(left).toLocaleLowerCase() === String(right).toLocaleLowerCase()
    : valuesEqual(left, right);
}

function evaluateDataNode(
  run: ActiveRun,
  nodeId: string,
  stack = new Set<string>(),
): Record<string, unknown> {
  const cached = run.valueCache.get(nodeId);
  if (cached) return cached;
  if (stack.has(nodeId)) throw new Error(`typed data cycle reached at ${nodeId}`);
  stack.add(nodeId);
  const node = run.record.graph.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) throw new Error(`typed data source “${nodeId}” does not exist`);
  const started = Date.now();
  const activeFrame = run.structuredControl?.loopStack.at(-1);
  const loopStack = activeFrame ? structuredLoopStack(run) : undefined;
  emit(run, {
    type: "node-start",
    nodeId,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    ts: started,
  });
  let values: Record<string, unknown>;
  switch (node.type) {
    case "task-profile": {
      const profile = classifyRunTask(run.record);
      values = {
        prompt: run.record.prompt,
        complexity: profile.complexity,
        taskKind: profile.kind,
        requiresBrowser: profile.needsBrowser,
        requiresVision: profile.needsVision,
        parallelBeneficial: profile.parallelBeneficial,
        profile,
      };
      break;
    }
    case "provider-state": {
      const provider = node.config.providerState?.provider;
      if (!provider) throw new Error(`${node.label}: provider is not configured`);
      const snapshot = providerScheduler.snapshot().find((candidate) => candidate.provider === provider);
      if (!snapshot) throw new Error(`${node.label}: provider state is unavailable`);
      const coolingDown = Boolean(snapshot.cooldownUntil && snapshot.cooldownUntil > Date.now());
      values = {
        provider,
        available: snapshot.available && snapshot.active < snapshot.maxConcurrent,
        active: snapshot.active,
        queued: snapshot.queued,
        capacity: snapshot.maxConcurrent,
        coolingDown,
        state: snapshot,
      };
      break;
    }
    case "literal":
      values = { value: coerceLiteral(node) };
      break;
    case "typed-list": {
      const config = node.config.typedList;
      if (!config) throw new Error(`${node.label}: typed list is not configured`);
      const list: RoutingListValue = {
        protocol: "spaghedag.typed-list",
        version: 1,
        valueId: stableDataValueId("list", node.id, { itemType: config.itemType, items: config.items }),
        itemType: config.itemType,
        items: config.items.map((item) => ({ ...item })),
      };
      values = { list, length: list.items.length };
      break;
    }
    case "list-update": {
      const config = node.config.listUpdate;
      if (!config) throw new Error(`${node.label}: list update is not configured`);
      const source = requireTypedList(node, readDataInput(run, node, "list", stack));
      if (!routingDataTypesCompatible(source.itemType, config.itemType)) {
        throw new Error(`${node.label}: runtime list item type does not match its configured contract`);
      }
      const itemValue = readDataInput(run, node, "item", stack);
      const appendAll = config.operation === "append-all";
      if (appendAll) {
        if (!routingValueMatchesType(itemValue, { kind: "list", item: config.itemType })) {
          throw new Error(`${node.label}: append-all requires a typed list of the configured item type`);
        }
      } else if (!routingValueMatchesType(itemValue, config.itemType)) {
        throw new Error(`${node.label}: item value does not match the configured list item type`);
      }
      const conditionInput = readOptionalDataInput(run, node, "condition", stack);
      if (conditionInput.connected && typeof conditionInput.value !== "boolean") {
        throw new Error(`${node.label}: condition must be an explicit Boolean`);
      }
      const enabled = conditionInput.connected ? conditionInput.value === true : true;
      const items = source.items.map((item) => ({ ...item }));
      let changed = false;
      if (enabled && appendAll) {
        // The queue grows while it drains: every element of the supplied list
        // is appended in order, in ONE committed list version.
        for (const addition of (itemValue as RoutingListValue).items) {
          items.push({ id: stableDataItemId(node.id, items, addition.value), value: addition.value });
          changed = true;
        }
      } else if (enabled && (config.operation === "append" || config.operation === "prepend")) {
        const added: RoutingDataItem = {
          id: stableDataItemId(node.id, items, itemValue),
          value: itemValue,
        };
        if (config.operation === "prepend") items.unshift(added);
        else items.push(added);
        changed = true;
      } else if (enabled) {
        const match = config.match ?? "deep-equal";
        if (config.operation === "remove-first") {
          const index = items.findIndex((item) => listItemsMatch(match, item.value, itemValue));
          if (index >= 0) {
            items.splice(index, 1);
            changed = true;
          }
        } else {
          const kept = items.filter((item) => !listItemsMatch(match, item.value, itemValue));
          changed = kept.length !== items.length;
          items.splice(0, items.length, ...kept);
        }
      }
      const list: RoutingListValue = {
        protocol: "spaghedag.typed-list",
        version: 1,
        valueId: stableDataValueId("list", node.id, { parentValueId: source.valueId, operation: config.operation, enabled, items }),
        parentValueId: source.valueId,
        itemType: source.itemType,
        items,
      };
      values = { list, changed, length: items.length };
      break;
    }
    case "list-length": {
      const list = requireTypedList(node, readDataInput(run, node, "list", stack));
      values = { length: list.items.length, empty: list.items.length === 0 };
      break;
    }
    case "list-select": {
      const config = node.config.listSelect;
      if (!config) throw new Error(`${node.label}: list selection is not configured`);
      const list = requireTypedList(node, readDataInput(run, node, "list", stack));
      const indexInput = readOptionalDataInput(run, node, "index", stack);
      const rawIndex = indexInput.connected ? indexInput.value : (config.index ?? 0);
      if (typeof rawIndex !== "number" || !Number.isSafeInteger(rawIndex) || rawIndex < 0) {
        throw new Error(`${node.label}: list index must be a non-negative safe integer`);
      }
      const selected = list.items[rawIndex];
      if (!selected && (config.missing ?? "unknown") === "error") {
        throw new Error(`${node.label}: list index ${rawIndex} does not exist`);
      }
      // Referees judge "responsiveness to the selected work item"; the host has
      // to actually tell them which item that is. The last text item a
      // list-select handed to the flow IS the current work item.
      if (typeof selected?.value === "string") run.currentWorkItem = selected.value;
      values = selected
        ? { item: selected.value, itemId: selected.id, found: true }
        : { item: unknownRoutingValue("list_index_missing"), itemId: "", found: false };
      break;
    }
    case "list-slice": {
      const config = node.config.listSlice;
      if (!config) throw new Error(`${node.label}: list slice is not configured`);
      const source = requireTypedList(node, readDataInput(run, node, "list", stack));
      if (!routingDataTypesCompatible(source.itemType, config.itemType)) {
        throw new Error(`${node.label}: runtime list item type does not match its configured contract`);
      }
      const startInput = readOptionalDataInput(run, node, "start", stack);
      const countInput = readOptionalDataInput(run, node, "count", stack);
      const start = startInput.connected ? startInput.value : (config.start ?? 0);
      const count = countInput.connected ? countInput.value : config.count;
      if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) {
        throw new Error(`${node.label}: start index must be a non-negative safe integer`);
      }
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 256) {
        throw new Error(`${node.label}: maximum items must be a safe integer from 1 to 256`);
      }
      const selectedItems = source.items.slice(start, start + count).map((item) => ({ ...item }));
      const list: RoutingListValue = {
        protocol: "spaghedag.typed-list",
        version: 1,
        valueId: stableDataValueId("list", node.id, {
          parentValueId: source.valueId,
          start,
          count,
          itemIds: selectedItems.map((item) => item.id),
        }),
        parentValueId: source.valueId,
        itemType: source.itemType,
        items: selectedItems,
      };
      values = {
        list,
        length: selectedItems.length,
        sourceLength: source.items.length,
        hasMore: start + selectedItems.length < source.items.length,
      };
      break;
    }
    case "envelope": {
      const config = node.config.envelope;
      if (!config) throw new Error(`${node.label}: envelope is not configured`);
      const envelope: RoutingEnvelopeValue = {
        protocol: "spaghedag.data-envelope",
        version: 1,
        valueId: stableDataValueId("envelope", node.id, { itemType: config.itemType, entries: config.entries }),
        itemType: config.itemType,
        entries: config.entries.map((entry) => ({ ...entry })),
      };
      const keys: RoutingListValue = {
        protocol: "spaghedag.typed-list",
        version: 1,
        valueId: stableDataValueId("list", node.id, { sourceEnvelopeId: envelope.valueId, keys: envelope.entries.map((entry) => entry.key) }),
        parentValueId: envelope.valueId,
        itemType: "text",
        items: envelope.entries.map((entry) => ({ id: `key_${entry.id}`, label: entry.label, value: entry.key })),
      };
      values = { envelope, keys, length: envelope.entries.length };
      break;
    }
    case "envelope-get": {
      const config = node.config.envelopeGet;
      if (!config) throw new Error(`${node.label}: envelope selection is not configured`);
      const envelope = requireDataEnvelope(node, readDataInput(run, node, "envelope", stack));
      const keyInput = readOptionalDataInput(run, node, "key", stack);
      const rawKey = keyInput.connected ? keyInput.value : config.key;
      if (typeof rawKey !== "string" || !rawKey) {
        throw new Error(`${node.label}: envelope key must be a non-empty string`);
      }
      const selected = envelope.entries.find((entry) => entry.key === rawKey);
      if (!selected && (config.missing ?? "unknown") === "error") {
        throw new Error(`${node.label}: envelope key “${rawKey}” does not exist`);
      }
      values = selected
        ? { item: selected.value, itemId: selected.id, found: true }
        : { item: unknownRoutingValue("envelope_key_missing"), itemId: "", found: false };
      break;
    }
    case "loop-state": {
      if (!node.parentLoopId || !node.config.loopState) {
        throw new Error(`${node.label}: loop state is not configured inside a Loop Region`);
      }
      const frame = [...(run.structuredControl?.loopStack ?? [])]
        .reverse()
        .find((candidate) => candidate.loopId === node.parentLoopId);
      if (!frame) throw new Error(`${node.label}: owning loop activation is not active`);
      const state = ensureLoopState(run, node, frame, stack);
      values = {
        current: structuredClone(state.current),
        iteration: frame.iteration,
        hasPrevious: state.committedIteration > 0,
      };
      break;
    }
    case "loop-plan-builder": {
      const config = node.config.loopPlan;
      if (!config) throw new Error(`${node.label}: loop plan is not configured`);
      const purposeInput = readOptionalDataInput(run, node, "purpose", stack);
      const purpose = purposeInput.connected ? purposeInput.value : config.purpose;
      if (typeof purpose !== "string" || !purpose.trim() || purpose.length > 2_000) {
        throw new Error(`${node.label}: purpose must be 1–2000 characters`);
      }
      const conditionInput = readOptionalDataInput(run, node, "conditions", stack);
      let conditions: RoutingLoopConditionValue[];
      if (conditionInput.connected) {
        const list = requireTypedList(node, conditionInput.value);
        conditions = list.items.map((item) => item.value).filter(isRoutingLoopConditionValue) as RoutingLoopConditionValue[];
        if (conditions.length !== list.items.length) throw new Error(`${node.label}: every condition must match spaghedag.loop-condition v1`);
      } else {
        conditions = config.conditions.map((condition) => ({ ...condition }));
      }
      if (conditions.length > 64 || new Set(conditions.map((condition) => condition.conditionId)).size !== conditions.length) {
        throw new Error(`${node.label}: conditions must contain at most 64 unique IDs`);
      }
      const workInput = readOptionalDataInput(run, node, "workItems", stack);
      const workItems = workInput.connected ? requireTypedList(node, workInput.value) : undefined;
      if (workItems && !routingValueMatchesType(workItems, { kind: "list", item: "work-item" })) throw new Error(`${node.label}: work items use the wrong typed-list contract`);
      const modelInput = readOptionalDataInput(run, node, "modelCandidates", stack);
      const modelCandidates = modelInput.connected ? requireTypedList(node, modelInput.value) : undefined;
      if (modelCandidates && !routingValueMatchesType(modelCandidates, { kind: "list", item: "model-candidate" })) throw new Error(`${node.label}: model candidates use the wrong typed-list contract`);
      const bindingsInput = readOptionalDataInput(run, node, "bindings", stack);
      const bindings = bindingsInput.connected ? requireDataEnvelope(node, bindingsInput.value) : undefined;
      const payload = {
        purpose: purpose.trim(),
        targetLoopId: config.targetLoopId,
        entryId: config.entryId,
        bounds: { maxIterations: config.maxIterations, ...(config.maxElapsedMs !== undefined ? { maxElapsedMs: config.maxElapsedMs } : {}) },
        conditions,
        ...(workItems ? { workItems } : {}),
        ...(modelCandidates ? { modelCandidates } : {}),
        ...(bindings ? { bindings } : {}),
      };
      const plan: RoutingLoopPlanValue = {
        protocol: "spaghedag.loop-plan",
        version: 1,
        planId: stableDataValueId("loop-plan", node.id, payload).replace("data_", "loopplan_"),
        ...payload,
      };
      if (!isRoutingLoopPlanValue(plan)) throw new Error(`${node.label}: constructed plan failed its bounded contract`);
      values = { plan, planId: plan.planId };
      emit(run, {
        type: "loop-plan-created",
        nodeId,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        plan,
        ts: Date.now(),
      });
      break;
    }
    case "loop-plan-gate": {
      const config = node.config.loopPlanGate;
      if (!config) throw new Error(`${node.label}: loop-plan condition is not configured`);
      const planValue = readDataInput(run, node, "plan", stack);
      if (!isRoutingLoopPlanValue(planValue)) throw new Error(`${node.label}: plan input is invalid`);
      const plan = planValue as RoutingLoopPlanValue;
      const condition = plan.conditions.find((candidate) => candidate.conditionId === config.conditionId);
      if (!condition) throw new Error(`${node.label}: condition “${config.conditionId}” is absent from ${plan.planId}`);
      const actual = readDataInput(run, node, "actual", stack);
      const verdict = conditionVerdict(condition.operator, condition.missing, actual, condition.expected, node.label);
      const evidence = evidenceFromOptionalInput(node, readOptionalDataInput(run, node, "evidence", stack));
      const reason = condition.reason?.trim()
        || (verdict === "unknown" ? `${condition.label}: required fact unavailable.` : `${condition.label}: ${condition.operator} evaluated to ${verdict}.`);
      const assessment: RoutingAssessmentValue = {
        protocol: "spaghedag.assessment",
        version: 1,
        assessmentId: stableDataValueId("envelope", node.id, { planId: plan.planId, conditionId: condition.conditionId, actual, verdict, evidence: evidence.map((item) => item.evidenceId) }).replace("data_", "assessment_"),
        verdict,
        reason,
        evidence,
      };
      values = { assessment, verdict };
      emit(run, {
        type: "gate-evaluated",
        nodeId,
        planId: plan.planId,
        conditionId: condition.conditionId,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        assessment,
        ts: Date.now(),
      });
      break;
    }
    case "loop-region": {
      const frame = [...(run.structuredControl?.loopStack ?? [])].reverse().find((candidate) => candidate.loopId === node.id);
      if (!frame?.plan) throw new Error(`${node.label}: no purpose-specific plan is bound to this activation`);
      values = { activePlan: frame.plan };
      break;
    }
    case "fact-gate": {
      const config = node.config.factGate;
      if (!config) throw new Error(`${node.label}: fact gate is not configured`);
      const actual = readDataInput(run, node, "actual", stack);
      const expectedInput = readOptionalDataInput(run, node, "expected", stack);
      const expected = expectedInput.connected ? expectedInput.value : config.expected;
      const verdict = conditionVerdict(config.operator, config.missing, actual, expected, node.label);
      const evidence = evidenceFromOptionalInput(node, readOptionalDataInput(run, node, "evidence", stack));
      const reason = config.reason?.trim()
        || (verdict === "unknown"
          ? "The required fact was unavailable."
          : `${config.operator} evaluated to ${verdict}.`);
      const assessment: RoutingAssessmentValue = {
        protocol: "spaghedag.assessment",
        version: 1,
        assessmentId: stableDataValueId("envelope", node.id, {
          operator: config.operator,
          actual,
          expected,
          verdict,
          evidence: evidence.map((item) => item.evidenceId),
        }).replace("data_", "assessment_"),
        verdict,
        reason,
        evidence,
      };
      values = { assessment, verdict };
      emit(run, {
        type: "gate-evaluated",
        nodeId,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        assessment,
        ts: Date.now(),
      });
      break;
    }
    case "compare": {
      const left = readDataInput(run, node, "a", stack);
      const right = readDataInput(run, node, "b", stack);
      values = { result: compareRoutingValues(node.config.comparison?.operator ?? "equals", left, right) };
      break;
    }
    case "logic": {
      const a = Boolean(readDataInput(run, node, "a", stack));
      const operator = node.config.logic?.operator ?? "and";
      const b = operator === "not" ? false : Boolean(readDataInput(run, node, "b", stack));
      values = {
        result: operator === "not"
          ? !a
          : operator === "and"
            ? a && b
            : operator === "or"
              ? a || b
              : a !== b,
      };
      break;
    }
    case "monitor":
      values = { value: readDataInput(run, node, "value", stack) };
      break;
    case "model-fit": {
      const snapshot = buildModelFitSnapshot(run, node);
      const candidates: RoutingListValue = {
        protocol: "spaghedag.typed-list",
        version: 1,
        valueId: stableDataValueId("model-fit", node.id, snapshot),
        itemType: "model-candidate",
        items: snapshot.candidates.map((candidate) => ({
          id: `model_${crypto.createHash("sha256").update(`${candidate.provider}\0${candidate.model}\0${candidate.effort ?? ""}`).digest("hex").slice(0, 24)}`,
          label: `${candidate.provider}/${candidate.model}${candidate.effort ? ` · ${candidate.effort}` : ""}`,
          value: {
            provider: candidate.provider,
            model: candidate.model,
            ...(candidate.effort ? { effort: candidate.effort } : {}),
            fitSnapshotId: snapshot.snapshotId,
            known: candidate.known,
            confidence: candidate.confidence,
            successLow: candidate.successLow,
          },
        })),
      };
      values = {
        snapshot,
        candidates,
        preferred: snapshot.preferred ?? unknownRoutingValue("No model has relevant durable evidence."),
        known: Boolean(snapshot.preferred),
      };
      emit(run, {
        type: "model-fit-bound",
        nodeId,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        snapshot,
        ts: Date.now(),
      });
      break;
    }
    case "memory-recall": {
      const task = classifyRunTask(run.record);
      const { projectKey } = learningScopeFor(run.record);
      const context = learningWorkContext(run.record, {
        task,
        text: run.record.prompt,
        stage: "execute",
      });
      const recalled = recallForTask({
        projectKey,
        task: node.config.memoryRecall?.taskKind
          ? { ...task, kind: node.config.memoryRecall.taskKind as TaskProfile["kind"] }
          : task,
        projectArea: context.projectArea,
        scope: node.config.memoryRecall?.scope,
        query: node.config.memoryRecall?.query,
      });
      values = {
        preferredModel: recalled.preferredModel,
        confidence: recalled.confidence,
        comparisonRecommended: recalled.comparisonRecommended,
        memory: { evidence: recalled.evidence, competence: recalled.competence },
      };
      emit(run, {
        type: "memory-recall",
        nodeId,
        projectKey,
        taskKind: task.kind,
        entries: recalled.evidence.length,
        ...(recalled.preferredModel ? { preferredModel: recalled.preferredModel } : {}),
        confidence: recalled.confidence,
        comparisonRecommended: recalled.comparisonRecommended,
        ts: Date.now(),
      });
      break;
    }
    default:
      throw new Error(`${node.label} is not a typed value node`);
  }
  stack.delete(nodeId);
  run.valueCache.set(nodeId, values);
  for (const [port, value] of Object.entries(values)) {
    const observed = run.record.graph.edges.some(
      (edge) => edgeChannel(edge) === "data" && edge.from === nodeId && edge.sourceHandle === port,
    );
    if (!observed && node.type !== "monitor") continue;
    emit(run, {
      type: "routing-value",
      nodeId,
      ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
      port,
      dataType: inferOutputDataType(run.record.graph, nodeId, port) as RoutingDataType,
      value,
      ts: Date.now(),
    });
  }
  emit(run, {
    type: "node-end",
    nodeId,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    status: "ok",
    usage: { inputTokens: 0, outputTokens: 0 },
    durationMs: Date.now() - started,
  });
  return values;
}

async function runScheduled(
  provider: ProviderId,
  signal: AbortSignal,
  operation: () => Promise<RunResult>,
): Promise<RunResult> {
  let release: (() => void) | undefined;
  try {
    release = await providerScheduler.acquire(provider, signal);
    const result = await operation();
    if (result.status === "limit" && detectProviderUsageLimit(result.error ?? "")) {
      providerScheduler.recordLimit(provider, result.error);
    } else if (result.status === "ok" || result.status === "limit") {
      // A context/output cap is local to this turn. The provider answered and
      // remains available for another model or a smaller continuation.
      providerScheduler.recordSuccess(provider);
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: detectLimit(message) ? "limit" : "error",
      text: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      error: message,
    };
  } finally {
    release?.();
  }
}

async function executeDurableDeterministicScheduler(run: ActiveRun): Promise<void> {
  const scheduler = getSchedulerGeneration(run.record.id);
  if (
    !scheduler
    || scheduler.mode !== DURABLE_SCHEDULER_MODE
    || scheduler.plan.mode !== DURABLE_SCHEDULER_MODE
  ) {
    throw new Error("durable deterministic scheduler state is unavailable");
  }
  while (true) {
    if (run.controller.signal.aborted) throw new Error("run stopped before durable frontier dispatch");
    const startedAt = Date.now();
    const started = beginSchedulerWorkItem(run.record.id);
    publishCommittedEvents(run, started.events);
    const item = started.item;
    const node = run.record.graph.nodes.find((candidate) => candidate.id === item.nodeId);
    if (!node) throw new Error(`durable scheduler references missing node "${item.nodeId}"`);
    const nextNodeId = scheduler.plan.nodeIds[item.ordinal];
    let outputs: string[];
    const events: WsEvent[] = [];
    switch (node.type) {
      case "input":
        outputs = item.inputs;
        break;
      case "merge":
        outputs = [item.inputs.join("\n\n")];
        break;
      case "output": {
        const output = item.inputs.join("\n\n");
        outputs = [output];
        events.push({ type: "text", nodeId: node.id, delta: output });
        break;
      }
      default:
        throw new Error(`node ${node.id} is outside the durable deterministic scheduler subset`);
    }
    events.push({
      type: "node-end",
      nodeId: node.id,
      status: "ok",
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: Date.now() - startedAt,
    });
    const terminal = nextNodeId === undefined;
    if (terminal) {
      const finalOutput = redactForCommit(outputs.join("\n\n"));
      run.record.status = "ok";
      run.record.finalOutput = finalOutput;
      run.record.endedAt = Date.now();
      delete run.record.error;
      stampTerminalOutcome(run);
      events.push({
        type: "run-end",
        status: "ok",
        finalOutput,
        totalUsage: run.record.totalUsage,
        ...(run.record.outcome ? { outcome: run.record.outcome } : {}),
        ...(run.record.deliverableEvidence ? { deliverableEvidence: run.record.deliverableEvidence } : {}),
      });
    }
    const committed = commitSchedulerWorkItem({
      taskId: run.record.id,
      ordinal: item.ordinal,
      nodeId: item.nodeId,
      outputs,
      ...(nextNodeId ? { nextNodeId } : {}),
      events: redactForCommit(events),
      ...(terminal ? { terminalRun: run.record } : {}),
    });
    publishCommittedEvents(run, committed.events);
    if (terminal) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface StructuredHostTransition {
  outputs: string[];
  nextNodeId?: string;
  nextEdgeId?: string;
  loopStack: StructuredSchedulerLoopFrame[];
}

function cloneStructuredLoopStack(
  frames: StructuredSchedulerLoopFrame[],
): StructuredSchedulerLoopFrame[] {
  return frames.map((frame) => ({
    ...frame,
    currentInputs: [...frame.currentInputs],
    ...(frame.plan ? { plan: structuredClone(frame.plan) } : {}),
  }));
}

function projectedLoopStack(frames: StructuredSchedulerLoopFrame[]) {
  return frames.map((frame) => ({
    loopId: frame.loopId,
    iteration: frame.iteration,
    iterationId: frame.iterationId,
  }));
}

function structuredControlRoute(graph: Graph, nodeId: string): GraphEdge | undefined {
  return edgesFrom(graph, nodeId, "success")[0];
}

function structuredNodeEnd(
  run: ActiveRun,
  nodeId: string,
  startedAt: number,
  status: NodeEndStatus = "ok",
  error?: string,
): WsEvent {
  const frame = run.structuredControl?.loopStack.at(-1);
  return {
    type: "node-end",
    nodeId,
    ...(frame
      ? {
          activationId: frame.activationId,
          iterationId: frame.iterationId,
          loopStack: projectedLoopStack(run.structuredControl!.loopStack),
        }
      : {}),
    status,
    usage: { inputTokens: 0, outputTokens: 0 },
    durationMs: Date.now() - startedAt,
    ...(error ? { error } : {}),
  };
}

function structuredConditionRoute(
  run: ActiveRun,
  node: GraphNode,
): { value: string | number | boolean; result: boolean; branch: "true" | "false"; target?: GraphEdge } {
  const definition = node.config.condition ?? {
    signal: "complexity" as const,
    operator: "at-least" as const,
    value: "4",
  };
  if (definition.signal === "provider-available") {
    throw new Error(`${node.label}: live provider availability is not frozen into the recoverable scheduler`);
  }
  const task = classifyRunTask(run.record);
  let value: string | number | boolean;
  switch (definition.signal) {
    case "complexity":
      value = task.complexity;
      break;
    case "task-kind":
      value = task.kind;
      break;
    case "requires-browser":
      value = task.needsBrowser;
      break;
    case "requires-vision":
      value = task.needsVision;
      break;
    case "parallel-beneficial":
      value = task.parallelBeneficial;
      break;
    default:
      throw new Error(`${node.label}: condition signal is unsupported by the recoverable scheduler`);
  }
  const expected = definition.value ?? "true";
  const result = definition.operator === "at-least"
    ? Number(value) >= Number(expected)
    : definition.operator === "contains"
      ? String(value).toLowerCase().includes(String(expected).toLowerCase())
      : String(value).toLowerCase() === String(expected).toLowerCase();
  const branch = result ? "true" : "false";
  return {
    value,
    result,
    branch,
    target: branchEdges(run.record.graph, node.id, branch)[0]
      ?? structuredControlRoute(run.record.graph, node.id),
  };
}

function executeStructuredHostStep(
  run: ActiveRun,
  frontier: StructuredSchedulerFrontier,
): StructuredHostTransition {
  const graph = run.record.graph;
  const runtime = run.structuredControl;
  if (!runtime) throw new Error("structured scheduler runtime is unavailable");
  const node = graph.nodes.find((candidate) => candidate.id === frontier.nodeId);
  if (!node) throw new Error(`structured scheduler references missing node "${frontier.nodeId}"`);
  const startedAt = Date.now();
  const passthrough = (): StructuredHostTransition => {
    const edge = structuredControlRoute(graph, node.id);
    return {
      outputs: [...frontier.inputs],
      ...(edge ? { nextNodeId: edge.to, nextEdgeId: edge.id } : {}),
      loopStack: cloneStructuredLoopStack(runtime.loopStack),
    };
  };

  switch (node.type) {
    case "input": {
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return passthrough();
    }
    case "merge": {
      const edge = structuredControlRoute(graph, node.id);
      const outputs = [frontier.inputs.join("\n\n")];
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return {
        outputs,
        ...(edge ? { nextNodeId: edge.to, nextEdgeId: edge.id } : {}),
        loopStack: cloneStructuredLoopStack(runtime.loopStack),
      };
    }
    case "output": {
      const output = frontier.inputs.join("\n\n");
      emit(run, { type: "text", nodeId: node.id, delta: output });
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return { outputs: [output], loopStack: cloneStructuredLoopStack(runtime.loopStack) };
    }
    case "branch": {
      run.valueCache.clear();
      const value = readDataInput(run, node, "condition", new Set());
      if (typeof value !== "boolean") throw new Error(`${node.label}: condition must be an explicit Boolean`);
      const branch = value ? "true" : "false";
      const target = branchEdges(graph, node.id, branch)[0];
      emit(run, {
        type: "route-decision",
        nodeId: node.id,
        mode: "branch",
        value,
        branch,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return {
        outputs: [...frontier.inputs],
        ...(target ? { nextNodeId: target.to, nextEdgeId: target.id } : {}),
        loopStack: cloneStructuredLoopStack(runtime.loopStack),
      };
    }
    case "switch": {
      run.valueCache.clear();
      const value = readDataInput(run, node, "value", new Set());
      const normalized = String(value).trim().toLowerCase();
      const matched = (node.config.cases ?? []).find(
        (candidate) => candidate.trim().toLowerCase() === normalized,
      );
      const branch = matched ?? "default";
      const target = branchEdges(graph, node.id, branch)[0];
      emit(run, {
        type: "route-decision",
        nodeId: node.id,
        mode: "switch",
        value,
        branch,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return {
        outputs: [...frontier.inputs],
        ...(target ? { nextNodeId: target.to, nextEdgeId: target.id } : {}),
        loopStack: cloneStructuredLoopStack(runtime.loopStack),
      };
    }
    case "condition": {
      const decision = structuredConditionRoute(run, node);
      emit(run, {
        type: "condition",
        nodeId: node.id,
        signal: node.config.condition?.signal ?? "complexity",
        value: decision.value,
        result: decision.result,
        branch: decision.branch,
        ...(decision.target ? { nextNodeId: decision.target.to } : {}),
      });
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return {
        outputs: [...frontier.inputs],
        ...(decision.target ? { nextNodeId: decision.target.to, nextEdgeId: decision.target.id } : {}),
        loopStack: cloneStructuredLoopStack(runtime.loopStack),
      };
    }
    case "verdict-router": {
      run.valueCache.clear();
      const value = readDataInput(run, node, "assessment", new Set());
      if (!value || typeof value !== "object" || Array.isArray(value)
        || (value as Partial<RoutingAssessmentValue>).protocol !== "spaghedag.assessment"
        || !(new Set(["pass", "fail", "unknown"])).has(String((value as Partial<RoutingAssessmentValue>).verdict))) {
        throw new Error(`${node.label}: assessment input is invalid`);
      }
      const assessment = value as RoutingAssessmentValue;
      const routeBranch = assessmentRouteBranch(node, assessment);
      const target = branchEdges(graph, node.id, routeBranch)[0];
      emit(run, {
        type: "route-decision",
        nodeId: node.id,
        mode: "switch",
        value: assessment,
        branch: routeBranch,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, structuredNodeEnd(run, node.id, startedAt));
      return {
        outputs: [...frontier.inputs],
        ...(target ? { nextNodeId: target.to, nextEdgeId: target.id } : {}),
        loopStack: cloneStructuredLoopStack(runtime.loopStack),
      };
    }
    case "loop-region": {
      const loop = runtime.plan.loops.find((candidate) => candidate.loopId === node.id);
      if (!loop || !frontier.pendingActivationId) {
        throw new Error(`${node.label}: durable loop entry identity or compiled plan is unavailable`);
      }
      const incoming = frontier.incomingEdgeId
        ? graph.edges.find((edge) => edge.id === frontier.incomingEdgeId)
        : undefined;
      const entryId = incoming?.targetHandle?.startsWith("enter:")
        ? incoming.targetHandle.slice("enter:".length)
        : loop.entries.length === 1 ? loop.entries[0]?.entryId : undefined;
      const entry = loop.entries.find((candidate) => candidate.entryId === entryId);
      if (!entry) throw new Error(`${node.label}: execution did not identify one named entry`);
      run.valueCache.clear();
      const planInput = readOptionalDataInput(run, node, "plan", new Set());
      let boundPlan: RoutingLoopPlanValue | undefined;
      if (planInput.connected) {
        if (!isRoutingLoopPlanValue(planInput.value)) throw new Error(`${node.label}: purpose-specific plan is invalid`);
        boundPlan = planInput.value as RoutingLoopPlanValue;
        if (boundPlan.targetLoopId !== node.id || boundPlan.entryId !== entry.entryId) {
          throw new Error(`${node.label}: purpose-specific plan targets a different loop entry`);
        }
      }
      const maxIterations = Math.min(loop.maxIterations, boundPlan?.bounds.maxIterations ?? loop.maxIterations);
      const maxElapsedMs = loop.maxElapsedMs === undefined
        ? boundPlan?.bounds.maxElapsedMs
        : boundPlan?.bounds.maxElapsedMs === undefined
          ? loop.maxElapsedMs
          : Math.min(loop.maxElapsedMs, boundPlan.bounds.maxElapsedMs);
      const activationId = frontier.pendingActivationId;
      const iteration = 1;
      const iterationId = structuredSchedulerIterationId(activationId, iteration);
      const frame: StructuredSchedulerLoopFrame = {
        loopId: node.id,
        activationId,
        entryId: entry.entryId,
        iteration,
        iterationId,
        enteredAt: Date.now(),
        maxIterations,
        ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
        currentInputs: [...frontier.inputs],
        ...(boundPlan ? { plan: boundPlan } : {}),
      };
      const loopStack = [...cloneStructuredLoopStack(runtime.loopStack), frame];
      runtime.loopStack = loopStack;
      if (boundPlan) {
        emit(run, {
          type: "loop-plan-bound",
          nodeId: node.id,
          loopId: node.id,
          activationId,
          planId: boundPlan.planId,
          purpose: boundPlan.purpose,
          entryId: boundPlan.entryId,
          maxIterations,
          ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
          conditionIds: boundPlan.conditions.map((condition) => condition.conditionId),
          workItemCount: boundPlan.workItems?.items.length ?? 0,
          modelCandidateCount: boundPlan.modelCandidates?.items.length ?? 0,
          ts: Date.now(),
        });
      }
      emit(run, {
        type: "loop-enter",
        nodeId: node.id,
        loopId: node.id,
        entryId: entry.entryId,
        activationId,
        iteration,
        iterationId,
        loopStack: projectedLoopStack(loopStack),
        maxIterations,
        ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "loop-iteration",
        nodeId: node.id,
        loopId: node.id,
        activationId,
        phase: "started",
        iteration,
        iterationId,
        loopStack: projectedLoopStack(loopStack),
        ts: Date.now(),
      });
      run.valueCache.clear();
      const bodyEdge = structuredLoopEdge(graph, node.id, `body:${entry.entryId}`);
      return {
        outputs: [...frontier.inputs],
        nextNodeId: bodyEdge.to,
        nextEdgeId: bodyEdge.id,
        loopStack,
      };
    }
    case "loop-next":
    case "loop-break":
    case "loop-continue": {
      const transfer = runtime.plan.transfers.find((candidate) => candidate.nodeId === node.id);
      if (!transfer) throw new Error(`${node.label}: loop transfer is missing from the compiled plan`);
      const frames = cloneStructuredLoopStack(runtime.loopStack);
      const targetIndex = frames.findIndex((frame) => frame.loopId === transfer.targetLoopId);
      const current = frames.at(-1);
      const target = targetIndex >= 0 ? frames[targetIndex] : undefined;
      if (!current || !target) throw new Error(`${node.label}: target loop is not active`);
      const causeInput = readOptionalDataInput(run, node, "assessment", new Set());
      let assessment: RoutingAssessmentValue | undefined;
      if (causeInput.connected) {
        const candidate = causeInput.value as Partial<RoutingAssessmentValue> | undefined;
        if (!candidate || typeof candidate !== "object"
          || candidate.protocol !== "spaghedag.assessment"
          || typeof candidate.assessmentId !== "string"
          || !(new Set(["pass", "fail", "unknown"])).has(String(candidate.verdict))) {
          throw new Error(`${node.label}: loop-control cause must be a typed assessment`);
        }
        assessment = candidate as RoutingAssessmentValue;
      }
      const beforeStack = projectedLoopStack(frames);
      emit(run, {
        type: "loop-control",
        nodeId: node.id,
        action: transfer.action,
        targetLoopId: transfer.targetLoopId,
        activationId: target.activationId,
        iterationId: current.iterationId,
        loopStack: beforeStack,
        unwindLoopIds: transfer.unwindLoopIds,
        ...(assessment ? { assessmentId: assessment.assessmentId, reason: assessment.reason } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId: node.id,
        activationId: target.activationId,
        iterationId: current.iterationId,
        loopStack: beforeStack,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - startedAt,
      });
      for (let index = frames.length - 1; index > targetIndex; index -= 1) {
        closeLoopState(run, frames[index]!, "discarded", `${transfer.action} unwound this inner activation`);
      }
      if (transfer.action === "break") {
        closeLoopState(run, target, "finalized", "Break preserved the current value and discarded the uncommitted proposal");
      } else {
        commitLoopState(run, target);
      }
      for (let index = frames.length - 1; index >= targetIndex; index -= 1) {
        const frame = frames[index]!;
        emit(run, {
          type: "loop-iteration",
          nodeId: frame.loopId,
          loopId: frame.loopId,
          activationId: frame.activationId,
          phase: "completed",
          iteration: frame.iteration,
          iterationId: frame.iterationId,
          loopStack: beforeStack,
          ts: Date.now(),
        });
      }
      for (let index = frames.length - 1; index > targetIndex; index -= 1) {
        const frame = frames[index]!;
        emit(run, {
          type: "loop-exit",
          nodeId: frame.loopId,
          loopId: frame.loopId,
          activationId: frame.activationId,
          outcome: "unwound",
          completedIterations: frame.iteration,
          elapsedMs: Date.now() - frame.enteredAt,
          loopStack: beforeStack,
          reason: `${transfer.action} targets ancestor loop ${target.loopId}`,
          ts: Date.now(),
        });
        emit(run, {
          type: "node-end",
          nodeId: frame.loopId,
          activationId: frame.activationId,
          status: "ok",
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: Date.now() - frame.enteredAt,
        });
      }
      const targetPlan = runtime.plan.loops.find((candidate) => candidate.loopId === target.loopId);
      if (!targetPlan) throw new Error(`${node.label}: target loop plan is unavailable`);
      if (transfer.action === "break") {
        if (!transfer.exitId) throw new Error(`${node.label}: break transfer omitted its named exit`);
        const exit = targetPlan.exits.find((candidate) => candidate.exitId === transfer.exitId);
        if (!exit) throw new Error(`${node.label}: break exit is unavailable`);
        emit(run, {
          type: "loop-exit",
          nodeId: target.loopId,
          loopId: target.loopId,
          activationId: target.activationId,
          exitId: exit.exitId,
          exitLabel: exit.label,
          outcome: exit.kind,
          completedIterations: target.iteration,
          elapsedMs: Date.now() - target.enteredAt,
          loopStack: beforeStack,
          reason: assessment?.reason ?? "explicit loop break",
          ts: Date.now(),
        });
        emit(run, {
          type: "node-end",
          nodeId: target.loopId,
          activationId: target.activationId,
          status: "ok",
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: Date.now() - target.enteredAt,
        });
        const edge = structuredLoopEdge(graph, target.loopId, `exit:${exit.exitId}`);
        run.valueCache.clear();
        return {
          outputs: [...frontier.inputs],
          nextNodeId: edge.to,
          nextEdgeId: edge.id,
          loopStack: frames.slice(0, targetIndex),
        };
      }
      const elapsed = Date.now() - target.enteredAt;
      const exhausted = target.iteration >= target.maxIterations
        || (target.maxElapsedMs !== undefined && elapsed >= target.maxElapsedMs);
      if (exhausted) {
        const exit = targetPlan.exits.find((candidate) => candidate.exitId === targetPlan.exhaustedExitId);
        if (!exit) throw new Error(`${node.label}: exhausted exit is unavailable`);
        emit(run, {
          type: "loop-exit",
          nodeId: target.loopId,
          loopId: target.loopId,
          activationId: target.activationId,
          exitId: exit.exitId,
          exitLabel: exit.label,
          outcome: "exhausted",
          completedIterations: target.iteration,
          elapsedMs: elapsed,
          loopStack: beforeStack,
          reason: target.iteration >= target.maxIterations
            ? "maximum iterations reached"
            : "loop elapsed-time guard reached",
          ts: Date.now(),
        });
        emit(run, {
          type: "node-end",
          nodeId: target.loopId,
          activationId: target.activationId,
          status: "ok",
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: elapsed,
        });
        closeLoopState(run, target, "finalized", "loop guard exited with the last committed value");
        const edge = structuredLoopEdge(graph, target.loopId, `exit:${exit.exitId}`);
        run.valueCache.clear();
        return {
          outputs: [...frontier.inputs],
          nextNodeId: edge.to,
          nextEdgeId: edge.id,
          loopStack: frames.slice(0, targetIndex),
        };
      }
      const nextIteration = target.iteration + 1;
      const nextTarget: StructuredSchedulerLoopFrame = {
        ...target,
        iteration: nextIteration,
        iterationId: structuredSchedulerIterationId(target.activationId, nextIteration),
        currentInputs: [...frontier.inputs],
      };
      const nextFrames = [...frames.slice(0, targetIndex), nextTarget];
      run.valueCache.clear();
      emit(run, {
        type: "loop-iteration",
        nodeId: target.loopId,
        loopId: target.loopId,
        activationId: target.activationId,
        phase: "started",
        iteration: nextTarget.iteration,
        iterationId: nextTarget.iterationId,
        loopStack: projectedLoopStack(nextFrames),
        ts: Date.now(),
      });
      const bodyEdge = structuredLoopEdge(graph, target.loopId, `body:${target.entryId}`);
      return {
        outputs: [...frontier.inputs],
        nextNodeId: bodyEdge.to,
        nextEdgeId: bodyEdge.id,
        loopStack: nextFrames,
      };
    }
    default:
      throw new Error(`${node.label} is outside the pure-host structured scheduler subset`);
  }
}

async function executeDurableStructuredScheduler(run: ActiveRun): Promise<void> {
  while (true) {
    if (run.controller.signal.aborted) throw new Error("run stopped before structured frontier dispatch");
    const scheduler = getSchedulerGeneration(run.record.id);
    if (!scheduler
      || scheduler.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE
      || scheduler.plan.mode !== DURABLE_STRUCTURED_SCHEDULER_MODE
      || !scheduler.frontier) {
      throw new Error("durable structured scheduler state is unavailable");
    }
    const frontier = structuredClone(scheduler.frontier);
    const started = beginSchedulerWorkItem(run.record.id);
    publishCommittedEvents(run, started.events);
    const item = started.item;
    if (item.nodeId !== frontier.nodeId) throw new Error("durable structured frontier changed before dispatch");
    run.structuredControl = {
      plan: scheduler.plan.control,
      controlSteps: frontier.controlSteps,
      loopStack: cloneStructuredLoopStack(frontier.loopStack),
    };
    run.valueCache = new Map(Object.entries(structuredClone(frontier.valueCache)));
    run.loopState = new Map(Object.entries(structuredClone(frontier.loopState ?? {})));
    run.deferredEvents = [];
    try {
      const transition = executeStructuredHostStep(run, frontier);
      const stepCount = frontier.controlSteps + 1;
      if (transition.nextNodeId && stepCount >= scheduler.plan.control.maxControlSteps) {
        throw new Error(`structured control exceeded the global ${scheduler.plan.control.maxControlSteps}-step guard`);
      }
      const nextFrontier: StructuredSchedulerFrontier | undefined = transition.nextNodeId
        ? {
            protocol: "spaghedag.structured-frontier",
            version: 1,
            nodeId: transition.nextNodeId,
            ...(transition.nextEdgeId ? { incomingEdgeId: transition.nextEdgeId } : {}),
            inputs: [...transition.outputs],
            valueCache: Object.fromEntries(
              [...run.valueCache.entries()].map(([nodeId, values]) => [nodeId, structuredClone(values)]),
            ),
            loopState: Object.fromEntries(
              [...run.loopState.entries()].map(([key, state]) => [key, structuredClone(state)]),
            ),
            controlSteps: stepCount,
            loopStack: cloneStructuredLoopStack(transition.loopStack),
            ...(scheduler.plan.control.loops.some((loop) => loop.loopId === transition.nextNodeId)
              ? { pendingActivationId: crypto.randomUUID() }
              : {}),
          }
        : undefined;
      const events = run.deferredEvents;
      run.deferredEvents = undefined;
      const terminal = !nextFrontier;
      if (terminal) {
        const finalOutput = redactForCommit(transition.outputs.join("\n\n"));
        run.record.status = "ok";
        run.record.finalOutput = finalOutput;
        run.record.endedAt = Date.now();
        delete run.record.error;
        stampTerminalOutcome(run);
        events.push({
          type: "run-end",
          status: "ok",
          finalOutput,
          totalUsage: run.record.totalUsage,
          ...(run.record.outcome ? { outcome: run.record.outcome } : {}),
          ...(run.record.deliverableEvidence ? { deliverableEvidence: run.record.deliverableEvidence } : {}),
        });
      }
      const committed = commitSchedulerWorkItem({
        taskId: run.record.id,
        ordinal: item.ordinal,
        nodeId: item.nodeId,
        outputs: transition.outputs,
        ...(nextFrontier ? { nextNodeId: nextFrontier.nodeId, nextFrontier } : {}),
        events: redactForCommit(events),
        ...(terminal ? { terminalRun: run.record } : {}),
      });
      publishCommittedEvents(run, committed.events);
      if (terminal) return;
    } catch (error) {
      const buffered = run.deferredEvents ?? [];
      run.deferredEvents = undefined;
      if (run.controller.signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (!buffered.some((event) => event.type === "node-end" && event.nodeId === item.nodeId)) {
        buffered.push(structuredNodeEnd(run, item.nodeId, started.item.startedAt ?? Date.now(), "error", message));
      }
      run.record.status = "error";
      run.record.error = message;
      run.record.finalOutput = redactForCommit(frontier.inputs.join("\n\n"));
      run.record.endedAt = Date.now();
      buffered.push({
        type: "run-end",
        status: "error",
        finalOutput: run.record.finalOutput,
        totalUsage: run.record.totalUsage,
      });
      const committed = commitSchedulerWorkItem({
        taskId: run.record.id,
        ordinal: item.ordinal,
        nodeId: item.nodeId,
        outputs: [message],
        events: redactForCommit(buffered),
        terminalRun: run.record,
      });
      publishCommittedEvents(run, committed.events);
      return;
    } finally {
      run.deferredEvents = undefined;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function executeRun(run: ActiveRun): Promise<void> {
  const { record } = run;
  const graph = record.graph;
  try {
    if (graph.languageVersion === 2 && !run.structuredControl) {
      const compiled = compileStructuredControlGraph(graph);
      if (!compiled.plan) {
        throw new Error(`structured control plan is unavailable: ${compiled.diagnostics
          .filter((diagnostic) => diagnostic.severity === "error")
          .map((diagnostic) => diagnostic.message)
          .join("; ")}`);
      }
      run.structuredControl = { plan: compiled.plan, controlSteps: 0, loopStack: [] };
    }
    const schedulerMode = getSchedulerGeneration(record.id)?.mode;
    if (schedulerMode === DURABLE_SCHEDULER_MODE
      || schedulerMode === DURABLE_STRUCTURED_SCHEDULER_MODE) {
      if (schedulerMode === DURABLE_STRUCTURED_SCHEDULER_MODE) {
        await executeDurableStructuredScheduler(run);
      } else {
        await executeDurableDeterministicScheduler(run);
      }
      if (run.controller.signal.aborted && run.stopReason === "shutdown") return;
      settleControlledTurn(
        run,
        run.controller.signal.aborted
          ? "interrupted"
          : run.record.status === "ok" ? "succeeded" : "failed",
        run.controller.signal.aborted ? "operator_interrupt" : run.record.error,
      );
      return;
    }
    const inputNode = graph.nodes.find((n) => n.type === "input");
    if (!inputNode) throw new Error("graph has no input node");
    const result = await executeChain(run, inputNode.id, [], 0, record.cwd);
    if (run.controller.signal.aborted && run.stopReason === "shutdown") return;
    if (run.controller.signal.aborted && record.status === "running") {
      record.status = "stopped";
    } else {
      record.status = result.ok ? "ok" : "error";
    }
    record.finalOutput = result.output;
    // Meta-flow output crosses a second, host-owned admission boundary before
    // the terminal event is committed. Invalid model JSON becomes an honest
    // needs_operator outcome and a recorded rejection, never a broken save.
    let evolutionSettlement: ReturnType<typeof settleFlowEvolutionRun>;
    try {
      evolutionSettlement = settleFlowEvolutionRun(record);
    } catch (error) {
      evolutionSettlement = record.prompt.includes("<spaghedag-flow-evolution>")
        ? {
            outcome: "needs_operator",
            message: `Host flow admission failed: ${error instanceof Error ? error.message : String(error)}`,
            proposalIds: [],
            revisionIds: [],
          }
        : undefined;
    }
    if (evolutionSettlement) {
      record.outcome = evolutionSettlement.outcome;
      record.deliverableEvidence = deliverableEvidenceFor(run);
      finalizeRunObservations(record.id, record.outcome);
      record.finalOutput = `${record.finalOutput}\n\n## Host flow admission\n${evolutionSettlement.message}`.trim();
    } else if (record.status === "ok") {
      // The ordinary delivery axis is stamped only from a synthesis assessment
      // plus host-verified tool evidence.
      stampTerminalOutcome(run);
    } else {
      delete record.outcome;
      delete record.deliverableEvidence;
    }
    if (!settleControlledTurn(
      run,
      run.controller.signal.aborted ? "interrupted" : result.ok ? "succeeded" : "failed",
      run.controller.signal.aborted ? "operator_interrupt" : record.error,
    )) {
      emit(run, {
        type: "run-end",
        status: result.ok ? "ok" : "error",
        finalOutput: result.output,
        totalUsage: record.totalUsage,
        ...(record.outcome ? { outcome: record.outcome } : {}),
        ...(record.deliverableEvidence ? { deliverableEvidence: record.deliverableEvidence } : {}),
      });
    }
  } catch (err) {
    if (run.controller.signal.aborted && run.stopReason === "shutdown") return;
    record.status = run.controller.signal.aborted ? "stopped" : "error";
    record.error = err instanceof Error ? err.message : String(err);
    if (!settleControlledTurn(
      run,
      run.controller.signal.aborted ? "interrupted" : "failed",
      run.controller.signal.aborted ? "operator_interrupt" : record.error,
    )) {
      emit(run, {
        type: "run-end",
        status: "error",
        finalOutput: record.finalOutput,
        totalUsage: record.totalUsage,
      });
    }
  } finally {
    if (record.status !== "running") record.endedAt = Date.now();
    if (run.persistTimer) {
      clearTimeout(run.persistTimer);
      run.persistTimer = undefined;
    }
    if (record.status !== "running" && run.record.status !== "running") {
      detectMcpBootstrap(run);
    }
  }
}

/** Resolve only routes the graph author made visible. Unknown output may take
 * an explicitly labelled `unknown` edge, but never an arbitrary first edge. */
export function selectClassificationEdge(
  classes: string[],
  successEdges: GraphEdge[],
  response: string,
): GraphEdge | undefined {
  const reply = response.trim().toLowerCase();
  return successEdges.find((edge) => edge.label && edge.label.toLowerCase() === reply)
    ?? successEdges.find(
      (edge) => edge.label
        && classes.some((candidate) => candidate.toLowerCase() === edge.label!.toLowerCase())
        && reply.includes(edge.label.toLowerCase()),
    )
    ?? successEdges.find((edge) => edge.label?.toLowerCase() === "unknown");
}

async function executeChain(
  run: ActiveRun,
  nodeId: string,
  inputs: string[],
  depth: number,
  cwd: string | undefined,
  incomingEdge?: GraphEdge,
): Promise<ChainResult> {
  const { record } = run;
  const graph = record.graph;
  if (run.structuredControl) {
    run.structuredControl.controlSteps += 1;
    if (run.structuredControl.controlSteps > run.structuredControl.plan.maxControlSteps) {
      throw new Error(`structured control exceeded the global ${run.structuredControl.plan.maxControlSteps}-step guard`);
    }
  } else if (depth > MAX_HOPS) {
    return { ok: false, output: inputs.join("\n\n"), mergeHits: [] };
  }
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`graph references unknown node "${nodeId}"`);

  const followSuccess = (
    outs: string[],
  ): Promise<ChainResult> | ChainResult => {
    const targets = edgesFrom(graph, nodeId, "success");
    const first = targets[0];
    if (!first) return { ok: true, output: outs.join("\n\n"), mergeHits: [] };
    const target = graph.nodes.find((n) => n.id === first.to);
    if (target?.type === "merge") {
      // Defer: the fanout driver collects merge hits from all branches.
      return { ok: true, output: "", mergeHits: [{ nodeId: target.id, inputs: outs }] };
    }
    return executeChain(run, first.to, outs, depth + 1, cwd, first);
  };

  const failover = (
    status: Exclude<NodeEndStatus, "ok">,
    outs: string[],
  ): Promise<ChainResult> => {
    const kind = status === "limit" ? "limit" : "fail";
    const target = edgesFrom(graph, nodeId, kind)[0];
    if (!target) {
      return Promise.resolve({ ok: false, output: outs.join("\n\n"), mergeHits: [] });
    }
    emit(run, { type: "failover", fromNodeId: nodeId, toNodeId: target.to, reason: kind });
    return executeChain(run, target.to, outs, depth + 1, cwd, target);
  };

  switch (node.type) {
    case "input": {
      emit(run, { type: "node-start", nodeId, ts: Date.now() });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: 0,
      });
      // The input node contributes no extra text; the original prompt is
      // embedded into every model prompt by buildModelPrompt.
      return followSuccess(inputs);
    }

    case "output": {
      emit(run, { type: "node-start", nodeId, ts: Date.now() });
      const output = inputs.join("\n\n");
      emit(run, { type: "text", nodeId, delta: output });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: 0,
      });
      return { ok: true, output, mergeHits: [] };
    }

    case "merge": {
      // Merge reached outside a fanout driver: concat and pass through.
      emit(run, { type: "node-start", nodeId, ts: Date.now() });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: 0,
      });
      return followSuccess([inputs.join("\n\n")]);
    }

    case "branch": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      // Provider pressure is intentionally sampled again at every routing
      // boundary, rather than frozen at the beginning of a long task.
      run.valueCache.clear();
      const value = readDataInput(run, node, "condition", new Set());
      const branch = Boolean(value) ? "true" : "false";
      const target = branchEdges(graph, nodeId, branch)[0];
      emit(run, {
        type: "route-decision",
        nodeId,
        mode: "branch",
        value,
        branch,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });
      if (!target) return { ok: true, output: inputs.join("\n\n"), mergeHits: [] };
      return executeChain(run, target.to, inputs, depth + 1, cwd, target);
    }

    case "switch": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      run.valueCache.clear();
      const value = readDataInput(run, node, "value", new Set());
      const normalized = String(value).trim().toLowerCase();
      const matched = (node.config.cases ?? []).find(
        (candidate) => candidate.trim().toLowerCase() === normalized,
      );
      const branch = matched ?? "default";
      const target = branchEdges(graph, nodeId, branch)[0];
      emit(run, {
        type: "route-decision",
        nodeId,
        mode: "switch",
        value,
        branch,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });
      if (!target) return { ok: true, output: inputs.join("\n\n"), mergeHits: [] };
      return executeChain(run, target.to, inputs, depth + 1, cwd, target);
    }

    case "task-profile":
    case "provider-state":
    case "literal":
    case "typed-list":
    case "list-update":
    case "list-length":
    case "list-select":
    case "list-slice":
    case "envelope":
    case "envelope-get":
    case "fact-gate":
    case "loop-state":
    case "loop-plan-builder":
    case "loop-plan-gate":
    case "compare":
    case "logic":
    case "monitor":
    case "memory-recall":
    case "model-fit":
      throw new Error(`${node.label} is a data-flow node and cannot be placed on a control edge`);

    case "verdict-router": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      run.valueCache.clear();
      const value = readDataInput(run, node, "assessment", new Set());
      if (!value || typeof value !== "object" || Array.isArray(value)
        || (value as Partial<RoutingAssessmentValue>).protocol !== "spaghedag.assessment"
        || !(["pass", "fail", "unknown"] as const).includes((value as Partial<RoutingAssessmentValue>).verdict as RoutingAssessmentValue["verdict"])) {
        throw new Error(`${node.label}: assessment input is invalid`);
      }
      const assessment = value as RoutingAssessmentValue;
      const branch = assessmentRouteBranch(node, assessment);
      const target = branchEdges(graph, nodeId, branch)[0];
      emit(run, {
        type: "route-decision",
        nodeId,
        mode: "switch",
        value: assessment,
        branch,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });
      if (!target) return { ok: true, output: inputs.join("\n\n"), mergeHits: [] };
      return executeChain(run, target.to, inputs, depth + 1, cwd, target);
    }

    case "loop-region":
      return executeStructuredLoop(run, node, inputs, depth, cwd, incomingEdge);

    case "loop-next":
    case "loop-break":
    case "loop-continue": {
      const runtime = run.structuredControl;
      const transfer = runtime?.plan.transfers.find((candidate) => candidate.nodeId === node.id);
      if (!runtime || !transfer) throw new Error(`${node.label}: loop transfer is missing from the compiled plan`);
      const current = runtime.loopStack.at(-1);
      const target = runtime.loopStack.find((frame) => frame.loopId === transfer.targetLoopId);
      if (!current || !target) throw new Error(`${node.label}: target loop is not active`);
      const started = Date.now();
      const stack = structuredLoopStack(run);
      emit(run, {
        type: "node-start",
        nodeId,
        activationId: target.activationId,
        iterationId: current.iterationId,
        loopStack: stack,
        ts: started,
      });
      const causeInput = readOptionalDataInput(run, node, "assessment", new Set());
      let assessment: RoutingAssessmentValue | undefined;
      if (causeInput.connected) {
        const candidate = causeInput.value as Partial<RoutingAssessmentValue> | undefined;
        if (!candidate || typeof candidate !== "object"
          || candidate.protocol !== "spaghedag.assessment"
          || typeof candidate.assessmentId !== "string"
          || !(["pass", "fail", "unknown"] as const).includes(candidate.verdict as RoutingAssessmentValue["verdict"])) {
          throw new Error(`${node.label}: loop-control cause must be a typed assessment`);
        }
        assessment = candidate as RoutingAssessmentValue;
      }
      emit(run, {
        type: "loop-control",
        nodeId,
        action: transfer.action,
        targetLoopId: transfer.targetLoopId,
        activationId: target.activationId,
        iterationId: current.iterationId,
        loopStack: stack,
        unwindLoopIds: transfer.unwindLoopIds,
        ...(assessment ? { assessmentId: assessment.assessmentId, reason: assessment.reason } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        activationId: target.activationId,
        iterationId: current.iterationId,
        loopStack: stack,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });
      return {
        ok: true,
        output: inputs.join("\n\n"),
        mergeHits: [],
        controlTransfer: {
          nodeId,
          action: transfer.action,
          targetLoopId: transfer.targetLoopId,
          ...(transfer.exitId ? { exitId: transfer.exitId } : {}),
          ...(assessment ? { assessmentId: assessment.assessmentId, reason: assessment.reason } : {}),
        },
      };
    }

    case "condition": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      const task = classifyRunTask(record);
      const definition = node.config.condition ?? {
        signal: "complexity" as const,
        operator: "at-least" as const,
        value: "4",
      };
      let value: string | number | boolean;
      switch (definition.signal) {
        case "complexity":
          value = task.complexity;
          break;
        case "task-kind":
          value = task.kind;
          break;
        case "requires-browser":
          value = task.needsBrowser;
          break;
        case "requires-vision":
          value = task.needsVision;
          break;
        case "parallel-beneficial":
          value = task.parallelBeneficial;
          break;
        case "provider-available": {
          const selected = providerScheduler.snapshot().find(
            (state) => state.provider === definition.provider,
          );
          value = Boolean(selected?.available);
          break;
        }
      }
      const expected = definition.value ?? "true";
      const result = definition.operator === "at-least"
        ? Number(value) >= Number(expected)
        : definition.operator === "contains"
          ? String(value).toLowerCase().includes(String(expected).toLowerCase())
          : String(value).toLowerCase() === String(expected).toLowerCase();
      const branch = result ? "true" : "false";
      const target = branchEdges(graph, nodeId, branch)[0] ?? edgesFrom(graph, nodeId, "success")[0];
      emit(run, {
        type: "condition",
        nodeId,
        signal: definition.signal,
        value,
        result,
        branch,
        ...(target ? { nextNodeId: target.to } : {}),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });
      if (!target) return { ok: true, output: inputs.join("\n\n"), mergeHits: [] };
      return executeChain(run, target.to, inputs, depth + 1, cwd, target);
    }

    case "memory-write": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      const config = node.config.memoryWrite ?? {};
      const body = inputs.join("\n\n").trim() || record.prompt;
      const task = classifyRunTask(record);
      const learningScope = learningScopeFor(record, cwd);
      const context = learningWorkContext(record, {
        cwd,
        task,
        text: `${record.prompt}\n${body.slice(0, 12_000)}`,
        stage: "memory-write",
      });
      const result = consolidateKnowledgeEntry({
        scope: config.scope ?? "project",
        projectKey: config.scope === "global" ? undefined : learningScope.projectKey,
        kind: config.kind ?? "project-note",
        title: config.title?.trim() || `${node.label} · ${task.primaryCategory} · ${context.projectArea}`,
        body,
        tags: config.tags ?? [task.kind, task.primaryCategory, context.projectArea],
        confidence: config.confidence ?? 0.72,
        consolidationKey: `memory:${record.graphId}:${node.id}:${config.kind ?? "project-note"}:${task.primaryCategory}:${context.projectArea}`,
        context,
        outcome: "neutral",
        sourceRunId: record.id,
        sourceNodeId: node.id,
      });
      const entry = result.entry;
      emit(run, {
        type: "knowledge-written",
        nodeId,
        entryId: entry.id,
        kind: entry.kind,
        title: entry.title,
        action: result.action,
        occurrenceCount: entry.evidence?.occurrences,
        successRate: entry.evidence?.successRate,
        addendumAdded: result.addendumAdded,
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        status: "ok",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });
      return followSuccess(inputs);
    }

    case "model-map": {
      const started = Date.now();
      const activeFrame = run.structuredControl?.loopStack.at(-1);
      const loopStack = activeFrame ? structuredLoopStack(run) : undefined;
      emit(run, {
        type: "node-start",
        nodeId,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        ts: started,
      });
      let mapped: ModelMapExecution;
      try {
        mapped = await executeModelMap(run, node, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emit(run, {
          type: "node-end",
          nodeId,
          ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
          status: "error",
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: Date.now() - started,
          error: message,
        });
        return failover("error", [message]);
      }
      const partialRejected = mapped.outcome === "partial" && node.config.modelMap?.failurePolicy === "require-all";
      const status: NodeEndStatus = mapped.outcome === "failed" || partialRejected ? "error" : "ok";
      const target = branchEdges(graph, nodeId, mapped.outcome)[0];
      emit(run, {
        type: "route-decision",
        nodeId,
        mode: "switch",
        value: { successful: mapped.successfulCount, failed: mapped.failedCount },
        branch: mapped.outcome,
        ...(target ? { nextNodeId: target.to } : {}),
        ts: Date.now(),
      });
      emit(run, {
        type: "node-end",
        nodeId,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        status,
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
        ...(partialRejected ? { error: "one or more explicitly selected model lanes failed and this node requires all lanes" } : {}),
      });
      if (target) return executeChain(run, target.to, inputs, depth + 1, cwd, target);
      if (status !== "ok") return { ok: false, output: inputs.join("\n\n"), mergeHits: [] };
      return { ok: true, output: inputs.join("\n\n"), mergeHits: [] };
    }

    case "model-experiment": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      const result = await executeModelExperiment(run, node, inputs, cwd);
      emit(run, {
        type: "node-end",
        nodeId,
        status: result.status,
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
        ...(!result.ok ? { error: result.output || "model experiment failed" } : {}),
      });
      if (!result.ok) return failover(result.status === "limit" ? "limit" : "error", result.output ? [result.output] : inputs);
      return followSuccess(result.output ? [...inputs, result.output] : inputs);
    }

    case "reflection": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId, ts: started });
      const result = await executeReflection(run, node, inputs, cwd);
      emit(run, {
        type: "node-end",
        nodeId,
        status: result.status,
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
        ...(!result.ok ? { error: result.output || "reflection failed" } : {}),
      });
      if (!result.ok) return failover(result.status === "limit" ? "limit" : "error", result.output ? [result.output] : inputs);
      return followSuccess(inputs);
    }

    case "adaptive": {
      const started = Date.now();
      emit(run, { type: "node-start", nodeId: node.id, ts: started });
      const modelInputs = visibleModelInputs(run, node, inputs);
      const result = await executeAdaptive(run, node, modelInputs, cwd);
      emit(run, {
        type: "node-end",
        nodeId: node.id,
        status: result.status,
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
        ...(!result.ok ? { error: result.output || "adaptive execution failed" } : {}),
      });
      if (result.ok) {
        // Publish the execution report as a typed value so downstream
        // verifiers can consume it over data edges, mirroring model-map.
        const values = { result: result.output };
        cacheControlValues(run, node.id, values);
        const activeFrame = run.structuredControl?.loopStack.at(-1);
        const loopStack = activeFrame ? structuredLoopStack(run) : undefined;
        for (const [port, value] of Object.entries(values)) {
          const observed = run.record.graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.from === node.id && edge.sourceHandle === port);
          if (!observed) continue;
          emit(run, {
            type: "routing-value",
            nodeId: node.id,
            ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
            port,
            dataType: inferOutputDataType(run.record.graph, node.id, port) as RoutingDataType,
            value,
            ts: Date.now(),
          });
        }
      }
      if (!result.ok) {
        return failover(
          result.status === "limit" ? "limit" : "error",
          result.output ? [result.output] : modelInputs,
        );
      }
      return followSuccess([result.output]);
    }

    case "fanout": {
      emit(run, { type: "node-start", nodeId, ts: Date.now() });
      const started = Date.now();
      const children = edgesFrom(graph, nodeId, "success");
      if (children.length === 0) {
        emit(run, {
          type: "node-end",
          nodeId,
          status: "ok",
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: Date.now() - started,
        });
        return { ok: true, output: inputs.join("\n\n"), mergeHits: [] };
      }
      const runBranch = async (child: GraphEdge): Promise<ChainResult> => {
          const invocationId = `subagent_${crypto.createHash("sha256").update(canonicalJson({
            domain: "spaghedag.subagent-invocation/1",
            taskId: record.id,
            turnId: exactProviderTurnId(run),
            parentNodeId: node.id,
            nodeId: child.to,
            iterationId: run.structuredControl?.loopStack.at(-1)?.iterationId ?? "root",
          })).digest("hex")}`;
          await observeSubagentLifecycle(run, {
            invocationId,
            parentNodeId: node.id,
            nodeId: child.to,
            phase: "start",
          });
          let branchCwd = cwd;
          let workspacePath: string | undefined;
          if (node.config.workspaceIsolation === "git-worktree") {
            const workspace = await createFanoutWorktree({
              cwd,
              runId: record.id,
              fanoutNodeId: node.id,
              branchNodeId: child.to,
            });
            if (workspace.ok) {
              branchCwd = workspace.path;
              workspacePath = workspace.path;
              emit(run, {
                type: "workspace",
                nodeId: node.id,
                branchNodeId: child.to,
                isolation: "git-worktree",
                path: workspace.path,
              });
            } else {
              emit(run, {
                type: "workspace",
                nodeId: node.id,
                branchNodeId: child.to,
                isolation: "git-worktree",
                reason: workspace.reason,
              });
              await observeSubagentLifecycle(run, {
                invocationId,
                parentNodeId: node.id,
                nodeId: child.to,
                phase: "stop",
                status: "error",
              });
              return { ok: false, output: `fanout workspace isolation failed: ${workspace.reason}`, mergeHits: [] };
            }
          }
          let branch: ChainResult;
          try {
            branch = await executeChain(run, child.to, inputs, depth + 1, branchCwd, child);
          } catch (error) {
            await observeSubagentLifecycle(run, {
              invocationId,
              parentNodeId: node.id,
              nodeId: child.to,
              phase: "stop",
              status: "error",
            });
            throw error;
          }
          await observeSubagentLifecycle(run, {
            invocationId,
            parentNodeId: node.id,
            nodeId: child.to,
            phase: "stop",
            status: branch.ok ? "ok" : "error",
          });
          if (workspacePath) {
            const header = `## Branch workspace\n${workspacePath}`;
            if (branch.output) branch.output = `${header}\n\n${branch.output}`;
            branch.mergeHits = branch.mergeHits.map((hit) => ({
              ...hit,
              inputs: hit.inputs.map((input) => `${header}\n\n${input}`),
            }));
          }
          return branch;
      };
      const branches: ChainResult[] = new Array(children.length);
      let nextBranch = 0;
      let failFastTriggered = false;
      const worker = async (): Promise<void> => {
        while (true) {
          if (node.config.fanoutFailurePolicy === "fail_fast" && failFastTriggered) return;
          const index = nextBranch;
          nextBranch += 1;
          if (index >= children.length) return;
          let branch: ChainResult;
          try {
            branch = await runBranch(children[index]!);
          } catch (error) {
            branch = {
              ok: false,
              output: error instanceof Error ? error.message : "fanout branch failed",
              mergeHits: [],
            };
          }
          branches[index] = branch;
          if (!branch.ok) failFastTriggered = true;
        }
      };
      await Promise.all(Array.from(
        { length: Math.min(node.config.maxParallel!, children.length) },
        () => worker(),
      ));
      for (let index = 0; index < children.length; index += 1) {
        if (!branches[index]) {
          branches[index] = { ok: false, output: "fanout branch not started after fail_fast settlement", mergeHits: [] };
        }
      }
      emit(run, {
        type: "node-end",
        nodeId,
        status: branches.every((b) => b.ok) ? "ok" : "error",
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - started,
      });

      const allOk = branches.every((b) => b.ok);
      // Converge only merge nodes proven to belong to this exact Fan-out.
      // A nested Fan-out passes an outer merge hit upward instead of executing
      // the outer convergence once with only its own branch's contribution.
      const mergeGroups = new Map<string, string[]>();
      const escapedMergeHits: ChainResult["mergeHits"] = [];
      const mergeOwnerCache = new Map<string, string | undefined>();
      const ownerFor = (mergeId: string): string | undefined => {
        if (!mergeOwnerCache.has(mergeId)) {
          mergeOwnerCache.set(mergeId, legacyMergeOwnerFanout(graph, mergeId));
        }
        return mergeOwnerCache.get(mergeId);
      };
      const belongsHere = (mergeId: string): boolean => {
        const owner = ownerFor(mergeId);
        // V1 admission proves an owner. Preserve legacy behavior for an older
        // already-running/v2 graph whose shape predates this compiler rule.
        return owner === undefined || owner === node.id;
      };
      for (const b of branches) {
        for (const hit of b.mergeHits) {
          if (!belongsHere(hit.nodeId)) {
            escapedMergeHits.push(hit);
            continue;
          }
          const arr = mergeGroups.get(hit.nodeId) ?? [];
          arr.push(...hit.inputs.filter((s) => s.length > 0));
          mergeGroups.set(hit.nodeId, arr);
        }
      }
      const terminalOutputs: string[] = branches.map((b) => b.output).filter((s) => s);
      let mergeOk = true;
      const executeOwnedMerge = async (hit: ChainResult["mergeHits"][number]): Promise<void> => {
        const res = await executeChain(run, hit.nodeId, hit.inputs, depth + 1, cwd);
        if (!res.ok) mergeOk = false;
        if (res.output) terminalOutputs.push(res.output);
        for (const next of res.mergeHits) {
          if (belongsHere(next.nodeId)) await executeOwnedMerge(next);
          else escapedMergeHits.push(next);
        }
      };
      for (const [mergeId, mergeInputs] of mergeGroups) {
        await executeOwnedMerge({ nodeId: mergeId, inputs: mergeInputs });
      }
      if (!allOk) {
        // A branch failed hard: fanout-level fail edge, if any.
        const failEdge = edgesFrom(graph, nodeId, "fail")[0];
        if (failEdge) {
          emit(run, { type: "failover", fromNodeId: nodeId, toNodeId: failEdge.to, reason: "fail" });
          return executeChain(run, failEdge.to, inputs, depth + 1, cwd, failEdge);
        }
        return { ok: false, output: terminalOutputs.join("\n\n"), mergeHits: [] };
      }
      return { ok: mergeOk, output: terminalOutputs.join("\n\n"), mergeHits: escapedMergeHits };
    }

    case "classify":
    case "model":
    case "review":
    case "rubric-examiner":
    case "synthesis-judge": {
      return executeModelLike(run, node, inputs, depth, cwd, followSuccess, failover);
    }
  }
}

interface AdaptiveStageResult {
  ok: boolean;
  status: NodeEndStatus;
  output: string;
  selected?: RankedModel;
}

function adaptiveSelectionEvent(
  run: ActiveRun,
  node: GraphNode,
  stage: Exclude<AdaptiveStage, "route"> | "profile" | "replan",
  wave: number,
  task: TaskProfile,
  ranked: RankedModel[],
  reason: string,
  parallel = false,
): void {
  const selected = ranked[0];
  const format = (item: RankedModel) => ({
    provider: item.profile.provider,
    model: item.profile.id,
    ...(item.effort ? { effort: item.effort } : {}),
    ...(item.effortReason ? { effortReason: item.effortReason } : {}),
    score: item.score,
    reasons: item.reasons,
  });
  emit(run, {
    type: "adaptive-decision",
    nodeId: node.id,
    stage,
    wave,
    taskKind: task.kind,
    complexity: task.complexity,
    parallel,
    ...(selected ? { selected: format(selected) } : {}),
    alternatives: ranked.slice(1, 4).map(format),
    reason,
  });
}

async function runAdaptiveAgent(
  run: ActiveRun,
  parent: GraphNode,
  selected: RankedModel,
  task: TaskProfile,
  stage: Exclude<AdaptiveStage, "route">,
  wave: number,
  index: number,
  prompt: string,
  cwd: string | undefined,
  browserNeeded: boolean,
  permissionPolicyOverride?: PermissionPolicy,
  routingCandidates: RankedModel[] = [],
  nodeIdOverride?: string,
): Promise<RunResult> {
  const provider = selected.profile.provider;
  const model = selected.profile.id;
  const nodeId = nodeIdOverride ?? `${parent.id}/${stage}-${wave}${index ? `-${index}` : ""}`;
  const started = Date.now();
  const activeFrame = run.structuredControl?.loopStack.at(-1);
  const loopStack = activeFrame ? structuredLoopStack(run) : undefined;
  // Session-key discipline, made intentional (§6c).
  //
  // Synthetic lane ids omit the iteration, so every retry of a loop body used
  // to land on the SAME provider session by accident: attempt 2 inherited
  // attempt 1's conversation, including whatever reasoning made it stall. The
  // key now carries the activation's iteration id, so a FRESH RETRY ATTEMPT
  // GETS A FRESH KEY. Within one attempt — limit continuations and goal
  // continuations below — the key is reused ON PURPOSE: continuing a mission
  // means talking with the same loop, not restarting it.
  const sessionKey = activeFrame
    ? `${run.record.id}:${nodeId}:iteration:${activeFrame.iterationId}`
    : `${run.record.id}:${nodeId}`;
  emit(run, {
    type: "node-start",
    nodeId,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    provider,
    model,
    ...(selected.effort ? { effort: selected.effort } : {}),
    ts: started,
  });
  const timeoutSec = parent.config.timeoutSec ?? loadConfig().defaults.timeoutSec;
  const ns = makeNodeSignal(run.controller.signal, timeoutSec);
  // Graph lanes carry the host goal too. Model-map lanes, adaptive stages, and
  // execute lanes all funnel through here, so binding once at dispatch gives
  // every lane the same preamble chat continuations already receive.
  const dispatchPrompt = goalBoundPrompt(activeHostGoalId(run.record.id), prompt);
  const references = referencesForRecord(run.record);
  const textReferences = buildTextReferenceContext(references);
  let result: RunResult;
  let extensionDelivery: ReturnType<typeof prepareExtensionDispatch> | undefined;
  let extensionHandedOff = false;
  const extensionInvocations = invocationRecordsForNode(run.record, nodeId);
  const mcpDispatch = mcpDispatchForNode(run.record, parent);
  try {
    result = await runScheduled(provider, ns.signal, async () => {
      if (provider === "kimi-api" && (mcpDispatch?.entries.length ?? 0) > 0) {
        throw new Error("mcp_runtime_unsupported: selected adaptive lane uses a legacy provider runtime");
      }
      if (run.record.extensions) {
        extensionDelivery = prepareExtensionDispatch({
          catalog: run.record.extensions,
          invocations: extensionInvocations,
          taskPrompt: dispatchPrompt,
          nodeId,
          provider,
          model,
          ...(selected.effort ? { effort: selected.effort } : {}),
          runtime: provider === "kimi-api" ? "legacy" : "acp",
          implicit: implicitPolicyForNode(run.record, nodeId),
        });
        emit(run, extensionDelivery.event);
      }
      const instructionDispatch = prepareInstructionDispatch({
        resolution: run.record.instructions ?? emptyInstructionResolution(run.record.startedAt),
        taskPrompt: extensionDelivery?.prompt ?? dispatchPrompt,
        nodeId,
        provider,
        model,
      });
      emit(run, instructionDispatch.event);
      if (provider !== "kimi-api") {
        const readOnly = stage === "plan" || stage === "propose" || stage === "judge" || stage === "verify";
        if (extensionDelivery) {
          for (const event of deliveredExtensionInvocationEvents({
            records: extensionInvocations,
            nodeId,
            provider,
            model,
            ...(selected.effort ? { effort: selected.effort } : {}),
            logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
            ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
          })) emit(run, event);
          extensionHandedOff = true;
        }
        return acpRuntime.runTurn({
          key: sessionKey,
          runId: run.record.id,
          turnId: exactProviderTurnId(run),
          nodeId,
          backend: provider as AcpBackendId,
          prompt: providerPromptWithHookContext(run, instructionDispatch.prompt),
          references,
          model,
          effort: selected.effort,
          permissionPolicy: permissionPolicyOverride
            ?? (readOnly ? "deny" : parent.config.permissionPolicy ?? "ask"),
          browserMode: browserNeeded
            ? parent.config.browserMode ?? "headless"
            : "off",
          mcp: mcpDispatch,
          cwd,
          signal: ns.signal,
          emit: (event) => emit(run, event),
        });
      }
      emitReferencePlans(run, nodeId, provider, model, textReferences.plans);
      if (extensionDelivery) {
        for (const event of deliveredExtensionInvocationEvents({
          records: extensionInvocations,
          nodeId,
          provider,
          model,
          ...(selected.effort ? { effort: selected.effort } : {}),
          logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
          ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
        })) emit(run, event);
        extensionHandedOff = true;
      }
      return runProvider({
        provider,
        model,
        prompt: providerPromptWithHookContext(run, textReferences.text
          ? `${instructionDispatch.prompt}\n\n${textReferences.text}`
          : instructionDispatch.prompt),
        effort: selected.effort,
        cwd,
        signal: ns.signal,
        onText: (delta) => emit(run, { type: "text", nodeId, delta }),
      });
    });
  } catch (error) {
    result = {
      status: "error",
      text: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    ns.cleanup();
  }
  if (ns.timedOut() && result.status !== "ok") {
    result = {
      ...result,
      status: "error",
      error: `timeout after ${timeoutSec}s`,
      outcomeCause: "timeout",
    };
  }
  // A mission-sized execute turn often cannot fit one provider turn. When the
  // turn stops at a budget ceiling rather than by finishing, continue the SAME
  // lane session — bounded — instead of settling an incomplete lane. This is
  // the minimal goal-loop pending the mission node primitive.
  let limitContinuations = 0;
  while (
    stage === "execute"
    && provider !== "kimi-api"
    && result.status === "limit"
    && limitContinuations < EXECUTE_LIMIT_CONTINUATIONS
    && !run.controller.signal.aborted
  ) {
    limitContinuations += 1;
    run.record.totalUsage.inputTokens += result.usage.inputTokens;
    run.record.totalUsage.outputTokens += result.usage.outputTokens;
    observeTurnUsage(run, result);
    emit(run, { type: "text", nodeId, delta: `\n[host] Turn stopped at a provider budget ceiling; continuing the same lane session (${limitContinuations}/${EXECUTE_LIMIT_CONTINUATIONS}).\n` });
    const cs = makeNodeSignal(run.controller.signal, timeoutSec);
    let next: RunResult;
    try {
      next = await runScheduled(provider, cs.signal, async () => acpRuntime.runTurn({
        key: sessionKey,
        runId: run.record.id,
        turnId: exactProviderTurnId(run),
        nodeId,
        backend: provider as AcpBackendId,
        prompt: "Continue exactly where you stopped. The mission is not complete until the requested artifacts exist in the workspace; finish the work, then summarize what you produced with exact paths.",
        model,
        effort: selected.effort,
        permissionPolicy: permissionPolicyOverride ?? parent.config.permissionPolicy ?? "ask",
        browserMode: browserNeeded ? parent.config.browserMode ?? "headless" : "off",
        mcp: mcpDispatch,
        cwd,
        signal: cs.signal,
        emit: (event) => emit(run, event),
      }));
    } catch (error) {
      next = {
        status: "error",
        text: "",
        usage: { inputTokens: 0, outputTokens: 0 },
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      cs.cleanup();
    }
    if (cs.timedOut() && next.status !== "ok") {
      next = { ...next, status: "error", error: `timeout after ${timeoutSec}s`, outcomeCause: "timeout" };
    }
    result = { ...next, text: `${result.text}\n${next.text}`.trim() };
  }
  // The goal loop (§6c). A turn ending "ok" means the model finished TALKING,
  // not that the mission finished. When the host's own evidence shows the
  // workspace was never touched and the objective wanted artifacts, continue
  // the SAME session — same key, native resume, exactly like the limit path
  // above — with the examiner's reason and the workspace facts as corrective
  // feedback. Read-only stages are never continued: they have nothing to
  // deliver, and their policy is forced deny at spawn.
  let goalContinuations = 0;
  const goalBudget = stage === "execute" ? executeGoalContinuationBudget(parent) : 0;
  const goalTrail: string[] = [];
  while (
    stage === "execute"
    && provider !== "kimi-api"
    && result.status === "ok"
    && goalContinuations < goalBudget
    && !run.controller.signal.aborted
  ) {
    const directive = goalContinuationDirective(run, cwd);
    if (!directive) break;
    goalContinuations += 1;
    goalTrail.push(`attempt ${goalContinuations}/${goalBudget}: ${directive.reason} (${directive.facts})`);
    run.record.totalUsage.inputTokens += result.usage.inputTokens;
    run.record.totalUsage.outputTokens += result.usage.outputTokens;
    observeTurnUsage(run, result);
    emit(run, {
      type: "text",
      nodeId,
      delta: `\n[host] The mission is not complete: ${directive.reason} Continuing the same lane session (${goalContinuations}/${goalBudget}).\n`,
    });
    const gs = makeNodeSignal(run.controller.signal, timeoutSec);
    let next: RunResult;
    try {
      next = await runScheduled(provider, gs.signal, async () => acpRuntime.runTurn({
        key: sessionKey,
        runId: run.record.id,
        turnId: exactProviderTurnId(run),
        nodeId,
        backend: provider as AcpBackendId,
        prompt: goalContinuationPrompt(directive, goalContinuations, goalBudget),
        model,
        effort: selected.effort,
        permissionPolicy: permissionPolicyOverride ?? parent.config.permissionPolicy ?? "ask",
        browserMode: browserNeeded ? parent.config.browserMode ?? "headless" : "off",
        mcp: mcpDispatch,
        cwd,
        signal: gs.signal,
        emit: (event) => emit(run, event),
      }));
    } catch (error) {
      next = {
        status: "error",
        text: "",
        usage: { inputTokens: 0, outputTokens: 0 },
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      gs.cleanup();
    }
    if (gs.timedOut() && next.status !== "ok") {
      next = { ...next, status: "error", error: `timeout after ${timeoutSec}s`, outcomeCause: "timeout" };
    }
    result = { ...next, text: `${result.text}\n${next.text}`.trim() };
  }
  if (goalContinuations > 0) {
    const stillUndelivered = result.status === "ok"
      && Boolean(goalContinuationDirective(run, cwd));
    const exhausted = stillUndelivered && goalContinuations >= goalBudget;
    if (exhausted) {
      // The trail is host evidence, not prose: it travels in the transcript and
      // in the lane output so the examiner, the operator, and a later reader of
      // the ledger all see the same three refusals.
      const trail = `\n[host] Goal loop exhausted after ${goalContinuations}/${goalBudget} continuations with no artifact evidence.\nAttempt trail:\n${goalTrail.map((entry) => `- ${entry}`).join("\n")}\n`;
      emit(run, { type: "text", nodeId, delta: trail });
      result = { ...result, text: `${result.text}\n${trail}`.trim() };
    }
    run.goalLoop = {
      nodeId,
      attempts: goalContinuations,
      budget: goalBudget,
      exhausted,
      trail: [...goalTrail],
    };
  }
  run.record.totalUsage.inputTokens += result.usage.inputTokens;
  run.record.totalUsage.outputTokens += result.usage.outputTokens;
  observeTurnUsage(run, result);
  if (!extensionHandedOff && extensionInvocations.length > 0 && result.status !== "ok") {
    for (const event of failedExtensionPreparationEvents({
      records: extensionInvocations,
      nodeId,
      provider,
      model,
      ...(selected.effort ? { effort: selected.effort } : {}),
      runtime: provider === "kimi-api" ? "legacy" : "acp",
      error: result.error ?? "Extension delivery did not reach provider dispatch.",
    })) emit(run, event);
  }
  if (extensionDelivery && extensionHandedOff) {
    for (const event of settledExtensionInvocationEvents({
      records: extensionInvocations,
      nodeId,
      provider,
      model,
      ...(selected.effort ? { effort: selected.effort } : {}),
      logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
      ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
      success: result.status === "ok",
      ...(result.error ? { error: result.error } : {}),
    })) emit(run, event);
  }
  const durationMs = Date.now() - started;
  const learningScope = learningScopeFor(run.record, cwd);
  const context = learningWorkContext(run.record, {
    cwd,
    task,
    text: `${prompt}${referenceClassificationText(references)}`,
    stage,
    toolEvidence: toolEvidenceFor(run, nodeId),
  });
  recordModelObservation({
    runId: run.record.id,
    nodeId,
    projectKey: learningScope.projectKey,
    provider,
    model,
    taskKind: task.kind,
    taskCategory: context.taskCategory,
    taskCategories: context.taskCategories,
    projectArea: context.projectArea,
    projectAreaSource: context.projectAreaSource,
    stage,
    ...(selected.effort ? { effort: selected.effort } : {}),
    ...(selected.effortReason ? { effortReason: selected.effortReason } : {}),
    selectionReason: selected.reasons.join("; "),
    selectionScore: selected.score,
    alternatives: routingCandidates
      .filter((item) => item.profile.provider !== provider || item.profile.id !== model)
      .slice(0, 4)
      .map((item) => ({
        provider: item.profile.provider,
        model: item.profile.id,
        ...(item.effort ? { effort: item.effort } : {}),
        score: item.score,
      })),
    status: result.status,
    ...(result.outcomeCause ? { outcomeCause: result.outcomeCause } : {}),
    ...(() => {
      const serverIds = laneMcpServerIds(run.record, parent, provider === "kimi-api" ? "legacy" : "acp");
      return serverIds.length ? { mcpServerIds: serverIds } : {};
    })(),
    durationMs,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    ...(result.error ? { note: result.error } : {}),
  });
  emit(run, {
    type: "node-end",
    nodeId,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    status: result.status,
    usage: result.usage,
    durationMs,
    ...(result.error ? { error: result.error } : {}),
  });
  return result;
}

async function adaptiveStage(
  run: ActiveRun,
  node: GraphNode,
  task: TaskProfile,
  stage: Exclude<AdaptiveStage, "route">,
  wave: number,
  prompt: string,
  cwd: string | undefined,
  excludeProviders: ProviderId[] = [],
  permissionPolicyOverride?: PermissionPolicy,
  lane = 0,
): Promise<AdaptiveStageResult> {
  const failed = new Set<ProviderId>(excludeProviders);
  const learningScope = learningScopeFor(run.record, cwd);
  const routingContext = learningWorkContext(run.record, {
    cwd,
    task,
    text: prompt,
    stage,
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const providers = await getProviderInfo();
    const ranked = rankModels({
      providers,
      schedule: providerScheduler.snapshot(),
      task,
      stage,
      strategy: node.config.strategy,
      excludeProviders: [...failed],
      learned: modelCompetence({
        projectKey: learningScope.projectKey,
        taskKind: task.kind,
        taskCategory: routingContext.taskCategory,
        taskCategories: routingContext.taskCategories,
        projectArea: routingContext.projectArea,
        stage,
      }),
    });
    adaptiveSelectionEvent(
      run,
      node,
      stage,
      wave,
      task,
      ranked,
      attempt === 0
        ? `${ranked[0]?.reasons.join("; ") ?? "no available capability match"}. Re-scored against live provider load.`
        : `Replanned after the previous provider failed or reached a limit.`,
    );
    const selected = ranked[0];
    if (!selected) return { ok: false, status: "error", output: "No configured model is currently available." };
    const result = await runAdaptiveAgent(
      run,
      node,
      selected,
      task,
      stage,
      wave,
      lane ? lane * 10 + attempt : attempt,
      prompt,
      cwd,
      task.needsBrowser,
      permissionPolicyOverride,
      ranked,
    );
    if (result.status === "ok") return { ok: true, status: "ok", output: result.text, selected };
    if (run.controller.signal.aborted) return { ok: false, status: "error", output: result.text };
    failed.add(selected.profile.provider);
    adaptiveSelectionEvent(run, node, "replan", wave, task, [], result.error ?? `${selected.profile.provider} failed`);
  }
  return { ok: false, status: "error", output: "Adaptive stage exhausted its provider alternatives." };
}

async function adaptiveProposals(
  run: ActiveRun,
  node: GraphNode,
  task: TaskProfile,
  wave: number,
  targetStage: "plan" | "execute" | "verify",
  prompt: string,
  cwd: string | undefined,
): Promise<Array<{ output: string; selected: RankedModel }>> {
  const candidateStage = targetStage === "execute" ? "propose" : targetStage;
  const learningScope = learningScopeFor(run.record, cwd);
  const routingContext = learningWorkContext(run.record, {
    cwd,
    task,
    text: prompt,
    stage: targetStage,
  });
  const providers = await getProviderInfo();
  const ranked = rankModels({
    providers,
    schedule: providerScheduler.snapshot(),
    task,
    stage: candidateStage,
    strategy: node.config.strategy,
    learned: modelCompetence({
      projectKey: learningScope.projectKey,
      taskKind: task.kind,
      taskCategory: routingContext.taskCategory,
      taskCategories: routingContext.taskCategories,
      projectArea: routingContext.projectArea,
      stage: targetStage,
    }),
  });
  const desired = Math.max(2, Math.min(4,
    node.type === "model-experiment"
      ? node.config.modelExperiment?.maxCandidates ?? 2
      : node.config.maxParallel ?? 2,
  ));
  const chosen: RankedModel[] = [];
  const providerFamily = (provider: ProviderId): ProviderId => provider === "kimi-api" ? "kimi" : provider;
  for (const candidate of ranked) {
    if (chosen.some((item) => providerFamily(item.profile.provider) === providerFamily(candidate.profile.provider))) continue;
    chosen.push(candidate);
    if (chosen.length >= desired) break;
  }
  adaptiveSelectionEvent(
    run,
    node,
    candidateStage,
    wave,
    task,
    chosen,
    `${chosen.length} independent providers will work the same ${targetStage} problem in read-only mode; their agreements and differences will become judged skill evidence.`,
    true,
  );
  const results = await Promise.all(chosen.map(async (selected, index) => {
    const result = await runAdaptiveAgent(
      run,
      node,
      selected,
      task,
      candidateStage,
      wave,
      index + 1,
      prompt,
      cwd,
      task.needsBrowser,
      undefined,
      chosen,
    );
    return result.status === "ok" ? { output: result.text, selected } : undefined;
  }));
  return results.filter((result): result is { output: string; selected: RankedModel } => Boolean(result));
}

function boundedUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return { text: value, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

interface ModelMapExecution {
  batchId: string;
  outcome: "complete" | "partial" | "failed";
  results: RoutingListValue;
  successfulCount: number;
  failedCount: number;
}

async function executeModelMap(
  run: ActiveRun,
  node: GraphNode,
  cwd: string | undefined,
): Promise<ModelMapExecution> {
  const config = node.config.modelMap;
  if (!config) throw new Error(`${node.label}: model map is not configured`);
  const subject = readDataInput(run, node, "subject", new Set());
  const candidateList = requireTypedList(node, readDataInput(run, node, "candidates", new Set()));
  if (!routingDataTypesCompatible(candidateList.itemType, "model-candidate")) {
    throw new Error(`${node.label}: candidate list does not declare model-candidate items`);
  }
  if (candidateList.items.length === 0) throw new Error(`${node.label}: candidate list is empty`);
  if (candidateList.items.length > config.maxCandidates) {
    throw new Error(`${node.label}: candidate list has ${candidateList.items.length} items, above the visible limit of ${config.maxCandidates}`);
  }
  const candidates = candidateList.items.map((item) => {
    if (typeof item.id !== "string" || !item.id || Buffer.byteLength(item.id) > 512) {
      throw new Error(`${node.label}: candidate list contains an invalid source item identity`);
    }
    const candidate = modelCandidateKey(item.value);
    if (!candidate) throw new Error(`${node.label}: candidate “${item.id}” is not a provider/model value`);
    return { sourceItemId: item.id, ...candidate };
  });
  const candidateKeys = candidates.map((candidate) => `${candidate.provider}/${candidate.model}/${candidate.effort ?? ""}`);
  if (new Set(candidateKeys).size !== candidateKeys.length) throw new Error(`${node.label}: candidate list contains duplicate model lanes`);
  const activeFrame = run.structuredControl?.loopStack.at(-1);
  const loopStack = activeFrame ? structuredLoopStack(run) : undefined;
  const batchDigest = crypto.createHash("sha256")
    .update(run.record.id)
    .update("\0")
    .update(node.id)
    .update("\0")
    .update(activeFrame?.activationId ?? "root")
    .update("\0")
    .update(activeFrame?.iterationId ?? "root")
    .update("\0")
    .update(candidateList.valueId)
    .update("\0")
    .update(JSON.stringify(candidates))
    .digest("hex");
  const batchId = `modelbatch_${batchDigest}`;
  emit(run, {
    type: "model-map-started",
    nodeId: node.id,
    batchId,
    stage: config.stage,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    candidates,
    maxParallel: config.maxParallel,
    ts: Date.now(),
  });

  const task = classifyRunTask(run.record);
  const providers = await getProviderInfo();
  const profiles = new Map(providers.flatMap((provider) => provider.modelProfiles.map((profile) => [`${provider.id}/${profile.id}`, { info: provider, profile }] as const)));
  const results = new Array<RoutingModelResultValue>(candidates.length);
  let cursor = 0;
  const work = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const laneIndex = cursor;
      cursor += 1;
      const candidate = candidates[laneIndex]!;
      const started = Date.now();
      const match = profiles.get(`${candidate.provider}/${candidate.model}`);
      let result: RunResult;
      if (!match?.info.configured) {
        result = { status: "error", text: "", usage: { inputTokens: 0, outputTokens: 0 }, error: `model ${candidate.provider}/${candidate.model} is not configured` };
      } else if (candidate.effort && !match.profile.reasoningLevels.includes(candidate.effort)) {
        result = { status: "error", text: "", usage: { inputTokens: 0, outputTokens: 0 }, error: `reasoning level ${candidate.effort} is not supported by ${candidate.provider}/${candidate.model}` };
      } else {
        const selected: RankedModel = {
          profile: match.profile,
          ...(candidate.effort ? { effort: candidate.effort } : {}),
          score: 0,
          reasons: ["Selected explicitly by the typed candidate list connected to this Model Map node."],
        };
        result = await runAdaptiveAgent(
          run,
          node,
          selected,
          task,
          config.stage,
          0,
          laneIndex + 1,
          config.stage === "execute"
            ? stagePrompt(
              "Execute the accepted plan in the workspace. You are the implementation agent: create and modify the files the plan calls for, install missing tools yourself, and test what you change. This mission is not complete until the requested artifacts exist on disk — report exactly what you produced, with paths.",
              run.record.prompt,
              [boundedExaminerSubject(subject)],
              "You are the single write-enabled execution lane of this iteration. Plans, advice, and research are not acceptable outputs; produced artifacts are.",
            )
            : stagePrompt(
              `Work independently on the supplied subject as read-only ${config.stage} lane ${laneIndex + 1} of ${candidates.length}. Do not edit files. Return concrete reasoning and evidence that a downstream visible Synthesis Judge can compare.`,
              run.record.prompt,
              [boundedExaminerSubject(subject)],
              "You are one explicitly selected lane in a typed model map. Do not coordinate with or assume the output of other lanes.",
            ),
          cwd,
          task.needsBrowser,
          // Read-only stages stay forced-deny. The execute stage must inherit
          // the node policy and task permission mode — the hardcoded deny here
          // was why "execute" lanes researched instead of building.
          config.stage === "execute" ? undefined : "deny",
          [],
          `${node.id}/lane-${batchDigest.slice(0, 12)}-${laneIndex + 1}`,
        );
      }
      const boundedOutput = boundedUtf8(result.text, 128 * 1024);
      const durationMs = Date.now() - started;
      const resultDigest = crypto.createHash("sha256")
        .update(batchId)
        .update("\0")
        .update(candidate.sourceItemId)
        .update("\0")
        .update(result.status)
        .update("\0")
        .update(boundedOutput.text)
        .update("\0")
        .update(result.error ?? "")
        .digest("hex");
      const resultId = `modelresult_${resultDigest}`;
      const safeError = result.error ? boundedUtf8(result.error, 4_000).text : undefined;
      const value: RoutingModelResultValue = {
        protocol: "spaghedag.model-result",
        version: 1,
        resultId,
        batchId,
        sourceItemId: candidate.sourceItemId,
        provider: candidate.provider,
        model: candidate.model,
        ...(candidate.effort ? { effort: candidate.effort } : {}),
        status: result.status,
        output: boundedOutput.text,
        outputTruncated: boundedOutput.truncated,
        usage: result.usage,
        durationMs,
        ...(safeError ? { error: safeError } : {}),
      };
      results[laneIndex] = value;
      emit(run, {
        type: "model-map-result",
        nodeId: node.id,
        batchId,
        resultId,
        sourceItemId: candidate.sourceItemId,
        lane: laneIndex + 1,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        provider: candidate.provider,
        model: candidate.model,
        ...(candidate.effort ? { effort: candidate.effort } : {}),
        status: result.status,
        outputTruncated: boundedOutput.truncated,
        durationMs,
        ...(safeError ? { error: safeError } : {}),
        ts: Date.now(),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.maxParallel, candidates.length) }, () => work()));
  const successfulCount = results.filter((result) => result.status === "ok").length;
  const failedCount = results.length - successfulCount;
  const outcome = successfulCount === results.length ? "complete" : successfulCount > 0 ? "partial" : "failed";
  const resultList: RoutingListValue = {
    protocol: "spaghedag.typed-list",
    version: 1,
    valueId: `data_${crypto.createHash("sha256").update(JSON.stringify(results)).digest("hex")}`,
    parentValueId: candidateList.valueId,
    itemType: "model-result",
    items: results.map((result) => ({ id: result.resultId, label: `${result.provider}/${result.model}`, value: result })),
  };
  const values = { results: resultList, successfulCount, failedCount };
  cacheControlValues(run, node.id, values);
  for (const [port, value] of Object.entries(values)) {
    const observed = run.record.graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.from === node.id && edge.sourceHandle === port);
    if (!observed) continue;
    emit(run, {
      type: "routing-value",
      nodeId: node.id,
      ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
      port,
      dataType: inferOutputDataType(run.record.graph, node.id, port) as RoutingDataType,
      value,
      ts: Date.now(),
    });
  }
  return { batchId, outcome, results: resultList, successfulCount, failedCount };
}

async function executeModelExperiment(
  run: ActiveRun,
  node: GraphNode,
  inputs: string[],
  cwd: string | undefined,
): Promise<AdaptiveStageResult> {
  const task = classifyRunTask(run.record);
  const config = node.config.modelExperiment ?? {};
  const targetStage = config.stage ?? "execute";
  const candidateStage = targetStage === "execute" ? "propose" : targetStage;
  const learningScope = learningScopeFor(run.record, cwd);
  const experimentContext = learningWorkContext(run.record, {
    cwd,
    task,
    text: `${run.record.prompt}\n${inputs.join("\n").slice(0, 12_000)}`,
    stage: targetStage,
  });
  const providers = await getProviderInfo();
  const ranked = rankModels({
    providers,
    schedule: providerScheduler.snapshot(),
    task,
    stage: candidateStage,
    strategy: "balanced",
    learned: modelCompetence({
      projectKey: learningScope.projectKey,
      taskKind: task.kind,
      taskCategory: experimentContext.taskCategory,
      taskCategories: experimentContext.taskCategories,
      projectArea: experimentContext.projectArea,
      stage: targetStage,
    }),
  });
  const recommendation = comparisonRecommendation({
    projectKey: learningScope.projectKey,
    task,
    projectArea: experimentContext.projectArea,
    candidates: ranked,
    stage: targetStage,
    minValue: config.minValue,
    cooldownHours: config.cooldownHours,
  });
  const mode = config.mode ?? "auto";
  const hasRecommendationInput = run.record.graph.edges.some(
    (edge) => edgeChannel(edge) === "data" && edge.to === node.id && edge.targetHandle === "recommendation",
  );
  if (hasRecommendationInput) run.valueCache.clear();
  const graphRecommendation = hasRecommendationInput
    ? Boolean(readDataInput(run, node, "recommendation", new Set()))
    : undefined;
  // A graph recommendation is an additional gate, not permission to bypass
  // the estimator's cost/stakes/cooldown check. Authors can still force a
  // benchmark explicitly with mode="always".
  const shouldRun = shouldRunComparison(mode, graphRecommendation, recommendation);
  const candidateLabels = ranked.slice(0, config.maxCandidates ?? 2).map((item) => `${item.profile.provider}/${item.profile.id}`);
  if (mode === "never" || !shouldRun) {
    emit(run, {
      type: "model-experiment",
      nodeId: node.id,
      action: "skip",
      stage: targetStage,
      value: recommendation.value,
      reason: mode === "never"
        ? "comparison disabled in node configuration"
        : graphRecommendation === false
          ? `graph memory signal declined comparison; ${recommendation.reason}`
          : recommendation.reason,
      candidates: candidateLabels,
      ts: Date.now(),
    });
    return { ok: true, status: "ok", output: "" };
  }
  const proposals = await adaptiveProposals(
    run,
    node,
    task,
    0,
    targetStage,
    stagePrompt(
      targetStage === "plan"
        ? "Produce an independent dependency-aware plan with concrete milestones, risks, and verification gates. Do not edit files."
        : targetStage === "verify"
          ? "Independently audit the task, available workspace evidence, likely defects, and decisive verification checks. Do not edit files."
          : "Produce an independent solution approach with concrete checks, failure modes, and cost-conscious execution guidance. Do not edit files.",
      run.record.prompt,
      inputs,
      `This is a controlled read-only ${targetStage} experiment. Work independently without referring to other candidates.`,
    ),
    cwd,
  );
  if (proposals.length < 2) {
    emit(run, {
      type: "model-experiment",
      nodeId: node.id,
      action: "skip",
      stage: targetStage,
      value: recommendation.value,
      reason: "fewer than two independent proposals completed successfully",
      candidates: proposals.map((item) => `${item.selected.profile.provider}/${item.selected.profile.id}`),
      ts: Date.now(),
    });
    return { ok: true, status: "ok", output: "" };
  }
  const judged = await adaptiveStage(
    run,
    node,
    task,
    "judge",
    0,
    stagePrompt(
      "Evaluate the candidates against correctness, task fit, implementation risk, verification quality, time, and token economy. Explain agreements and differences, synthesize the best brief, then end with exactly one <comparison>{\"winner\":\"provider/model\",\"scores\":[{\"provider\":\"provider\",\"model\":\"model\",\"score\":0.0,\"reason\":\"evidence\"}]}</comparison> record. Score every candidate from 0 to 1.",
      run.record.prompt,
      proposals.map((proposal) => `${proposal.selected.profile.provider}/${proposal.selected.profile.id}\n${proposal.output}`),
      "You are an impartial comparison judge. Do not reward verbosity and do not edit files.",
    ),
    cwd,
    [...new Set(proposals.map((proposal) => proposal.selected.profile.provider))],
  );
  if (!judged.ok) {
    emit(run, {
      type: "model-experiment",
      nodeId: node.id,
      action: "skip",
      stage: targetStage,
      value: recommendation.value,
      reason: "an independent judge was unavailable; optional learning was skipped and core execution will continue",
      candidates: proposals.map((item) => `${item.selected.profile.provider}/${item.selected.profile.id}`),
      ts: Date.now(),
    });
    return { ok: true, status: "ok", output: "" };
  }
  const comparison = recordComparison({
    runId: run.record.id,
    nodeId: node.id,
    projectKey: learningScope.projectKey,
    task,
    context: experimentContext,
    stage: targetStage,
    judgeOutput: judged.output,
    candidates: proposals,
  });
  const entry = comparison.entry;
  emit(run, {
    type: "model-experiment",
    nodeId: node.id,
    action: "run",
    stage: targetStage,
    value: recommendation.value,
    reason: recommendation.reason,
    candidates: proposals.map((item) => `${item.selected.profile.provider}/${item.selected.profile.id}`),
    comparisonEntryId: entry.id,
    ts: Date.now(),
  });
  emit(run, {
    type: "knowledge-written",
    nodeId: node.id,
    entryId: entry.id,
    kind: entry.kind,
    title: entry.title,
    action: comparison.action,
    occurrenceCount: entry.evidence?.occurrences,
    successRate: entry.evidence?.successRate,
    addendumAdded: comparison.addendumAdded,
    ts: Date.now(),
  });
  return judged;
}

async function executeReflection(
  run: ActiveRun,
  node: GraphNode,
  inputs: string[],
  cwd: string | undefined,
): Promise<AdaptiveStageResult> {
  const { projectKey } = learningScopeFor(run.record, cwd);
  const config = node.config.reflection ?? {};
  const due = reflectionDue(projectKey, config.everyObservations ?? 8);
  if ((config.cadence ?? "when-due") === "when-due" && !due.due) {
    emit(run, {
      type: "reflection",
      nodeId: node.id,
      action: "skip",
      observations: due.count,
      entries: 0,
      reason: `waiting for ${Math.max(0, (config.everyObservations ?? 8) - due.count)} more observations`,
      ts: Date.now(),
    });
    return { ok: true, status: "ok", output: "" };
  }
  const task = classifyRunTask(run.record);
  const reflectionContext = learningWorkContext(run.record, {
    cwd,
    task,
    text: run.record.prompt,
    stage: "reflection",
  });
  const recalled = recallForTask({ projectKey, task, projectArea: reflectionContext.projectArea, scope: "both" });
  const evidence = {
    competence: modelCompetence({
      projectKey,
      taskKind: task.kind,
      taskCategory: reflectionContext.taskCategory,
      taskCategories: reflectionContext.taskCategories,
      projectArea: reflectionContext.projectArea,
    }).slice(0, 30),
    memories: recalled.evidence.slice(0, 20).map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      body: entry.body.slice(0, 2_000),
      confidence: entry.confidence,
      evidence: entry.evidence,
      context: entry.context,
      updatedAt: entry.updatedAt,
    })),
  };
  const prompt = [
    "You maintain a conservative, evidence-backed memory for an adaptive multi-model coding harness.",
    "Distinguish observed facts from hypotheses. Identify project conventions, model strengths in specific task/stage contexts, stale beliefs, and experiments worth running. Never recommend permanently removing a model. Prefer a small number of durable insights over generic summaries.",
    `## Current task\n${run.record.prompt}`,
    `## Recent upstream evidence\n${inputs.join("\n\n---\n\n").slice(0, 20_000) || "No upstream text."}`,
    `## Durable evidence\n${JSON.stringify(evidence).slice(0, 40_000)}`,
    `End with exactly one <memories>{"entries":[{"title":"short title","body":"evidence and applicability","kind":"project-note|model-insight|decision|lesson|reflection","tags":["tag"],"confidence":0.0}]}</memories> object. Return at most ${Math.max(1, Math.min(8, config.maxEntries ?? 4))} entries.`,
  ].join("\n\n");
  let result: AdaptiveStageResult;
  if (config.provider && config.model) {
    const providers = await getProviderInfo();
    const profile = providers
      .find((provider) => provider.id === config.provider)
      ?.modelProfiles.find((candidate) => candidate.id === config.model);
    if (!profile) return { ok: false, status: "error", output: "Configured reflection model is unavailable." };
    const selected: RankedModel = {
      profile,
      effort: config.effort ?? profile.defaultEffort,
      score: 0,
      reasons: ["explicit reflection model"],
    };
    const response = await runAdaptiveAgent(run, node, selected, task, "judge", 0, 0, prompt, cwd, false, "deny");
    result = { ok: response.status === "ok", status: response.status, output: response.text, selected };
  } else {
    result = await adaptiveStage(run, node, task, "judge", 0, prompt, cwd, [], "deny");
  }
  if (!result.ok) return result;
  let memories = parseReflectionEntries(result.output).slice(0, Math.max(1, Math.min(8, config.maxEntries ?? 4)));
  if (memories.length === 0) {
    memories = [{
      title: `Reflection · ${new Date().toISOString().slice(0, 10)}`,
      body: result.output,
      kind: "reflection",
      tags: [task.kind, "unstructured"],
      confidence: 0.4,
    }];
  }
  for (const memory of memories) {
    const context = learningWorkContext(run.record, {
      cwd,
      task,
      text: `${run.record.prompt}\n${memory.title}\n${memory.body}`,
      stage: "reflection",
    });
    const consolidated = consolidateKnowledgeEntry({
      scope: "project",
      projectKey,
      ...memory,
      tags: [...memory.tags, task.kind, task.primaryCategory, context.projectArea],
      context,
      outcome: "neutral",
      sourceRunId: run.record.id,
      sourceNodeId: node.id,
    });
    const entry = consolidated.entry;
    emit(run, {
      type: "knowledge-written",
      nodeId: node.id,
      entryId: entry.id,
      kind: entry.kind,
      title: entry.title,
      action: consolidated.action,
      occurrenceCount: entry.evidence?.occurrences,
      successRate: entry.evidence?.successRate,
      addendumAdded: consolidated.addendumAdded,
      ts: Date.now(),
    });
  }
  emit(run, {
    type: "reflection",
    nodeId: node.id,
    action: "run",
    observations: due.count,
    entries: memories.length,
    reason: "new execution and comparison evidence reached the configured reflection cadence",
    ts: Date.now(),
  });
  return result;
}

function stagePrompt(title: string, task: string, guidance: string[], instruction: string): string {
  return [
    instruction,
    `## Original task\n${task}`,
    ...guidance.filter(Boolean).map((item, index) => `## Guidance ${index + 1}\n${item}`),
    `## Stage\n${title}`,
  ].join("\n\n");
}

async function executeSubtaskPlan(
  run: ActiveRun,
  node: GraphNode,
  parentTask: TaskProfile,
  subtasks: AdaptiveSubtask[],
  guidance: string[],
  cwd: string | undefined,
): Promise<AdaptiveStageResult> {
  const pending = new Map(subtasks.map((subtask) => [subtask.id, subtask]));
  const completed = new Set<string>();
  const outputs: Array<{ subtask: AdaptiveSubtask; output: string; selected?: RankedModel }> = [];
  let wave = 0;
  const maxParallel = Math.max(1, Math.min(4, node.config.maxParallel ?? 2));
  while (pending.size > 0) {
    const ready = [...pending.values()]
      .filter((subtask) => subtask.dependsOn.every((dependency) => completed.has(dependency)))
      .sort((a, b) => a.complexity - b.complexity || a.id.localeCompare(b.id));
    if (ready.length === 0) {
      return {
        ok: false,
        status: "error",
        output: `Adaptive plan has an unresolved dependency cycle: ${[...pending.keys()].join(", ")}`,
      };
    }
    wave += 1;
    const first = ready[0]!;
    const batch = first.readOnly
      ? ready.filter((subtask) => subtask.readOnly && subtask.complexity === first.complexity).slice(0, maxParallel)
      : [first];
    adaptiveSelectionEvent(
      run,
      node,
      "profile",
      wave,
      profileForSubtask(first, parentTask),
      [],
      `Ready tasks are ordered by dependency and complexity. Wave ${wave}: ${batch.map((subtask) => `${subtask.title} (${subtask.complexity}/5)`).join(", ")}${batch.length > 1 ? " in parallel (read-only)" : ""}.`,
      batch.length > 1,
    );
    const results = await Promise.all(batch.map(async (subtask, index) => {
      const upstream = outputs
        .filter((item) => subtask.dependsOn.includes(item.subtask.id))
        .map((item) => `${item.subtask.title}:\n${item.output}`);
      const result = await adaptiveStage(
        run,
        node,
        profileForSubtask(subtask, parentTask),
        "execute",
        wave,
        stagePrompt(
          `${subtask.title}\n${subtask.goal}\nComplete only this subtask and report evidence for it.`,
          run.record.prompt,
          [...guidance, ...upstream],
          subtask.readOnly
            ? "You are a read-only task worker. Inspect and reason, but do not modify the workspace."
            : "You are an implementation worker. Modify the workspace only as required by this subtask and run relevant checks.",
        ),
        cwd,
        [],
        subtask.readOnly ? "deny" : undefined,
        index + 1,
      );
      return { subtask, result };
    }));
    const failed = results.find((item) => !item.result.ok);
    if (failed) return failed.result;
    for (const item of results) {
      pending.delete(item.subtask.id);
      completed.add(item.subtask.id);
      outputs.push({
        subtask: item.subtask,
        output: item.result.output,
        selected: item.result.selected,
      });
    }
  }
  return {
    ok: true,
    status: "ok",
    output: outputs.map((item) => `## ${item.subtask.title}\n${item.output}`).join("\n\n"),
    selected: outputs.at(-1)?.selected,
  };
}

async function executeAdaptive(
  run: ActiveRun,
  node: GraphNode,
  inputs: string[],
  cwd: string | undefined,
): Promise<AdaptiveStageResult> {
  const task = classifyRunTask(run.record);
  adaptiveSelectionEvent(
    run,
    node,
    "profile",
    0,
    task,
    [],
    `${task.signals.join(", ") || "general task"}; ${task.longHorizon ? "long-horizon" : "bounded"}; ${task.parallelBeneficial ? "independent proposals are useful" : "single execution lane is sufficient"}.`,
  );
  const guidance = [...inputs];
  let plannerProvider: ProviderId | undefined;
  let plannedSubtasks: AdaptiveSubtask[] = [];
  if (task.longHorizon || task.complexity >= 4) {
    const planned = await adaptiveStage(
      run,
      node,
      task,
      "plan",
      0,
      stagePrompt(
        "Create an ordered, dependency-aware plan. Separate simple prerequisite work from deep work, identify checks after each wave, and keep expensive reasoning focused on decisions that need it. End with exactly one machine-readable manifest using <adaptive-plan>{\"subtasks\":[{\"id\":\"short-id\",\"title\":\"Short title\",\"goal\":\"Concrete outcome\",\"kind\":\"simple|text-code|architecture|review|research|multimodal|general\",\"complexity\":1,\"dependsOn\":[],\"readOnly\":true,\"needsBrowser\":false,\"needsVision\":false}]}</adaptive-plan>. Mark readOnly true only when the task cannot modify the workspace.",
        run.record.prompt,
        guidance,
        "You are the long-horizon planner. Do not edit files or execute the task.",
      ),
      cwd,
    );
    if (!planned.ok) return planned;
    guidance.push(planned.output);
    plannerProvider = planned.selected?.profile.provider;
    plannedSubtasks = parseAdaptivePlan(planned.output);
    if (plannedSubtasks.length > 0) {
      adaptiveSelectionEvent(
        run,
        node,
        "profile",
        0,
        task,
        [],
        `Planner produced ${plannedSubtasks.length} executable subtasks. Dependencies and lower-complexity ready work will be scheduled before deeper work.`,
      );
    }
  }

  // Parallel subtask capacity and model comparison are separate policy
  // choices. A graph may run an explicit upstream experiment and keep
  // parallel read-only subtask scheduling without paying for the same
  // comparison twice.
  if (
    (node.config.maxParallel ?? 2) > 1 &&
    node.config.modelExperiment?.mode !== "never"
  ) {
    const experiment = await executeModelExperiment(run, node, guidance, cwd);
    if (!experiment.ok) return experiment;
    if (experiment.output) guidance.push(experiment.output);
  }

  const maxWaves = Math.max(1, Math.min(5, node.config.maxWaves ?? 2));
  let finalOutput = "";
  let previousExecutor: ProviderId | undefined;
  if (plannedSubtasks.length > 0) {
    const executedPlan = await executeSubtaskPlan(
      run,
      node,
      task,
      plannedSubtasks,
      guidance,
      cwd,
    );
    if (!executedPlan.ok) return executedPlan;
    finalOutput = executedPlan.output;
    previousExecutor = executedPlan.selected?.profile.provider;
  }
  for (let wave = 1; wave <= maxWaves; wave += 1) {
    if (plannedSubtasks.length === 0 || wave > 1) {
      const executed = await adaptiveStage(
        run,
        node,
        task,
        "execute",
        wave,
        stagePrompt(
          wave === 1
            ? "Execute the task in the workspace. Handle simple prerequisites first, then deeper work. Test what you change and report concrete evidence."
            : "Revise the implementation using the independent verification feedback. Reinspect current workspace state, make the necessary fixes, and rerun relevant checks.",
          run.record.prompt,
          guidance,
          "You are the implementation agent. You may use workspace and browser tools as needed.",
        ),
        cwd,
      );
      if (!executed.ok) return executed;
      finalOutput = executed.output;
      previousExecutor = executed.selected?.profile.provider;
    }
    const needsReview = node.config.independentReview !== false && (task.complexity >= 3 || task.highRisk || task.longHorizon);
    if (!needsReview) break;
    const verified = await adaptiveStage(
      run,
      node,
      task,
      "verify",
      wave,
      stagePrompt(
        "Inspect the actual workspace and the implementation evidence. The first line must be exactly VERDICT: COMPLETE or VERDICT: REVISE. Then list concrete evidence and any remaining defects.",
        run.record.prompt,
        [finalOutput],
        "You are an independent verifier, not the implementer. Read and test as needed; do not edit files.",
      ),
      cwd,
      [...new Set([...(previousExecutor ? [previousExecutor] : []), ...(plannerProvider ? [plannerProvider] : [])])],
    );
    if (!verified.ok) return verified;
    if (/^\s*VERDICT:\s*COMPLETE\b/im.test(verified.output)) {
      finalOutput = `${finalOutput}\n\n## Independent verification\n${verified.output}`;
      break;
    }
    if (wave === maxWaves) {
      finalOutput = `${finalOutput}\n\n## Independent verification (revision limit reached)\n${verified.output}`;
      break;
    }
    guidance.push(`Independent verification after wave ${wave}:\n${verified.output}`);
    adaptiveSelectionEvent(run, node, "replan", wave, task, [], "Verifier requested another execution wave; all model choices will be re-scored against current availability.");
  }
  return { ok: true, status: "ok", output: finalOutput };
}

export function parseRubricExaminerResponse(options: {
  nodeId: string;
  response: string;
  passThreshold: number;
  evidence: RoutingEvidenceRef[];
  activationId?: string;
  iterationId?: string;
}): { ok: true; assessment: RoutingAssessmentValue } | { ok: false; reason: string } {
  const matched = options.response.trim().match(/^<assessment>\s*([\s\S]*?)\s*<\/assessment>$/);
  if (!matched?.[1]) return { ok: false, reason: "The examiner did not return exactly one <assessment> JSON envelope." };
  let parsed: unknown;
  try { parsed = JSON.parse(matched[1]); }
  catch { return { ok: false, reason: "The examiner assessment envelope did not contain valid JSON." }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "The examiner assessment must be a JSON object." };
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !["verdict", "score", "reason", "evidenceIds", "objective", "completion"].includes(key))) {
    return { ok: false, reason: "The examiner assessment contains unsupported fields." };
  }
  if (record.objective !== undefined && record.objective !== "artifact" && record.objective !== "informational") {
    return { ok: false, reason: "The examiner objective must be artifact or informational." };
  }
  if (record.completion !== undefined && record.completion !== "delivered" && record.completion !== "advisory") {
    return { ok: false, reason: "The examiner completion must be delivered or advisory." };
  }
  if (!(record.verdict === "pass" || record.verdict === "fail" || record.verdict === "unknown")) {
    return { ok: false, reason: "The examiner verdict must be pass, fail, or unknown." };
  }
  if (typeof record.reason !== "string" || !record.reason.trim() || Buffer.byteLength(record.reason) > 4_000) {
    return { ok: false, reason: "The examiner reason must be a non-empty string of at most 4,000 characters." };
  }
  if (!Array.isArray(record.evidenceIds) || record.evidenceIds.length > 256
    || !record.evidenceIds.every((id) => typeof id === "string")
    || new Set(record.evidenceIds).size !== record.evidenceIds.length) {
    return { ok: false, reason: "The examiner evidenceIds must be a bounded unique string array." };
  }
  const available = new Map(options.evidence.map((item) => [item.evidenceId, item]));
  const selectedEvidence: RoutingEvidenceRef[] = [];
  for (const id of record.evidenceIds as string[]) {
    const evidence = available.get(id);
    if (!evidence) return { ok: false, reason: `The examiner cited evidence “${id}” that was not supplied to this activation.` };
    selectedEvidence.push(evidence);
  }
  let score: number | undefined;
  if (record.score !== undefined) {
    if (typeof record.score !== "number" || !Number.isFinite(record.score) || record.score < 0 || record.score > 1) {
      return { ok: false, reason: "The examiner score must be between 0 and 1." };
    }
    score = record.score;
  }
  if (record.verdict !== "unknown") {
    if (score === undefined) return { ok: false, reason: "A pass or fail examiner verdict requires a normalized score." };
    const hostVerdict = score >= options.passThreshold ? "pass" : "fail";
    if (record.verdict !== hostVerdict) {
      return { ok: false, reason: `The examiner verdict contradicts the configured ${options.passThreshold} threshold.` };
    }
  }
  const digest = crypto.createHash("sha256")
    .update(options.nodeId)
    .update("\0")
    .update(options.activationId ?? "root")
    .update("\0")
    .update(options.iterationId ?? "root")
    .update("\0")
    .update(matched[1])
    .digest("hex");
  return {
    ok: true,
    assessment: {
      protocol: "spaghedag.assessment",
      version: 1,
      assessmentId: `assessment_${digest}`,
      verdict: record.verdict,
      ...(score !== undefined ? { score } : {}),
      ...(record.objective !== undefined ? { objective: record.objective as "artifact" | "informational" } : {}),
      ...(record.completion !== undefined ? { completion: record.completion as "delivered" | "advisory" } : {}),
      reason: record.reason.trim(),
      evidence: selectedEvidence,
    },
  };
}

function boundedExaminerSubject(value: unknown): string {
  let encoded: string;
  if (typeof value === "string") encoded = value;
  else {
    try { encoded = JSON.stringify(value, null, 2) ?? String(value); }
    catch { encoded = String(value); }
  }
  const bytes = Buffer.from(encoded);
  if (bytes.byteLength <= 128 * 1024) return encoded;
  return `${bytes.subarray(0, 128 * 1024).toString("utf8")}\n[subject truncated at 128 KiB]`;
}

/**
 * A connected context edge is authoritative for model input. Legacy graphs
 * without one retain their inherited control payload, while new visual
 * programs can show the exact value a model consumes on the canvas.
 */
function visibleModelInputs(run: ActiveRun, node: GraphNode, inherited: string[]): string[] {
  const context = readOptionalDataInput(run, node, "context", new Set());
  return context.connected ? [boundedExaminerSubject(context.value)] : inherited;
}

/**
 * What the referee is judging, not just what it was handed. Both judges used
 * to grade "responsiveness to the selected work item" without ever being told
 * the task or the work item — this supplies both, bounded, in one shape.
 */
function refereeContextSections(run: ActiveRun): string[] {
  const sections: string[] = [];
  const task = boundedUtf8(run.record.prompt ?? "", 8 * 1024);
  if (task.text.trim()) {
    sections.push("", "## Original task", task.truncated ? `${task.text}\n[task truncated]` : task.text);
  }
  const item = boundedUtf8(run.currentWorkItem ?? "", 8 * 1024);
  if (item.text.trim()) {
    sections.push("", "## Selected work item", item.truncated ? `${item.text}\n[work item truncated]` : item.text);
  }
  return sections;
}

function examinerPrompt(options: {
  rubric: string;
  passThreshold: number;
  subject: unknown;
  evidence: RoutingEvidenceRef[];
  context?: string[];
}): string {
  return [
    "You are a bounded rubric examiner inside a typed orchestration program.",
    "Evaluate only the supplied subject, rubric, and evidence. Do not edit files or invent evidence.",
    `A score greater than or equal to ${options.passThreshold} is pass; a lower score is fail. Use unknown when the supplied material cannot support a verdict.`,
    "Return exactly one envelope and no other text:",
    '<assessment>{"verdict":"pass|fail|unknown","score":0.0,"reason":"concise reason","evidenceIds":["supplied-id"],"objective":"artifact|informational","completion":"delivered|advisory"}</assessment>',
    "For unknown, score may be omitted. Evidence IDs must be selected only from the supplied list.",
    'When the rubric concerns delivery, also report "objective" and "completion": completion is "delivered" only when the subject shows concrete evidence the requested artifacts were actually produced; plans, advice, or intentions are "advisory". Omit both fields when the rubric does not concern delivery.',
    ...(options.context ?? []),
    "",
    "## Rubric",
    options.rubric,
    "",
    "## Subject",
    boundedExaminerSubject(options.subject),
    "",
    "## Evidence",
    JSON.stringify(options.evidence.map((item) => ({
      evidenceId: item.evidenceId,
      kind: item.kind,
      summary: item.summary,
      ...(item.eventSeq !== undefined ? { eventSeq: item.eventSeq } : {}),
      ...(item.artifactId ? { artifactId: item.artifactId } : {}),
    }))),
  ].join("\n");
}

interface PreparedExaminer {
  subject: unknown;
  evidence: RoutingEvidenceRef[];
  modelFit?: RoutingModelFitSnapshot;
  provider: ProviderId;
  model: string;
  effort?: string;
  prompt: string;
  selectionScore?: number;
  selectionReasons: string[];
  alternatives: Array<{ provider: ProviderId; model: string; effort?: string; score: number; qualified: boolean; reason: string }>;
  costBasis: "unavailable" | "time-token-proxy";
  costComparable: boolean;
}

function modelCandidateKey(value: unknown): { provider: ProviderId; model: string; effort?: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.provider !== "string" || !(["claude", "codex", "kimi", "kimi-api", "glm"] as const).includes(candidate.provider as ProviderId)
    || typeof candidate.model !== "string" || !candidate.model || Buffer.byteLength(candidate.model) > 256
    || (candidate.effort !== undefined && (typeof candidate.effort !== "string" || !candidate.effort || Buffer.byteLength(candidate.effort) > 80))) return undefined;
  return {
    provider: candidate.provider as ProviderId,
    model: candidate.model,
    ...(typeof candidate.effort === "string" && candidate.effort ? { effort: candidate.effort } : {}),
  };
}

async function prepareRubricExaminer(run: ActiveRun, node: GraphNode): Promise<PreparedExaminer> {
  const config = node.config.rubricExaminer;
  if (!config) throw new Error(`${node.label}: rubric examiner is not configured`);
  const subject = readDataInput(run, node, "subject", new Set());
  const evidence = evidenceFromOptionalInput(node, readOptionalDataInput(run, node, "evidence", new Set()));
  const modelFitInput = readOptionalDataInput(run, node, "modelFit", new Set());
  let modelFit: RoutingModelFitSnapshot | undefined;
  if (modelFitInput.connected) {
    if (!isRoutingModelFitSnapshot(modelFitInput.value)) throw new Error(`${node.label}: model fit input is not a supported frozen snapshot`);
    modelFit = modelFitInput.value;
    if (modelFit.stage !== config.stage) throw new Error(`${node.label}: frozen model-fit stage ${modelFit.stage} does not match examiner stage ${config.stage}`);
  }
  const candidatesInput = readOptionalDataInput(run, node, "candidates", new Set());
  const candidateFilter = new Set<string>();
  if (candidatesInput.connected) {
    const list = requireTypedList(node, candidatesInput.value);
    for (const item of list.items) {
      const candidate = modelCandidateKey(item.value);
      if (!candidate) throw new Error(`${node.label}: candidate list contains an invalid model candidate`);
      candidateFilter.add(`${candidate.provider}/${candidate.model}`);
    }
    if (candidateFilter.size === 0) throw new Error(`${node.label}: connected candidate list is empty`);
  }
  const fixed = config.selection === "fixed";
  if (fixed) {
    if (!node.config.provider || !node.config.model) throw new Error(`${node.label}: fixed examination requires provider and model`);
    return {
      subject,
      evidence,
      ...(modelFit ? { modelFit } : {}),
      provider: node.config.provider,
      model: node.config.model,
      ...(node.config.effort ? { effort: node.config.effort } : {}),
      prompt: examinerPrompt({ rubric: config.rubric, passThreshold: config.passThreshold, subject, evidence, context: refereeContextSections(run) }),
      selectionReasons: ["Provider, model, and reasoning level are fixed visibly on this examiner node."],
      alternatives: [],
      costBasis: modelFit?.costBasis ?? "unavailable",
      costComparable: false,
    };
  }
  if (!modelFit) throw new Error(`${node.label}: least-cost-qualified examination requires an explicit model-fit input`);
  const task = classifyRunTask(run.record);
  const providers = await getProviderInfo();
  const ranked = rankModels({
    providers,
    schedule: providerScheduler.snapshot(),
    task,
    stage: config.stage,
    strategy: "balanced",
    // Selection consumes the exact connected snapshot. Live provider health is
    // sampled now, but durable competence is never re-queried behind the edge.
    learned: modelFit.candidates.map((candidate) => ({
      provider: candidate.provider,
      model: candidate.model,
      taskKind: modelFit.taskKind,
      taskCategory: modelFit.taskCategory,
      projectArea: modelFit.projectArea,
      stage: modelFit.stage,
      effort: candidate.effort ?? "default",
      samples: candidate.projectSamples + candidate.crossProjectSamples,
      exactSamples: candidate.exactSamples,
      successes: candidate.successRate === undefined ? 0 : Math.round(candidate.successRate * candidate.effectiveSamples),
      failures: candidate.successRate === undefined ? 0 : Math.max(0, Math.round((1 - candidate.successRate) * candidate.effectiveSamples)),
      projectSamples: candidate.projectSamples,
      crossProjectSamples: candidate.crossProjectSamples,
      effectiveSamples: candidate.effectiveSamples,
      judgedSamples: candidate.judgedSamples,
      comparisons: 0,
      successRate: candidate.successRate ?? 0.5,
      successLow: candidate.successLow ?? 0,
      successHigh: candidate.successHigh ?? 1,
      quality: candidate.quality ?? 0.65,
      confidence: candidate.confidence,
      adjustment: candidate.adjustment,
      averageDurationMs: candidate.averageDurationMs ?? 0,
      averageTokens: candidate.averageTokens ?? 0,
    })),
  });
  const allowedProviders = config.allowedProviders ? new Set(config.allowedProviders) : undefined;
  const allowedModels = config.allowedModels ? new Set(config.allowedModels) : undefined;
  const fitByKey = new Map(modelFit.candidates.map((candidate) => [`${candidate.provider}/${candidate.model}`, candidate]));
  const filtered = ranked.filter((candidate) => {
    const key = `${candidate.profile.provider}/${candidate.profile.id}`;
    return (!allowedProviders || allowedProviders.has(candidate.profile.provider))
      && (!allowedModels || allowedModels.has(candidate.profile.id) || allowedModels.has(key))
      && (candidateFilter.size === 0 || candidateFilter.has(key));
  }).slice(0, config.maxCandidates ?? 12);
  if (filtered.length === 0) throw new Error(`${node.label}: no configured and available model satisfies the visible allowlist and modality requirements`);
  const capabilityFloor = filtered[0]!.score - 12;
  const qualified = filtered.filter((candidate) => {
    if (candidate.score < capabilityFloor) return false;
    const fit = fitByKey.get(`${candidate.profile.provider}/${candidate.profile.id}`);
    if ((config.minConfidence ?? 0) > (fit?.confidence ?? 0)) return false;
    if ((config.minSuccessLow ?? 0) > (fit?.successLow ?? 0)) return false;
    return true;
  });
  if (qualified.length === 0) throw new Error(`${node.label}: no candidate satisfies the configured effectiveness and uncertainty thresholds`);
  const costProxy = (candidate: RankedModel): number | undefined => {
    const fit = fitByKey.get(`${candidate.profile.provider}/${candidate.profile.id}`);
    if (!fit?.known || !(fit.averageDurationMs && fit.averageDurationMs > 0) || !(fit.averageTokens && fit.averageTokens > 0)) return undefined;
    return Math.log1p(fit.averageTokens) + Math.log1p(fit.averageDurationMs / 1_000);
  };
  const comparable = modelFit.costBasis === "time-token-proxy" && qualified.every((candidate) => costProxy(candidate) !== undefined);
  const selected = comparable
    ? [...qualified].sort((left, right) => costProxy(left)! - costProxy(right)! || right.score - left.score)[0]!
    : qualified[0]!;
  const alternatives = filtered.map((candidate) => {
    const key = `${candidate.profile.provider}/${candidate.profile.id}`;
    const fit = fitByKey.get(key);
    const isQualified = qualified.includes(candidate);
    const reason = !isQualified
      ? candidate.score < capabilityFloor
        ? "declared capability score is outside the qualified band"
        : (fit?.confidence ?? 0) < (config.minConfidence ?? 0)
          ? `confidence ${(fit?.confidence ?? 0).toFixed(2)} is below ${config.minConfidence}`
          : `outcome lower bound ${(fit?.successLow ?? 0).toFixed(2)} is below ${config.minSuccessLow}`
      : comparable
        ? `qualified; observed time/token proxy ${costProxy(candidate)!.toFixed(2)}`
        : "qualified; monetary and comparable operational cost are unavailable, so capability/fit rank decides";
    return {
      provider: candidate.profile.provider,
      model: candidate.profile.id,
      ...(candidate.effort ? { effort: candidate.effort } : {}),
      score: candidate.score,
      qualified: isQualified,
      reason,
    };
  });
  return {
    subject,
    evidence,
    modelFit,
    provider: selected.profile.provider,
    model: selected.profile.id,
    ...(selected.effort ? { effort: selected.effort } : {}),
    prompt: examinerPrompt({ rubric: config.rubric, passThreshold: config.passThreshold, subject, evidence, context: refereeContextSections(run) }),
    selectionScore: selected.score,
    selectionReasons: [
      ...selected.reasons,
      comparable
        ? "Selected the lowest observed time/token proxy among candidates that met the visible qualification band."
        : "Comparable cost evidence was unavailable; selected the highest-ranked qualified model without treating unknown cost as zero.",
    ],
    alternatives,
    costBasis: comparable ? "time-token-proxy" : "unavailable",
    costComparable: comparable,
  };
}

/**
 * Objective-completion dimension appended to every synthesis-judge rubric.
 * It is part of the effective rubric text, so it participates in
 * rubricSha256: v1 runs keep their frozen v1 digests.
 */
export const SYNTHESIS_OBJECTIVE_RUBRIC = [
  "## Objective completion",
  "Also judge what the task actually delivered, independent of synthesis prose quality:",
  '- "objective":"artifact" when the task prompt asks for files, code, documents, screenshots, or other produced artifacts; "informational" when a written answer or analysis is itself the deliverable.',
  '- "completion":"delivered" only when the requested deliverables verifiably exist in the run evidence; "advisory" when the output is a plan, audit, or recommendation about doing the work.',
  '- "operatorDecisions": ONLY decisions that block the work because they need authority or knowledge the operator alone holds — credentials or accounts, spending real money, irreversible or externally visible actions (publishing, sending, deleting shared state), or conflicts the task owner must arbitrate. Each is {"id":"stable-slug","title":"short imperative title","detail":"one-paragraph description","blocking":true}. Preferences, style choices, and technical selections are NOT operator decisions: resolve them with a sensible default inside the work and record the assumption in the text. Use [] when nothing truly blocks.',
  "A high-quality synthesis of an undelivered objective is still advisory.",
].join("\n");

export function effectiveSynthesisRubric(rubric: string): string {
  return `${rubric}\n\n${SYNTHESIS_OBJECTIVE_RUBRIC}`;
}

function synthesisPrompt(options: {
  instruction: string;
  rubric: string;
  passThreshold: number;
  results: RoutingModelResultValue[];
  context?: string[];
}): string {
  return [
    "You are a bounded synthesis judge inside a typed model-orchestration program.",
    "Compare only the supplied immutable model results. Do not edit files, call tools, or invent sources.",
    options.instruction,
    `A score greater than or equal to ${options.passThreshold} is pass; a lower score is fail. Use unknown when the supplied results cannot support a synthesis.`,
    "Return exactly one envelope and no other text:",
    '<synthesis>{"text":"a new integrated result","verdict":"pass|fail|unknown","score":0.0,"reason":"concise judgment","objective":"artifact|informational","completion":"delivered|advisory","operatorDecisions":[{"id":"stable-slug","title":"short imperative title","detail":"what the operator must decide","blocking":true}],"workItems":["a concrete next work item"],"sourceResultIds":["modelresult_..."],"contributions":[{"resultId":"modelresult_...","summary":"what this source contributed"}]}</synthesis>',
    'Optional "workItems": when this task decomposes into separate pieces of work the flow should perform itself, list them as concrete, independently actionable items (at most 16, each at most 2,000 characters). They are appended to the visible work queue and worked in order. Omit the field entirely when the task is already one item; never restate the current item.',
    "Every sourceResultId and contribution resultId must come from the supplied list. Include one contribution for every selected source. For unknown, score may be omitted.",
    "objective, completion, and operatorDecisions are required fields; use an empty operatorDecisions array when the output defers nothing.",
    ...(options.context ?? []),
    "",
    "## Rubric",
    options.rubric,
    "",
    "## Typed model results",
    JSON.stringify(options.results.map((result) => ({
      resultId: result.resultId,
      sourceItemId: result.sourceItemId,
      provider: result.provider,
      model: result.model,
      ...(result.effort ? { effort: result.effort } : {}),
      status: result.status,
      output: boundedUtf8(result.output, 32 * 1024).text,
      outputTruncated: result.outputTruncated || Buffer.byteLength(result.output) > 32 * 1024,
      ...(result.error ? { error: result.error } : {}),
    }))),
  ].join("\n");
}

interface PreparedSynthesisJudge {
  examiner: PreparedExaminer;
  results: RoutingModelResultValue[];
}

async function prepareSynthesisJudge(run: ActiveRun, node: GraphNode): Promise<PreparedSynthesisJudge> {
  const config = node.config.synthesisJudge;
  if (!config) throw new Error(`${node.label}: synthesis judge is not configured`);
  const proxy: GraphNode = {
    ...node,
    type: "rubric-examiner",
    config: {
      ...node.config,
      rubricExaminer: {
        selection: config.selection,
        stage: "judge",
        rubric: effectiveSynthesisRubric(config.rubric),
        passThreshold: config.passThreshold,
        unknownPolicy: config.unknownPolicy,
        ...(config.minConfidence !== undefined ? { minConfidence: config.minConfidence } : {}),
        ...(config.minSuccessLow !== undefined ? { minSuccessLow: config.minSuccessLow } : {}),
        ...(config.maxCandidates !== undefined ? { maxCandidates: config.maxCandidates } : {}),
        ...(config.allowedProviders ? { allowedProviders: config.allowedProviders } : {}),
        ...(config.allowedModels ? { allowedModels: config.allowedModels } : {}),
      },
    },
  };
  const examiner = await prepareRubricExaminer(run, proxy);
  const list = requireTypedList(node, examiner.subject);
  if (!routingDataTypesCompatible(list.itemType, "model-result")) {
    throw new Error(`${node.label}: synthesis input does not declare model-result items`);
  }
  if (list.items.length < 2 || list.items.length > 32) {
    throw new Error(`${node.label}: synthesis requires between two and 32 typed model results`);
  }
  const results = list.items.map((item) => {
    if (!isRoutingModelResultValue(item.value)) throw new Error(`${node.label}: result “${item.id}” is not a valid model-result value`);
    return item.value;
  });
  if (new Set(results.map((result) => result.resultId)).size !== results.length) {
    throw new Error(`${node.label}: result list contains duplicate result identities`);
  }
  examiner.prompt = synthesisPrompt({
    instruction: config.instruction,
    rubric: effectiveSynthesisRubric(config.rubric),
    passThreshold: config.passThreshold,
    results,
    context: refereeContextSections(run),
  });
  return { examiner, results };
}

export function parseSynthesisJudgeResponse(options: {
  nodeId: string;
  response: string;
  passThreshold: number;
  results: RoutingModelResultValue[];
  provider: ProviderId;
  model: string;
  effort?: string;
  rubric: string;
  activationId?: string;
  iterationId?: string;
}): { ok: true; synthesis: RoutingSynthesisValue } | { ok: false; reason: string } {
  const matched = options.response.trim().match(/^<synthesis>\s*([\s\S]*?)\s*<\/synthesis>$/);
  if (!matched?.[1]) return { ok: false, reason: "The synthesis judge did not return exactly one <synthesis> JSON envelope." };
  let parsed: unknown;
  try { parsed = JSON.parse(matched[1]); }
  catch { return { ok: false, reason: "The synthesis envelope did not contain valid JSON." }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "The synthesis envelope must be a JSON object." };
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some((key) => ![
    "text", "verdict", "score", "reason", "sourceResultIds", "contributions",
    "objective", "completion", "operatorDecisions", "workItems",
  ].includes(key))) {
    return { ok: false, reason: "The synthesis envelope contains unsupported fields." };
  }
  if (record.objective !== undefined && record.objective !== "artifact" && record.objective !== "informational") {
    return { ok: false, reason: "The synthesis objective must be artifact or informational." };
  }
  if (record.completion !== undefined && record.completion !== "delivered" && record.completion !== "advisory") {
    return { ok: false, reason: "The synthesis completion must be delivered or advisory." };
  }
  let workItems: string[] | undefined;
  if (record.workItems !== undefined) {
    // Fail-closed: a decomposition the host cannot fully validate never grows
    // the queue. Partial acceptance would silently drop work.
    if (!Array.isArray(record.workItems) || record.workItems.length > 16) {
      return { ok: false, reason: "The synthesis workItems must be an array of at most 16 items." };
    }
    const items: string[] = [];
    for (const raw of record.workItems) {
      if (typeof raw !== "string" || !raw.trim() || Buffer.byteLength(raw) > 2_000) {
        return { ok: false, reason: "Each synthesis work item must be a non-empty string of at most 2,000 bytes." };
      }
      items.push(raw.trim());
    }
    if (new Set(items).size !== items.length) {
      return { ok: false, reason: "The synthesis workItems contain duplicate entries." };
    }
    if (items.length > 0) workItems = items;
  }
  let operatorDecisions: OperatorDecision[] | undefined;
  if (record.operatorDecisions !== undefined) {
    if (!Array.isArray(record.operatorDecisions) || record.operatorDecisions.length > 32) {
      return { ok: false, reason: "The synthesis operatorDecisions must be a bounded array." };
    }
    const decisions: OperatorDecision[] = [];
    for (const raw of record.operatorDecisions) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, reason: "Each operator decision must be an object." };
      }
      const decision = raw as Record<string, unknown>;
      if (Object.keys(decision).some((key) => key !== "id" && key !== "title" && key !== "detail" && key !== "blocking")
        || typeof decision.id !== "string" || !decision.id.trim() || Buffer.byteLength(decision.id) > 200
        || typeof decision.title !== "string" || !decision.title.trim() || Buffer.byteLength(decision.title) > 240
        || typeof decision.detail !== "string" || !decision.detail.trim() || Buffer.byteLength(decision.detail) > 2_000
        || (decision.blocking !== undefined && typeof decision.blocking !== "boolean")) {
        return { ok: false, reason: "Each operator decision must carry a bounded id, title, detail, and optional boolean blocking flag." };
      }
      decisions.push({
        id: decision.id.trim(),
        title: decision.title.trim(),
        detail: decision.detail.trim(),
        ...(decision.blocking === true ? { blocking: true } : {}),
      });
    }
    if (new Set(decisions.map((decision) => decision.id)).size !== decisions.length) {
      return { ok: false, reason: "The synthesis operatorDecisions contain duplicate identities." };
    }
    operatorDecisions = decisions;
  }
  if (typeof record.text !== "string" || !record.text.trim() || Buffer.byteLength(record.text) > 256 * 1024) {
    return { ok: false, reason: "The synthesis text must be non-empty and at most 256 KiB." };
  }
  if (!(record.verdict === "pass" || record.verdict === "fail" || record.verdict === "unknown")) {
    return { ok: false, reason: "The synthesis verdict must be pass, fail, or unknown." };
  }
  if (typeof record.reason !== "string" || !record.reason.trim() || Buffer.byteLength(record.reason) > 4_000) {
    return { ok: false, reason: "The synthesis reason must be non-empty and at most 4,000 characters." };
  }
  let score: number | undefined;
  if (record.score !== undefined) {
    if (typeof record.score !== "number" || !Number.isFinite(record.score) || record.score < 0 || record.score > 1) {
      return { ok: false, reason: "The synthesis score must be between 0 and 1." };
    }
    score = record.score;
  }
  if (record.verdict !== "unknown") {
    if (score === undefined) return { ok: false, reason: "A pass or fail synthesis requires a normalized score." };
    if ((score >= options.passThreshold ? "pass" : "fail") !== record.verdict) {
      return { ok: false, reason: `The synthesis verdict contradicts the configured ${options.passThreshold} threshold.` };
    }
  }
  if (!Array.isArray(record.sourceResultIds) || record.sourceResultIds.length === 0 || record.sourceResultIds.length > 32
    || !record.sourceResultIds.every((id) => typeof id === "string")
    || new Set(record.sourceResultIds).size !== record.sourceResultIds.length) {
    return { ok: false, reason: "The synthesis sourceResultIds must be a bounded unique non-empty string array." };
  }
  const available = new Map(options.results.map((result) => [result.resultId, result]));
  for (const id of record.sourceResultIds as string[]) {
    if (!available.has(id)) return { ok: false, reason: `The synthesis cited result “${id}” that was not supplied to this activation.` };
  }
  if (!Array.isArray(record.contributions) || record.contributions.length !== record.sourceResultIds.length) {
    return { ok: false, reason: "The synthesis must explain one contribution for every selected source result." };
  }
  const contributions: Array<{ resultId: string; summary: string }> = [];
  for (const raw of record.contributions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "Each synthesis contribution must be an object." };
    const contribution = raw as Record<string, unknown>;
    if (Object.keys(contribution).some((key) => key !== "resultId" && key !== "summary")
      || typeof contribution.resultId !== "string" || !(record.sourceResultIds as string[]).includes(contribution.resultId)
      || typeof contribution.summary !== "string" || !contribution.summary.trim() || Buffer.byteLength(contribution.summary) > 2_000) {
      return { ok: false, reason: "Each synthesis contribution must name a selected result and a bounded non-empty summary." };
    }
    contributions.push({ resultId: contribution.resultId, summary: contribution.summary.trim() });
  }
  if (new Set(contributions.map((item) => item.resultId)).size !== contributions.length) {
    return { ok: false, reason: "The synthesis contains duplicate contribution identities." };
  }
  const digest = crypto.createHash("sha256")
    .update(options.nodeId).update("\0")
    .update(options.activationId ?? "root").update("\0")
    .update(options.iterationId ?? "root").update("\0")
    .update(matched[1]).digest("hex");
  const evidence = (record.sourceResultIds as string[]).map((resultId) => {
    const result = available.get(resultId)!;
    return { evidenceId: resultId, kind: "assessment" as const, summary: `${result.provider}/${result.model} ${result.status} result` };
  });
  const assessment: RoutingAssessmentValue = {
    protocol: "spaghedag.assessment",
    version: 1,
    assessmentId: `assessment_${digest}`,
    verdict: record.verdict,
    ...(score !== undefined ? { score } : {}),
    reason: record.reason.trim(),
    evidence,
    // Fail-closed: omitted judge fields stay undefined; never guessed.
    ...(record.objective !== undefined ? { objective: record.objective } : {}),
    ...(record.completion !== undefined ? { completion: record.completion } : {}),
    ...(operatorDecisions !== undefined && operatorDecisions.length > 0 ? { operatorDecisions } : {}),
    ...(workItems ? { workItems } : {}),
  };
  return {
    ok: true,
    synthesis: {
      protocol: "spaghedag.synthesis",
      version: 1,
      synthesisId: `synthesis_${digest}`,
      text: record.text.trim(),
      assessment,
      sourceResultIds: record.sourceResultIds as string[],
      contributions,
      judge: { provider: options.provider, model: options.model, ...(options.effort ? { effort: options.effort } : {}) },
      rubricSha256: crypto.createHash("sha256").update(options.rubric).digest("hex"),
    },
  };
}

async function executeModelLike(
  run: ActiveRun,
  node: GraphNode,
  inputs: string[],
  depth: number,
  cwd: string | undefined,
  followSuccess: (outs: string[]) => Promise<ChainResult> | ChainResult,
  failover: (status: Exclude<NodeEndStatus, "ok">, outs: string[]) => Promise<ChainResult>,
): Promise<ChainResult> {
  const { record } = run;
  const graph = record.graph;
  const cfg = node.config;
  const modelInputs = visibleModelInputs(run, node, inputs);
  const defaultTimeout = loadConfig().defaults.timeoutSec;
  const synthesisPrepared = node.type === "synthesis-judge" ? await prepareSynthesisJudge(run, node) : undefined;
  const examiner = synthesisPrepared?.examiner
    ?? (node.type === "rubric-examiner" ? await prepareRubricExaminer(run, node) : undefined);
  const examinerConfig: NonNullable<GraphNode["config"]["rubricExaminer"]> | undefined = node.type === "synthesis-judge"
    ? {
        selection: cfg.synthesisJudge!.selection,
        stage: "judge",
        rubric: effectiveSynthesisRubric(cfg.synthesisJudge!.rubric),
        passThreshold: cfg.synthesisJudge!.passThreshold,
        unknownPolicy: cfg.synthesisJudge!.unknownPolicy,
        ...(cfg.synthesisJudge!.minConfidence !== undefined ? { minConfidence: cfg.synthesisJudge!.minConfidence } : {}),
        ...(cfg.synthesisJudge!.minSuccessLow !== undefined ? { minSuccessLow: cfg.synthesisJudge!.minSuccessLow } : {}),
        ...(cfg.synthesisJudge!.maxCandidates !== undefined ? { maxCandidates: cfg.synthesisJudge!.maxCandidates } : {}),
        ...(cfg.synthesisJudge!.allowedProviders ? { allowedProviders: cfg.synthesisJudge!.allowedProviders } : {}),
        ...(cfg.synthesisJudge!.allowedModels ? { allowedModels: cfg.synthesisJudge!.allowedModels } : {}),
      }
    : cfg.rubricExaminer;

  const candidateInput = node.type === "model" || node.type === "review"
    ? readOptionalDataInput(run, node, "candidate", new Set())
    : { connected: false as const, value: undefined };
  const visibleCandidate = candidateInput.connected ? modelCandidateKey(candidateInput.value) : undefined;
  if (candidateInput.connected && !visibleCandidate) {
    throw new Error(`${node.label}: selected model input is not a valid model-candidate`);
  }
  const profileResolution = node.type === "model" || node.type === "review"
    ? bindingForNode(record, node.id)
    : undefined;
  if (node.config.agentProfile && !profileResolution) {
    throw new Error("agent_profile_snapshot_missing_or_corrupt");
  }
  const profileModel = profileResolution
    ? effectiveProfileModel(node, profileResolution.profile, visibleCandidate)
    : undefined;
  let provider = examiner?.provider ?? profileModel?.provider ?? visibleCandidate?.provider ?? cfg.provider;
  let model = examiner?.model ?? profileModel?.model ?? visibleCandidate?.model ?? cfg.model;
  let effort = examiner?.effort ?? profileModel?.effort ?? visibleCandidate?.effort ?? cfg.effort;
  let role = cfg.role;
  let prompt: string;

  if (examiner) {
    role = undefined;
    prompt = examiner.prompt;
  } else if (node.type === "classify") {
    provider = cfg.classifierModel?.provider;
    model = cfg.classifierModel?.model;
    const classes = cfg.classes ?? [];
    const instruction =
      `Classify the task below into exactly one of these classes: ${classes.join(", ")}. ` +
      "Reply with exactly one class label and nothing else.";
    role = role?.trim() ? `${role.trim()}\n\n${instruction}` : instruction;
    prompt = buildModelPrompt(role, record.prompt, modelInputs);
  } else if (node.type === "review") {
    role = role?.trim() ? `${REVIEW_PREFIX}\n\n${role.trim()}` : REVIEW_PREFIX;
    prompt = buildModelPrompt(role, record.prompt, modelInputs);
  } else {
    prompt = buildModelPrompt(role, record.prompt, modelInputs);
  }

  if (!provider || !model) {
    throw new Error(`node "${node.id}" (${node.type}) is missing provider/model config`);
  }
  // A visibly selected direct Kimi API model is a transport, not an ACP
  // harness. Other candidates preserve the node's explicitly configured
  // harness/runtime policy.
  const effectiveRuntime: "acp" | "legacy" = provider === "kimi-api"
    ? "legacy"
    : cfg.runtime === "acp" ? "acp" : "legacy";

  const timeoutSec = cfg.timeoutSec ?? defaultTimeout;
  const started = Date.now();
  const activeFrame = run.structuredControl?.loopStack.at(-1);
  const loopStack = activeFrame ? structuredLoopStack(run) : undefined;
  const laneActivationId = profileResolution
    ? agentLaneActivationId(
        run,
        node.id,
        profileResolution.binding.bindingDigest,
        activeFrame?.activationId,
        activeFrame?.iterationId,
      )
    : undefined;
  emit(run, {
    type: "node-start",
    nodeId: node.id,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    provider,
    model,
    ...(effort ? { effort } : {}),
    ...(laneActivationId && profileResolution
      ? {
          laneActivationId,
          agentProfileId: profileResolution.profile.profileId,
          agentProfileRevisionId: profileResolution.profile.revisionId,
          agentProfileBindingDigest: profileResolution.binding.bindingDigest,
        }
      : {}),
    ts: started,
  });
  if (examiner) {
    emit(run, {
      type: "examiner-selected",
      nodeId: node.id,
      ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
      selection: examinerConfig!.selection,
      stage: examinerConfig!.stage,
      provider,
      model,
      ...(effort ? { effort } : {}),
      ...(examiner.modelFit ? { modelFitSnapshotId: examiner.modelFit.snapshotId } : {}),
      ...(examiner.selectionScore !== undefined ? { score: examiner.selectionScore } : {}),
      reasons: examiner.selectionReasons,
      alternatives: examiner.alternatives,
      costBasis: examiner.costBasis,
      costComparable: examiner.costComparable,
      ts: Date.now(),
    });
  }

  const ns = makeNodeSignal(run.controller.signal, timeoutSec);
  const references = referencesForRecord(record);
  const textReferences = buildTextReferenceContext(references);
  const textPrompt = textReferences.text ? `${prompt}\n\n${textReferences.text}` : prompt;
  let result;
  let extensionDelivery: ReturnType<typeof prepareExtensionDispatch> | undefined;
  let profileDelivery: ReturnType<typeof applyAgentProfilePrompt> | undefined;
  let extensionHandedOff = false;
  const extensionInvocations = invocationRecordsForNode(record, node.id);
  const mcpDispatch = mcpDispatchForNode(record, node);
  try {
    result = await runScheduled(provider, ns.signal, async () => {
      if (effectiveRuntime !== "acp" && (mcpDispatch?.entries.length ?? 0) > 0) {
        throw new Error("mcp_runtime_unsupported: this model lane uses a legacy provider runtime");
      }
      if (record.extensions) {
        extensionDelivery = prepareExtensionDispatch({
          catalog: record.extensions,
          invocations: extensionInvocations,
          taskPrompt: prompt,
          nodeId: node.id,
          provider,
          model,
          ...(effort ? { effort } : {}),
          runtime: effectiveRuntime,
          implicit: implicitPolicyForNode(record, node.id),
        });
        emit(run, extensionDelivery.event);
      }
      const instructionDispatch = prepareInstructionDispatch({
        resolution: record.instructions ?? emptyInstructionResolution(record.startedAt),
        taskPrompt: extensionDelivery?.prompt ?? prompt,
        nodeId: node.id,
        provider,
        model,
      });
      emit(run, instructionDispatch.event);
      const providerBasePrompt = effectiveRuntime === "acp"
        ? instructionDispatch.prompt
        : textReferences.text
          ? `${instructionDispatch.prompt}\n\n${textReferences.text}`
          : instructionDispatch.prompt;
      const hookedPrompt = providerPromptWithHookContext(run, providerBasePrompt);
      profileDelivery = profileResolution
        ? applyAgentProfilePrompt(record, node.id, hookedPrompt)
        : undefined;
      const providerPrompt = profileDelivery?.prompt ?? hookedPrompt;
      const profileEvidence = laneActivationId && profileDelivery
        ? agentProfileDispatchEvidence({
            run,
            node,
            laneActivationId,
            delivery: profileDelivery,
            provider,
            model,
            ...(effort ? { effort } : {}),
            runtime: effectiveRuntime,
            cwd,
          })
        : undefined;
      if (effectiveRuntime === "acp") {
        if (extensionDelivery) {
          for (const event of deliveredExtensionInvocationEvents({
            records: extensionInvocations,
            nodeId: node.id,
            provider,
            model,
            ...(effort ? { effort } : {}),
            logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
            ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
          })) emit(run, event);
          extensionHandedOff = true;
        }
        return acpRuntime.runTurn({
          key: profileResolution
            ? agentProfileSessionKey(
                record,
                node.id,
                profileResolution.binding.bindingDigest,
                provider,
                model,
                effort,
              )
            : `${record.id}:${node.id}`,
          runId: record.id,
          turnId: exactProviderTurnId(run),
          nodeId: node.id,
          backend: provider as AcpBackendId,
          prompt: providerPrompt,
          references,
          model,
          effort,
          sessionMode: cfg.sessionMode,
          permissionPolicy: cfg.permissionPolicy,
          browserMode: cfg.browserMode,
          mcp: mcpDispatch,
          cwd,
          signal: ns.signal,
          emit: (event) => emit(run, event),
          ...(profileEvidence ? { agentProfile: profileEvidence } : {}),
        });
      }
      emitReferencePlans(run, node.id, provider, model, textReferences.plans);
      if (extensionDelivery) {
        for (const event of deliveredExtensionInvocationEvents({
          records: extensionInvocations,
          nodeId: node.id,
          provider,
          model,
          ...(effort ? { effort } : {}),
          logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
          ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
        })) emit(run, event);
        extensionHandedOff = true;
      }
      if (profileEvidence) {
        emit(run, {
          type: "agent-profile-bound",
          ...profileEvidence,
          contextMode: "one_shot_fresh",
          session: {
            kind: "legacy",
            logicalSessionId: `${record.id}:${node.id}:${laneActivationId}`,
          },
          phase: "prepared",
          ts: Date.now(),
        });
      }
      return runProvider({
        provider,
        model,
        prompt: providerPrompt,
        role: undefined, // role already folded into the prompt
        effort,
        cwd,
        signal: ns.signal,
        onText: (delta) => emit(run, { type: "text", nodeId: node.id, delta }),
      });
    });
  } catch (err) {
    result = {
      status: "error" as const,
      text: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    ns.cleanup();
  }

  let status: NodeEndStatus = result.status;
  let error = result.error;
  let outcomeCause = result.outcomeCause;
  if (status !== "ok") {
    if (run.controller.signal.aborted) {
      status = "error";
      error = "stopped";
      outcomeCause = "operator";
    } else if (ns.timedOut()) {
      status = "error";
      error = `timeout after ${timeoutSec}s`;
      outcomeCause = "timeout";
    }
  }

  let examinerAssessment: RoutingAssessmentValue | undefined;
  let synthesisValue: RoutingSynthesisValue | undefined;
  if (examiner && status === "ok") {
    const parsed = synthesisPrepared
      ? parseSynthesisJudgeResponse({
          nodeId: node.id,
          response: result.text,
          passThreshold: examinerConfig!.passThreshold,
          results: synthesisPrepared.results,
          provider,
          model,
          ...(effort ? { effort } : {}),
          rubric: examinerConfig!.rubric,
          ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId } : {}),
        })
      : parseRubricExaminerResponse({
          nodeId: node.id,
          response: result.text,
          passThreshold: examinerConfig!.passThreshold,
          evidence: examiner.evidence,
          ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId } : {}),
        });
    if (parsed.ok) {
      if ("synthesis" in parsed) {
        synthesisValue = parsed.synthesis;
        examinerAssessment = parsed.synthesis.assessment;
      } else {
        examinerAssessment = parsed.assessment;
      }
    } else if (examinerConfig!.unknownPolicy === "route-unknown") {
      const digest = crypto.createHash("sha256")
        .update(node.id)
        .update("\0")
        .update(activeFrame?.activationId ?? "root")
        .update("\0")
        .update(activeFrame?.iterationId ?? "root")
        .update("\0")
        .update(result.text)
        .digest("hex");
      examinerAssessment = {
        protocol: "spaghedag.assessment",
        version: 1,
        assessmentId: `assessment_${digest}`,
        verdict: "unknown",
        reason: parsed.reason,
        evidence: [],
      };
      if (synthesisPrepared) {
        synthesisValue = {
          protocol: "spaghedag.synthesis",
          version: 1,
          synthesisId: `synthesis_${digest}`,
          text: "No validated synthesis was produced; inspect the unknown assessment before routing onward.",
          assessment: examinerAssessment,
          sourceResultIds: [],
          contributions: [],
          judge: { provider, model, ...(effort ? { effort } : {}) },
          rubricSha256: crypto.createHash("sha256").update(examinerConfig!.rubric).digest("hex"),
        };
      }
    } else {
      status = "error";
      error = parsed.reason;
    }
    if (examinerAssessment) {
      const selectedModel = {
        provider,
        model,
        ...(effort ? { effort } : {}),
        ...(examiner.modelFit ? { fitSnapshotId: examiner.modelFit.snapshotId } : {}),
      };
      const decomposed = examinerAssessment.workItems ?? [];
      const workItems: RoutingListValue = {
        protocol: "spaghedag.typed-list",
        version: 1,
        valueId: stableDataValueId("list", node.id, {
          assessmentId: examinerAssessment.assessmentId,
          items: decomposed,
        }),
        itemType: "text",
        items: decomposed.reduce<RoutingDataItem[]>((accumulated, value) => {
          accumulated.push({ id: stableDataItemId(node.id, accumulated, value), value });
          return accumulated;
        }, []),
      };
      const values = synthesisValue
        ? { synthesis: synthesisValue, text: synthesisValue.text, assessment: examinerAssessment, workItems, selectedModel }
        : { assessment: examinerAssessment, verdict: examinerAssessment.verdict, selectedModel };
      cacheControlValues(run, node.id, values);
      if (synthesisValue) {
        emit(run, {
          type: "synthesis-evaluated",
          nodeId: node.id,
          ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
          provider,
          model,
          ...(effort ? { effort } : {}),
          synthesis: synthesisValue,
          ts: Date.now(),
        });
      } else {
        emit(run, {
          type: "examiner-evaluated",
          nodeId: node.id,
          ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
          provider,
          model,
          ...(effort ? { effort } : {}),
          rubricSha256: crypto.createHash("sha256").update(examinerConfig!.rubric).digest("hex"),
          passThreshold: examinerConfig!.passThreshold,
          assessment: examinerAssessment,
          ts: Date.now(),
        });
      }
      for (const [port, value] of Object.entries(values)) {
        const observed = graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.from === node.id && edge.sourceHandle === port);
        if (!observed) continue;
        emit(run, {
          type: "routing-value",
          nodeId: node.id,
          ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
          port,
          dataType: inferOutputDataType(graph, node.id, port) as RoutingDataType,
          value,
          ts: Date.now(),
        });
      }
    }
  }

  const usage: Usage = result.usage;
  record.totalUsage.inputTokens += usage.inputTokens;
  record.totalUsage.outputTokens += usage.outputTokens;
  observeTurnUsage(run, result);
  if (!extensionHandedOff && extensionInvocations.length > 0 && status !== "ok") {
    for (const event of failedExtensionPreparationEvents({
      records: extensionInvocations,
      nodeId: node.id,
      provider,
      model,
      ...(effort ? { effort } : {}),
      runtime: effectiveRuntime,
      error: error ?? "Extension delivery did not reach provider dispatch.",
    })) emit(run, event);
  }
  if (extensionDelivery && extensionHandedOff) {
    for (const event of settledExtensionInvocationEvents({
      records: extensionInvocations,
      nodeId: node.id,
      provider,
      model,
      ...(effort ? { effort } : {}),
      logicalPayloadSha256: extensionDelivery.logicalPayloadSha256,
      ambientRuntimeControl: extensionDelivery.event.ambientRuntimeControl,
      success: status === "ok",
      ...(error ? { error } : {}),
    })) emit(run, event);
  }
  const durationMs = Date.now() - started;
  const task = classifyRunTask(record);
  const observationStage = node.type === "classify"
    ? "route"
    : node.type === "review"
      ? "verify"
      : node.type === "rubric-examiner"
        ? examinerConfig!.stage
        : node.type === "synthesis-judge"
          ? "judge"
        : "execute";
  const learningScope = learningScopeFor(record, cwd);
  const context = learningWorkContext(record, {
    cwd,
    task,
    text: effectiveRuntime === "acp" ? `${prompt}${referenceClassificationText(references)}` : textPrompt,
    stage: observationStage,
    toolEvidence: toolEvidenceFor(run, node.id),
  });
  recordModelObservation({
    runId: record.id,
    nodeId: node.id,
    ...(profileResolution
      ? {
          agentProfileId: profileResolution.profile.profileId,
          agentProfileRevisionId: profileResolution.profile.revisionId,
          agentProfileBindingDigest: profileResolution.binding.bindingDigest,
        }
      : {}),
    projectKey: learningScope.projectKey,
    provider,
    model,
    taskKind: task.kind,
    taskCategory: context.taskCategory,
    taskCategories: context.taskCategories,
    projectArea: context.projectArea,
    projectAreaSource: context.projectAreaSource,
    stage: observationStage,
    ...(effort ? { effort } : {}),
    effortReason: effort
      ? examiner
        ? "The examiner's visible selection policy chose this supported reasoning level."
        : visibleCandidate
          ? "The connected model-candidate value chose this supported reasoning level."
          : "Reasoning level is explicitly configured by the workflow node."
      : "The provider's default reasoning level is explicitly inherited by this workflow node.",
    selectionReason: examiner
      ? examiner.selectionReasons.join(" ")
      : visibleCandidate
        ? "The model and provider came from the visible typed model-candidate edge."
        : "Model selection is explicitly configured by the workflow node.",
    ...(examiner?.selectionScore !== undefined ? { selectionScore: examiner.selectionScore } : {}),
    ...(examiner ? { alternatives: examiner.alternatives.map((item) => ({ provider: item.provider, model: item.model, ...(item.effort ? { effort: item.effort } : {}), score: item.score })) } : {}),
    status,
    ...(outcomeCause ? { outcomeCause } : {}),
    ...(() => {
      const serverIds = laneMcpServerIds(record, node, effectiveRuntime);
      return serverIds.length ? { mcpServerIds: serverIds } : {};
    })(),
    durationMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(error ? { note: error } : {}),
  });

  const laneHandoffOutputs = status === "ok"
    ? [result.text]
    : result.text
      ? [result.text]
      : modelInputs;
  if (profileResolution && laneActivationId) {
    const routeKind = status === "ok" ? "success" : status === "limit" ? "limit" : "fail";
    const routeEdge = edgesFrom(graph, node.id, routeKind)[0];
    const outputBytes = Buffer.byteLength(result.text, "utf8");
    const outputSha256 = crypto.createHash("sha256").update(result.text).digest("hex");
    const handoffText = laneHandoffOutputs.join("\n\n");
    const handoffBytes = Buffer.byteLength(handoffText, "utf8");
    const handoffSha256 = crypto.createHash("sha256").update(handoffText).digest("hex");
    emit(run, {
      type: "agent-lane-result",
      laneActivationId,
      nodeId: node.id,
      turnId: exactProviderTurnId(run),
      profileId: profileResolution.profile.profileId,
      profileRevisionId: profileResolution.profile.revisionId,
      bindingDigest: profileResolution.binding.bindingDigest,
      provider,
      model,
      ...(effort ? { effort } : {}),
      status,
      outputSha256,
      outputBytes,
      handoffSha256,
      handoffBytes,
      route: routeEdge ? (status === "ok" ? "success" : "failover") : "terminal",
      edgeIds: routeEdge ? [routeEdge.id] : [],
      usage,
      usageKnown: result.usageKnown ?? { inputTokens: false, outputTokens: false },
      verificationStatus: "execution_completed_unverified",
      durationMs,
      ts: Date.now(),
    });
  }

  if (status === "ok" && (node.type === "model" || node.type === "review")) {
    const values = {
      result: result.text,
      selectedModel: {
        provider,
        model,
        ...(effort ? { effort } : {}),
        ...(candidateInput.connected && candidateInput.value && typeof candidateInput.value === "object" && !Array.isArray(candidateInput.value)
          && typeof (candidateInput.value as Record<string, unknown>).fitSnapshotId === "string"
          ? { fitSnapshotId: (candidateInput.value as Record<string, unknown>).fitSnapshotId }
          : {}),
      },
    };
    cacheControlValues(run, node.id, values);
    for (const [port, value] of Object.entries(values)) {
      const observed = graph.edges.some((edge) => edgeChannel(edge) === "data" && edge.from === node.id && edge.sourceHandle === port);
      if (!observed) continue;
      emit(run, {
        type: "routing-value",
        nodeId: node.id,
        ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
        port,
        dataType: inferOutputDataType(graph, node.id, port) as RoutingDataType,
        value,
        ts: Date.now(),
      });
    }
  }

  emit(run, {
    type: "node-end",
    nodeId: node.id,
    ...(activeFrame ? { activationId: activeFrame.activationId, iterationId: activeFrame.iterationId, loopStack } : {}),
    status,
    usage,
    durationMs,
    ...(error ? { error } : {}),
  });

  if (status !== "ok") {
    if (run.controller.signal.aborted) {
      return { ok: false, output: result.text, mergeHits: [] };
    }
    return failover(status, laneHandoffOutputs);
  }

  if (node.type === "classify") {
    const classes = cfg.classes ?? [];
    const successEdges = edgesFrom(graph, node.id, "success");
    const next = selectClassificationEdge(classes, successEdges, result.text);
    const matched = next?.label?.toLowerCase() === "unknown" ? undefined : next;
    // A classifier may only select a visibly named route. A malformed or
    // novel reply is unknown; silently taking the first edge makes the canvas
    // lie about the decision that was made.
    emit(run, {
      type: "classify",
      nodeId: node.id,
      class: matched?.label ?? "unknown",
      ...(next ? { nextNodeId: next.to } : {}),
    });
    if (!next) return failover("error", result.text ? [result.text] : modelInputs);
    return executeChain(run, next.to, [result.text], depth + 1, cwd, next);
  }

  if (node.type === "rubric-examiner") {
    return followSuccess(inputs);
  }

  if (node.type === "synthesis-judge") {
    return followSuccess(synthesisValue ? [synthesisValue.text] : inputs);
  }

  return followSuccess([result.text]);
}
