import type {
  AgentProfileCapabilities,
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileDefinitionInput,
  AgentProfileDetailResource,
  AgentProfileDiagnostic,
  AgentProfileModelPolicy,
  AgentProfileNodeBinding,
  AgentProfileReference,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandIntent,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionRecord,
  AgentProfileRevisionResource,
  AgentProfileSource,
  Graph,
  ProviderId,
  TaskAgentProfileCatalogView,
  Usage,
  WsEvent,
} from './types.js';

const PROFILE_RE = /^agent_[0-9a-f]{64}$/;
const REVISION_RE = /^apr_[0-9a-f]{64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTENSION_RE = /^ext_[0-9a-f]{64}$/;
const PLUGIN_REVISION_RE = /^plugrev_[0-9a-f]{64}$/;
const SINGLE_LINE_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const MULTILINE_UNSAFE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const MAX_DATE_MS = 8_640_000_000_000_000;
const PROVIDERS = ['claude', 'codex', 'kimi', 'kimi-api', 'glm'] as const;
const FORMATS = ['spaghedag', 'codex', 'claude', 'kimi', 'zcode'] as const;
const MAX_REGISTRY_PROFILES = 1000;

export const AGENT_PROFILE_COLOR = '#4fc3d7';

export class AgentProfileProtocolError extends Error {
  constructor(message: string) {
    super(`invalid SpagheDAG Agent Profile v1 response: ${message}`);
    this.name = 'AgentProfileProtocolError';
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentProfileProtocolError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown) throw new AgentProfileProtocolError(`${label} contains unsupported field ${unknown}`);
}

function text(value: unknown, label: string, options: {
  empty?: boolean;
  multiline?: boolean;
  maxBytes?: number;
} = {}): string {
  if (typeof value !== 'string' || (!options.empty && value.length === 0)) {
    throw new AgentProfileProtocolError(`${label} must be ${options.empty ? 'a' : 'a non-empty'} string`);
  }
  if ((options.multiline ? MULTILINE_UNSAFE_RE : SINGLE_LINE_UNSAFE_RE).test(value)) {
    throw new AgentProfileProtocolError(`${label} contains unsafe control or bidi characters`);
  }
  if (options.maxBytes !== undefined && Buffer.byteLength(value, 'utf8') > options.maxBytes) {
    throw new AgentProfileProtocolError(`${label} exceeds ${options.maxBytes} UTF-8 bytes`);
  }
  return value;
}

function optionalText(value: unknown, label: string, options: { multiline?: boolean } = {}): string | undefined {
  return value === undefined ? undefined : text(value, label, { empty: true, ...options });
}

function pattern(value: unknown, re: RegExp, label: string): string {
  if (typeof value !== 'string' || !re.test(value)) {
    throw new AgentProfileProtocolError(`${label} has an invalid stable identifier`);
  }
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new AgentProfileProtocolError(`${label} must be boolean`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new AgentProfileProtocolError(`${label} must be a safe integer >= ${minimum}`);
  }
  return Number(value);
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DATE_MS) {
    throw new AgentProfileProtocolError(`${label} must be a non-negative epoch-millisecond number`);
  }
  return value;
}

function oneOf<const T extends readonly string[]>(value: unknown, values: T, label: string): T[number] {
  if (typeof value !== 'string' || !values.includes(value)) {
    throw new AgentProfileProtocolError(`${label} must be one of ${values.join(', ')}`);
  }
  return value as T[number];
}

function uniqueTextArray(value: unknown, label: string, options: {
  max?: number;
  pattern?: RegExp;
  sorted?: boolean;
} = {}): string[] {
  if (!Array.isArray(value) || (options.max !== undefined && value.length > options.max)) {
    throw new AgentProfileProtocolError(`${label} must be an array${options.max === undefined ? '' : ` of at most ${options.max} items`}`);
  }
  const result = value.map((item, index) => options.pattern
    ? pattern(item, options.pattern, `${label}[${index}]`)
    : text(item, `${label}[${index}]`, { empty: true }));
  if (new Set(result).size !== result.length) throw new AgentProfileProtocolError(`${label} contains duplicates`);
  if (options.sorted && result.some((item, index) => index > 0 && result[index - 1]!.localeCompare(item) >= 0)) {
    throw new AgentProfileProtocolError(`${label} must be strictly sorted`);
  }
  return result;
}

function optionalTimestamp(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : timestamp(value, label);
}

function modelPolicy(value: unknown, label: string): AgentProfileModelPolicy {
  const source = object(value, label);
  if (source.mode === 'inherit') {
    exact(source, ['mode'], label);
    return { mode: 'inherit' };
  }
  exact(source, ['mode', 'provider', 'model', 'effort'], label);
  if (source.mode !== 'exact') throw new AgentProfileProtocolError(`${label}.mode must be inherit or exact`);
  const provider = oneOf(source.provider, PROVIDERS, `${label}.provider`) as ProviderId;
  const model = text(source.model, `${label}.model`, { maxBytes: 256 });
  const effort = optionalText(source.effort, `${label}.effort`);
  if (effort !== undefined && Buffer.byteLength(effort, 'utf8') > 64) {
    throw new AgentProfileProtocolError(`${label}.effort exceeds 64 UTF-8 bytes`);
  }
  return { mode: 'exact', provider, model, ...(effort !== undefined ? { effort } : {}) };
}

/** Strictly validate and canonically normalize one operator-authored definition. */
export function parseAgentProfileDefinition(value: unknown): AgentProfileDefinitionInput {
  const source = object(value, 'agent profile definition');
  exact(source, [
    'name', 'description', 'instructions', 'modelPolicy',
    'requiredExtensionIds', 'requiredMcpServerIds',
  ], 'agent profile definition');
  const name = text(source.name, 'agent profile name', { maxBytes: 128 }).trim();
  const description = text(source.description, 'agent profile description', { maxBytes: 4096 }).trim();
  const instructions = text(source.instructions, 'agent profile instructions', {
    multiline: true, maxBytes: 131072,
  });
  if (!name || !description || !instructions.trim()) {
    throw new AgentProfileProtocolError('agent profile name, description, and instructions cannot be blank');
  }
  return {
    name,
    description,
    instructions,
    modelPolicy: modelPolicy(source.modelPolicy, 'agent profile modelPolicy'),
    requiredExtensionIds: uniqueTextArray(source.requiredExtensionIds, 'requiredExtensionIds', {
      max: 64, pattern: EXTENSION_RE,
    }).sort(),
    requiredMcpServerIds: uniqueTextArray(source.requiredMcpServerIds, 'requiredMcpServerIds', {
      max: 32, pattern: UUID_RE,
    }).map((id) => id.toLowerCase()).sort(),
  };
}

