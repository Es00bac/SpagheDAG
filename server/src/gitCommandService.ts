import { createHash } from "node:crypto";
import type {
  FileCheckpointBundle,
  FileCheckpointRecord,
  MutationPreviewRecord,
  ProjectRecord,
  RunRecord,
  TaskCommandEnvelope,
  TaskCommandRecord,
  WsEvent,
} from "./types.js";
import {
  applyCheckpointRestore,
  applyCommit,
  applyDiscard,
  applyStage,
  applyUnstage,
  captureFileCheckpoint,
  createDiscardPreview,
  createRestorePreview,
  formatGitFailure,
  gitWorkspaceForMutation,
  materializeRestoreTarget,
  readTaskGitStatus,
  stateIdentity,
  statusSelection,
  taskGitWorkspace,
  verifyPreviewRecord,
  GitContractError,
} from "./gitCheckpoints.js";
import { advanceTaskRevision } from "./taskCommands.js";
import { canonicalJson, runtimeEffectId, type PrepareEffectInput } from "./runtimeJournal.js";
import {
  completeGitCommand,
  getCommand,
  getFileCheckpoint,
  getMutationPreview,
  getTaskRuntime,
  hasProjectMutationLease,
  hasUnsettledGitMutation,
  listRuns,
  listTaskEvents,
  markGitCommandUncertain,
  prepareGitCommand,
  saveMutationPreview,
  settleCheckpointCommand,
  settleFailedGitCommand,
  transitionEffect,
} from "./store.js";

export interface ClaimedGitCommand {
  envelope: TaskCommandEnvelope;
  run: RunRecord;
  revisionBefore: number;
}

