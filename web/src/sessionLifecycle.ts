import type {
  GoalEvidence,
  TaskContextRevisionDetail,
  TaskContextRevisionSummary,
  TaskContextView,
  TaskForkResult,
  TaskForkLineageEntry,
  TaskGoalBudget,
  TaskGoalDetail,
  TaskGoalList,
  TaskGoalRecord,
  TaskLineageView,
  WsEvent,
} from "./types";
import { parseAutomationTaskProvenance } from "./automations";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function natural(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function textList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => text(item));
}

function invalid(resource: string, detail: string): never {
  throw new Error(`server returned invalid ${resource}: ${detail}`);
}

function parseBudget(value: unknown, resource: string): TaskGoalBudget {
  const budget = record(value);
  if (!budget) invalid(resource, "budget is missing");
  const result: TaskGoalBudget = {};
  for (const field of ["maxTurns", "maxInputTokens", "maxOutputTokens", "maxElapsedMs"] as const) {
    if (budget[field] !== undefined) {
      if (!positive(budget[field])) invalid(resource, `${field} must be a positive safe integer`);
      result[field] = budget[field] as number;
    }
  }
  return result;
}

function parseEvidence(value: unknown, expectedTaskId: string, expectedGoalId: string, index: number): GoalEvidence {
  const item = record(value);
  const label = `evidence ${index + 1}`;
  if (!item || !text(item.evidenceId) || item.goalId !== expectedGoalId || item.taskId !== expectedTaskId) {
    invalid("goal detail", `${label} has invalid identity`);
  }
  if (!["event", "test", "artifact", "operator_note"].includes(String(item.kind))) {
    invalid("goal detail", `${label} has invalid kind`);
  }
  if (item.sourceTaskId !== undefined) {
    if (!text(item.sourceTaskId)) invalid("goal detail", `${label} has invalid source task`);
    if (item.sourceTaskId === item.taskId) {
      invalid("goal detail", `${label} source task must differ from its owning task`);
    }
    if (item.kind !== "event" && item.kind !== "artifact") {
      invalid("goal detail", `${label} source task is only valid for event or artifact evidence`);
    }
  }
  if (!["supports", "contradicts", "neutral"].includes(String(item.outcome)) || !text(item.summary)) {
    invalid("goal detail", `${label} has invalid outcome or summary`);
  }
  if (item.eventSeq !== undefined && !positive(item.eventSeq)) invalid("goal detail", `${label} has invalid event sequence`);
  if (item.artifactId !== undefined && !text(item.artifactId)) invalid("goal detail", `${label} has invalid artifact ID`);
  if (item.kind === "event" && (!positive(item.eventSeq) || item.artifactId !== undefined)) {
    invalid("goal detail", `${label} event evidence requires only an event sequence`);
  }
  if (item.kind === "artifact" && (!text(item.artifactId) || item.eventSeq !== undefined)) {
    invalid("goal detail", `${label} artifact evidence requires only an artifact ID`);
  }
  if ((item.kind === "test" || item.kind === "operator_note")
    && (item.eventSeq !== undefined || item.artifactId !== undefined)) {
    invalid("goal detail", `${label} ${item.kind} evidence cannot carry event or artifact identity`);
  }
  if (!text(item.createdByCommandId) || !timestamp(item.createdAt)) invalid("goal detail", `${label} has invalid provenance`);
  return item as unknown as GoalEvidence;
}

function parseGoal(value: unknown, expectedTaskId: string, resource: string): TaskGoalRecord {
  const goal = record(value);
  if (!goal || !text(goal.goalId) || goal.taskId !== expectedTaskId || !text(goal.objective)) {
    invalid(resource, "goal identity or objective is invalid");
  }
  if (!["active", "paused", "blocked", "complete", "cancelled"].includes(String(goal.state))) {
    invalid(resource, "goal state is invalid");
  }
  const usage = record(goal.usage);
  if (!usage || !natural(usage.turns) || !natural(usage.inputTokens) || !natural(usage.outputTokens)
    || !natural(usage.elapsedMs) || typeof usage.inputTokensKnown !== "boolean"
    || typeof usage.outputTokensKnown !== "boolean" || typeof usage.elapsedKnown !== "boolean") {
    invalid(resource, "goal usage is invalid");
  }
  const verification = record(goal.verification);
  if (!verification || typeof verification.required !== "boolean" || !textList(verification.criteria)
    || !["pending", "verified", "failed"].includes(String(verification.status))
    || !textList(verification.evidenceIds)) {
    invalid(resource, "goal verification is invalid");
  }
  if (verification.summary !== undefined && typeof verification.summary !== "string") invalid(resource, "verification summary is invalid");
  if (verification.updatedAt !== undefined && !timestamp(verification.updatedAt)) invalid(resource, "verification timestamp is invalid");
  if (!natural(goal.evidenceCount) || !text(goal.createdByCommandId)
    || !timestamp(goal.createdAt) || !timestamp(goal.updatedAt)) {
    invalid(resource, "goal provenance is invalid");
  }
  if (goal.stateReason !== undefined && typeof goal.stateReason !== "string") invalid(resource, "goal state reason is invalid");
  return {
    ...(goal as unknown as TaskGoalRecord),
    budget: parseBudget(goal.budget, resource),
  };
}

