import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AutomationOccurrenceRecord,
  AutomationReferenceInput,
  TaskCommandEnvelope,
  TaskReferenceInput,
  TaskReferenceRecord,
  RunRecord,
  ProjectRecord,
} from "./types.js";
import { AUTOMATION_LIMITS } from "./types.js";
import type {
  AutomationOccurrenceClaim,
  AutomationSchedulerFence,
} from "./durableStore.js";
import {
  acquireAutomationSchedulerLock,
  claimNextAutomationOccurrence,
  enqueuePromptCommand,
  getActiveTaskContext,
  getRun,
  getAutomationOccurrence,
  getAutomationOccurrencePreparation,
  getProject,
  getTaskControlView,
  listAutomations,
  materializeAutomationSlots,
  pauseAutomationForSchedulerAttention,
  prepareAutomationOccurrenceCapture,
  releaseAutomationSchedulerLock,
  renewAutomationSchedulerLock,
  requeueAutomationOccurrenceBeforeDispatch,
  settleAutomationOccurrenceBeforeDispatch,
} from "./store.js";
import { nextAutomationOccurrence, previewAutomationSchedule } from "./automationSchedule.js";
import { resolveTaskReferences } from "./taskReferences.js";
import {
  resolveExtensionInvocations,
  resolveGraphExtensionInvocations,
  resolveGraphNodeExtensionInvocations,
} from "./extensions.js";
import {
  automationTaskSnapshotDigest,
  automationWorkspaceIdentityMatches,
} from "./automationPreparation.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import { kickPromptQueue, startRun } from "./engine.js";
import { DATA_DIR } from "./config.js";
import { forkWorkspacePlan, materializeForkWorkspace } from "./taskFork.js";
import { scheduledFlowStewardDue } from "./flowSteward.js";

const DB_LEASE_MS = 30_000;
const OCCURRENCE_LEASE_MS = 120_000;
const ON_TIME_DUE_WINDOW_MS = 60_000;
// A per-definition tick must remain cheap even after long downtime. Beyond
// this exact bounded inventory we record needs-attention and pause rather than
// burn CPU or invent a missed-count claim.
const MAX_MISFIRE_SCAN = 1_000;

