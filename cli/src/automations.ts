import { plainTerminalText } from './terminal.js';
import type {
  AutomationCommandEnvelope,
  AutomationCommandIntent,
  AutomationCommandResult,
  AutomationConcurrencyPolicy,
  AutomationDefinition,
  AutomationDefinitionInput,
  AutomationEventEnvelope,
  AutomationEventPayload,
  AutomationFrozenDigests,
  AutomationListView,
  AutomationMisfirePolicy,
  AutomationNotificationListView,
  AutomationNotificationPolicy,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationOccurrenceListView,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationReferenceInput,
  AutomationRevisionView,
  AutomationSafetyProof,
  AutomationSchedule,
  AutomationScheduleInput,
  AutomationSchedulePreviewView,
  AutomationTarget,
  AutomationTargetInput,
  AutomationTaskProvenance,
  ExtensionSelection,
  Graph,
  McpSelection,
  PluginSelection,
  TaskReference,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_DATE_MS = 8_640_000_000_000_000;
const AUTOMATION_STATUSES = ['active', 'paused', 'completed', 'deleted'] as const;
const OCCURRENCE_STATUSES = [
  'queued', 'preparing', 'admitted', 'running', 'cancelling', 'succeeded', 'failed',
  'interrupted', 'needs_attention', 'skipped', 'cancelled',
] as const;
const DISPATCH_STATES = ['not_dispatched', 'in_flight', 'settled', 'uncertain'] as const;
const NOTIFY_STATUSES = ['success', 'failure', 'needs_attention', 'skipped'] as const;
const INTENT_TYPES = [
  'automation.create', 'automation.update', 'automation.pause', 'automation.resume',
  'automation.delete', 'automation.trigger', 'occurrence.cancel',
] as const;

export const AUTOMATION_COLOR = '#d69df2';
export const NOTIFICATION_COLOR = '#e7a84f';

export class AutomationProtocolError extends Error {
  constructor(message: string) {
    super(`invalid SpagheDAG Automation V1 response: ${message}`);
    this.name = 'AutomationProtocolError';
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AutomationProtocolError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const unsupported = Object.keys(value).find((key) => !keys.includes(key));
  if (unsupported) throw new AutomationProtocolError(`${label} contains unsupported field ${unsupported}`);
}

function text(
  value: unknown,
  label: string,
  options: { empty?: boolean; multiline?: boolean; max?: number } = {},
): string {
  if (typeof value !== 'string' || (!options.empty && value.length === 0)) {
    throw new AutomationProtocolError(`${label} must be ${options.empty ? 'a' : 'a non-empty'} string`);
  }
  const forbidden = options.multiline
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
    : /[\u0000-\u001f\u007f-\u009f]/u;
  if (forbidden.test(value)) throw new AutomationProtocolError(`${label} contains unsafe control characters`);
  if (options.max !== undefined && Array.from(value).length > options.max) {
    throw new AutomationProtocolError(`${label} exceeds ${options.max} characters`);
  }
  return value;
}

function optionalText(value: unknown, label: string, multiline = false): string | undefined {
  return value === undefined ? undefined : text(value, label, { empty: true, multiline });
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new AutomationProtocolError(`${label} must be boolean`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new AutomationProtocolError(`${label} must be a safe integer >= ${minimum}`);
  }
  return Number(value);
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DATE_MS) {
    throw new AutomationProtocolError(`${label} must be a non-negative epoch-millisecond number`);
  }
  return value;
}

function uuid(value: unknown, label: string): string {
  const result = text(value, label);
  if (!UUID_RE.test(result)) throw new AutomationProtocolError(`${label} must be a lowercase canonical UUID`);
  return result;
}

function sha(value: unknown, label: string): string {
  const result = text(value, label);
  if (!SHA_RE.test(result)) throw new AutomationProtocolError(`${label} must be lowercase SHA-256 hex`);
  return result;
}

function oneOf<const T extends readonly string[]>(value: unknown, allowed: T, label: string): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new AutomationProtocolError(`${label} must be one of ${allowed.join(', ')}`);
  }
  return value as T[number];
}

function array<T>(value: unknown, label: string, parser: (entry: unknown, label: string) => T): T[] {
  if (!Array.isArray(value)) throw new AutomationProtocolError(`${label} must be an array`);
  return value.map((entry, index) => parser(entry, `${label}[${index}]`));
}

function unique<T>(items: T[], label: string, key: (item: T) => string): T[] {
  const keys = items.map(key);
  if (new Set(keys).size !== keys.length) throw new AutomationProtocolError(`${label} contains duplicates`);
  return items;
}

function optionalTimestamp(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : timestamp(value, label);
}

function optionalInteger(value: unknown, label: string, minimum = 0): number | undefined {
  return value === undefined ? undefined : integer(value, label, minimum);
}

function parseTaskReference(value: unknown, label: string, outputTarget: boolean): AutomationReferenceInput {
  const source = object(value, label);
  const type = oneOf(source.type, ['project_file', 'project_folder', 'upload', 'git_diff', 'task_event'] as const, `${label}.type`);
  const common = ['id', 'type', 'label', 'capture'];
  const base = {
    id: uuid(source.id, `${label}.id`),
    ...(source.label !== undefined ? { label: text(source.label, `${label}.label`, { multiline: true }) } : {}),
  };
  let reference: TaskReference;
  if (type === 'project_file' || type === 'project_folder') {
    exact(source, [...common, 'projectId', 'path'], label);
    reference = {
      ...base, type,
      ...(source.projectId !== undefined ? { projectId: text(source.projectId, `${label}.projectId`) } : {}),
      path: text(source.path, `${label}.path`),
    };
  } else if (type === 'upload') {
    exact(source, [...common, 'uploadId'], label);
    reference = { ...base, type, uploadId: uuid(source.uploadId, `${label}.uploadId`) };
  } else if (type === 'git_diff') {
    exact(source, [...common, 'projectId', 'mode', 'paths'], label);
    reference = {
      ...base, type,
      ...(source.projectId !== undefined ? { projectId: text(source.projectId, `${label}.projectId`) } : {}),
      mode: oneOf(source.mode, ['working', 'staged', 'both'] as const, `${label}.mode`),
      ...(source.paths !== undefined ? {
        paths: unique(array(source.paths, `${label}.paths`, (entry, itemLabel) => text(entry, itemLabel)), `${label}.paths`, String),
      } : {}),
    };
  } else {
    exact(source, [...common, 'taskId', 'eventSeq'], label);
    reference = {
      ...base, type,
      taskId: uuid(source.taskId, `${label}.taskId`),
      ...(source.eventSeq !== undefined ? { eventSeq: integer(source.eventSeq, `${label}.eventSeq`, 1) } : {}),
    };
  }
  const expectedCapture = type === 'project_file' || type === 'project_folder' || type === 'git_diff'
    ? 'at_occurrence'
    : 'at_definition';
  if (source.capture !== expectedCapture) {
    throw new AutomationProtocolError(`${label}.capture must be ${expectedCapture} for ${type}`);
  }
  // outputTarget only documents why projectId may be host-filled. The wire
  // reference shape itself is identical and remains exact in both directions.
  void outputTarget;
  return { ...reference, capture: expectedCapture } as AutomationReferenceInput;
}

function parseExtensionSelection(value: unknown, label: string): ExtensionSelection {
  const source = object(value, label);
  exact(source, ['explicit', 'implicit', 'expectedCatalogDigest'], label);
  const explicit = unique(array(source.explicit, `${label}.explicit`, (entry, itemLabel) => {
    const item = object(entry, itemLabel);
    exact(item, ['extensionId', 'argsRaw'], itemLabel);
    return {
      extensionId: text(item.extensionId, `${itemLabel}.extensionId`),
      ...(item.argsRaw !== undefined
        ? { argsRaw: text(item.argsRaw, `${itemLabel}.argsRaw`, { empty: true, multiline: true }) }
        : {}),
    };
  }), `${label}.explicit`, (entry) => entry.extensionId);
  return {
    explicit,
    implicit: oneOf(source.implicit, ['allow', 'deny'] as const, `${label}.implicit`),
    ...(source.expectedCatalogDigest !== undefined
      ? { expectedCatalogDigest: sha(source.expectedCatalogDigest, `${label}.expectedCatalogDigest`) }
      : {}),
  };
}