function source(value: unknown, label: string): AgentProfileSource {
  const item = object(value, label);
  if (item.type === 'native') {
    exact(item, ['type', 'scope', 'projectId'], label);
    const scope = oneOf(item.scope, ['user', 'project'] as const, `${label}.scope`);
    const projectId = optionalText(item.projectId, `${label}.projectId`);
    if ((scope === 'project') !== (projectId !== undefined)) {
      throw new AgentProfileProtocolError(`${label} project scope and projectId must appear together`);
    }
    return { type: 'native', scope, ...(projectId !== undefined ? { projectId } : {}) };
  }
  exact(item, ['type', 'pluginId', 'pluginRevisionId', 'componentId', 'format', 'displayPath'], label);
  if (item.type !== 'plugin') throw new AgentProfileProtocolError(`${label}.type must be native or plugin`);
  return {
    type: 'plugin',
    pluginId: pattern(item.pluginId, UUID_RE, `${label}.pluginId`).toLowerCase(),
    pluginRevisionId: pattern(item.pluginRevisionId, PLUGIN_REVISION_RE, `${label}.pluginRevisionId`),
    componentId: text(item.componentId, `${label}.componentId`),
    format: oneOf(item.format, FORMATS, `${label}.format`),
    displayPath: text(item.displayPath, `${label}.displayPath`),
  };
}

function diagnostic(value: unknown, label: string): AgentProfileDiagnostic {
  const item = object(value, label);
  exact(item, ['code', 'severity', 'message', 'field'], label);
  return {
    code: text(item.code, `${label}.code`),
    severity: oneOf(item.severity, ['warning', 'error'] as const, `${label}.severity`),
    message: text(item.message, `${label}.message`, { empty: true }),
    ...(item.field !== undefined ? { field: text(item.field, `${label}.field`) } : {}),
  };
}

export function parseAgentProfileRevision(value: unknown, label = 'agent profile revision'): AgentProfileRevisionRecord {
  const item = object(value, label);
  exact(item, [
    'profileId', 'revisionId', 'definitionDigest', 'parserVersion', 'definition', 'source',
    'translatedFields', 'untranslatedFields', 'diagnostics', 'availability',
    'unavailableReason', 'createdByCommandId', 'createdAt',
  ], label);
  const profileId = pattern(item.profileId, PROFILE_RE, `${label}.profileId`);
  const revisionId = pattern(item.revisionId, REVISION_RE, `${label}.revisionId`);
  const definitionDigest = pattern(item.definitionDigest, SHA_RE, `${label}.definitionDigest`);
  if (item.parserVersion !== 'spaghedag.agent-profile/1') {
    throw new AgentProfileProtocolError(`${label}.parserVersion is unsupported`);
  }
  const parsedSource = source(item.source, `${label}.source`);
  const diagnostics = Array.isArray(item.diagnostics)
    ? item.diagnostics.map((entry, index) => diagnostic(entry, `${label}.diagnostics[${index}]`))
    : (() => { throw new AgentProfileProtocolError(`${label}.diagnostics must be an array`); })();
  if (diagnostics.length > 64) throw new AgentProfileProtocolError(`${label}.diagnostics exceeds 64 items`);
  const availability = oneOf(item.availability, ['available', 'unavailable'] as const, `${label}.availability`);
  const unavailableReason = optionalText(item.unavailableReason, `${label}.unavailableReason`);
  if ((availability === 'unavailable') !== (unavailableReason !== undefined)) {
    throw new AgentProfileProtocolError(`${label} availability and unavailableReason disagree`);
  }
  const createdByCommandId = item.createdByCommandId === undefined
    ? undefined
    : pattern(item.createdByCommandId, UUID_RE, `${label}.createdByCommandId`).toLowerCase();
  return {
    profileId,
    revisionId,
    definitionDigest,
    parserVersion: 'spaghedag.agent-profile/1',
    definition: parseAgentProfileDefinition(item.definition),
    source: parsedSource,
    translatedFields: uniqueTextArray(item.translatedFields, `${label}.translatedFields`, { max: 64 }),
    untranslatedFields: uniqueTextArray(item.untranslatedFields, `${label}.untranslatedFields`, { max: 64 }),
    diagnostics,
    availability,
    ...(unavailableReason !== undefined ? { unavailableReason } : {}),
    ...(createdByCommandId !== undefined ? { createdByCommandId } : {}),
    createdAt: timestamp(item.createdAt, `${label}.createdAt`),
  };
}

function limits(value: unknown, label: string) {
  const item = object(value, label);
  const keys = [
    'maxRegistryProfiles', 'maxSelectedProfiles', 'maxNameBytes', 'maxDescriptionBytes',
    'maxInstructionBytes', 'maxTotalInstructionBytes', 'maxRequiredExtensions',
    'maxRequiredMcpServers', 'maxUntranslatedFields', 'maxDiagnostics',
  ] as const;
  exact(item, keys, label);
  const result = Object.fromEntries(keys.map((key) => [key, integer(item[key], `${label}.${key}`, 1)]));
  return result as unknown as AgentProfileCatalog['limits'];
}

function capabilities(value: unknown, label: string): AgentProfileCapabilities {
  const item = object(value, label);
  exact(item, [
    'execution', 'mountedNodeTypes', 'contextIsolation', 'resultHandoff', 'promptDelivery',
    'modelSelection', 'toolAuthority', 'automation', 'childTasks', 'background', 'nesting',
    'hotReload',
  ], label);
  if (
    item.execution !== 'graph_mounted_model_review_v1'
    || !Array.isArray(item.mountedNodeTypes)
    || item.mountedNodeTypes.length !== 2
    || item.mountedNodeTypes[0] !== 'model'
    || item.mountedNodeTypes[1] !== 'review'
    || item.contextIsolation !== 'existing_node_session'
    || item.resultHandoff !== 'typed_graph_edge'
    || item.promptDelivery !== 'ordered_prompt_prefix_v1'
    || item.modelSelection !== 'inherit_or_adapter_confirmed_exact'
    || item.toolAuthority !== 'requirements_only_no_expansion'
    || item.automation !== 'unsupported'
    || item.childTasks !== false
    || item.background !== false
    || item.nesting !== false
    || item.hotReload !== false
  ) throw new AgentProfileProtocolError(`${label} overclaims or changes Agent Profile V1 capabilities`);
  return item as unknown as AgentProfileCapabilities;
}

