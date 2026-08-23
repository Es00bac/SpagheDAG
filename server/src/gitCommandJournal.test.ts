import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { canonicalJson, runtimeEffectId } from "./runtimeJournal.js";
import type { Graph, MutationPreviewRecord, RunRecord, TaskCommandEnvelope, WsEvent } from "./types.js";

const graph: Graph = { id: "git-journal", name: "Git journal", nodes: [], edges: [] };
const before = {
  headOid: "1".repeat(40),
  indexTree: "2".repeat(40),
  workspaceHash: "3".repeat(64),
};
const after = {
  headOid: "1".repeat(40),
  indexTree: "4".repeat(40),
  workspaceHash: "5".repeat(64),
};

function runRecord(id: string): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt: "journal Git",
    projectId: "project",
    cwd: "/project",
    revision: 0,
    status: "stopped",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
    endedAt: 2,
  };
}

function envelope(taskId: string, commandId: string): TaskCommandEnvelope {
  return {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId,
    expectedRevision: 0,
    actor: "test",
    intent: { type: "git.stage", paths: ["file.txt"], expectedWorkspaceHash: before.workspaceHash },
  };
}

function effectInput(taskId: string, commandId: string) {
  return {
    taskId,
    generation: 1,
    attemptId: commandId,
    sourceKind: "git-command",
    sourceCallId: commandId,
    operation: "git.stage",
    recoveryClass: "probeable" as const,
    intent: { type: "git.stage", paths: ["file.txt"], expectedWorkspaceHash: before.workspaceHash },
    redactedIntent: { type: "git.stage", paths: ["file.txt"] },
    evidence: { before },
  };
}

function gitEvent(
  commandId: string,
  effectId: string,
  phase: "prepared" | "applied",
): Extract<WsEvent, { type: "git-operation" }> {
  return {
    type: "git-operation",
    operation: "stage",
    phase,
    commandId,
    effectId,
    actor: "test",
    paths: ["file.txt"],
    before,
    ...(phase === "applied" ? { after } : {}),
    ts: phase === "prepared" ? 10 : 20,
  };
}