function parseMcpSelection(value: unknown, label: string): McpSelection {
  const source = object(value, label);
  exact(source, ['mode', 'serverIds', 'expectedCatalogDigest'], label);
  const mode = oneOf(source.mode, ['enabled', 'explicit', 'none'] as const, `${label}.mode`);
  const serverIds = source.serverIds === undefined
    ? undefined
    : unique(array(source.serverIds, `${label}.serverIds`, (entry, itemLabel) => uuid(entry, itemLabel)), `${label}.serverIds`, String);
  const digest = source.expectedCatalogDigest === undefined
    ? undefined
    : sha(source.expectedCatalogDigest, `${label}.expectedCatalogDigest`);
  if (mode === 'explicit' && (!serverIds?.length || !digest)) {
    throw new AutomationProtocolError(`${label} explicit mode requires non-empty serverIds and expectedCatalogDigest`);
  }
  if (mode === 'enabled' && (serverIds !== undefined || !digest)) {
    throw new AutomationProtocolError(`${label} enabled mode requires only expectedCatalogDigest`);
  }
  if (mode === 'none' && (serverIds !== undefined || digest !== undefined)) {
    throw new AutomationProtocolError(`${label} none mode cannot carry IDs or a digest`);
  }
  return { mode, ...(serverIds ? { serverIds } : {}), ...(digest ? { expectedCatalogDigest: digest } : {}) };
}

function parsePluginSelection(value: unknown, label: string): PluginSelection {
  const source = object(value, label);
  exact(source, ['mode', 'pluginIds', 'expectedCatalogDigest'], label);
  const mode = oneOf(source.mode, ['enabled', 'explicit', 'none'] as const, `${label}.mode`);
  if (mode === 'none') {
    if (source.pluginIds !== undefined || source.expectedCatalogDigest !== undefined) {
      throw new AutomationProtocolError(`${label} none mode cannot carry IDs or a digest`);
    }
    return { mode };
  }
  const digest = sha(source.expectedCatalogDigest, `${label}.expectedCatalogDigest`);
  if (mode === 'enabled') {
    if (source.pluginIds !== undefined) throw new AutomationProtocolError(`${label} enabled mode cannot carry pluginIds`);
    return { mode, expectedCatalogDigest: digest };
  }
  const pluginIds = unique(
    array(source.pluginIds, `${label}.pluginIds`, (entry, itemLabel) => uuid(entry, itemLabel)),
    `${label}.pluginIds`, String,
  );
  if (!pluginIds.length) throw new AutomationProtocolError(`${label}.pluginIds must not be empty`);
  return { mode, pluginIds, expectedCatalogDigest: digest };
}

function parseGraph(value: unknown, label: string): Graph {
  const source = object(value, label);
  if (typeof source.id !== 'string' || typeof source.name !== 'string' || !Array.isArray(source.nodes) || !Array.isArray(source.edges)) {
    throw new AutomationProtocolError(`${label} must contain id, name, nodes, and edges`);
  }
  // Graph node configs are intentionally extensible. Preserve the full graph
  // after enforcing the stable outer contract rather than dropping new fields.
  return value as Graph;
}

export function parseAutomationScheduleInput(value: unknown, label = 'schedule'): AutomationScheduleInput {
  const source = object(value, label);
  if (source.kind === 'at') {
    exact(source, ['kind', 'at'], label);
    if (typeof source.at !== 'string' && (typeof source.at !== 'number' || !Number.isFinite(source.at))) {
      throw new AutomationProtocolError(`${label}.at must be an ISO string or epoch-millisecond number`);
    }
    if (typeof source.at === 'string' && !Number.isFinite(Date.parse(source.at))) {
      throw new AutomationProtocolError(`${label}.at must be a valid ISO date-time string`);
    }
    return { kind: 'at', at: source.at };
  }
  if (source.kind === 'cron') {
    exact(source, ['kind', 'expression', 'timezone', 'dialect', 'dstPolicy'], label);
    let dstPolicy: { gap: 'skip'; overlap: 'first' } | undefined;
    if (source.dstPolicy !== undefined) {
      const policy = object(source.dstPolicy, `${label}.dstPolicy`);
      exact(policy, ['gap', 'overlap'], `${label}.dstPolicy`);
      if (policy.gap !== 'skip' || policy.overlap !== 'first') {
        throw new AutomationProtocolError(`${label}.dstPolicy must be gap=skip, overlap=first`);
      }
      dstPolicy = { gap: 'skip', overlap: 'first' };
    }
    if (source.dialect !== undefined && source.dialect !== 'numeric-vixie-5') {
      throw new AutomationProtocolError(`${label}.dialect must be numeric-vixie-5`);
    }
    const expression = text(source.expression, `${label}.expression`, { max: 120 });
    const fields = expression.trim().split(/\s+/);
    if (fields.length !== 5 || fields.some((field) => !/^[0-9*,\-/]+$/.test(field))) {
      throw new AutomationProtocolError(`${label}.expression must be a numeric Vixie five-field cron expression`);
    }
    return {
      kind: 'cron',
      expression,
      timezone: text(source.timezone, `${label}.timezone`, { max: 128 }),
      ...(source.dialect !== undefined ? { dialect: 'numeric-vixie-5' } : {}),
      ...(dstPolicy ? { dstPolicy } : {}),
    };
  }
  throw new AutomationProtocolError(`${label}.kind must be at or cron`);
}

function parseSchedule(value: unknown, label: string): AutomationSchedule {
  const parsed = parseAutomationScheduleInput(value, label);
  if (parsed.kind === 'at') {
    if (typeof parsed.at !== 'number') throw new AutomationProtocolError(`${label}.at must be normalized epoch milliseconds`);
    return parsed as AutomationSchedule;
  }
  if (parsed.dialect !== 'numeric-vixie-5' || parsed.dstPolicy?.gap !== 'skip' || parsed.dstPolicy.overlap !== 'first') {
    throw new AutomationProtocolError(`${label} must carry normalized dialect and DST policy`);
  }
  return parsed as AutomationSchedule;
}

function parseMisfire(value: unknown, label: string): AutomationMisfirePolicy {
  const source = object(value, label);
  const mode = oneOf(source.mode, ['skip', 'fire_once', 'catch_up'] as const, `${label}.mode`);
  if (mode === 'skip') {
    exact(source, ['mode'], label);
    return { mode };
  }
  if (mode === 'fire_once') {
    exact(source, ['mode', 'graceMs'], label);
    return { mode, graceMs: integer(source.graceMs, `${label}.graceMs`, 1) };
  }
  exact(source, ['mode', 'graceMs', 'maxOccurrences'], label);
  return {
    mode,
    graceMs: integer(source.graceMs, `${label}.graceMs`, 1),
    maxOccurrences: integer(source.maxOccurrences, `${label}.maxOccurrences`, 1),
  };
}

function parseConcurrency(value: unknown, label: string): AutomationConcurrencyPolicy {
  const source = object(value, label);
  exact(source, ['maxActive', 'overlap', 'maxPending'], label);
  return {
    maxActive: integer(source.maxActive, `${label}.maxActive`, 1),
    overlap: oneOf(source.overlap, ['skip', 'queue', 'coalesce_latest'] as const, `${label}.overlap`),
    maxPending: integer(source.maxPending, `${label}.maxPending`, 1),
  };
}

function parseNotifications(value: unknown, label: string): AutomationNotificationPolicy {
  const source = object(value, label);
  exact(source, ['notifyOn'], label);
  return {
    notifyOn: unique(
      array(source.notifyOn, `${label}.notifyOn`, (entry, itemLabel) => oneOf(entry, NOTIFY_STATUSES, itemLabel)),
      `${label}.notifyOn`, String,
    ),
  };
}

