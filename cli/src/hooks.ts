import type {
  HookCoverage,
  HookCoverageEvidence,
  HookCoveragePath,
  HookDecisionEvidence,
  HookPortableControl,
  LegacyTaskHookPlan,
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
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const REVISION_RE = /^plugrev_[0-9a-f]{64}$/;
const HOOK_RE = /^hook_[0-9a-f]{64}$/;
const UNSAFE_ID_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const MAX_DATE_MS = 8_640_000_000_000_000;

const EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'Stop', 'SessionEnd', 'PostToolUseFailure', 'PreCompact', 'PostCompact',
  'SubagentStart', 'SubagentStop',
] as const;
const COVERAGE = ['host_exact', 'provider_native_verified', 'observed_only', 'unsupported'] as const;
const COVERAGE_PATHS = [
  'provider_session', 'provider_prompt', 'provider_stop', 'host_fs_read', 'host_fs_write',
  'host_terminal_create', 'host_terminal_output', 'host_terminal_wait', 'host_terminal_kill',
  'host_terminal_release', 'provider_permission_request', 'host_permission_request', 'managed_mcp',
  'provider_native_tool', 'host_compaction', 'host_subagent',
] as const;
const CONTROLS = ['observe', 'add_context', 'deny', 'allow', 'replace_input', 'continue'] as const;
const CONTEXT_DELIVERY = [
  'current_prompt', 'next_prompt', 'continuation_prompt', 'evidence_only', 'none',
] as const;
const ACTIVATION_STATUSES = ['prepared', 'running', 'settled', 'needs_operator'] as const;
const RUN_STATUSES = [
  'prepared', 'dispatched', 'succeeded', 'failed', 'timed_out', 'uncertain', 'skipped_untrusted',
] as const;
const OUTCOMES = ['observed', 'allowed', 'denied', 'modified', 'continued', 'conflict', 'needs_operator'] as const;
const ACTIONS = ['abstain', 'add_context', 'deny', 'allow', 'replace_input', 'continue'] as const;
const OBSERVATION_ONLY_EVENTS = new Set<PluginLifecycleEvent>([
  'SessionEnd', 'PostToolUseFailure', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop',
]);

export const HOOK_COLOR = '#d991f0';

export class HookProtocolError extends Error {
  constructor(message: string) {
    super(`invalid SpagheDAG hook v1 response: ${message}`);
    this.name = 'HookProtocolError';
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HookProtocolError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown) throw new HookProtocolError(`${label} contains unsupported field ${unknown}`);
}

function text(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw new HookProtocolError(`${label} must be ${allowEmpty ? 'a' : 'a non-empty'} string`);
  }
  return value;
}

function id(value: unknown, label: string): string {
  const result = text(value, label);
  if (UNSAFE_ID_RE.test(result)) throw new HookProtocolError(`${label} contains unsafe identity characters`);
  return result;
}

function uuid(value: unknown, label: string): string {
  const result = id(value, label);
  if (!UUID_RE.test(result)) throw new HookProtocolError(`${label} must be a lowercase canonical UUID`);
  return result;
}

function revisionId(value: unknown, label: string): string {
  const result = id(value, label);
  if (!REVISION_RE.test(result)) throw new HookProtocolError(`${label} must be an immutable plugrev_ identifier`);
  return result;
}

function hookId(value: unknown, label: string): string {
  const result = id(value, label);
  if (!HOOK_RE.test(result)) throw new HookProtocolError(`${label} must be a hook_ digest identifier`);
  return result;
}

function sha(value: unknown, label: string): string {
  const result = id(value, label);
  if (!SHA_RE.test(result)) throw new HookProtocolError(`${label} must be lowercase SHA-256 hex`);
  return result;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new HookProtocolError(`${label} must be a safe integer >= ${minimum}`);
  }
  return Number(value);
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DATE_MS) {
    throw new HookProtocolError(`${label} must be a non-negative epoch-millisecond number`);
  }
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new HookProtocolError(`${label} must be boolean`);
  return value;
}

function oneOf<const T extends readonly string[]>(value: unknown, allowed: T, label: string): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new HookProtocolError(`${label} must be one of ${allowed.join(', ')}`);
  }
  return value as T[number];
}

function array<T>(value: unknown, label: string, parser: (item: unknown, label: string) => T): T[] {
  if (!Array.isArray(value)) throw new HookProtocolError(`${label} must be an array`);
  return value.map((item, index) => parser(item, `${label}[${index}]`));
}

function optionalId(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : id(value, label);
}

function optionalTimestamp(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : timestamp(value, label);
}

function unique<T>(items: T[], key: (item: T) => string, label: string): void {
  const values = items.map(key);
  if (new Set(values).size !== values.length) throw new HookProtocolError(`${label} contains duplicates`);
}

function event(value: unknown, label: string): PluginLifecycleEvent {
  return oneOf(value, EVENTS, label);
}

export function parseHookCoverageEvidence(value: unknown, label = 'hook coverage'): HookCoverageEvidence {
  const source = object(value, label);
  exact(source, ['path', 'coverage', 'controls', 'contextDelivery', 'reason'], label);
  const controls = array(source.controls, `${label}.controls`, (item, itemLabel) => (
    oneOf(item, CONTROLS, itemLabel) as HookPortableControl
  ));
  unique(controls, (item) => item, `${label}.controls`);
  return {
    path: oneOf(source.path, COVERAGE_PATHS, `${label}.path`) as HookCoveragePath,
    coverage: oneOf(source.coverage, COVERAGE, `${label}.coverage`) as HookCoverage,
    controls,
    contextDelivery: oneOf(source.contextDelivery, CONTEXT_DELIVERY, `${label}.contextDelivery`),
    reason: text(source.reason, `${label}.reason`, true),
  };
}

