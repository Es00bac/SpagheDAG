import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatTaskContextHuman,
  formatTaskContextRevisionHuman,
  formatTaskGoalDetailHuman,
  formatTaskGoalsHuman,
  formatTaskLineageHuman,
  parseTuiGoalEvidenceSpec,
  validateTaskContextRevisionDetail,
  validateTaskContextView,
  validateTaskForkResult,
  validateTaskGoalDetail,
  validateTaskGoalList,
  validateTaskGoalRecord,
  validateTaskLineageView,
} from './taskLifecycle.js';
import type {
  TaskCommandResult,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskGoalDetail,
  TaskGoalList,
  TaskLineageView,
} from './types.js';

function detailGoal(): TaskGoalDetail {
  return {
    goalId: 'goal-one',
    taskId: 'task-one',
    objective: 'Ship the durable lifecycle tranche',
    state: 'active',
    budget: { maxTurns: 8, maxInputTokens: 10_000 },
    usage: {
      turns: 2,
      inputTokens: 0,
      outputTokens: 900,
      elapsedMs: 0,
      inputTokensKnown: false,
      outputTokensKnown: true,
      elapsedKnown: false,
    },
    verification: {
      required: true,
      criteria: ['full CLI suite passes'],
      status: 'pending',
      evidenceIds: ['evidence-one'],
    },
    evidenceCount: 1,
    createdByCommandId: 'command-goal',
    createdAt: 1,
    updatedAt: 2,
    evidence: [{
      evidenceId: 'evidence-one',
      goalId: 'goal-one',
      taskId: 'task-one',
      kind: 'test',
      summary: 'Focused tests passed',
      outcome: 'supports',
      createdByCommandId: 'command-evidence',
      createdAt: 2,
    }],
  };
}

function goals(): TaskGoalList {
  const { evidence: _evidence, ...goal } = detailGoal();
  return {
    protocol: 'spaghedag.task-goals',
    version: 1,
    taskId: 'task-one',
    taskRevision: 7,
    activeGoalId: 'goal-one',
    goals: [goal],
    updatedAt: 3,
  };
}

function revision(text = 'Keep the exact task boundary and verified facts.'): TaskContextRevisionDetail {
  return {
    contextRevisionId: 'context-two',
    taskId: 'task-one',
    ordinal: 2,
    parentContextRevisionId: 'context-one',
    kind: 'manual_compaction',
    dispatchMode: 'fresh_replay',
    source: { fromSeq: 1, toSeq: 14, eventCount: 14, sha256: 'a'.repeat(64) },
    summary: {
      text,
      sha256: 'b'.repeat(64),
      bytes: Buffer.byteLength(text),
      origin: 'operator',
    },
    retained: { referenceDigest: 'c'.repeat(64), goalDigest: 'd'.repeat(64) },
    estimate: { beforeTokens: 3_000, afterTokens: 400, method: 'bytes_div_4' },
    verification: {
      status: 'structurally_verified',
      sourceHashVerified: true,
      summaryHashVerified: true,
      semanticStatus: 'unverified',
      verifiedAt: 5,
    },
    createdByCommandId: 'command-compact',
    createdAt: 5,
  };
}

function context(): TaskContextView {
  const { summary, ...base } = revision();
  return {
    protocol: 'spaghedag.task-context',
    version: 1,
    taskId: 'task-one',
    taskRevision: 8,
    activeContextRevisionId: 'context-two',
    revisions: [{ ...base, summary: { ...summary, text: undefined } as never, active: true }],
    eligibility: { canCompact: true, headSeq: 14, requiredQueueMode: 'paused' },
    capabilities: {
      manualCompaction: true,
      automaticCompaction: false,
      deletesTranscript: false,
      providerContextReduction: 'fresh_session_replay',
      combinedRewind: false,
    },
    updatedAt: 6,
  };
}