function parseTarget(value: unknown, label: string, output: boolean): AutomationTargetInput | AutomationTarget {
  const source = object(value, label);
  const common = ['kind', 'prompt', 'references', 'extensions'];
  if (source.kind === 'fresh_task') {
    exact(source, [...common, 'projectId', 'graphId', 'graph', 'mcp', 'plugins', 'workspace'], label);
    const workspace = source.workspace === undefined ? undefined : (() => {
      const item = object(source.workspace, `${label}.workspace`);
      exact(item, ['mode'], `${label}.workspace`);
      return { mode: oneOf(item.mode, ['isolated_git_worktree', 'shared_read_only'] as const, `${label}.workspace.mode`) };
    })();
    if (output && !workspace) throw new AutomationProtocolError(`${label}.workspace is required in a resource`);
    const references = source.references === undefined ? undefined : unique(
      array(source.references, `${label}.references`, (entry, itemLabel) => parseTaskReference(entry, itemLabel, output)),
      `${label}.references`, (entry) => entry.id,
    );
    return {
      kind: 'fresh_task', projectId: text(source.projectId, `${label}.projectId`),
      prompt: text(source.prompt, `${label}.prompt`, { multiline: true, max: 100_000 }),
      ...(source.graphId !== undefined ? { graphId: text(source.graphId, `${label}.graphId`) } : {}),
      ...(source.graph !== undefined ? { graph: parseGraph(source.graph, `${label}.graph`) } : {}),
      ...(references ? { references } : {}),
      ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions, `${label}.extensions`) } : {}),
      ...(source.mcp !== undefined ? { mcp: parseMcpSelection(source.mcp, `${label}.mcp`) } : {}),
      ...(source.plugins !== undefined ? { plugins: parsePluginSelection(source.plugins, `${label}.plugins`) } : {}),
      ...(workspace ? { workspace } : {}),
    };
  }
  if (source.kind === 'existing_task') {
    exact(source, [...common, 'taskId', 'nodeId', ...(output ? ['projectId'] : [])], label);
    const references = source.references === undefined ? undefined : unique(
      array(source.references, `${label}.references`, (entry, itemLabel) => parseTaskReference(entry, itemLabel, output)),
      `${label}.references`, (entry) => entry.id,
    );
    return {
      kind: 'existing_task', taskId: uuid(source.taskId, `${label}.taskId`),
      nodeId: text(source.nodeId, `${label}.nodeId`),
      prompt: text(source.prompt, `${label}.prompt`, { multiline: true, max: 100_000 }),
      ...(references ? { references } : {}),
      ...(source.extensions !== undefined ? { extensions: parseExtensionSelection(source.extensions, `${label}.extensions`) } : {}),
      ...(output ? { projectId: text(source.projectId, `${label}.projectId`) } : {}),
    } as AutomationTargetInput | AutomationTarget;
  }
  throw new AutomationProtocolError(`${label}.kind must be fresh_task or existing_task`);
}

function parseDefinitionInput(value: unknown, label: string): AutomationDefinitionInput {
  const source = object(value, label);
  exact(source, ['name', 'schedule', 'target', 'misfirePolicy', 'concurrencyPolicy', 'unattendedPolicy', 'notifications'], label);
  return {
    name: text(source.name, `${label}.name`, { max: 200 }),
    schedule: parseAutomationScheduleInput(source.schedule, `${label}.schedule`),
    target: parseTarget(source.target, `${label}.target`, false) as AutomationTargetInput,
    ...(source.misfirePolicy !== undefined ? { misfirePolicy: parseMisfire(source.misfirePolicy, `${label}.misfirePolicy`) } : {}),
    ...(source.concurrencyPolicy !== undefined ? { concurrencyPolicy: parseConcurrency(source.concurrencyPolicy, `${label}.concurrencyPolicy`) } : {}),
    ...(source.unattendedPolicy !== undefined ? (() => {
      const policy = object(source.unattendedPolicy, `${label}.unattendedPolicy`);
      exact(policy, ['approvalPolicy', 'uncertainEffect'], `${label}.unattendedPolicy`);
      if (policy.approvalPolicy !== 'deny' || policy.uncertainEffect !== 'needs_attention') {
        throw new AutomationProtocolError(`${label}.unattendedPolicy overclaims Automation V1`);
      }
      return { unattendedPolicy: { approvalPolicy: 'deny' as const, uncertainEffect: 'needs_attention' as const } };
    })() : {}),
    ...(source.notifications !== undefined ? { notifications: parseNotifications(source.notifications, `${label}.notifications`) } : {}),
  };
}

export function validateAutomationDefinitionInput(value: unknown): AutomationDefinitionInput {
  return parseDefinitionInput(value, 'definition');
}

function parseDefinition(value: unknown, label: string): AutomationDefinition {
  const source = object(value, label);
  exact(source, ['name', 'schedule', 'target', 'misfirePolicy', 'concurrencyPolicy', 'unattendedPolicy', 'notifications'], label);
  const unattended = object(source.unattendedPolicy, `${label}.unattendedPolicy`);
  exact(unattended, ['approvalPolicy', 'uncertainEffect'], `${label}.unattendedPolicy`);
  if (unattended.approvalPolicy !== 'deny' || unattended.uncertainEffect !== 'needs_attention') {
    throw new AutomationProtocolError(`${label}.unattendedPolicy overclaims Automation V1`);
  }
  return {
    name: text(source.name, `${label}.name`, { max: 200 }),
    schedule: parseSchedule(source.schedule, `${label}.schedule`),
    target: parseTarget(source.target, `${label}.target`, true) as AutomationTarget,
    misfirePolicy: parseMisfire(source.misfirePolicy, `${label}.misfirePolicy`),
    concurrencyPolicy: parseConcurrency(source.concurrencyPolicy, `${label}.concurrencyPolicy`),
    unattendedPolicy: { approvalPolicy: 'deny', uncertainEffect: 'needs_attention' },
    notifications: parseNotifications(source.notifications, `${label}.notifications`),
  };
}

function frozen(value: unknown, label: string): AutomationFrozenDigests {
  const source = object(value, label);
  exact(source, [
    'templateDigest', 'projectBindingDigest', 'graphDigest', 'instructionDigest', 'extensionDigest',
    'mcpDigest', 'pluginDigest', 'staticReferenceDigest', 'mutableReferencePolicyDigest', 'effectFreeProofDigest',
  ], label);
  const result: AutomationFrozenDigests = {
    templateDigest: sha(source.templateDigest, `${label}.templateDigest`),
    staticReferenceDigest: sha(source.staticReferenceDigest, `${label}.staticReferenceDigest`),
    mutableReferencePolicyDigest: sha(source.mutableReferencePolicyDigest, `${label}.mutableReferencePolicyDigest`),
  };
  for (const key of [
    'projectBindingDigest', 'graphDigest', 'instructionDigest', 'extensionDigest', 'mcpDigest',
    'pluginDigest', 'effectFreeProofDigest',
  ] as const) {
    if (source[key] !== undefined) result[key] = sha(source[key], `${label}.${key}`);
  }
  return result;
}

function safetyProof(value: unknown, label: string): AutomationSafetyProof {
  const source = object(value, label);
  exact(source, ['verdict', 'policyVersion', 'graphDigest', 'forbiddenCapabilities', 'reasons'], label);
  if (source.verdict !== 'effect_free_read_only' || source.policyVersion !== 'automation-v1') {
    throw new AutomationProtocolError(`${label} overclaims the Automation V1 safety proof`);
  }
  return {
    verdict: 'effect_free_read_only', policyVersion: 'automation-v1',
    graphDigest: sha(source.graphDigest, `${label}.graphDigest`),
    forbiddenCapabilities: unique(array(
      source.forbiddenCapabilities,
      `${label}.forbiddenCapabilities`,
      (entry, itemLabel) => oneOf(entry, ['browser', 'mcp', 'terminal', 'write', 'approval', 'unknown_runtime'] as const, itemLabel),
    ), `${label}.forbiddenCapabilities`, String),
    reasons: array(source.reasons, `${label}.reasons`, (entry, itemLabel) => text(entry, itemLabel, { multiline: true })),
  };
}

