import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { DATA_DIR, HOST, PORT, ROOT_DIR, ensureDataDirs } from "./config.js";
import { TEMPLATES } from "./templates.js";
import {
  deleteGraph,
  assessSchedulerRecovery,
  cancelPromptCommand,
  claimCommand,
  enqueuePromptCommand,
  getCommand,
  getKnowledgeEntry,
  getGraph,
  getRun,
  getLatestTaskTurn,
  getTaskGoal,
  getTaskGoalList,
  getTaskContextView,
  getTaskContextRevision,
  listTaskContextRevisions,
  getTaskLineageView,
  getTaskEvent,
  getTaskRuntime,
  getFileCheckpoint,
  getProject,
  listFileCheckpoints,
  listAgentSessions,
  listEffectTransitions,
  listEffects,
  listExecutionCheckpoints,
  listExecutionGenerations,
  listGraphs,
  listRuns,
  listSchedulerGenerations,
  listSchedulerWorkItems,
  listTaskEvents,
  listTaskReferences,
  getUpload,
  recoverInterruptedRuns,
  requestTurnInterruptCommand,
  prepareTaskTurnSteerCommand,
  bindTaskTurnSteerEffectivePrompt,
  markTaskTurnSteerDispatched,
  settleTaskTurnSteerInjected,
  rejectTaskTurnSteer,
  markTaskTurnSteerUncertain,
  setGoalCommand,
  updateGoalCommand,
  compactContextCommand,
  prepareTaskForkCommand,
  rejectTaskForkCommand,
  completeTaskForkCommand,
  markTaskForkUncertain,
  saveRun,
  setQueueModeCommand,
  settleCommand,
  subscribeTaskEvents,
  getAutomation,
  getAutomationCommand,
  getAutomationOccurrence,
  getAutomationRevision,
  listAutomations,
  listAutomationOccurrences,
  listAutomationEvents,
  subscribeAutomationEvents,
  listAutomationNotifications,
  listUndispatchedFreshAutomationTaskIds,
  executeAutomationCommand,
  executeAutomationNotificationReadCommand,
  getAutomationNotificationReadResult,
  reconcileAutomationOccurrencesAtStartup,
  stopHookBlockedTaskCommand,
  getTaskHookActivation,
  getTaskHookActivationCounts,
  listTaskHookActivations,
} from "./store.js";
import {
  applyTaskPermissionMode,
  getActiveRun,
  getLiveTaskControlView,
  interruptTaskTurn,
  kickPromptQueue,
  listPreferredContinuationSessions,
  recoverDeterministicRun,
  resumeUndispatchedFreshAutomationRun,
  shutdownActiveRuns,
  startAcpContinuation,
  startRun,
  stopRun,
  subscribe,
  synchronizeActiveRun,
} from "./engine.js";
import { applyGraphPosture, validateGraphPostures } from "./graphPostures.js";
import { discoverAmbientMcpCandidates, registerAmbientCandidates } from "./ambientMcp.js";
import { getProviderInfo } from "./providers/index.js";
import type {
  Graph,
  KnowledgeKind,
  KnowledgeScope,
  KnowledgeStatus,
  ProviderId,
  ProjectIsolation,
  ProjectRecord,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandIntent,
  TaskCommandRecord,
  TaskPermissionMode,
  AutomationListView,
  AutomationOccurrenceListView,
  AutomationNotificationListView,
  AutomationRevisionView,
} from "./types.js";
import { approvalBroker } from "./acp/approvals.js";
import { listAcpAdapterProfiles } from "./acp/profiles.js";
import { AcpSteerPreDispatchError, acpRuntime } from "./acp/runtime.js";
import { runLifecycleHooks } from "./hookRuntime.js";
import { providerScheduler } from "./scheduler.js";
import {
  getWorkspaceChanges,
  getWorkspaceDiff,
  listWorkspace,
  readWorkspaceFile,
  resolveWorkspaceRoot,
} from "./workspaceTools.js";
import { terminalManager } from "./terminalManager.js";
import { browserManager, type BrowserAction } from "./browserManager.js";
import {
  createKnowledgeEntry,
  finalizeRunObservations,
  knowledgeOverview,
  updateKnowledgeEntry,
} from "./learning.js";
import { projectForRun, projects, registerProject, updateProject } from "./projects.js";
import {
  applyRunLifecyclePatch,
  createTaskExportBundle,
  filterAndSortRuns,
  parseRunLifecyclePatch,
  taskExportFilename,
  withRunLifecycleDefaults,
  type ArchivedRunFilter,
} from "./taskLifecycle.js";
import { attachTaskEventStream, parseEventSequence, parseFollow } from "./taskEventStream.js";
import {
  advanceTaskRevision,
  commandMatches,
  commandResult,
  isTaskCommandUuid,
  isTaskCommandRequest,
  parseTaskCommandEnvelope,
  parseTaskReferenceInputs,
  taskRevision,
} from "./taskCommands.js";
import {
  ingestUpload,
  MAX_UPLOAD_BYTES,
  resolveTaskReferences,
  taskReferenceView,
} from "./taskReferences.js";
import {
  GitContractError,
  readTaskGitDiff,
  readTaskGitStatus,
} from "./gitCheckpoints.js";
import { forkWorkspacePlan, inspectForkWorkspace, materializeForkWorkspace } from "./taskFork.js";
import {
  executeCheckpointCreate,
  executeGitMutation,
  taskDiscardPreview,
  taskRestorePreview,
} from "./gitCommandService.js";
import {
  instructionResolutionView,
  resolveInstructionResolution,
} from "./instructions.js";
import {
  ExtensionContractError,
  composeExtensionCatalog,
  extensionCatalogView,
  extensionDetailView,
  extensionExportSnapshot,
  extensionInvocationsView,
  liveExtensionDetailView,
  parseExtensionSelection,
  resolveExtensionCatalog,
  resolveExtensionInvocations,
  resolveGraphExtensionInvocations,
  resolveGraphNodeExtensionInvocations,
} from "./extensions.js";
import {
  McpContractError,
  applyMcpRegistryCommand,
  liveMcpCatalog,
  parseMcpRegistryCommand,
  unknownModelFitMcpServer,
  parseMcpSelection,
  resolveTaskMcpCatalog,
  taskMcpCatalogView,
} from "./mcpRegistry.js";
import {
  PluginContractError,
  applyPluginRegistryCommand,
  inspectPluginBundle,
  livePluginCatalog,
  parsePluginInspectionRequest,
  parsePluginRegistryCommand,
  pluginDetailView,
  pluginInspectionView,
  pluginRevisionView,
  parsePluginSelection,
  resolveTaskPlugins,
  taskPluginCatalogView,
} from "./pluginRegistry.js";
import {
  AutomationContractError,
  automationPublicError,
  automationCommandMatches,
  automationCommandResult,
  parseAutomationCommandEnvelope,
  parseAutomationDefinitionInput,
  parseAutomationNotificationReadCommand,
  parseAutomationSchedulePreviewRequest,
} from "./automationCommands.js";
import {
  normalizeAutomationSchedule,
  nextAutomationOccurrence,
  previewAutomationSchedule,
} from "./automationSchedule.js";
import { prepareAutomationDefinition } from "./automationPreparation.js";
import { AutomationScheduler } from "./automationScheduler.js";
import { AutomationProcessLock } from "./automationProcessLock.js";
import { streamAutomationEvents } from "./automationEventStream.js";
import {
  agentProfileDetailView,
  agentProfileRevisionView,
  applyAgentProfileRegistryCommand,
  getAgentProfileCommandResult,
  liveAgentProfileCatalog,
  parseAgentProfileRegistryCommand,
  parseAgentProfileSelection,
  resolveTaskAgentProfiles,
  taskAgentProfileCatalogView,
} from "./agentProfiles.js";
import { AgentProfileContractError } from "./agentProfileParser.js";
import { rankFlowsForTask } from "./flowFit.js";
import { describeRoutingLanguage, routingLanguageReferenceStructure } from "./flowLanguageReference.js";
import {
  applyFlowProposal,
  buildFlowDesignerWorkItem,
  buildFlowStewardWorkItem,
  customizeGraphForProject,
  dismissFlowProposal,
  flowEvolutionView,
  flowStewardAutomation,
  registerBuiltinFlowRevisions,
  rollbackFlowRevision,
  saveGraphRevision,
} from "./flowSteward.js";

function operatorError(reply: FastifyReply, error: unknown, status = 400): FastifyReply {
  return reply.code(status).send({ error: error instanceof Error ? error.message : String(error) });
}

function gitOperatorError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof GitContractError) {
    return reply.code(error.httpStatus).send({ error: error.message, code: error.code });
  }
  return operatorError(reply, error, 409);
}

function runSummary(r: RunRecord): Record<string, unknown> {
  r = withRunLifecycleDefaults(r);
  const pendingApprovals = approvalBroker.list(r.id);
  const activeStarts = new Map<string, Extract<RunRecord["events"][number], { type: "node-start" }>>();
  for (const event of r.events) {
    if (event.type === "node-start") activeStarts.set(event.nodeId, event);
    if (event.type === "node-end") activeStarts.delete(event.nodeId);
  }
  const activeNode = [...activeStarts.values()].at(-1);
  const displayStatus =
    r.status === "running" && pendingApprovals.length > 0 ? "waiting_approval" : r.status;
  return {
    id: r.id,
    graphId: r.graphId,
    title: r.title,
    projectId: r.projectId,
    prompt: r.prompt,
    cwd: r.cwd,
    status: r.status,
    ...(r.outcome ? { outcome: r.outcome } : {}),
    ...(r.permissionMode ? { permissionMode: r.permissionMode } : {}),
    ...(r.postureId ? { postureId: r.postureId } : {}),
    pinned: r.pinned,
    archived: r.archived,
    revision: taskRevision(r),
    referenceCount: r.referenceIds?.length ?? 0,
    displayStatus,
    pendingApprovalCount: pendingApprovals.length,
    activeNodeId: pendingApprovals.at(-1)?.nodeId ?? activeNode?.nodeId,
    activeProvider: activeNode?.provider,
    activeModel: activeNode?.model,
    graphName: r.graph.name,
    finalOutput: r.finalOutput,
    totalUsage: r.totalUsage,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt,
    endedAt: r.endedAt,
    error: r.error,
    ...(r.agentProfileDigest ? { agentProfileDigest: r.agentProfileDigest } : {}),
    ...(r.automation ? { automation: r.automation } : {}),
  };
}

interface ClaimedTaskCommand {
  envelope: TaskCommandEnvelope;
  run: RunRecord;
  revisionBefore: number;
}

function sendRecordedCommand(
  reply: FastifyReply,
  record: TaskCommandRecord,
  replayed: boolean,
): FastifyReply {
  const status = record.status === "pending" ? 409 : (record.httpStatus ?? 500);
  return reply.code(status).send(commandResult(record, replayed));
}

function rejectClaimedCommand(
  reply: FastifyReply,
  envelope: TaskCommandEnvelope,
  code: string,
  message: string,
  httpStatus: number,
  revisionBefore?: number,
): FastifyReply {
  const record = settleCommand(envelope.commandId, {
    status: "rejected",
    ...(revisionBefore !== undefined ? { revisionBefore, revisionAfter: revisionBefore } : {}),
    httpStatus,
    error: { code, message },
  });
  return sendRecordedCommand(reply, record, false);
}

function beginTaskCommand(
  reply: FastifyReply,
  envelope: TaskCommandEnvelope,
): ClaimedTaskCommand | undefined {
  let claim: ReturnType<typeof claimCommand>;
  try {
    claim = claimCommand(envelope);
  } catch (error) {
    if (error instanceof Error && error.message === "command_id_domain_conflict") {
      reply.code(409).send({
        error: "commandId is already owned by another command protocol",
        code: "command_id_domain_conflict",
      });
      return undefined;
    }
    throw error;
  }
  if (!claim.created) {
    if (!commandMatches(claim.record, envelope)) {
      reply.code(409).send({
        error: "commandId is already bound to a different task, actor, revision, or intent",
        code: "command_id_conflict",
      });
    } else if (claim.record.status === "pending" && envelope.intent.type === "turn.continue") {
      reply.code(409).send({
        error: "continuation admission is uncertain; inspect the task/session before retrying with a new command",
        code: "continuation_admission_uncertain",
        command: commandResult(claim.record, true),
      });
    } else {
      sendRecordedCommand(reply, claim.record, true);
    }
    return undefined;
  }
  const run = getActiveRun(envelope.taskId) ?? getRun(envelope.taskId);
  if (!run) {
    rejectClaimedCommand(reply, envelope, "task_not_found", "run not found", 404);
    return undefined;
  }
  const revisionBefore = taskRevision(run);
  if (revisionBefore !== envelope.expectedRevision) {
    rejectClaimedCommand(
      reply,
      envelope,
      "revision_conflict",
      `expected task revision ${envelope.expectedRevision}, but current revision is ${revisionBefore}`,
      409,
      revisionBefore,
    );
    return undefined;
  }
  return { envelope, run, revisionBefore };
}

function applyClaimedCommand(
  reply: FastifyReply,
  command: ClaimedTaskCommand,
  result: unknown,
  httpStatus = 200,
): FastifyReply {
  const revisionAfter = taskRevision(command.run);
  const record = settleCommand(command.envelope.commandId, {
    status: "applied",
    revisionBefore: command.revisionBefore,
    revisionAfter,
    httpStatus,
    result,
  });
  return sendRecordedCommand(reply, record, false);
}

function projectBoundToRun(run: RunRecord) {
  const project = run.projectId ? getProject(run.projectId) : undefined;
  if (!project) {
    throw new GitContractError(
      "trusted_project_required",
      "Git/checkpoint operations require a task bound to a trusted project",
    );
  }
  return project;
}

function publicMutationPreview(preview: ReturnType<typeof taskDiscardPreview>): Record<string, unknown> {
  const { selectionHash: _selectionHash, consumedByCommandId: _consumed, ...view } = preview;
  return view;
}

function handleGitCommandFailure(
  reply: FastifyReply,
  command: ClaimedTaskCommand,
  error: unknown,
): FastifyReply {
  const recorded = getCommand(command.envelope.commandId);
  if (recorded && recorded.status !== "pending") return sendRecordedCommand(reply, recorded, false);
  const effectExists = listEffects(command.run.id)
    .some((effect) => effect.sourceKind === "git-command" && effect.sourceCallId === command.envelope.commandId);
  if (recorded?.status === "pending" && effectExists) {
    return sendRecordedCommand(reply, recorded, false);
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof GitContractError
    ? error.code
    : message.startsWith("project_mutation_busy:")
      ? "project_mutation_busy"
      : "git_operation_rejected";
  const status = error instanceof GitContractError ? error.httpStatus : 409;
  return rejectClaimedCommand(
    reply,
    command.envelope,
    code,
    message,
    status,
    command.revisionBefore,
  );
}

function parseCommandForRoute(
  body: unknown,
  taskId: string,
  acceptedIntents: readonly TaskCommandIntent["type"][],
): TaskCommandEnvelope {
  const envelope = parseTaskCommandEnvelope(body);
  if (envelope.taskId !== taskId) throw new Error("command taskId does not match the route task");
  if (!acceptedIntents.includes(envelope.intent.type)) {
    throw new Error(`intent ${envelope.intent.type} is not valid for this route`);
  }
  return envelope;
}

function isGraph(v: unknown): v is Graph {
  if (typeof v !== "object" || v === null) return false;
  const g = v as Partial<Graph>;
  return (
    typeof g.id === "string" &&
    typeof g.name === "string" &&
    Array.isArray(g.nodes) &&
    Array.isArray(g.edges)
  );
}

function automationRevisionView(
  revision: NonNullable<ReturnType<typeof getAutomationRevision>>,
): AutomationRevisionView {
  const fresh = revision.snapshot.freshTask;
  const existing = revision.snapshot.existingTask;
  return {
    protocol: "spaghedag.automation-revision",
    version: 1,
    automationId: revision.automationId,
    definitionRevision: revision.definitionRevision,
    definition: revision.definition,
    frozen: revision.snapshot.digests,
    ...((fresh?.safetyProof ?? existing?.safetyProof)
      ? { safetyProof: fresh?.safetyProof ?? existing?.safetyProof }
      : {}),
    capturedAt: revision.snapshot.capturedAt,
    componentCounts: {
      staticReferences: fresh?.staticReferences.length ?? existing?.staticReferences.length ?? 0,
      mutableReferences: fresh?.mutableReferences.length ?? existing?.mutableReferences.length ?? 0,
      extensions: fresh?.extensions.entries.length ?? 0,
      mcpServers: fresh?.mcp.entries.length ?? 0,
      plugins: fresh?.plugins.selectedPluginIds.length ?? 0,
    },
    createdByCommandId: revision.createdByCommandId,
    createdAt: revision.createdAt,
  };
}

function numericQuery(
  value: unknown,
  label: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    throw new AutomationContractError("automation_query_invalid", `${label} must be an integer`);
  }
  const number = Number(value);
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new AutomationContractError("automation_query_invalid", `${label} is outside its supported range`);
  }
  return number;
}