function executor(value: unknown, label: string): TaskHookExecutorBinding {
  const source = object(value, label);
  const kind = oneOf(source.kind, ['bundle_argv', 'host_interpreter_argv', 'trusted_shell'] as const, `${label}.kind`);
  if (kind === 'bundle_argv') {
    exact(source, ['kind', 'label', 'executableSha256', 'interpreter', 'identityDigest', 'explicitShellTrustRequired'], label);
    if (source.explicitShellTrustRequired !== false) throw new HookProtocolError(`${label}.explicitShellTrustRequired must be false`);
    let interpreter: { label: string; executableSha256: string } | undefined;
    if (source.interpreter !== undefined) {
      const item = object(source.interpreter, `${label}.interpreter`);
      exact(item, ['label', 'executableSha256'], `${label}.interpreter`);
      interpreter = { label: text(item.label, `${label}.interpreter.label`), executableSha256: sha(item.executableSha256, `${label}.interpreter.executableSha256`) };
    }
    return {
      kind,
      label: text(source.label, `${label}.label`),
      executableSha256: sha(source.executableSha256, `${label}.executableSha256`),
      ...(interpreter ? { interpreter } : {}),
      identityDigest: sha(source.identityDigest, `${label}.identityDigest`),
      explicitShellTrustRequired: false,
    };
  }
  exact(source, ['kind', 'label', 'executableSha256', 'identityDigest', 'explicitShellTrustRequired'], label);
  const labelValue = text(source.label, `${label}.label`);
  if (kind === 'trusted_shell') {
    if (labelValue !== '/bin/sh' || source.explicitShellTrustRequired !== true) {
      throw new HookProtocolError(`${label} trusted shell identity is invalid`);
    }
    return {
      kind,
      label: '/bin/sh',
      executableSha256: sha(source.executableSha256, `${label}.executableSha256`),
      identityDigest: sha(source.identityDigest, `${label}.identityDigest`),
      explicitShellTrustRequired: true,
    };
  }
  if (source.explicitShellTrustRequired !== false) throw new HookProtocolError(`${label}.explicitShellTrustRequired must be false`);
  return {
    kind,
    label: labelValue,
    executableSha256: sha(source.executableSha256, `${label}.executableSha256`),
    identityDigest: sha(source.identityDigest, `${label}.identityDigest`),
    explicitShellTrustRequired: false,
  };
}

function limits(value: unknown, label: string): TaskHookLimits {
  const source = object(value, label);
  const keys = [
    'maxEntries', 'maxActivationsPerTurn', 'maxConcurrentRuns', 'maxInputBytes',
    'maxOutputBytes', 'maxContextBytes', 'maxStopContinuationsPerActivation', 'maxListItems',
  ] as const;
  exact(source, keys, label);
  const parsed = Object.fromEntries(keys.map((key) => [key, integer(source[key], `${label}.${key}`, 1)])) as unknown as TaskHookLimits;
  if (parsed.maxStopContinuationsPerActivation !== 1) {
    throw new HookProtocolError(`${label}.maxStopContinuationsPerActivation must be 1`);
  }
  return parsed;
}

function capabilities(value: unknown, label: string, legacy: boolean): TaskHookCapabilities | LegacyTaskHookPlan['capabilities'] {
  const source = object(value, label);
  exact(source, [
    'execution', 'coverage', 'crashRecovery', 'automation', 'agentProfiles', 'hotReload',
    'requiredObservationHooks', 'operatorResolution',
  ], label);
  if (
    source.execution !== (legacy ? 'unsupported' : 'trusted_portable_v1')
    || source.coverage !== 'per_activation_path'
    || source.crashRecovery !== 'no_replay_after_dispatch'
    || source.automation !== 'disabled_for_unattended'
    || source.agentProfiles !== 'unsupported'
    || source.hotReload !== false
    || source.requiredObservationHooks !== 'invalid'
    || source.operatorResolution !== 'task_stop_only'
  ) throw new HookProtocolError(`${label} differs from hook V1`);
  return {
    execution: legacy ? 'unsupported' : 'trusted_portable_v1',
    coverage: 'per_activation_path',
    crashRecovery: 'no_replay_after_dispatch',
    automation: 'disabled_for_unattended',
    agentProfiles: 'unsupported',
    hotReload: false,
    requiredObservationHooks: 'invalid',
    operatorResolution: 'task_stop_only',
  } as TaskHookCapabilities | LegacyTaskHookPlan['capabilities'];
}

function planEntry(value: unknown, label: string): TaskHookPlanEntry {
  const source = object(value, label);
  exact(source, [
    'frozenOrder', 'pluginId', 'revisionId', 'bundleSha256', 'hookId', 'hookDefinitionDigest',
    'trustDigest', 'event', 'matcher', 'required', 'trust', 'executor',
    'environmentReferenceNames', 'timeoutMs', 'maxOutputBytes', 'maxContextBytes', 'support', 'reason',
  ], label);
  const matcher = object(source.matcher, `${label}.matcher`);
  exact(matcher, ['grammar', 'value'], `${label}.matcher`);
  if (matcher.grammar !== 'exact-or-star-v1') throw new HookProtocolError(`${label}.matcher.grammar differs from V1`);
  const trust = oneOf(source.trust, ['trusted', 'untrusted'] as const, `${label}.trust`);
  const support = oneOf(source.support, ['ready', 'untrusted', 'invalid', 'unsupported_executor'] as const, `${label}.support`);
  const boundExecutor = source.executor === undefined ? undefined : executor(source.executor, `${label}.executor`);
  const required = bool(source.required, `${label}.required`);
  if (support === 'ready' && (trust !== 'trusted' || !boundExecutor || source.event === 'Unsupported')) {
    throw new HookProtocolError(`${label} ready support requires trusted executable lifecycle hook`);
  }
  if (support !== 'ready' && boundExecutor) throw new HookProtocolError(`${label} unavailable hook must not expose an executor binding`);
  if (support === 'untrusted' && trust !== 'untrusted') throw new HookProtocolError(`${label} untrusted support/trust mismatch`);
  if (required && support !== 'ready') throw new HookProtocolError(`${label} required hook is not execution-ready`);
  if (required && source.event !== 'Unsupported' && OBSERVATION_ONLY_EVENTS.has(source.event as PluginLifecycleEvent)) {
    throw new HookProtocolError(`${label} required observation-only hook is invalid`);
  }
  const environmentReferenceNames = array(source.environmentReferenceNames, `${label}.environmentReferenceNames`, id);
  unique(environmentReferenceNames, (item) => item, `${label}.environmentReferenceNames`);
  return {
    frozenOrder: integer(source.frozenOrder, `${label}.frozenOrder`),
    pluginId: uuid(source.pluginId, `${label}.pluginId`),
    revisionId: revisionId(source.revisionId, `${label}.revisionId`),
    bundleSha256: sha(source.bundleSha256, `${label}.bundleSha256`),
    hookId: hookId(source.hookId, `${label}.hookId`),
    hookDefinitionDigest: sha(source.hookDefinitionDigest, `${label}.hookDefinitionDigest`),
    trustDigest: sha(source.trustDigest, `${label}.trustDigest`),
    event: source.event === 'Unsupported' ? 'Unsupported' : event(source.event, `${label}.event`),
    matcher: { grammar: 'exact-or-star-v1', ...(matcher.value !== undefined ? { value: text(matcher.value, `${label}.matcher.value`, true) } : {}) },
    required,
    trust,
    ...(boundExecutor ? { executor: boundExecutor } : {}),
    environmentReferenceNames,
    timeoutMs: integer(source.timeoutMs, `${label}.timeoutMs`, 1),
    maxOutputBytes: integer(source.maxOutputBytes, `${label}.maxOutputBytes`, 1),
    maxContextBytes: integer(source.maxContextBytes, `${label}.maxContextBytes`),
    support,
    ...(source.reason !== undefined ? { reason: text(source.reason, `${label}.reason`, true) } : {}),
  };
}