export function parseAutomationRecord(value: unknown, expectedId?: string): AutomationRecord {
  const source = object(value, 'automation');
  exact(source, [
    'protocol', 'version', 'cursor', 'automationId', 'revision', 'definitionRevision', 'status',
    'definition', 'frozen', 'safetyProof', 'nextFireAt', 'nextFireDefinitionRevision', 'pausedAt',
    'pauseReason', 'createdByCommandId', 'createdAt', 'updatedAt', 'capabilities',
  ], 'automation');
  if (source.protocol !== 'spaghedag.automation' || source.version !== 1) {
    throw new AutomationProtocolError('automation protocol/version is unsupported');
  }
  const automationId = uuid(source.automationId, 'automation.automationId');
  if (expectedId && automationId !== expectedId) throw new AutomationProtocolError('automation ID differs from request');
  const capabilities = object(source.capabilities, 'automation.capabilities');
  exact(capabilities, [
    'executionHost', 'requiresServerRunning', 'providerNativeSchedule', 'unattendedWrite',
    'externalNotifications', 'approvalPolicy', 'sharedWritableWorkspace',
    'successSemantics',
  ], 'automation.capabilities');
  if (
    capabilities.executionHost !== 'local_host'
    || capabilities.requiresServerRunning !== true
    || capabilities.providerNativeSchedule !== false
    || capabilities.unattendedWrite !== 'unsupported'
    || capabilities.externalNotifications !== false
    || capabilities.approvalPolicy !== 'deny_only'
    || capabilities.sharedWritableWorkspace !== false
    || capabilities.successSemantics !== 'execution_completed_unverified'
  ) throw new AutomationProtocolError('automation.capabilities differs from Automation V1 truth');
  return {
    protocol: 'spaghedag.automation', version: 1,
    cursor: integer(source.cursor, 'automation.cursor'), automationId,
    revision: integer(source.revision, 'automation.revision'),
    definitionRevision: integer(source.definitionRevision, 'automation.definitionRevision', 1),
    status: oneOf(source.status, AUTOMATION_STATUSES, 'automation.status'),
    definition: parseDefinition(source.definition, 'automation.definition'),
    frozen: frozen(source.frozen, 'automation.frozen'),
    ...(source.safetyProof !== undefined ? { safetyProof: safetyProof(source.safetyProof, 'automation.safetyProof') } : {}),
    ...(source.nextFireAt !== undefined ? { nextFireAt: timestamp(source.nextFireAt, 'automation.nextFireAt') } : {}),
    ...(source.nextFireDefinitionRevision !== undefined
      ? { nextFireDefinitionRevision: integer(source.nextFireDefinitionRevision, 'automation.nextFireDefinitionRevision', 1) }
      : {}),
    ...(source.pausedAt !== undefined ? { pausedAt: timestamp(source.pausedAt, 'automation.pausedAt') } : {}),
    ...(source.pauseReason !== undefined
      ? { pauseReason: oneOf(source.pauseReason, ['operator', 'system_attention'] as const, 'automation.pauseReason') }
      : {}),
    createdByCommandId: uuid(source.createdByCommandId, 'automation.createdByCommandId'),
    createdAt: timestamp(source.createdAt, 'automation.createdAt'),
    updatedAt: timestamp(source.updatedAt, 'automation.updatedAt'),
    capabilities: {
      executionHost: 'local_host', requiresServerRunning: true, providerNativeSchedule: false,
      unattendedWrite: 'unsupported', externalNotifications: false, approvalPolicy: 'deny_only',
      sharedWritableWorkspace: false, successSemantics: 'execution_completed_unverified',
    },
  };
}

export function parseAutomationRevision(value: unknown, expectedId?: string, expectedRevision?: number): AutomationRevisionView {
  const source = object(value, 'automation revision');
  exact(source, [
    'protocol', 'version', 'automationId', 'definitionRevision', 'definition', 'frozen', 'safetyProof',
    'capturedAt', 'componentCounts', 'createdByCommandId', 'createdAt',
  ], 'automation revision');
  if (source.protocol !== 'spaghedag.automation-revision' || source.version !== 1) {
    throw new AutomationProtocolError('automation revision protocol/version is unsupported');
  }
  const automationId = uuid(source.automationId, 'automation revision.automationId');
  const definitionRevision = integer(source.definitionRevision, 'automation revision.definitionRevision', 1);
  if (expectedId && automationId !== expectedId) throw new AutomationProtocolError('automation revision ID differs from request');
  if (expectedRevision !== undefined && definitionRevision !== expectedRevision) {
    throw new AutomationProtocolError('definition revision differs from request');
  }
  const counts = object(source.componentCounts, 'automation revision.componentCounts');
  exact(counts, ['staticReferences', 'mutableReferences', 'extensions', 'mcpServers', 'plugins'], 'automation revision.componentCounts');
  return {
    protocol: 'spaghedag.automation-revision', version: 1, automationId, definitionRevision,
    definition: parseDefinition(source.definition, 'automation revision.definition'),
    frozen: frozen(source.frozen, 'automation revision.frozen'),
    ...(source.safetyProof !== undefined ? { safetyProof: safetyProof(source.safetyProof, 'automation revision.safetyProof') } : {}),
    capturedAt: timestamp(source.capturedAt, 'automation revision.capturedAt'),
    componentCounts: {
      staticReferences: integer(counts.staticReferences, 'automation revision.componentCounts.staticReferences'),
      mutableReferences: integer(counts.mutableReferences, 'automation revision.componentCounts.mutableReferences'),
      extensions: integer(counts.extensions, 'automation revision.componentCounts.extensions'),
      mcpServers: integer(counts.mcpServers, 'automation revision.componentCounts.mcpServers'),
      plugins: integer(counts.plugins, 'automation revision.componentCounts.plugins'),
    },
    createdByCommandId: uuid(source.createdByCommandId, 'automation revision.createdByCommandId'),
    createdAt: timestamp(source.createdAt, 'automation revision.createdAt'),
  };
}

export function parseAutomationOccurrence(value: unknown, expectedId?: string): AutomationOccurrenceRecord {
  const source = object(value, 'automation occurrence');
  exact(source, [
    'protocol', 'version', 'cursor', 'occurrenceId', 'automationId', 'definitionRevision', 'trigger',
    'targetKind', 'scheduledFor', 'scheduledUtc', 'status', 'dispatchState', 'templateDigest',
    'selectorDigest', 'taskSnapshotDigest', 'taskId', 'taskCommandId', 'queueItemId', 'turnId',
    'reason', 'recoveryState', 'coalescedCount', 'leaseOwner', 'leaseExpiresAt',
    'schedulerOwnerId', 'schedulerGeneration', 'createdAt',
    'capturedAt', 'dispatchedAt', 'updatedAt', 'startedAt', 'endedAt', 'outcome',
  ], 'automation occurrence');
  if (source.protocol !== 'spaghedag.automation-occurrence' || source.version !== 1) {
    throw new AutomationProtocolError('automation occurrence protocol/version is unsupported');
  }
  const occurrenceId = uuid(source.occurrenceId, 'automation occurrence.occurrenceId');
  if (expectedId && occurrenceId !== expectedId) throw new AutomationProtocolError('occurrence ID differs from request');
  return {
    protocol: 'spaghedag.automation-occurrence', version: 1,
    cursor: integer(source.cursor, 'automation occurrence.cursor'), occurrenceId,
    automationId: uuid(source.automationId, 'automation occurrence.automationId'),
    definitionRevision: integer(source.definitionRevision, 'automation occurrence.definitionRevision', 1),
    trigger: oneOf(source.trigger, ['scheduled', 'manual'] as const, 'automation occurrence.trigger'),
    targetKind: oneOf(source.targetKind, ['fresh_task', 'existing_task'] as const, 'automation occurrence.targetKind'),
    scheduledFor: timestamp(source.scheduledFor, 'automation occurrence.scheduledFor'),
    scheduledUtc: timestamp(source.scheduledUtc, 'automation occurrence.scheduledUtc'),
    status: oneOf(source.status, OCCURRENCE_STATUSES, 'automation occurrence.status'),
    dispatchState: oneOf(source.dispatchState, DISPATCH_STATES, 'automation occurrence.dispatchState'),
    templateDigest: sha(source.templateDigest, 'automation occurrence.templateDigest'),
    selectorDigest: sha(source.selectorDigest, 'automation occurrence.selectorDigest'),
    ...(source.taskSnapshotDigest !== undefined ? { taskSnapshotDigest: sha(source.taskSnapshotDigest, 'automation occurrence.taskSnapshotDigest') } : {}),
    ...(source.taskId !== undefined ? { taskId: uuid(source.taskId, 'automation occurrence.taskId') } : {}),
    ...(source.taskCommandId !== undefined ? { taskCommandId: uuid(source.taskCommandId, 'automation occurrence.taskCommandId') } : {}),
    ...(source.queueItemId !== undefined ? { queueItemId: uuid(source.queueItemId, 'automation occurrence.queueItemId') } : {}),
    ...(source.turnId !== undefined ? { turnId: uuid(source.turnId, 'automation occurrence.turnId') } : {}),
    ...(source.reason !== undefined ? { reason: text(source.reason, 'automation occurrence.reason', { empty: true, multiline: true }) } : {}),
    ...(source.recoveryState !== undefined ? {
      recoveryState: oneOf(source.recoveryState, ['none', 'unavailable', 'recoverable', 'needs_operator'] as const, 'automation occurrence.recoveryState'),
    } : {}),
    ...(source.coalescedCount !== undefined ? { coalescedCount: integer(source.coalescedCount, 'automation occurrence.coalescedCount') } : {}),
    ...(source.leaseOwner !== undefined ? { leaseOwner: text(source.leaseOwner, 'automation occurrence.leaseOwner') } : {}),
    ...(source.leaseExpiresAt !== undefined ? { leaseExpiresAt: timestamp(source.leaseExpiresAt, 'automation occurrence.leaseExpiresAt') } : {}),
    ...(source.schedulerOwnerId !== undefined ? { schedulerOwnerId: text(source.schedulerOwnerId, 'automation occurrence.schedulerOwnerId') } : {}),
    ...(source.schedulerGeneration !== undefined ? { schedulerGeneration: integer(source.schedulerGeneration, 'automation occurrence.schedulerGeneration') } : {}),
    createdAt: timestamp(source.createdAt, 'automation occurrence.createdAt'),
    ...(source.capturedAt !== undefined ? { capturedAt: timestamp(source.capturedAt, 'automation occurrence.capturedAt') } : {}),
    ...(source.dispatchedAt !== undefined ? { dispatchedAt: timestamp(source.dispatchedAt, 'automation occurrence.dispatchedAt') } : {}),
    updatedAt: timestamp(source.updatedAt, 'automation occurrence.updatedAt'),
    ...(source.startedAt !== undefined ? { startedAt: timestamp(source.startedAt, 'automation occurrence.startedAt') } : {}),
    ...(source.endedAt !== undefined ? { endedAt: timestamp(source.endedAt, 'automation occurrence.endedAt') } : {}),
    ...(source.outcome !== undefined ? (() => {
      const outcome = object(source.outcome, 'automation occurrence.outcome');
      exact(outcome, ['executionStatus', 'verificationStatus'], 'automation occurrence.outcome');
      return { outcome: {
        executionStatus: oneOf(outcome.executionStatus, ['completed', 'failed', 'interrupted', 'cancelled', 'skipped', 'needs_attention'] as const, 'automation occurrence.outcome.executionStatus'),
        verificationStatus: oneOf(outcome.verificationStatus, ['not_configured', 'unverified', 'verified', 'failed', 'unknown'] as const, 'automation occurrence.outcome.verificationStatus'),
      } };
    })() : {}),
  };
}