function catalogEntry(value: unknown, label: string): AgentProfileCatalogEntry {
  const item = object(value, label);
  exact(item, [
    'profileId', 'scope', 'projectId', 'currentRevisionId', 'enabled', 'mutable', 'sourceType',
    'revision', 'createdAt', 'updatedAt', 'deletedAt',
  ], label);
  const profileId = pattern(item.profileId, PROFILE_RE, `${label}.profileId`);
  const parsedRevision = parseAgentProfileRevision(item.revision, `${label}.revision`);
  const currentRevisionId = pattern(item.currentRevisionId, REVISION_RE, `${label}.currentRevisionId`);
  if (parsedRevision.profileId !== profileId || parsedRevision.revisionId !== currentRevisionId) {
    throw new AgentProfileProtocolError(`${label} current revision identity is inconsistent`);
  }
  const parsedScope = oneOf(item.scope, ['user', 'project'] as const, `${label}.scope`);
  const projectId = optionalText(item.projectId, `${label}.projectId`);
  if ((parsedScope === 'project') !== (projectId !== undefined)) {
    throw new AgentProfileProtocolError(`${label} project scope and projectId must appear together`);
  }
  const sourceType = oneOf(item.sourceType, ['native', 'plugin'] as const, `${label}.sourceType`);
  if (sourceType !== parsedRevision.source.type) throw new AgentProfileProtocolError(`${label}.sourceType disagrees with revision source`);
  if (sourceType === 'native') {
    const nativeSource = parsedRevision.source;
    if (nativeSource.type !== 'native'
      || nativeSource.scope !== parsedScope
      || nativeSource.projectId !== projectId) {
      throw new AgentProfileProtocolError(`${label} native scope disagrees with revision source`);
    }
  }
  const mutable = bool(item.mutable, `${label}.mutable`);
  if (mutable !== (sourceType === 'native')) throw new AgentProfileProtocolError(`${label}.mutable disagrees with source ownership`);
  return {
    profileId,
    scope: parsedScope,
    ...(projectId !== undefined ? { projectId } : {}),
    currentRevisionId,
    enabled: bool(item.enabled, `${label}.enabled`),
    mutable,
    sourceType,
    revision: parsedRevision,
    createdAt: timestamp(item.createdAt, `${label}.createdAt`),
    updatedAt: timestamp(item.updatedAt, `${label}.updatedAt`),
    ...(item.deletedAt !== undefined ? { deletedAt: timestamp(item.deletedAt, `${label}.deletedAt`) } : {}),
  };
}

export function parseAgentProfileCatalog(
  value: unknown,
  expectedProjectId: string | null = null,
): AgentProfileCatalog {
  const item = object(value, 'agent profile catalog');
  exact(item, [
    'protocol', 'version', 'frozen', 'projectId', 'revision', 'pluginCatalogDigest', 'capturedAt',
    'digest', 'entries', 'enabledProfileIds', 'capabilities', 'limits',
  ], 'agent profile catalog');
  if (item.protocol !== 'spaghedag.agent-profiles' || item.version !== 1 || item.frozen !== false) {
    throw new AgentProfileProtocolError('catalog protocol/version/frozen marker is invalid');
  }
  if (!Array.isArray(item.entries)) throw new AgentProfileProtocolError('catalog.entries must be an array');
  const parsedLimits = limits(item.limits, 'catalog.limits');
  if (item.entries.length > parsedLimits.maxRegistryProfiles) {
    throw new AgentProfileProtocolError('catalog.entries exceeds the advertised registry limit');
  }
  const entries = item.entries.map((entry, index) => catalogEntry(entry, `catalog.entries[${index}]`));
  if (new Set(entries.map((entry) => entry.profileId)).size !== entries.length) {
    throw new AgentProfileProtocolError('catalog.entries contains duplicate profile IDs');
  }
  const enabledProfileIds = uniqueTextArray(item.enabledProfileIds, 'catalog.enabledProfileIds', {
    max: parsedLimits.maxRegistryProfiles, pattern: PROFILE_RE, sorted: true,
  });
  const expected = entries.filter((entry) => entry.enabled
    && entry.deletedAt === undefined
    && entry.revision.availability === 'available').map((entry) => entry.profileId).sort();
  if (JSON.stringify(enabledProfileIds) !== JSON.stringify(expected)) {
    throw new AgentProfileProtocolError('catalog.enabledProfileIds does not exactly match enabled entries');
  }
  const projectId = optionalText(item.projectId, 'catalog.projectId');
  if ((projectId ?? null) !== expectedProjectId) {
    throw new AgentProfileProtocolError('catalog does not match the exact requested project scope');
  }
  if (entries.some((entry) => entry.scope === 'project' && entry.projectId !== projectId)) {
    throw new AgentProfileProtocolError('catalog contains a project profile outside its exact project scope');
  }
  if (projectId === undefined && entries.some((entry) => entry.scope === 'project')) {
    throw new AgentProfileProtocolError('user-only catalog cannot contain project-scoped profiles');
  }
  return {
    protocol: 'spaghedag.agent-profiles', version: 1, frozen: false,
    ...(projectId !== undefined ? { projectId } : {}),
    revision: integer(item.revision, 'catalog.revision'),
    pluginCatalogDigest: pattern(item.pluginCatalogDigest, SHA_RE, 'catalog.pluginCatalogDigest'),
    capturedAt: timestamp(item.capturedAt, 'catalog.capturedAt'),
    digest: pattern(item.digest, SHA_RE, 'catalog.digest'),
    entries,
    enabledProfileIds,
    capabilities: capabilities(item.capabilities, 'catalog.capabilities'),
    limits: parsedLimits,
  };
}

export function parseAgentProfileDetail(value: unknown, expectedProfileId?: string): AgentProfileDetailResource {
  const item = object(value, 'agent profile detail');
  exact(item, ['protocol', 'version', 'catalogDigest', 'installed', 'entry', 'revisions'], 'agent profile detail');
  if (item.protocol !== 'spaghedag.agent-profile' || item.version !== 1) {
    throw new AgentProfileProtocolError('detail protocol/version is invalid');
  }
  if (!Array.isArray(item.revisions)) throw new AgentProfileProtocolError('detail.revisions must be an array');
  if (item.revisions.length > MAX_REGISTRY_PROFILES) {
    throw new AgentProfileProtocolError(`detail.revisions exceeds the V1 limit of ${MAX_REGISTRY_PROFILES}`);
  }
  const revisions = item.revisions.map((entry, index) => parseAgentProfileRevision(entry, `detail.revisions[${index}]`));
  if (revisions.length === 0) throw new AgentProfileProtocolError('detail.revisions must retain at least one immutable revision');
  if (new Set(revisions.map((entry) => entry.revisionId)).size !== revisions.length) {
    throw new AgentProfileProtocolError('detail.revisions contains duplicate revision IDs');
  }
  const installed = bool(item.installed, 'detail.installed');
  const entry = item.entry === undefined ? undefined : catalogEntry(item.entry, 'detail.entry');
  if (installed !== (entry !== undefined)) throw new AgentProfileProtocolError('detail installed marker and entry disagree');
  const profileIds = new Set(revisions.map((revision) => revision.profileId));
  if (profileIds.size > 1 || (entry && profileIds.size > 0 && !profileIds.has(entry.profileId))) {
    throw new AgentProfileProtocolError('detail revisions do not belong to one profile');
  }
  if (expectedProfileId !== undefined
    && (entry?.profileId !== undefined ? entry.profileId !== expectedProfileId : !profileIds.has(expectedProfileId))) {
    throw new AgentProfileProtocolError('detail does not match the exact requested profile identity');
  }
  if (entry && !revisions.some((revision) => revision.revisionId === entry.currentRevisionId
    && revision.definitionDigest === entry.revision.definitionDigest)) {
    throw new AgentProfileProtocolError('detail revisions omit the installed current revision');
  }
  return {
    protocol: 'spaghedag.agent-profile', version: 1,
    catalogDigest: pattern(item.catalogDigest, SHA_RE, 'detail.catalogDigest'),
    installed,
    ...(entry ? { entry } : {}),
    revisions,
  };
}