export function parseTaskGoalList(value: unknown, expectedTaskId: string): TaskGoalList {
  const list = record(value);
  if (!list || list.protocol !== "spaghedag.task-goals" || list.version !== 1 || list.taskId !== expectedTaskId) {
    invalid("goal list", "unsupported protocol or task identity");
  }
  if (!natural(list.taskRevision) || !Array.isArray(list.goals) || list.goals.length > 100 || !timestamp(list.updatedAt)) {
    invalid("goal list", "revision, goals, or timestamp is invalid");
  }
  const goals = list.goals.map((goal) => parseGoal(goal, expectedTaskId, "goal list"));
  if (new Set(goals.map((goal) => goal.goalId)).size !== goals.length) invalid("goal list", "goal IDs are not unique");
  if (list.activeGoalId !== undefined) {
    if (!text(list.activeGoalId) || !goals.some((goal) => goal.goalId === list.activeGoalId)) {
      invalid("goal list", "active goal ID is not present in the bounded list");
    }
  }
  return { ...(list as unknown as TaskGoalList), goals };
}

export function parseTaskGoalRecord(value: unknown, expectedTaskId: string, expectedGoalId?: string): TaskGoalRecord {
  const goal = parseGoal(value, expectedTaskId, "goal receipt");
  if (expectedGoalId && goal.goalId !== expectedGoalId) invalid("goal receipt", "goal ID does not match the command");
  return goal;
}

export function parseTaskGoalDetail(value: unknown, expectedTaskId: string, expectedGoalId?: string): TaskGoalDetail {
  const goal = parseGoal(value, expectedTaskId, "goal detail");
  if (expectedGoalId && goal.goalId !== expectedGoalId) invalid("goal detail", "goal ID does not match the request");
  const source = record(value)!;
  if (!Array.isArray(source.evidence) || source.evidence.length > 500) invalid("goal detail", "evidence list is missing or exceeds its bound");
  const evidence = source.evidence.map((item, index) => parseEvidence(item, expectedTaskId, goal.goalId, index));
  if (evidence.length !== goal.evidenceCount) invalid("goal detail", "evidence count does not match the complete detail ledger");
  return {
    ...goal,
    evidence,
  };
}

function parseLineageEntry(value: unknown, index: number): TaskForkLineageEntry {
  const entry = record(value);
  const label = `lineage entry ${index + 1}`;
  if (!entry || !text(entry.parentTaskId) || !text(entry.childTaskId) || !text(entry.childProjectId)
    || !text(entry.baseTurnId) || !positive(entry.baseEventSeq) || !text(entry.commandId)
    || entry.isolation !== "isolated_git_worktree" || !text(entry.contextRevisionId)
    || !["none", "active", "all"].includes(String(entry.goalInheritance))
    || !textList(entry.inheritedGoalIds) || !text(entry.configDigest) || !text(entry.referenceDigest)
    || !timestamp(entry.createdAt)) {
    invalid("task lineage", `${label} is invalid`);
  }
  if (entry.instructionDigest !== undefined && !text(entry.instructionDigest)) invalid("task lineage", `${label} instruction digest is invalid`);
  for (const optional of ["instructionDigest", "extensionDigest", "mcpDigest", "pluginDigest", "agentProfileDigest"] as const) {
    if (entry[optional] !== undefined && !text(entry[optional])) invalid("task lineage", `${label} ${optional} is invalid`);
  }
  const worktree = record(entry.worktree);
  if (!worktree || !text(worktree.path) || !text(worktree.headOid) || worktree.branch !== null) {
    invalid("task lineage", `${label} worktree is invalid`);
  }
  return entry as unknown as TaskForkLineageEntry;
}