function deterministicUuid(...parts: string[]): string {
  const hex = sha256(canonicalJson(parts)).slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function taskReferenceInput(reference: AutomationReferenceInput, occurrenceId: string): TaskReferenceInput {
  const { capture: _capture, ...input } = reference;
  return {
    ...input,
    id: deterministicUuid("automation-occurrence-reference", occurrenceId, reference.id),
  } as TaskReferenceInput;
}

function cloneStaticReferences(input: {
  records: TaskReferenceRecord[];
  taskId: string;
  commandId: string;
  nodeId: string;
  occurrenceId: string;
}): TaskReferenceRecord[] {
  return input.records.map((record) => ({
    ...structuredClone(record),
    id: deterministicUuid("automation-static-reference", input.occurrenceId, record.id),
    taskId: input.taskId,
    association: {
      associationId: input.commandId,
      kind: "prompt_enqueue",
      commandId: input.commandId,
      nodeId: input.nodeId,
    },
    // Static references were frozen at definition time. Re-own their exact
    // immutable bytes for the occurrence without falsifying that capture time.
    snapshot: structuredClone(record.snapshot),
  }));
}

function duePlan(
  schedule: AutomationOccurrenceClaim["automation"]["definition"]["schedule"],
  firstDue: number,
  now: number,
  max: number,
): { due: number[]; total: number; next?: number; overflow?: true } {
  const retained: number[] = [];
  let total = 0;
  let cursor = firstDue;
  for (;;) {
    total += 1;
    retained.push(cursor);
    if (retained.length > max) retained.shift();
    if (total >= MAX_MISFIRE_SCAN) {
      const next = nextAutomationOccurrence(schedule, cursor)?.scheduledFor;
      return next !== undefined && next <= now
        ? { due: retained, total, overflow: true }
        : { due: retained, total, ...(next !== undefined ? { next } : {}) };
    }
    const batch = previewAutomationSchedule(schedule, { afterMs: cursor, count: 20 });
    if (batch.length === 0) return { due: retained, total };
    let next: number | undefined;
    for (const candidate of batch) {
      if (candidate.scheduledFor > now) {
        next = candidate.scheduledFor;
        break;
      }
      total += 1;
      cursor = candidate.scheduledFor;
      retained.push(cursor);
      if (retained.length > max) retained.shift();
      if (total >= MAX_MISFIRE_SCAN) {
        const following = nextAutomationOccurrence(schedule, cursor)?.scheduledFor;
        return following !== undefined && following <= now
          ? { due: retained, total, overflow: true }
          : { due: retained, total, ...(following !== undefined ? { next: following } : {}) };
      }
    }
    if (next !== undefined) return { due: retained, total, next };
  }
}

export function materializeDueAutomations(fence: AutomationSchedulerFence, now = Date.now()): void {
  let beforeCursor: number | undefined;
  do {
    const page = listAutomations({ status: "active", beforeCursor, limit: 100 });
    if (page.length === 0) break;
    for (const automation of page) {
      if (automation.nextFireAt === undefined || automation.nextFireAt > now) continue;
      try {
        const policy = automation.definition.misfirePolicy;
        const max = policy.mode === "catch_up" ? policy.maxOccurrences : 1;
        const plan = duePlan(automation.definition.schedule, automation.nextFireAt, now, max + 1);
        if (plan.overflow) {
          materializeAutomationSlots({
            fence,
            automationId: automation.automationId,
            expectedDefinitionRevision: automation.definitionRevision,
            expectedNextFireAt: automation.nextFireAt,
            scheduledFor: [automation.nextFireAt],
            forceDispositions: [{
              scheduledFor: automation.nextFireAt,
              status: "needs_attention",
              reason: "misfire_scan_limit",
            }],
            systemPauseReason: "misfire_scan_limit",
            at: now,
          });
          continue;
        }
        let slots: number[] = [];
        const forceDispositions: NonNullable<Parameters<typeof materializeAutomationSlots>[0]["forceDispositions"]> = [];
        let missedCount = 0;
        if (policy.mode === "skip") {
          const onTime = plan.due.filter((slot) => now - slot <= ON_TIME_DUE_WINDOW_MS);
          const selected = onTime.at(-1);
          if (selected !== undefined) slots.push(selected);
          missedCount = plan.total - (selected === undefined ? 0 : 1);
          if (missedCount > 0) {
            const representative = plan.due.filter((slot) => slot !== selected).at(-1);
            if (representative !== undefined) {
              slots.unshift(representative);
              forceDispositions.push({
                scheduledFor: representative,
                status: "skipped",
                reason: "misfire_policy_skip",
              });
            }
          }
        } else {
          const withinGrace = plan.due.filter((slot) => now - slot <= policy.graceMs);
          slots = policy.mode === "fire_once" ? withinGrace.slice(-1) : withinGrace.slice(-max);
          missedCount = plan.total - slots.length;
          if (slots.length === 0 && plan.total > 0) {
            const representative = plan.due.at(-1)!;
            slots = [representative];
            forceDispositions.push({
              scheduledFor: representative,
              status: "skipped",
              reason: "misfire_grace_expired",
            });
          }
        }
        materializeAutomationSlots({
          fence,
          automationId: automation.automationId,
          expectedDefinitionRevision: automation.definitionRevision,
          expectedNextFireAt: automation.nextFireAt,
          scheduledFor: slots,
          ...(forceDispositions.length ? { forceDispositions } : {}),
          ...(plan.next !== undefined ? { nextFireAt: plan.next } : {}),
          ...(missedCount > 0
            ? {
                misfire: {
                  missedFrom: automation.nextFireAt,
                  missedThrough: plan.due.at(-1) ?? automation.nextFireAt,
                  missedCount,
                },
              }
            : {}),
          at: now,
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : "automation_schedule_materialization_failed";
        if (code === "automation_scheduler_fence_lost") throw error;
        // A concurrent operator command changing the frontier is expected and
        // will be observed on the next page/tick; it is not a safety failure.
        if (code === "automation_definition_frontier_changed"
          || code === "automation_schedule_frontier_changed"
          || code === "automation_not_active") continue;
        pauseAutomationForSchedulerAttention(
          fence,
          automation.automationId,
          "schedule_materialization_failed",
          now,
        );
      }
    }
    beforeCursor = page.at(-1)?.cursor;
  } while (beforeCursor !== undefined);
}

export function dispatchExistingAutomationOccurrence(
  claim: AutomationOccurrenceClaim,
  fence: AutomationSchedulerFence,
  now = Date.now(),
  refreshFence?: () => { fence: AutomationSchedulerFence; at: number },
): AutomationOccurrenceRecord {
  const snapshot = claim.revision.snapshot.existingTask;
  if (claim.occurrence.targetKind !== "existing_task" || !snapshot) {
    throw new Error("automation_existing_snapshot_missing");
  }
  const run = getRun(snapshot.taskId);
  if (!run || run.archived || !run.cwd || run.projectId !== snapshot.projectId) {
    return settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claim.occurrence.occurrenceId,
      status: "needs_attention",
      reason: "existing_task_unavailable",
      systemPause: true,
      at: now,
    });
  }
  if (run.cwd !== snapshot.workspaceRoot
    || !automationWorkspaceIdentityMatches(snapshot.workspaceRoot, snapshot.workspaceIdentity)) {
    return settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claim.occurrence.occurrenceId,
      status: "needs_attention",
      reason: "frozen_workspace_identity_changed",
      systemPause: true,
      at: now,
    });
  }
  if (!run.graph.nodes.some((node) => node.id === snapshot.nodeId)) {
    return settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claim.occurrence.occurrenceId,
      status: "needs_attention",
      reason: "existing_task_node_unavailable",
      systemPause: true,
      at: now,
    });
  }
  const control = getTaskControlView(run.id);
  if (claim.occurrence.trigger === "scheduled"
    && (!control
      || control.queue.admission !== "eligible"
      || control.activeTurn !== undefined
      || control.queue.items.length > 0)) {
    return requeueAutomationOccurrenceBeforeDispatch(
      fence,
      claim.occurrence.occurrenceId,
      "existing_task_busy",
      now,
      false,
    );
  }
  const commandId = deterministicUuid("automation-queue-command", claim.occurrence.occurrenceId);
  const association = {
    associationId: commandId,
    kind: "prompt_enqueue" as const,
    commandId,
    nodeId: snapshot.nodeId,
  };
  let prepared = getAutomationOccurrencePreparation(claim.occurrence.occurrenceId);
  if (prepared && (prepared.taskId !== run.id || prepared.commandId !== commandId)) {
    throw new Error("automation_occurrence_preparation_identity_mismatch");
  }
  if (!prepared) {
    const activeContext = getActiveTaskContext(run.id);
    if (!activeContext) throw new Error("automation_existing_task_context_unavailable");
    const taskRevision = run.revision ?? 0;
    const mutable = resolveTaskReferences({
      taskId: run.id,
      cwd: run.cwd,
      projectId: run.projectId,
      association,
    }, snapshot.mutableReferences.map((reference) => taskReferenceInput(reference, claim.occurrence.occurrenceId)), {
      persist: false,
    });
    const fixed = cloneStaticReferences({
      records: snapshot.staticReferences,
      taskId: run.id,
      commandId,
      nodeId: snapshot.nodeId,
      occurrenceId: claim.occurrence.occurrenceId,
    });
    const references = [...fixed, ...mutable];
    const capture = refreshFence?.() ?? { fence, at: now };
    fence = capture.fence;
    const taskSnapshotDigest = automationTaskSnapshotDigest({
      revision: claim.revision.snapshot,
      occurrenceId: claim.occurrence.occurrenceId,
      mutableReferences: references.map((reference) => ({ id: reference.id, sha256: reference.snapshot.sha256 })),
      dispatchBinding: {
        taskRevision,
        contextRevisionId: activeContext.contextRevisionId,
      },
    });
    prepared = prepareAutomationOccurrenceCapture({
      fence,
      preparation: {
        occurrenceId: claim.occurrence.occurrenceId,
        taskId: run.id,
        commandId,
        records: references,
        capturedAt: capture.at,
        taskSnapshotDigest,
        taskRevision,
        contextRevisionId: activeContext.contextRevisionId,
        createdAt: claim.occurrence.createdAt,
      },
      at: capture.at,
    });
  }
  const references = prepared.records;
  const capturedAt = prepared.capturedAt;
  const taskSnapshotDigest = prepared.taskSnapshotDigest;
  const extensionInvocations = run.extensions
    ? resolveExtensionInvocations({
        catalog: run.extensions,
        prompt: claim.revision.definition.target.prompt,
        associationId: commandId,
        selection: snapshot.extensions
          ? { ...snapshot.extensions, expectedCatalogDigest: undefined }
          : undefined,
      })
    : [];
  const graphExtensions = run.extensions
    ? resolveGraphNodeExtensionInvocations({
        catalog: run.extensions,
        graph: run.graph,
        nodeId: snapshot.nodeId,
        prompt: claim.revision.definition.target.prompt,
        taskId: run.id,
        turnId: commandId,
      })
    : { invocations: [], byNode: {} };
  const envelope: TaskCommandEnvelope & {
    intent: Extract<TaskCommandEnvelope["intent"], { type: "prompt.enqueue" }>;
  } = {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId: run.id,
    expectedRevision: prepared.taskRevision ?? run.revision ?? 0,
    actor: "automation-scheduler",
    intent: {
      type: "prompt.enqueue",
      nodeId: snapshot.nodeId,
      prompt: claim.revision.definition.target.prompt,
      references: [],
      ...(snapshot.extensions ? { extensions: snapshot.extensions } : {}),
    },
  };
  const dispatch = refreshFence?.() ?? { fence, at: now };
  fence = dispatch.fence;
  let result;
  try {
    result = enqueuePromptCommand({
      envelope,
      referenceIds: references.map((reference) => reference.id),
      referenceRecords: references,
      extensionInvocations: [...extensionInvocations, ...graphExtensions.invocations],
      activeExtensionInvocationIds: extensionInvocations.map((record) => record.invocationId),
      graphExtensionInvocationIds: graphExtensions.byNode,
      extensionImplicit: snapshot.extensions?.implicit ?? (run.extensions ? "allow" : "deny"),
      automation: {
        occurrenceId: claim.occurrence.occurrenceId,
        schedulerOwnerId: fence.ownerId,
        schedulerGeneration: fence.generation,
        taskSnapshotDigest,
        capturedAt,
        taskRevision: prepared.taskRevision,
        contextRevisionId: prepared.contextRevisionId,
      },
      at: dispatch.at,
    });
  } catch (error) {
    if (error instanceof Error
      && ["automation_target_temporarily_busy", "automation_existing_task_snapshot_changed"].includes(error.message)
      && claim.occurrence.trigger === "scheduled") {
      return requeueAutomationOccurrenceBeforeDispatch(
        fence,
        claim.occurrence.occurrenceId,
        "existing_task_busy",
        dispatch.at,
        false,
      );
    }
    throw error;
  }
  if (result.command.status !== "applied") {
    if (claim.occurrence.trigger === "scheduled"
      && ["revision_conflict", "automation_target_not_eligible", "queue_full"].includes(result.command.error?.code ?? "")) {
      return requeueAutomationOccurrenceBeforeDispatch(
        fence,
        claim.occurrence.occurrenceId,
        "existing_task_busy",
        dispatch.at,
        false,
      );
    }
    const persisted = getAutomationOccurrence(claim.occurrence.occurrenceId);
    const current = persisted?.status === "needs_attention"
      ? persisted
      : settleAutomationOccurrenceBeforeDispatch({
          fence,
          occurrenceId: claim.occurrence.occurrenceId,
          status: "needs_attention",
          reason: result.command.error?.code ?? "existing_task_enqueue_rejected",
          at: dispatch.at,
        });
    return current;
  }
  kickPromptQueue(run.id);
  return claim.occurrence;
}