export function parseAgentProfileRevisionResource(value: unknown): AgentProfileRevisionResource {
  const item = object(value, 'agent profile revision resource');
  exact(item, ['protocol', 'version', 'catalogDigest', 'installed', 'current', 'revision'], 'agent profile revision resource');
  if (item.protocol !== 'spaghedag.agent-profile-revision' || item.version !== 1) {
    throw new AgentProfileProtocolError('revision resource protocol/version is invalid');
  }
  const installed = bool(item.installed, 'revision resource installed');
  const current = bool(item.current, 'revision resource current');
  if (current && !installed) throw new AgentProfileProtocolError('deleted profile revision cannot be current');
  return {
    protocol: 'spaghedag.agent-profile-revision', version: 1,
    catalogDigest: pattern(item.catalogDigest, SHA_RE, 'revision resource catalogDigest'),
    installed,
    current,
    revision: parseAgentProfileRevision(item.revision, 'revision resource revision'),
  };
}

function profileReference(value: unknown, label: string): AgentProfileReference {
  const item = object(value, label);
  exact(item, ['profileId', 'revisionId', 'definitionDigest'], label);
  return {
    profileId: pattern(item.profileId, PROFILE_RE, `${label}.profileId`),
    revisionId: pattern(item.revisionId, REVISION_RE, `${label}.revisionId`),
    definitionDigest: pattern(item.definitionDigest, SHA_RE, `${label}.definitionDigest`),
  };
}

function binding(value: unknown, label: string): AgentProfileNodeBinding {
  const item = object(value, label);
  exact(item, [
    'nodeId', 'profile', 'bindingDigest', 'instructionSha256', 'instructionBytes',
    'promptDelivery', 'modelPolicy', 'requiredExtensionIds', 'requiredMcpServerIds',
    'requirementEnforcement', 'contextMode',
  ], label);
  if (item.promptDelivery !== 'ordered_prompt_prefix_v1'
    || item.requirementEnforcement !== 'verified_subset'
    || item.contextMode !== 'node_session') {
    throw new AgentProfileProtocolError(`${label} contains unsupported delivery or authority semantics`);
  }
  return {
    nodeId: text(item.nodeId, `${label}.nodeId`),
    profile: profileReference(item.profile, `${label}.profile`),
    bindingDigest: pattern(item.bindingDigest, SHA_RE, `${label}.bindingDigest`),
    instructionSha256: pattern(item.instructionSha256, SHA_RE, `${label}.instructionSha256`),
    instructionBytes: integer(item.instructionBytes, `${label}.instructionBytes`, 1),
    promptDelivery: 'ordered_prompt_prefix_v1',
    modelPolicy: modelPolicy(item.modelPolicy, `${label}.modelPolicy`),
    requiredExtensionIds: uniqueTextArray(item.requiredExtensionIds, `${label}.requiredExtensionIds`, { max: 64, pattern: EXTENSION_RE }),
    requiredMcpServerIds: uniqueTextArray(item.requiredMcpServerIds, `${label}.requiredMcpServerIds`, { max: 32, pattern: UUID_RE }),
    requirementEnforcement: 'verified_subset',
    contextMode: 'node_session',
  };
}

export function parseTaskAgentProfileCatalog(value: unknown, expectedTaskId?: string): TaskAgentProfileCatalogView {
  const item = object(value, 'task agent profile catalog');
  const baseKeys = ['protocol', 'version', 'frozen', 'taskId', 'capturedAt', 'digest', 'profiles', 'bindings', 'capabilities', 'limits'];
  exact(item, item.frozen === true ? [...baseKeys, 'sourceCatalogDigest'] : [...baseKeys, 'reason'], 'task agent profile catalog');
  if (item.protocol !== 'spaghedag.task-agent-profiles' || item.version !== 1 || typeof item.frozen !== 'boolean') {
    throw new AgentProfileProtocolError('task catalog protocol/version/frozen marker is invalid');
  }
  const taskId = text(item.taskId, 'task catalog.taskId');
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) {
    throw new AgentProfileProtocolError('server returned an Agent Profile snapshot for a different task');
  }
  if (!Array.isArray(item.profiles) || !Array.isArray(item.bindings)) {
    throw new AgentProfileProtocolError('task catalog profiles and bindings must be arrays');
  }
  const parsedLimits = limits(item.limits, 'task catalog.limits');
  if (item.profiles.length > parsedLimits.maxSelectedProfiles
    || item.bindings.length > parsedLimits.maxSelectedProfiles) {
    throw new AgentProfileProtocolError('task catalog profile or binding list exceeds the advertised selection limit');
  }
  const profiles = item.profiles.map((entry, index) => parseAgentProfileRevision(entry, `task catalog.profiles[${index}]`));
  const bindings = item.bindings.map((entry, index) => binding(entry, `task catalog.bindings[${index}]`));
  if (new Set(profiles.map((entry) => `${entry.profileId}\0${entry.revisionId}`)).size !== profiles.length) {
    throw new AgentProfileProtocolError('task catalog contains duplicate immutable profile revisions');
  }
  if (new Set(bindings.map((entry) => entry.nodeId)).size !== bindings.length) {
    throw new AgentProfileProtocolError('task catalog contains duplicate node bindings');
  }
  const frozenProfileKeys = new Set(profiles.map((entry) => `${entry.profileId}:${entry.revisionId}:${entry.definitionDigest}`));
  if (bindings.some((entry) => !frozenProfileKeys.has(`${entry.profile.profileId}:${entry.profile.revisionId}:${entry.profile.definitionDigest}`))) {
    throw new AgentProfileProtocolError('task binding references a profile revision absent from the frozen snapshot');
  }
  for (const item of bindings) {
    const profile = profiles.find((candidate) => candidate.profileId === item.profile.profileId
      && candidate.revisionId === item.profile.revisionId
      && candidate.definitionDigest === item.profile.definitionDigest)!;
    if (JSON.stringify(item.modelPolicy) !== JSON.stringify(profile.definition.modelPolicy)
      || JSON.stringify(item.requiredExtensionIds) !== JSON.stringify(profile.definition.requiredExtensionIds)
      || JSON.stringify(item.requiredMcpServerIds) !== JSON.stringify(profile.definition.requiredMcpServerIds)) {
      throw new AgentProfileProtocolError('task binding policy or requirements disagree with its frozen profile revision');
    }
  }
  const common = {
    protocol: 'spaghedag.task-agent-profiles' as const,
    version: 1 as const,
    taskId,
    capturedAt: timestamp(item.capturedAt, 'task catalog.capturedAt'),
    digest: pattern(item.digest, SHA_RE, 'task catalog.digest'),
    capabilities: capabilities(item.capabilities, 'task catalog.capabilities'),
    limits: parsedLimits,
  };
  if (item.frozen) {
    return {
      ...common, frozen: true,
      sourceCatalogDigest: pattern(item.sourceCatalogDigest, SHA_RE, 'task catalog.sourceCatalogDigest'),
      profiles, bindings,
    };
  }
  if (item.reason !== 'legacy_snapshot_unavailable' || profiles.length || bindings.length) {
    throw new AgentProfileProtocolError('legacy task catalog must be unavailable and empty');
  }
  return { ...common, frozen: false, profiles: [], bindings: [], reason: 'legacy_snapshot_unavailable' };
}