function lineage(): TaskLineageView {
  return {
    protocol: 'spaghedag.task-lineage',
    version: 1,
    taskId: 'task-one',
    taskRevision: 9,
    headSeq: 14,
    children: [],
    inheritedGoalIds: [],
    frozen: {
      configDigest: 'a'.repeat(64),
      referenceDigest: 'b'.repeat(64),
      contextRevisionId: 'context-two',
    },
    eligibleBoundary: { baseTurnId: 'turn-three', baseEventSeq: 13, headSeq: 14 },
    eligibility: { canFork: true },
    capabilities: { isolatedGitWorktree: true, sharedWritable: false },
  };
}

test('goal resources preserve budget, unknown usage, verification, and evidence truth', () => {
  assert.equal(validateTaskGoalList(goals(), 'task-one').activeGoalId, 'goal-one');
  assert.equal(validateTaskGoalRecord(goals().goals[0], 'task-one', 'goal-one').state, 'active');
  assert.equal(validateTaskGoalDetail(detailGoal(), 'task-one', 'goal-one').evidence[0]?.kind, 'test');
  const list = formatTaskGoalsHuman(goals());
  assert.match(list, /revision 7 · active goal goal-one/);
  assert.match(list, /input unknown\/10,000/);
  assert.match(list, /elapsed unknown\/unbounded/);
  assert.doesNotMatch(list, /unknownms|unboundedms/);
  assert.match(formatTaskGoalDetailHuman(detailGoal()), /verification required:pending · evidence 1/);

  const mismatch = structuredClone(goals()) as TaskGoalList;
  delete mismatch.activeGoalId;
  assert.throws(() => validateTaskGoalList(mismatch), /activeGoalId/);
  const badCount = structuredClone(detailGoal()) as TaskGoalDetail;
  badCount.evidenceCount = 2;
  assert.throws(() => validateTaskGoalDetail(badCount), /evidenceCount mismatch/);
});

test('inherited goal evidence preserves and renders exact parent task coordinates', () => {
  const inherited = structuredClone(detailGoal());
  inherited.evidence = [{
    evidenceId: 'evidence-parent-event',
    goalId: inherited.goalId,
    taskId: inherited.taskId,
    sourceTaskId: 'task-parent',
    kind: 'event',
    summary: 'Parent verification event',
    outcome: 'supports',
    eventSeq: 44,
    createdByCommandId: 'command-parent-evidence',
    createdAt: 3,
  }, {
    evidenceId: 'evidence-parent-artifact',
    goalId: inherited.goalId,
    taskId: inherited.taskId,
    sourceTaskId: 'task-grandparent',
    kind: 'artifact',
    summary: 'Inherited build artifact',
    outcome: 'supports',
    artifactId: 'artifact-parent-build',
    createdByCommandId: 'command-parent-artifact',
    createdAt: 4,
  }];
  inherited.evidenceCount = inherited.evidence.length;
  inherited.verification.evidenceIds = inherited.evidence.map((item) => item.evidenceId);

  const parsed = validateTaskGoalDetail(inherited, 'task-one', 'goal-one');
  assert.equal(parsed.evidence[0]?.sourceTaskId, 'task-parent');
  assert.equal(
    JSON.parse(JSON.stringify(parsed)).evidence[1].sourceTaskId,
    'task-grandparent',
  );
  const rendered = formatTaskGoalDetailHuman(parsed);
  assert.match(rendered, /inherited from task task-parent · event 44/);
  assert.match(rendered, /inherited from task task-grandparent · artifact artifact-parent-build/);
});

test('goal evidence parser rejects noncanonical inherited provenance', () => {
  const invalid = (patch: Record<string, unknown>) => {
    const detail = structuredClone(detailGoal()) as unknown as Record<string, unknown>;
    const evidence = (detail.evidence as Array<Record<string, unknown>>)[0]!;
    Object.assign(evidence, patch);
    return detail;
  };

  assert.throws(
    () => validateTaskGoalDetail(invalid({ sourceTaskId: 'task-one' })),
    /self-owned evidence must omit sourceTaskId/,
  );
  assert.throws(
    () => validateTaskGoalDetail(invalid({ sourceTaskId: 'task-parent' })),
    /test evidence forbids.*sourceTaskId/,
  );
  assert.throws(
    () => validateTaskGoalDetail(invalid({ kind: 'event', sourceTaskId: 'task-parent' })),
    /event evidence requires eventSeq/,
  );
  assert.throws(
    () => validateTaskGoalDetail(invalid({
      kind: 'artifact', sourceTaskId: 'task-parent', artifactId: 'artifact-one', eventSeq: 2,
    })),
    /artifact evidence requires artifactId and forbids eventSeq/,
  );
});