function managedWorktreeCount(root: string, stopAfter: number): number {
  if (!fs.existsSync(root)) return 0;
  let count = 0;
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (count >= stopAfter) return;
      const absolute = path.join(directory, entry.name);
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(absolute, ".git"))) {
        count += 1;
      } else {
        visit(absolute);
      }
    }
  };
  visit(root);
  return count;
}

export function dispatchFreshAutomationOccurrence(
  claim: AutomationOccurrenceClaim,
  fence: AutomationSchedulerFence,
  now = Date.now(),
  refreshFence?: () => { fence: AutomationSchedulerFence; at: number },
): RunRecord | AutomationOccurrenceRecord {
  const snapshot = claim.revision.snapshot.freshTask;
  const target = claim.revision.definition.target;
  if (claim.occurrence.targetKind !== "fresh_task" || !snapshot || target.kind !== "fresh_task") {
    throw new Error("automation_fresh_snapshot_missing");
  }
  const project = getProject(snapshot.projectId);
  if (!project || project.archived || project.root !== snapshot.projectRoot) {
    return settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claim.occurrence.occurrenceId,
      status: "needs_attention",
      reason: "frozen_project_unavailable",
      systemPause: true,
      at: now,
    });
  }
  if (!automationWorkspaceIdentityMatches(snapshot.projectRoot, snapshot.workspaceIdentity)) {
    return settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claim.occurrence.occurrenceId,
      status: "needs_attention",
      reason: "frozen_workspace_identity_changed",
      systemPause: true,
      at: now,
    });
  }
  if (claim.occurrence.trigger === "scheduled" && scheduledFlowStewardDue(target.prompt, now) === false) {
    return settleAutomationOccurrenceBeforeDispatch({
      fence,
      occurrenceId: claim.occurrence.occurrenceId,
      status: "skipped",
      reason: "flow_evidence_not_due",
      at: now,
    });
  }
  const taskId = deterministicUuid("automation-task", claim.occurrence.occurrenceId);
  const taskCommandId = deterministicUuid("automation-start-command", claim.occurrence.occurrenceId);
  const turnId = deterministicUuid("automation-turn", claim.occurrence.occurrenceId);
  let cwd = snapshot.projectRoot;
  let runProject: ProjectRecord = project;
  if (target.workspace.mode === "isolated_git_worktree") {
    const worktreeRoot = path.join(DATA_DIR, "worktrees", "forks");
    const existingTaskPath = path.join(worktreeRoot, claim.automation.automationId, taskId);
    if (!fs.existsSync(existingTaskPath)
      && managedWorktreeCount(worktreeRoot, AUTOMATION_LIMITS.maxManagedWorktrees) >= AUTOMATION_LIMITS.maxManagedWorktrees) {
      return settleAutomationOccurrenceBeforeDispatch({
        fence,
        occurrenceId: claim.occurrence.occurrenceId,
        status: "needs_attention",
        reason: "managed_worktree_limit_reached",
        systemPause: true,
        at: now,
      });
    }
    const synthetic = { id: claim.automation.automationId, cwd: snapshot.projectRoot } as RunRecord;
    const plan = forkWorkspacePlan(synthetic, project, taskId);
    materializeForkWorkspace(plan);
    cwd = plan.childRoot;
    runProject = {
      id: plan.childProjectId,
      name: "Automation worktree",
      root: plan.childRoot,
      trust: "trusted",
      trustedAt: claim.occurrence.createdAt,
      defaultGraphId: snapshot.graph.id,
      isolation: "git-worktree",
      repositoryRoot: plan.worktreePath,
      color: "#68a4ff",
      pinned: false,
      archived: false,
      createdAt: claim.occurrence.createdAt,
      updatedAt: claim.occurrence.createdAt,
      lastOpenedAt: claim.occurrence.createdAt,
    };
  }
  const association = {
    associationId: taskCommandId,
    kind: "task_start" as const,
    commandId: taskCommandId,
  };
  let prepared = getAutomationOccurrencePreparation(claim.occurrence.occurrenceId);
  if (prepared && (prepared.taskId !== taskId || prepared.commandId !== taskCommandId)) {
    throw new Error("automation_occurrence_preparation_identity_mismatch");
  }
  if (!prepared) {
    const mutable = resolveTaskReferences({
      taskId,
      cwd,
      projectId: runProject.id,
      ...(runProject.id !== project.id ? { projectRecord: runProject } : {}),
      association,
    }, snapshot.mutableReferences.map((reference) => taskReferenceInput(reference, claim.occurrence.occurrenceId)), {
      persist: false,
    });
    const fixed = cloneStaticReferences({
      records: snapshot.staticReferences,
      taskId,
      commandId: taskCommandId,
      nodeId: snapshot.graph.nodes.find((node) => node.type === "input")?.id ?? "input",
      occurrenceId: claim.occurrence.occurrenceId,
    }).map((record) => ({ ...record, association }));
    const references = [...fixed, ...mutable];
    const capture = refreshFence?.() ?? { fence, at: now };
    fence = capture.fence;
    const taskSnapshotDigest = automationTaskSnapshotDigest({
      revision: claim.revision.snapshot,
      occurrenceId: claim.occurrence.occurrenceId,
      mutableReferences: references.map((reference) => ({ id: reference.id, sha256: reference.snapshot.sha256 })),
    });
    prepared = prepareAutomationOccurrenceCapture({
      fence,
      preparation: {
        occurrenceId: claim.occurrence.occurrenceId,
        taskId,
        commandId: taskCommandId,
        records: references,
        capturedAt: capture.at,
        taskSnapshotDigest,
        createdAt: claim.occurrence.createdAt,
      },
      at: capture.at,
    });
  }
  const references = prepared.records;
  const capturedAt = prepared.capturedAt;
  const taskSnapshotDigest = prepared.taskSnapshotDigest;
  const extensions = { ...structuredClone(snapshot.extensions), taskId, capturedAt };
  const plugins = { ...structuredClone(snapshot.plugins), taskId, capturedAt };
  const mcp = { ...structuredClone(snapshot.mcp), taskId, capturedAt };
  const extensionInvocations = resolveExtensionInvocations({
    catalog: extensions,
    prompt: target.prompt,
    associationId: taskCommandId,
    selection: target.extensions
      ? { ...target.extensions, expectedCatalogDigest: undefined }
      : undefined,
  });
  const graphExtensions = resolveGraphExtensionInvocations({
    catalog: extensions,
    graph: snapshot.graph,
    prompt: target.prompt,
    taskId,
    turnId: taskCommandId,
  });
  const dispatch = refreshFence?.() ?? { fence, at: now };
  fence = dispatch.fence;
  return startRun({
    taskId,
    createdByCommandId: taskCommandId,
    graph: structuredClone(snapshot.graph),
    graphId: snapshot.graph.id,
    prompt: target.prompt,
    cwd,
    projectId: runProject.id,
    learningProjectKey: snapshot.projectRoot,
    referenceIds: references.map((reference) => reference.id),
    instructions: structuredClone(snapshot.instructions),
    extensions,
    extensionInvocations: [...extensionInvocations, ...graphExtensions.invocations],
    activeExtensionInvocationIds: extensionInvocations.map((record) => record.invocationId),
    activeExtensionImplicit: target.extensions?.implicit ?? "allow",
    graphExtensionInvocationIds: graphExtensions.byNode,
    mcp,
    plugins,
    turnId,
    automation: {
      occurrenceId: claim.occurrence.occurrenceId,
      taskCommandId,
      schedulerOwnerId: fence.ownerId,
      schedulerGeneration: fence.generation,
      taskSnapshotDigest,
      capturedAt,
      referenceRecords: references,
      ...(runProject.id !== project.id ? { projectRecord: runProject } : {}),
    },
  });
}

