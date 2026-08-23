import type {
  HookActivationStatus,
  HookCoverage,
  HookCoverageEvidence,
  HookCoveragePath,
  HookDecisionEvidence,
  HookDecisionOutcome,
  HookPortableControl,
  HookRunStatus,
  LegacyTaskHookPlan,
  PluginHookOutput,
  PluginLifecycleEvent,
  TaskHookActivationDetail,
  TaskHookActivationList,
  TaskHookActivationSummary,
  TaskHookCapabilities,
  TaskHookExecutorBinding,
  TaskHookLimits,
  TaskHookPlan,
  TaskHookPlanEntry,
  TaskHookRunEvidence,
  TaskHookView,
  WsEvent,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const REVISION_ID = /^plugrev_[0-9a-f]{64}$/;
const HOOK_ID = /^hook_[0-9a-f]{64}$/;
const HOOK_RUN_ID = /^hookrun_[0-9a-f]{64}$/;
const ENVIRONMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const EVENTS = new Set<PluginLifecycleEvent>([
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd",
  "PostToolUseFailure", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop",
]);
const OBSERVATION_ONLY_EVENTS = new Set<PluginLifecycleEvent>([
  "SessionEnd", "PostToolUseFailure", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop",
]);
const COVERAGE = new Set<HookCoverage>(["host_exact", "provider_native_verified", "observed_only", "unsupported"]);
const PATHS = new Set<HookCoveragePath>([
  "provider_session", "provider_prompt", "provider_stop", "host_fs_read", "host_fs_write", "host_terminal_create",
  "host_terminal_output", "host_terminal_wait", "host_terminal_kill", "host_terminal_release", "provider_permission_request",
  "host_permission_request", "managed_mcp", "provider_native_tool", "host_compaction", "host_subagent",
]);
const CONTROLS = new Set<HookPortableControl>(["observe", "add_context", "deny", "allow", "replace_input", "continue"]);
const CONTEXT_DELIVERY = new Set<HookCoverageEvidence["contextDelivery"]>([
  "current_prompt", "next_prompt", "continuation_prompt", "evidence_only", "none",
]);
const ACTIVATION_STATUSES = new Set<HookActivationStatus>(["prepared", "running", "settled", "needs_operator"]);
const RUN_STATUSES = new Set<HookRunStatus>(["prepared", "dispatched", "succeeded", "failed", "timed_out", "uncertain", "skipped_untrusted"]);
const DECISION_OUTCOMES = new Set<HookDecisionOutcome>(["observed", "allowed", "denied", "modified", "continued", "conflict", "needs_operator"]);
const OUTPUT_ACTIONS = new Set<PluginHookOutput["action"]>(["abstain", "add_context", "deny", "allow", "replace_input", "continue"]);

export type HookLifecycleEvent = Extract<WsEvent, { type: "hook-activation" | "hook-run" | "hook-decision" }>;

function invalid(detail: string): never {
  throw new Error(`server returned invalid hook data: ${detail}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) invalid(`${label} contains unsupported field ${extra}`);
}

function safeText(value: unknown, label: string, maxBytes = 8_192): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${label} must be non-empty text`);
  if (UNSAFE_TEXT.test(value) || new TextEncoder().encode(value).byteLength > maxBytes) invalid(`${label} contains unsafe or oversized text`);
  return value;
}

function id(value: unknown, label: string, maxBytes = 512): string {
  return safeText(value, label, maxBytes);
}

function natural(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(`${label} must be a non-negative safe integer`);
  return Number(value);
}

function positive(value: unknown, label: string): number {
  const parsed = natural(value, label);
  if (parsed < 1) invalid(`${label} must be positive`);
  return parsed;
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(`${label} must be an epoch-millisecond number`);
  return value;
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) invalid(`${label} must be a lowercase SHA-256 digest`);
  return value;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) invalid(`${label} must be a canonical UUID`);
  return value.toLowerCase();
}

function revisionId(value: unknown, label: string): string {
  if (typeof value !== "string" || !REVISION_ID.test(value)) invalid(`${label} must be an immutable plugin revision ID`);
  return value;
}

function hookId(value: unknown, label: string): string {
  if (typeof value !== "string" || !HOOK_ID.test(value)) invalid(`${label} must be a canonical hook ID`);
  return value;
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) invalid(`${label} must be unique`);
}

function optionalDigestPair(
  row: Record<string, unknown>,
  shaKey: string,
  bytesKey: string,
  label: string,
): { sha256?: string; bytes?: number } {
  const shaPresent = row[shaKey] !== undefined;
  const bytesPresent = row[bytesKey] !== undefined;
  if (shaPresent !== bytesPresent) invalid(`${label} hash and byte count must appear together`);
  return shaPresent ? { sha256: digest(row[shaKey], `${label} hash`), bytes: natural(row[bytesKey], `${label} bytes`) } : {};
}