test('TUI evidence syntax binds exact event/artifact provenance and rejects ambiguous kinds', () => {
  assert.deepEqual(parseTuiGoalEvidenceSpec('event:44'), { kind: 'event', eventSeq: 44 });
  assert.deepEqual(parseTuiGoalEvidenceSpec('artifact:build/output.json'), {
    kind: 'artifact', artifactId: 'build/output.json',
  });
  assert.deepEqual(parseTuiGoalEvidenceSpec('test'), { kind: 'test' });
  assert.deepEqual(parseTuiGoalEvidenceSpec('operator-note'), { kind: 'operator_note' });
  assert.throws(() => parseTuiGoalEvidenceSpec('event'), /event:<positive-seq>/);
  assert.throws(() => parseTuiGoalEvidenceSpec('artifact'), /artifact:<id>/);
  assert.throws(() => parseTuiGoalEvidenceSpec('test:4'), /evidence kind must be/);
});

test('lineage view binds revision, head, exact latest boundary, and isolated-only capability', () => {
  const view = validateTaskLineageView(lineage(), 'task-one');
  assert.equal(view.taskRevision, 9);
  assert.equal(view.headSeq, view.eligibleBoundary?.headSeq);
  const rendered = formatTaskLineageHuman(view);
  assert.match(rendered, /revision 9 · head 14 · fork eligible/);
  assert.match(rendered, /latest completed boundary · turn turn-three · event 13 · head 14/);
  assert.match(rendered, /shared writable unavailable/);

  const missingRevision = structuredClone(lineage()) as unknown as Record<string, unknown>;
  delete missingRevision.taskRevision;
  assert.throws(() => validateTaskLineageView(missingRevision), /taskRevision/);
});

test('fork receipt stays parent-scoped while child identity and isolated worktree are exact', () => {
  const receipt: TaskCommandResult = {
    protocol: 'spaghedag.task-command-results', version: 1,
    commandId: 'command-fork', taskId: 'task-one', intentType: 'task.fork',
    status: 'applied', replayed: false,
    result: {
      parentTaskId: 'task-one', childTaskId: 'task-two', childProjectId: 'project-two',
      baseTurnId: 'turn-three', baseEventSeq: 13, parentRevisionAfter: 10, childRevision: 0,
      isolation: 'isolated_git_worktree',
      worktree: { path: '/worktrees/task-two', headOid: 'head', branch: null },
      contextRevisionId: 'context-child', goalInheritance: 'none', inheritedGoalIds: [],
      configDigest: 'a'.repeat(64), referenceDigest: 'b'.repeat(64),
    },
  };
  assert.equal(validateTaskForkResult(receipt, 'task-two').parentTaskId, receipt.taskId);
  assert.throws(
    () => validateTaskForkResult({ ...receipt, taskId: 'wrong-parent' }, 'task-two'),
    /parentTaskId mismatch/,
  );
});

test('context views expose verified structure, unverified semantics, fresh replay, and transcript retention', () => {
  const view = validateTaskContextView(context(), 'task-one');
  assert.equal(view.eligibility.requiredQueueMode, 'paused');
  const rendered = formatTaskContextHuman(view);
  assert.match(rendered, /manual available · automatic unavailable · fresh_session_replay/);
  assert.match(rendered, /transcript retained · combined rewind unavailable/);
  assert.match(rendered, /structural verified · semantic unverified/);

  const detail = validateTaskContextRevisionDetail(revision(), 'task-one', 'context-two');
  assert.match(formatTaskContextRevisionHuman(detail), /verification structurally_verified/);
  assert.match(formatTaskContextRevisionHuman(detail), /transcript retained/);

  const semanticLie = structuredClone(revision()) as unknown as Record<string, any>;
  semanticLie.verification.semanticStatus = 'verified';
  assert.throws(() => validateTaskContextRevisionDetail(semanticLie), /verification/);
});