function automationError(reply: FastifyReply, error: unknown): FastifyReply {
  const publicError = automationPublicError(error);
  return reply.code(publicError.httpStatus).send({
    error: publicError.message,
    code: publicError.code,
  });
}

function sendAutomationCommand(
  reply: FastifyReply,
  record: NonNullable<ReturnType<typeof getAutomationCommand>>,
  replayed: boolean,
): FastifyReply {
  return reply
    .code(record.status === "pending" ? 409 : record.httpStatus ?? 500)
    .send(automationCommandResult(record, replayed));
}

function attachAutomationEventStream(
  socket: WebSocket,
  automationId: string | undefined,
  afterValue: unknown,
  followValue: unknown,
): void {
  const send = (value: unknown): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value));
  };
  let after: number;
  let follow: boolean;
  try {
    after = numericQuery(afterValue, "afterCursor") ?? 0;
    follow = parseFollow(typeof followValue === "string" ? followValue : undefined);
  } catch (error) {
    send({ type: "error", code: "automation_stream_invalid", message: error instanceof Error ? error.message : String(error) });
    socket.close();
    return;
  }
  if (automationId && !getAutomation(automationId)) {
    send({ type: "error", code: "automation_not_found", message: "automation not found" });
    socket.close();
    return;
  }
  streamAutomationEvents({
    send,
    close: () => socket.close(),
    onClose: (listener) => socket.on("close", listener),
  }, {
    ...(automationId ? { automationId } : {}),
    after,
    follow,
  }, {
    list: listAutomationEvents,
    subscribe: subscribeAutomationEvents,
  });
}