export function parseHookCoverageEvidence(value: unknown, label = "hook coverage"): HookCoverageEvidence {
  const row = object(value, label);
  exact(row, ["path", "coverage", "controls", "contextDelivery", "reason"], label);
  if (!PATHS.has(row.path as HookCoveragePath) || !COVERAGE.has(row.coverage as HookCoverage)) invalid(`${label} path or coverage is invalid`);
  if (!Array.isArray(row.controls) || row.controls.length > CONTROLS.size) invalid(`${label}.controls is invalid`);
  const controls = row.controls.map((control, index) => CONTROLS.has(control as HookPortableControl)
    ? control as HookPortableControl
    : invalid(`${label}.controls[${index}] is invalid`));
  unique(controls, `${label}.controls`);
  if (!CONTEXT_DELIVERY.has(row.contextDelivery as HookCoverageEvidence["contextDelivery"])) invalid(`${label}.contextDelivery is invalid`);
  if (row.coverage === "unsupported" && controls.length > 0) invalid(`${label} cannot claim controls for unsupported coverage`);
  if (row.coverage === "observed_only" && controls.some((control) => control !== "observe")) invalid(`${label} observed-only coverage cannot claim enforcement controls`);
  return {
    path: row.path as HookCoveragePath,
    coverage: row.coverage as HookCoverage,
    controls,
    contextDelivery: row.contextDelivery as HookCoverageEvidence["contextDelivery"],
    reason: safeText(row.reason, `${label}.reason`),
  };
}

function parseLimits(value: unknown): TaskHookLimits {
  const row = object(value, "hook limits");
  const keys = ["maxEntries", "maxActivationsPerTurn", "maxConcurrentRuns", "maxInputBytes", "maxOutputBytes", "maxContextBytes", "maxStopContinuationsPerActivation", "maxListItems"] as const;
  exact(row, keys, "hook limits");
  const parsed = Object.fromEntries(keys.map((key) => [key, positive(row[key], `hook limits.${key}`)])) as unknown as TaskHookLimits;
  if (parsed.maxStopContinuationsPerActivation !== 1) invalid("hook limits must preserve the one-continuation cap");
  return parsed;
}

function parseCapabilities(value: unknown, frozen: boolean): TaskHookCapabilities | LegacyTaskHookPlan["capabilities"] {
  const row = object(value, "hook capabilities");
  exact(row, ["execution", "coverage", "crashRecovery", "automation", "agentProfiles", "hotReload", "requiredObservationHooks", "operatorResolution"], "hook capabilities");
  if ((frozen ? row.execution !== "trusted_portable_v1" : row.execution !== "unsupported")
    || row.coverage !== "per_activation_path"
    || row.crashRecovery !== "no_replay_after_dispatch"
    || row.automation !== "disabled_for_unattended"
    || row.agentProfiles !== "unsupported"
    || row.hotReload !== false
    || row.requiredObservationHooks !== "invalid"
    || row.operatorResolution !== "task_stop_only") invalid("hook capability truth is invalid");
  return row as unknown as TaskHookCapabilities | LegacyTaskHookPlan["capabilities"];
}

function parseExecutor(value: unknown, label: string): TaskHookExecutorBinding {
  const row = object(value, label);
  if (row.kind === "bundle_argv") {
    exact(row, ["kind", "label", "executableSha256", "interpreter", "identityDigest", "explicitShellTrustRequired"], label);
    if (row.explicitShellTrustRequired !== false) invalid(`${label} bundle argv cannot claim shell trust`);
    let interpreter: { label: string; executableSha256: string } | undefined;
    if (row.interpreter !== undefined) {
      const item = object(row.interpreter, `${label}.interpreter`);
      exact(item, ["label", "executableSha256"], `${label}.interpreter`);
      interpreter = { label: safeText(item.label, `${label}.interpreter.label`, 256), executableSha256: digest(item.executableSha256, `${label}.interpreter.executableSha256`) };
    }
    return { kind: "bundle_argv", label: safeText(row.label, `${label}.label`, 256), executableSha256: digest(row.executableSha256, `${label}.executableSha256`), ...(interpreter ? { interpreter } : {}), identityDigest: digest(row.identityDigest, `${label}.identityDigest`), explicitShellTrustRequired: false };
  }
  if (row.kind === "host_interpreter_argv") {
    exact(row, ["kind", "label", "executableSha256", "identityDigest", "explicitShellTrustRequired"], label);
    if (row.explicitShellTrustRequired !== false) invalid(`${label} host interpreter cannot claim shell trust`);
    return { kind: "host_interpreter_argv", label: safeText(row.label, `${label}.label`, 256), executableSha256: digest(row.executableSha256, `${label}.executableSha256`), identityDigest: digest(row.identityDigest, `${label}.identityDigest`), explicitShellTrustRequired: false };
  }
  if (row.kind === "trusted_shell") {
    exact(row, ["kind", "label", "executableSha256", "identityDigest", "explicitShellTrustRequired"], label);
    if (row.label !== "/bin/sh" || row.explicitShellTrustRequired !== true) invalid(`${label} shell binding is not exact trusted /bin/sh evidence`);
    return { kind: "trusted_shell", label: "/bin/sh", executableSha256: digest(row.executableSha256, `${label}.executableSha256`), identityDigest: digest(row.identityDigest, `${label}.identityDigest`), explicitShellTrustRequired: true };
  }
  invalid(`${label}.kind is invalid`);
}