export function parseTaskLineageView(value: unknown, expectedTaskId: string): TaskLineageView {
  const lineage = record(value);
  if (!lineage || lineage.protocol !== "spaghedag.task-lineage" || lineage.version !== 1
    || lineage.taskId !== expectedTaskId || !natural(lineage.taskRevision) || !natural(lineage.headSeq)
    || !Array.isArray(lineage.children) || lineage.children.length > 100 || !textList(lineage.inheritedGoalIds)) {
    invalid("task lineage", "protocol, task identity, revision, or children are invalid");
  }
  const frozen = record(lineage.frozen);
  if (!frozen || !text(frozen.configDigest) || !text(frozen.referenceDigest) || !text(frozen.contextRevisionId)) {
    invalid("task lineage", "frozen configuration evidence is invalid");
  }
  for (const optional of ["instructionDigest", "extensionDigest", "mcpDigest", "pluginDigest", "agentProfileDigest"] as const) {
    if (frozen[optional] !== undefined && !text(frozen[optional])) invalid("task lineage", `${optional} is invalid`);
  }
  const eligibility = record(lineage.eligibility);
  const capabilities = record(lineage.capabilities);
  if (!eligibility || typeof eligibility.canFork !== "boolean"
    || (eligibility.reason !== undefined && typeof eligibility.reason !== "string")
    || !capabilities || typeof capabilities.isolatedGitWorktree !== "boolean" || capabilities.sharedWritable !== false) {
    invalid("task lineage", "eligibility or capability truth is invalid");
  }
  let eligibleBoundary;
  if (lineage.eligibleBoundary !== undefined) {
    const boundary = record(lineage.eligibleBoundary);
    if (!boundary || !text(boundary.baseTurnId) || !positive(boundary.baseEventSeq) || !natural(boundary.headSeq)) {
      invalid("task lineage", "eligible boundary is invalid");
    }
    eligibleBoundary = boundary as unknown as TaskLineageView["eligibleBoundary"];
  }
  let workspace;
  if (lineage.workspace !== undefined) {
    const item = record(lineage.workspace);
    if (!item || item.isolation !== "isolated_git_worktree" || !text(item.projectId)
      || !text(item.path) || !text(item.headOid) || item.branch !== null) invalid("task lineage", "workspace is invalid");
    workspace = item as unknown as TaskLineageView["workspace"];
  }
  const parent = lineage.parent === undefined ? undefined : parseLineageEntry(lineage.parent, 0);
  const automation = lineage.automation === undefined ? undefined : parseAutomationTaskProvenance(lineage.automation);
  const children = lineage.children.map(parseLineageEntry);
  if (new Set(children.map((entry) => entry.childTaskId)).size !== children.length) {
    invalid("task lineage", "child task IDs are not unique");
  }
  return {
    ...(lineage as unknown as TaskLineageView),
    ...(parent ? { parent } : {}),
    ...(workspace ? { workspace } : {}),
    ...(eligibleBoundary ? { eligibleBoundary } : {}),
    ...(automation ? { automation } : {}),
    children,
  };
}

export function parseTaskForkResult(
  value: unknown,
  expectedParentTaskId: string,
  expectedChildTaskId?: string,
): TaskForkResult {
  const result = record(value);
  if (!result || result.parentTaskId !== expectedParentTaskId || !text(result.childTaskId)
    || (expectedChildTaskId && result.childTaskId !== expectedChildTaskId) || !text(result.childProjectId)
    || !text(result.baseTurnId) || !positive(result.baseEventSeq) || !natural(result.parentRevisionAfter)
    || result.childRevision !== 0 || result.isolation !== "isolated_git_worktree"
    || !text(result.contextRevisionId) || !["none", "active", "all"].includes(String(result.goalInheritance))
    || !textList(result.inheritedGoalIds) || !text(result.configDigest) || !text(result.referenceDigest)) {
    invalid("fork receipt", "identity, boundary, revision, or frozen evidence is invalid");
  }
  for (const optional of ["instructionDigest", "extensionDigest", "mcpDigest", "pluginDigest", "agentProfileDigest"] as const) {
    if (result[optional] !== undefined && !text(result[optional])) invalid("fork receipt", `${optional} is invalid`);
  }
  const worktree = record(result.worktree);
  if (!worktree || !text(worktree.path) || !text(worktree.headOid) || worktree.branch !== null) {
    invalid("fork receipt", "isolated worktree evidence is invalid");
  }
  return result as unknown as TaskForkResult;
}