function intent(value: unknown, label: string): AgentProfileRegistryCommandIntent {
  const item = object(value, label);
  if (item.type === 'agent-profile.create') {
    exact(item, ['type', 'scope', 'projectId', 'enabled', 'definition'], label);
    const scope = oneOf(item.scope, ['user', 'project'] as const, `${label}.scope`);
    const projectId = optionalText(item.projectId, `${label}.projectId`);
    if ((scope === 'project') !== (projectId !== undefined)) {
      throw new AgentProfileProtocolError(`${label} project scope and projectId must appear together`);
    }
    return { type: item.type, scope, ...(projectId ? { projectId } : {}), enabled: bool(item.enabled, `${label}.enabled`), definition: parseAgentProfileDefinition(item.definition) };
  }
  if (item.type === 'agent-profile.update') {
    exact(item, ['type', 'profileId', 'expectedProfileRevisionId', 'definition'], label);
    return {
      type: item.type,
      profileId: pattern(item.profileId, PROFILE_RE, `${label}.profileId`),
      expectedProfileRevisionId: pattern(item.expectedProfileRevisionId, REVISION_RE, `${label}.expectedProfileRevisionId`),
      definition: parseAgentProfileDefinition(item.definition),
    };
  }
  if (item.type === 'agent-profile.set-enabled') {
    exact(item, ['type', 'profileId', 'expectedProfileRevisionId', 'enabled'], label);
    return {
      type: item.type,
      profileId: pattern(item.profileId, PROFILE_RE, `${label}.profileId`),
      expectedProfileRevisionId: pattern(item.expectedProfileRevisionId, REVISION_RE, `${label}.expectedProfileRevisionId`),
      enabled: bool(item.enabled, `${label}.enabled`),
    };
  }
  exact(item, ['type', 'profileId', 'expectedProfileRevisionId'], label);
  if (item.type !== 'agent-profile.delete') throw new AgentProfileProtocolError(`${label}.type is unsupported`);
  return {
    type: item.type,
    profileId: pattern(item.profileId, PROFILE_RE, `${label}.profileId`),
    expectedProfileRevisionId: pattern(item.expectedProfileRevisionId, REVISION_RE, `${label}.expectedProfileRevisionId`),
  };
}

export function validateAgentProfileRegistryEnvelope(value: unknown): AgentProfileRegistryCommandEnvelope {
  const item = object(value, 'agent profile command');
  exact(item, ['protocol', 'version', 'commandId', 'expectedRevision', 'actor', 'intent'], 'agent profile command');
  if (item.protocol !== 'spaghedag.agent-profile-commands' || item.version !== 1) {
    throw new AgentProfileProtocolError('command protocol/version is invalid');
  }
  const actor = text(item.actor, 'command.actor', { maxBytes: 256 });
  return {
    protocol: 'spaghedag.agent-profile-commands', version: 1,
    commandId: pattern(item.commandId, UUID_RE, 'command.commandId').toLowerCase(),
    expectedRevision: integer(item.expectedRevision, 'command.expectedRevision'),
    actor,
    intent: intent(item.intent, 'command.intent'),
  };
}

export function parseAgentProfileRegistryCommandResult(value: unknown): AgentProfileRegistryCommandResult {
  const item = object(value, 'agent profile command result');
  exact(item, [
    'protocol', 'version', 'commandId', 'intentType', 'status', 'replayed', 'revisionBefore',
    'revisionAfter', 'result', 'error',
  ], 'agent profile command result');
  if (item.protocol !== 'spaghedag.agent-profile-command-results' || item.version !== 1) {
    throw new AgentProfileProtocolError('command result protocol/version is invalid');
  }
  const status = oneOf(item.status, ['applied', 'rejected'] as const, 'command result.status');
  const intentType = oneOf(item.intentType, [
    'agent-profile.create', 'agent-profile.update', 'agent-profile.set-enabled', 'agent-profile.delete',
  ] as const, 'command result.intentType');
  let result: AgentProfileRegistryCommandResult['result'];
  if (item.result !== undefined) {
    const resultObject = object(item.result, 'command result.result');
    exact(resultObject, ['entry', 'deletedProfileId'], 'command result.result');
    result = {
      ...(resultObject.entry !== undefined ? { entry: catalogEntry(resultObject.entry, 'command result.result.entry') } : {}),
      ...(resultObject.deletedProfileId !== undefined ? { deletedProfileId: pattern(resultObject.deletedProfileId, PROFILE_RE, 'command result.result.deletedProfileId') } : {}),
    };
    if ((result.entry === undefined) === (result.deletedProfileId === undefined)) {
      throw new AgentProfileProtocolError('applied result must contain exactly one entry or deletedProfileId');
    }
  }
  let error: AgentProfileRegistryCommandResult['error'];
  if (item.error !== undefined) {
    const errorObject = object(item.error, 'command result.error');
    exact(errorObject, ['code', 'message'], 'command result.error');
    error = { code: text(errorObject.code, 'command result.error.code'), message: text(errorObject.message, 'command result.error.message') };
  }
  if ((status === 'applied') !== (result !== undefined) || (status === 'rejected') !== (error !== undefined)) {
    throw new AgentProfileProtocolError('command result status/result/error combination is inconsistent');
  }
  if (status === 'applied' && (
    (intentType === 'agent-profile.delete' && result?.deletedProfileId === undefined)
    || (intentType !== 'agent-profile.delete' && result?.entry === undefined)
  )) {
    throw new AgentProfileProtocolError('command result target shape disagrees with its intent type');
  }
  const revisionBefore = integer(item.revisionBefore, 'command result.revisionBefore');
  const revisionAfter = integer(item.revisionAfter, 'command result.revisionAfter');
  if ((status === 'applied' && revisionAfter !== revisionBefore + 1) || (status === 'rejected' && revisionAfter !== revisionBefore)) {
    throw new AgentProfileProtocolError('command result revision transition is inconsistent');
  }
  return {
    protocol: 'spaghedag.agent-profile-command-results', version: 1,
    commandId: pattern(item.commandId, UUID_RE, 'command result.commandId').toLowerCase(),
    intentType,
    status,
    replayed: bool(item.replayed, 'command result.replayed'),
    revisionBefore,
    revisionAfter,
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
  };
}

function usage(value: unknown, label: string): Usage {
  const item = object(value, label);
  exact(item, ['inputTokens', 'outputTokens'], label);
  return {
    inputTokens: integer(item.inputTokens, `${label}.inputTokens`),
    outputTokens: integer(item.outputTokens, `${label}.outputTokens`),
  };
}