export function parseAutomationTaskProvenance(value: unknown, label = 'automation provenance'): AutomationTaskProvenance {
  const source = object(value, label);
  exact(source, [
    'automationId', 'definitionRevision', 'occurrenceId', 'trigger', 'scheduledFor', 'scheduledUtc',
    'capturedAt', 'dispatchedAt', 'targetKind', 'templateDigest', 'selectorDigest', 'taskSnapshotDigest',
  ], label);
  const scheduledFor = timestamp(source.scheduledFor, `${label}.scheduledFor`);
  const scheduledUtc = timestamp(source.scheduledUtc, `${label}.scheduledUtc`);
  if (scheduledFor !== scheduledUtc) throw new AutomationProtocolError(`${label}.scheduledUtc must equal scheduledFor in V1`);
  return {
    automationId: uuid(source.automationId, `${label}.automationId`),
    definitionRevision: integer(source.definitionRevision, `${label}.definitionRevision`, 1),
    occurrenceId: uuid(source.occurrenceId, `${label}.occurrenceId`),
    trigger: oneOf(source.trigger, ['scheduled', 'manual'] as const, `${label}.trigger`),
    scheduledFor, scheduledUtc,
    capturedAt: timestamp(source.capturedAt, `${label}.capturedAt`),
    ...(source.dispatchedAt !== undefined ? { dispatchedAt: timestamp(source.dispatchedAt, `${label}.dispatchedAt`) } : {}),
    targetKind: oneOf(source.targetKind, ['fresh_task', 'existing_task'] as const, `${label}.targetKind`),
    templateDigest: sha(source.templateDigest, `${label}.templateDigest`),
    selectorDigest: sha(source.selectorDigest, `${label}.selectorDigest`),
    taskSnapshotDigest: sha(source.taskSnapshotDigest, `${label}.taskSnapshotDigest`),
  };
}

export function parseAutomationList(value: unknown): AutomationListView {
  const source = object(value, 'automation list');
  exact(source, ['protocol', 'version', 'items', 'nextCursor', 'previousCursor', 'limits'], 'automation list');
  if (source.protocol !== 'spaghedag.automations' || source.version !== 1) {
    throw new AutomationProtocolError('automation list protocol/version is unsupported');
  }
  const limits = object(source.limits, 'automation list.limits');
  exact(limits, [
    'maxAutomations', 'maxPendingOccurrences', 'maxCatchUpOccurrences', 'maxManagedWorktrees',
    'occurrenceHistoryRetention', 'eventHistoryRetention',
  ], 'automation list.limits');
  if (limits.occurrenceHistoryRetention !== 'durable_unbounded_v1' || limits.eventHistoryRetention !== 'durable_unbounded_v1') {
    throw new AutomationProtocolError('automation history retention differs from V1');
  }
  return {
    protocol: 'spaghedag.automations', version: 1,
    items: unique(array(source.items, 'automation list.items', (entry) => parseAutomationRecord(entry)), 'automation list.items', (entry) => entry.automationId),
    ...(source.nextCursor !== undefined ? { nextCursor: integer(source.nextCursor, 'automation list.nextCursor') } : {}),
    ...(source.previousCursor !== undefined ? { previousCursor: integer(source.previousCursor, 'automation list.previousCursor') } : {}),
    limits: {
      maxAutomations: integer(limits.maxAutomations, 'automation list.limits.maxAutomations', 1),
      maxPendingOccurrences: integer(limits.maxPendingOccurrences, 'automation list.limits.maxPendingOccurrences', 1),
      maxCatchUpOccurrences: integer(limits.maxCatchUpOccurrences, 'automation list.limits.maxCatchUpOccurrences', 1),
      maxManagedWorktrees: integer(limits.maxManagedWorktrees, 'automation list.limits.maxManagedWorktrees', 1),
      occurrenceHistoryRetention: 'durable_unbounded_v1', eventHistoryRetention: 'durable_unbounded_v1',
    },
  };
}

export function parseAutomationOccurrenceList(value: unknown, expectedAutomationId?: string): AutomationOccurrenceListView {
  const source = object(value, 'automation occurrence list');
  exact(source, ['protocol', 'version', 'automationId', 'items', 'nextCursor', 'previousCursor'], 'automation occurrence list');
  if (source.protocol !== 'spaghedag.automation-occurrences' || source.version !== 1) {
    throw new AutomationProtocolError('automation occurrence list protocol/version is unsupported');
  }
  const automationId = uuid(source.automationId, 'automation occurrence list.automationId');
  if (expectedAutomationId && automationId !== expectedAutomationId) {
    throw new AutomationProtocolError('occurrence history automation ID differs from request');
  }
  const items = unique(array(source.items, 'automation occurrence list.items', (entry) => parseAutomationOccurrence(entry)), 'automation occurrence list.items', (entry) => entry.occurrenceId);
  if (items.some((item) => item.automationId !== automationId)) {
    throw new AutomationProtocolError('occurrence history contains another automation');
  }
  return {
    protocol: 'spaghedag.automation-occurrences', version: 1, automationId, items,
    ...(source.nextCursor !== undefined ? { nextCursor: integer(source.nextCursor, 'automation occurrence list.nextCursor') } : {}),
    ...(source.previousCursor !== undefined ? { previousCursor: integer(source.previousCursor, 'automation occurrence list.previousCursor') } : {}),
  };
}