async function main(): Promise<void> {
  ensureDataDirs();
  // Local-host Automation V1 has one lifetime owner. Acquire this before any
  // task/occurrence recovery so a suspended older process can never resume
  // writes after another server has reconciled the same data directory.
  const automationProcessLock = new AutomationProcessLock(DATA_DIR);
  automationProcessLock.acquire();
  registerBuiltinFlowRevisions();
  // The pidfile exists solely so operators can address the live process; it
  // is written only after this process holds the single-owner lock, so it can
  // never point at a contender that lost the race.
  const pidFile = path.join(DATA_DIR, "server.pid");
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o644 });
  const automationScheduler = new AutomationScheduler(Date.now, true);
  const automationFence = automationScheduler.start();
  reconcileAutomationOccurrencesAtStartup(automationFence);
  const interrupted = recoverInterruptedRuns();
  for (const taskId of listUndispatchedFreshAutomationTaskIds()) {
    resumeUndispatchedFreshAutomationRun(taskId);
  }
  const app = Fastify({ logger: { level: "info" } });
  // Uploads deliberately avoid multipart/base64. Fastify's built-in JSON
  // parser remains authoritative; otherwise preserve bounded raw bytes for
  // text, image, audio, PDF, and application/octet-stream attachments.
  app.addContentTypeParser("*", {
    parseAs: "buffer",
    bodyLimit: MAX_UPLOAD_BYTES,
  }, (_request, body, done) => done(null, body));
  await app.register(fastifyWebsocket);
  const webDist = path.join(ROOT_DIR, "web", "dist");
  if (fs.existsSync(path.join(webDist, "index.html"))) {
    await app.register(fastifyStatic, { root: webDist, prefix: "/" });
  }

  // --- REST ---

  app.get("/api/providers", async () => getProviderInfo());

  const saveRawUpload = async (
    req: FastifyRequest,
    reply: FastifyReply,
    routeUploadId?: string,
  ): Promise<unknown> => {
    const headerId = Array.isArray(req.headers["x-spaghedag-upload-id"])
      ? req.headers["x-spaghedag-upload-id"][0]
      : req.headers["x-spaghedag-upload-id"];
    const uploadId = routeUploadId ?? headerId;
    if (!uploadId || (routeUploadId && headerId && routeUploadId !== headerId)) {
      return reply.code(400).send({ error: routeUploadId
        ? "x-spaghedag-upload-id must match the route uploadId when supplied"
        : "x-spaghedag-upload-id is required" });
    }
    const filename = Array.isArray(req.headers["x-spaghedag-filename"])
      ? req.headers["x-spaghedag-filename"][0]
      : req.headers["x-spaghedag-filename"];
    if (!filename) return reply.code(400).send({ error: "x-spaghedag-filename is required" });
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: "upload body must be raw bytes" });
    try {
      const saved = ingestUpload({
        uploadId,
        name: filename,
        mimeType: req.headers["content-type"],
        bytes: req.body,
      });
      return reply.code(saved.replayed ? 200 : 201).send({ ...saved.record, replayed: saved.replayed });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(message.includes("already bound") ? 409 : 400).send({ error: message });
    }
  };

  app.put("/api/uploads/:uploadId", { bodyLimit: MAX_UPLOAD_BYTES }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    return saveRawUpload(req, reply, uploadId);
  });

  app.post("/api/uploads", { bodyLimit: MAX_UPLOAD_BYTES }, async (req, reply) =>
    saveRawUpload(req, reply));

  app.get("/api/uploads/:uploadId", async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    const upload = getUpload(uploadId.toLowerCase());
    return upload ?? reply.code(404).send({ error: "upload not found" });
  });

  // --- Trusted project registry ---

  app.get("/api/projects", async (req) => {
    const { archived } = req.query as { archived?: string };
    return projects(archived === "true" || archived === "1");
  });

  app.post("/api/projects", async (req, reply) => {
    const body = req.body as Partial<{
      root: string;
      name: string;
      trusted: boolean;
      defaultGraphId: string;
      isolation: ProjectIsolation;
    }> | null;
    if (!body || typeof body.root !== "string") {
      return reply.code(400).send({ error: "absolute project root is required" });
    }
    try {
      return registerProject({
        root: body.root,
        name: body.name,
        trusted: body.trusted === true,
        defaultGraphId: body.defaultGraphId,
        isolation: body.isolation,
      });
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.patch("/api/projects/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Record<string, unknown> | null;
    if (!body) return reply.code(400).send({ error: "patch body is required" });
    const patch: Parameters<typeof updateProject>[1] = {};
    if (typeof body.name === "string") patch.name = body.name;
    if (typeof body.defaultGraphId === "string") patch.defaultGraphId = body.defaultGraphId;
    if (body.defaultGraphId === null) patch.defaultGraphId = undefined;
    if (body.isolation === "shared" || body.isolation === "git-worktree") patch.isolation = body.isolation;
    if (typeof body.color === "string") patch.color = body.color;
    if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
    if (typeof body.archived === "boolean") patch.archived = body.archived;
    if (body.mcpInheritance === "off" || body.mcpInheritance === "inherit") patch.mcpInheritance = body.mcpInheritance;
    if (body.flowEvolution === "manual" || body.flowEvolution === "tuned" || body.flowEvolution === "autonomous") patch.flowEvolution = body.flowEvolution;
    if (typeof body.flowStewardDueRuns === "number") patch.flowStewardDueRuns = body.flowStewardDueRuns;
    if (typeof body.flowStewardMaxAgeDays === "number") patch.flowStewardMaxAgeDays = body.flowStewardMaxAgeDays;
    if (typeof body.flowStewardCadenceHours === "number") patch.flowStewardCadenceHours = body.flowStewardCadenceHours;
    try {
      const project = updateProject(id, patch);
      if (!project) return reply.code(404).send({ error: "project not found" });
      return project;
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  // --- Host-owned durable Automations V1 ---

  const kickAutomations = (): void => {
    setImmediate(() => {
      try { automationScheduler.tick(); }
      catch (error) { app.log.error({ error }, "automation scheduler kick failed"); }
    });
  };

  app.post("/api/automations/schedule-preview", async (req, reply) => {
    try {
      const request = parseAutomationSchedulePreviewRequest(req.body);
      const schedule = normalizeAutomationSchedule(request.schedule);
      return {
        protocol: "spaghedag.automation-schedule-preview",
        version: 1,
        schedule,
        after: request.after,
        occurrences: previewAutomationSchedule(schedule, {
          afterMs: request.after,
          count: request.count,
        }),
      };
    } catch (error) {
      return automationError(reply, error);
    }
  });

  app.get("/api/automations/commands/:commandId", async (req, reply) => {
    const { commandId } = req.params as { commandId: string };
    const command = getAutomationCommand(commandId.toLowerCase());
    if (!command) return reply.code(404).send({ error: "automation command not found", code: "automation_command_not_found" });
    return sendAutomationCommand(reply, command, true);
  });

  app.post("/api/automations/commands", async (req, reply) => {
    let envelope;
    try {
      envelope = parseAutomationCommandEnvelope(req.body);
      // Exact replay is deliberately checked before parsing/capturing a
      // definition: one-shot time, files, catalogs, and trust may have changed
      // since the original command settled.
      const existing = getAutomationCommand(envelope.commandId);
      if (existing) {
        if (!automationCommandMatches(existing, envelope)) {
          return reply.code(409).send({
            error: "commandId is already bound to a different automation command",
            code: "automation_command_id_conflict",
          });
        }
        return sendAutomationCommand(reply, existing, true);
      }
      const at = Date.now();
      let prepared;
      if (envelope.intent.type === "automation.create" || envelope.intent.type === "automation.update") {
        const parsed = parseAutomationDefinitionInput(envelope.intent.definition, at);
        prepared = prepareAutomationDefinition({
          automationId: envelope.automationId,
          commandId: envelope.commandId,
          parsed,
          at,
        });
      }
      let resumeNextFireAt: number | undefined;
      if (envelope.intent.type === "automation.resume") {
        const current = getAutomation(envelope.automationId);
        if (current) {
          resumeNextFireAt = nextAutomationOccurrence(current.definition.schedule, at)?.scheduledFor;
          if (current.definition.schedule.kind === "at" && resumeNextFireAt === undefined) {
            throw new AutomationContractError(
              "automation_schedule_complete",
              "the paused one-shot instant has elapsed; update the definition before resuming",
              409,
            );
          }
        }
      }
      const executed = executeAutomationCommand({
        envelope,
        ...(prepared ? { prepared } : {}),
        ...(resumeNextFireAt !== undefined ? { resumeNextFireAt } : {}),
        at,
      });
      if (executed.interrupt?.mode === "turn") {
        interruptTaskTurn(executed.interrupt.taskId, executed.interrupt.turnId, envelope.commandId);
      } else if (executed.interrupt?.mode === "task") {
        stopRun(executed.interrupt.taskId);
      }
      if (executed.command.status === "applied"
        && ["automation.create", "automation.update", "automation.resume", "automation.trigger"].includes(envelope.intent.type)) {
        kickAutomations();
      }
      return sendAutomationCommand(reply, executed.command, executed.replayed);
    } catch (error) {
      return automationError(reply, error);
    }
  });

  app.get("/api/automations", async (req, reply) => {
    try {
      const query = req.query as Record<string, unknown>;
      const afterCursor = numericQuery(query.afterCursor, "afterCursor");
      const beforeCursor = numericQuery(query.beforeCursor, "beforeCursor", { min: 1 });
      if (afterCursor !== undefined && beforeCursor !== undefined) {
        throw new AutomationContractError("automation_query_invalid", "afterCursor and beforeCursor are mutually exclusive");
      }
      const limit = numericQuery(query.limit, "limit", { min: 1, max: 100 }) ?? 50;
      const status = query.status;
      if (status !== undefined && !["active", "paused", "completed", "deleted"].includes(String(status))) {
        throw new AutomationContractError("automation_query_invalid", "status is invalid");
      }
      if (query.projectId !== undefined && typeof query.projectId !== "string") {
        throw new AutomationContractError("automation_query_invalid", "projectId must be a string");
      }
      let items = listAutomations({
        ...(afterCursor !== undefined ? { afterCursor } : {}),
        ...(beforeCursor !== undefined ? { beforeCursor } : {}),
        limit: limit + 1,
        ...(status ? { status: status as "active" | "paused" | "completed" | "deleted" } : {}),
        ...(typeof query.projectId === "string" && query.projectId ? { projectId: query.projectId } : {}),
      });
      const hasExtra = items.length > limit;
      if (hasExtra) items = items.slice(0, limit);
      const view: AutomationListView = {
        protocol: "spaghedag.automations",
        version: 1,
        items,
        ...(hasExtra && items.length ? { [afterCursor !== undefined ? "nextCursor" : "previousCursor"]: afterCursor !== undefined
          ? items.at(-1)!.cursor
          : items.at(-1)!.cursor } : {}),
        ...(beforeCursor !== undefined && items.length ? { nextCursor: items[0]!.cursor } : {}),
        limits: {
          maxAutomations: 1_000,
          maxPendingOccurrences: 100,
          maxCatchUpOccurrences: 10,
          maxManagedWorktrees: 128,
          occurrenceHistoryRetention: "durable_unbounded_v1",
          eventHistoryRetention: "durable_unbounded_v1",
        },
      };
      return view;
    } catch (error) {
      return automationError(reply, error);
    }
  });

  app.get("/api/automations/:automationId/revisions/:definitionRevision", async (req, reply) => {
    const { automationId, definitionRevision } = req.params as { automationId: string; definitionRevision: string };
    const revisionNumber = Number(definitionRevision);
    if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) {
      return reply.code(400).send({ error: "definitionRevision must be a positive integer", code: "automation_query_invalid" });
    }
    const revision = getAutomationRevision(automationId.toLowerCase(), revisionNumber);
    return revision
      ? automationRevisionView(revision)
      : reply.code(404).send({ error: "automation revision not found", code: "automation_revision_not_found" });
  });

  app.get("/api/automations/:automationId/occurrences", async (req, reply) => {
    const { automationId } = req.params as { automationId: string };
    if (!getAutomation(automationId.toLowerCase())) {
      return reply.code(404).send({ error: "automation not found", code: "automation_not_found" });
    }
    try {
      const query = req.query as Record<string, unknown>;
      const afterCursor = numericQuery(query.afterCursor, "afterCursor");
      const beforeCursor = numericQuery(query.beforeCursor, "beforeCursor", { min: 1 });
      if (afterCursor !== undefined && beforeCursor !== undefined) {
        throw new AutomationContractError("automation_query_invalid", "afterCursor and beforeCursor are mutually exclusive");
      }
      const limit = numericQuery(query.limit, "limit", { min: 1, max: 100 }) ?? 50;
      let items = listAutomationOccurrences(automationId.toLowerCase(), afterCursor, limit + 1, beforeCursor);
      const hasExtra = items.length > limit;
      if (hasExtra) items = items.slice(0, limit);
      const view: AutomationOccurrenceListView = {
        protocol: "spaghedag.automation-occurrences",
        version: 1,
        automationId: automationId.toLowerCase(),
        items,
        ...(hasExtra && items.length ? { [afterCursor !== undefined ? "nextCursor" : "previousCursor"]: afterCursor !== undefined
          ? items.at(-1)!.cursor
          : items.at(-1)!.cursor } : {}),
        ...(beforeCursor !== undefined && items.length ? { nextCursor: items[0]!.cursor } : {}),
      };
      return view;
    } catch (error) {
      return automationError(reply, error);
    }
  });

  app.get("/api/automations/:automationId", async (req, reply) => {
    const { automationId } = req.params as { automationId: string };
    return getAutomation(automationId.toLowerCase())
      ?? reply.code(404).send({ error: "automation not found", code: "automation_not_found" });
  });

  app.get("/api/automation-occurrences/:occurrenceId", async (req, reply) => {
    const { occurrenceId } = req.params as { occurrenceId: string };
    return getAutomationOccurrence(occurrenceId.toLowerCase())
      ?? reply.code(404).send({ error: "automation occurrence not found", code: "automation_occurrence_not_found" });
  });

  app.get("/api/automation-notifications/commands/:commandId", async (req, reply) => {
    const { commandId } = req.params as { commandId: string };
    const result = getAutomationNotificationReadResult(commandId.toLowerCase());
    return result
      ? { ...result, replayed: true }
      : reply.code(404).send({ error: "notification command not found", code: "automation_notification_command_not_found" });
  });

  app.post("/api/automation-notifications/read", async (req, reply) => {
    try {
      return executeAutomationNotificationReadCommand(parseAutomationNotificationReadCommand(req.body));
    } catch (error) {
      return automationError(reply, error);
    }
  });

  app.get("/api/automation-notifications", async (req, reply) => {
    try {
      const query = req.query as Record<string, unknown>;
      if (typeof query.actor !== "string" || !query.actor) {
        throw new AutomationContractError("automation_query_invalid", "actor is required");
      }
      const afterCursor = numericQuery(query.afterCursor, "afterCursor");
      const beforeCursor = numericQuery(query.beforeCursor, "beforeCursor", { min: 1 });
      if (afterCursor !== undefined && beforeCursor !== undefined) {
        throw new AutomationContractError("automation_query_invalid", "afterCursor and beforeCursor are mutually exclusive");
      }
      const limit = numericQuery(query.limit, "limit", { min: 1, max: 100 }) ?? 50;
      const unreadOnly = query.unreadOnly === "true" || query.unreadOnly === "1";
      const page = listAutomationNotifications({
        actor: query.actor,
        ...(afterCursor !== undefined ? { afterCursor } : {}),
        ...(beforeCursor !== undefined ? { beforeCursor } : {}),
        unreadOnly,
        limit: limit + 1,
      });
      let items = page.items;
      const hasExtra = items.length > limit;
      if (hasExtra) items = items.slice(0, limit);
      const view: AutomationNotificationListView = {
        protocol: "spaghedag.automation-notifications",
        version: 1,
        actor: query.actor,
        readThroughCursor: page.readThroughCursor,
        items,
        ...(hasExtra && items.length ? { [afterCursor !== undefined ? "nextCursor" : "previousCursor"]: afterCursor !== undefined
          ? items.at(-1)!.cursor
          : items.at(-1)!.cursor } : {}),
        ...(beforeCursor !== undefined && items.length ? { nextCursor: items[0]!.cursor } : {}),
      };
      return view;
    } catch (error) {
      return automationError(reply, error);
    }
  });

  // --- Provider-neutral MCP registry ---

  app.get("/api/mcp", async (req, reply) => {
    const { projectId } = req.query as { projectId?: unknown };
    try {
      if (projectId !== undefined && typeof projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string" });
      }
      if (typeof projectId === "string" && projectId.trim()) projectForRun(projectId);
      return liveMcpCatalog(typeof projectId === "string" && projectId.trim() ? projectId : undefined);
    } catch (error) {
      return reply.code(error instanceof McpContractError ? error.httpStatus : 400).send({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof McpContractError ? { code: error.code } : {}),
      });
    }
  });

  app.get("/api/mcp/ambient-candidates", async () => {
    // Read-only harness-config discovery. Registration stays an explicit
    // operator action through the normal registry command flow.
    const catalog = liveMcpCatalog();
    const registeredNames = new Set(catalog.entries.map((entry) => entry.name));
    return {
      protocol: "spaghedag.ambient-mcp-candidates",
      version: 1,
      candidates: discoverAmbientMcpCandidates({
        trustedRoots: projects().filter((project) => !project.archived).map((project) => project.root),
        registeredNames,
      }),
    };
  });

  app.get("/api/mcp/:serverId", async (req, reply) => {
    const { serverId } = req.params as { serverId: string };
    const { projectId } = req.query as { projectId?: unknown };
    try {
      if (projectId !== undefined && typeof projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string" });
      }
      const catalog = liveMcpCatalog(typeof projectId === "string" && projectId.trim() ? projectId : undefined);
      const server = catalog.entries.find((entry) => entry.serverId === serverId.toLowerCase());
      if (!server) return reply.code(404).send({ error: "MCP server not found" });
      return { protocol: "spaghedag.mcp-server", version: 1, catalogDigest: catalog.digest, server };
    } catch (error) {
      return reply.code(error instanceof McpContractError ? error.httpStatus : 400).send({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof McpContractError ? { code: error.code } : {}),
      });
    }
  });

  app.post("/api/mcp/commands", async (req, reply) => {
    try {
      const envelope = parseMcpRegistryCommand(req.body);
      const result = applyMcpRegistryCommand(envelope);
      const status = result.status === "applied" ? 200 : result.error?.code === "mcp_revision_conflict" ? 409 : 400;
      return reply.code(status).send(result);
    } catch (error) {
      const conflict = error instanceof Error
        && (error.message === "mcp_command_id_conflict" || error.message === "mcp_command_domain_conflict");
      return reply.code(conflict ? 409 : error instanceof McpContractError ? error.httpStatus : 400).send({
        error: conflict ? "commandId is already owned by another command envelope or protocol" : error instanceof Error ? error.message : String(error),
        code: conflict
          ? error instanceof Error && error.message === "mcp_command_domain_conflict"
            ? "mcp_command_domain_conflict"
            : "mcp_command_id_conflict"
          : error instanceof McpContractError ? error.code : "mcp_command_invalid",
      });
    }
  });

  // --- Immutable plugin inspection and registry (execution intentionally absent) ---

  app.post("/api/plugins/inspections", async (req, reply) => {
    try {
      const request = parsePluginInspectionRequest(req.body);
      return reply.code(201).send(inspectPluginBundle(request));
    } catch (error) {
      return reply.code(error instanceof PluginContractError ? error.httpStatus : 400).send({
        error: error instanceof PluginContractError ? error.message : "Plugin inspection failed",
        code: error instanceof PluginContractError ? error.code : "plugin_inspection_failed",
      });
    }
  });

  app.get("/api/plugins/inspections/:inspectionId", async (req, reply) => {
    const { inspectionId } = req.params as { inspectionId: string };
    const inspection = pluginInspectionView(inspectionId);
    if (!inspection) return reply.code(404).send({ error: "Plugin inspection not found", code: "plugin_inspection_not_found" });
    return inspection;
  });

  app.get("/api/plugins", async (req, reply) => {
    const { projectId } = req.query as { projectId?: unknown };
    try {
      if (projectId !== undefined && typeof projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string", code: "plugin_project_invalid" });
      }
      return livePluginCatalog(typeof projectId === "string" && projectId.trim() ? projectId : undefined);
    } catch (error) {
      return reply.code(error instanceof PluginContractError ? error.httpStatus : 400).send({
        error: error instanceof PluginContractError ? error.message : "Plugin catalog failed",
        code: error instanceof PluginContractError ? error.code : "plugin_catalog_failed",
      });
    }
  });

  app.get("/api/plugins/:pluginId/revisions/:revisionId", async (req, reply) => {
    const { pluginId, revisionId } = req.params as { pluginId: string; revisionId: string };
    const { projectId } = req.query as { projectId?: unknown };
    try {
      if (projectId !== undefined && typeof projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string", code: "plugin_project_invalid" });
      }
      return pluginRevisionView(
        pluginId.toLowerCase(),
        revisionId,
        typeof projectId === "string" && projectId.trim() ? projectId : undefined,
      );
    } catch (error) {
      return reply.code(error instanceof PluginContractError ? error.httpStatus : 400).send({
        error: error instanceof PluginContractError ? error.message : "Plugin revision failed",
        code: error instanceof PluginContractError ? error.code : "plugin_revision_failed",
      });
    }
  });

  app.get("/api/plugins/:pluginId", async (req, reply) => {
    const { pluginId } = req.params as { pluginId: string };
    const { projectId } = req.query as { projectId?: unknown };
    try {
      if (projectId !== undefined && typeof projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string", code: "plugin_project_invalid" });
      }
      return pluginDetailView(
        pluginId.toLowerCase(),
        typeof projectId === "string" && projectId.trim() ? projectId : undefined,
      );
    } catch (error) {
      return reply.code(error instanceof PluginContractError ? error.httpStatus : 400).send({
        error: error instanceof PluginContractError ? error.message : "Plugin detail failed",
        code: error instanceof PluginContractError ? error.code : "plugin_detail_failed",
      });
    }
  });

  app.post("/api/plugins/commands", async (req, reply) => {
    try {
      const envelope = parsePluginRegistryCommand(req.body);
      const result = applyPluginRegistryCommand(envelope);
      const status = result.status === "applied"
        ? 200
        : result.error?.code === "plugin_revision_conflict" ? 409 : 400;
      return reply.code(status).send(result);
    } catch (error) {
      const conflict = error instanceof Error && error.message === "plugin_command_id_conflict";
      return reply.code(conflict ? 409 : error instanceof PluginContractError ? error.httpStatus : 400).send({
        error: conflict
          ? "commandId is already bound to a different plugin mutation"
          : error instanceof PluginContractError ? error.message : "Plugin command failed",
        code: conflict
          ? "plugin_command_id_conflict"
          : error instanceof PluginContractError ? error.code : "plugin_command_invalid",
      });
    }
  });

  // --- Reusable provider-neutral agent profile registry ---

  const agentProfileProjectQuery = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.trim()) {
      throw new AgentProfileContractError("agent_profile_project_invalid", "projectId must be a non-empty string");
    }
    projectForRun(value.trim());
    return value.trim();
  };
  const sendAgentProfileError = (reply: FastifyReply, error: unknown): FastifyReply =>
    reply.code(error instanceof AgentProfileContractError ? error.httpStatus : 400).send({
      error: error instanceof AgentProfileContractError ? error.message : "Agent profile request failed",
      code: error instanceof AgentProfileContractError ? error.code : "agent_profile_request_invalid",
    });

  app.get("/api/agent-profiles", async (req, reply) => {
    try {
      const projectId = agentProfileProjectQuery((req.query as { projectId?: unknown }).projectId);
      return liveAgentProfileCatalog(projectId);
    } catch (error) {
      return sendAgentProfileError(reply, error);
    }
  });

  app.get("/api/agent-profiles/commands/:commandId", async (req, reply) => {
    try {
      const result = getAgentProfileCommandResult((req.params as { commandId: string }).commandId);
      return result ?? reply.code(404).send({ error: "Agent profile command not found", code: "agent_profile_command_not_found" });
    } catch (error) {
      return sendAgentProfileError(reply, error);
    }
  });

  app.get("/api/agent-profiles/:profileId/revisions/:revisionId", async (req, reply) => {
    try {
      const { profileId, revisionId } = req.params as { profileId: string; revisionId: string };
      const projectId = agentProfileProjectQuery((req.query as { projectId?: unknown }).projectId);
      return agentProfileRevisionView(profileId, revisionId, projectId);
    } catch (error) {
      return sendAgentProfileError(reply, error);
    }
  });

  app.get("/api/agent-profiles/:profileId", async (req, reply) => {
    try {
      const { profileId } = req.params as { profileId: string };
      const projectId = agentProfileProjectQuery((req.query as { projectId?: unknown }).projectId);
      return agentProfileDetailView(profileId, projectId);
    } catch (error) {
      return sendAgentProfileError(reply, error);
    }
  });

  app.post("/api/agent-profiles/commands", async (req, reply) => {
    try {
      const result = applyAgentProfileRegistryCommand(parseAgentProfileRegistryCommand(req.body));
      const code = result.error?.code;
      const status = result.status === "applied"
        ? 200
        : code === "agent_profile_not_found" || code === "agent_profile_project_not_found"
          ? 404
          : code?.includes("conflict") || code === "agent_profile_revision_stale"
            ? 409
            : 400;
      return reply.code(status).send(result);
    } catch (error) {
      return sendAgentProfileError(reply, error);
    }
  });

  app.get("/api/extensions", async (req, reply) => {
    const query = req.query as { projectId?: unknown; cwd?: unknown };
    try {
      if (query.projectId !== undefined && typeof query.projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string" });
      }
      if (query.cwd !== undefined && typeof query.cwd !== "string") {
        return reply.code(400).send({ error: "cwd must be a string" });
      }
      if (typeof query.projectId === "string" && query.projectId.trim()) {
        const project = projectForRun(query.projectId);
        if (typeof query.cwd === "string" && query.cwd.trim()
          && resolveWorkspaceRoot(query.cwd) !== project.root) {
          return reply.code(409).send({ error: "cwd does not match the selected project's immutable root" });
        }
        return resolveExtensionCatalog({
          cwd: project.root,
          projectTrusted: true,
          workspaceLabel: project.name,
          frozen: false,
        });
      }
      if (typeof query.cwd === "string" && query.cwd.trim()) {
        const cwd = resolveWorkspaceRoot(query.cwd);
        return resolveExtensionCatalog({ cwd, projectTrusted: false, frozen: false });
      }
      return reply.code(400).send({ error: "select a trusted project or provide an explicit cwd" });
    } catch (error) {
      return reply.code(error instanceof ExtensionContractError ? error.httpStatus : 400).send({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ExtensionContractError ? { code: error.code } : {}),
      });
    }
  });

  app.get("/api/extensions/:extensionId", async (req, reply) => {
    const { extensionId } = req.params as { extensionId: string };
    const query = req.query as { projectId?: unknown; cwd?: unknown };
    try {
      if (query.projectId !== undefined && typeof query.projectId !== "string") {
        return reply.code(400).send({ error: "projectId must be a string" });
      }
      if (query.cwd !== undefined && typeof query.cwd !== "string") {
        return reply.code(400).send({ error: "cwd must be a string" });
      }
      if (typeof query.projectId === "string" && query.projectId.trim()) {
        const project = projectForRun(query.projectId);
        if (typeof query.cwd === "string" && query.cwd.trim()
          && resolveWorkspaceRoot(query.cwd) !== project.root) {
          return reply.code(409).send({ error: "cwd does not match the selected project's immutable root" });
        }
        const detail = liveExtensionDetailView({
          cwd: project.root,
          projectTrusted: true,
          workspaceLabel: project.name,
        }, extensionId);
        if (!detail.entry) return reply.code(404).send({ error: "extension not found" });
        return detail;
      }
      if (typeof query.cwd === "string" && query.cwd.trim()) {
        const detail = liveExtensionDetailView({
          cwd: resolveWorkspaceRoot(query.cwd),
          projectTrusted: false,
        }, extensionId);
        if (!detail.entry) return reply.code(404).send({ error: "extension not found" });
        return detail;
      }
      return reply.code(400).send({ error: "select a trusted project or provide an explicit cwd" });
    } catch (error) {
      return reply.code(error instanceof ExtensionContractError ? error.httpStatus : 400).send({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ExtensionContractError ? { code: error.code } : {}),
      });
    }
  });

  app.get("/api/acp/backends", async () => listAcpAdapterProfiles());

  app.get("/api/scheduler", async () => providerScheduler.snapshot());

  app.post("/api/scheduler/:provider/clear", async (req, reply) => {
    const { provider } = req.params as { provider: string };
    if (!["claude", "codex", "kimi", "kimi-api", "glm"].includes(provider)) {
      return reply.code(404).send({ error: "unknown provider" });
    }
    providerScheduler.clear(provider as ProviderId);
    return { ok: true };
  });

  // --- Durable project and model knowledge ---

  app.get("/api/knowledge/overview", async (req) => {
    const { project, q } = req.query as { project?: string; q?: string };
    return knowledgeOverview(project, q);
  });

  app.get("/api/knowledge/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const entry = getKnowledgeEntry(id);
    if (!entry) return reply.code(404).send({ error: "knowledge entry not found" });
    return entry;
  });

  app.post("/api/knowledge", async (req, reply) => {
    const body = req.body as Partial<{
      scope: KnowledgeScope;
      projectKey: string;
      kind: KnowledgeKind;
      title: string;
      body: string;
      tags: string[];
      links: string[];
      confidence: number;
      status: KnowledgeStatus;
    }> | null;
    if (!body || typeof body.title !== "string" || typeof body.body !== "string") {
      return reply.code(400).send({ error: "title and body are required" });
    }
    try {
      return createKnowledgeEntry({
        scope: body.scope,
        projectKey: body.projectKey,
        kind: body.kind,
        title: body.title,
        body: body.body,
        tags: Array.isArray(body.tags) ? body.tags : [],
        links: Array.isArray(body.links) ? body.links : [],
        confidence: body.confidence,
        status: body.status,
      });
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.patch("/api/knowledge/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Record<string, unknown> | null;
    if (!body) return reply.code(400).send({ error: "patch body is required" });
    const patch: Parameters<typeof updateKnowledgeEntry>[1] = {};
    if (typeof body.scope === "string") patch.scope = body.scope as KnowledgeScope;
    if (typeof body.projectKey === "string") patch.projectKey = body.projectKey;
    if (typeof body.kind === "string") patch.kind = body.kind as KnowledgeKind;
    if (typeof body.title === "string") patch.title = body.title;
    if (typeof body.body === "string") patch.body = body.body;
    if (Array.isArray(body.tags)) patch.tags = body.tags.filter((item): item is string => typeof item === "string");
    if (Array.isArray(body.links)) patch.links = body.links.filter((item): item is string => typeof item === "string");
    if (typeof body.confidence === "number") patch.confidence = body.confidence;
    if (typeof body.status === "string") patch.status = body.status as KnowledgeStatus;
    const entry = updateKnowledgeEntry(id, patch);
    if (!entry) return reply.code(404).send({ error: "knowledge entry not found" });
    return entry;
  });

  // Operator correction of run-level competence evidence. The annotate call is
  // the only path that may rewrite historical observations, and every rewrite
  // records its own reason inside the affected rows.
  app.post("/api/learning/observations/annotate", async (req, reply) => {
    const body = req.body as Partial<{ runId: string; outcome: string; reason: string }> | null;
    if (!body || typeof body.runId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.runId)) {
      return reply.code(400).send({ error: "runId must be a UUID" });
    }
    if (body.outcome !== "delivered" && body.outcome !== "advisory" && body.outcome !== "needs_operator") {
      return reply.code(400).send({ error: "outcome must be delivered, advisory, or needs_operator" });
    }
    if (typeof body.reason !== "string" || !body.reason.trim() || Buffer.byteLength(body.reason) > 2_000) {
      return reply.code(400).send({ error: "reason must be a non-empty string of at most 2000 bytes" });
    }
    if (!getActiveRun(body.runId) && !getRun(body.runId)) {
      return reply.code(404).send({ error: "run not found" });
    }
    const updated = finalizeRunObservations(body.runId, body.outcome, { reason: body.reason.trim() });
    return { updated, runId: body.runId, outcome: body.outcome };
  });

  // --- First-class operator workspace tools ---

  app.get("/api/workspace/tree", async (req, reply) => {
    const { cwd, path: requestedPath } = req.query as { cwd?: string; path?: string };
    if (typeof cwd !== "string" || !cwd.trim()) {
      return reply.code(400).send({ error: "select a trusted project before opening workspace files" });
    }
    try {
      return listWorkspace(cwd, requestedPath);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/workspace/file", async (req, reply) => {
    const { cwd, path: requestedPath } = req.query as { cwd?: string; path?: string };
    if (typeof cwd !== "string" || !cwd.trim()) {
      return reply.code(400).send({ error: "select a trusted project before opening workspace files" });
    }
    try {
      return readWorkspaceFile(cwd, requestedPath ?? "");
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/workspace/changes", async (req, reply) => {
    const { cwd } = req.query as { cwd?: string };
    if (typeof cwd !== "string" || !cwd.trim()) {
      return reply.code(400).send({ error: "select a trusted project before inspecting Git changes" });
    }
    try {
      return await getWorkspaceChanges(cwd);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/workspace/diff", async (req, reply) => {
    const { cwd, path: requestedPath } = req.query as { cwd?: string; path?: string };
    if (typeof cwd !== "string" || !cwd.trim()) {
      return reply.code(400).send({ error: "select a trusted project before inspecting Git changes" });
    }
    try {
      return await getWorkspaceDiff(cwd, requestedPath ?? "");
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.post("/api/terminal/sessions", async (req, reply) => {
    const body = req.body as { cwd?: string; cols?: number; rows?: number } | null;
    if (typeof body?.cwd !== "string" || !body.cwd.trim()) {
      return reply.code(400).send({ error: "select a trusted project before opening a terminal" });
    }
    try {
      return terminalManager.create(body?.cwd, body?.cols, body?.rows);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/terminal/sessions/:id/output", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { cursor } = req.query as { cursor?: string };
    try {
      return terminalManager.snapshot(id, cursor === undefined ? 0 : Number(cursor));
    } catch (error) {
      return operatorError(reply, error, 404);
    }
  });

  app.post("/api/terminal/sessions/:id/input", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { data?: string } | null;
    if (typeof body?.data !== "string") return reply.code(400).send({ error: "data is required" });
    try {
      terminalManager.write(id, body.data);
      return { ok: true };
    } catch (error) {
      return operatorError(reply, error, 404);
    }
  });

  app.post("/api/terminal/sessions/:id/resize", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { cols?: number; rows?: number } | null;
    if (!Number.isFinite(body?.cols) || !Number.isFinite(body?.rows)) {
      return reply.code(400).send({ error: "cols and rows are required" });
    }
    try {
      terminalManager.resize(id, body!.cols!, body!.rows!);
      return { ok: true };
    } catch (error) {
      return operatorError(reply, error, 404);
    }
  });

  app.delete("/api/terminal/sessions/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!terminalManager.close(id)) return reply.code(404).send({ error: "terminal session not found" });
    return { ok: true };
  });

  app.post("/api/browser/sessions", async (req, reply) => {
    const body = req.body as { url?: string } | null;
    try {
      return await browserManager.create(body?.url);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/browser/sessions/:id/state", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await browserManager.snapshot(id);
    } catch (error) {
      return operatorError(reply, error, 404);
    }
  });

  app.post("/api/browser/sessions/:id/navigate", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { url?: string } | null;
    if (typeof body?.url !== "string") return reply.code(400).send({ error: "url is required" });
    try {
      return await browserManager.navigate(id, body.url);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.post("/api/browser/sessions/:id/action", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Partial<BrowserAction> | null;
    const allowed = new Set(["click", "double-click", "type", "key", "scroll", "back", "forward", "reload", "inspect", "resize"]);
    if (!body?.type || !allowed.has(body.type)) {
      return reply.code(400).send({ error: "valid browser action type is required" });
    }
    try {
      return await browserManager.act(id, body as BrowserAction);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.delete("/api/browser/sessions/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!await browserManager.close(id)) return reply.code(404).send({ error: "browser session not found" });
    return { ok: true };
  });

  app.get("/api/acp/sessions", async (req) => {
    const { runId } = req.query as { runId?: string };
    return runId ? listPreferredContinuationSessions(runId) : listAgentSessions();
  });

  app.get("/api/approvals", async (req) => {
    const { runId } = req.query as { runId?: string };
    return approvalBroker.list(runId);
  });

  app.post("/api/approvals/:id/resolve", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as unknown;
    if (isTaskCommandRequest(body)) {
      let envelope: TaskCommandEnvelope;
      try {
        envelope = parseTaskCommandEnvelope(body);
        if (envelope.intent.type !== "approval.resolve" || envelope.intent.requestId !== id) {
          return reply.code(400).send({ error: "approval.resolve intent must match the route request" });
        }
      } catch (error) {
        return operatorError(reply, error);
      }
      const existing = getCommand(envelope.commandId);
      if (existing) {
        if (!commandMatches(existing, envelope)) {
          return reply.code(409).send({
            error: "commandId is already bound to a different task, actor, revision, or intent",
            code: "command_id_conflict",
          });
        }
        return sendRecordedCommand(reply, existing, true);
      }
      // Approval/task association is live-only today. Verify it before the
      // durable claim so a forged taskId cannot bind a command to another run.
      const pending = approvalBroker.list().find((item) => item.requestId === id);
      if (!pending) return reply.code(404).send({ error: "approval not found" });
      if (pending.runId !== envelope.taskId) {
        return reply.code(409).send({ error: "command taskId does not own this approval" });
      }
      const command = beginTaskCommand(reply, envelope);
      if (!command) return;
      if (!approvalBroker.resolve(id, envelope.intent.optionId)) {
        return rejectClaimedCommand(
          reply,
          envelope,
          "approval_invalid",
          "approval option is invalid",
          404,
          command.revisionBefore,
        );
      }
      advanceTaskRevision(command.run);
      saveRun(command.run);
      return applyClaimedCommand(reply, command, { ok: true });
    }
    const legacyBody = body as { optionId?: string } | null;
    if (!legacyBody?.optionId || typeof legacyBody.optionId !== "string") {
      return reply.code(400).send({ error: "optionId is required" });
    }
    const pending = approvalBroker.list().find((item) => item.requestId === id);
    if (!approvalBroker.resolve(id, legacyBody.optionId)) {
      return reply.code(404).send({ error: "approval not found or option is invalid" });
    }
    if (pending) {
      const run = getActiveRun(pending.runId) ?? getRun(pending.runId);
      if (run) {
        advanceTaskRevision(run);
        saveRun(run);
      }
    }
    return { ok: true };
  });

  app.post("/api/approvals/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as unknown;
    if (isTaskCommandRequest(body)) {
      let envelope: TaskCommandEnvelope;
      try {
        envelope = parseTaskCommandEnvelope(body);
        if (envelope.intent.type !== "approval.cancel" || envelope.intent.requestId !== id) {
          return reply.code(400).send({ error: "approval.cancel intent must match the route request" });
        }
      } catch (error) {
        return operatorError(reply, error);
      }
      const existing = getCommand(envelope.commandId);
      if (existing) {
        if (!commandMatches(existing, envelope)) {
          return reply.code(409).send({
            error: "commandId is already bound to a different task, actor, revision, or intent",
            code: "command_id_conflict",
          });
        }
        return sendRecordedCommand(reply, existing, true);
      }
      const pending = approvalBroker.list().find((item) => item.requestId === id);
      if (!pending) return reply.code(404).send({ error: "approval not found" });
      if (pending.runId !== envelope.taskId) {
        return reply.code(409).send({ error: "command taskId does not own this approval" });
      }
      const command = beginTaskCommand(reply, envelope);
      if (!command) return;
      if (!approvalBroker.cancel(id)) {
        return rejectClaimedCommand(
          reply,
          envelope,
          "approval_not_found",
          "approval not found",
          404,
          command.revisionBefore,
        );
      }
      advanceTaskRevision(command.run);
      saveRun(command.run);
      return applyClaimedCommand(reply, command, { ok: true });
    }
    const pending = approvalBroker.list().find((item) => item.requestId === id);
    if (!approvalBroker.cancel(id)) {
      return reply.code(404).send({ error: "approval not found" });
    }
    if (pending) {
      const run = getActiveRun(pending.runId) ?? getRun(pending.runId);
      if (run) {
        advanceTaskRevision(run);
        saveRun(run);
      }
    }
    return { ok: true };
  });

  app.get("/api/commands/:commandId", async (req, reply) => {
    const { commandId } = req.params as { commandId: string };
    const record = getCommand(commandId.toLocaleLowerCase());
    if (!record) return reply.code(404).send({ error: "command not found" });
    return {
      ...commandResult(record, false),
      actor: record.actor,
      expectedRevision: record.expectedRevision,
      intent: record.intent,
      httpStatus: record.httpStatus,
      createdAt: new Date(record.createdAt).toISOString(),
      ...(record.completedAt !== undefined
        ? { completedAt: new Date(record.completedAt).toISOString() }
        : {}),
    };
  });

  app.get("/api/templates", async () => TEMPLATES);

  app.get("/api/graphs", async (req, reply) => {
    const { projectId } = req.query as { projectId?: string };
    if (projectId && !getProject(projectId)) return reply.code(404).send({ error: "project not found" });
    return listGraphs(projectId);
  });

  app.post("/api/graphs", async (req, reply) => {
    if (!isGraph(req.body)) {
      return reply.code(400).send({ error: "body must be a graph {id,name,nodes,edges}" });
    }
    const postureProblems = validateGraphPostures(req.body);
    if (postureProblems.length > 0) {
      return reply.code(400).send({ error: `invalid graph postures: ${postureProblems.join("; ")}` });
    }
    try {
      return saveGraphRevision({
        graph: req.body,
        authoredBy: { kind: "operator" },
        reason: typeof req.headers["x-spaghedag-flow-reason"] === "string"
          ? req.headers["x-spaghedag-flow-reason"]
          : undefined,
      }).graph;
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/flow-language", async () => ({
    markdown: describeRoutingLanguage(),
    structure: routingLanguageReferenceStructure(),
  }));

  app.post("/api/flow-fit", async (req, reply) => {
    const body = req.body as { prompt?: unknown; projectId?: unknown } | null;
    if (!body || typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 200_000) {
      return reply.code(400).send({ error: "a bounded non-empty prompt is required" });
    }
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const project = projectId ? getProject(projectId) : undefined;
    if (projectId && !project) return reply.code(404).send({ error: "project not found" });
    return rankFlowsForTask({
      prompt: body.prompt,
      ...(project ? { projectId: project.id, projectKey: project.root } : {}),
    });
  });

  app.get("/api/graphs/:id/evolution", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { projectId } = req.query as { projectId?: string };
    try {
      return flowEvolutionView(id, projectId);
    } catch (error) {
      return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409);
    }
  });

  app.get("/api/graphs/:id/tuning", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { projectId } = req.query as { projectId?: string };
    try {
      return flowEvolutionView(id, projectId).tuning;
    } catch (error) {
      return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409);
    }
  });

  app.post("/api/graphs/:id/tune", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { projectId?: unknown } | null;
    const projectId = typeof body?.projectId === "string" && body.projectId ? body.projectId : undefined;
    try {
      const prompt = buildFlowStewardWorkItem({ graphId: id, projectId, manual: true });
      return { graph: TEMPLATES.find((graph) => graph.id === "flow-steward"), prompt };
    } catch (error) {
      return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409);
    }
  });

  app.post("/api/flow-design", async (req, reply) => {
    const body = req.body as { prompt?: unknown; projectId?: unknown } | null;
    if (!body || typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 200_000
      || typeof body.projectId !== "string" || !body.projectId) {
      return reply.code(400).send({ error: "prompt and projectId are required" });
    }
    try {
      const mcpServers = liveMcpCatalog(body.projectId).entries.map((entry) => ({
        serverId: entry.serverId,
        name: entry.name,
        scope: entry.scope,
        enabled: entry.enabled,
        transport: entry.transport.type,
        readiness: entry.readiness.state,
      }));
      const prompt = buildFlowDesignerWorkItem({ task: body.prompt, projectId: body.projectId, providers: await getProviderInfo(), mcpServers });
      return { graph: TEMPLATES.find((graph) => graph.id === "flow-designer"), prompt };
    } catch (error) {
      return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409);
    }
  });

  app.post("/api/graphs/:id/customize", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { projectId?: unknown } | null;
    if (typeof body?.projectId !== "string" || !body.projectId) return reply.code(400).send({ error: "projectId is required" });
    const base = getGraph(id);
    if (!base) return reply.code(404).send({ error: "flow not found" });
    try {
      const copy = customizeGraphForProject(base, body.projectId);
      return saveGraphRevision({ graph: copy, authoredBy: { kind: "operator" }, reason: `Customized ${base.name} for this project`, patchSummary: `copy-on-write from ${base.id}` });
    } catch (error) {
      return operatorError(reply, error, 409);
    }
  });

  app.post("/api/projects/:projectId/flow-steward-automation", async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const body = req.body as { graphId?: unknown; timezone?: unknown } | null;
    if (typeof body?.graphId !== "string" || !body.graphId) return reply.code(400).send({ error: "graphId is required" });
    if (body.timezone !== undefined && typeof body.timezone !== "string") return reply.code(400).send({ error: "timezone must be a string" });
    try {
      if (typeof body.timezone === "string") normalizeAutomationSchedule({ kind: "cron", expression: "0 3 * * *", timezone: body.timezone });
      const requestedGraph = getGraph(body.graphId);
      if (!requestedGraph) return reply.code(404).send({ error: "flow not found" });
      if (requestedGraph.evolutionExempt) return reply.code(409).send({ error: "meta-flows are steward-exempt" });
      let scheduledGraph = requestedGraph;
      if (requestedGraph.builtin) {
        const copy = customizeGraphForProject(requestedGraph, projectId);
        scheduledGraph = getGraph(copy.id) ?? saveGraphRevision({
          graph: copy,
          authoredBy: { kind: "operator" },
          reason: `Created a project copy of ${requestedGraph.name} for scheduled stewardship`,
          patchSummary: `copy-on-write from ${requestedGraph.id}`,
        }).graph;
      }
      const plan = flowStewardAutomation({
        graphId: scheduledGraph.id,
        projectId,
        ...(typeof body.timezone === "string" ? { timezone: body.timezone } : {}),
      });
      const current = getAutomation(plan.automationId);
      const envelope = parseAutomationCommandEnvelope({
        protocol: "spaghedag.automation-commands",
        version: 1,
        commandId: randomUUID(),
        automationId: plan.automationId,
        expectedRevision: current?.revision ?? 0,
        actor: "flow-steward",
        intent: { type: current ? "automation.update" : "automation.create", definition: plan.definition },
      });
      const at = Date.now();
      const parsed = parseAutomationDefinitionInput(plan.definition, at);
      const prepared = prepareAutomationDefinition({ automationId: plan.automationId, commandId: envelope.commandId, parsed, at });
      const executed = executeAutomationCommand({ envelope, prepared, at });
      kickAutomations();
      return {
        graph: scheduledGraph,
        automation: getAutomation(plan.automationId),
        command: automationCommandResult(executed.command, executed.replayed),
      };
    } catch (error) {
      return automationError(reply, error);
    }
  });

  app.post("/api/flow-proposals/:id/apply", async (req, reply) => {
    const { id } = req.params as { id: string };
    try { return applyFlowProposal(id); }
    catch (error) { return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409); }
  });

  app.post("/api/flow-proposals/:id/dismiss", async (req, reply) => {
    const { id } = req.params as { id: string };
    try { return dismissFlowProposal(id); }
    catch (error) { return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409); }
  });

  app.post("/api/flow-revisions/:id/rollback", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { reason?: unknown } | null;
    try { return rollbackFlowRevision(id, typeof body?.reason === "string" ? body.reason : undefined); }
    catch (error) { return operatorError(reply, error, /not found/.test(error instanceof Error ? error.message : String(error)) ? 404 : 409); }
  });

  app.delete("/api/graphs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!deleteGraph(id)) {
      return reply.code(404).send({ error: "graph not found or is builtin" });
    }
    return { ok: true };
  });

  app.post("/api/runs", async (req, reply) => {
    type StartBody = Partial<{
      graphId: string;
      graph: Graph;
      prompt: string;
      cwd: string;
      projectId: string;
      permissionMode: TaskPermissionMode;
      postureId: string;
      references: unknown;
      extensions: unknown;
      mcp: unknown;
      plugins: unknown;
      agentProfiles: unknown;
    }>;
    let envelope: TaskCommandEnvelope | undefined;
    let body: StartBody | null;
    if (isTaskCommandRequest(req.body)) {
      try {
        envelope = parseTaskCommandEnvelope(req.body);
        if (envelope.intent.type !== "task.start") {
          return reply.code(400).send({ error: "task.start intent is required for this route" });
        }
        if (envelope.expectedRevision !== 0) {
          return reply.code(400).send({ error: "task.start expectedRevision must be 0" });
        }
        if (!isTaskCommandUuid(envelope.taskId)) {
          return reply.code(400).send({ error: "task.start taskId must be a UUID" });
        }
      } catch (error) {
        if (error instanceof McpContractError || error instanceof PluginContractError || error instanceof AgentProfileContractError) {
          return reply.code(error.httpStatus).send({ error: error.message, code: error.code });
        }
        return operatorError(reply, error);
      }
      let claim: ReturnType<typeof claimCommand>;
      try {
        claim = claimCommand(envelope);
      } catch (error) {
        if (error instanceof Error && error.message === "command_id_domain_conflict") {
          return reply.code(409).send({
            error: "commandId is already owned by another command protocol",
            code: "command_id_domain_conflict",
          });
        }
        throw error;
      }
      if (!claim.created) {
        if (!commandMatches(claim.record, envelope)) {
          return reply.code(409).send({
            error: "commandId is already bound to a different task, actor, revision, or intent",
            code: "command_id_conflict",
          });
        }
        const pendingTask = claim.record.status === "pending"
          ? getActiveRun(envelope.taskId) ?? getRun(envelope.taskId)
          : undefined;
        if (claim.record.status === "pending") {
          const existingTask = pendingTask;
          if (existingTask?.createdByCommandId === envelope.commandId) {
            const existingTurn = getLatestTaskTurn(existingTask.id);
            if (!existingTurn) {
              return reply.code(409).send({
                error: "task start admission is missing its durable turn identity",
                code: "task_start_admission_uncertain",
                command: commandResult(claim.record, true),
              });
            }
            if (taskRevision(existingTask) === 0) {
              advanceTaskRevision(existingTask);
              saveRun(existingTask);
            }
            const reconciled = settleCommand(envelope.commandId, {
              status: "applied",
              revisionBefore: 0,
              revisionAfter: taskRevision(existingTask),
              httpStatus: 200,
              result: {
                runId: existingTask.id,
                turnId: existingTurn.turnId,
                referenceIds: existingTask.referenceIds ?? [],
                ...(existingTask.extensions ? { catalogDigest: existingTask.extensions.digest } : {}),
                ...(existingTask.mcp ? { mcpDigest: existingTask.mcp.digest } : {}),
                ...(existingTask.plugins ? { pluginDigest: existingTask.plugins.digest } : {}),
                ...(existingTask.agentProfiles ? { agentProfileDigest: existingTask.agentProfiles.digest } : {}),
                invocationIds: (existingTask.extensionInvocations ?? []).map((invocation) => invocation.invocationId),
              },
            });
            return sendRecordedCommand(reply, reconciled, true);
          }
        }
        if (claim.record.status !== "pending" || pendingTask) {
          return sendRecordedCommand(reply, claim.record, true);
        }
        // A pending command without a durable task may still have a live
        // admission owner between its claim and task creation. Re-entering that
        // window could admit the same provider turn twice, so fail closed until
        // a durable owner/lease protocol exists.
        return reply.code(409).send({
          error: "task start admission is uncertain; inspect the command/task before retrying with a new command",
          code: "task_start_admission_uncertain",
          command: commandResult(claim.record, true),
        });
      }
      const existingTask = getActiveRun(envelope.taskId) ?? getRun(envelope.taskId);
      if (existingTask) {
        return rejectClaimedCommand(
          reply,
          envelope,
          "task_id_conflict",
          "task id already exists",
          409,
          taskRevision(existingTask),
        );
      }
      body = envelope.intent;
    } else {
      body = req.body as StartBody | null;
    }
    if (!body || typeof body.prompt !== "string" || !body.prompt.trim()) {
      if (envelope) {
        return rejectClaimedCommand(reply, envelope, "invalid_prompt", "prompt is required", 400);
      }
      return reply.code(400).send({ error: "prompt is required" });
    }
    let graph: Graph | undefined;
    let graphId = body.graphId ?? "adhoc";
    if (body.graph && isGraph(body.graph)) {
      graph = body.graph;
      graphId = body.graphId ?? body.graph.id;
    } else if (envelope && body.graph !== undefined) {
      return rejectClaimedCommand(
        reply,
        envelope,
        "invalid_graph",
        "intent.graph must be a graph {id,name,nodes,edges}",
        400,
      );
    } else if (body.graphId) {
      graph = getGraph(body.graphId);
    } else {
      graph = getGraph("direct");
      graphId = "direct";
    }
    if (!graph) {
      if (envelope) {
        return rejectClaimedCommand(reply, envelope, "graph_not_found", "graph not found", 404);
      }
      return reply.code(404).send({ error: "graph not found" });
    }
    if (body.cwd !== undefined && typeof body.cwd !== "string") {
      if (envelope) {
        return rejectClaimedCommand(reply, envelope, "invalid_cwd", "cwd must be a string", 400);
      }
      return reply.code(400).send({ error: "cwd must be a string" });
    }
    if (
      body.permissionMode !== undefined
      && !["plan", "ask", "auto", "full"].includes(body.permissionMode)
    ) {
      if (envelope) {
        return rejectClaimedCommand(reply, envelope, "invalid_permission_mode", "permissionMode must be plan, ask, auto, or full", 400);
      }
      return reply.code(400).send({ error: "permissionMode must be plan, ask, auto, or full" });
    }
    if (body.postureId !== undefined && typeof body.postureId !== "string") {
      if (envelope) {
        return rejectClaimedCommand(reply, envelope, "invalid_posture", "postureId must be a string", 400);
      }
      return reply.code(400).send({ error: "postureId must be a string" });
    }
    try {
      let cwd: string;
      let projectId: string | undefined;
      let workspaceLabel: string | undefined;
      let projectRecord: ProjectRecord | undefined;
      if (typeof body.projectId === "string" && body.projectId.trim()) {
        const project = projectForRun(body.projectId);
        projectRecord = project;
        cwd = project.root;
        projectId = project.id;
        workspaceLabel = project.name;
        if (typeof body.cwd === "string" && body.cwd.trim() && resolveWorkspaceRoot(body.cwd) !== project.root) {
          if (envelope) {
            return rejectClaimedCommand(
              reply,
              envelope,
              "project_root_conflict",
              "cwd does not match the selected project's immutable root",
              409,
            );
          }
          return reply.code(409).send({ error: "cwd does not match the selected project's immutable root" });
        }
      } else if (typeof body.cwd === "string" && body.cwd.trim()) {
        // Backward-compatible explicit ad-hoc runs remain safe because the
        // caller supplied the root; implicit fallback to SpagheDAG itself is
        // no longer allowed.
        cwd = resolveWorkspaceRoot(body.cwd);
      } else {
        if (envelope) {
          return rejectClaimedCommand(
            reply,
            envelope,
            "project_required",
            "select a trusted project or provide an explicit cwd",
            400,
          );
        }
        return reply.code(400).send({ error: "select a trusted project or provide an explicit cwd" });
      }
      if (graph.projectId && graph.projectId !== projectId) {
        if (envelope) {
          return rejectClaimedCommand(reply, envelope, "flow_project_conflict", "the selected flow belongs to a different project", 409);
        }
        return reply.code(409).send({ error: "the selected flow belongs to a different project" });
      }
      if (graph.evolutionStatus === "draft") {
        if (envelope) {
          return rejectClaimedCommand(reply, envelope, "flow_draft_inactive", "activate the compiled draft flow before running it", 409);
        }
        return reply.code(409).send({ error: "activate the compiled draft flow before running it" });
      }
      const taskId = envelope?.taskId ?? randomUUID();
      const associationId = envelope?.commandId ?? randomUUID();
      // Freeze provider-neutral instructions and extensions only after the immutable project
      // boundary is selected. Ordinary discovery omissions become durable
      // warnings; a containment violation rejects task admission.
      const instructions = resolveInstructionResolution({ cwd });
      const baseExtensions = resolveExtensionCatalog({
        cwd,
        taskId,
        frozen: true,
        projectTrusted: projectId !== undefined,
        workspaceLabel,
      });
      const pluginSelection = envelope
        ? envelope.intent.type === "task.start" ? envelope.intent.plugins : undefined
        : body.plugins === undefined ? undefined : parsePluginSelection(body.plugins);
      const taskPlugins = resolveTaskPlugins({
        taskId,
        ...(projectId ? { projectId } : {}),
        selection: pluginSelection,
      });
      const extensions = composeExtensionCatalog(
        baseExtensions,
        taskPlugins.extensionDefinitions,
        taskId,
        taskPlugins.catalog.capturedAt,
      );
      const extensionSelection = envelope
        ? envelope.intent.type === "task.start" ? envelope.intent.extensions : undefined
        : body.extensions === undefined ? undefined : parseExtensionSelection(body.extensions);
      if (extensionSelection?.expectedCatalogDigest
        && extensionSelection.expectedCatalogDigest !== baseExtensions.digest) {
        throw new ExtensionContractError(
          "EXTENSION_CATALOG_STALE",
          `Expected base catalog ${extensionSelection.expectedCatalogDigest}, but task admission resolved ${baseExtensions.digest}.`,
          409,
        );
      }
      const composedExtensionSelection = extensionSelection
        ? { ...extensionSelection, expectedCatalogDigest: undefined }
        : undefined;
      const taskExtensionInvocations = resolveExtensionInvocations({
        catalog: extensions,
        prompt: body.prompt,
        associationId,
        selection: composedExtensionSelection,
      });
      const graphExtensions = resolveGraphExtensionInvocations({
        catalog: extensions,
        graph,
        prompt: body.prompt,
        taskId,
        turnId: associationId,
      });
      const mcpSelection = envelope
        ? envelope.intent.type === "task.start" ? envelope.intent.mcp : undefined
        : body.mcp === undefined ? undefined : parseMcpSelection(body.mcp);
      // Inherit policy: ambient harness servers for this project become
      // recorded registry commands, then ride the task's selected set. The
      // operator's explicit "none" still wins.
      let inheritedMcpServerIds: string[] = [];
      let mcpSelectionInput = mcpSelection;
      if (projectRecord?.mcpInheritance === "inherit") {
        const live = liveMcpCatalog(projectRecord.id);
        const ambient = discoverAmbientMcpCandidates({
          trustedRoots: [projectRecord.root],
          registeredNames: new Set(live.entries.map((entry) => entry.name)),
        });
        const inherited = registerAmbientCandidates({ candidates: ambient, projectId: projectRecord.id });
        inheritedMcpServerIds = inherited.registered.map((item) => item.serverId);
        if (inheritedMcpServerIds.length > 0) {
          const fresh = liveMcpCatalog(projectRecord.id);
          if (mcpSelection?.mode === "explicit") {
            mcpSelectionInput = {
              mode: "explicit",
              serverIds: [...new Set([...(mcpSelection.serverIds ?? []), ...inheritedMcpServerIds])],
              expectedCatalogDigest: fresh.digest,
            };
          } else if (mcpSelection?.mode !== "none") {
            mcpSelectionInput = { mode: "enabled", expectedCatalogDigest: fresh.digest };
          }
        }
      }
      const mcp = resolveTaskMcpCatalog({
        taskId,
        ...(projectId ? { projectId } : {}),
        selection: mcpSelectionInput,
        graph,
        pluginEntries: taskPlugins.mcpEntries,
      });
      const unknownFitServer = unknownModelFitMcpServer(graph, mcp);
      if (unknownFitServer) {
        throw new Error(
          `model-fit node "${unknownFitServer.nodeId}" scopes to MCP server "${unknownFitServer.serverId}" that is not in the frozen task catalog`,
        );
      }
      const agentProfileSelection = envelope
        ? envelope.intent.type === "task.start" ? envelope.intent.agentProfiles : undefined
        : body.agentProfiles === undefined ? undefined : parseAgentProfileSelection(body.agentProfiles);
      const agentProfiles = resolveTaskAgentProfiles({
        taskId,
        ...(projectId ? { projectId } : {}),
        graph,
        selection: agentProfileSelection,
        plugins: taskPlugins.catalog,
        extensions,
        mcp,
        providers: await getProviderInfo(),
      });
      const allExtensionInvocations = [...taskExtensionInvocations, ...graphExtensions.invocations];
      const referenceInputs = envelope
        ? envelope.intent.type === "task.start" ? envelope.intent.references ?? [] : []
        : body.references === undefined ? [] : parseTaskReferenceInputs(body.references);
      const references = resolveTaskReferences({
        taskId,
        cwd,
        ...(projectId ? { projectId } : {}),
        association: {
          associationId,
          kind: "task_start",
          ...(envelope ? { commandId: envelope.commandId } : {}),
        },
      }, referenceInputs);
      // Posture patches are plain data the client may already have applied
      // (they set absolute values, so re-application is idempotent); the
      // permission mode rewrites only lane nodes on the frozen graph copy.
      // Unknown posture ids fail closed here.
      const admissionGraph = body.postureId !== undefined
        ? applyGraphPosture(graph, body.postureId)
        : graph;
      const taskGraph = body.permissionMode !== undefined
        ? applyTaskPermissionMode(admissionGraph, body.permissionMode)
        : admissionGraph;
      const record = startRun({
        taskId,
        ...(envelope ? { createdByCommandId: envelope.commandId } : {}),
        graph: taskGraph,
        graphId,
        prompt: body.prompt,
        cwd,
        ...(projectId ? { projectId } : {}),
        ...(body.permissionMode ? { permissionMode: body.permissionMode } : {}),
        ...(body.postureId ? { postureId: body.postureId } : {}),
        ...(references.length ? { referenceIds: references.map((reference) => reference.id) } : {}),
        instructions,
        extensions,
        extensionInvocations: allExtensionInvocations,
        activeExtensionInvocationIds: taskExtensionInvocations.map((record) => record.invocationId),
        activeExtensionImplicit: extensionSelection?.implicit ?? "allow",
        graphExtensionInvocationIds: graphExtensions.byNode,
        mcp,
        plugins: taskPlugins.catalog,
        ...(agentProfiles ? { agentProfiles } : {}),
      });
      const initialTurn = getLatestTaskTurn(record.id);
      if (!initialTurn) throw new Error("durable initial task turn is missing");
      if (envelope) {
        advanceTaskRevision(record);
        saveRun(record);
        const command: ClaimedTaskCommand = { envelope, run: record, revisionBefore: 0 };
        return applyClaimedCommand(reply, command, {
          runId: record.id,
          turnId: initialTurn.turnId,
          referenceIds: references.map((reference) => reference.id),
          catalogDigest: extensions.digest,
          mcpDigest: mcp.digest,
          pluginDigest: taskPlugins.catalog.digest,
          ...(agentProfiles ? { agentProfileDigest: agentProfiles.digest } : {}),
          invocationIds: allExtensionInvocations.map((invocation) => invocation.invocationId),
        });
      }
      return {
        runId: record.id,
        turnId: initialTurn.turnId,
        referenceIds: references.map((reference) => reference.id),
        catalogDigest: extensions.digest,
        mcpDigest: mcp.digest,
        pluginDigest: taskPlugins.catalog.digest,
        ...(agentProfiles ? { agentProfileDigest: agentProfiles.digest } : {}),
        invocationIds: allExtensionInvocations.map((invocation) => invocation.invocationId),
      };
    } catch (error) {
      if (envelope) {
        return rejectClaimedCommand(
          reply,
          envelope,
          error instanceof ExtensionContractError || error instanceof McpContractError || error instanceof PluginContractError || error instanceof AgentProfileContractError ? error.code : "task_start_rejected",
          error instanceof Error ? error.message : String(error),
          error instanceof ExtensionContractError || error instanceof McpContractError || error instanceof PluginContractError || error instanceof AgentProfileContractError ? error.httpStatus : 400,
        );
      }
      return reply.code(error instanceof ExtensionContractError || error instanceof McpContractError || error instanceof PluginContractError || error instanceof AgentProfileContractError ? error.httpStatus : 400).send({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ExtensionContractError || error instanceof McpContractError || error instanceof PluginContractError || error instanceof AgentProfileContractError ? { code: error.code } : {}),
      });
    }
  });

  app.get("/api/runs", async (req, reply) => {
    const query = req.query as { q?: unknown; projectId?: unknown; archived?: unknown };
    if (query.q !== undefined && typeof query.q !== "string") {
      return reply.code(400).send({ error: "q must be a string" });
    }
    if (query.projectId !== undefined && typeof query.projectId !== "string") {
      return reply.code(400).send({ error: "projectId must be a string" });
    }
    if (
      query.archived !== undefined
      && (typeof query.archived !== "string" || !["false", "true", "all"].includes(query.archived))
    ) {
      return reply.code(400).send({ error: "archived must be false, true, or all" });
    }
    const all = listRuns().map((run) => getActiveRun(run.id) ?? run);
    const filtered = filterAndSortRuns(all, {
      ...(query.q !== undefined ? { q: query.q } : {}),
      ...(query.projectId !== undefined ? { projectId: query.projectId } : {}),
      ...(query.archived !== undefined ? { archived: query.archived as ArchivedRunFilter } : {}),
    });
    // In-memory (running) records are authoritative over their disk snapshots.
    return filtered.map(runSummary);
  });

  app.patch("/api/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (isTaskCommandRequest(req.body)) {
      let envelope: TaskCommandEnvelope;
      try {
        envelope = parseCommandForRoute(req.body, id, [
          "task.rename",
          "task.pin",
          "task.archive",
          "task.restore",
        ]);
      } catch (error) {
        return operatorError(reply, error);
      }
      const command = beginTaskCommand(reply, envelope);
      if (!command) return;
      let patch;
      switch (envelope.intent.type) {
        case "task.rename":
          patch = { title: envelope.intent.title };
          break;
        case "task.pin":
          patch = { pinned: envelope.intent.pinned };
          break;
        case "task.archive":
          patch = { archived: true };
          break;
        case "task.restore":
          patch = { archived: false };
          break;
        default:
          return rejectClaimedCommand(
            reply,
            envelope,
            "intent_not_supported",
            "intent is not supported by this route",
            400,
            command.revisionBefore,
          );
      }
      if (patch.archived === true && getActiveRun(id)?.status === "running") {
        return rejectClaimedCommand(
          reply,
          envelope,
          "task_running",
          "cannot archive a currently running task",
          409,
          command.revisionBefore,
        );
      }
      applyRunLifecyclePatch(command.run, patch);
      advanceTaskRevision(command.run);
      saveRun(command.run);
      return applyClaimedCommand(reply, command, runSummary(command.run));
    }
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    try {
      const patch = parseRunLifecyclePatch(req.body);
      if (patch.archived === true && getActiveRun(id)?.status === "running") {
        return reply.code(409).send({ error: "cannot archive a currently running task" });
      }
      applyRunLifecyclePatch(run, patch);
      advanceTaskRevision(run);
      saveRun(run);
      return runSummary(run);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/runs/:id/export", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    const allowed = new Set(run.referenceIds ?? []);
    const references = listTaskReferences(id).filter((reference) => allowed.has(reference.id));
    const uploadIds = new Set(references.flatMap((reference) =>
      reference.provenance.type === "upload" ? [reference.provenance.uploadId] : []));
    const uploads = [...uploadIds].flatMap((uploadId) => {
      const upload = getUpload(uploadId);
      return upload ? [upload] : [];
    });
    const goalsView = getTaskGoalList(id);
    const contextView = getTaskContextView(id);
    let lineageWorkspace: { eligible: boolean; reason?: string } = {
      eligible: false,
      reason: "trusted_project_required",
    };
    if (run.projectId) {
      const project = getProject(run.projectId);
      if (project) {
        try {
          inspectForkWorkspace(run, project);
          lineageWorkspace = { eligible: true };
        } catch (error) {
          lineageWorkspace = {
            eligible: false,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
    const lineage = getTaskLineageView(id, lineageWorkspace);
    const bundle = createTaskExportBundle(
      run,
      listAgentSessions(id),
      new Date(),
      references.map(taskReferenceView),
      uploads,
      listTaskEvents(id),
      extensionExportSnapshot(run),
      {
        ...(goalsView ? {
          goals: {
            view: goalsView,
            details: goalsView.goals.flatMap((goal) => {
              const detail = getTaskGoal(goal.goalId);
              return detail ? [detail] : [];
            }),
          },
        } : {}),
        ...(contextView ? { context: { view: contextView, revisions: listTaskContextRevisions(id) } } : {}),
        ...(lineage ? { lineage } : {}),
      },
    );
    reply.header("Content-Disposition", `attachment; filename="${taskExportFilename(run)}"`);
    return reply.type("application/json; charset=utf-8").send(bundle);
  });

  app.get("/api/runs/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = getActiveRun(id) ?? getRun(id);
    if (!r) return reply.code(404).send({ error: "run not found" });
    return withRunLifecycleDefaults(r); // status + full transcript (events)
  });

  app.get("/api/runs/:id/instructions", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    return instructionResolutionView(run);
  });

  app.get("/api/runs/:id/extensions", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    return extensionCatalogView(run);
  });

  app.get("/api/runs/:id/mcp", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    return taskMcpCatalogView(run);
  });

  app.get("/api/runs/:id/plugins", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    return taskPluginCatalogView(run);
  });

  app.get("/api/runs/:id/agent-profiles", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found", code: "agent_profile_task_not_found" });
    return taskAgentProfileCatalogView(run);
  });

  app.get("/api/runs/:id/hooks", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found", code: "hook_task_not_found" });
    const catalog = taskPluginCatalogView(run);
    const counts = getTaskHookActivationCounts(id);
    return {
      protocol: "spaghedag.task-hooks" as const,
      version: 1 as const,
      taskId: id,
      frozen: catalog.hooks.frozen,
      plan: catalog.hooks,
      activationCounts: {
        total: counts.total,
        prepared: counts.prepared,
        running: counts.running,
        settled: counts.settled,
        needsOperator: counts.needsOperator,
      },
      latestSeq: counts.latestSeq,
    };
  });

  app.get("/api/runs/:id/hooks/activations", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(getActiveRun(id) ?? getRun(id))) {
      return reply.code(404).send({ error: "run not found", code: "hook_task_not_found" });
    }
    const query = req.query as { beforeSeq?: string; afterSeq?: string; limit?: string };
    if (query.beforeSeq !== undefined && query.afterSeq !== undefined) {
      return reply.code(400).send({ error: "beforeSeq and afterSeq are mutually exclusive", code: "hook_cursor_conflict" });
    }
    const parsePositive = (value: string | undefined, maximum?: number): number | undefined => {
      if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined;
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && (maximum === undefined || parsed <= maximum) ? parsed : undefined;
    };
    const beforeSeq = parsePositive(query.beforeSeq);
    const afterSeq = parsePositive(query.afterSeq);
    const limit = query.limit === undefined ? 50 : parsePositive(query.limit, 100);
    if ((query.beforeSeq !== undefined && beforeSeq === undefined)
      || (query.afterSeq !== undefined && afterSeq === undefined)
      || limit === undefined) {
      return reply.code(400).send({ error: "hook activation cursor or limit is invalid", code: "hook_query_invalid" });
    }
    return listTaskHookActivations({ taskId: id, beforeSeq, afterSeq, limit });
  });

  app.get("/api/runs/:id/hooks/activations/:activationId", async (req, reply) => {
    const { id, activationId } = req.params as { id: string; activationId: string };
    if (!(getActiveRun(id) ?? getRun(id))) {
      return reply.code(404).send({ error: "run not found", code: "hook_task_not_found" });
    }
    const detail = getTaskHookActivation(id, activationId);
    if (!detail) return reply.code(404).send({ error: "hook activation not found", code: "hook_activation_not_found" });
    return detail;
  });

  app.get("/api/runs/:id/extensions/:extensionId", async (req, reply) => {
    const { id, extensionId } = req.params as { id: string; extensionId: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    const detail = extensionDetailView(run, extensionId);
    if (!detail.entry) return reply.code(404).send({ error: "extension not found" });
    return detail;
  });

  app.get("/api/runs/:id/extension-invocations", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    return extensionInvocationsView(run);
  });

  app.get("/api/runs/:id/references", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    const allowed = new Set(run.referenceIds ?? []);
    return {
      references: listTaskReferences(id)
        .filter((reference) => allowed.has(reference.id))
        .map(taskReferenceView),
    };
  });

  app.get("/api/runs/:id/events/:seq", async (req, reply) => {
    const { id, seq: rawSeq } = req.params as { id: string; seq: string };
    const seq = parseEventSequence(rawSeq);
    if (seq === undefined) {
      return reply.code(400).send({ error: "event seq must be a positive safe integer", code: "invalid_event_seq" });
    }
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    const event = getTaskEvent(id, seq);
    if (!event || event.taskId !== id) return reply.code(404).send({ error: "task event not found" });
    return event;
  });

  // --- Task-bound Git and file-state checkpoints (command-v1 mutations) ---

  app.get("/api/runs/:id/git/status", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    try {
      return readTaskGitStatus(run, projectBoundToRun(run));
    } catch (error) {
      return gitOperatorError(reply, error);
    }
  });

  app.get("/api/runs/:id/git/diff", async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { path?: unknown; scope?: unknown };
    if (typeof query.path !== "string" || !query.path) {
      return reply.code(400).send({ error: "path is required", code: "invalid_path" });
    }
    const scope = query.scope ?? "both";
    if (scope !== "working" && scope !== "staged" && scope !== "both") {
      return reply.code(400).send({ error: "scope must be working, staged, or both", code: "invalid_scope" });
    }
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    try {
      return readTaskGitDiff(run, projectBoundToRun(run), query.path, scope);
    } catch (error) {
      return gitOperatorError(reply, error);
    }
  });

  app.post("/api/runs/:id/git/discard-preview", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { paths?: unknown; scope?: unknown } | null;
    if (!body || !Array.isArray(body.paths) || !body.paths.every((item): item is string => typeof item === "string")) {
      return reply.code(400).send({ error: "paths must be an array of exact status paths", code: "invalid_paths" });
    }
    if (body.scope !== "working" && body.scope !== "all") {
      return reply.code(400).send({ error: "scope must be working or all", code: "invalid_scope" });
    }
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    try {
      return publicMutationPreview(taskDiscardPreview(run, projectBoundToRun(run), body.paths, body.scope));
    } catch (error) {
      return gitOperatorError(reply, error);
    }
  });

  app.get("/api/runs/:id/file-checkpoints", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    return {
      protocol: "spaghedag.file-checkpoints",
      version: 1,
      taskId: id,
      checkpoints: listFileCheckpoints(id),
    };
  });

  app.get("/api/runs/:id/file-checkpoints/:checkpointId", async (req, reply) => {
    const { id, checkpointId } = req.params as { id: string; checkpointId: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    const bundle = getFileCheckpoint(checkpointId);
    if (!bundle || bundle.checkpoint.taskId !== id) {
      return reply.code(404).send({ error: "file checkpoint not found" });
    }
    const publicLayer = (layer: typeof bundle.payload.manifest[number]["index"]) => {
      const { gitOid: _gitOid, ...view } = layer;
      return view;
    };
    const manifest = bundle.payload.manifest.map((entry) => ({
      ...entry,
      index: publicLayer(entry.index),
      worktree: publicLayer(entry.worktree),
    }));
    const patch = [
      bundle.payload.stagedPatch ? `# Staged snapshot\n${bundle.payload.stagedPatch}` : "",
      bundle.payload.workingPatch ? `# Working snapshot\n${bundle.payload.workingPatch}` : "",
    ].filter(Boolean).join("\n") || "Checkpoint contains clean-state metadata only.";
    return {
      protocol: "spaghedag.file-checkpoint-detail",
      version: 1,
      checkpoint: bundle.checkpoint,
      manifest,
      stagedPatch: bundle.payload.stagedPatch,
      workingPatch: bundle.payload.workingPatch,
      patch,
      patchTruncated: bundle.payload.patchTruncated,
    };
  });

  app.post("/api/runs/:id/file-checkpoints/:checkpointId/restore-preview", async (req, reply) => {
    const { id, checkpointId } = req.params as { id: string; checkpointId: string };
    const body = (req.body ?? {}) as { paths?: unknown };
    if (
      body.paths !== undefined
      && (!Array.isArray(body.paths) || !body.paths.every((item): item is string => typeof item === "string"))
    ) {
      return reply.code(400).send({ error: "paths must be an array of exact checkpoint paths", code: "invalid_paths" });
    }
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    try {
      return publicMutationPreview(taskRestorePreview(
        run,
        projectBoundToRun(run),
        checkpointId,
        body.paths as string[] | undefined,
      ));
    } catch (error) {
      return gitOperatorError(reply, error);
    }
  });

  app.post("/api/runs/:id/file-checkpoints", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isTaskCommandRequest(req.body)) {
      return reply.code(400).send({
        error: "checkpoint creation requires a spaghedag.task-commands v1 command",
        code: "command_required",
      });
    }
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["checkpoint.create"]);
    } catch (error) {
      return operatorError(reply, error);
    }
    const command = beginTaskCommand(reply, envelope);
    if (!command) return;
    try {
      const record = executeCheckpointCreate(command, projectBoundToRun(command.run));
      return sendRecordedCommand(reply, record, false);
    } catch (error) {
      return handleGitCommandFailure(reply, command, error);
    }
  });

  const gitMutationRoutes: Array<{
    route: string;
    intent: TaskCommandIntent["type"];
  }> = [
    { route: "/api/runs/:id/git/stage", intent: "git.stage" },
    { route: "/api/runs/:id/git/unstage", intent: "git.unstage" },
    { route: "/api/runs/:id/git/discard", intent: "git.discard" },
    { route: "/api/runs/:id/git/commit", intent: "git.commit" },
    { route: "/api/runs/:id/file-checkpoints/:checkpointId/restore", intent: "checkpoint.restore-files" },
  ];
  for (const registration of gitMutationRoutes) {
    app.post(registration.route, async (req, reply) => {
      const params = req.params as { id: string; checkpointId?: string };
      if (!isTaskCommandRequest(req.body)) {
        return reply.code(400).send({
          error: "Git/checkpoint mutation requires a spaghedag.task-commands v1 command",
          code: "command_required",
        });
      }
      let envelope: TaskCommandEnvelope;
      try {
        envelope = parseCommandForRoute(req.body, params.id, [registration.intent]);
        if (
          envelope.intent.type === "checkpoint.restore-files"
          && envelope.intent.checkpointId !== params.checkpointId
        ) {
          return reply.code(400).send({ error: "checkpointId must match the route", code: "checkpoint_id_conflict" });
        }
      } catch (error) {
        return operatorError(reply, error);
      }
      const command = beginTaskCommand(reply, envelope);
      if (!command) return;
      try {
        const record = executeGitMutation(command, projectBoundToRun(command.run));
        return sendRecordedCommand(reply, record, false);
      } catch (error) {
        return handleGitCommandFailure(reply, command, error);
      }
    });
  }

  app.get("/api/runs/:id/runtime", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getActiveRun(id) ?? getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    const recovery = assessSchedulerRecovery(id);
    return {
      protocol: "spaghedag.runtime-audit",
      version: 1,
      taskId: id,
      runtime: getTaskRuntime(id) ?? null,
      generations: listExecutionGenerations(id),
      checkpoints: listExecutionCheckpoints(id),
      effects: listEffects(id),
      scheduler: {
        generations: listSchedulerGenerations(id),
        workItems: listSchedulerWorkItems(id),
      },
      recovery,
      warning: recovery.state === "recoverable"
        ? "recovery is available only through an explicit revision-checked task.recover command"
        : `automatic recovery is disabled: ${recovery.reason}`,
    };
  });

  app.get("/api/effects/:effectId/transitions", async (req, reply) => {
    const { effectId } = req.params as { effectId: string };
    const transitions = listEffectTransitions(effectId);
    if (transitions.length === 0) return reply.code(404).send({ error: "effect not found" });
    return {
      protocol: "spaghedag.effect-transitions",
      version: 1,
      effectId,
      transitions,
    };
  });

  // --- Durable V1 task control plane ---

  app.get("/api/runs/:id/goals", async (req, reply) => {
    const { id } = req.params as { id: string };
    const view = getTaskGoalList(id);
    if (!view) return reply.code(404).send({ error: "run not found" });
    return view;
  });

  app.get("/api/runs/:id/goals/:goalId", async (req, reply) => {
    const { id, goalId } = req.params as { id: string; goalId: string };
    const goal = getTaskGoal(goalId);
    if (!goal || goal.taskId !== id) return reply.code(404).send({ error: "goal not found" });
    return goal;
  });

  app.post("/api/runs/:id/goals", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const envelope = parseCommandForRoute(req.body, id, ["goal.set"]);
      if (envelope.intent.type !== "goal.set") throw new Error("goal.set intent is required");
      const result = setGoalCommand(envelope as TaskCommandEnvelope & {
        intent: Extract<TaskCommandIntent, { type: "goal.set" }>;
      });
      return sendRecordedCommand(reply, result.command, result.replayed);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.post("/api/runs/:id/goals/:goalId", async (req, reply) => {
    const { id, goalId } = req.params as { id: string; goalId: string };
    try {
      const envelope = parseCommandForRoute(req.body, id, ["goal.update"]);
      if (envelope.intent.type !== "goal.update" || envelope.intent.goalId !== goalId) {
        return reply.code(400).send({ error: "goal.update goalId must match the route" });
      }
      const result = updateGoalCommand(envelope as TaskCommandEnvelope & {
        intent: Extract<TaskCommandIntent, { type: "goal.update" }>;
      });
      return sendRecordedCommand(reply, result.command, result.replayed);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/runs/:id/context", async (req, reply) => {
    const { id } = req.params as { id: string };
    const view = getTaskContextView(id);
    if (!view) return reply.code(404).send({ error: "run not found" });
    return view;
  });

  app.get("/api/runs/:id/context/revisions/:contextRevisionId", async (req, reply) => {
    const { id, contextRevisionId } = req.params as { id: string; contextRevisionId: string };
    const revision = getTaskContextRevision(contextRevisionId);
    if (!revision || revision.taskId !== id) return reply.code(404).send({ error: "context revision not found" });
    return revision;
  });

  app.post("/api/runs/:id/context/compact", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const envelope = parseCommandForRoute(req.body, id, ["context.compact"]);
      if (envelope.intent.type !== "context.compact") throw new Error("context.compact intent is required");
      const existing = getCommand(envelope.commandId);
      const base = getTaskContextRevision(envelope.intent.baseContextRevisionId);
      if (!existing && base?.taskId === id) {
        await runLifecycleHooks({
          taskId: id,
          event: "PreCompact",
          path: "host_compaction",
          subjectId: `compact:${envelope.commandId}:pre`,
          subject: {
            type: "compact",
            commandId: envelope.commandId,
            phase: "pre",
            contextRevisionId: base.contextRevisionId,
            sourceSha256: base.source.sha256,
          },
          matchKey: "manual",
          scopeKey: `compact:${envelope.commandId}`,
          generation: getTaskRuntime(id)?.generation ?? 0,
          originalInput: { contextRevisionId: base.contextRevisionId, sourceSha256: base.source.sha256 },
          contextRevisionId: base.contextRevisionId,
          observeOnly: true,
        }).catch(() => undefined);
      }
      const result = compactContextCommand(envelope as TaskCommandEnvelope & {
        intent: Extract<TaskCommandIntent, { type: "context.compact" }>;
      });
      if (!existing && result.command.status === "applied") {
        const compacted = getTaskContextRevision(envelope.intent.contextRevisionId);
        if (compacted?.taskId === id) {
          await runLifecycleHooks({
            taskId: id,
            event: "PostCompact",
            path: "host_compaction",
            subjectId: `compact:${envelope.commandId}:post`,
            subject: {
              type: "compact",
              commandId: envelope.commandId,
              phase: "post",
              contextRevisionId: compacted.contextRevisionId,
              sourceSha256: compacted.source.sha256,
            },
            matchKey: "manual",
            scopeKey: `compact:${envelope.commandId}`,
            generation: getTaskRuntime(id)?.generation ?? 0,
            originalInput: { contextRevisionId: compacted.contextRevisionId, sourceSha256: compacted.source.sha256 },
            contextRevisionId: compacted.contextRevisionId,
            observeOnly: true,
          }).catch(() => undefined);
        }
      }
      return sendRecordedCommand(reply, result.command, result.replayed);
    } catch (error) {
      return operatorError(reply, error);
    }
  });

  app.get("/api/runs/:id/lineage", async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = getRun(id);
    if (!run) return reply.code(404).send({ error: "run not found" });
    let workspace: { eligible: boolean; reason?: string } = { eligible: false, reason: "trusted_project_required" };
    if (run.projectId) {
      const project = getProject(run.projectId);
      if (project) {
        try {
          inspectForkWorkspace(run, project);
          workspace = { eligible: true };
        } catch (error) {
          workspace = { eligible: false, reason: error instanceof Error ? error.message : String(error) };
        }
      }
    }
    return getTaskLineageView(id, workspace);
  });

  app.post("/api/runs/:id/forks", async (req, reply) => {
    const { id } = req.params as { id: string };
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["task.fork"]);
      if (envelope.intent.type !== "task.fork") throw new Error("task.fork intent is required");
    } catch (error) {
      return operatorError(reply, error);
    }
    const existing = getCommand(envelope.commandId);
    if (existing && existing.status !== "pending") {
      if (!commandMatches(existing, envelope)) {
        return reply.code(409).send({ error: "command id conflict", code: "command_id_conflict" });
      }
      return sendRecordedCommand(reply, existing, true);
    }
    const forkEnvelope = envelope as TaskCommandEnvelope & {
      intent: Extract<TaskCommandIntent, { type: "task.fork" }>;
    };
    const rejectPreflight = (code: string, message: string, status = 409): FastifyReply => {
      const rejected = rejectTaskForkCommand(forkEnvelope, code, message, status);
      return sendRecordedCommand(reply, rejected.command, rejected.replayed);
    };
    const run = getRun(id);
    if (!run) return rejectPreflight("task_not_found", "run not found", 404);
    const project = run.projectId ? getProject(run.projectId) : undefined;
    if (!project) return rejectPreflight("trusted_project_required", "fork requires a trusted project");
    let workspace: ReturnType<typeof forkWorkspacePlan>;
    try {
      workspace = forkWorkspacePlan(run, project, forkEnvelope.intent.childTaskId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : error instanceof Error ? error.message : "fork_workspace_ineligible";
      return rejectPreflight(code, message);
    }
    const prepared = prepareTaskForkCommand({
      envelope: forkEnvelope,
      workspace,
    });
    if (prepared.command.status !== "pending" || !prepared.preparation) {
      return sendRecordedCommand(reply, prepared.command, prepared.replayed);
    }
    try {
      materializeForkWorkspace({ ...workspace, ...prepared.preparation });
      const completed = completeTaskForkCommand(envelope.commandId);
      return sendRecordedCommand(reply, completed.command, completed.replayed);
    } catch (error) {
      const pending = markTaskForkUncertain(
        envelope.commandId,
        error instanceof Error ? error.message : String(error),
      );
      return sendRecordedCommand(reply, pending, prepared.replayed);
    }
  });

  app.get("/api/runs/:id/control", async (req, reply) => {
    const { id } = req.params as { id: string };
    const control = getLiveTaskControlView(id);
    if (!control) return reply.code(404).send({ error: "run not found" });
    return control;
  });

  app.post("/api/runs/:id/prompts", async (req, reply) => {
    const { id } = req.params as { id: string };
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["prompt.enqueue"]);
    } catch (error) {
      return operatorError(reply, error);
    }
    if (envelope.intent.type !== "prompt.enqueue") {
      return reply.code(400).send({ error: "prompt.enqueue intent is required" });
    }
    const existing = getCommand(envelope.commandId);
    if (existing) {
      if (!commandMatches(existing, envelope)) {
        return reply.code(409).send({
          error: "commandId is already bound to a different task, actor, revision, or intent",
          code: "command_id_conflict",
        });
      }
      const replay = enqueuePromptCommand({
        envelope: envelope as TaskCommandEnvelope & {
          intent: Extract<TaskCommandIntent, { type: "prompt.enqueue" }>;
        },
        referenceIds: [],
        extensionInvocations: [],
        activeExtensionInvocationIds: [],
        graphExtensionInvocationIds: {},
        extensionImplicit: "deny",
      });
      if (replay.command.status === "applied") kickPromptQueue(id);
      return sendRecordedCommand(reply, replay.command, replay.replayed);
    }
    const run = getRun(id);
    if (!run) {
      const result = enqueuePromptCommand({
        envelope: envelope as TaskCommandEnvelope & {
          intent: Extract<TaskCommandIntent, { type: "prompt.enqueue" }>;
        },
        referenceIds: [],
        extensionInvocations: [],
        activeExtensionInvocationIds: [],
        graphExtensionInvocationIds: {},
        extensionImplicit: "deny",
      });
      return sendRecordedCommand(reply, result.command, result.replayed);
    }
    try {
      const references = resolveTaskReferences({
        taskId: id,
        cwd: run.cwd!,
        ...(run.projectId ? { projectId: run.projectId } : {}),
        association: {
          associationId: envelope.commandId,
          kind: "prompt_enqueue",
          commandId: envelope.commandId,
          nodeId: envelope.intent.nodeId,
        },
      }, envelope.intent.references);
      if (!run.extensions && envelope.intent.extensions !== undefined) {
        throw new ExtensionContractError(
          "EXTENSION_CATALOG_NOT_FROZEN",
          "This legacy task has no frozen extension catalog; start a new task to invoke an extension.",
          409,
        );
      }
      const extensionInvocations = run.extensions
        ? resolveExtensionInvocations({
            catalog: run.extensions,
            prompt: envelope.intent.prompt,
            associationId: envelope.commandId,
            selection: envelope.intent.extensions,
          })
        : [];
      const graphExtensions = run.extensions
        ? resolveGraphNodeExtensionInvocations({
            catalog: run.extensions,
            graph: run.graph,
            nodeId: envelope.intent.nodeId,
            prompt: envelope.intent.prompt,
            taskId: id,
            turnId: envelope.commandId,
          })
        : { invocations: [], byNode: {} };
      const allInvocations = [...extensionInvocations, ...graphExtensions.invocations];
      const result = enqueuePromptCommand({
        envelope: envelope as TaskCommandEnvelope & {
          intent: Extract<TaskCommandIntent, { type: "prompt.enqueue" }>;
        },
        referenceIds: references.map((reference) => reference.id),
        extensionInvocations: allInvocations,
        activeExtensionInvocationIds: extensionInvocations.map((invocation) => invocation.invocationId),
        graphExtensionInvocationIds: graphExtensions.byNode,
        extensionImplicit: envelope.intent.extensions?.implicit ?? (run.extensions ? "allow" : "deny"),
      });
      if (result.command.status === "applied") kickPromptQueue(id);
      return sendRecordedCommand(reply, result.command, result.replayed);
    } catch (error) {
      if (error instanceof Error && error.message === "command_id_domain_conflict") {
        return reply.code(409).send({
          error: "commandId is already owned by another command protocol",
          code: "command_id_domain_conflict",
        });
      }
      const claim = claimCommand(envelope);
      if (!claim.created) {
        if (!commandMatches(claim.record, envelope)) {
          return reply.code(409).send({ error: "command id conflict", code: "command_id_conflict" });
        }
        return sendRecordedCommand(reply, claim.record, true);
      }
      const currentRevision = taskRevision(getRun(id) ?? run);
      const rejected = settleCommand(envelope.commandId, {
        status: "rejected",
        revisionBefore: currentRevision,
        revisionAfter: currentRevision,
        httpStatus: error instanceof ExtensionContractError ? error.httpStatus : 409,
        error: {
          code: error instanceof ExtensionContractError ? error.code : "prompt_enqueue_rejected",
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return sendRecordedCommand(reply, rejected, false);
    }
  });

  app.post("/api/runs/:id/prompts/:queueItemId/cancel", async (req, reply) => {
    const { id, queueItemId } = req.params as { id: string; queueItemId: string };
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["prompt.cancel"]);
      if (envelope.intent.type !== "prompt.cancel" || envelope.intent.queueItemId !== queueItemId) {
        return reply.code(400).send({ error: "prompt.cancel queueItemId must match the route" });
      }
      const result = cancelPromptCommand(envelope);
      return sendRecordedCommand(reply, result.command, result.replayed);
    } catch (error) {
      return operatorError(reply, error, 409);
    }
  });

  for (const registration of [
    { path: "/api/runs/:id/queue/pause", intent: "queue.pause" as const },
    { path: "/api/runs/:id/queue/resume", intent: "queue.resume" as const },
  ]) {
    app.post(registration.path, async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const envelope = parseCommandForRoute(req.body, id, [registration.intent]);
        const result = setQueueModeCommand(envelope);
        if (registration.intent === "queue.resume" && result.command.status === "applied") {
          kickPromptQueue(id);
        }
        return sendRecordedCommand(reply, result.command, result.replayed);
      } catch (error) {
        return operatorError(reply, error, 409);
      }
    });
  }

  app.post("/api/runs/:id/turns/:turnId/interrupt", async (req, reply) => {
    const { id, turnId } = req.params as { id: string; turnId: string };
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["turn.interrupt"]);
      if (envelope.intent.type !== "turn.interrupt" || envelope.intent.turnId !== turnId) {
        return reply.code(400).send({ error: "turn.interrupt turnId must match the route" });
      }
      const result = requestTurnInterruptCommand(envelope);
      const noOp = typeof result.command.result === "object"
        && result.command.result !== null
        && (result.command.result as { noOp?: unknown }).noOp === true;
      if (result.command.status === "applied" && !result.replayed && !noOp) {
        interruptTaskTurn(id, turnId, envelope.commandId);
      }
      return sendRecordedCommand(reply, result.command, result.replayed);
    } catch (error) {
      return operatorError(reply, error, 409);
    }
  });

  app.post("/api/runs/:id/turns/:turnId/steer", async (req, reply) => {
    const { id, turnId } = req.params as { id: string; turnId: string };
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["turn.steer"]);
      if (envelope.intent.type !== "turn.steer" || envelope.intent.turnId !== turnId) {
        return reply.code(400).send({ error: "turn.steer turnId must match the route" });
      }
    } catch (error) {
      return operatorError(reply, error);
    }
    const steerEnvelope = envelope as TaskCommandEnvelope & {
      intent: Extract<TaskCommandIntent, { type: "turn.steer" }>;
    };
    try {
      const target = acpRuntime.getSteerTarget(id, turnId, steerEnvelope.intent.nodeId);
      const prepared = prepareTaskTurnSteerCommand({
        envelope: steerEnvelope,
        ...(target ? { target } : {}),
      });
      // Exact replay (including a pending/uncertain receipt) is observation
      // only. Never let a duplicate HTTP request cross the adapter boundary.
      if (!prepared.shouldDispatch || prepared.replayed || !prepared.target) {
        return sendRecordedCommand(reply, prepared.command, prepared.replayed);
      }
      synchronizeActiveRun(id);
      const promptBytes = Buffer.from(steerEnvelope.intent.prompt, "utf8");
      let hookGate;
      try {
        hookGate = await runLifecycleHooks({
          taskId: id,
          event: "UserPromptSubmit",
          path: "provider_prompt",
          subjectId: `prompt:turn_steer:${envelope.commandId}`,
          subject: {
            type: "prompt",
            associationId: envelope.commandId,
            source: "turn_steer",
            prompt: steerEnvelope.intent.prompt,
            promptSha256: createHash("sha256").update(promptBytes).digest("hex"),
            promptBytes: promptBytes.byteLength,
          },
          matchKey: "turn_steer",
          scopeKey: `turn:${turnId}`,
          generation: prepared.target.generation,
          originalInput: steerEnvelope.intent.prompt,
          turnId,
          nodeId: prepared.target.nodeId,
          logicalSessionId: prepared.target.sessionId,
          sessionGeneration: prepared.target.generation,
          dispatchId: prepared.target.dispatchId,
          provider: prepared.target.backend,
        });
      } catch {
        const rejected = rejectTaskTurnSteer(
          envelope.commandId,
          "steer_hook_failed",
          "the frozen prompt hook gate did not settle safely; no adapter request was sent",
        );
        return sendRecordedCommand(reply, rejected.command, false);
      }
      if (hookGate.needsOperator || !hookGate.allowed) {
        const code = hookGate.needsOperator
          ? "steer_hook_needs_operator"
          : "steer_hook_denied";
        const rejected = rejectTaskTurnSteer(
          envelope.commandId,
          code,
          "the frozen prompt hook gate rejected steering; no adapter request was sent",
        );
        return sendRecordedCommand(reply, rejected.command, false);
      }
      const effectivePrompt = hookGate.contexts.length > 0
        ? `${hookGate.contexts.join("\n\n")}\n\n${steerEnvelope.intent.prompt}`
        : steerEnvelope.intent.prompt;
      if (effectivePrompt !== steerEnvelope.intent.prompt) {
        if (!hookGate.activationId) {
          const rejected = rejectTaskTurnSteer(
            envelope.commandId,
            "steer_hook_failed",
            "the hook-modified steer payload has no durable activation identity; no adapter request was sent",
          );
          return sendRecordedCommand(reply, rejected.command, false);
        }
        const effectiveBytes = Buffer.from(effectivePrompt, "utf8");
        bindTaskTurnSteerEffectivePrompt(envelope.commandId, {
          hookActivationId: hookGate.activationId,
          effectivePromptSha256: createHash("sha256").update(effectiveBytes).digest("hex"),
          effectivePromptBytes: effectiveBytes.byteLength,
        });
      }
      let crossedDispatchBoundary = false;
      let response: unknown;
      try {
        response = await acpRuntime.steerExact(
          target!,
          effectivePrompt,
          (prompt) => {
            markTaskTurnSteerDispatched(envelope.commandId, prepared.target!, prompt);
            crossedDispatchBoundary = true;
          },
        );
      } catch (error) {
        if (crossedDispatchBoundary) {
          const uncertain = markTaskTurnSteerUncertain(
            envelope.commandId,
            "adapter request failed after the durable steering dispatch boundary",
          );
          return sendRecordedCommand(reply, uncertain.command, false);
        }
        const code = error instanceof AcpSteerPreDispatchError
          ? error.code
          : "steer_target_changed";
        const rejected = rejectTaskTurnSteer(
          envelope.commandId,
          code,
          "the exact live provider dispatch changed before steering; no adapter request was sent",
        );
        return sendRecordedCommand(reply, rejected.command, false);
      }
      const value = typeof response === "object" && response !== null && !Array.isArray(response)
        ? response as Record<string, unknown>
        : undefined;
      if (value?.outcome === "injected" && Object.keys(value).every((key) => key === "outcome")) {
        const injected = settleTaskTurnSteerInjected(envelope.commandId);
        synchronizeActiveRun(id);
        return sendRecordedCommand(reply, injected.command, false);
      }
      if (
        value?.outcome === "promptRequired"
        && value.reason === "noRunningTurn"
        && Object.keys(value).every((key) => key === "outcome" || key === "reason")
      ) {
        const rejected = rejectTaskTurnSteer(
          envelope.commandId,
          "steer_prompt_required",
          "the adapter proved there was no running provider turn; no text was injected",
          { outcome: "promptRequired" },
        );
        return sendRecordedCommand(reply, rejected.command, false);
      }
      // `startedNewTurn`, malformed payloads, or unknown adapter outcomes are
      // not proof that the text was not accepted. Never retry or queue them.
      const uncertain = markTaskTurnSteerUncertain(
        envelope.commandId,
        "adapter returned a non-contract steering outcome after dispatch",
      );
      return sendRecordedCommand(reply, uncertain.command, false);
    } catch (error) {
      if (error instanceof Error && error.message.includes("commandId is already bound")) {
        return reply.code(409).send({ error: error.message, code: "command_id_conflict" });
      }
      return operatorError(reply, error, 409);
    }
  });

  app.post("/api/runs/:id/stop", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (isTaskCommandRequest(req.body)) {
      let envelope: TaskCommandEnvelope;
      try {
        envelope = parseCommandForRoute(req.body, id, ["task.stop"]);
      } catch (error) {
        return operatorError(reply, error);
      }
      if (!getActiveRun(id)) {
        try {
          const result = stopHookBlockedTaskCommand(envelope);
          return sendRecordedCommand(reply, result.command, result.replayed);
        } catch (error) {
          return operatorError(reply, error, 409);
        }
      }
      const command = beginTaskCommand(reply, envelope);
      if (!command) return;
      if (!stopRun(id)) {
        return rejectClaimedCommand(
          reply,
          envelope,
          "task_not_running",
          "run not running (or unknown id)",
          409,
          command.revisionBefore,
        );
      }
      advanceTaskRevision(command.run);
      saveRun(command.run);
      return applyClaimedCommand(reply, command, { ok: true });
    }
    if (!stopRun(id)) {
      return reply.code(409).send({ error: "run not running (or unknown id)" });
    }
    const run = getActiveRun(id) ?? getRun(id);
    if (run) {
      advanceTaskRevision(run);
      saveRun(run);
    }
    return { ok: true };
  });

  app.post("/api/runs/:id/recover", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isTaskCommandRequest(req.body)) {
      return reply.code(400).send({
        error: "task recovery requires a spaghedag.task-commands v1 task.recover command",
        code: "command_required",
      });
    }
    let envelope: TaskCommandEnvelope;
    try {
      envelope = parseCommandForRoute(req.body, id, ["task.recover"]);
    } catch (error) {
      return operatorError(reply, error);
    }
    const command = beginTaskCommand(reply, envelope);
    if (!command) return;
    const assessment = assessSchedulerRecovery(id);
    if (assessment.state !== "recoverable") {
      return rejectClaimedCommand(
        reply,
        envelope,
        assessment.state === "needs_operator" ? "recovery_needs_operator" : "recovery_unavailable",
        assessment.reason,
        409,
        command.revisionBefore,
      );
    }
    try {
      recoverDeterministicRun(id, envelope.commandId);
      const applied = getCommand(envelope.commandId);
      if (!applied || applied.status !== "applied") {
        throw new Error("atomic task.recover receipt is missing");
      }
      return sendRecordedCommand(reply, applied, false);
    } catch (error) {
      const recorded = getCommand(envelope.commandId);
      if (recorded?.status === "applied") return sendRecordedCommand(reply, recorded, false);
      return rejectClaimedCommand(
        reply,
        envelope,
        "recovery_rejected",
        error instanceof Error ? error.message : String(error),
        409,
        command.revisionBefore,
      );
    }
  });

  app.post("/api/runs/:id/nodes/:nodeId/turns", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const body = req.body as unknown;
    if (isTaskCommandRequest(body)) {
      let envelope: TaskCommandEnvelope;
      try {
        envelope = parseCommandForRoute(body, id, ["turn.continue"]);
        if (envelope.intent.type !== "turn.continue" || envelope.intent.nodeId !== nodeId) {
          return reply.code(400).send({ error: "turn.continue nodeId must match the route node" });
        }
      } catch (error) {
        return operatorError(reply, error);
      }
      const command = beginTaskCommand(reply, envelope);
      if (!command) return;
      try {
        const references = resolveTaskReferences({
          taskId: id,
          cwd: command.run.cwd!,
          ...(command.run.projectId ? { projectId: command.run.projectId } : {}),
          association: {
            associationId: envelope.commandId,
            kind: "turn_continue",
            commandId: envelope.commandId,
            nodeId,
          },
        }, envelope.intent.type === "turn.continue" ? envelope.intent.references : undefined);
        const extensionSelection = envelope.intent.type === "turn.continue"
          ? envelope.intent.extensions
          : undefined;
        if (!command.run.extensions && extensionSelection !== undefined) {
          throw new ExtensionContractError(
            "EXTENSION_CATALOG_NOT_FROZEN",
            "This legacy task has no frozen extension catalog; start a new task to invoke an extension.",
            409,
          );
        }
        const extensionInvocations = command.run.extensions
          ? resolveExtensionInvocations({
              catalog: command.run.extensions,
              prompt: envelope.intent.prompt,
              associationId: envelope.commandId,
              selection: extensionSelection,
            })
          : [];
        const graphExtensions = command.run.extensions
          ? resolveGraphNodeExtensionInvocations({
              catalog: command.run.extensions,
              graph: command.run.graph,
              nodeId,
              prompt: envelope.intent.prompt,
              taskId: command.run.id,
              turnId: envelope.commandId,
            })
          : { invocations: [], byNode: {} };
        const run = startAcpContinuation({
          runId: id,
          nodeId,
          prompt: envelope.intent.prompt,
          references,
          extensionInvocations,
          graphExtensionInvocations: graphExtensions.invocations,
          graphExtensionInvocationIds: graphExtensions.byNode,
          extensionImplicit: extensionSelection?.implicit ?? (command.run.extensions ? "allow" : "deny"),
        });
        const directTurn = getLatestTaskTurn(id);
        if (!directTurn) throw new Error("durable continuation turn is missing");
        command.run = run;
        advanceTaskRevision(run);
        saveRun(run);
        return applyClaimedCommand(reply, command, {
          runId: id,
          turnId: directTurn.turnId,
          nodeId,
          referenceIds: references.map((reference) => reference.id),
          ...(run.extensions ? { catalogDigest: run.extensions.digest } : {}),
          invocationIds: [...extensionInvocations, ...graphExtensions.invocations]
            .map((invocation) => invocation.invocationId),
        }, 202);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = error instanceof ExtensionContractError
          ? error.httpStatus
          : message === "run not found" ? 404 : 409;
        return rejectClaimedCommand(
          reply,
          envelope,
          error instanceof ExtensionContractError ? error.code : "continuation_rejected",
          message,
          status,
          command.revisionBefore,
        );
      }
    }
    const legacyBody = body as { prompt?: string; references?: unknown; extensions?: unknown } | null;
    if (!legacyBody?.prompt || typeof legacyBody.prompt !== "string" || !legacyBody.prompt.trim()) {
      return reply.code(400).send({ error: "prompt is required" });
    }
    try {
      const current = getActiveRun(id) ?? getRun(id);
      if (!current) return reply.code(404).send({ error: "run not found" });
      const inputs = legacyBody.references === undefined ? [] : parseTaskReferenceInputs(legacyBody.references);
      const references = resolveTaskReferences({
        taskId: id,
        cwd: current.cwd!,
        ...(current.projectId ? { projectId: current.projectId } : {}),
        association: {
          associationId: randomUUID(),
          kind: "turn_continue",
          nodeId,
        },
      }, inputs);
      const extensionSelection = legacyBody.extensions === undefined
        ? undefined
        : parseExtensionSelection(legacyBody.extensions);
      if (!current.extensions && extensionSelection !== undefined) {
        throw new ExtensionContractError(
          "EXTENSION_CATALOG_NOT_FROZEN",
          "This legacy task has no frozen extension catalog; start a new task to invoke an extension.",
          409,
        );
      }
      const associationId = references[0]?.association.associationId ?? randomUUID();
      const extensionInvocations = current.extensions
        ? resolveExtensionInvocations({
            catalog: current.extensions,
            prompt: legacyBody.prompt.trim(),
            associationId,
            selection: extensionSelection,
          })
        : [];
      const graphExtensions = current.extensions
        ? resolveGraphNodeExtensionInvocations({
            catalog: current.extensions,
            graph: current.graph,
            nodeId,
            prompt: legacyBody.prompt.trim(),
            taskId: current.id,
            turnId: associationId,
          })
        : { invocations: [], byNode: {} };
      const run = startAcpContinuation({
        runId: id,
        nodeId,
        prompt: legacyBody.prompt.trim(),
        references,
        extensionInvocations,
        graphExtensionInvocations: graphExtensions.invocations,
        graphExtensionInvocationIds: graphExtensions.byNode,
        extensionImplicit: extensionSelection?.implicit ?? (current.extensions ? "allow" : "deny"),
      });
      const directTurn = getLatestTaskTurn(id);
      if (!directTurn) throw new Error("durable continuation turn is missing");
      advanceTaskRevision(run);
      saveRun(run);
      return reply.code(202).send({
        runId: id,
        turnId: directTurn.turnId,
        nodeId,
        referenceIds: references.map((reference) => reference.id),
        ...(run.extensions ? { catalogDigest: run.extensions.digest } : {}),
        invocationIds: [...extensionInvocations, ...graphExtensions.invocations]
          .map((invocation) => invocation.invocationId),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof ExtensionContractError
        ? error.httpStatus
        : message === "run not found" ? 404 : 409;
      return reply.code(status).send({
        error: message,
        ...(error instanceof ExtensionContractError ? { code: error.code } : {}),
      });
    }
  });

  app.post("/api/runs/:id/nodes/:nodeId/session/close", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const sessionKeys = new Set([
      `${id}:${nodeId}`,
      ...listAgentSessions(id)
        .filter((session) => session.nodeId === nodeId)
        .map((session) => session.key),
    ]);
    let disposed = false;
    for (const key of sessionKeys) disposed = acpRuntime.dispose(key) || disposed;
    if (!disposed) {
      return reply.code(404).send({ error: "live ACP session not found" });
    }
    return { ok: true };
  });

  // --- Durable v1 task events: ws://host/ws/tasks/:taskId/events ---

  app.get("/ws/automations/events", { websocket: true }, (socket: WebSocket, req) => {
    const { afterCursor, follow } = req.query as { afterCursor?: string; follow?: string };
    attachAutomationEventStream(socket, undefined, afterCursor, follow);
  });

  app.get("/ws/automations/:automationId/events", { websocket: true }, (socket: WebSocket, req) => {
    const { automationId } = req.params as { automationId: string };
    const { afterSeq, follow } = req.query as { afterSeq?: string; follow?: string };
    attachAutomationEventStream(socket, automationId.toLowerCase(), afterSeq, follow);
  });

  app.get("/ws/tasks/:taskId/events", { websocket: true }, (socket: WebSocket, req) => {
    const { taskId } = req.params as { taskId: string };
    const { afterSeq, follow } = req.query as { afterSeq?: string; follow?: string };
    attachTaskEventStream(socket, taskId, afterSeq, parseFollow(follow), {
      getTask: getRun,
      listTaskEvents,
      subscribe: subscribeTaskEvents,
    });
  });

  // --- WebSocket: ws://host/ws/runs/:runId ---

  app.get("/ws/runs/:runId", { websocket: true }, (socket: WebSocket, req) => {
    const { runId } = req.params as { runId: string };
    const { after } = req.query as { after?: string };
    const send = (obj: unknown): void => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(obj));
    };

    const live = getActiveRun(runId);
    const persisted = live ?? getRun(runId);
    if (!persisted) {
      send({ type: "error", message: "run not found" });
      socket.close();
      return;
    }

    // Subscribe before taking the replay snapshot. The old backlog-then-
    // subscribe order had a small but real gap where a fast model event could
    // be durably stored yet never reach this client. JavaScript runs the
    // snapshot/send block synchronously; the buffer is an additional guard for
    // future async transports.
    let replaying = true;
    const pending: RunRecord["events"] = [];
    const unsubscribe = live?.status === "running"
      ? subscribe(runId, (event) => {
          if (replaying) pending.push(event);
          else send(event);
        })
      : () => undefined;
    const requestedCursor = Number(after ?? 0);
    const cursor = Number.isSafeInteger(requestedCursor) && requestedCursor >= 0
      ? Math.min(requestedCursor, persisted.events.length)
      : 0;
    const snapshot = persisted.events.slice(cursor);
    for (const event of snapshot) send(event);
    replaying = false;
    for (const event of pending) {
      if (!snapshot.includes(event)) send(event);
    }
    if (!live || live.status !== "running") {
      unsubscribe();
      socket.close();
      return;
    }
    socket.on("close", unsubscribe);
  });

  await app.listen({ host: HOST, port: PORT });
  for (const taskId of interrupted) kickPromptQueue(taskId);
  if (interrupted.length > 0) {
    app.log.warn({ runIds: interrupted }, "reconciled task execution state after server restart");
  }
  app.log.info(`SpagheDAG server listening on http://${HOST}:${PORT}`);

  let schedulerTicking = false;
  const schedulerTimer = setInterval(() => {
    if (schedulerTicking) return;
    schedulerTicking = true;
    try {
      automationScheduler.tick();
    } catch (error) {
      app.log.error({ error }, "automation scheduler tick failed");
    } finally {
      schedulerTicking = false;
    }
  }, 1_000);
  schedulerTimer.unref();
  automationScheduler.tick();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(schedulerTimer);
    automationScheduler.stop();
    await shutdownActiveRuns();
    await acpRuntime.shutdown();
    terminalManager.shutdown();
    await browserManager.shutdown();
    await app.close();
    automationProcessLock.release();
    try {
      if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(pidFile);
    } catch { /* pidfile already replaced or removed */ }
  };
  const onSignal = (): void => {
    void shutdown().finally(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