function parseEntry(value: unknown, index: number, limits: TaskHookLimits): TaskHookPlanEntry {
  const label = `hook plan entry ${index + 1}`;
  const row = object(value, label);
  exact(row, ["frozenOrder", "pluginId", "revisionId", "bundleSha256", "hookId", "hookDefinitionDigest", "trustDigest", "event", "matcher", "required", "trust", "executor", "environmentReferenceNames", "timeoutMs", "maxOutputBytes", "maxContextBytes", "support", "reason"], label);
  const frozenOrder = natural(row.frozenOrder, `${label}.frozenOrder`);
  if (frozenOrder !== index) invalid(`${label} does not preserve deterministic frozen order`);
  if (!EVENTS.has(row.event as PluginLifecycleEvent) && row.event !== "Unsupported") invalid(`${label}.event is invalid`);
  const matcher = object(row.matcher, `${label}.matcher`);
  exact(matcher, ["grammar", "value"], `${label}.matcher`);
  if (matcher.grammar !== "exact-or-star-v1") invalid(`${label}.matcher grammar is invalid`);
  const parsedMatcher = { grammar: "exact-or-star-v1" as const, ...(matcher.value !== undefined ? { value: safeText(matcher.value, `${label}.matcher.value`, 4_096) } : {}) };
  if (typeof row.required !== "boolean" || (row.trust !== "trusted" && row.trust !== "untrusted")) invalid(`${label} trust or requirement evidence is invalid`);
  if (!Array.isArray(row.environmentReferenceNames) || row.environmentReferenceNames.length > 64) invalid(`${label}.environmentReferenceNames is invalid`);
  const environmentReferenceNames = row.environmentReferenceNames.map((name, envIndex) => typeof name === "string" && ENVIRONMENT.test(name)
    ? name
    : invalid(`${label}.environmentReferenceNames[${envIndex}] is invalid`));
  unique(environmentReferenceNames, `${label}.environmentReferenceNames`);
  if (!(["ready", "untrusted", "invalid", "unsupported_executor"] as const).includes(row.support as TaskHookPlanEntry["support"])) invalid(`${label}.support is invalid`);
  const support = row.support as TaskHookPlanEntry["support"];
  const executor = row.executor === undefined ? undefined : parseExecutor(row.executor, `${label}.executor`);
  if (support === "ready" && (row.trust !== "trusted" || !executor || row.reason !== undefined)) invalid(`${label} ready state lacks exact trusted executor evidence`);
  if (support !== "ready" && executor) invalid(`${label} unsupported state cannot carry an executable binding`);
  if (support === "untrusted" && row.trust !== "untrusted") invalid(`${label} untrusted support contradicts trust`);
  if (support !== "ready" && row.reason === undefined) invalid(`${label} unsupported state requires a reason`);
  if (row.required && support !== "ready") invalid(`${label} required hook is not execution-ready`);
  if (row.required && OBSERVATION_ONLY_EVENTS.has(row.event as PluginLifecycleEvent)) invalid(`${label} observation-only lifecycle hook cannot be required`);
  if (support === "ready" && row.event === "Unsupported") invalid(`${label} unsupported lifecycle event cannot be execution-ready`);
  const maxOutputBytes = positive(row.maxOutputBytes, `${label}.maxOutputBytes`);
  const maxContextBytes = natural(row.maxContextBytes, `${label}.maxContextBytes`);
  if (maxOutputBytes > limits.maxOutputBytes || maxContextBytes > limits.maxContextBytes) invalid(`${label} exceeds the frozen plan limits`);
  return {
    frozenOrder,
    pluginId: uuid(row.pluginId, `${label}.pluginId`),
    revisionId: revisionId(row.revisionId, `${label}.revisionId`),
    bundleSha256: digest(row.bundleSha256, `${label}.bundleSha256`),
    hookId: hookId(row.hookId, `${label}.hookId`),
    hookDefinitionDigest: digest(row.hookDefinitionDigest, `${label}.hookDefinitionDigest`),
    trustDigest: digest(row.trustDigest, `${label}.trustDigest`),
    event: row.event as TaskHookPlanEntry["event"],
    matcher: parsedMatcher,
    required: row.required,
    trust: row.trust,
    ...(executor ? { executor } : {}),
    environmentReferenceNames,
    timeoutMs: positive(row.timeoutMs, `${label}.timeoutMs`),
    maxOutputBytes,
    maxContextBytes,
    support,
    ...(row.reason !== undefined ? { reason: safeText(row.reason, `${label}.reason`) } : {}),
  };
}

export function parseTaskHookPlan(value: unknown, expectedTaskId: string): TaskHookPlan | LegacyTaskHookPlan {
  const row = object(value, "task hook plan");
  const common = ["protocol", "version", "frozen", "taskId", "hookPlanDigest", "reducerVersion", "entries", "coverage", "limits", "capabilities"];
  exact(row, [...common, "sourcePluginDigest", "reason"], "task hook plan");
  if (row.protocol !== "spaghedag.task-hooks" || row.version !== 1 || row.taskId !== expectedTaskId || row.reducerVersion !== "spaghedag.hook-reducer/1") invalid("task hook plan protocol or task identity is invalid");
  const hookPlanDigest = digest(row.hookPlanDigest, "task hook plan digest");
  const limits = parseLimits(row.limits);
  if (!Array.isArray(row.entries) || row.entries.length > limits.maxEntries || !Array.isArray(row.coverage)) invalid("task hook plan lists exceed their frozen bounds");
  const coverage = row.coverage.map((item, index) => parseHookCoverageEvidence(item, `hook plan coverage ${index + 1}`));
  unique(coverage.map((item) => item.path), "hook plan coverage paths");
  if (coverage.length !== PATHS.size || [...PATHS].some((path) => !coverage.some((item) => item.path === path))) {
    invalid("task hook plan must carry the complete per-path coverage matrix");
  }
  if (row.frozen === false) {
    if (row.sourcePluginDigest !== undefined || row.reason !== "legacy_snapshot_unavailable" || row.entries.length !== 0) invalid("legacy hook plan overclaims frozen evidence");
    return { protocol: "spaghedag.task-hooks", version: 1, frozen: false, taskId: expectedTaskId, hookPlanDigest, reducerVersion: "spaghedag.hook-reducer/1", entries: [], coverage, limits, capabilities: parseCapabilities(row.capabilities, false) as LegacyTaskHookPlan["capabilities"], reason: "legacy_snapshot_unavailable" };
  }
  if (row.frozen !== true || row.reason !== undefined) invalid("frozen hook plan state is invalid");
  const entries = row.entries.map((entry, index) => parseEntry(entry, index, limits));
  unique(entries.map((entry) => `${entry.pluginId}:${entry.hookId}`), "hook plan plugin and hook identities");
  return { protocol: "spaghedag.task-hooks", version: 1, frozen: true, taskId: expectedTaskId, sourcePluginDigest: digest(row.sourcePluginDigest, "task hook source plugin digest"), hookPlanDigest, reducerVersion: "spaghedag.hook-reducer/1", entries, coverage, limits, capabilities: parseCapabilities(row.capabilities, true) as TaskHookCapabilities };
}