function parseAppliedResult(value: unknown, label: string): NonNullable<AutomationCommandResult['result']> {
  const source = object(value, label);
  const type = oneOf(source.type, ['automation.created', 'automation.updated', 'automation.state_changed', 'automation.triggered', 'occurrence.cancelled'] as const, `${label}.type`);
  if (type === 'automation.created' || type === 'automation.updated') {
    exact(source, ['type', 'automationId', 'definitionRevision', 'templateDigest'], label);
    return { type, automationId: uuid(source.automationId, `${label}.automationId`), definitionRevision: integer(source.definitionRevision, `${label}.definitionRevision`, 1), templateDigest: sha(source.templateDigest, `${label}.templateDigest`) };
  }
  if (type === 'automation.state_changed') {
    exact(source, ['type', 'automationId', 'status'], label);
    return { type, automationId: uuid(source.automationId, `${label}.automationId`), status: oneOf(source.status, AUTOMATION_STATUSES, `${label}.status`) };
  }
  if (type === 'automation.triggered') {
    exact(source, ['type', 'automationId', 'occurrenceId', 'status'], label);
    return { type, automationId: uuid(source.automationId, `${label}.automationId`), occurrenceId: uuid(source.occurrenceId, `${label}.occurrenceId`), status: oneOf(source.status, OCCURRENCE_STATUSES, `${label}.status`) };
  }
  exact(source, ['type', 'automationId', 'occurrenceId', 'status', 'noOp', 'interruptPending'], label);
  return {
    type, automationId: uuid(source.automationId, `${label}.automationId`),
    occurrenceId: uuid(source.occurrenceId, `${label}.occurrenceId`),
    status: oneOf(source.status, OCCURRENCE_STATUSES, `${label}.status`),
    noOp: bool(source.noOp, `${label}.noOp`), interruptPending: bool(source.interruptPending, `${label}.interruptPending`),
  };
}

export function parseAutomationCommandResult(value: unknown): AutomationCommandResult {
  const source = object(value, 'automation command result');
  exact(source, [
    'protocol', 'version', 'commandId', 'automationId', 'intentType', 'status', 'replayed',
    'revisionBefore', 'revisionAfter', 'result', 'error',
  ], 'automation command result');
  if (source.protocol !== 'spaghedag.automation-command-results' || source.version !== 1) {
    throw new AutomationProtocolError('automation command result protocol/version is unsupported');
  }
  const error = source.error === undefined ? undefined : (() => {
    const item = object(source.error, 'automation command result.error');
    exact(item, ['code', 'message'], 'automation command result.error');
    return { code: text(item.code, 'automation command result.error.code'), message: text(item.message, 'automation command result.error.message', { multiline: true }) };
  })();
  const result = source.result === undefined ? undefined : parseAppliedResult(source.result, 'automation command result.result');
  const automationId = uuid(source.automationId, 'automation command result.automationId');
  if (result && result.automationId !== automationId) throw new AutomationProtocolError('command result resource ID mismatch');
  return {
    protocol: 'spaghedag.automation-command-results', version: 1,
    commandId: uuid(source.commandId, 'automation command result.commandId'), automationId,
    intentType: oneOf(source.intentType, INTENT_TYPES, 'automation command result.intentType'),
    status: oneOf(source.status, ['pending', 'applied', 'rejected'] as const, 'automation command result.status'),
    replayed: bool(source.replayed, 'automation command result.replayed'),
    ...(source.revisionBefore !== undefined ? { revisionBefore: integer(source.revisionBefore, 'automation command result.revisionBefore') } : {}),
    ...(source.revisionAfter !== undefined ? { revisionAfter: integer(source.revisionAfter, 'automation command result.revisionAfter') } : {}),
    ...(result ? { result } : {}), ...(error ? { error } : {}),
  };
}

function parseEventPayload(value: unknown, label: string): AutomationEventPayload {
  const source = object(value, label);
  if (source.type === 'automation-state') {
    exact(source, ['type', 'action', 'status', 'definitionRevision', 'nextFireAt', 'reason', 'commandId', 'ts'], label);
    return {
      type: 'automation-state',
      action: oneOf(source.action, ['created', 'updated', 'paused', 'resumed', 'completed', 'deleted', 'system-paused'] as const, `${label}.action`),
      status: oneOf(source.status, AUTOMATION_STATUSES, `${label}.status`),
      definitionRevision: integer(source.definitionRevision, `${label}.definitionRevision`, 1),
      ...(source.nextFireAt !== undefined ? { nextFireAt: timestamp(source.nextFireAt, `${label}.nextFireAt`) } : {}),
      ...(source.reason !== undefined ? { reason: text(source.reason, `${label}.reason`, { empty: true, multiline: true }) } : {}),
      ...(source.commandId !== undefined ? { commandId: uuid(source.commandId, `${label}.commandId`) } : {}),
      ts: timestamp(source.ts, `${label}.ts`),
    };
  }
  if (source.type === 'occurrence-state') {
    exact(source, ['type', 'occurrenceId', 'definitionRevision', 'trigger', 'scheduledFor', 'status', 'taskId', 'queueItemId', 'turnId', 'reason', 'ts'], label);
    return {
      type: 'occurrence-state', occurrenceId: uuid(source.occurrenceId, `${label}.occurrenceId`),
      definitionRevision: integer(source.definitionRevision, `${label}.definitionRevision`, 1),
      trigger: oneOf(source.trigger, ['scheduled', 'manual'] as const, `${label}.trigger`),
      scheduledFor: timestamp(source.scheduledFor, `${label}.scheduledFor`),
      status: oneOf(source.status, OCCURRENCE_STATUSES, `${label}.status`),
      ...(source.taskId !== undefined ? { taskId: uuid(source.taskId, `${label}.taskId`) } : {}),
      ...(source.queueItemId !== undefined ? { queueItemId: uuid(source.queueItemId, `${label}.queueItemId`) } : {}),
      ...(source.turnId !== undefined ? { turnId: uuid(source.turnId, `${label}.turnId`) } : {}),
      ...(source.reason !== undefined ? { reason: text(source.reason, `${label}.reason`, { empty: true, multiline: true }) } : {}),
      ts: timestamp(source.ts, `${label}.ts`),
    };
  }
  if (source.type === 'automation-misfire') {
    exact(source, ['type', 'policy', 'missedFrom', 'missedThrough', 'missedCount', 'materializedCount', 'ts'], label);
    return {
      type: 'automation-misfire', policy: oneOf(source.policy, ['skip', 'fire_once', 'catch_up'] as const, `${label}.policy`),
      missedFrom: timestamp(source.missedFrom, `${label}.missedFrom`),
      missedThrough: timestamp(source.missedThrough, `${label}.missedThrough`),
      missedCount: integer(source.missedCount, `${label}.missedCount`, 1),
      materializedCount: integer(source.materializedCount, `${label}.materializedCount`),
      ts: timestamp(source.ts, `${label}.ts`),
    };
  }
  throw new AutomationProtocolError(`${label}.type is unsupported`);
}

export function parseAutomationEvent(value: unknown): AutomationEventEnvelope {
  const source = object(value, 'automation event');
  exact(source, [
    'protocol', 'version', 'cursor', 'seq', 'eventId', 'automationId', 'occurrenceId',
    'timestamp', 'type', 'payload', 'notification', 'schema',
  ], 'automation event');
  if (source.protocol !== 'spaghedag.automation-events' || source.version !== 1) {
    throw new AutomationProtocolError('automation event protocol/version is unsupported');
  }
  const payload = parseEventPayload(source.payload, 'automation event.payload');
  const type = oneOf(source.type, ['automation-state', 'occurrence-state', 'automation-misfire'] as const, 'automation event.type');
  if (payload.type !== type) throw new AutomationProtocolError('automation event type/payload mismatch');
  const occurrenceId = source.occurrenceId === undefined ? undefined : uuid(source.occurrenceId, 'automation event.occurrenceId');
  if (payload.type === 'occurrence-state' && (occurrenceId === undefined || occurrenceId !== payload.occurrenceId)) {
    throw new AutomationProtocolError('occurrence event envelope/payload identity mismatch');
  }
  const schema = `spaghedag.automation-events/${type}@1` as const;
  if (source.schema !== schema) throw new AutomationProtocolError('automation event schema discriminator mismatch');
  const iso = text(source.timestamp, 'automation event.timestamp');
  if (!Number.isFinite(Date.parse(iso))) throw new AutomationProtocolError('automation event.timestamp must be ISO 8601');
  return {
    protocol: 'spaghedag.automation-events', version: 1,
    cursor: integer(source.cursor, 'automation event.cursor'), seq: integer(source.seq, 'automation event.seq', 1),
    eventId: uuid(source.eventId, 'automation event.eventId'), automationId: uuid(source.automationId, 'automation event.automationId'),
    ...(occurrenceId ? { occurrenceId } : {}), timestamp: iso, type, payload,
    notification: bool(source.notification, 'automation event.notification'), schema,
  };
}