function parseContextRevision(
  value: unknown,
  expectedTaskId: string,
  resource: string,
  summaryTextRequired: boolean,
): TaskContextRevisionDetail | TaskContextRevisionSummary {
  const revision = record(value);
  if (!revision || !text(revision.contextRevisionId) || revision.taskId !== expectedTaskId
    || !positive(revision.ordinal) || !["initial", "manual_compaction", "fork"].includes(String(revision.kind))
    || !["native", "fresh_replay"].includes(String(revision.dispatchMode)) || !timestamp(revision.createdAt)) {
    invalid(resource, "revision identity or kind is invalid");
  }
  if (revision.parentContextRevisionId !== undefined && !text(revision.parentContextRevisionId)) invalid(resource, "parent revision ID is invalid");
  const source = record(revision.source);
  if (!source || !natural(source.fromSeq) || !natural(source.toSeq) || !natural(source.eventCount) || !text(source.sha256)) {
    invalid(resource, "source inventory is invalid");
  }
  const summary = record(revision.summary);
  if (!summary || (summaryTextRequired && typeof summary.text !== "string")
    || !text(summary.sha256) || !natural(summary.bytes)
    || !["operator", "task_event"].includes(String(summary.origin))) invalid(resource, "summary evidence is invalid");
  if (summary.provider !== undefined && !text(summary.provider)) invalid(resource, "summary provider is invalid");
  if (summary.model !== undefined && !text(summary.model)) invalid(resource, "summary model is invalid");
  if (summary.effort !== undefined && typeof summary.effort !== "string") invalid(resource, "summary effort is invalid");
  if (summary.eventSeq !== undefined && !positive(summary.eventSeq)) invalid(resource, "summary event sequence is invalid");
  const retained = record(revision.retained);
  if (!retained || !text(retained.referenceDigest)) invalid(resource, "retained context evidence is invalid");
  for (const optional of ["instructionDigest", "extensionDigest", "mcpDigest", "pluginDigest", "agentProfileDigest", "goalDigest"] as const) {
    if (retained[optional] !== undefined && !text(retained[optional])) invalid(resource, `${optional} is invalid`);
  }
  const estimate = record(revision.estimate);
  if (!estimate || !natural(estimate.beforeTokens) || !natural(estimate.afterTokens) || estimate.method !== "bytes_div_4") {
    invalid(resource, "token estimate is invalid");
  }
  const verification = record(revision.verification);
  if (!verification || verification.status !== "structurally_verified" || verification.sourceHashVerified !== true
    || verification.summaryHashVerified !== true || verification.semanticStatus !== "unverified"
    || !timestamp(verification.verifiedAt)) invalid(resource, "verification evidence is invalid");
  if (!summaryTextRequired && typeof revision.active !== "boolean") invalid(resource, "active flag is invalid");
  return revision as unknown as TaskContextRevisionDetail | TaskContextRevisionSummary;
}

export function parseTaskContextView(value: unknown, expectedTaskId: string): TaskContextView {
  const context = record(value);
  if (!context || context.protocol !== "spaghedag.task-context" || context.version !== 1
    || context.taskId !== expectedTaskId || !natural(context.taskRevision)
    || !text(context.activeContextRevisionId) || !Array.isArray(context.revisions)
    || context.revisions.length > 50 || !timestamp(context.updatedAt)) {
    invalid("task context", "protocol, identity, revision, or history is invalid");
  }
  const eligibility = record(context.eligibility);
  if (!eligibility || typeof eligibility.canCompact !== "boolean" || !natural(eligibility.headSeq)
    || eligibility.requiredQueueMode !== "paused"
    || (eligibility.reason !== undefined && typeof eligibility.reason !== "string")) {
    invalid("task context", "compaction eligibility is invalid");
  }
  const capabilities = record(context.capabilities);
  if (!capabilities || typeof capabilities.manualCompaction !== "boolean" || capabilities.automaticCompaction !== false
    || capabilities.deletesTranscript !== false || !["fresh_session_replay", "unsupported"].includes(String(capabilities.providerContextReduction))
    || capabilities.combinedRewind !== false) invalid("task context", "capability truth is invalid");
  const revisions = context.revisions.map((revision) => parseContextRevision(
    revision,
    expectedTaskId,
    "task context",
    false,
  ) as TaskContextRevisionSummary);
  if (new Set(revisions.map((revision) => revision.contextRevisionId)).size !== revisions.length) {
    invalid("task context", "revision IDs are not unique");
  }
  if (revisions.filter((revision) => revision.contextRevisionId === context.activeContextRevisionId && revision.active).length !== 1
    || revisions.filter((revision) => revision.active).length !== 1) {
    invalid("task context", "active revision is not present in the bounded history");
  }
  return { ...(context as unknown as TaskContextView), revisions };
}

export function parseTaskContextRevisionDetail(
  value: unknown,
  expectedTaskId: string,
  expectedRevisionId?: string,
): TaskContextRevisionDetail {
  const revision = parseContextRevision(value, expectedTaskId, "context revision", true) as TaskContextRevisionDetail;
  if (expectedRevisionId && revision.contextRevisionId !== expectedRevisionId) {
    invalid("context revision", "revision ID does not match the request");
  }
  return revision;
}

export function isSessionLifecycleEvent(event: WsEvent): boolean {
  return event.type === "goal-state"
    || event.type === "goal-evidence"
    || event.type === "goal-verification"
    || event.type === "task-fork"
    || event.type === "context-revision";
}

export function shortIdentity(value: string, length = 10): string {
  return value.length <= length ? value : value.slice(0, length);
}