export function parseTaskHookPlan(value: unknown, expectedTaskId?: string): TaskHookPlan | LegacyTaskHookPlan {
  const source = object(value, 'task hook plan');
  const common = [
    'protocol', 'version', 'frozen', 'taskId', 'sourcePluginDigest', 'hookPlanDigest',
    'reducerVersion', 'entries', 'coverage', 'limits', 'capabilities', 'reason',
  ];
  exact(source, common, 'task hook plan');
  if (source.protocol !== 'spaghedag.task-hooks' || source.version !== 1 || source.reducerVersion !== 'spaghedag.hook-reducer/1') {
    throw new HookProtocolError('task hook plan protocol/reducer version is unsupported');
  }
  const taskId = id(source.taskId, 'task hook plan.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) throw new HookProtocolError('task hook plan belongs to a different task');
  const parsedLimits = limits(source.limits, 'task hook plan.limits');
  const coverage = array(source.coverage, 'task hook plan.coverage', parseHookCoverageEvidence);
  unique(coverage, (item) => item.path, 'task hook plan.coverage paths');
  if (
    coverage.length !== COVERAGE_PATHS.length
    || COVERAGE_PATHS.some((path) => !coverage.some((item) => item.path === path))
  ) throw new HookProtocolError('task hook plan coverage must contain every V1 path exactly once');
  const hookPlanDigest = sha(source.hookPlanDigest, 'task hook plan.hookPlanDigest');
  if (source.frozen === false) {
    if (source.sourcePluginDigest !== undefined || source.reason !== 'legacy_snapshot_unavailable' || !Array.isArray(source.entries) || source.entries.length !== 0) {
      throw new HookProtocolError('legacy task hook plan must be explicitly unavailable and empty');
    }
    return {
      protocol: 'spaghedag.task-hooks', version: 1, frozen: false, taskId, hookPlanDigest,
      reducerVersion: 'spaghedag.hook-reducer/1', entries: [], coverage, limits: parsedLimits,
      capabilities: capabilities(source.capabilities, 'task hook plan.capabilities', true) as LegacyTaskHookPlan['capabilities'],
      reason: 'legacy_snapshot_unavailable',
    };
  }
  if (source.frozen !== true || source.reason !== undefined) throw new HookProtocolError('frozen task hook plan discriminator is invalid');
  const entries = array(source.entries, 'task hook plan.entries', planEntry);
  if (entries.length > parsedLimits.maxEntries) throw new HookProtocolError('task hook plan exceeds maxEntries');
  entries.forEach((entry, index) => {
    if (entry.frozenOrder !== index) throw new HookProtocolError('task hook plan frozenOrder must be contiguous from zero');
    if (entry.maxOutputBytes > parsedLimits.maxOutputBytes || entry.maxContextBytes > parsedLimits.maxContextBytes) {
      throw new HookProtocolError(`task hook plan.entries[${index}] exceeds plan byte limits`);
    }
  });
  unique(entries, (entry) => `${entry.pluginId}\0${entry.hookId}`, 'task hook plan hook identities');
  return {
    protocol: 'spaghedag.task-hooks', version: 1, frozen: true, taskId,
    sourcePluginDigest: sha(source.sourcePluginDigest, 'task hook plan.sourcePluginDigest'),
    hookPlanDigest, reducerVersion: 'spaghedag.hook-reducer/1', entries, coverage,
    limits: parsedLimits,
    capabilities: capabilities(source.capabilities, 'task hook plan.capabilities', false) as TaskHookCapabilities,
  };
}

function optionalHashBytes(
  source: Record<string, unknown>,
  hashKey: string,
  bytesKey: string,
  label: string,
): { hash?: string; bytes?: number } {
  const hasHash = source[hashKey] !== undefined;
  const hasBytes = source[bytesKey] !== undefined;
  if (hasHash !== hasBytes) throw new HookProtocolError(`${label}.${hashKey}/${bytesKey} must be present together`);
  return hasHash
    ? {
        hash: sha(source[hashKey], `${label}.${hashKey}`),
        bytes: integer(source[bytesKey], `${label}.${bytesKey}`),
      }
    : {};
}

function decision(value: unknown, label: string): HookDecisionEvidence {
  const source = object(value, label);
  exact(source, [
    'reducerVersion', 'outcome', 'permission', 'contextCount', 'contextSha256', 'contextBytes',
    'replacementSha256', 'replacementBytes', 'continuationSha256', 'continuationBytes',
    'continuationConsumed', 'originalInputSha256', 'effectiveInputSha256', 'requiredFailure', 'reason',
  ], label);
  if (source.reducerVersion !== 'spaghedag.hook-reducer/1') throw new HookProtocolError(`${label}.reducerVersion differs from V1`);
  const contextCount = integer(source.contextCount, `${label}.contextCount`);
  const contextBytes = integer(source.contextBytes, `${label}.contextBytes`);
  const contextSha256 = source.contextSha256 === undefined ? undefined : sha(source.contextSha256, `${label}.contextSha256`);
  if ((contextCount === 0) !== (contextSha256 === undefined && contextBytes === 0)) {
    throw new HookProtocolError(`${label} context hash/count/bytes are inconsistent`);
  }
  const replacement = optionalHashBytes(source, 'replacementSha256', 'replacementBytes', label);
  const continuation = optionalHashBytes(source, 'continuationSha256', 'continuationBytes', label);
  const continuationConsumed = bool(source.continuationConsumed, `${label}.continuationConsumed`);
  if (continuationConsumed && !continuation.hash) throw new HookProtocolError(`${label}.continuationConsumed requires continuation evidence`);
  return {
    reducerVersion: 'spaghedag.hook-reducer/1',
    outcome: oneOf(source.outcome, OUTCOMES, `${label}.outcome`),
    permission: oneOf(source.permission, ['allow', 'deny', 'abstain', 'not_applicable'] as const, `${label}.permission`),
    contextCount,
    ...(contextSha256 ? { contextSha256 } : {}),
    contextBytes,
    ...(replacement.hash ? { replacementSha256: replacement.hash, replacementBytes: replacement.bytes } : {}),
    ...(continuation.hash ? { continuationSha256: continuation.hash, continuationBytes: continuation.bytes } : {}),
    continuationConsumed,
    originalInputSha256: sha(source.originalInputSha256, `${label}.originalInputSha256`),
    effectiveInputSha256: sha(source.effectiveInputSha256, `${label}.effectiveInputSha256`),
    requiredFailure: bool(source.requiredFailure, `${label}.requiredFailure`),
    reason: text(source.reason, `${label}.reason`, true),
  };
}

function activationSummary(value: unknown, label: string, expectedTaskId?: string): TaskHookActivationSummary {
  const source = object(value, label);
  exact(source, [
    'seq', 'activationId', 'taskId', 'event', 'subjectId', 'subjectSha256', 'turnId', 'nodeId',
    'logicalSessionId', 'sessionGeneration', 'dispatchId', 'contextRevisionId', 'predecessorSeq',
    'status', 'coverage', 'sourcePluginDigest', 'hookPlanDigest', 'reducerVersion', 'cohortSize',
    'requiredCount', 'decision', 'resolution', 'reason', 'preparedAt', 'startedAt', 'settledAt',
  ], label);
  const taskId = id(source.taskId, `${label}.taskId`);
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) throw new HookProtocolError(`${label} belongs to a different task`);
  const status = oneOf(source.status, ACTIVATION_STATUSES, `${label}.status`);
  const cohortSize = integer(source.cohortSize, `${label}.cohortSize`);
  const requiredCount = integer(source.requiredCount, `${label}.requiredCount`);
  if (requiredCount > cohortSize) throw new HookProtocolError(`${label}.requiredCount exceeds cohortSize`);
  const parsedDecision = source.decision === undefined ? undefined : decision(source.decision, `${label}.decision`);
  const resolution = source.resolution === undefined ? undefined : oneOf(source.resolution, ['task_stop_only'] as const, `${label}.resolution`);
  if (resolution !== undefined && status !== 'needs_operator') throw new HookProtocolError(`${label}.resolution is only valid for needs_operator`);
  if (status === 'needs_operator' && resolution !== 'task_stop_only') throw new HookProtocolError(`${label} needs_operator must expose task_stop_only resolution`);
  if ((status === 'settled' || status === 'needs_operator') !== (parsedDecision !== undefined)) {
    throw new HookProtocolError(`${label} terminal status/decision evidence is inconsistent`);
  }
  const preparedAt = timestamp(source.preparedAt, `${label}.preparedAt`);
  const startedAt = optionalTimestamp(source.startedAt, `${label}.startedAt`);
  const settledAt = optionalTimestamp(source.settledAt, `${label}.settledAt`);
  if (status === 'prepared' && (startedAt !== undefined || settledAt !== undefined)) {
    throw new HookProtocolError(`${label} prepared status has later timestamps`);
  }
  if (status === 'running' && (startedAt === undefined || settledAt !== undefined)) {
    throw new HookProtocolError(`${label} running status requires only startedAt`);
  }
  if ((status === 'settled' || status === 'needs_operator') && settledAt === undefined) {
    throw new HookProtocolError(`${label} terminal status requires settledAt`);
  }
  if (startedAt !== undefined && startedAt < preparedAt) throw new HookProtocolError(`${label}.startedAt precedes preparedAt`);
  if (settledAt !== undefined && settledAt < (startedAt ?? preparedAt)) throw new HookProtocolError(`${label}.settledAt precedes start`);
  return {
    seq: integer(source.seq, `${label}.seq`, 1),
    activationId: id(source.activationId, `${label}.activationId`),
    taskId,
    event: event(source.event, `${label}.event`),
    subjectId: id(source.subjectId, `${label}.subjectId`),
    subjectSha256: sha(source.subjectSha256, `${label}.subjectSha256`),
    ...(source.turnId !== undefined ? { turnId: id(source.turnId, `${label}.turnId`) } : {}),
    ...(source.nodeId !== undefined ? { nodeId: id(source.nodeId, `${label}.nodeId`) } : {}),
    ...(source.logicalSessionId !== undefined ? { logicalSessionId: id(source.logicalSessionId, `${label}.logicalSessionId`) } : {}),
    ...(source.sessionGeneration !== undefined ? { sessionGeneration: integer(source.sessionGeneration, `${label}.sessionGeneration`) } : {}),
    ...(source.dispatchId !== undefined ? { dispatchId: id(source.dispatchId, `${label}.dispatchId`) } : {}),
    ...(source.contextRevisionId !== undefined ? { contextRevisionId: id(source.contextRevisionId, `${label}.contextRevisionId`) } : {}),
    ...(source.predecessorSeq !== undefined ? { predecessorSeq: integer(source.predecessorSeq, `${label}.predecessorSeq`, 1) } : {}),
    status,
    coverage: parseHookCoverageEvidence(source.coverage, `${label}.coverage`),
    sourcePluginDigest: sha(source.sourcePluginDigest, `${label}.sourcePluginDigest`),
    hookPlanDigest: sha(source.hookPlanDigest, `${label}.hookPlanDigest`),
    reducerVersion: oneOf(source.reducerVersion, ['spaghedag.hook-reducer/1'] as const, `${label}.reducerVersion`),
    cohortSize,
    requiredCount,
    ...(parsedDecision ? { decision: parsedDecision } : {}),
    ...(resolution ? { resolution } : {}),
    reason: text(source.reason, `${label}.reason`, true),
    preparedAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

function runEvidence(value: unknown, label: string, expectedActivationId?: string): TaskHookRunEvidence {
  const source = object(value, label);
  exact(source, [
    'runId', 'activationId', 'frozenOrder', 'pluginId', 'revisionId', 'hookId',
    'hookDefinitionDigest', 'executorIdentityDigest', 'trust', 'required', 'status',
    'inputSha256', 'inputBytes', 'stdoutSha256', 'stdoutBytes', 'stderrSha256', 'stderrBytes',
    'outputAction', 'reason', 'preparedAt', 'dispatchedAt', 'settledAt',
  ], label);
  const activationId = id(source.activationId, `${label}.activationId`);
  if (expectedActivationId !== undefined && activationId !== expectedActivationId) throw new HookProtocolError(`${label} belongs to a different activation`);
  const stdout = optionalHashBytes(source, 'stdoutSha256', 'stdoutBytes', label);
  const stderr = optionalHashBytes(source, 'stderrSha256', 'stderrBytes', label);
  const status = oneOf(source.status, RUN_STATUSES, `${label}.status`);
  const preparedAt = timestamp(source.preparedAt, `${label}.preparedAt`);
  const dispatchedAt = optionalTimestamp(source.dispatchedAt, `${label}.dispatchedAt`);
  const settledAt = optionalTimestamp(source.settledAt, `${label}.settledAt`);
  if (status === 'prepared' && (dispatchedAt !== undefined || settledAt !== undefined)) throw new HookProtocolError(`${label} prepared run has later timestamps`);
  if (status === 'dispatched' && (dispatchedAt === undefined || settledAt !== undefined)) {
    throw new HookProtocolError(`${label} dispatched run requires only dispatchedAt`);
  }
  // A deterministic executor/environment preflight failure settles directly
  // from prepared without crossing the subprocess dispatch boundary.
  if (['succeeded', 'timed_out', 'uncertain'].includes(status) && dispatchedAt === undefined) {
    throw new HookProtocolError(`${label} dispatched run status lacks dispatchedAt`);
  }
  if (['succeeded', 'failed', 'timed_out', 'uncertain', 'skipped_untrusted'].includes(status) && settledAt === undefined) {
    throw new HookProtocolError(`${label} terminal run status lacks settledAt`);
  }
  if (status === 'skipped_untrusted' && dispatchedAt !== undefined) {
    throw new HookProtocolError(`${label} skipped_untrusted run must not claim dispatch`);
  }
  if (dispatchedAt !== undefined && dispatchedAt < preparedAt) throw new HookProtocolError(`${label}.dispatchedAt precedes preparedAt`);
  if (settledAt !== undefined && settledAt < (dispatchedAt ?? preparedAt)) throw new HookProtocolError(`${label}.settledAt precedes dispatch`);
  return {
    runId: id(source.runId, `${label}.runId`), activationId,
    frozenOrder: integer(source.frozenOrder, `${label}.frozenOrder`),
    pluginId: uuid(source.pluginId, `${label}.pluginId`),
    revisionId: revisionId(source.revisionId, `${label}.revisionId`),
    hookId: hookId(source.hookId, `${label}.hookId`),
    hookDefinitionDigest: sha(source.hookDefinitionDigest, `${label}.hookDefinitionDigest`),
    ...(source.executorIdentityDigest !== undefined ? { executorIdentityDigest: sha(source.executorIdentityDigest, `${label}.executorIdentityDigest`) } : {}),
    trust: oneOf(source.trust, ['trusted', 'untrusted'] as const, `${label}.trust`),
    required: bool(source.required, `${label}.required`), status,
    inputSha256: sha(source.inputSha256, `${label}.inputSha256`),
    inputBytes: integer(source.inputBytes, `${label}.inputBytes`),
    ...(stdout.hash ? { stdoutSha256: stdout.hash, stdoutBytes: stdout.bytes } : {}),
    ...(stderr.hash ? { stderrSha256: stderr.hash, stderrBytes: stderr.bytes } : {}),
    ...(source.outputAction !== undefined ? { outputAction: oneOf(source.outputAction, ACTIONS, `${label}.outputAction`) } : {}),
    reason: text(source.reason, `${label}.reason`, true), preparedAt,
    ...(dispatchedAt !== undefined ? { dispatchedAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

export function parseTaskHookView(value: unknown, expectedTaskId?: string): TaskHookView {
  const source = object(value, 'task hook view');
  exact(source, ['protocol', 'version', 'taskId', 'frozen', 'plan', 'activationCounts', 'latestSeq'], 'task hook view');
  if (source.protocol !== 'spaghedag.task-hooks' || source.version !== 1 || typeof source.frozen !== 'boolean') {
    throw new HookProtocolError('task hook view protocol/frozen discriminator is invalid');
  }
  const taskId = id(source.taskId, 'task hook view.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) throw new HookProtocolError('task hook view belongs to a different task');
  const plan = parseTaskHookPlan(source.plan, taskId);
  if (plan.frozen !== source.frozen) throw new HookProtocolError('task hook view frozen state differs from its plan');
  const counts = object(source.activationCounts, 'task hook view.activationCounts');
  exact(counts, ['total', 'prepared', 'running', 'settled', 'needsOperator'], 'task hook view.activationCounts');
  const activationCounts = {
    total: integer(counts.total, 'task hook view.activationCounts.total'),
    prepared: integer(counts.prepared, 'task hook view.activationCounts.prepared'),
    running: integer(counts.running, 'task hook view.activationCounts.running'),
    settled: integer(counts.settled, 'task hook view.activationCounts.settled'),
    needsOperator: integer(counts.needsOperator, 'task hook view.activationCounts.needsOperator'),
  };
  if (activationCounts.total !== activationCounts.prepared + activationCounts.running + activationCounts.settled + activationCounts.needsOperator) {
    throw new HookProtocolError('task hook view activation counts do not sum to total');
  }
  return {
    protocol: 'spaghedag.task-hooks', version: 1, taskId, frozen: source.frozen,
    plan, activationCounts, latestSeq: integer(source.latestSeq, 'task hook view.latestSeq'),
  };
}

export function parseTaskHookActivationList(value: unknown, expectedTaskId?: string): TaskHookActivationList {
  const source = object(value, 'task hook activation list');
  exact(source, ['protocol', 'version', 'taskId', 'order', 'items', 'previousSeq', 'nextSeq', 'limits'], 'task hook activation list');
  if (source.protocol !== 'spaghedag.task-hook-activations' || source.version !== 1) {
    throw new HookProtocolError('task hook activation list protocol is unsupported');
  }
  const taskId = id(source.taskId, 'task hook activation list.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) throw new HookProtocolError('task hook activation list belongs to a different task');
  const order = oneOf(source.order, ['asc', 'desc'] as const, 'task hook activation list.order');
  const limitSource = object(source.limits, 'task hook activation list.limits');
  exact(limitSource, ['maxItems'], 'task hook activation list.limits');
  const maxItems = integer(limitSource.maxItems, 'task hook activation list.limits.maxItems', 1);
  const items = array(source.items, 'task hook activation list.items', (item, label) => activationSummary(item, label, taskId));
  if (items.length > maxItems) throw new HookProtocolError('task hook activation list exceeds maxItems');
  unique(items, (item) => item.activationId, 'task hook activation list activation IDs');
  unique(items, (item) => String(item.seq), 'task hook activation list sequences');
  for (let index = 1; index < items.length; index += 1) {
    if (order === 'asc' ? items[index]!.seq <= items[index - 1]!.seq : items[index]!.seq >= items[index - 1]!.seq) {
      throw new HookProtocolError(`task hook activation list is not strictly ${order}`);
    }
  }
  return {
    protocol: 'spaghedag.task-hook-activations', version: 1, taskId, order, items,
    ...(source.previousSeq !== undefined ? { previousSeq: integer(source.previousSeq, 'task hook activation list.previousSeq', 1) } : {}),
    ...(source.nextSeq !== undefined ? { nextSeq: integer(source.nextSeq, 'task hook activation list.nextSeq', 1) } : {}),
    limits: { maxItems },
  };
}

export function parseTaskHookActivationDetail(
  value: unknown,
  expectedTaskId?: string,
  expectedActivationId?: string,
): TaskHookActivationDetail {
  const source = object(value, 'task hook activation detail');
  exact(source, ['protocol', 'version', 'taskId', 'activation', 'runs'], 'task hook activation detail');
  if (source.protocol !== 'spaghedag.task-hook-activation' || source.version !== 1) {
    throw new HookProtocolError('task hook activation detail protocol is unsupported');
  }
  const taskId = id(source.taskId, 'task hook activation detail.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) throw new HookProtocolError('task hook activation detail belongs to a different task');
  const activation = activationSummary(source.activation, 'task hook activation detail.activation', taskId);
  if (expectedActivationId !== undefined && activation.activationId !== expectedActivationId) {
    throw new HookProtocolError('task hook activation detail returned a different activation');
  }
  const runs = array(source.runs, 'task hook activation detail.runs', (item, label) => runEvidence(item, label, activation.activationId));
  unique(runs, (item) => item.runId, 'task hook activation detail run IDs');
  unique(runs, (item) => String(item.frozenOrder), 'task hook activation detail frozen orders');
  if (runs.length !== activation.cohortSize) throw new HookProtocolError('task hook activation detail run count differs from its cohort');
  if (runs.filter((item) => item.required).length !== activation.requiredCount) {
    throw new HookProtocolError('task hook activation detail required run count differs from activation');
  }
  return { protocol: 'spaghedag.task-hook-activation', version: 1, taskId, activation, runs };
}

function parseHookActivationEvent(value: unknown): Extract<WsEvent, { type: 'hook-activation' }> {
  const source = object(value, 'hook-activation event');
  exact(source, [
    'type', 'phase', 'activationId', 'event', 'subjectId', 'subjectSha256', 'nodeId',
    'logicalSessionId', 'sessionGeneration', 'dispatchId', 'predecessorSeq', 'coverage',
    'coveragePath', 'sourcePluginDigest', 'hookPlanDigest', 'cohortSize', 'requiredCount',
    'resolution', 'reason', 'ts',
  ], 'hook-activation event');
  if (source.type !== 'hook-activation') throw new HookProtocolError('event type is not hook-activation');
  const phase = oneOf(source.phase, ACTIVATION_STATUSES, 'hook-activation event.phase');
  const cohortSize = integer(source.cohortSize, 'hook-activation event.cohortSize');
  const requiredCount = integer(source.requiredCount, 'hook-activation event.requiredCount');
  if (requiredCount > cohortSize) throw new HookProtocolError('hook-activation event requiredCount exceeds cohortSize');
  const resolution = source.resolution === undefined ? undefined : oneOf(source.resolution, ['task_stop_only'] as const, 'hook-activation event.resolution');
  if ((phase === 'needs_operator') !== (resolution === 'task_stop_only')) {
    throw new HookProtocolError('hook-activation needs_operator/resolution state is inconsistent');
  }
  return {
    type: 'hook-activation', phase,
    activationId: id(source.activationId, 'hook-activation event.activationId'),
    event: event(source.event, 'hook-activation event.event'),
    subjectId: id(source.subjectId, 'hook-activation event.subjectId'),
    subjectSha256: sha(source.subjectSha256, 'hook-activation event.subjectSha256'),
    ...(source.nodeId !== undefined ? { nodeId: id(source.nodeId, 'hook-activation event.nodeId') } : {}),
    ...(source.logicalSessionId !== undefined ? { logicalSessionId: id(source.logicalSessionId, 'hook-activation event.logicalSessionId') } : {}),
    ...(source.sessionGeneration !== undefined ? { sessionGeneration: integer(source.sessionGeneration, 'hook-activation event.sessionGeneration') } : {}),
    ...(source.dispatchId !== undefined ? { dispatchId: id(source.dispatchId, 'hook-activation event.dispatchId') } : {}),
    ...(source.predecessorSeq !== undefined ? { predecessorSeq: integer(source.predecessorSeq, 'hook-activation event.predecessorSeq', 1) } : {}),
    coverage: oneOf(source.coverage, COVERAGE, 'hook-activation event.coverage'),
    coveragePath: oneOf(source.coveragePath, COVERAGE_PATHS, 'hook-activation event.coveragePath'),
    sourcePluginDigest: sha(source.sourcePluginDigest, 'hook-activation event.sourcePluginDigest'),
    hookPlanDigest: sha(source.hookPlanDigest, 'hook-activation event.hookPlanDigest'),
    cohortSize, requiredCount,
    ...(resolution ? { resolution } : {}),
    reason: text(source.reason, 'hook-activation event.reason', true),
    ts: timestamp(source.ts, 'hook-activation event.ts'),
  };
}

function parseHookRunEvent(value: unknown): Extract<WsEvent, { type: 'hook-run' }> {
  const source = object(value, 'hook-run event');
  exact(source, [
    'type', 'phase', 'activationId', 'runId', 'frozenOrder', 'pluginId', 'revisionId', 'hookId',
    'hookDefinitionDigest', 'executorIdentityDigest', 'trust', 'required', 'inputSha256', 'inputBytes',
    'stdoutSha256', 'stdoutBytes', 'stderrSha256', 'stderrBytes', 'outputAction', 'reason', 'ts',
  ], 'hook-run event');
  if (source.type !== 'hook-run') throw new HookProtocolError('event type is not hook-run');
  const stdout = optionalHashBytes(source, 'stdoutSha256', 'stdoutBytes', 'hook-run event');
  const stderr = optionalHashBytes(source, 'stderrSha256', 'stderrBytes', 'hook-run event');
  return {
    type: 'hook-run', phase: oneOf(source.phase, RUN_STATUSES, 'hook-run event.phase'),
    activationId: id(source.activationId, 'hook-run event.activationId'),
    runId: id(source.runId, 'hook-run event.runId'),
    frozenOrder: integer(source.frozenOrder, 'hook-run event.frozenOrder'),
    pluginId: uuid(source.pluginId, 'hook-run event.pluginId'),
    revisionId: revisionId(source.revisionId, 'hook-run event.revisionId'),
    hookId: hookId(source.hookId, 'hook-run event.hookId'),
    hookDefinitionDigest: sha(source.hookDefinitionDigest, 'hook-run event.hookDefinitionDigest'),
    ...(source.executorIdentityDigest !== undefined ? { executorIdentityDigest: sha(source.executorIdentityDigest, 'hook-run event.executorIdentityDigest') } : {}),
    trust: oneOf(source.trust, ['trusted', 'untrusted'] as const, 'hook-run event.trust'),
    required: bool(source.required, 'hook-run event.required'),
    inputSha256: sha(source.inputSha256, 'hook-run event.inputSha256'),
    inputBytes: integer(source.inputBytes, 'hook-run event.inputBytes'),
    ...(stdout.hash ? { stdoutSha256: stdout.hash, stdoutBytes: stdout.bytes } : {}),
    ...(stderr.hash ? { stderrSha256: stderr.hash, stderrBytes: stderr.bytes } : {}),
    ...(source.outputAction !== undefined ? { outputAction: oneOf(source.outputAction, ACTIONS, 'hook-run event.outputAction') } : {}),
    reason: text(source.reason, 'hook-run event.reason', true),
    ts: timestamp(source.ts, 'hook-run event.ts'),
  };
}

function parseHookDecisionEvent(value: unknown): Extract<WsEvent, { type: 'hook-decision' }> {
  const source = object(value, 'hook-decision event');
  exact(source, [
    'type', 'activationId', 'event', 'subjectId', 'subjectSha256', 'outcome', 'permission',
    'contextCount', 'contextSha256', 'contextBytes', 'replacementSha256', 'replacementBytes',
    'continuationSha256', 'continuationBytes', 'continuationConsumed', 'originalInputSha256',
    'effectiveInputSha256', 'requiredFailure', 'reducerVersion', 'reason', 'ts',
  ], 'hook-decision event');
  if (source.type !== 'hook-decision') throw new HookProtocolError('event type is not hook-decision');
  const parsed = decision({
    reducerVersion: source.reducerVersion,
    outcome: source.outcome,
    permission: source.permission,
    contextCount: source.contextCount,
    contextSha256: source.contextSha256,
    contextBytes: source.contextBytes,
    replacementSha256: source.replacementSha256,
    replacementBytes: source.replacementBytes,
    continuationSha256: source.continuationSha256,
    continuationBytes: source.continuationBytes,
    continuationConsumed: source.continuationConsumed,
    originalInputSha256: source.originalInputSha256,
    effectiveInputSha256: source.effectiveInputSha256,
    requiredFailure: source.requiredFailure,
    reason: source.reason,
  }, 'hook-decision event');
  return {
    type: 'hook-decision',
    activationId: id(source.activationId, 'hook-decision event.activationId'),
    event: event(source.event, 'hook-decision event.event'),
    subjectId: id(source.subjectId, 'hook-decision event.subjectId'),
    subjectSha256: sha(source.subjectSha256, 'hook-decision event.subjectSha256'),
    ...parsed,
    ts: timestamp(source.ts, 'hook-decision event.ts'),
  };
}

export function parseHookLifecycleEvent(value: unknown): Extract<WsEvent, { type: 'hook-activation' | 'hook-run' | 'hook-decision' }> {
  const source = object(value, 'hook lifecycle event');
  if (source.type === 'hook-activation') return parseHookActivationEvent(source);
  if (source.type === 'hook-run') return parseHookRunEvent(source);
  if (source.type === 'hook-decision') return parseHookDecisionEvent(source);
  throw new HookProtocolError('event type is not a hook lifecycle event');
}

export function safeHookInline(value: unknown): string {
  return JSON.stringify(typeof value === 'string' ? value : String(value)).slice(1, -1);
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

function shortHash(value: string): string {
  return value.length > 14 ? `${value.slice(0, 12)}…` : value;
}

export function formatTaskHookViewHuman(view: TaskHookView): string {
  const plan = view.plan;
  const counts = view.activationCounts;
  const lines = [
    `${view.frozen ? 'FROZEN' : 'LEGACY UNAVAILABLE'} task hooks · task ${safeHookInline(view.taskId)}`,
    `plan ${plan.hookPlanDigest} · reducer ${plan.reducerVersion}`,
    `activations ${counts.total} · prepared ${counts.prepared} · running ${counts.running} · settled ${counts.settled} · needs operator ${counts.needsOperator} · latest seq ${view.latestSeq}`,
    `execution ${plan.capabilities.execution} · coverage ${plan.capabilities.coverage} · crash recovery ${plan.capabilities.crashRecovery}`,
    'Hook trust and task planning do not prove activation. Raw prompt, tool input, environment values, stdout, stderr, and private decision bodies are not exposed; typed reduction evidence is.',
    'Unattended automation hook execution is disabled. A required uncertain hook can only be resolved by stopping the task in V1.',
  ];
  if (!plan.frozen) {
    lines.push(`reason ${plan.reason}`, '(no frozen hook entries are available for this legacy task)');
  } else {
    lines.push(`source plugin ${plan.sourcePluginDigest} · entries ${plan.entries.length}`);
    if (plan.entries.length === 0) lines.push('(no planned hooks)');
    for (const entry of plan.entries) {
      lines.push(
        `  #${entry.frozenOrder} ${safeHookInline(entry.event)} ${safeHookInline(entry.hookId)} · ${entry.support} · ${entry.required ? 'required' : 'optional'} · ${entry.trust}`,
        `    plugin ${entry.pluginId} · revision ${entry.revisionId} · match ${entry.matcher.value === undefined ? '*' : safeHookInline(entry.matcher.value)}`
          + `${entry.executor ? ` · executor ${entry.executor.kind}/${shortHash(entry.executor.identityDigest)}` : ''}`
          + `${entry.reason ? ` · ${safeHookInline(entry.reason)}` : ''}`,
      );
    }
  }
  lines.push('coverage:');
  for (const item of plan.coverage) {
    lines.push(`  ${item.path} · ${item.coverage} · controls ${item.controls.join(',') || 'none'} · context ${item.contextDelivery} · ${safeHookInline(item.reason)}`);
  }
  return `${lines.join('\n')}\n`;
}

function activationLine(item: TaskHookActivationSummary): string {
  return `#${item.seq} ${item.status.padEnd(14)} ${safeHookInline(item.event)} · ${safeHookInline(item.activationId)}`
    + ` · ${item.coverage.path}/${item.coverage.coverage} · cohort ${item.cohortSize} (${item.requiredCount} required)`
    + `${item.resolution ? ' · resolution stop-task-only' : ''}`;
}

export function formatTaskHookActivationListHuman(list: TaskHookActivationList): string {
  const lines = [
    `HOOK ACTIVATIONS · task ${safeHookInline(list.taskId)} · ${list.order.toUpperCase()} · ${list.items.length} item${list.items.length === 1 ? '' : 's'}`,
    'Occurrence evidence is hash/count metadata only; it does not expose hook input or process output.',
  ];
  if (list.items.length === 0) lines.push('(no hook activations in this page)');
  for (const item of list.items) {
    lines.push(activationLine(item), `    subject ${safeHookInline(item.subjectId)} · ${shortHash(item.subjectSha256)} · ${safeHookInline(item.reason)}`);
  }
  if (list.previousSeq !== undefined) lines.push(`previous boundary ${list.previousSeq}`);
  if (list.nextSeq !== undefined) lines.push(`next boundary ${list.nextSeq}`);
  return `${lines.join('\n')}\n`;
}

export function formatTaskHookActivationDetailHuman(detail: TaskHookActivationDetail): string {
  const item = detail.activation;
  const lines = [
    `HOOK ACTIVATION ${safeHookInline(item.activationId)} · ${item.status}`,
    `task ${safeHookInline(detail.taskId)} · seq ${item.seq} · event ${safeHookInline(item.event)} · subject ${safeHookInline(item.subjectId)} (${shortHash(item.subjectSha256)})`,
    `coverage ${item.coverage.path}/${item.coverage.coverage} · controls ${item.coverage.controls.join(',') || 'none'} · context ${item.coverage.contextDelivery}`,
    `cohort ${item.cohortSize} · required ${item.requiredCount} · plan ${item.hookPlanDigest}`,
    `prepared ${iso(item.preparedAt)}${item.startedAt !== undefined ? ` · started ${iso(item.startedAt)}` : ''}${item.settledAt !== undefined ? ` · settled ${iso(item.settledAt)}` : ''}`,
    `reason ${safeHookInline(item.reason)}`,
  ];
  if (item.decision) {
    lines.push(
      `decision ${item.decision.outcome} · permission ${item.decision.permission} · required failure ${item.decision.requiredFailure ? 'yes' : 'no'}`,
      `  context ${item.decision.contextCount}/${item.decision.contextBytes} B · original ${shortHash(item.decision.originalInputSha256)} · effective ${shortHash(item.decision.effectiveInputSha256)}`,
      `  continuation ${item.decision.continuationSha256 ? `${item.decision.continuationBytes} B/${item.decision.continuationConsumed ? 'consumed' : 'not consumed'}` : 'none'} · ${safeHookInline(item.decision.reason)}`,
    );
  }
  if (item.resolution) lines.push('BLOCKED: no retry or waiver exists in V1; `task stop` is the only operator resolution.');
  if (detail.runs.length === 0) lines.push('(no run rows)');
  for (const run of detail.runs) {
    lines.push(
      `  run #${run.frozenOrder} ${safeHookInline(run.runId)} · ${run.status} · ${run.required ? 'required' : 'optional'} · ${run.trust}`,
      `    plugin ${run.pluginId} · hook ${safeHookInline(run.hookId)} · input ${run.inputBytes} B/${shortHash(run.inputSha256)}`
        + `${run.stdoutSha256 ? ` · stdout ${run.stdoutBytes} B/${shortHash(run.stdoutSha256)}` : ''}`
        + `${run.stderrSha256 ? ` · stderr ${run.stderrBytes} B/${shortHash(run.stderrSha256)}` : ''}`,
      `    action ${run.outputAction ?? 'none'} · ${safeHookInline(run.reason)}`,
    );
  }
  lines.push('Raw hook stdin/stdout/stderr and secret environment values are intentionally unavailable.');
  return `${lines.join('\n')}\n`;
}

export function formatHookLifecycleEventHuman(value: unknown): string[] {
  const parsed = parseHookLifecycleEvent(value);
  if (parsed.type === 'hook-activation') {
    return [
      `Hook activation ${parsed.phase} · ${safeHookInline(parsed.event)} · ${safeHookInline(parsed.activationId)}`,
      `coverage ${parsed.coveragePath}/${parsed.coverage} · cohort ${parsed.cohortSize} (${parsed.requiredCount} required)`
        + `${parsed.resolution ? ' · stop-task-only resolution' : ''}`,
      `subject ${safeHookInline(parsed.subjectId)} · ${shortHash(parsed.subjectSha256)} · ${safeHookInline(parsed.reason)}`,
    ];
  }
  if (parsed.type === 'hook-run') {
    return [
      `Hook run ${parsed.phase} · #${parsed.frozenOrder} ${safeHookInline(parsed.hookId)} · ${safeHookInline(parsed.runId)}`,
      `activation ${safeHookInline(parsed.activationId)} · ${parsed.required ? 'required' : 'optional'} · ${parsed.trust}`,
      `input ${parsed.inputBytes} B/${shortHash(parsed.inputSha256)}`
        + `${parsed.stdoutSha256 ? ` · stdout ${parsed.stdoutBytes} B/${shortHash(parsed.stdoutSha256)}` : ''}`
        + `${parsed.stderrSha256 ? ` · stderr ${parsed.stderrBytes} B/${shortHash(parsed.stderrSha256)}` : ''}`
        + ` · action ${parsed.outputAction ?? 'none'} · ${safeHookInline(parsed.reason)}`,
    ];
  }
  return [
    `Hook decision ${parsed.outcome} · ${safeHookInline(parsed.event)} · ${safeHookInline(parsed.activationId)}`,
    `permission ${parsed.permission} · context ${parsed.contextCount}/${parsed.contextBytes} B · continuation ${parsed.continuationSha256 ? `${parsed.continuationBytes} B/${parsed.continuationConsumed ? 'consumed' : 'not consumed'}` : 'none'}`,
    `subject ${safeHookInline(parsed.subjectId)} · original ${shortHash(parsed.originalInputSha256)} · effective ${shortHash(parsed.effectiveInputSha256)} · ${safeHookInline(parsed.reason)}`,
  ];
}