export function parseAutomationNotificationList(value: unknown, expectedActor?: string): AutomationNotificationListView {
  const source = object(value, 'automation notifications');
  exact(source, ['protocol', 'version', 'actor', 'readThroughCursor', 'items', 'nextCursor', 'previousCursor'], 'automation notifications');
  if (source.protocol !== 'spaghedag.automation-notifications' || source.version !== 1) {
    throw new AutomationProtocolError('notification list protocol/version is unsupported');
  }
  const actor = text(source.actor, 'automation notifications.actor');
  if (expectedActor && actor !== expectedActor) throw new AutomationProtocolError('notification actor differs from request');
  const items = unique(array(source.items, 'automation notifications.items', (entry) => parseAutomationEvent(entry)), 'automation notifications.items', (entry) => entry.eventId);
  if (items.some((event) => !event.notification)) throw new AutomationProtocolError('notification list contains a non-notification event');
  return {
    protocol: 'spaghedag.automation-notifications', version: 1, actor,
    readThroughCursor: integer(source.readThroughCursor, 'automation notifications.readThroughCursor'), items,
    ...(source.nextCursor !== undefined ? { nextCursor: integer(source.nextCursor, 'automation notifications.nextCursor') } : {}),
    ...(source.previousCursor !== undefined ? { previousCursor: integer(source.previousCursor, 'automation notifications.previousCursor') } : {}),
  };
}

export function parseAutomationNotificationReadResult(value: unknown): AutomationNotificationReadResult {
  const source = object(value, 'automation notification read result');
  exact(source, ['protocol', 'version', 'commandId', 'actor', 'previousCursor', 'throughCursor', 'replayed'], 'automation notification read result');
  if (source.protocol !== 'spaghedag.automation-notification-results' || source.version !== 1) {
    throw new AutomationProtocolError('notification read result protocol/version is unsupported');
  }
  const previousCursor = integer(source.previousCursor, 'automation notification read result.previousCursor');
  const throughCursor = integer(source.throughCursor, 'automation notification read result.throughCursor');
  if (throughCursor < previousCursor) throw new AutomationProtocolError('notification cursor moved backwards');
  return {
    protocol: 'spaghedag.automation-notification-results', version: 1,
    commandId: uuid(source.commandId, 'automation notification read result.commandId'),
    actor: text(source.actor, 'automation notification read result.actor'),
    previousCursor, throughCursor, replayed: bool(source.replayed, 'automation notification read result.replayed'),
  };
}

export function validateAutomationCursorOrder(
  cursors: number[],
  direction: 'ascending' | 'descending',
  label: string,
): void {
  for (let index = 1; index < cursors.length; index += 1) {
    const previous = cursors[index - 1]!;
    const current = cursors[index]!;
    if ((direction === 'ascending' && current <= previous)
      || (direction === 'descending' && current >= previous)) {
      throw new AutomationProtocolError(`${label} must be strictly ${direction} by cursor`);
    }
  }
}

export function parseAutomationSchedulePreview(value: unknown): AutomationSchedulePreviewView {
  const source = object(value, 'automation schedule preview');
  exact(source, ['protocol', 'version', 'schedule', 'after', 'occurrences'], 'automation schedule preview');
  if (source.protocol !== 'spaghedag.automation-schedule-preview' || source.version !== 1) {
    throw new AutomationProtocolError('schedule preview protocol/version is unsupported');
  }
  const occurrences = array(source.occurrences, 'automation schedule preview.occurrences', (entry, label) => {
    const item = object(entry, label);
    exact(item, ['scheduledFor', 'localDateTime', 'timezone', 'utcOffsetMinutes'], label);
    const offset = Number(item.utcOffsetMinutes);
    if (!Number.isInteger(offset) || offset < -1_440 || offset > 1_440) {
      throw new AutomationProtocolError(`${label}.utcOffsetMinutes is invalid`);
    }
    return {
      scheduledFor: timestamp(item.scheduledFor, `${label}.scheduledFor`),
      localDateTime: text(item.localDateTime, `${label}.localDateTime`),
      timezone: text(item.timezone, `${label}.timezone`), utcOffsetMinutes: offset,
    };
  });
  return {
    protocol: 'spaghedag.automation-schedule-preview', version: 1,
    schedule: parseSchedule(source.schedule, 'automation schedule preview.schedule'),
    after: timestamp(source.after, 'automation schedule preview.after'), occurrences,
  };
}

export function validateAutomationCommandEnvelope(value: AutomationCommandEnvelope): void {
  const source = object(value, 'automation command');
  exact(source, ['protocol', 'version', 'commandId', 'automationId', 'expectedRevision', 'actor', 'intent'], 'automation command');
  if (source.protocol !== 'spaghedag.automation-commands' || source.version !== 1) {
    throw new AutomationProtocolError('automation command protocol/version is unsupported');
  }
  uuid(source.commandId, 'automation command.commandId');
  uuid(source.automationId, 'automation command.automationId');
  integer(source.expectedRevision, 'automation command.expectedRevision');
  text(source.actor, 'automation command.actor', { max: 200 });
  const intent = object(source.intent, 'automation command.intent');
  const type = oneOf(intent.type, INTENT_TYPES, 'automation command.intent.type');
  if (type === 'automation.create' || type === 'automation.update') {
    exact(intent, ['type', 'definition'], 'automation command.intent');
    parseDefinitionInput(intent.definition, 'automation command.intent.definition');
  } else if (type === 'occurrence.cancel') {
    exact(intent, ['type', 'occurrenceId'], 'automation command.intent');
    uuid(intent.occurrenceId, 'automation command.intent.occurrenceId');
  } else {
    exact(intent, ['type'], 'automation command.intent');
  }
}

export function validateAutomationNotificationReadCommand(value: AutomationNotificationReadCommand): void {
  const source = object(value, 'notification read command');
  exact(source, ['protocol', 'version', 'commandId', 'actor', 'throughCursor'], 'notification read command');
  if (source.protocol !== 'spaghedag.automation-notification-commands' || source.version !== 1) {
    throw new AutomationProtocolError('notification read command protocol/version is unsupported');
  }
  uuid(source.commandId, 'notification read command.commandId');
  text(source.actor, 'notification read command.actor', { max: 200 });
  integer(source.throughCursor, 'notification read command.throughCursor');
}

function safe(value: string): string {
  return plainTerminalText(value).replace(/\s+/g, ' ').trim();
}

function when(value: number | undefined): string {
  return value === undefined ? '—' : `${new Date(value).toISOString()} (${value})`;
}

function scheduleLabel(schedule: AutomationSchedule): string {
  return schedule.kind === 'at'
    ? `once at ${when(schedule.at)}`
    : `cron ${safe(schedule.expression)} · ${safe(schedule.timezone)} · numeric Vixie 5-field · DST gap skip / overlap first`;
}

function targetLabel(target: AutomationTarget): string {
  if (target.kind === 'existing_task') {
    return `existing task ${target.taskId} · node ${safe(target.nodeId)} · project ${safe(target.projectId)}`;
  }
  return `fresh task · project ${safe(target.projectId)} · ${target.workspace.mode}`;
}