test("Git success atomically settles effect, task revision, command receipt, and applied audit event", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-git-atomic-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "git-atomic-task";
  const commandId = "11111111-1111-4111-8111-111111111111";
  try {
    const run = runRecord(taskId);
    store.saveRun(run);
    store.beginExecutionGeneration({ taskId, graph });
    store.claimCommand(envelope(taskId, commandId), 5);
    const input = effectInput(taskId, commandId);
    const effectId = runtimeEffectId(input);
    store.prepareGitCommand({
      commandId,
      projectId: "project",
      effect: input,
      event: gitEvent(commandId, effectId, "prepared"),
      at: 10,
    });
    store.transitionEffect(effectId, "in_flight", { reason: "dispatch", at: 11 });
    run.revision = 1;
    const receipt = store.completeGitCommand({
      commandId,
      effectId,
      run,
      result: { workspaceHash: after.workspaceHash, changedPaths: ["file.txt"], effectId, noOp: false },
      event: gitEvent(commandId, effectId, "applied"),
      at: 20,
    });
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.revisionAfter, 1);
    assert.equal(store.getRun(taskId)?.revision, 1);
    assert.equal(store.getEffect(effectId)?.state, "succeeded");
    assert.deepEqual(
      store.listTaskEvents(taskId).filter((event) => event.type === "git-operation").map((event) =>
        (event.payload as Extract<WsEvent, { type: "git-operation" }>).phase),
      ["prepared", "applied"],
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stopped-task Git dispatch becomes uncertain across reopen and blocks every new command without retry", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-git-uncertain-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = "git-uncertain-task";
  const commandId = "22222222-2222-4222-8222-222222222222";
  const command = envelope(taskId, commandId);
  const first = new DurableStore(database);
  try {
    first.saveRun(runRecord(taskId));
    first.beginExecutionGeneration({ taskId, graph });
    first.claimCommand(command, 5);
    const input = effectInput(taskId, commandId);
    const effectId = runtimeEffectId(input);
    first.prepareGitCommand({
      commandId,
      projectId: "project",
      effect: input,
      event: gitEvent(commandId, effectId, "prepared"),
      at: 10,
    });
    first.transitionEffect(effectId, "in_flight", { reason: "dispatch", at: 11 });
  } finally {
    first.close();
  }

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.markRunningRunsInterrupted(), []);
    const effect = reopened.listEffects(taskId)[0];
    assert.equal(effect?.state, "uncertain");
    assert.equal(reopened.getCommand(commandId)?.status, "pending");
    assert.equal(reopened.hasUnsettledGitMutation(taskId, commandId), true);
    assert.equal(reopened.hasProjectMutationLease("project"), true);
    const replay = reopened.claimCommand(command, 30);
    assert.equal(replay.created, false);
    assert.equal(replay.record.status, "pending");

    const secondId = "33333333-3333-4333-8333-333333333333";
    reopened.claimCommand(envelope(taskId, secondId), 31);
    assert.equal(reopened.hasUnsettledGitMutation(taskId, secondId), true);
    assert.equal(reopened.listEffects(taskId).length, 1, "no Git effect was silently dispatched again");

    const otherTaskId = "other-shared-project-task";
    const otherCommandId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    reopened.saveRun(runRecord(otherTaskId));
    reopened.beginExecutionGeneration({ taskId: otherTaskId, graph });
    reopened.claimCommand(envelope(otherTaskId, otherCommandId), 32);
    const otherInput = effectInput(otherTaskId, otherCommandId);
    const otherEffectId = runtimeEffectId(otherInput);
    assert.throws(
      () => reopened.prepareGitCommand({
        commandId: otherCommandId,
        projectId: "project",
        effect: otherInput,
        event: gitEvent(otherCommandId, otherEffectId, "prepared"),
        at: 33,
      }),
      /project_mutation_busy/,
    );
    assert.equal(reopened.listEffects(otherTaskId).length, 0);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("destructive preview tokens are immutable and single-use across command identities", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-preview-token-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "preview-task";
  const firstId = "44444444-4444-4444-8444-444444444444";
  const secondId = "55555555-5555-4555-8555-555555555555";
  const previewToken = "66666666-6666-4666-8666-666666666666";
  try {
    store.saveRun(runRecord(taskId));
    store.beginExecutionGeneration({ taskId, graph });
    const base = {
      protocol: "spaghedag.mutation-preview" as const,
      version: 1 as const,
      previewToken,
      action: "git.discard" as const,
      taskId,
      projectId: "project",
      taskRevision: 0,
      createdAt: 10,
      expiresAt: 10_000,
      workspaceHash: before.workspaceHash,
      confirmationText: "DISCARD 1 FILES",
      selection: { mode: "explicit" as const, requestedPaths: ["file.txt"] },
      paths: ["file.txt"],
      effects: [{ path: "file.txt", operation: "delete" as const, tracked: false }],
      patch: "complete patch",
      truncated: false as const,
      scope: "all" as const,
    };
    const preview: MutationPreviewRecord = {
      ...base,
      selectionHash: createHash("sha256").update(canonicalJson(base)).digest("hex"),
    };
    store.saveMutationPreview(preview);
    const firstEnvelope: TaskCommandEnvelope = {
      ...envelope(taskId, firstId),
      intent: {
        type: "git.discard",
        paths: ["file.txt"],
        scope: "all",
        previewToken,
        confirmation: "DISCARD 1 FILES",
      },
    };
    store.claimCommand(firstEnvelope, 11);
    const firstEffect = { ...effectInput(taskId, firstId), operation: "git.discard", intent: firstEnvelope.intent };
    const firstEffectId = runtimeEffectId(firstEffect);
    store.prepareGitCommand({
      commandId: firstId,
      projectId: "project",
      effect: firstEffect,
      event: { ...gitEvent(firstId, firstEffectId, "prepared"), operation: "discard" },
      preview: {
        token: previewToken,
        action: "git.discard",
        taskRevision: 0,
        workspaceHash: before.workspaceHash,
        selectionHash: preview.selectionHash,
        confirmation: preview.confirmationText,
      },
      at: 12,
    });
    assert.equal(store.getMutationPreview(previewToken)?.consumedByCommandId, firstId);
    store.transitionEffect(firstEffectId, "in_flight", { reason: "test release", at: 12 });
    store.settleFailedGitCommand(firstEffectId, firstId, {
      code: "git_rejected",
      message: "verified unchanged",
    }, 12);

    const secondEnvelope: TaskCommandEnvelope = {
      ...firstEnvelope,
      commandId: secondId,
    };
    store.claimCommand(secondEnvelope, 13);
    const secondEffect = { ...firstEffect, attemptId: secondId, sourceCallId: secondId };
    const secondEffectId = runtimeEffectId(secondEffect);
    assert.throws(
      () => store.prepareGitCommand({
        commandId: secondId,
        projectId: "project",
        effect: secondEffect,
        event: { ...gitEvent(secondId, secondEffectId, "prepared"), operation: "discard" },
        preview: {
          token: previewToken,
          action: "git.discard",
          taskRevision: 0,
          workspaceHash: before.workspaceHash,
          selectionHash: preview.selectionHash,
          confirmation: preview.confirmationText,
        },
        at: 14,
      }),
      /consumed|preview_invalid/,
    );
    assert.equal(store.listEffects(taskId).length, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verified unchanged Git failures reject while changed or unprobeable outcomes remain pending and uncertain", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-git-outcomes-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  try {
    for (const [index, uncertain] of [false, true].entries()) {
      const taskId = `outcome-${index}`;
      const commandId = uncertain
        ? "77777777-7777-4777-8777-777777777777"
        : "88888888-8888-4888-8888-888888888888";
      store.saveRun(runRecord(taskId));
      store.beginExecutionGeneration({ taskId, graph });
      store.claimCommand(envelope(taskId, commandId), 1);
      const input = effectInput(taskId, commandId);
      const effectId = runtimeEffectId(input);
      store.prepareGitCommand({
        commandId,
        projectId: `project-${index}`,
        effect: input,
        event: gitEvent(commandId, effectId, "prepared"),
        at: 2,
      });
      store.transitionEffect(effectId, "in_flight", { reason: "dispatch", at: 3 });
      if (uncertain) {
        const record = store.markGitCommandUncertain(effectId, commandId, "postcondition could not be probed", 4);
        assert.equal(record.status, "pending");
        assert.equal(store.getEffect(effectId)?.state, "uncertain");
        assert.deepEqual(record.result, { effectId, uncertain: true, reason: "postcondition could not be probed" });
      } else {
        const record = store.settleFailedGitCommand(effectId, commandId, {
          code: "git_rejected",
          message: "verified unchanged",
        }, 4);
        assert.equal(record.status, "rejected");
        assert.equal(store.getEffect(effectId)?.state, "failed");
      }
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