export class AutomationScheduler {
  private readonly ownerId = crypto.randomUUID();
  private fence?: AutomationSchedulerFence;

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly processLockHeld = false,
  ) {}

  start(at = this.clock()): AutomationSchedulerFence {
    if (this.fence) return this.fence;
    const fence = acquireAutomationSchedulerLock(this.ownerId, DB_LEASE_MS, at, this.processLockHeld);
    if (!fence) throw new Error("automation_scheduler_lock_held");
    this.fence = fence;
    return fence;
  }

  private refreshFence(): { fence: AutomationSchedulerFence; at: number } {
    const current = this.fence;
    if (!current) throw new Error("automation_scheduler_not_started");
    const at = this.clock();
    let renewed = renewAutomationSchedulerLock(current, DB_LEASE_MS, at);
    if (!renewed && this.processLockHeld) {
      // The process-lifetime lock proves there is no competing local host.
      // A long synchronous capture may outlive the short SQLite lease; take a
      // new generation rather than permanently disabling the scheduler.
      renewed = acquireAutomationSchedulerLock(this.ownerId, DB_LEASE_MS, at, true);
    }
    if (!renewed) {
      this.fence = undefined;
      throw new Error("automation_scheduler_fence_lost");
    }
    this.fence = renewed;
    return { fence: renewed, at };
  }

  tick(): void {
    let refreshed = this.refreshFence();
    materializeDueAutomations(refreshed.fence, refreshed.at);
    const deferredAutomations = new Set<string>();
    for (;;) {
      refreshed = this.refreshFence();
      const claim = claimNextAutomationOccurrence(
        refreshed.fence,
        OCCURRENCE_LEASE_MS,
        refreshed.at,
        [...deferredAutomations],
      );
      if (!claim) break;
      try {
        if (claim.occurrence.targetKind === "existing_task") {
          const dispatched = dispatchExistingAutomationOccurrence(
            claim,
            refreshed.fence,
            refreshed.at,
            () => this.refreshFence(),
          );
          if (dispatched.status === "queued") deferredAutomations.add(dispatched.automationId);
        } else {
          dispatchFreshAutomationOccurrence(
            claim,
            refreshed.fence,
            refreshed.at,
            () => this.refreshFence(),
          );
        }
      } catch (error) {
        if (error instanceof Error && error.message === "automation_scheduler_fence_lost") throw error;
        const current = getAutomationOccurrence(claim.occurrence.occurrenceId);
        if (current?.status === "preparing" && current.dispatchState === "not_dispatched") {
          const latest = this.refreshFence();
          settleAutomationOccurrenceBeforeDispatch({
            fence: latest.fence,
            occurrenceId: current.occurrenceId,
            status: "needs_attention",
            reason: "occurrence_preparation_failed",
            systemPause: true,
            at: latest.at,
          });
        }
      }
    }
  }

  stop(): void {
    if (this.fence) releaseAutomationSchedulerLock(this.fence);
    this.fence = undefined;
  }
}