export function formatAutomationRecordHuman(record: AutomationRecord): string {
  const lines = [
    `${safe(record.definition.name)} · ${record.automationId}`,
    `status ${record.status} · revision ${record.revision} · definition ${record.definitionRevision} · cursor ${record.cursor}`,
    `schedule ${scheduleLabel(record.definition.schedule)}`,
    `next fire ${when(record.nextFireAt)}${record.nextFireDefinitionRevision ? ` · definition ${record.nextFireDefinitionRevision}` : ''}`,
    `target ${targetLabel(record.definition.target)}`,
    `concurrency active ${record.definition.concurrencyPolicy.maxActive} · overlap ${record.definition.concurrencyPolicy.overlap} · pending ${record.definition.concurrencyPolicy.maxPending}`,
    `misfire ${record.definition.misfirePolicy.mode}${record.definition.misfirePolicy.mode === 'skip' ? '' : ` · grace ${record.definition.misfirePolicy.graceMs}ms`}`,
    `notifications local inbox only · ${record.definition.notifications.notifyOn.join(', ') || 'none'}`,
    'host local_host · server must be running · provider-native scheduling no · external delivery no',
    'approvals deny-only · unattended writes unsupported · shared writable workspace unsupported',
    'success means execution completed; result correctness remains unverified',
    `template ${record.frozen.templateDigest}`,
    `static refs ${record.frozen.staticReferenceDigest} · mutable policy ${record.frozen.mutableReferencePolicyDigest}`,
  ];
  if (record.safetyProof) {
    lines.push(`read-only proof ${record.safetyProof.verdict} · ${record.safetyProof.graphDigest}`);
  } else {
    lines.push('read-only proof absent · this does not establish effect-free execution');
  }
  if (record.pauseReason) lines.push(`pause ${record.pauseReason} · ${when(record.pausedAt)}`);
  return `${lines.join('\n')}\n`;
}

export function formatAutomationListHuman(view: AutomationListView): string {
  const lines = [
    `Automations · ${view.items.length}`,
    'local-host scheduler · server must remain running · no external notifications · unattended writes unsupported',
    `isolated-worktree capacity ${view.limits.maxManagedWorktrees} · fresh-task default shared read-only`,
  ];
  for (const item of view.items) {
    lines.push(`${item.status.padEnd(9)} ${safe(item.definition.name)} · ${item.automationId} · next ${when(item.nextFireAt)}`);
  }
  if (view.previousCursor !== undefined) lines.push(`older window before cursor ${view.previousCursor}`);
  if (view.nextCursor !== undefined) lines.push(`newer/catch-up window after cursor ${view.nextCursor}`);
  return `${lines.join('\n')}\n`;
}

export function formatAutomationRevisionHuman(view: AutomationRevisionView): string {
  return [
    `Automation revision · ${view.automationId} · definition ${view.definitionRevision}`,
    `captured ${when(view.capturedAt)} · created ${when(view.createdAt)} · command ${view.createdByCommandId}`,
    `schedule ${scheduleLabel(view.definition.schedule)}`,
    `target ${targetLabel(view.definition.target)}`,
    `components static refs ${view.componentCounts.staticReferences} · mutable refs ${view.componentCounts.mutableReferences} · extensions ${view.componentCounts.extensions} · MCP ${view.componentCounts.mcpServers} · plugins ${view.componentCounts.plugins}`,
    `template ${view.frozen.templateDigest}`,
    view.safetyProof
      ? `read-only proof ${view.safetyProof.verdict} · forbidden found ${view.safetyProof.forbiddenCapabilities.join(', ') || 'none'}`
      : 'read-only proof absent · no effect-free claim',
  ].join('\n') + '\n';
}

export function formatAutomationOccurrenceHuman(item: AutomationOccurrenceRecord): string {
  const coordinates = [
    item.taskId ? `task ${item.taskId}` : undefined,
    item.taskCommandId ? `task-command ${item.taskCommandId}` : undefined,
    item.queueItemId ? `queue ${item.queueItemId}` : undefined,
    item.turnId ? `turn ${item.turnId}` : undefined,
  ].filter(Boolean).join(' · ');
  return [
    `Occurrence · ${item.occurrenceId} · automation ${item.automationId}`,
    `status ${item.status} · dispatch ${item.dispatchState} · recovery ${item.recoveryState ?? 'unknown'}`,
    item.outcome
      ? `outcome execution ${item.outcome.executionStatus} · verification ${item.outcome.verificationStatus}`
      : 'outcome not terminal or not yet recorded; no verification inference',
    `trigger ${item.trigger} · target ${item.targetKind} · definition ${item.definitionRevision}`,
    `slot ${when(item.scheduledFor)} · UTC identity ${item.scheduledUtc}`,
    coordinates || 'task provenance not yet assigned',
    `template ${item.templateDigest} · selector ${item.selectorDigest}`,
    item.taskSnapshotDigest ? `task snapshot ${item.taskSnapshotDigest}` : 'task snapshot not yet captured',
    item.schedulerOwnerId
      ? `scheduler owner ${safe(item.schedulerOwnerId)} · generation ${item.schedulerGeneration ?? 'unknown'} · lease ${when(item.leaseExpiresAt)}`
      : 'scheduler ownership not currently assigned',
    item.reason ? `reason ${safe(item.reason)}` : 'reason —',
    `created ${when(item.createdAt)} · captured ${when(item.capturedAt)} · dispatched ${when(item.dispatchedAt)} · ended ${when(item.endedAt)}`,
  ].join('\n') + '\n';
}

export function formatAutomationOccurrencesHuman(view: AutomationOccurrenceListView): string {
  const lines = [`Occurrence history · automation ${view.automationId} · ${view.items.length}`];
  for (const item of view.items) {
    const ownership = item.turnId ? `turn ${item.turnId}` : item.taskId ? `task ${item.taskId}` : 'not dispatched';
    lines.push(`${item.status.padEnd(15)} ${new Date(item.scheduledFor).toISOString()} · ${item.occurrenceId} · ${ownership}`);
  }
  if (view.previousCursor !== undefined) lines.push(`older window before cursor ${view.previousCursor}`);
  if (view.nextCursor !== undefined) lines.push(`newer/catch-up window after cursor ${view.nextCursor}`);
  return `${lines.join('\n')}\n`;
}

export function formatAutomationSchedulePreviewHuman(view: AutomationSchedulePreviewView): string {
  const lines = [
    `Schedule preview · after ${when(view.after)}`,
    scheduleLabel(view.schedule),
  ];
  for (const item of view.occurrences) {
    const sign = item.utcOffsetMinutes >= 0 ? '+' : '-';
    const absolute = Math.abs(item.utcOffsetMinutes);
    const offset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
    lines.push(`${new Date(item.scheduledFor).toISOString()} · ${safe(item.localDateTime)} ${safe(item.timezone)} UTC${offset}`);
  }
  lines.push('authoritative policy: nonexistent local time skips; repeated local time uses first occurrence');
  return `${lines.join('\n')}\n`;
}

export function formatAutomationEventHuman(event: AutomationEventEnvelope): string {
  const payload = event.payload;
  if (payload.type === 'occurrence-state') {
    const ownership = [payload.taskId ? `task ${payload.taskId}` : '', payload.queueItemId ? `queue ${payload.queueItemId}` : '', payload.turnId ? `turn ${payload.turnId}` : ''].filter(Boolean).join(' · ');
    return `[${event.cursor}/${event.seq}] occurrence ${payload.status} · ${payload.occurrenceId}${ownership ? ` · ${ownership}` : ''}${payload.reason ? ` · ${safe(payload.reason)}` : ''}`;
  }
  if (payload.type === 'automation-state') {
    return `[${event.cursor}/${event.seq}] automation ${payload.action} · ${payload.status} · definition ${payload.definitionRevision}${payload.reason ? ` · ${safe(payload.reason)}` : ''}`;
  }
  return `[${event.cursor}/${event.seq}] misfire ${payload.policy} · missed ${payload.missedCount} · materialized ${payload.materializedCount}`;
}

export function formatAutomationNotificationsHuman(view: AutomationNotificationListView): string {
  const lines = [
    `Automation inbox · actor ${safe(view.actor)} · ${view.items.length} · read through ${view.readThroughCursor}`,
    'local durable inbox only · no external delivery claim',
  ];
  for (const event of view.items) lines.push(formatAutomationEventHuman(event));
  if (view.previousCursor !== undefined) lines.push(`older window before cursor ${view.previousCursor}`);
  if (view.nextCursor !== undefined) lines.push(`newer/catch-up window after cursor ${view.nextCursor}`);
  return `${lines.join('\n')}\n`;
}

export function automationIntentEqual(left: AutomationCommandIntent, right: AutomationCommandIntent): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (typeof value !== 'object' || value === null) return value;
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
  };
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}