function parseDecision(value: unknown, label = "hook decision"): HookDecisionEvidence {
  const row = object(value, label);
  exact(row, ["reducerVersion", "outcome", "permission", "contextCount", "contextSha256", "contextBytes", "replacementSha256", "replacementBytes", "continuationSha256", "continuationBytes", "continuationConsumed", "originalInputSha256", "effectiveInputSha256", "requiredFailure", "reason"], label);
  if (row.reducerVersion !== "spaghedag.hook-reducer/1" || !DECISION_OUTCOMES.has(row.outcome as HookDecisionOutcome)) invalid(`${label} reducer or outcome is invalid`);
  if (!["allow", "deny", "abstain", "not_applicable"].includes(String(row.permission))) invalid(`${label}.permission is invalid`);
  if (typeof row.continuationConsumed !== "boolean" || typeof row.requiredFailure !== "boolean") invalid(`${label} booleans are invalid`);
  const replacement = optionalDigestPair(row, "replacementSha256", "replacementBytes", `${label} replacement`);
  const continuation = optionalDigestPair(row, "continuationSha256", "continuationBytes", `${label} continuation`);
  const contextCount = natural(row.contextCount, `${label}.contextCount`);
  const contextBytes = natural(row.contextBytes, `${label}.contextBytes`);
  const contextSha256 = row.contextSha256 === undefined ? undefined : digest(row.contextSha256, `${label}.contextSha256`);
  if (contextSha256 === undefined && contextBytes !== 0) invalid(`${label} context bytes require a context hash`);
  if ((contextCount === 0) !== (contextSha256 === undefined)) invalid(`${label} context count and digest are inconsistent`);
  if (row.continuationConsumed && !continuation.sha256) invalid(`${label} consumed continuation has no digest evidence`);
  if ((row.outcome === "needs_operator") !== row.requiredFailure) invalid(`${label} required-failure and terminal outcome are inconsistent`);
  if (row.outcome === "allowed" && row.permission !== "allow") invalid(`${label} allowed outcome lacks an allow recommendation`);
  if (row.outcome === "denied" && row.permission !== "deny") invalid(`${label} denied outcome lacks a deny recommendation`);
  if (row.outcome === "continued" && !continuation.sha256) invalid(`${label} continued outcome lacks continuation evidence`);
  if (row.outcome === "modified" && contextCount === 0 && !replacement.sha256) invalid(`${label} modified outcome lacks context or replacement evidence`);
  return {
    reducerVersion: "spaghedag.hook-reducer/1",
    outcome: row.outcome as HookDecisionOutcome,
    permission: row.permission as HookDecisionEvidence["permission"],
    contextCount,
    ...(contextSha256 ? { contextSha256 } : {}),
    contextBytes,
    ...(replacement.sha256 ? { replacementSha256: replacement.sha256, replacementBytes: replacement.bytes! } : {}),
    ...(continuation.sha256 ? { continuationSha256: continuation.sha256, continuationBytes: continuation.bytes! } : {}),
    continuationConsumed: row.continuationConsumed,
    originalInputSha256: digest(row.originalInputSha256, `${label}.originalInputSha256`),
    effectiveInputSha256: digest(row.effectiveInputSha256, `${label}.effectiveInputSha256`),
    requiredFailure: row.requiredFailure,
    reason: safeText(row.reason, `${label}.reason`),
  };
}