export function parseAgentProfileBoundEvent(value: unknown): Extract<WsEvent, { type: 'agent-profile-bound' }> {
  const item = object(value, 'agent-profile-bound event');
  exact(item, [
    'type', 'laneActivationId', 'nodeId', 'turnId', 'profileId', 'profileRevisionId',
    'definitionDigest', 'agentProfileDigest', 'bindingDigest', 'instructionSha256',
    'instructionBytes', 'deliveryDigest', 'delegatedInputSha256', 'delegatedInputBytes',
    'effectivePromptSha256', 'effectivePromptBytes', 'contextMode', 'provider', 'model', 'effort',
    'runtime', 'session', 'hostContextDigest', 'workspaceDigest', 'requiredExtensionIds',
    'requiredMcpServerIds', 'requirementEnforcement', 'ambientRuntimeControl', 'phase', 'ts',
  ], 'agent-profile-bound event');
  if (item.type !== 'agent-profile-bound') throw new AgentProfileProtocolError('event type is not agent-profile-bound');
  const session = object(item.session, 'agent-profile-bound event.session');
  exact(session, ['kind', 'logicalSessionId', 'nativeSessionId', 'generation'], 'agent-profile-bound event.session');
  const kind = oneOf(session.kind, ['acp', 'legacy'] as const, 'agent-profile-bound event.session.kind');
  const runtime = oneOf(item.runtime, ['acp', 'legacy'] as const, 'agent-profile-bound event.runtime');
  if (kind !== runtime) throw new AgentProfileProtocolError('agent-profile-bound session kind disagrees with runtime');
  const nativeSessionId = optionalText(session.nativeSessionId, 'agent-profile-bound event.session.nativeSessionId');
  const generation = session.generation === undefined ? undefined : integer(session.generation, 'agent-profile-bound event.session.generation');
  return {
    type: 'agent-profile-bound',
    laneActivationId: text(item.laneActivationId, 'agent-profile-bound event.laneActivationId'),
    nodeId: text(item.nodeId, 'agent-profile-bound event.nodeId'),
    turnId: pattern(item.turnId, UUID_RE, 'agent-profile-bound event.turnId').toLowerCase(),
    profileId: pattern(item.profileId, PROFILE_RE, 'agent-profile-bound event.profileId'),
    profileRevisionId: pattern(item.profileRevisionId, REVISION_RE, 'agent-profile-bound event.profileRevisionId'),
    definitionDigest: pattern(item.definitionDigest, SHA_RE, 'agent-profile-bound event.definitionDigest'),
    agentProfileDigest: pattern(item.agentProfileDigest, SHA_RE, 'agent-profile-bound event.agentProfileDigest'),
    bindingDigest: pattern(item.bindingDigest, SHA_RE, 'agent-profile-bound event.bindingDigest'),
    instructionSha256: pattern(item.instructionSha256, SHA_RE, 'agent-profile-bound event.instructionSha256'),
    instructionBytes: integer(item.instructionBytes, 'agent-profile-bound event.instructionBytes', 1),
    deliveryDigest: pattern(item.deliveryDigest, SHA_RE, 'agent-profile-bound event.deliveryDigest'),
    delegatedInputSha256: pattern(item.delegatedInputSha256, SHA_RE, 'agent-profile-bound event.delegatedInputSha256'),
    delegatedInputBytes: integer(item.delegatedInputBytes, 'agent-profile-bound event.delegatedInputBytes'),
    effectivePromptSha256: pattern(item.effectivePromptSha256, SHA_RE, 'agent-profile-bound event.effectivePromptSha256'),
    effectivePromptBytes: integer(item.effectivePromptBytes, 'agent-profile-bound event.effectivePromptBytes', 1),
    contextMode: oneOf(item.contextMode, ['fresh', 'continued', 'natively_resumed', 'one_shot_fresh'] as const, 'agent-profile-bound event.contextMode'),
    provider: oneOf(item.provider, PROVIDERS, 'agent-profile-bound event.provider'),
    model: text(item.model, 'agent-profile-bound event.model'),
    ...(item.effort !== undefined ? { effort: text(item.effort, 'agent-profile-bound event.effort') } : {}),
    runtime,
    session: {
      kind,
      logicalSessionId: text(session.logicalSessionId, 'agent-profile-bound event.session.logicalSessionId'),
      ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      ...(generation !== undefined ? { generation } : {}),
    },
    hostContextDigest: pattern(item.hostContextDigest, SHA_RE, 'agent-profile-bound event.hostContextDigest'),
    workspaceDigest: pattern(item.workspaceDigest, SHA_RE, 'agent-profile-bound event.workspaceDigest'),
    requiredExtensionIds: uniqueTextArray(item.requiredExtensionIds, 'agent-profile-bound event.requiredExtensionIds', { max: 64, pattern: EXTENSION_RE }),
    requiredMcpServerIds: uniqueTextArray(item.requiredMcpServerIds, 'agent-profile-bound event.requiredMcpServerIds', { max: 32, pattern: UUID_RE }),
    requirementEnforcement: item.requirementEnforcement === 'verified_subset'
      ? 'verified_subset'
      : (() => { throw new AgentProfileProtocolError('agent-profile-bound event requirement enforcement is unsupported'); })(),
    ambientRuntimeControl: oneOf(item.ambientRuntimeControl, ['controlled', 'uncontrolled'] as const, 'agent-profile-bound event.ambientRuntimeControl'),
    phase: item.phase === 'prepared'
      ? 'prepared'
      : (() => { throw new AgentProfileProtocolError('agent-profile-bound event phase must be prepared'); })(),
    ts: timestamp(item.ts, 'agent-profile-bound event.ts'),
  };
}