export interface GitMutationExecutionHooks {
  /** Focused-test seam at the final pre-dispatch boundary. */
  beforePrepare?: () => void;
  /** Focused-test seam between commit object creation and HEAD compare-and-swap. */
  beforeCommitUpdateRef?: (commitOid: string) => void;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function association(taskId: string, revision: number): {
  taskRevision: number;
  eventSeq: number;
  turnId?: string;
} {
  const last = listTaskEvents(taskId).at(-1);
  return {
    taskRevision: revision,
    eventSeq: last?.seq ?? 0,
    ...(last?.turnId ? { turnId: last.turnId } : {}),
  };
}

function assertNoUnsettled(taskId: string, commandId?: string): void {
  if (hasUnsettledGitMutation(taskId, commandId)) {
    throw new GitContractError(
      "git_operation_unresolved",
      "another Git/checkpoint command is pending or has an unresolved effect; inspect the durable command/effect ledger",
    );
  }
}

function assertProjectMutationAvailable(
  run: RunRecord,
  project: ProjectRecord,
  commandId?: string,
): void {
  if (hasProjectMutationLease(project.id, commandId)) {
    throw new GitContractError(
      "project_mutation_busy",
      "the trusted project has another active or uncertain Git mutation",
    );
  }
  for (const other of listRuns()) {
    if (other.id === run.id || other.projectId !== project.id || other.archived) continue;
    if (other.status === "running" || other.status === "interrupted" || hasUnsettledGitMutation(other.id)) {
      throw new GitContractError(
        "project_mutation_busy",
        "another task sharing this trusted project is running, interrupted, or has unresolved Git state",
      );
    }
  }
}

export function taskDiscardPreview(
  run: RunRecord,
  project: ProjectRecord,
  paths: string[],
  scope: "working" | "all",
): MutationPreviewRecord {
  assertNoUnsettled(run.id);
  assertProjectMutationAvailable(run, project);
  return saveMutationPreview(createDiscardPreview(run, project, paths, scope));
}

export function taskRestorePreview(
  run: RunRecord,
  project: ProjectRecord,
  checkpointId: string,
  paths?: string[],
): MutationPreviewRecord {
  assertNoUnsettled(run.id);
  assertProjectMutationAvailable(run, project);
  const checkpoint = getFileCheckpoint(checkpointId);
  if (!checkpoint) throw new GitContractError("checkpoint_not_found", "file checkpoint not found", 404);
  return saveMutationPreview(createRestorePreview(run, project, checkpoint, paths));
}

function checkpointEvent(
  commandId: string,
  checkpoint: FileCheckpointRecord,
): Extract<WsEvent, { type: "file-checkpoint" }> {
  return {
    type: "file-checkpoint",
    phase: "applied",
    commandId,
    checkpointId: checkpoint.checkpointId,
    automatic: checkpoint.automatic,
    paths: checkpoint.paths,
    source: checkpoint.source,
    ts: checkpoint.createdAt,
  };
}

export function executeCheckpointCreate(
  command: ClaimedGitCommand,
  project: ProjectRecord,
): TaskCommandRecord {
  if (command.envelope.intent.type !== "checkpoint.create") {
    throw new GitContractError("intent_not_supported", "checkpoint.create intent is required", 400);
  }
  assertNoUnsettled(command.run.id, command.envelope.commandId);
  assertProjectMutationAvailable(command.run, project, command.envelope.commandId);
  taskGitWorkspace(command.run, project, { mutation: true });
  const relation = association(command.run.id, command.revisionBefore);
  const bundle = captureFileCheckpoint(command.run, project, {
    automatic: false,
    commandId: command.envelope.commandId,
    taskRevision: relation.taskRevision,
    eventSeq: relation.eventSeq,
    ...(relation.turnId ? { turnId: relation.turnId } : {}),
    ...(command.envelope.intent.label ? { label: command.envelope.intent.label } : {}),
  });
  advanceTaskRevision(command.run);
  command.run.updatedAt = Date.now();
  assertProjectMutationAvailable(command.run, project, command.envelope.commandId);
  return settleCheckpointCommand(
    command.envelope.commandId,
    command.run,
    bundle,
    checkpointEvent(command.envelope.commandId, bundle.checkpoint),
    { checkpoint: bundle.checkpoint },
  );
}

function getValidPreview(
  command: ClaimedGitCommand,
  action: MutationPreviewRecord["action"],
  token: string,
  confirmation: string,
): MutationPreviewRecord {
  const preview = getMutationPreview(token);
  if (
    !preview
    || !verifyPreviewRecord(preview)
    || preview.action !== action
    || preview.taskId !== command.run.id
    || preview.projectId !== command.run.projectId
    || preview.taskRevision !== command.revisionBefore
    || preview.confirmationText !== confirmation
    || preview.expiresAt < Date.now()
    || (preview.consumedByCommandId && preview.consumedByCommandId !== command.envelope.commandId)
  ) {
    throw new GitContractError(
      "preview_invalid",
      "destructive preview is expired, consumed, corrupt, or does not match this command",
    );
  }
  return preview;
}

function redactedIntent(envelope: TaskCommandEnvelope): unknown {
  if (envelope.intent.type === "git.commit") {
    return {
      type: envelope.intent.type,
      messageLength: envelope.intent.message.length,
      messageSha256: sha256(envelope.intent.message),
      expectedIndexTree: envelope.intent.expectedIndexTree,
    };
  }
  if (envelope.intent.type === "git.discard" || envelope.intent.type === "checkpoint.restore-files") {
    return {
      type: envelope.intent.type,
      previewTokenSha256: sha256(envelope.intent.previewToken),
      confirmationSha256: sha256(envelope.intent.confirmation),
      ...(envelope.intent.type === "git.discard"
        ? { paths: envelope.intent.paths, scope: envelope.intent.scope }
        : { checkpointId: envelope.intent.checkpointId }),
    };
  }
  return envelope.intent;
}

function prepareEffectInput(
  command: ClaimedGitCommand,
  operation: string,
  before: ReturnType<typeof stateIdentity>,
): PrepareEffectInput {
  const runtime = getTaskRuntime(command.run.id);
  if (!runtime) throw new GitContractError("runtime_required", "task has no durable runtime generation");
  return {
    taskId: command.run.id,
    generation: runtime.generation,
    attemptId: command.envelope.commandId,
    sourceKind: "git-command",
    sourceCallId: command.envelope.commandId,
    operation,
    recoveryClass: "probeable",
    intent: command.envelope.intent,
    redactedIntent: redactedIntent(command.envelope),
    evidence: { before },
  };
}

function operationEvent(input: {
  command: ClaimedGitCommand;
  operation: Extract<WsEvent, { type: "git-operation" }>["operation"];
  phase: "prepared" | "applied";
  effectId: string;
  paths: string[];
  before: ReturnType<typeof stateIdentity>;
  after?: ReturnType<typeof stateIdentity>;
  safetyCheckpointId?: string;
  commitOid?: string;
}): Extract<WsEvent, { type: "git-operation" }> {
  return {
    type: "git-operation",
    operation: input.operation,
    phase: input.phase,
    commandId: input.command.envelope.commandId,
    effectId: input.effectId,
    actor: input.command.envelope.actor,
    paths: input.paths,
    before: input.before,
    ...(input.after ? { after: input.after } : {}),
    ...(input.safetyCheckpointId ? { safetyCheckpointId: input.safetyCheckpointId } : {}),
    ...(input.commitOid ? { commitOid: input.commitOid } : {}),
    ts: Date.now(),
  };
}

function manifestProjection(bundle: FileCheckpointBundle, paths: string[]): unknown {
  const byPath = new Map(bundle.payload.manifest.map((entry) => [entry.path, entry]));
  return paths.map((item) => byPath.get(item));
}

export function executeGitMutation(
  command: ClaimedGitCommand,
  project: ProjectRecord,
  hooks?: GitMutationExecutionHooks,
): TaskCommandRecord {
  assertNoUnsettled(command.run.id, command.envelope.commandId);
  assertProjectMutationAvailable(command.run, project, command.envelope.commandId);
  const workspace = gitWorkspaceForMutation(command.run, project);
  const beforeStatus = readTaskGitStatus(command.run, project);
  const before = stateIdentity(beforeStatus);
  let operation: Extract<WsEvent, { type: "git-operation" }>["operation"];
  let paths: string[];
  let preview: MutationPreviewRecord | undefined;
  let safety: FileCheckpointBundle | undefined;
  let restoreTarget: FileCheckpointBundle | undefined;
  let apply: () => unknown;
  let verify: (after: ReturnType<typeof readTaskGitStatus>, output: unknown) => void;

  switch (command.envelope.intent.type) {
    case "git.stage": {
      operation = "stage";
      paths = command.envelope.intent.paths;
      if (command.envelope.intent.expectedWorkspaceHash !== before.workspaceHash) {
        throw new GitContractError("workspace_drift", "workspace changed since Git status was inspected");
      }
      statusSelection(beforeStatus, paths);
      apply = () => applyStage(workspace, paths);
      verify = (after) => {
        const selected = statusSelection(after, paths);
        if (selected.some((file) => !file.staged)) throw new Error("stage postcondition was not satisfied");
      };
      break;
    }
    case "git.unstage": {
      operation = "unstage";
      paths = command.envelope.intent.paths;
      if (command.envelope.intent.expectedWorkspaceHash !== before.workspaceHash) {
        throw new GitContractError("workspace_drift", "workspace changed since Git status was inspected");
      }
      const selected = statusSelection(beforeStatus, paths);
      if (selected.some((file) => !file.staged)) {
        throw new GitContractError("selection_not_applicable", "every unstage path must have a staged change");
      }
      apply = () => applyUnstage(workspace, paths);
      verify = (after) => {
        const byPath = new Map(after.files.map((file) => [file.path, file]));
        if (paths.some((item) => byPath.get(item)?.staged)) throw new Error("unstage postcondition was not satisfied");
      };
      break;
    }
    case "git.discard": {
      operation = "discard";
      const discardScope = command.envelope.intent.scope;
      preview = getValidPreview(
        command,
        "git.discard",
        command.envelope.intent.previewToken,
        command.envelope.intent.confirmation,
      );
      if (
        preview.workspaceHash !== before.workspaceHash
        || preview.scope !== command.envelope.intent.scope
        || canonicalJson(preview.selection.requestedPaths) !== canonicalJson(command.envelope.intent.paths)
      ) {
        throw new GitContractError("workspace_drift", "discard preview no longer matches the exact workspace selection");
      }
      const recomputed = createDiscardPreview(
        command.run,
        project,
        command.envelope.intent.paths,
        command.envelope.intent.scope,
        preview.createdAt,
      );
      if (
        canonicalJson(recomputed.effects) !== canonicalJson(preview.effects)
        || canonicalJson(recomputed.paths) !== canonicalJson(preview.paths)
        || recomputed.patch !== preview.patch
      ) {
        throw new GitContractError("workspace_drift", "discard effects differ from the immutable preview");
      }
      paths = preview.paths;
      const selected = statusSelection(beforeStatus, command.envelope.intent.paths);
      const relation = association(command.run.id, command.revisionBefore);
      safety = captureFileCheckpoint(command.run, project, {
        automatic: true,
        commandId: command.envelope.commandId,
        taskRevision: relation.taskRevision,
        eventSeq: relation.eventSeq,
        ...(relation.turnId ? { turnId: relation.turnId } : {}),
        paths,
      });
      if (!safety.checkpoint.restorable || safety.checkpoint.source.workspaceHash !== before.workspaceHash) {
        throw new GitContractError("workspace_drift", "workspace changed while the discard safety checkpoint was captured");
      }
      apply = () => applyDiscard(workspace, selected, discardScope);
      verify = (after) => {
        const byPath = new Map(after.files.map((file) => [file.path, file]));
        for (const item of paths) {
          const remaining = byPath.get(item);
          if (discardScope === "all" && remaining) throw new Error("discard-all postcondition was not satisfied");
          if (
            discardScope === "working"
            && remaining
            && (remaining.untracked || remaining.worktreeStatus !== " ")
          ) {
            throw new Error("working-tree discard postcondition was not satisfied");
          }
        }
      };
      break;
    }
    case "checkpoint.restore-files": {
      operation = "restore-files";
      preview = getValidPreview(
        command,
        "checkpoint.restore-files",
        command.envelope.intent.previewToken,
        command.envelope.intent.confirmation,
      );
      if (preview.checkpointId !== command.envelope.intent.checkpointId || preview.workspaceHash !== before.workspaceHash) {
        throw new GitContractError("workspace_drift", "restore preview no longer matches this workspace/checkpoint");
      }
      const storedTarget = getFileCheckpoint(command.envelope.intent.checkpointId);
      if (!storedTarget) throw new GitContractError("checkpoint_not_found", "file checkpoint not found", 404);
      restoreTarget = materializeRestoreTarget(
        command.run,
        project,
        storedTarget,
        preview.selection.mode === "explicit" ? preview.selection.requestedPaths : undefined,
      );
      const recomputed = createRestorePreview(
        command.run,
        project,
        storedTarget,
        preview.selection.mode === "explicit" ? preview.selection.requestedPaths : undefined,
        preview.createdAt,
      );
      if (
        canonicalJson(recomputed.effects) !== canonicalJson(preview.effects)
        || canonicalJson(recomputed.paths) !== canonicalJson(preview.paths)
        || recomputed.patch !== preview.patch
      ) {
        throw new GitContractError("workspace_drift", "restore effects differ from the immutable preview");
      }
      paths = preview.paths;
      const relation = association(command.run.id, command.revisionBefore);
      safety = captureFileCheckpoint(command.run, project, {
        automatic: true,
        commandId: command.envelope.commandId,
        taskRevision: relation.taskRevision,
        eventSeq: relation.eventSeq,
        ...(relation.turnId ? { turnId: relation.turnId } : {}),
        paths,
      });
      if (!safety.checkpoint.restorable || safety.checkpoint.source.workspaceHash !== before.workspaceHash) {
        throw new GitContractError("workspace_drift", "workspace changed while the restore safety checkpoint was captured");
      }
      apply = () => applyCheckpointRestore(workspace, restoreTarget as FileCheckpointBundle, paths);
      verify = () => {
        const afterCapture = captureFileCheckpoint(command.run, project, {
          automatic: true,
          commandId: "postcondition-probe",
          taskRevision: command.revisionBefore,
          eventSeq: 0,
          paths,
        });
        if (
          canonicalJson(manifestProjection(afterCapture, paths))
          !== canonicalJson(manifestProjection(restoreTarget as FileCheckpointBundle, paths))
        ) {
          throw new Error("restore-files postcondition was not satisfied");
        }
      };
      break;
    }
    case "git.commit": {
      operation = "commit";
      paths = beforeStatus.files.filter((file) => file.staged).map((file) => file.path);
      if (command.envelope.intent.expectedIndexTree !== before.indexTree) {
        throw new GitContractError("workspace_drift", "Git index changed since commit was prepared");
      }
      let commitOutput: ReturnType<typeof applyCommit> | undefined;
      apply = () => {
        commitOutput = applyCommit(
          workspace,
          command.envelope.intent.type === "git.commit" ? command.envelope.intent.message : "",
          {
            parentOid: before.headOid,
            indexTree: before.indexTree,
            ...(hooks?.beforeCommitUpdateRef ? { beforeUpdateRef: hooks.beforeCommitUpdateRef } : {}),
          },
        );
        return commitOutput;
      };
      verify = (after, output) => {
        const commit = output as ReturnType<typeof applyCommit>;
        if (after.headOid !== commit.commitOid || after.indexTree !== commit.treeOid) {
          throw new Error("commit postcondition was not satisfied");
        }
      };
      break;
    }
    default:
      throw new GitContractError("intent_not_supported", "route requires a Git/checkpoint mutation intent", 400);
  }

  const effectInput = prepareEffectInput(command, `git.${operation}`, before);
  const effectId = runtimeEffectId(effectInput);
  const preparedEvent = operationEvent({
    command,
    operation,
    phase: "prepared",
    effectId,
    paths,
    before,
    ...(safety ? { safetyCheckpointId: safety.checkpoint.checkpointId } : {}),
  });
  // Recheck both shared-project ownership and the complete Git/worktree
  // identity immediately before the SQLite lease acquisition. Capturing a
  // safety checkpoint can be expensive, and an external PTY/process is not
  // governed by the server lease.
  hooks?.beforePrepare?.();
  assertProjectMutationAvailable(command.run, project, command.envelope.commandId);
  const prepareStatus = readTaskGitStatus(command.run, project);
  if (canonicalJson(stateIdentity(prepareStatus)) !== canonicalJson(before)) {
    throw new GitContractError(
      "workspace_drift",
      "Git/worktree state changed before the mutation dispatch boundary",
    );
  }
  if (safety && canonicalJson(safety.checkpoint.source) !== canonicalJson(before)) {
    throw new GitContractError(
      "workspace_drift",
      "the safety checkpoint does not match the mutation dispatch boundary",
    );
  }
  prepareGitCommand({
    commandId: command.envelope.commandId,
    projectId: project.id,
    effect: effectInput,
    event: preparedEvent,
    ...(preview
      ? {
          preview: {
            token: preview.previewToken,
            action: preview.action,
            taskRevision: preview.taskRevision,
            workspaceHash: preview.workspaceHash,
            selectionHash: preview.selectionHash,
            confirmation: preview.confirmationText,
          },
        }
      : {}),
    ...(safety
      ? {
          safetyCheckpoint: safety,
          checkpointEvent: checkpointEvent(command.envelope.commandId, safety.checkpoint),
        }
      : {}),
  });
  transitionEffect(effectId, "in_flight", {
    actor: command.envelope.actor,
    reason: "Git subprocess dispatch started",
    evidence: { before },
  });

  try {
    const output = apply();
    const afterStatus = readTaskGitStatus(command.run, project);
    verify(afterStatus, output);
    const after = stateIdentity(afterStatus);
    const commit = operation === "commit" ? output as ReturnType<typeof applyCommit> : undefined;
    advanceTaskRevision(command.run);
    command.run.updatedAt = Date.now();
    const result = operation === "commit" && commit
      ? {
          commitOid: commit.commitOid,
          parentOid: commit.parentOid,
          treeOid: commit.treeOid,
          effectId,
          hooksRun: false,
        }
      : {
          workspaceHash: after.workspaceHash,
          changedPaths: paths,
          effectId,
          noOp: before.workspaceHash === after.workspaceHash,
          ...(safety ? { safetyCheckpointId: safety.checkpoint.checkpointId } : {}),
        };
    return completeGitCommand({
      commandId: command.envelope.commandId,
      effectId,
      run: command.run,
      result,
      event: operationEvent({
        command,
        operation,
        phase: "applied",
        effectId,
        paths,
        before,
        after,
        ...(safety ? { safetyCheckpointId: safety.checkpoint.checkpointId } : {}),
        ...(commit ? { commitOid: commit.commitOid } : {}),
      }),
    });
  } catch (error) {
    let probe;
    try {
      probe = readTaskGitStatus(command.run, project);
    } catch {
      probe = undefined;
    }
    const reason = formatGitFailure(workspace, error);
    if (probe && canonicalJson(stateIdentity(probe)) === canonicalJson(before)) {
      return settleFailedGitCommand(effectId, command.envelope.commandId, {
        code: "git_rejected",
        message: reason,
      });
    }
    return markGitCommandUncertain(
      effectId,
      command.envelope.commandId,
      `Git outcome is ambiguous and was not retried: ${reason}`,
    );
  }
}

export function pendingOrSettledCommand(commandId: string): TaskCommandRecord | undefined {
  return getCommand(commandId);
}