export function parseTaskHookActivationSummary(value: unknown, expectedTaskId: string, label = "hook activation"): TaskHookActivationSummary {
  const row = object(value, label);
  exact(row, ["seq", "activationId", "taskId", "event", "subjectId", "subjectSha256", "turnId", "nodeId", "logicalSessionId", "sessionGeneration", "dispatchId", "contextRevisionId", "predecessorSeq", "status", "coverage", "sourcePluginDigest", "hookPlanDigest", "reducerVersion", "cohortSize", "requiredCount", "decision", "resolution", "reason", "preparedAt", "startedAt", "settledAt"], label);
  if (row.taskId !== expectedTaskId || !EVENTS.has(row.event as PluginLifecycleEvent) || !ACTIVATION_STATUSES.has(row.status as HookActivationStatus) || row.reducerVersion !== "spaghedag.hook-reducer/1") invalid(`${label} identity, event, status, or reducer is invalid`);
  const status = row.status as HookActivationStatus;
  const decision = row.decision === undefined ? undefined : parseDecision(row.decision, `${label}.decision`);
  if ((status === "settled" || status === "needs_operator") !== Boolean(decision)) invalid(`${label} settlement and decision evidence are inconsistent`);
  if (status === "needs_operator") {
    if (row.resolution !== "task_stop_only" || decision?.outcome !== "needs_operator") invalid(`${label} needs-operator resolution is not task-stop-only`);
  } else if (row.resolution !== undefined) invalid(`${label} non-blocking state cannot carry operator resolution`);
  const preparedAt = timestamp(row.preparedAt, `${label}.preparedAt`);
  const startedAt = row.startedAt === undefined ? undefined : timestamp(row.startedAt, `${label}.startedAt`);
  const settledAt = row.settledAt === undefined ? undefined : timestamp(row.settledAt, `${label}.settledAt`);
  if (status === "prepared" && (startedAt !== undefined || settledAt !== undefined)) invalid(`${label} prepared timestamp evidence is inconsistent`);
  if (status === "running" && (startedAt === undefined || settledAt !== undefined)) invalid(`${label} running timestamp evidence is inconsistent`);
  if ((status === "settled" || status === "needs_operator") && settledAt === undefined) invalid(`${label} settled timestamp evidence is inconsistent`);
  if (startedAt !== undefined && startedAt < preparedAt || settledAt !== undefined && settledAt < (startedAt ?? preparedAt)) invalid(`${label} timestamps are out of order`);
  const cohortSize = natural(row.cohortSize, `${label}.cohortSize`);
  const requiredCount = natural(row.requiredCount, `${label}.requiredCount`);
  if (requiredCount > cohortSize) invalid(`${label} required count exceeds cohort size`);
  return {
    seq: positive(row.seq, `${label}.seq`),
    activationId: id(row.activationId, `${label}.activationId`),
    taskId: expectedTaskId,
    event: row.event as PluginLifecycleEvent,
    subjectId: id(row.subjectId, `${label}.subjectId`),
    subjectSha256: digest(row.subjectSha256, `${label}.subjectSha256`),
    ...(row.turnId !== undefined ? { turnId: id(row.turnId, `${label}.turnId`) } : {}),
    ...(row.nodeId !== undefined ? { nodeId: id(row.nodeId, `${label}.nodeId`) } : {}),
    ...(row.logicalSessionId !== undefined ? { logicalSessionId: id(row.logicalSessionId, `${label}.logicalSessionId`) } : {}),
    ...(row.sessionGeneration !== undefined ? { sessionGeneration: natural(row.sessionGeneration, `${label}.sessionGeneration`) } : {}),
    ...(row.dispatchId !== undefined ? { dispatchId: id(row.dispatchId, `${label}.dispatchId`) } : {}),
    ...(row.contextRevisionId !== undefined ? { contextRevisionId: id(row.contextRevisionId, `${label}.contextRevisionId`) } : {}),
    ...(row.predecessorSeq !== undefined ? { predecessorSeq: positive(row.predecessorSeq, `${label}.predecessorSeq`) } : {}),
    status,
    coverage: parseHookCoverageEvidence(row.coverage, `${label}.coverage`),
    sourcePluginDigest: digest(row.sourcePluginDigest, `${label}.sourcePluginDigest`),
    hookPlanDigest: digest(row.hookPlanDigest, `${label}.hookPlanDigest`),
    reducerVersion: "spaghedag.hook-reducer/1",
    cohortSize,
    requiredCount,
    ...(decision ? { decision } : {}),
    ...(status === "needs_operator" ? { resolution: "task_stop_only" as const } : {}),
    reason: safeText(row.reason, `${label}.reason`),
    preparedAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

function parseRun(value: unknown, expectedActivationId: string, label: string): TaskHookRunEvidence {
  const row = object(value, label);
  exact(row, ["runId", "activationId", "frozenOrder", "pluginId", "revisionId", "hookId", "hookDefinitionDigest", "executorIdentityDigest", "trust", "required", "status", "inputSha256", "inputBytes", "stdoutSha256", "stdoutBytes", "stderrSha256", "stderrBytes", "outputAction", "reason", "preparedAt", "dispatchedAt", "settledAt"], label);
  if (typeof row.runId !== "string" || !HOOK_RUN_ID.test(row.runId) || row.activationId !== expectedActivationId) invalid(`${label} run or activation identity is invalid`);
  if (row.trust !== "trusted" && row.trust !== "untrusted" || typeof row.required !== "boolean" || !RUN_STATUSES.has(row.status as HookRunStatus)) invalid(`${label} trust, requirement, or status is invalid`);
  if (row.outputAction !== undefined && !OUTPUT_ACTIONS.has(row.outputAction as PluginHookOutput["action"])) invalid(`${label}.outputAction is invalid`);
  const stdout = optionalDigestPair(row, "stdoutSha256", "stdoutBytes", `${label} stdout`);
  const stderr = optionalDigestPair(row, "stderrSha256", "stderrBytes", `${label} stderr`);
  const preparedAt = timestamp(row.preparedAt, `${label}.preparedAt`);
  const dispatchedAt = row.dispatchedAt === undefined ? undefined : timestamp(row.dispatchedAt, `${label}.dispatchedAt`);
  const settledAt = row.settledAt === undefined ? undefined : timestamp(row.settledAt, `${label}.settledAt`);
  const status = row.status as HookRunStatus;
  if (["dispatched", "succeeded", "timed_out", "uncertain"].includes(status) && dispatchedAt === undefined) invalid(`${label} lacks its dispatch boundary evidence`);
  if ((status === "prepared" || status === "skipped_untrusted") && dispatchedAt !== undefined) invalid(`${label} overclaims a dispatch boundary`);
  if (["succeeded", "failed", "timed_out", "uncertain", "skipped_untrusted"].includes(status) !== (settledAt !== undefined)) invalid(`${label} settlement evidence is inconsistent`);
  if (status === "skipped_untrusted" && (row.trust !== "untrusted" || row.executorIdentityDigest !== undefined || stdout.sha256 || stderr.sha256 || row.outputAction !== undefined)) invalid(`${label} skipped-untrusted run overclaims process execution`);
  if (row.trust === "trusted" && status !== "skipped_untrusted" && row.executorIdentityDigest === undefined) invalid(`${label} trusted runnable hook lacks executor identity`);
  if (dispatchedAt !== undefined && dispatchedAt < preparedAt || settledAt !== undefined && settledAt < (dispatchedAt ?? preparedAt)) invalid(`${label} timestamps are out of order`);
  return {
    runId: row.runId,
    activationId: expectedActivationId,
    frozenOrder: natural(row.frozenOrder, `${label}.frozenOrder`),
    pluginId: uuid(row.pluginId, `${label}.pluginId`),
    revisionId: revisionId(row.revisionId, `${label}.revisionId`),
    hookId: hookId(row.hookId, `${label}.hookId`),
    hookDefinitionDigest: digest(row.hookDefinitionDigest, `${label}.hookDefinitionDigest`),
    ...(row.executorIdentityDigest !== undefined ? { executorIdentityDigest: digest(row.executorIdentityDigest, `${label}.executorIdentityDigest`) } : {}),
    trust: row.trust,
    required: row.required,
    status,
    inputSha256: digest(row.inputSha256, `${label}.inputSha256`),
    inputBytes: natural(row.inputBytes, `${label}.inputBytes`),
    ...(stdout.sha256 ? { stdoutSha256: stdout.sha256, stdoutBytes: stdout.bytes! } : {}),
    ...(stderr.sha256 ? { stderrSha256: stderr.sha256, stderrBytes: stderr.bytes! } : {}),
    ...(row.outputAction !== undefined ? { outputAction: row.outputAction as PluginHookOutput["action"] } : {}),
    reason: safeText(row.reason, `${label}.reason`),
    preparedAt,
    ...(dispatchedAt !== undefined ? { dispatchedAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

export function parseTaskHookActivationDetail(value: unknown, expectedTaskId: string, expectedActivationId?: string): TaskHookActivationDetail {
  const row = object(value, "hook activation detail");
  exact(row, ["protocol", "version", "taskId", "activation", "runs"], "hook activation detail");
  if (row.protocol !== "spaghedag.task-hook-activation" || row.version !== 1 || row.taskId !== expectedTaskId || !Array.isArray(row.runs)) invalid("hook activation detail protocol, task, or run list is invalid");
  const activation = parseTaskHookActivationSummary(row.activation, expectedTaskId);
  if (expectedActivationId && activation.activationId !== expectedActivationId) invalid("hook activation detail does not match the selected activation");
  const runs = row.runs.map((run, index) => parseRun(run, activation.activationId, `hook run ${index + 1}`));
  unique(runs.map((run) => run.runId), "hook run IDs");
  unique(runs.map((run) => String(run.frozenOrder)), "hook frozen orders");
  if (runs.length !== activation.cohortSize || runs.filter((run) => run.required).length !== activation.requiredCount) invalid("hook run cohort contradicts activation counts");
  if ((activation.status === "settled" || activation.status === "needs_operator") && runs.some((run) => run.status === "prepared" || run.status === "dispatched")) invalid("settled activation contains an unsettled run");
  return { protocol: "spaghedag.task-hook-activation", version: 1, taskId: expectedTaskId, activation, runs };
}

export function parseTaskHookActivationList(
  value: unknown,
  expectedTaskId: string,
  expectedOrder?: "asc" | "desc",
): TaskHookActivationList {
  const row = object(value, "hook activation list");
  exact(row, ["protocol", "version", "taskId", "order", "items", "previousSeq", "nextSeq", "limits"], "hook activation list");
  if (row.protocol !== "spaghedag.task-hook-activations" || row.version !== 1 || row.taskId !== expectedTaskId || (row.order !== "asc" && row.order !== "desc") || (expectedOrder && row.order !== expectedOrder) || !Array.isArray(row.items)) invalid("hook activation list protocol, task, or ordering is invalid");
  const limits = object(row.limits, "hook activation list limits");
  exact(limits, ["maxItems"], "hook activation list limits");
  const maxItems = positive(limits.maxItems, "hook activation list maxItems");
  if (maxItems > 100 || row.items.length > maxItems) invalid("hook activation list exceeds its bounded page size");
  const items = row.items.map((item, index) => parseTaskHookActivationSummary(item, expectedTaskId, `hook activation ${index + 1}`));
  unique(items.map((item) => String(item.seq)), "hook activation sequences");
  for (let index = 1; index < items.length; index += 1) {
    if (row.order === "asc" ? items[index]!.seq <= items[index - 1]!.seq : items[index]!.seq >= items[index - 1]!.seq) invalid("hook activation page is not in its declared order");
  }
  const minimum = items.length ? Math.min(...items.map((item) => item.seq)) : undefined;
  const maximum = items.length ? Math.max(...items.map((item) => item.seq)) : undefined;
  if (items.length) {
    if (row.previousSeq !== minimum || row.nextSeq !== maximum) invalid("hook activation cursors do not match the returned page");
  } else if (row.previousSeq !== undefined || row.nextSeq !== undefined) invalid("empty hook activation page cannot claim cursors");
  return { protocol: "spaghedag.task-hook-activations", version: 1, taskId: expectedTaskId, order: row.order, items, ...(minimum !== undefined ? { previousSeq: minimum, nextSeq: maximum! } : {}), limits: { maxItems } };
}

export function parseTaskHookView(value: unknown, expectedTaskId: string): TaskHookView {
  const row = object(value, "task hook view");
  exact(row, ["protocol", "version", "taskId", "frozen", "plan", "activationCounts", "latestSeq"], "task hook view");
  if (row.protocol !== "spaghedag.task-hooks" || row.version !== 1 || row.taskId !== expectedTaskId || typeof row.frozen !== "boolean") invalid("task hook view protocol or task identity is invalid");
  const plan = parseTaskHookPlan(row.plan, expectedTaskId);
  if (plan.frozen !== row.frozen) invalid("task hook view frozen state contradicts its plan");
  const counts = object(row.activationCounts, "hook activation counts");
  exact(counts, ["total", "prepared", "running", "settled", "needsOperator"], "hook activation counts");
  const activationCounts = {
    total: natural(counts.total, "hook activation counts.total"),
    prepared: natural(counts.prepared, "hook activation counts.prepared"),
    running: natural(counts.running, "hook activation counts.running"),
    settled: natural(counts.settled, "hook activation counts.settled"),
    needsOperator: natural(counts.needsOperator, "hook activation counts.needsOperator"),
  };
  if (activationCounts.total !== activationCounts.prepared + activationCounts.running + activationCounts.settled + activationCounts.needsOperator) invalid("hook activation counts do not total exactly");
  const latestSeq = natural(row.latestSeq, "task hook latestSeq");
  if ((activationCounts.total === 0) !== (latestSeq === 0)) invalid("task hook latest sequence contradicts activation history");
  return { protocol: "spaghedag.task-hooks", version: 1, taskId: expectedTaskId, frozen: row.frozen, plan, activationCounts, latestSeq };
}

function parseHookActivationEvent(value: unknown): Extract<WsEvent, { type: "hook-activation" }> {
  const row = object(value, "hook activation event");
  exact(row, ["type", "phase", "activationId", "event", "subjectId", "subjectSha256", "nodeId", "logicalSessionId", "sessionGeneration", "dispatchId", "predecessorSeq", "coverage", "coveragePath", "sourcePluginDigest", "hookPlanDigest", "cohortSize", "requiredCount", "resolution", "reason", "ts"], "hook activation event");
  if (row.type !== "hook-activation" || !ACTIVATION_STATUSES.has(row.phase as HookActivationStatus) || !EVENTS.has(row.event as PluginLifecycleEvent) || !COVERAGE.has(row.coverage as HookCoverage) || !PATHS.has(row.coveragePath as HookCoveragePath)) invalid("hook activation event type, phase, lifecycle event, or coverage is invalid");
  if (row.phase === "needs_operator" ? row.resolution !== "task_stop_only" : row.resolution !== undefined) invalid("hook activation event resolution is invalid");
  const cohortSize = natural(row.cohortSize, "hook activation event cohortSize");
  const requiredCount = natural(row.requiredCount, "hook activation event requiredCount");
  if (requiredCount > cohortSize) invalid("hook activation event required count exceeds cohort size");
  return {
    type: "hook-activation", phase: row.phase as HookActivationStatus, activationId: id(row.activationId, "hook activation event activationId"), event: row.event as PluginLifecycleEvent,
    subjectId: id(row.subjectId, "hook activation event subjectId"), subjectSha256: digest(row.subjectSha256, "hook activation event subjectSha256"),
    ...(row.nodeId !== undefined ? { nodeId: id(row.nodeId, "hook activation event nodeId") } : {}),
    ...(row.logicalSessionId !== undefined ? { logicalSessionId: id(row.logicalSessionId, "hook activation event logicalSessionId") } : {}),
    ...(row.sessionGeneration !== undefined ? { sessionGeneration: natural(row.sessionGeneration, "hook activation event sessionGeneration") } : {}),
    ...(row.dispatchId !== undefined ? { dispatchId: id(row.dispatchId, "hook activation event dispatchId") } : {}),
    ...(row.predecessorSeq !== undefined ? { predecessorSeq: positive(row.predecessorSeq, "hook activation event predecessorSeq") } : {}),
    coverage: row.coverage as HookCoverage, coveragePath: row.coveragePath as HookCoveragePath,
    sourcePluginDigest: digest(row.sourcePluginDigest, "hook activation event sourcePluginDigest"), hookPlanDigest: digest(row.hookPlanDigest, "hook activation event hookPlanDigest"),
    cohortSize, requiredCount, ...(row.resolution !== undefined ? { resolution: "task_stop_only" as const } : {}), reason: safeText(row.reason, "hook activation event reason"), ts: timestamp(row.ts, "hook activation event timestamp"),
  };
}

function parseHookRunEvent(value: unknown): Extract<WsEvent, { type: "hook-run" }> {
  const row = object(value, "hook run event");
  exact(row, ["type", "phase", "activationId", "runId", "frozenOrder", "pluginId", "revisionId", "hookId", "hookDefinitionDigest", "executorIdentityDigest", "trust", "required", "inputSha256", "inputBytes", "stdoutSha256", "stdoutBytes", "stderrSha256", "stderrBytes", "outputAction", "reason", "ts"], "hook run event");
  if (row.type !== "hook-run" || !RUN_STATUSES.has(row.phase as HookRunStatus) || (row.trust !== "trusted" && row.trust !== "untrusted") || typeof row.required !== "boolean") invalid("hook run event phase, trust, or requirement is invalid");
  if (typeof row.runId !== "string" || !HOOK_RUN_ID.test(row.runId)) invalid("hook run event runId is invalid");
  if (row.outputAction !== undefined && !OUTPUT_ACTIONS.has(row.outputAction as PluginHookOutput["action"])) invalid("hook run event output action is invalid");
  const stdout = optionalDigestPair(row, "stdoutSha256", "stdoutBytes", "hook run event stdout");
  const stderr = optionalDigestPair(row, "stderrSha256", "stderrBytes", "hook run event stderr");
  if (row.phase === "skipped_untrusted" && (row.trust !== "untrusted" || row.executorIdentityDigest !== undefined || stdout.sha256 || stderr.sha256 || row.outputAction !== undefined)) invalid("skipped hook run event overclaims dispatch evidence");
  return {
    type: "hook-run", phase: row.phase as HookRunStatus, activationId: id(row.activationId, "hook run event activationId"), runId: row.runId,
    frozenOrder: natural(row.frozenOrder, "hook run event frozenOrder"), pluginId: uuid(row.pluginId, "hook run event pluginId"), revisionId: revisionId(row.revisionId, "hook run event revisionId"), hookId: hookId(row.hookId, "hook run event hookId"),
    hookDefinitionDigest: digest(row.hookDefinitionDigest, "hook run event hookDefinitionDigest"), ...(row.executorIdentityDigest !== undefined ? { executorIdentityDigest: digest(row.executorIdentityDigest, "hook run event executorIdentityDigest") } : {}),
    trust: row.trust, required: row.required, inputSha256: digest(row.inputSha256, "hook run event inputSha256"), inputBytes: natural(row.inputBytes, "hook run event inputBytes"),
    ...(stdout.sha256 ? { stdoutSha256: stdout.sha256, stdoutBytes: stdout.bytes! } : {}), ...(stderr.sha256 ? { stderrSha256: stderr.sha256, stderrBytes: stderr.bytes! } : {}),
    ...(row.outputAction !== undefined ? { outputAction: row.outputAction as PluginHookOutput["action"] } : {}), reason: safeText(row.reason, "hook run event reason"), ts: timestamp(row.ts, "hook run event timestamp"),
  };
}

function parseHookDecisionEvent(value: unknown): Extract<WsEvent, { type: "hook-decision" }> {
  const row = object(value, "hook decision event");
  exact(row, ["type", "activationId", "event", "subjectId", "subjectSha256", "outcome", "permission", "contextCount", "contextSha256", "contextBytes", "replacementSha256", "replacementBytes", "continuationSha256", "continuationBytes", "continuationConsumed", "originalInputSha256", "effectiveInputSha256", "requiredFailure", "reducerVersion", "reason", "ts"], "hook decision event");
  if (row.type !== "hook-decision" || !EVENTS.has(row.event as PluginLifecycleEvent)) invalid("hook decision event type or lifecycle event is invalid");
  const decision = parseDecision({
    reducerVersion: row.reducerVersion,
    outcome: row.outcome,
    permission: row.permission,
    contextCount: row.contextCount,
    ...(row.contextSha256 !== undefined ? { contextSha256: row.contextSha256 } : {}),
    contextBytes: row.contextBytes,
    ...(row.replacementSha256 !== undefined ? { replacementSha256: row.replacementSha256 } : {}),
    ...(row.replacementBytes !== undefined ? { replacementBytes: row.replacementBytes } : {}),
    ...(row.continuationSha256 !== undefined ? { continuationSha256: row.continuationSha256 } : {}),
    ...(row.continuationBytes !== undefined ? { continuationBytes: row.continuationBytes } : {}),
    continuationConsumed: row.continuationConsumed,
    originalInputSha256: row.originalInputSha256,
    effectiveInputSha256: row.effectiveInputSha256,
    requiredFailure: row.requiredFailure,
    reason: row.reason,
  }, "hook decision event evidence");
  return { type: "hook-decision", activationId: id(row.activationId, "hook decision event activationId"), event: row.event as PluginLifecycleEvent, subjectId: id(row.subjectId, "hook decision event subjectId"), subjectSha256: digest(row.subjectSha256, "hook decision event subjectSha256"), ...decision, ts: timestamp(row.ts, "hook decision event timestamp") };
}

export function parseHookLifecycleEvent(value: unknown): HookLifecycleEvent {
  const row = object(value, "hook lifecycle event");
  if (row.type === "hook-activation") return parseHookActivationEvent(row);
  if (row.type === "hook-run") return parseHookRunEvent(row);
  if (row.type === "hook-decision") return parseHookDecisionEvent(row);
  invalid("hook lifecycle event type is invalid");
}

export function hookCoverageTruth(coverage: HookCoverage): string {
  if (coverage === "host_exact") return "host exact";
  if (coverage === "provider_native_verified") return "provider-native verified";
  if (coverage === "observed_only") return "observed only — cannot block";
  return "unsupported — no control";
}