export function parseAgentLaneResultEvent(value: unknown): Extract<WsEvent, { type: 'agent-lane-result' }> {
  const item = object(value, 'agent-lane-result event');
  exact(item, [
    'type', 'laneActivationId', 'nodeId', 'turnId', 'profileId', 'profileRevisionId',
    'bindingDigest', 'provider', 'model', 'effort', 'status', 'outputSha256', 'outputBytes',
    'handoffSha256', 'handoffBytes', 'route', 'edgeIds', 'usage', 'usageKnown',
    'verificationStatus', 'durationMs', 'ts',
  ], 'agent-lane-result event');
  if (item.type !== 'agent-lane-result') throw new AgentProfileProtocolError('event type is not agent-lane-result');
  const known = object(item.usageKnown, 'agent-lane-result event.usageKnown');
  exact(known, ['inputTokens', 'outputTokens'], 'agent-lane-result event.usageKnown');
  if (item.verificationStatus !== 'execution_completed_unverified') {
    throw new AgentProfileProtocolError('agent-lane-result event overclaims verification');
  }
  const status = oneOf(item.status, ['ok', 'limit', 'error'] as const, 'agent-lane-result event.status');
  const route = oneOf(item.route, ['success', 'failover', 'terminal'] as const, 'agent-lane-result event.route');
  if ((status === 'ok' && route === 'failover') || (status !== 'ok' && route === 'success')) {
    throw new AgentProfileProtocolError('agent-lane-result event status and route disagree');
  }
  const edgeIds = uniqueTextArray(item.edgeIds, 'agent-lane-result event.edgeIds');
  if ((route === 'terminal') !== (edgeIds.length === 0) || edgeIds.length > 1) {
    throw new AgentProfileProtocolError('agent-lane-result event route and exact edge identity disagree');
  }
  return {
    type: 'agent-lane-result',
    laneActivationId: text(item.laneActivationId, 'agent-lane-result event.laneActivationId'),
    nodeId: text(item.nodeId, 'agent-lane-result event.nodeId'),
    turnId: pattern(item.turnId, UUID_RE, 'agent-lane-result event.turnId').toLowerCase(),
    profileId: pattern(item.profileId, PROFILE_RE, 'agent-lane-result event.profileId'),
    profileRevisionId: pattern(item.profileRevisionId, REVISION_RE, 'agent-lane-result event.profileRevisionId'),
    bindingDigest: pattern(item.bindingDigest, SHA_RE, 'agent-lane-result event.bindingDigest'),
    provider: oneOf(item.provider, PROVIDERS, 'agent-lane-result event.provider'),
    model: text(item.model, 'agent-lane-result event.model'),
    ...(item.effort !== undefined ? { effort: text(item.effort, 'agent-lane-result event.effort') } : {}),
    status,
    outputSha256: pattern(item.outputSha256, SHA_RE, 'agent-lane-result event.outputSha256'),
    outputBytes: integer(item.outputBytes, 'agent-lane-result event.outputBytes'),
    handoffSha256: pattern(item.handoffSha256, SHA_RE, 'agent-lane-result event.handoffSha256'),
    handoffBytes: integer(item.handoffBytes, 'agent-lane-result event.handoffBytes'),
    route,
    edgeIds,
    usage: usage(item.usage, 'agent-lane-result event.usage'),
    usageKnown: {
      inputTokens: bool(known.inputTokens, 'agent-lane-result event.usageKnown.inputTokens'),
      outputTokens: bool(known.outputTokens, 'agent-lane-result event.usageKnown.outputTokens'),
    },
    verificationStatus: 'execution_completed_unverified',
    durationMs: integer(item.durationMs, 'agent-lane-result event.durationMs'),
    ts: timestamp(item.ts, 'agent-lane-result event.ts'),
  };
}

export function parseAgentProfileLifecycleEvent(value: unknown) {
  const type = object(value, 'agent profile lifecycle event').type;
  if (type === 'agent-profile-bound') return parseAgentProfileBoundEvent(value);
  if (type === 'agent-lane-result') return parseAgentLaneResultEvent(value);
  throw new AgentProfileProtocolError('event type is not an Agent Profile lifecycle event');
}

/** Return profile references only from graph nodes reachable through control edges. */
export function controlReachableAgentProfileBindings(graph: Graph): Array<{ nodeId: string; reference: AgentProfileReference }> {
  const nodes = new Map<string, Graph['nodes'][number]>();
  for (const node of graph.nodes) {
    if (nodes.has(node.id)) throw new Error(`graph contains duplicate node ID ${node.id}`);
    nodes.set(node.id, node);
  }
  const roots = graph.nodes.filter((node) => node.type === 'input');
  if (roots.length !== 1) {
    if (!graph.nodes.some((node) => node.config.agentProfile !== undefined)) return [];
    throw new Error('Agent Profile preflight requires exactly one Input node');
  }
  const outbound = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.channel === 'data') continue;
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
      throw new Error(`graph control edge ${edge.id} references an unknown node`);
    }
    const targets = outbound.get(edge.from) ?? [];
    targets.push(edge.to);
    outbound.set(edge.from, targets);
  }
  const reachable = new Set<string>();
  const pending = [roots[0]!.id];
  while (pending.length) {
    const nodeId = pending.pop()!;
    if (reachable.has(nodeId)) continue;
    reachable.add(nodeId);
    for (const target of outbound.get(nodeId) ?? []) pending.push(target);
  }
  return graph.nodes.flatMap((node) => {
    if (!reachable.has(node.id) || node.config.agentProfile === undefined) return [];
    if (node.type !== 'model' && node.type !== 'review') {
      throw new Error(`control-reachable node ${node.id} mounts an Agent Profile but is not a model/review node`);
    }
    return [{ nodeId: node.id, reference: profileReference(node.config.agentProfile, `graph node ${node.id}.config.agentProfile`) }];
  });
}

export function preflightAgentProfiles(
  graph: Graph,
  catalog: AgentProfileCatalog,
  retainedNativeRevisions: readonly AgentProfileRevisionResource[] = [],
): { expectedCatalogDigest: string; bindings: Array<{ nodeId: string; reference: AgentProfileReference }> } | undefined {
  const graphBindings = controlReachableAgentProfileBindings(graph);
  if (graphBindings.length === 0) return undefined;
  if (graphBindings.length > catalog.limits.maxSelectedProfiles) {
    throw new Error(`graph reaches ${graphBindings.length} Agent Profile bindings; server limit is ${catalog.limits.maxSelectedProfiles}`);
  }
  const entries = new Map(catalog.entries.map((entry) => [entry.profileId, entry]));
  const retained = new Map<string, AgentProfileRevisionResource>();
  for (const resource of retainedNativeRevisions) {
    const key = `${resource.revision.profileId}\0${resource.revision.revisionId}`;
    if (retained.has(key)) throw new Error(`duplicate retained Agent Profile revision resource ${resource.revision.revisionId}`);
    retained.set(key, resource);
  }
  for (const { nodeId, reference } of graphBindings) {
    const entry = entries.get(reference.profileId);
    if (!entry) throw new Error(`Agent Profile ${reference.profileId} on node ${nodeId} is not visible in this project`);
    if (!entry.enabled) throw new Error(`Agent Profile ${reference.profileId} on node ${nodeId} is disabled`);
    if (entry.revision.availability !== 'available') {
      throw new Error(`Agent Profile ${reference.profileId} on node ${nodeId} is unavailable: ${entry.revision.unavailableReason ?? 'reason unavailable'}`);
    }
    if (entry.currentRevisionId === reference.revisionId) {
      if (entry.revision.definitionDigest !== reference.definitionDigest) {
        throw new Error(`Agent Profile reference on node ${nodeId} has a stale definition digest`);
      }
      continue;
    }
    if (entry.sourceType !== 'native') {
      throw new Error(`Agent Profile reference on node ${nodeId} is stale; plugin-owned profiles require the current exact plugin revision`);
    }
    const resource = retained.get(`${reference.profileId}\0${reference.revisionId}`);
    if (!resource) {
      throw new Error(`Agent Profile reference on node ${nodeId} requires an exact retained native revision lookup`);
    }
    const revision = resource.revision;
    if (!resource.installed) {
      throw new Error(`Agent Profile ${reference.profileId} on node ${nodeId} was deleted; retained history is not admissible`);
    }
    if (resource.current) {
      throw new Error(`Agent Profile catalog changed while resolving the pinned revision on node ${nodeId}; retry preflight`);
    }
    if (revision.profileId !== reference.profileId
      || revision.revisionId !== reference.revisionId
      || revision.definitionDigest !== reference.definitionDigest) {
      throw new Error(`Agent Profile retained revision evidence does not match the exact graph reference on node ${nodeId}`);
    }
    if (revision.source.type !== 'native'
      || revision.source.scope !== entry.scope
      || revision.source.projectId !== entry.projectId) {
      throw new Error(`Agent Profile retained revision on node ${nodeId} changed trusted ownership scope`);
    }
    if (revision.availability !== 'available') {
      throw new Error(`Agent Profile retained revision on node ${nodeId} is unavailable: ${revision.unavailableReason ?? 'reason unavailable'}`);
    }
  }
  return { expectedCatalogDigest: catalog.digest, bindings: graphBindings };
}

