import type {
  GoalEvidence,
  GoalEvidenceInput,
  TaskCommandResult,
  TaskContextRevisionDetail,
  TaskContextRevisionSummary,
  TaskContextView,
  TaskForkLineageEntry,
  TaskForkResult,
  TaskGoalBudget,
  TaskGoalDetail,
  TaskGoalList,
  TaskGoalRecord,
  TaskGoalUsage,
  TaskGoalVerification,
  TaskLineageView,
} from './types.js';
import { parseAutomationTaskProvenance } from './automations.js';

export function parseTuiGoalEvidenceSpec(
  spec: string,
): Pick<GoalEvidenceInput, 'kind' | 'eventSeq' | 'artifactId'> {
  const [visibleKind, provenance] = spec.split(/:(.*)/s, 2);
  const kind = visibleKind === 'operator-note' ? 'operator_note' : visibleKind;
  if (kind === 'event') {
    const eventSeq = Number(provenance);
    if (!Number.isSafeInteger(eventSeq) || eventSeq < 1) {
      throw new Error('event evidence requires event:<positive-seq>');
    }
    return { kind, eventSeq };
  }
  if (kind === 'artifact') {
    if (!provenance) throw new Error('artifact evidence requires artifact:<id>');
    return { kind, artifactId: provenance };
  }
  if ((kind === 'test' || kind === 'operator_note') && provenance === undefined) return { kind };
  throw new Error(
    'evidence kind must be event:<positive-seq>, artifact:<id>, test, or operator-note',
  );
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`invalid ${label}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new Error(`invalid ${label}: expected ${allowEmpty ? 'a string' : 'a non-empty string'}`);
  }
  return value;
}

function optionalString(value: unknown, label: string): void {
  if (value !== undefined) string(value, label);
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`invalid ${label}: expected a safe integer >= ${minimum}`);
  }
  return value as number;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`invalid ${label}: expected a boolean`);
  return value;
}

function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`invalid ${label}: expected an array`);
  const items = value.map((item, index) => string(item, `${label}[${index}]`));
  if (new Set(items).size !== items.length) throw new Error(`invalid ${label}: duplicate value`);
  return items;
}

function oneOf<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (!values.includes(value as T)) throw new Error(`invalid ${label}`);
  return value as T;
}

function goalBudget(value: unknown, label: string): TaskGoalBudget {
  const source = record(value, label);
  for (const key of ['maxTurns', 'maxInputTokens', 'maxOutputTokens', 'maxElapsedMs'] as const) {
    if (source[key] !== undefined) integer(source[key], `${label}.${key}`, 1);
  }
  return source as TaskGoalBudget;
}

function goalUsage(value: unknown, label: string): TaskGoalUsage {
  const source = record(value, label);
  for (const key of ['turns', 'inputTokens', 'outputTokens', 'elapsedMs'] as const) {
    integer(source[key], `${label}.${key}`);
  }
  for (const key of ['inputTokensKnown', 'outputTokensKnown', 'elapsedKnown'] as const) {
    boolean(source[key], `${label}.${key}`);
  }
  return source as unknown as TaskGoalUsage;
}

function goalVerification(value: unknown, label: string): TaskGoalVerification {
  const source = record(value, label);
  boolean(source.required, `${label}.required`);
  strings(source.criteria, `${label}.criteria`);
  oneOf(source.status, ['pending', 'verified', 'failed'] as const, `${label}.status`);
  strings(source.evidenceIds, `${label}.evidenceIds`);
  optionalString(source.summary, `${label}.summary`);
  if (source.updatedAt !== undefined) integer(source.updatedAt, `${label}.updatedAt`);
  return source as unknown as TaskGoalVerification;
}

function goalRecord(value: unknown, label: string): TaskGoalRecord {
  const source = record(value, label);
  string(source.goalId, `${label}.goalId`);
  string(source.taskId, `${label}.taskId`);
  string(source.objective, `${label}.objective`);
  oneOf(
    source.state,
    ['active', 'paused', 'blocked', 'complete', 'cancelled'] as const,
    `${label}.state`,
  );
  goalBudget(source.budget, `${label}.budget`);
  goalUsage(source.usage, `${label}.usage`);
  goalVerification(source.verification, `${label}.verification`);
  integer(source.evidenceCount, `${label}.evidenceCount`);
  string(source.createdByCommandId, `${label}.createdByCommandId`);
  integer(source.createdAt, `${label}.createdAt`);
  integer(source.updatedAt, `${label}.updatedAt`);
  optionalString(source.stateReason, `${label}.stateReason`);
  return source as unknown as TaskGoalRecord;
}

export function validateTaskGoalRecord(
  value: unknown,
  expectedTaskId?: string,
  expectedGoalId?: string,
): TaskGoalRecord {
  const goal = goalRecord(value, 'task goal');
  if (expectedTaskId !== undefined && goal.taskId !== expectedTaskId) {
    throw new Error('server returned a goal for a different task');
  }
  if (expectedGoalId !== undefined && goal.goalId !== expectedGoalId) {
    throw new Error('server returned a different goal');
  }
  return goal;
}

function goalEvidence(value: unknown, label: string): GoalEvidence {
  const source = record(value, label);
  string(source.evidenceId, `${label}.evidenceId`);
  string(source.goalId, `${label}.goalId`);
  const taskId = string(source.taskId, `${label}.taskId`);
  optionalString(source.sourceTaskId, `${label}.sourceTaskId`);
  const sourceTaskId = source.sourceTaskId as string | undefined;
  const kind = oneOf(
    source.kind,
    ['event', 'test', 'artifact', 'operator_note'] as const,
    `${label}.kind`,
  );
  string(source.summary, `${label}.summary`);
  oneOf(source.outcome, ['supports', 'contradicts', 'neutral'] as const, `${label}.outcome`);
  if (source.eventSeq !== undefined) integer(source.eventSeq, `${label}.eventSeq`, 1);
  optionalString(source.artifactId, `${label}.artifactId`);
  if (sourceTaskId !== undefined && sourceTaskId === taskId) {
    throw new Error(`invalid ${label}.sourceTaskId: self-owned evidence must omit sourceTaskId`);
  }
  if (kind === 'event' && (source.eventSeq === undefined || source.artifactId !== undefined)) {
    throw new Error(`invalid ${label}: event evidence requires eventSeq and forbids artifactId`);
  }
  if (kind === 'artifact' && (source.artifactId === undefined || source.eventSeq !== undefined)) {
    throw new Error(`invalid ${label}: artifact evidence requires artifactId and forbids eventSeq`);
  }
  if (
    (kind === 'test' || kind === 'operator_note')
    && (source.eventSeq !== undefined || source.artifactId !== undefined || sourceTaskId !== undefined)
  ) {
    throw new Error(
      `invalid ${label}: ${kind} evidence forbids eventSeq, artifactId, and sourceTaskId`,
    );
  }
  string(source.createdByCommandId, `${label}.createdByCommandId`);
  integer(source.createdAt, `${label}.createdAt`);
  return source as unknown as GoalEvidence;
}

export function validateTaskGoalList(value: unknown, expectedTaskId?: string): TaskGoalList {
  const source = record(value, 'task goal list');
  if (source.protocol !== 'spaghedag.task-goals' || source.version !== 1) {
    throw new Error('invalid task goal list: protocol');
  }
  const taskId = string(source.taskId, 'task goal list.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) {
    throw new Error('server returned goals for a different task');
  }
  integer(source.taskRevision, 'task goal list.taskRevision');
  optionalString(source.activeGoalId, 'task goal list.activeGoalId');
  if (!Array.isArray(source.goals)) throw new Error('invalid task goal list.goals');
  const goals = source.goals.map((item, index) => goalRecord(item, `task goal list.goals[${index}]`));
  if (goals.some((goal) => goal.taskId !== taskId)) throw new Error('task goal belongs to a different task');
  if (new Set(goals.map((goal) => goal.goalId)).size !== goals.length) {
    throw new Error('invalid task goal list: duplicate goalId');
  }
  const active = goals.filter((goal) => goal.state === 'active');
  if (active.length > 1) throw new Error('invalid task goal list: multiple active goals');
  if ((source.activeGoalId ?? undefined) !== active[0]?.goalId) {
    throw new Error('invalid task goal list: activeGoalId does not match active state');
  }
  integer(source.updatedAt, 'task goal list.updatedAt');
  return source as unknown as TaskGoalList;
}

export function validateTaskGoalDetail(
  value: unknown,
  expectedTaskId?: string,
  expectedGoalId?: string,
): TaskGoalDetail {
  const goal = goalRecord(value, 'task goal detail') as TaskGoalDetail;
  if (expectedTaskId !== undefined && goal.taskId !== expectedTaskId) {
    throw new Error('server returned a goal for a different task');
  }
  if (expectedGoalId !== undefined && goal.goalId !== expectedGoalId) {
    throw new Error('server returned a different goal');
  }
  const source = record(value, 'task goal detail');
  if (!Array.isArray(source.evidence)) throw new Error('invalid task goal detail.evidence');
  const evidence = source.evidence.map((item, index) => goalEvidence(item, `task goal detail.evidence[${index}]`));
  if (evidence.some((item) => item.taskId !== goal.taskId || item.goalId !== goal.goalId)) {
    throw new Error('goal evidence belongs to a different goal or task');
  }
  if (new Set(evidence.map((item) => item.evidenceId)).size !== evidence.length) {
    throw new Error('invalid task goal detail: duplicate evidenceId');
  }
  if (goal.evidenceCount !== evidence.length) {
    throw new Error('invalid task goal detail: evidenceCount mismatch');
  }
  return value as TaskGoalDetail;
}

function lineageEntry(value: unknown, label: string): TaskForkLineageEntry {
  const source = record(value, label);
  for (const key of [
    'parentTaskId', 'childTaskId', 'childProjectId', 'baseTurnId', 'commandId',
    'contextRevisionId', 'configDigest', 'referenceDigest',
  ] as const) string(source[key], `${label}.${key}`);
  integer(source.baseEventSeq, `${label}.baseEventSeq`, 1);
  oneOf(source.isolation, ['isolated_git_worktree'] as const, `${label}.isolation`);
  const worktree = record(source.worktree, `${label}.worktree`);
  string(worktree.path, `${label}.worktree.path`);
  string(worktree.headOid, `${label}.worktree.headOid`);
  if (worktree.branch !== null) throw new Error(`invalid ${label}.worktree.branch`);
  oneOf(source.goalInheritance, ['none', 'active', 'all'] as const, `${label}.goalInheritance`);
  strings(source.inheritedGoalIds, `${label}.inheritedGoalIds`);
  optionalString(source.instructionDigest, `${label}.instructionDigest`);
  optionalString(source.extensionDigest, `${label}.extensionDigest`);
  integer(source.createdAt, `${label}.createdAt`);
  return source as unknown as TaskForkLineageEntry;
}

export function validateTaskLineageView(value: unknown, expectedTaskId?: string): TaskLineageView {
  const source = record(value, 'task lineage');
  if (source.protocol !== 'spaghedag.task-lineage' || source.version !== 1) {
    throw new Error('invalid task lineage: protocol');
  }
  const taskId = string(source.taskId, 'task lineage.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) {
    throw new Error('server returned lineage for a different task');
  }
  integer(source.taskRevision, 'task lineage.taskRevision');
  integer(source.headSeq, 'task lineage.headSeq');
  if (source.parent !== undefined && lineageEntry(source.parent, 'task lineage.parent').childTaskId !== taskId) {
    throw new Error('invalid task lineage: parent childTaskId mismatch');
  }
  if (!Array.isArray(source.children)) throw new Error('invalid task lineage.children');
  const children = source.children.map((item, index) => lineageEntry(item, `task lineage.children[${index}]`));
  if (children.some((item) => item.parentTaskId !== taskId)) {
    throw new Error('invalid task lineage: child parentTaskId mismatch');
  }
  if (new Set(children.map((item) => item.childTaskId)).size !== children.length) {
    throw new Error('invalid task lineage: duplicate childTaskId');
  }
  if (source.workspace !== undefined) {
    const workspace = record(source.workspace, 'task lineage.workspace');
    oneOf(workspace.isolation, ['isolated_git_worktree'] as const, 'task lineage.workspace.isolation');
    string(workspace.projectId, 'task lineage.workspace.projectId');
    string(workspace.path, 'task lineage.workspace.path');
    string(workspace.headOid, 'task lineage.workspace.headOid');
    if (workspace.branch !== null) throw new Error('invalid task lineage.workspace.branch');
  }
  optionalString(source.contextRevisionId, 'task lineage.contextRevisionId');
  if (source.goalInheritance !== undefined) {
    oneOf(source.goalInheritance, ['none', 'active', 'all'] as const, 'task lineage.goalInheritance');
  }
  strings(source.inheritedGoalIds, 'task lineage.inheritedGoalIds');
  if (source.createdAt !== undefined) integer(source.createdAt, 'task lineage.createdAt');
  const frozen = record(source.frozen, 'task lineage.frozen');
  string(frozen.configDigest, 'task lineage.frozen.configDigest');
  optionalString(frozen.instructionDigest, 'task lineage.frozen.instructionDigest');
  optionalString(frozen.extensionDigest, 'task lineage.frozen.extensionDigest');
  string(frozen.referenceDigest, 'task lineage.frozen.referenceDigest');
  string(frozen.contextRevisionId, 'task lineage.frozen.contextRevisionId');
  if (source.eligibleBoundary !== undefined) {
    const boundary = record(source.eligibleBoundary, 'task lineage.eligibleBoundary');
    string(boundary.baseTurnId, 'task lineage.eligibleBoundary.baseTurnId');
    integer(boundary.baseEventSeq, 'task lineage.eligibleBoundary.baseEventSeq', 1);
    integer(boundary.headSeq, 'task lineage.eligibleBoundary.headSeq', 1);
  }
  const eligibility = record(source.eligibility, 'task lineage.eligibility');
  boolean(eligibility.canFork, 'task lineage.eligibility.canFork');
  optionalString(eligibility.reason, 'task lineage.eligibility.reason');
  const capabilities = record(source.capabilities, 'task lineage.capabilities');
  boolean(capabilities.isolatedGitWorktree, 'task lineage.capabilities.isolatedGitWorktree');
  if (capabilities.sharedWritable !== false) throw new Error('invalid task lineage.capabilities.sharedWritable');
  if (source.automation !== undefined) parseAutomationTaskProvenance(source.automation, 'task lineage.automation');
  return source as unknown as TaskLineageView;
}

function contextRevision(
  value: unknown,
  label: string,
  includeText: boolean,
): TaskContextRevisionDetail | TaskContextRevisionSummary {
  const source = record(value, label);
  string(source.contextRevisionId, `${label}.contextRevisionId`);
  string(source.taskId, `${label}.taskId`);
  integer(source.ordinal, `${label}.ordinal`, 1);
  optionalString(source.parentContextRevisionId, `${label}.parentContextRevisionId`);
  oneOf(source.kind, ['initial', 'manual_compaction', 'fork'] as const, `${label}.kind`);
  oneOf(source.dispatchMode, ['native', 'fresh_replay'] as const, `${label}.dispatchMode`);
  const eventSource = record(source.source, `${label}.source`);
  integer(eventSource.fromSeq, `${label}.source.fromSeq`);
  integer(eventSource.toSeq, `${label}.source.toSeq`);
  integer(eventSource.eventCount, `${label}.source.eventCount`);
  string(eventSource.sha256, `${label}.source.sha256`);
  const summary = record(source.summary, `${label}.summary`);
  if (includeText) string(summary.text, `${label}.summary.text`, true);
  else if (summary.text !== undefined) throw new Error(`invalid ${label}.summary.text: list summaries omit text`);
  string(summary.sha256, `${label}.summary.sha256`);
  integer(summary.bytes, `${label}.summary.bytes`);
  oneOf(summary.origin, ['operator', 'task_event'] as const, `${label}.summary.origin`);
  optionalString(summary.provider, `${label}.summary.provider`);
  optionalString(summary.model, `${label}.summary.model`);
  optionalString(summary.effort, `${label}.summary.effort`);
  if (summary.eventSeq !== undefined) integer(summary.eventSeq, `${label}.summary.eventSeq`, 1);
  const retained = record(source.retained, `${label}.retained`);
  optionalString(retained.instructionDigest, `${label}.retained.instructionDigest`);
  optionalString(retained.extensionDigest, `${label}.retained.extensionDigest`);
  string(retained.referenceDigest, `${label}.retained.referenceDigest`);
  optionalString(retained.goalDigest, `${label}.retained.goalDigest`);
  const estimate = record(source.estimate, `${label}.estimate`);
  integer(estimate.beforeTokens, `${label}.estimate.beforeTokens`);
  integer(estimate.afterTokens, `${label}.estimate.afterTokens`);
  if (estimate.method !== 'bytes_div_4') throw new Error(`invalid ${label}.estimate.method`);
  const verification = record(source.verification, `${label}.verification`);
  if (
    verification.status !== 'structurally_verified'
    || verification.sourceHashVerified !== true
    || verification.summaryHashVerified !== true
    || verification.semanticStatus !== 'unverified'
  ) throw new Error(`invalid ${label}.verification`);
  integer(verification.verifiedAt, `${label}.verification.verifiedAt`);
  optionalString(source.createdByCommandId, `${label}.createdByCommandId`);
  integer(source.createdAt, `${label}.createdAt`);
  if (!includeText) boolean(source.active, `${label}.active`);
  return source as unknown as TaskContextRevisionDetail | TaskContextRevisionSummary;
}

export function validateTaskContextView(value: unknown, expectedTaskId?: string): TaskContextView {
  const source = record(value, 'task context');
  if (source.protocol !== 'spaghedag.task-context' || source.version !== 1) {
    throw new Error('invalid task context: protocol');
  }
  const taskId = string(source.taskId, 'task context.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) {
    throw new Error('server returned context for a different task');
  }
  integer(source.taskRevision, 'task context.taskRevision');
  const activeId = string(source.activeContextRevisionId, 'task context.activeContextRevisionId');
  if (!Array.isArray(source.revisions)) throw new Error('invalid task context.revisions');
  const revisions = source.revisions.map((item, index) => (
    contextRevision(item, `task context.revisions[${index}]`, false) as TaskContextRevisionSummary
  ));
  if (revisions.some((item) => item.taskId !== taskId)) {
    throw new Error('task context revision belongs to a different task');
  }
  if (new Set(revisions.map((item) => item.contextRevisionId)).size !== revisions.length) {
    throw new Error('invalid task context: duplicate contextRevisionId');
  }
  const active = revisions.filter((item) => item.active);
  if (active.length !== 1 || active[0]?.contextRevisionId !== activeId) {
    throw new Error('invalid task context: active revision mismatch');
  }
  const eligibility = record(source.eligibility, 'task context.eligibility');
  boolean(eligibility.canCompact, 'task context.eligibility.canCompact');
  optionalString(eligibility.reason, 'task context.eligibility.reason');
  integer(eligibility.headSeq, 'task context.eligibility.headSeq');
  if (eligibility.requiredQueueMode !== 'paused') {
    throw new Error('invalid task context.eligibility.requiredQueueMode');
  }
  const capabilities = record(source.capabilities, 'task context.capabilities');
  boolean(capabilities.manualCompaction, 'task context.capabilities.manualCompaction');
  if (
    capabilities.automaticCompaction !== false
    || capabilities.deletesTranscript !== false
    || !['fresh_session_replay', 'unsupported'].includes(String(capabilities.providerContextReduction))
    || capabilities.combinedRewind !== false
  ) throw new Error('invalid task context.capabilities');
  integer(source.updatedAt, 'task context.updatedAt');
  return source as unknown as TaskContextView;
}

export function validateTaskContextRevisionDetail(
  value: unknown,
  expectedTaskId?: string,
  expectedRevisionId?: string,
): TaskContextRevisionDetail {
  const revision = contextRevision(value, 'task context revision', true) as TaskContextRevisionDetail;
  if (expectedTaskId !== undefined && revision.taskId !== expectedTaskId) {
    throw new Error('server returned a context revision for a different task');
  }
  if (expectedRevisionId !== undefined && revision.contextRevisionId !== expectedRevisionId) {
    throw new Error('server returned a different context revision');
  }
  return revision;
}

export function validateTaskForkResult(
  receipt: TaskCommandResult,
  expectedChildTaskId?: string,
): TaskForkResult {
  const source = record(receipt.result, 'task fork result');
  const entry = lineageEntry({
    ...source,
    commandId: receipt.commandId,
    createdAt: 0,
  }, 'task fork result');
  if (entry.parentTaskId !== receipt.taskId) throw new Error('task fork result parentTaskId mismatch');
  if (expectedChildTaskId !== undefined && entry.childTaskId !== expectedChildTaskId) {
    throw new Error('task fork result childTaskId mismatch');
  }
  integer(source.parentRevisionAfter, 'task fork result.parentRevisionAfter');
  if (source.childRevision !== 0) throw new Error('invalid task fork result.childRevision');
  return source as unknown as TaskForkResult;
}

function limit(value: number | undefined): string {
  return value === undefined ? 'unbounded' : value.toLocaleString();
}

function durationLimit(value: number | undefined): string {
  return value === undefined ? 'unbounded' : `${value.toLocaleString()}ms`;
}

function known(value: number, isKnown: boolean): string {
  return isKnown ? value.toLocaleString() : 'unknown';
}

export function formatTaskGoalsHuman(view: TaskGoalList): string {
  const lines = [
    `task ${view.taskId} · revision ${view.taskRevision} · active goal ${view.activeGoalId ?? 'none'}`,
    'automatic goal driving unsupported · pausing a goal does not pause the operator queue',
  ];
  if (view.goals.length === 0) lines.push('(no durable goals)');
  for (const goal of view.goals) {
    lines.push(`${goal.state === 'active' ? '●' : '○'} ${goal.state.padEnd(9)} ${goal.goalId} · ${goal.objective.replace(/\s+/g, ' ').trim()}`);
    lines.push(
      `  usage turns ${goal.usage.turns.toLocaleString()}/${limit(goal.budget.maxTurns)}`
        + ` · input ${known(goal.usage.inputTokens, goal.usage.inputTokensKnown)}/${limit(goal.budget.maxInputTokens)}`
        + ` · output ${known(goal.usage.outputTokens, goal.usage.outputTokensKnown)}/${limit(goal.budget.maxOutputTokens)}`
        + ` · elapsed ${goal.usage.elapsedKnown ? `${goal.usage.elapsedMs.toLocaleString()}ms` : 'unknown'}/${durationLimit(goal.budget.maxElapsedMs)}`,
    );
    lines.push(
      `  verification ${goal.verification.required ? 'required' : 'optional'}:${goal.verification.status}`
        + ` · criteria ${goal.verification.criteria.length} · evidence ${goal.evidenceCount}`,
    );
    if (goal.stateReason) lines.push(`  reason: ${goal.stateReason}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatTaskGoalDetailHuman(goal: TaskGoalDetail): string {
  const lines = [
    `goal ${goal.goalId} · task ${goal.taskId} · ${goal.state}`,
    goal.objective,
    `usage turns ${goal.usage.turns.toLocaleString()}/${limit(goal.budget.maxTurns)}`
      + ` · input ${known(goal.usage.inputTokens, goal.usage.inputTokensKnown)}/${limit(goal.budget.maxInputTokens)}`
      + ` · output ${known(goal.usage.outputTokens, goal.usage.outputTokensKnown)}/${limit(goal.budget.maxOutputTokens)}`
      + ` · elapsed ${goal.usage.elapsedKnown ? `${goal.usage.elapsedMs.toLocaleString()}ms` : 'unknown'}/${durationLimit(goal.budget.maxElapsedMs)}`,
    `verification ${goal.verification.required ? 'required' : 'optional'}:${goal.verification.status} · evidence ${goal.evidenceCount}`,
  ];
  if (goal.stateReason) lines.push(`state reason: ${goal.stateReason}`);
  if (goal.verification.criteria.length > 0) {
    lines.push('verification criteria:');
    goal.verification.criteria.forEach((item) => lines.push(`  - ${item}`));
  }
  if (goal.verification.summary) lines.push(`verification summary: ${goal.verification.summary}`);
  if (goal.evidence.length === 0) lines.push('(no evidence records)');
  for (const item of goal.evidence) {
    const sourceTaskId = item.sourceTaskId ?? item.taskId;
    const coordinate = item.eventSeq !== undefined
      ? `event ${item.eventSeq}`
      : item.artifactId !== undefined
        ? `artifact ${item.artifactId}`
        : undefined;
    const provenance = coordinate
      ? item.sourceTaskId
        ? ` · inherited from task ${sourceTaskId} · ${coordinate}`
        : ` · source task ${sourceTaskId} · ${coordinate}`
      : '';
    lines.push(
      `${item.outcome.padEnd(11)} ${item.kind.padEnd(13)} ${item.evidenceId} · ${item.summary}`
        + provenance,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatTaskLineageHuman(view: TaskLineageView): string {
  const lines = [
    `task ${view.taskId} · revision ${view.taskRevision} · head ${view.headSeq} · fork ${view.eligibility.canFork ? 'eligible' : 'blocked'}${view.eligibility.reason ? ` (${view.eligibility.reason})` : ''}`,
    `capabilities · isolated Git worktree ${view.capabilities.isolatedGitWorktree ? 'available' : 'unavailable'} · shared writable unavailable`,
    `frozen config ${view.frozen.configDigest} · context ${view.frozen.contextRevisionId}`,
  ];
  if (view.eligibleBoundary) {
    lines.push(`latest completed boundary · turn ${view.eligibleBoundary.baseTurnId} · event ${view.eligibleBoundary.baseEventSeq} · head ${view.eligibleBoundary.headSeq}`);
  }
  if (view.parent) lines.push(`parent ${view.parent.parentTaskId} · turn ${view.parent.baseTurnId} · ${view.parent.isolation}`);
  if (view.children.length === 0) lines.push('(no child forks)');
  for (const child of view.children) {
    lines.push(`child ${child.childTaskId} · turn ${child.baseTurnId}@${child.baseEventSeq} · goals ${child.goalInheritance} · ${child.worktree.path}`);
  }
  if (view.workspace) lines.push(`workspace ${view.workspace.path} · ${view.workspace.headOid} · isolated Git worktree`);
  if (view.automation) {
    lines.push(`automation origin ${view.automation.automationId} · occurrence ${view.automation.occurrenceId} · definition ${view.automation.definitionRevision}`);
    lines.push(`automation task snapshot ${view.automation.taskSnapshotDigest} · selector ${view.automation.selectorDigest} · dispatched ${view.automation.dispatchedAt ?? 'pending'}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatTaskContextHuman(view: TaskContextView): string {
  const lines = [
    `task ${view.taskId} · revision ${view.taskRevision} · active context ${view.activeContextRevisionId}`,
    `compaction ${view.eligibility.canCompact ? 'eligible' : 'blocked'}${view.eligibility.reason ? ` (${view.eligibility.reason})` : ''} · head ${view.eligibility.headSeq} · queue must be paused`,
    `capabilities · manual ${view.capabilities.manualCompaction ? 'available' : 'unavailable'} · automatic unavailable · ${view.capabilities.providerContextReduction}`,
    'transcript retained · combined rewind unavailable',
  ];
  for (const revision of view.revisions) {
    lines.push(
      `${revision.active ? '●' : '○'} #${revision.ordinal} ${revision.kind} · ${revision.contextRevisionId}`
        + ` · ${revision.dispatchMode} · events ${revision.source.fromSeq}-${revision.source.toSeq} (${revision.source.eventCount})`,
    );
    lines.push(
      `  estimate ${revision.estimate.beforeTokens.toLocaleString()} → ${revision.estimate.afterTokens.toLocaleString()} tokens (${revision.estimate.method})`
        + ` · structural verified · semantic unverified`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatTaskContextRevisionHuman(revision: TaskContextRevisionDetail): string {
  return [
    `context ${revision.contextRevisionId} · task ${revision.taskId} · #${revision.ordinal} ${revision.kind}`,
    `dispatch ${revision.dispatchMode} · source events ${revision.source.fromSeq}-${revision.source.toSeq} (${revision.source.eventCount}) · ${revision.source.sha256}`,
    `estimate ${revision.estimate.beforeTokens.toLocaleString()} → ${revision.estimate.afterTokens.toLocaleString()} tokens (${revision.estimate.method})`,
    `verification structurally_verified · source hash verified · summary hash verified · semantic ${revision.verification.semanticStatus}`,
    `summary ${revision.summary.origin}${revision.summary.provider ? ` · ${revision.summary.provider}/${revision.summary.model ?? ''}${revision.summary.effort ? `:${revision.summary.effort}` : ''}` : ''} · ${revision.summary.bytes.toLocaleString()} bytes`,
    revision.summary.text,
    'transcript retained · this revision activates through fresh-session replay when compacted',
  ].join('\n') + '\n';
}