/**
 * Resolve only the immutable historical native revisions needed by reachable
 * graph mounts, then run the exact catalog/digest preflight. Plugin-owned
 * revisions are intentionally never resolved outside their current plugin.
 */
export async function preflightAgentProfilesForStart(
  graph: Graph,
  catalog: AgentProfileCatalog,
  loadRevision: (profileId: string, revisionId: string) => Promise<AgentProfileRevisionResource>,
): Promise<{ expectedCatalogDigest: string; bindings: Array<{ nodeId: string; reference: AgentProfileReference }> } | undefined> {
  const bindings = controlReachableAgentProfileBindings(graph);
  if (bindings.length === 0) return undefined;
  const entries = new Map(catalog.entries.map((entry) => [entry.profileId, entry]));
  const requested = new Map<string, { profileId: string; revisionId: string }>();
  for (const { reference } of bindings) {
    const entry = entries.get(reference.profileId);
    if (entry?.enabled && entry.sourceType === 'native' && entry.currentRevisionId !== reference.revisionId) {
      requested.set(`${reference.profileId}\0${reference.revisionId}`, {
        profileId: reference.profileId,
        revisionId: reference.revisionId,
      });
    }
  }
  const retained = await Promise.all([...requested.values()].map(({ profileId, revisionId }) =>
    loadRevision(profileId, revisionId)));
  return preflightAgentProfiles(graph, catalog, retained);
}

export function formatAgentProfileCatalogHuman(catalog: AgentProfileCatalog): string {
  const lines = [
    `Agent profiles · ${catalog.entries.length} installed · catalog ${catalog.digest.slice(0, 12)}`,
    'In-turn model/review lanes only · existing node-session context (not workspace isolation) · output unverified',
    'Requirements only narrow frozen Skills/MCP; they never expand tool authority. No child tasks, background, nesting, or hot reload.',
  ];
  if (!catalog.entries.length) lines.push('  No visible Agent Profiles.');
  for (const entry of catalog.entries) {
    const model = entry.revision.definition.modelPolicy.mode === 'inherit'
      ? 'inherit model'
      : `${entry.revision.definition.modelPolicy.provider}/${entry.revision.definition.modelPolicy.model}${entry.revision.definition.modelPolicy.effort ? ` @ ${entry.revision.definition.modelPolicy.effort}` : ''}`;
    lines.push(
      `  ${entry.enabled ? 'enabled' : 'disabled'} · ${entry.revision.availability} · ${entry.revision.definition.name}`,
      `    ${entry.profileId} · ${entry.currentRevisionId} · ${entry.scope}${entry.sourceType === 'plugin' ? ' · plugin-owned' : ''} · ${model}`,
    );
  }
  return lines.join('\n');
}

export function formatAgentProfileRevisionHuman(revision: AgentProfileRevisionRecord): string {
  const policy = revision.definition.modelPolicy.mode === 'inherit'
    ? 'inherit node selection'
    : `${revision.definition.modelPolicy.provider}/${revision.definition.modelPolicy.model}${revision.definition.modelPolicy.effort ? ` @ ${revision.definition.modelPolicy.effort}` : ''}`;
  const lines = [
    `${revision.definition.name} · ${revision.availability}`,
    `${revision.profileId} · ${revision.revisionId}`,
    `Model: ${policy}`,
    `Context: existing node session; result handoff: typed graph edge; verification: unverified`,
    `Authority: requirements-only (${revision.definition.requiredExtensionIds.length} Skill/command, ${revision.definition.requiredMcpServerIds.length} MCP); no expansion`,
    `Source: ${revision.source.type}${revision.source.type === 'native' ? `/${revision.source.scope}` : ` plugin ${revision.source.pluginId}`}`,
    `Description: ${revision.definition.description}`,
    'Instructions:',
    revision.definition.instructions,
  ];
  if (revision.untranslatedFields.length) lines.push(`Untranslated fields: ${revision.untranslatedFields.join(', ')}`);
  if (revision.diagnostics.length) {
    lines.push(...revision.diagnostics.map((item) => `${item.severity}: ${item.code} — ${item.message}`));
  }
  return lines.join('\n');
}

export function formatTaskAgentProfilesHuman(view: TaskAgentProfileCatalogView): string {
  const lines = [
    `Task Agent Profiles · ${view.frozen ? 'frozen' : 'legacy unavailable'} · digest ${view.digest.slice(0, 12)}`,
    'One in-turn model/review lane per binding; node-session context is not workspace isolation; outputs are unverified.',
  ];
  if (!view.frozen) {
    lines.push('No reconstructable frozen profile snapshot exists for this legacy task.');
    return lines.join('\n');
  }
  lines.push(`Source catalog ${view.sourceCatalogDigest.slice(0, 12)} · ${view.bindings.length} node binding(s)`);
  for (const item of view.bindings) {
    const profile = view.profiles.find((entry) => entry.profileId === item.profile.profileId
      && entry.revisionId === item.profile.revisionId);
    lines.push(`  ${item.nodeId} → ${profile?.definition.name ?? item.profile.profileId} · ${item.profile.revisionId} · binding ${item.bindingDigest.slice(0, 12)}`);
  }
  if (!view.bindings.length) lines.push('  No control-reachable Agent Profile bindings were frozen.');
  return lines.join('\n');
}

/** Resolve an immutable task-frozen profile without silently choosing between
 * multiple revisions of the same logical native profile. */
export function frozenTaskAgentProfileRevision(
  view: TaskAgentProfileCatalogView,
  profileId: string,
  revisionId?: string,
): AgentProfileRevisionRecord | undefined {
  if (!view.frozen) return undefined;
  const candidates = view.profiles.filter((item) => item.profileId === profileId
    && (revisionId === undefined || item.revisionId === revisionId));
  if (revisionId === undefined && candidates.length > 1) {
    throw new Error(`Agent Profile ${profileId} has multiple frozen revisions; provide an exact revision ID`);
  }
  return candidates[0];
}

export function formatAgentProfileLifecycleEventHuman(value: unknown): string {
  const event = parseAgentProfileLifecycleEvent(value);
  if (event.type === 'agent-profile-bound') {
    const effort = event.effort ? ` @ ${event.effort}` : '';
    return `agent profile prepared · ${event.nodeId} · ${event.profileId} · ${event.provider}/${event.model}${effort} · ${event.contextMode} node session · requirements verified subset · output not yet verified`;
  }
  const effort = event.effort ? ` @ ${event.effort}` : '';
  return `agent lane ${event.status} · ${event.nodeId} · ${event.provider}/${event.model}${effort} · ${event.route} · ${event.outputBytes} B handoff ${event.handoffBytes} B · execution completed, unverified`;
}
