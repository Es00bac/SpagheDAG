import { parseExtensionCatalogEntry } from './extensions.js';
import { parseMcpServerInput } from './mcp.js';
import { parseTaskHookPlan } from './hooks.js';
import { parseAgentProfileRevision } from './agentProfiles.js';
import type {
  FrozenTaskPluginCatalog,
  ExtensionCatalog,
  LegacyTaskPluginCatalog,
  McpCatalog,
  McpSelection,
  PluginBundleFileManifest,
  PluginCatalog,
  PluginCatalogEntry,
  PluginComponentDescriptor,
  PluginComponentOwner,
  PluginDiagnostic,
  PluginFormat,
  PluginHookDefinition,
  PluginHookExecutor,
  PluginHookTrustView,
  PluginInspection,
  PluginLimits,
  PluginManifestSummary,
  PluginRegistryCapabilities,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandResult,
  PluginRevisionMaterialization,
  PluginRevisionRecord,
  PluginRevisionResource,
  PluginDetailResource,
  PluginSelection,
  TaskPluginCapabilities,
  TaskPluginCatalogView,
  TaskPluginComponentOutcome,
  TaskPluginRevisionSnapshot,
  WsEvent,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const REVISION_RE = /^plugrev_[0-9a-f]{64}$/;
const HOOK_RE = /^hook_[0-9a-f]{64}$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_DATE_MS = 8_640_000_000_000_000;
const FORMATS = ['spaghedag', 'codex', 'claude', 'kimi', 'zcode'] as const;
const COMPONENT_KINDS = ['skill', 'command', 'mcp', 'hook', 'agent-profile'] as const;
const LIFECYCLE_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'Stop', 'SessionEnd', 'PostToolUseFailure', 'PreCompact', 'PostCompact',
  'SubagentStart', 'SubagentStop', 'Unsupported',
] as const;
const LIMIT_KEYS = [
  'maxRegistryPlugins', 'maxSelectedPlugins', 'maxFiles', 'maxDirectories', 'maxDepth',
  'maxFileBytes', 'maxBundleBytes', 'maxManifestBytes', 'maxDiagnostics', 'maxComponents',
  'maxHooks', 'maxTrustBindingsPerCommand', 'inspectionTtlMs',
] as const;

export const PLUGIN_COLOR = '#bf7af0';

export class PluginProtocolError extends Error {
  constructor(message: string) {
    super(`invalid SpagheDAG plugin v1 response: ${message}`);
    this.name = 'PluginProtocolError';
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PluginProtocolError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const unsupported = Object.keys(value).find((key) => !keys.includes(key));
  if (unsupported) throw new PluginProtocolError(`${label} contains unsupported field ${unsupported}`);
}

function text(
  value: unknown,
  label: string,
  options: { empty?: boolean; maxBytes?: number } = {},
): string {
  if (typeof value !== 'string' || (!options.empty && value.length === 0)) {
    throw new PluginProtocolError(`${label} must be ${options.empty ? 'a' : 'a non-empty'} string`);
  }
  if (UNSAFE_CONTROL_RE.test(value)) throw new PluginProtocolError(`${label} contains unsafe control characters`);
  if (options.maxBytes !== undefined && Buffer.byteLength(value, 'utf8') > options.maxBytes) {
    throw new PluginProtocolError(`${label} exceeds ${options.maxBytes} UTF-8 bytes`);
  }
  return value;
}

function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : text(value, label, { empty: true });
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new PluginProtocolError(`${label} must be boolean`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new PluginProtocolError(`${label} must be a safe integer >= ${minimum}`);
  }
  return Number(value);
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DATE_MS) {
    throw new PluginProtocolError(`${label} must be a non-negative epoch-millisecond number`);
  }
  return value;
}

function oneOf<const T extends readonly string[]>(value: unknown, allowed: T, label: string): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new PluginProtocolError(`${label} must be one of ${allowed.join(', ')}`);
  }
  return value as T[number];
}

function uuid(value: unknown, label: string): string {
  const result = text(value, label);
  if (!UUID_RE.test(result)) throw new PluginProtocolError(`${label} must be a lowercase canonical UUID`);
  return result;
}

function sha(value: unknown, label: string): string {
  const result = text(value, label);
  if (!SHA_RE.test(result)) throw new PluginProtocolError(`${label} must be lowercase SHA-256 hex`);
  return result;
}

function revisionId(value: unknown, label: string): string {
  const result = text(value, label);
  if (!REVISION_RE.test(result)) throw new PluginProtocolError(`${label} must be an immutable plugrev_ identifier`);
  return result;
}

function hookIdentifier(value: unknown, label: string): string {
  const result = text(value, label);
  if (!HOOK_RE.test(result)) throw new PluginProtocolError(`${label} must be a hook_ digest identifier`);
  return result;
}

function array<T>(value: unknown, label: string, parser: (entry: unknown, label: string) => T): T[] {
  if (!Array.isArray(value)) throw new PluginProtocolError(`${label} must be an array`);
  return value.map((entry, index) => parser(entry, `${label}[${index}]`));
}

function uniqueStrings(
  value: unknown,
  label: string,
  parser: (entry: unknown, label: string) => string = text,
): string[] {
  const result = array(value, label, parser);
  if (new Set(result).size !== result.length) throw new PluginProtocolError(`${label} contains duplicates`);
  return result;
}

function owner(value: unknown, label: string): PluginComponentOwner {
  const source = object(value, label);
  exact(source, ['type', 'pluginId', 'revisionId'], label);
  if (source.type !== 'plugin') throw new PluginProtocolError(`${label}.type must be plugin`);
  return {
    type: 'plugin',
    pluginId: uuid(source.pluginId, `${label}.pluginId`),
    revisionId: revisionId(source.revisionId, `${label}.revisionId`),
  };
}

function diagnostic(value: unknown, label: string): PluginDiagnostic {
  const source = object(value, label);
  exact(source, ['code', 'severity', 'message', 'displayPath', 'componentId'], label);
  return {
    code: text(source.code, `${label}.code`),
    severity: oneOf(source.severity, ['warning', 'error'] as const, `${label}.severity`),
    message: text(source.message, `${label}.message`),
    ...(source.displayPath !== undefined
      ? { displayPath: text(source.displayPath, `${label}.displayPath`) }
      : {}),
    ...(source.componentId !== undefined
      ? { componentId: text(source.componentId, `${label}.componentId`) }
      : {}),
  };
}

function limits(value: unknown, label: string): PluginLimits {
  const source = object(value, label);
  exact(source, LIMIT_KEYS, label);
  return Object.fromEntries(
    LIMIT_KEYS.map((key) => [key, integer(source[key], `${label}.${key}`, 1)]),
  ) as unknown as PluginLimits;
}

function capabilities(value: unknown, label: string): PluginRegistryCapabilities {
  const source = object(value, label);
  exact(source, [
    'inspection', 'componentValidation', 'componentIntegrity', 'taskSelection', 'componentMaterialization',
    'hookExecution', 'agentProfileExecution', 'remoteInspection',
  ], label);
  if (
    source.inspection !== 'local_directory_only'
    || source.componentValidation !== 'install_time_extension_mcp'
    || source.componentIntegrity !== 'task_admission_digest_reverified'
    || source.taskSelection !== 'frozen_at_task_admission'
    || source.componentMaterialization !== 'extensions_mcp_agent_profiles'
    || source.hookExecution !== 'trusted_task_frozen_v1'
    || source.agentProfileExecution !== 'graph_mounted_model_review_v1'
    || source.remoteInspection !== false
  ) throw new PluginProtocolError(`${label} overclaims or differs from plugin V1`);
  return {
    inspection: 'local_directory_only',
    componentValidation: 'install_time_extension_mcp',
    componentIntegrity: 'task_admission_digest_reverified',
    taskSelection: 'frozen_at_task_admission',
    componentMaterialization: 'extensions_mcp_agent_profiles',
    hookExecution: 'trusted_task_frozen_v1',
    agentProfileExecution: 'graph_mounted_model_review_v1',
    remoteInspection: false,
  };
}

function manifest(value: unknown, label: string): PluginManifestSummary {
  const source = object(value, label);
  exact(source, ['name', 'version', 'description'], label);
  return {
    name: text(source.name, `${label}.name`),
    ...(source.version !== undefined ? { version: text(source.version, `${label}.version`) } : {}),
    ...(source.description !== undefined
      ? { description: text(source.description, `${label}.description`, { empty: true }) }
      : {}),
  };
}

function fileManifest(value: unknown, label: string): PluginBundleFileManifest {
  const source = object(value, label);
  exact(source, ['path', 'sha256', 'bytes', 'executable', 'mediaType'], label);
  return {
    path: text(source.path, `${label}.path`),
    sha256: sha(source.sha256, `${label}.sha256`),
    bytes: integer(source.bytes, `${label}.bytes`),
    executable: bool(source.executable, `${label}.executable`),
    mediaType: text(source.mediaType, `${label}.mediaType`),
  };
}

function component(value: unknown, label: string): PluginComponentDescriptor {
  const source = object(value, label);
  exact(source, [
    'componentId', 'kind', 'displayPath', 'definitionSha256', 'bytes', 'support', 'owner', 'diagnostics',
  ], label);
  return {
    componentId: text(source.componentId, `${label}.componentId`),
    kind: oneOf(source.kind, COMPONENT_KINDS, `${label}.kind`),
    displayPath: text(source.displayPath, `${label}.displayPath`),
    definitionSha256: sha(source.definitionSha256, `${label}.definitionSha256`),
    bytes: integer(source.bytes, `${label}.bytes`),
    support: oneOf(
      source.support,
      ['discovered_unvalidated', 'validated', 'unsupported'] as const,
      `${label}.support`,
    ),
    ...(source.owner !== undefined ? { owner: owner(source.owner, `${label}.owner`) } : {}),
    diagnostics: array(source.diagnostics, `${label}.diagnostics`, diagnostic),
  };
}

function hookExecutor(value: unknown, label: string): PluginHookExecutor {
  const source = object(value, label);
  if (source.type === 'argv') {
    exact(source, ['type', 'executable', 'argv'], label);
    return {
      type: 'argv',
      executable: text(source.executable, `${label}.executable`),
      argv: array(source.argv, `${label}.argv`, (entry, itemLabel) => text(entry, itemLabel, { empty: true })),
    };
  }
  if (source.type === 'shell') {
    exact(source, ['type', 'command', 'explicitShellTrustRequired'], label);
    if (source.explicitShellTrustRequired !== true) {
      throw new PluginProtocolError(`${label}.explicitShellTrustRequired must be true`);
    }
    return {
      type: 'shell',
      command: text(source.command, `${label}.command`),
      explicitShellTrustRequired: true,
    };
  }
  if (source.type === 'unsupported') {
    exact(source, ['type', 'reason'], label);
    return { type: 'unsupported', reason: text(source.reason, `${label}.reason`) };
  }
  throw new PluginProtocolError(`${label}.type is unsupported`);
}

function hook(value: unknown, label: string): PluginHookDefinition {
  const source = object(value, label);
  exact(source, [
    'hookId', 'event', 'sourceEvent', 'matcher', 'executor', 'environmentReferences',
    'timeoutMs', 'maxOutputBytes', 'maxContextBytes', 'required', 'definitionDigest',
    'displayPath', 'valid', 'diagnostics', 'owner',
  ], label);
  const hookId = text(source.hookId, `${label}.hookId`);
  if (!HOOK_RE.test(hookId)) throw new PluginProtocolError(`${label}.hookId must be a hook_ digest identifier`);
  return {
    hookId,
    event: oneOf(source.event, LIFECYCLE_EVENTS, `${label}.event`),
    sourceEvent: text(source.sourceEvent, `${label}.sourceEvent`),
    ...(source.matcher !== undefined ? { matcher: text(source.matcher, `${label}.matcher`, { empty: true }) } : {}),
    executor: hookExecutor(source.executor, `${label}.executor`),
    environmentReferences: uniqueStrings(source.environmentReferences, `${label}.environmentReferences`),
    timeoutMs: integer(source.timeoutMs, `${label}.timeoutMs`),
    maxOutputBytes: integer(source.maxOutputBytes, `${label}.maxOutputBytes`),
    maxContextBytes: integer(source.maxContextBytes, `${label}.maxContextBytes`),
    required: bool(source.required, `${label}.required`),
    definitionDigest: sha(source.definitionDigest, `${label}.definitionDigest`),
    displayPath: text(source.displayPath, `${label}.displayPath`),
    valid: bool(source.valid, `${label}.valid`),
    diagnostics: array(source.diagnostics, `${label}.diagnostics`, diagnostic),
    ...(source.owner !== undefined ? { owner: owner(source.owner, `${label}.owner`) } : {}),
  };
}

function materialization(value: unknown, label: string): PluginRevisionMaterialization {
  const source = object(value, label);
  exact(source, [
    'protocol', 'version', 'parserVersion', 'extensionDefinitions', 'mcpDefinitions',
    ...(source.parserVersion === 'spaghedag.plugin-components/2'
      ? ['agentProfileDefinitions']
      : ['agentProfileComponentIds']),
    'componentDigest', 'materializationDigest',
  ], label);
  if (
    source.protocol !== 'spaghedag.plugin-materialization'
    || source.version !== 1
    || !['spaghedag.plugin-components/1', 'spaghedag.plugin-components/2'].includes(String(source.parserVersion))
  ) throw new PluginProtocolError(`${label} protocol/parser version is unsupported`);
  const extensionDefinitions = array(source.extensionDefinitions, `${label}.extensionDefinitions`, (entry, itemLabel) => {
    const item = object(entry, itemLabel);
    exact(item, ['componentId', 'definitionSha256', 'entry', 'owner'], itemLabel);
    return {
      componentId: text(item.componentId, `${itemLabel}.componentId`),
      definitionSha256: sha(item.definitionSha256, `${itemLabel}.definitionSha256`),
      entry: parseExtensionCatalogEntry(item.entry, `${itemLabel}.entry`),
      owner: owner(item.owner, `${itemLabel}.owner`),
    };
  });
  const mcpDefinitions = array(source.mcpDefinitions, `${label}.mcpDefinitions`, (entry, itemLabel) => {
    const item = object(entry, itemLabel);
    exact(item, ['componentId', 'definitionSha256', 'server', 'configDigest', 'owner'], itemLabel);
    return {
      componentId: text(item.componentId, `${itemLabel}.componentId`),
      definitionSha256: sha(item.definitionSha256, `${itemLabel}.definitionSha256`),
      server: parseMcpServerInput(item.server, `${itemLabel}.server`),
      configDigest: sha(item.configDigest, `${itemLabel}.configDigest`),
      owner: owner(item.owner, `${itemLabel}.owner`),
    };
  });
  const common = {
    protocol: 'spaghedag.plugin-materialization' as const,
    version: 1 as const,
    extensionDefinitions,
    mcpDefinitions,
    componentDigest: sha(source.componentDigest, `${label}.componentDigest`),
    materializationDigest: sha(source.materializationDigest, `${label}.materializationDigest`),
  };
  if (source.parserVersion === 'spaghedag.plugin-components/1') {
    return {
      ...common,
      parserVersion: 'spaghedag.plugin-components/1',
      agentProfileComponentIds: uniqueStrings(source.agentProfileComponentIds, `${label}.agentProfileComponentIds`),
    };
  }
  return {
    ...common,
    parserVersion: 'spaghedag.plugin-components/2',
    agentProfileDefinitions: array(source.agentProfileDefinitions, `${label}.agentProfileDefinitions`, (entry, itemLabel) => {
      const item = object(entry, itemLabel);
      exact(item, ['componentId', 'definitionSha256', 'profile', 'owner'], itemLabel);
      return {
        componentId: text(item.componentId, `${itemLabel}.componentId`),
        definitionSha256: sha(item.definitionSha256, `${itemLabel}.definitionSha256`),
        profile: parseAgentProfileRevision(item.profile, `${itemLabel}.profile`),
        owner: owner(item.owner, `${itemLabel}.owner`),
      };
    }),
  };
}

function revision(value: unknown, label: string): PluginRevisionRecord {
  const source = object(value, label);
  exact(source, [
    'pluginId', 'revisionId', 'bundleSha256', 'format', 'scope', 'projectId', 'manifest',
    'files', 'components', 'hookDefinitions', 'hookDigest', 'materialization',
    'createdByCommandId', 'createdAt',
  ], label);
  const pluginId = uuid(source.pluginId, `${label}.pluginId`);
  const immutableRevisionId = revisionId(source.revisionId, `${label}.revisionId`);
  const scope = oneOf(source.scope, ['user', 'project'] as const, `${label}.scope`);
  const projectId = source.projectId === undefined ? undefined : text(source.projectId, `${label}.projectId`);
  if (scope === 'project' && !projectId) throw new PluginProtocolError(`${label}.projectId is required for project scope`);
  if (scope === 'user' && projectId !== undefined) throw new PluginProtocolError(`${label}.projectId is forbidden for user scope`);
  const files = array(source.files, `${label}.files`, fileManifest);
  const components = array(source.components, `${label}.components`, component);
  const hookDefinitions = array(source.hookDefinitions, `${label}.hookDefinitions`, hook);
  const normalized = materialization(source.materialization, `${label}.materialization`);
  const assertRevisionOwner = (candidate: PluginComponentOwner | undefined, ownerLabel: string): void => {
    if (!candidate || candidate.pluginId !== pluginId || candidate.revisionId !== immutableRevisionId) {
      throw new PluginProtocolError(`${ownerLabel} does not match the immutable plugin revision`);
    }
  };
  for (const [index, entry] of components.entries()) assertRevisionOwner(entry.owner, `${label}.components[${index}].owner`);
  for (const [index, entry] of hookDefinitions.entries()) assertRevisionOwner(entry.owner, `${label}.hookDefinitions[${index}].owner`);
  for (const [index, entry] of normalized.extensionDefinitions.entries()) {
    assertRevisionOwner(entry.owner, `${label}.materialization.extensionDefinitions[${index}].owner`);
    assertRevisionOwner(entry.entry.owner, `${label}.materialization.extensionDefinitions[${index}].entry.owner`);
  }
  for (const [index, entry] of normalized.mcpDefinitions.entries()) {
    assertRevisionOwner(entry.owner, `${label}.materialization.mcpDefinitions[${index}].owner`);
  }
  if (normalized.parserVersion === 'spaghedag.plugin-components/2') {
    for (const [index, entry] of normalized.agentProfileDefinitions.entries()) {
      assertRevisionOwner(entry.owner, `${label}.materialization.agentProfileDefinitions[${index}].owner`);
      if (entry.profile.source.type !== 'plugin'
        || entry.profile.source.pluginId !== pluginId
        || entry.profile.source.pluginRevisionId !== immutableRevisionId
        || entry.profile.source.componentId !== entry.componentId) {
        throw new PluginProtocolError(`${label}.materialization.agentProfileDefinitions[${index}].profile source does not match the immutable plugin revision`);
      }
    }
  }
  const componentIds = components.map((entry) => entry.componentId);
  if (new Set(componentIds).size !== componentIds.length) throw new PluginProtocolError(`${label}.components contains duplicate componentId`);
  const hookIds = hookDefinitions.map((entry) => entry.hookId);
  if (new Set(hookIds).size !== hookIds.length) throw new PluginProtocolError(`${label}.hookDefinitions contains duplicate hookId`);
  return {
    pluginId,
    revisionId: immutableRevisionId,
    bundleSha256: sha(source.bundleSha256, `${label}.bundleSha256`),
    format: oneOf(source.format, FORMATS, `${label}.format`) as PluginFormat,
    scope,
    ...(projectId ? { projectId } : {}),
    manifest: manifest(source.manifest, `${label}.manifest`),
    files,
    components,
    hookDefinitions,
    hookDigest: sha(source.hookDigest, `${label}.hookDigest`),
    materialization: normalized,
    createdByCommandId: uuid(source.createdByCommandId, `${label}.createdByCommandId`),
    createdAt: timestamp(source.createdAt, `${label}.createdAt`),
  };
}

function trustView(value: unknown, label: string, knownHooks?: PluginHookDefinition[]): PluginHookTrustView {
  const source = object(value, label);
  exact(source, ['state', 'trustedHookIds', 'bindings'], label);
  const state = oneOf(source.state, ['not_applicable', 'none', 'partial', 'complete'] as const, `${label}.state`);
  const trustedHookIds = uniqueStrings(source.trustedHookIds, `${label}.trustedHookIds`);
  const bindings = array(source.bindings, `${label}.bindings`, (entry, itemLabel) => {
    const item = object(entry, itemLabel);
    exact(item, ['hookId', 'hookDefinitionDigest', 'trusted', 'commandId', 'updatedAt'], itemLabel);
    return {
      hookId: text(item.hookId, `${itemLabel}.hookId`),
      hookDefinitionDigest: sha(item.hookDefinitionDigest, `${itemLabel}.hookDefinitionDigest`),
      trusted: bool(item.trusted, `${itemLabel}.trusted`),
      commandId: uuid(item.commandId, `${itemLabel}.commandId`),
      updatedAt: timestamp(item.updatedAt, `${itemLabel}.updatedAt`),
    };
  });
  if (new Set(bindings.map((entry) => entry.hookId)).size !== bindings.length) {
    throw new PluginProtocolError(`${label}.bindings contains duplicate hookId`);
  }
  if (knownHooks) {
    const exactHooks = new Map(knownHooks.map((entry) => [entry.hookId, entry.definitionDigest]));
    if (bindings.some((entry) => exactHooks.get(entry.hookId) !== entry.hookDefinitionDigest)) {
      throw new PluginProtocolError(`${label}.bindings contains a foreign or stale hook digest`);
    }
    if (trustedHookIds.some((id) => !bindings.some((entry) => entry.hookId === id && entry.trusted))) {
      throw new PluginProtocolError(`${label}.trustedHookIds is inconsistent with bindings`);
    }
    const expectedState = knownHooks.length === 0
      ? 'not_applicable'
      : trustedHookIds.length === 0 ? 'none'
        : trustedHookIds.length === knownHooks.length ? 'complete' : 'partial';
    if (state !== expectedState) throw new PluginProtocolError(`${label}.state is inconsistent with exact trusted hooks`);
  }
  return { state, trustedHookIds, bindings };
}

function catalogEntry(value: unknown, label: string): PluginCatalogEntry {
  const source = object(value, label);
  const base = revision(Object.fromEntries(Object.entries(source).filter(([key]) => ![
    'enabled', 'hookTrust', 'installedAt', 'updatedAt',
  ].includes(key))), label);
  exact(source, [
    'pluginId', 'revisionId', 'bundleSha256', 'format', 'scope', 'projectId', 'manifest',
    'files', 'components', 'hookDefinitions', 'hookDigest', 'materialization',
    'createdByCommandId', 'createdAt', 'enabled', 'hookTrust', 'installedAt', 'updatedAt',
  ], label);
  return {
    ...base,
    enabled: bool(source.enabled, `${label}.enabled`),
    hookTrust: trustView(source.hookTrust, `${label}.hookTrust`, base.hookDefinitions),
    installedAt: timestamp(source.installedAt, `${label}.installedAt`),
    updatedAt: timestamp(source.updatedAt, `${label}.updatedAt`),
  };
}

export function parsePluginCatalog(value: unknown): PluginCatalog {
  const source = object(value, 'plugin catalog');
  exact(source, [
    'protocol', 'version', 'frozen', 'projectId', 'revision', 'capturedAt', 'digest',
    'entries', 'enabledPluginIds', 'warnings', 'capabilities', 'limits',
  ], 'plugin catalog');
  if (source.protocol !== 'spaghedag.plugins' || source.version !== 1 || source.frozen !== false) {
    throw new PluginProtocolError('plugin catalog must be live spaghedag.plugins version 1');
  }
  const parsedLimits = limits(source.limits, 'plugin catalog.limits');
  const entries = array(source.entries, 'plugin catalog.entries', catalogEntry);
  if (entries.length > parsedLimits.maxRegistryPlugins) throw new PluginProtocolError('plugin catalog exceeds maxRegistryPlugins');
  if (new Set(entries.map((entry) => entry.pluginId)).size !== entries.length) {
    throw new PluginProtocolError('plugin catalog contains duplicate pluginId');
  }
  const enabledPluginIds = uniqueStrings(source.enabledPluginIds, 'plugin catalog.enabledPluginIds', uuid);
  const expectedEnabled = entries.filter((entry) => entry.enabled).map((entry) => entry.pluginId);
  if (JSON.stringify(enabledPluginIds) !== JSON.stringify(expectedEnabled)) {
    throw new PluginProtocolError('plugin catalog.enabledPluginIds does not match enabled entries');
  }
  return {
    protocol: 'spaghedag.plugins',
    version: 1,
    frozen: false,
    ...(source.projectId !== undefined ? { projectId: text(source.projectId, 'plugin catalog.projectId') } : {}),
    revision: integer(source.revision, 'plugin catalog.revision'),
    capturedAt: timestamp(source.capturedAt, 'plugin catalog.capturedAt'),
    digest: sha(source.digest, 'plugin catalog.digest'),
    entries,
    enabledPluginIds,
    warnings: array(source.warnings, 'plugin catalog.warnings', diagnostic),
    capabilities: capabilities(source.capabilities, 'plugin catalog.capabilities'),
    limits: parsedLimits,
  };
}

export function parsePluginInspection(value: unknown): PluginInspection {
  const source = object(value, 'plugin inspection');
  exact(source, [
    'protocol', 'version', 'inspectionId', 'status', 'source', 'scope', 'projectId',
    'createdAt', 'expiresAt', 'valid', 'bundleSha256', 'format', 'manifest', 'files',
    'components', 'hookDefinitions', 'hookDigest', 'diagnostics', 'consumedBy',
    'validation', 'capabilities', 'limits',
  ], 'plugin inspection');
  if (source.protocol !== 'spaghedag.plugin-inspection' || source.version !== 1) {
    throw new PluginProtocolError('plugin inspection protocol must be spaghedag.plugin-inspection version 1');
  }
  const sourcePath = object(source.source, 'plugin inspection.source');
  exact(sourcePath, ['type', 'displayPath'], 'plugin inspection.source');
  if (sourcePath.type !== 'local_directory') throw new PluginProtocolError('plugin inspection.source.type must be local_directory');
  const scope = oneOf(source.scope, ['user', 'project'] as const, 'plugin inspection.scope');
  const projectId = source.projectId === undefined ? undefined : text(source.projectId, 'plugin inspection.projectId');
  if (scope === 'project' && !projectId) throw new PluginProtocolError('project inspection requires projectId');
  if (scope === 'user' && projectId !== undefined) throw new PluginProtocolError('user inspection forbids projectId');
  const validation = object(source.validation, 'plugin inspection.validation');
  exact(validation, ['bundle', 'manifest', 'hooks', 'extensions', 'mcp', 'agentProfiles'], 'plugin inspection.validation');
  if (
    validation.bundle !== 'descriptor_captured' || validation.manifest !== 'validated'
    || validation.hooks !== 'validated' || validation.extensions !== 'deferred'
    || validation.mcp !== 'deferred' || validation.agentProfiles !== 'deferred'
  ) throw new PluginProtocolError('plugin inspection.validation differs from V1');
  let consumedBy: PluginInspection['consumedBy'];
  if (source.consumedBy !== undefined) {
    const consumed = object(source.consumedBy, 'plugin inspection.consumedBy');
    exact(consumed, ['pluginId', 'revisionId'], 'plugin inspection.consumedBy');
    consumedBy = {
      pluginId: uuid(consumed.pluginId, 'plugin inspection.consumedBy.pluginId'),
      revisionId: revisionId(consumed.revisionId, 'plugin inspection.consumedBy.revisionId'),
    };
  }
  const status = oneOf(source.status, ['ready', 'consumed', 'expired'] as const, 'plugin inspection.status');
  if (status === 'consumed' && !consumedBy) throw new PluginProtocolError('consumed inspection must identify consumedBy');
  return {
    protocol: 'spaghedag.plugin-inspection',
    version: 1,
    inspectionId: uuid(source.inspectionId, 'plugin inspection.inspectionId'),
    status,
    source: { type: 'local_directory', displayPath: text(sourcePath.displayPath, 'plugin inspection.source.displayPath') },
    scope,
    ...(projectId ? { projectId } : {}),
    createdAt: timestamp(source.createdAt, 'plugin inspection.createdAt'),
    expiresAt: timestamp(source.expiresAt, 'plugin inspection.expiresAt'),
    valid: bool(source.valid, 'plugin inspection.valid'),
    bundleSha256: sha(source.bundleSha256, 'plugin inspection.bundleSha256'),
    format: oneOf(source.format, FORMATS, 'plugin inspection.format') as PluginFormat,
    manifest: manifest(source.manifest, 'plugin inspection.manifest'),
    files: array(source.files, 'plugin inspection.files', fileManifest),
    components: array(source.components, 'plugin inspection.components', component),
    hookDefinitions: array(source.hookDefinitions, 'plugin inspection.hookDefinitions', hook),
    hookDigest: sha(source.hookDigest, 'plugin inspection.hookDigest'),
    diagnostics: array(source.diagnostics, 'plugin inspection.diagnostics', diagnostic),
    ...(consumedBy ? { consumedBy } : {}),
    validation: {
      bundle: 'descriptor_captured', manifest: 'validated', hooks: 'validated',
      extensions: 'deferred', mcp: 'deferred', agentProfiles: 'deferred',
    },
    capabilities: capabilities(source.capabilities, 'plugin inspection.capabilities'),
    limits: limits(source.limits, 'plugin inspection.limits'),
  };
}

export function parsePluginDetail(value: unknown): PluginDetailResource {
  const source = object(value, 'plugin detail');
  exact(source, ['protocol', 'version', 'catalogDigest', 'installed', 'entry', 'revisions'], 'plugin detail');
  if (source.protocol !== 'spaghedag.plugin' || source.version !== 1) {
    throw new PluginProtocolError('plugin detail protocol must be spaghedag.plugin version 1');
  }
  const installed = bool(source.installed, 'plugin detail.installed');
  const entry = source.entry === undefined ? undefined : catalogEntry(source.entry, 'plugin detail.entry');
  if (installed !== Boolean(entry)) throw new PluginProtocolError('plugin detail installed/entry state is inconsistent');
  const revisions = array(source.revisions, 'plugin detail.revisions', (value, label) => {
    const item = object(value, label);
    exact(item, ['revisionId', 'bundleSha256', 'format', 'createdAt', 'current'], label);
    return {
      revisionId: revisionId(item.revisionId, `${label}.revisionId`),
      bundleSha256: sha(item.bundleSha256, `${label}.bundleSha256`),
      format: oneOf(item.format, FORMATS, `${label}.format`) as PluginFormat,
      createdAt: timestamp(item.createdAt, `${label}.createdAt`),
      current: bool(item.current, `${label}.current`),
    };
  });
  if (new Set(revisions.map((entry) => entry.revisionId)).size !== revisions.length) {
    throw new PluginProtocolError('plugin detail.revisions contains duplicate revisionId');
  }
  if (revisions.filter((item) => item.current).length !== (installed ? 1 : 0)) {
    throw new PluginProtocolError('plugin detail current revision state is inconsistent');
  }
  return {
    protocol: 'spaghedag.plugin', version: 1,
    catalogDigest: sha(source.catalogDigest, 'plugin detail.catalogDigest'),
    installed,
    ...(entry ? { entry } : {}),
    revisions,
  };
}

export function parsePluginRevision(value: unknown): PluginRevisionResource {
  const source = object(value, 'plugin revision');
  exact(source, ['protocol', 'version', 'catalogDigest', 'installed', 'current', 'revision', 'hookTrust'], 'plugin revision');
  if (source.protocol !== 'spaghedag.plugin-revision' || source.version !== 1) {
    throw new PluginProtocolError('plugin revision protocol must be spaghedag.plugin-revision version 1');
  }
  const parsedRevision = revision(source.revision, 'plugin revision.revision');
  const installed = bool(source.installed, 'plugin revision.installed');
  const current = bool(source.current, 'plugin revision.current');
  if (current && !installed) throw new PluginProtocolError('current plugin revision must be installed');
  return {
    protocol: 'spaghedag.plugin-revision', version: 1,
    catalogDigest: sha(source.catalogDigest, 'plugin revision.catalogDigest'),
    installed,
    current,
    revision: parsedRevision,
    hookTrust: trustView(source.hookTrust, 'plugin revision.hookTrust', parsedRevision.hookDefinitions),
  };
}

function taskCapabilities(
  value: unknown,
  label: string,
  expectedHookExecution: TaskPluginCapabilities['hookExecution'],
  expectedAgentProfileExecution: TaskPluginCapabilities['agentProfileExecution'],
): TaskPluginCapabilities {
  const source = object(value, label);
  exact(source, [
    'extensionMaterialization', 'mcpMaterialization', 'hookExecution',
    'hookCoverage', 'hookCrashRecovery', 'automationHookExecution',
    'agentProfileExecution', 'hotReload',
  ], label);
  if (
    source.extensionMaterialization !== 'frozen_catalog'
    || source.mcpMaterialization !== 'frozen_catalog'
    || source.hookExecution !== expectedHookExecution
    || source.hookCoverage !== 'per_activation_path'
    || source.hookCrashRecovery !== 'no_replay_after_dispatch'
    || source.automationHookExecution !== 'disabled_for_unattended'
    || source.agentProfileExecution !== expectedAgentProfileExecution
    || source.hotReload !== false
  ) throw new PluginProtocolError(`${label} differs from task plugin V1`);
  return {
    extensionMaterialization: 'frozen_catalog', mcpMaterialization: 'frozen_catalog',
    hookExecution: expectedHookExecution,
    hookCoverage: 'per_activation_path',
    hookCrashRecovery: 'no_replay_after_dispatch',
    automationHookExecution: 'disabled_for_unattended',
    agentProfileExecution: expectedAgentProfileExecution, hotReload: false,
  };
}

function componentOutcome(value: unknown, label: string): TaskPluginComponentOutcome {
  const source = object(value, label);
  exact(source, [
    'componentId', 'kind', 'definitionSha256', 'status', 'extensionId', 'mcpServerId', 'reason',
  ], label);
  const kind = oneOf(source.kind, COMPONENT_KINDS, `${label}.kind`);
  const status = oneOf(source.status, ['materialized', 'planned', 'skipped'] as const, `${label}.status`);
  const extensionId = optionalText(source.extensionId, `${label}.extensionId`);
  const mcpServerId = source.mcpServerId === undefined ? undefined : uuid(source.mcpServerId, `${label}.mcpServerId`);
  const reason = source.reason === undefined ? undefined : oneOf(
    source.reason,
    ['invalid', 'untrusted', 'execution_unsupported', 'not_materializable'] as const,
    `${label}.reason`,
  );
  if (status === 'materialized') {
    const validIdentity = kind === 'mcp'
      ? Boolean(mcpServerId && !extensionId)
      : kind === 'agent-profile'
        ? !extensionId && !mcpServerId
        : (kind === 'skill' || kind === 'command') && Boolean(extensionId && !mcpServerId);
    if (reason || !validIdentity) {
      throw new PluginProtocolError(`${label} materialized identity is inconsistent with component kind`);
    }
  } else if (status === 'planned') {
    if (kind !== 'hook' || reason || extensionId || mcpServerId) {
      throw new PluginProtocolError(`${label} planned outcome must be a hook without materialized identity or reason`);
    }
  } else if (!reason || extensionId || mcpServerId) {
    throw new PluginProtocolError(`${label} skipped outcome must carry only a reason`);
  }
  return {
    componentId: text(source.componentId, `${label}.componentId`),
    kind,
    definitionSha256: sha(source.definitionSha256, `${label}.definitionSha256`),
    status,
    ...(extensionId ? { extensionId } : {}),
    ...(mcpServerId ? { mcpServerId } : {}),
    ...(reason ? { reason } : {}),
  };
}

function taskRevision(value: unknown, label: string): TaskPluginRevisionSnapshot {
  const source = object(value, label);
  exact(source, [
    'pluginId', 'revisionId', 'bundleSha256', 'format', 'scope', 'projectId',
    'enabledAtCapture', 'componentDigest', 'hookDigest', 'trustDigest',
    'materializationDigest', 'trustedHookIds', 'components',
  ], label);
  if (source.enabledAtCapture !== true) throw new PluginProtocolError(`${label}.enabledAtCapture must be true`);
  const scope = oneOf(source.scope, ['user', 'project'] as const, `${label}.scope`);
  const projectId = source.projectId === undefined ? undefined : text(source.projectId, `${label}.projectId`);
  if (scope === 'project' && !projectId) throw new PluginProtocolError(`${label}.projectId is required for project scope`);
  if (scope === 'user' && projectId !== undefined) throw new PluginProtocolError(`${label}.projectId is forbidden for user scope`);
  return {
    pluginId: uuid(source.pluginId, `${label}.pluginId`),
    revisionId: revisionId(source.revisionId, `${label}.revisionId`),
    bundleSha256: sha(source.bundleSha256, `${label}.bundleSha256`),
    format: oneOf(source.format, FORMATS, `${label}.format`) as PluginFormat,
    scope,
    ...(projectId ? { projectId } : {}),
    enabledAtCapture: true,
    componentDigest: sha(source.componentDigest, `${label}.componentDigest`),
    hookDigest: sha(source.hookDigest, `${label}.hookDigest`),
    trustDigest: sha(source.trustDigest, `${label}.trustDigest`),
    materializationDigest: sha(source.materializationDigest, `${label}.materializationDigest`),
    trustedHookIds: uniqueStrings(source.trustedHookIds, `${label}.trustedHookIds`),
    components: array(source.components, `${label}.components`, componentOutcome),
  };
}

export function parseTaskPluginCatalog(value: unknown): TaskPluginCatalogView {
  const source = object(value, 'task plugin catalog');
  const common = [
    'protocol', 'version', 'frozen', 'coverage', 'taskId', 'projectId', 'capturedAt',
    'sourceCatalogRevision', 'sourceCatalogDigest', 'sourcePluginDigest', 'digest', 'selectionMode',
    'selectedPluginIds', 'revisions', 'materializedExtensionIds',
    'materializedMcpServerIds', 'hooks', 'warnings', 'capabilities',
  ];
  exact(source, common, 'task plugin catalog');
  if (source.protocol !== 'spaghedag.task-plugins' || source.version !== 1) {
    throw new PluginProtocolError('task plugin catalog protocol must be spaghedag.task-plugins version 1');
  }
  const taskId = text(source.taskId, 'task plugin catalog.taskId');
  const capturedAt = timestamp(source.capturedAt, 'task plugin catalog.capturedAt');
  const digest = sha(source.digest, 'task plugin catalog.digest');
  const warnings = array(source.warnings, 'task plugin catalog.warnings', diagnostic);
  if (source.frozen === false) {
    if (
      source.coverage !== 'legacy_unavailable' || source.selectionMode !== 'legacy_unavailable'
      || source.projectId !== undefined || source.sourceCatalogRevision !== undefined
      || source.sourceCatalogDigest !== undefined || source.sourcePluginDigest !== undefined
      || !Array.isArray(source.selectedPluginIds) || source.selectedPluginIds.length !== 0
      || !Array.isArray(source.revisions) || source.revisions.length !== 0
      || !Array.isArray(source.materializedExtensionIds) || source.materializedExtensionIds.length !== 0
      || !Array.isArray(source.materializedMcpServerIds) || source.materializedMcpServerIds.length !== 0
    ) throw new PluginProtocolError('legacy task plugin catalog must be explicitly empty/unavailable');
    const parsedCapabilities = taskCapabilities(source.capabilities, 'task plugin catalog.capabilities', 'unsupported', 'unsupported');
    const hooks = parseTaskHookPlan(source.hooks, taskId);
    if (hooks.frozen) throw new PluginProtocolError('legacy task plugin catalog contains a frozen hook plan');
    return {
      protocol: 'spaghedag.task-plugins', version: 1, frozen: false,
      coverage: 'legacy_unavailable', taskId, capturedAt, digest,
      selectionMode: 'legacy_unavailable', selectedPluginIds: [], revisions: [],
      materializedExtensionIds: [], materializedMcpServerIds: [], hooks, warnings,
      capabilities: parsedCapabilities,
    } satisfies LegacyTaskPluginCatalog;
  }
  if (source.frozen !== true || source.coverage !== 'selected_only') {
    throw new PluginProtocolError('frozen task plugin catalog must have selected_only coverage');
  }
  const selectionMode = oneOf(
    source.selectionMode,
    ['default_none', 'none', 'enabled', 'explicit'] as const,
    'task plugin catalog.selectionMode',
  );
  const selectedPluginIds = uniqueStrings(source.selectedPluginIds, 'task plugin catalog.selectedPluginIds', uuid);
  const revisions = array(source.revisions, 'task plugin catalog.revisions', taskRevision);
  const sourcePluginDigest = sha(source.sourcePluginDigest, 'task plugin catalog.sourcePluginDigest');
  const hooks = parseTaskHookPlan(source.hooks, taskId);
  if (!hooks.frozen || hooks.sourcePluginDigest !== sourcePluginDigest) {
    throw new PluginProtocolError('frozen task plugin catalog hook plan/source digest is inconsistent');
  }
  const parsedCapabilities = taskCapabilities(
    source.capabilities,
    'task plugin catalog.capabilities',
    'trusted_portable_v1',
    'graph_mounted_model_review_v1',
  );
  if (parsedCapabilities.hookExecution !== hooks.capabilities.execution) {
    throw new PluginProtocolError('task plugin and hook-plan execution capabilities differ');
  }
  for (const entry of hooks.entries) {
    const revision = revisions.find((item) => item.pluginId === entry.pluginId);
    const component = revision?.components.find((item) => item.componentId === entry.hookId && item.kind === 'hook');
    if (
      !revision
      || revision.revisionId !== entry.revisionId
      || revision.bundleSha256 !== entry.bundleSha256
      || revision.trustDigest !== entry.trustDigest
      || !component
      || component.definitionSha256 !== entry.hookDefinitionDigest
    ) throw new PluginProtocolError('task hook plan entry does not match its frozen plugin revision');
    if ((entry.support === 'ready') !== (component.status === 'planned')) {
      throw new PluginProtocolError('task hook plan readiness differs from component planning evidence');
    }
    if (
      (entry.support === 'ready' && !revision.trustedHookIds.includes(entry.hookId))
      || (entry.support === 'untrusted' && revision.trustedHookIds.includes(entry.hookId))
    ) throw new PluginProtocolError('task hook plan trust differs from exact hook trust snapshot');
  }
  const hookComponents = revisions.flatMap((item) => item.components
    .filter((component) => component.kind === 'hook')
    .map((component) => `${item.pluginId}\0${component.componentId}`));
  if (
    hookComponents.length !== hooks.entries.length
    || hookComponents.some((identity) => !hooks.entries.some((entry) => `${entry.pluginId}\0${entry.hookId}` === identity))
  ) throw new PluginProtocolError('task hook plan is incomplete for frozen hook components');
  if (
    selectedPluginIds.length !== revisions.length
    || selectedPluginIds.some((id) => !revisions.some((entry) => entry.pluginId === id))
  ) {
    throw new PluginProtocolError('task plugin selected IDs and revision snapshots differ');
  }
  if ((selectionMode === 'default_none' || selectionMode === 'none') && selectedPluginIds.length !== 0) {
    throw new PluginProtocolError(`${selectionMode} task plugin selection must be empty`);
  }
  return {
    protocol: 'spaghedag.task-plugins', version: 1, frozen: true,
    coverage: 'selected_only', taskId,
    ...(source.projectId !== undefined ? { projectId: text(source.projectId, 'task plugin catalog.projectId') } : {}),
    capturedAt,
    sourceCatalogRevision: integer(source.sourceCatalogRevision, 'task plugin catalog.sourceCatalogRevision'),
    sourceCatalogDigest: sha(source.sourceCatalogDigest, 'task plugin catalog.sourceCatalogDigest'),
    sourcePluginDigest,
    digest,
    selectionMode,
    selectedPluginIds,
    revisions,
    materializedExtensionIds: uniqueStrings(source.materializedExtensionIds, 'task plugin catalog.materializedExtensionIds'),
    materializedMcpServerIds: uniqueStrings(source.materializedMcpServerIds, 'task plugin catalog.materializedMcpServerIds', uuid),
    hooks, warnings,
    capabilities: parsedCapabilities,
  } satisfies FrozenTaskPluginCatalog;
}

export function parsePluginRegistryCommandResult(value: unknown): PluginRegistryCommandResult {
  const source = object(value, 'plugin command result');
  exact(source, [
    'protocol', 'version', 'commandId', 'intentType', 'status', 'replayed',
    'revisionBefore', 'revisionAfter', 'result', 'error',
  ], 'plugin command result');
  if (source.protocol !== 'spaghedag.plugin-command-results' || source.version !== 1) {
    throw new PluginProtocolError('plugin command result protocol must be spaghedag.plugin-command-results version 1');
  }
  const intentType = oneOf(
    source.intentType,
    ['plugin.put', 'plugin.set-enabled', 'plugin.set-hook-trust', 'plugin.delete'] as const,
    'plugin command result.intentType',
  );
  const status = oneOf(source.status, ['applied', 'rejected'] as const, 'plugin command result.status');
  let result: PluginRegistryCommandResult['result'];
  if (source.result !== undefined) {
    const item = object(source.result, 'plugin command result.result');
    exact(item, ['entry', 'deletedPluginId', 'trustedHookIds'], 'plugin command result.result');
    result = {
      ...(item.entry !== undefined ? { entry: catalogEntry(item.entry, 'plugin command result.result.entry') } : {}),
      ...(item.deletedPluginId !== undefined
        ? { deletedPluginId: uuid(item.deletedPluginId, 'plugin command result.result.deletedPluginId') }
        : {}),
      ...(item.trustedHookIds !== undefined
        ? { trustedHookIds: uniqueStrings(item.trustedHookIds, 'plugin command result.result.trustedHookIds') }
        : {}),
    };
  }
  let error: PluginRegistryCommandResult['error'];
  if (source.error !== undefined) {
    const item = object(source.error, 'plugin command result.error');
    exact(item, ['code', 'message'], 'plugin command result.error');
    error = { code: text(item.code, 'plugin command result.error.code'), message: text(item.message, 'plugin command result.error.message') };
  }
  if (status === 'applied' && (!result || error)) throw new PluginProtocolError('applied plugin command must contain result and omit error');
  if (status === 'rejected' && (result || !error)) throw new PluginProtocolError('rejected plugin command must contain error and omit result');
  if (status === 'applied') {
    if (intentType === 'plugin.delete') {
      if (!result?.deletedPluginId || result.entry || result.trustedHookIds) throw new PluginProtocolError('plugin.delete result shape is invalid');
    } else if (intentType === 'plugin.set-hook-trust') {
      if (!result?.entry || !result.trustedHookIds || result.deletedPluginId) throw new PluginProtocolError('plugin.set-hook-trust result shape is invalid');
    } else if (!result?.entry || result.deletedPluginId || result.trustedHookIds) {
      throw new PluginProtocolError(`${intentType} result shape is invalid`);
    }
  }
  return {
    protocol: 'spaghedag.plugin-command-results', version: 1,
    commandId: uuid(source.commandId, 'plugin command result.commandId'),
    intentType, status,
    replayed: bool(source.replayed, 'plugin command result.replayed'),
    revisionBefore: integer(source.revisionBefore, 'plugin command result.revisionBefore'),
    revisionAfter: integer(source.revisionAfter, 'plugin command result.revisionAfter'),
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
  };
}

export function validatePluginRegistryEnvelope(value: PluginRegistryCommandEnvelope): void {
  const source = object(value, 'plugin command envelope');
  exact(source, ['protocol', 'version', 'commandId', 'expectedRevision', 'actor', 'intent'], 'plugin command envelope');
  if (source.protocol !== 'spaghedag.plugin-commands' || source.version !== 1) {
    throw new PluginProtocolError('plugin command envelope protocol is unsupported');
  }
  uuid(source.commandId, 'plugin command envelope.commandId');
  integer(source.expectedRevision, 'plugin command envelope.expectedRevision');
  text(source.actor, 'plugin command envelope.actor', { maxBytes: 256 });
  const intent = object(source.intent, 'plugin command envelope.intent');
  if (intent.type === 'plugin.put') {
    exact(intent, ['type', 'pluginId', 'inspectionId', 'expectedBundleSha256', 'enabled'], 'plugin.put intent');
    uuid(intent.pluginId, 'plugin.put intent.pluginId');
    uuid(intent.inspectionId, 'plugin.put intent.inspectionId');
    sha(intent.expectedBundleSha256, 'plugin.put intent.expectedBundleSha256');
    bool(intent.enabled, 'plugin.put intent.enabled');
    return;
  }
  if (intent.type === 'plugin.set-enabled') {
    exact(intent, ['type', 'pluginId', 'enabled'], 'plugin.set-enabled intent');
    uuid(intent.pluginId, 'plugin.set-enabled intent.pluginId');
    bool(intent.enabled, 'plugin.set-enabled intent.enabled');
    return;
  }
  if (intent.type === 'plugin.set-hook-trust') {
    exact(intent, ['type', 'pluginId', 'revisionId', 'trusted', 'hooks'], 'plugin.set-hook-trust intent');
    uuid(intent.pluginId, 'plugin.set-hook-trust intent.pluginId');
    revisionId(intent.revisionId, 'plugin.set-hook-trust intent.revisionId');
    bool(intent.trusted, 'plugin.set-hook-trust intent.trusted');
    const hooks = array(intent.hooks, 'plugin.set-hook-trust intent.hooks', (entry, label) => {
      const item = object(entry, label);
      exact(item, ['hookId', 'hookDefinitionDigest'], label);
      const hookId = text(item.hookId, `${label}.hookId`);
      if (!HOOK_RE.test(hookId)) throw new PluginProtocolError(`${label}.hookId is invalid`);
      return { hookId, hookDefinitionDigest: sha(item.hookDefinitionDigest, `${label}.hookDefinitionDigest`) };
    });
    if (hooks.length === 0 || hooks.length > 128 || new Set(hooks.map((item) => item.hookId)).size !== hooks.length) {
      throw new PluginProtocolError('plugin.set-hook-trust hooks must be a bounded non-duplicate reviewed set');
    }
    return;
  }
  if (intent.type === 'plugin.delete') {
    exact(intent, ['type', 'pluginId'], 'plugin.delete intent');
    uuid(intent.pluginId, 'plugin.delete intent.pluginId');
    return;
  }
  throw new PluginProtocolError('plugin command envelope intent is unsupported');
}

export function pluginSelectionFromCatalog(
  catalog: PluginCatalog,
  mode: PluginSelection['mode'],
  pluginIds: string[] = [],
): PluginSelection {
  const normalized = pluginIds.map((id) => id.toLowerCase());
  if (normalized.some((id) => !UUID_RE.test(id)) || new Set(normalized).size !== normalized.length) {
    throw new Error('plugin selections must be unique stable UUIDs');
  }
  if (mode === 'explicit' && normalized.length === 0) throw new Error('explicit plugin selection requires at least one stable plugin ID');
  if (mode !== 'explicit' && normalized.length > 0) throw new Error(`${mode} plugin selection does not accept explicit plugin IDs`);
  if (mode === 'none') return { mode: 'none' };
  const selected = mode === 'enabled' ? catalog.enabledPluginIds : normalized;
  if (selected.length > catalog.limits.maxSelectedPlugins) {
    throw new Error(`plugin selection exceeds server maximum ${catalog.limits.maxSelectedPlugins}`);
  }
  const byId = new Map(catalog.entries.map((entry) => [entry.pluginId, entry]));
  for (const id of selected) {
    const entry = byId.get(id);
    if (!entry) throw new Error(`plugin ${id} is not visible in catalog ${catalog.digest}`);
    if (!entry.enabled) throw new Error(`plugin ${entry.manifest.name} (${id}) is disabled`);
  }
  return mode === 'enabled'
    ? { mode: 'enabled', expectedCatalogDigest: catalog.digest }
    : { mode: 'explicit', pluginIds: selected, expectedCatalogDigest: catalog.digest };
}

export function pluginEntriesForSelection(
  catalog: PluginCatalog,
  selection: PluginSelection | undefined,
): PluginCatalogEntry[] {
  if (!selection || selection.mode === 'none') return [];
  const ids = selection.mode === 'enabled' ? catalog.enabledPluginIds : selection.pluginIds;
  const byId = new Map(catalog.entries.map((entry) => [entry.pluginId, entry]));
  return ids.map((id) => {
    const entry = byId.get(id);
    if (!entry || !entry.enabled) {
      throw new Error(`plugin ${id} is not an enabled visible candidate in catalog ${catalog.digest}`);
    }
    return entry;
  });
}

/**
 * Add selected plugin-owned Skill/command definitions for client-side selector
 * disambiguation while retaining the base extension digest as its independent
 * task.start CAS precondition.
 */
export function composedExtensionCandidates(
  base: ExtensionCatalog,
  plugins: PluginCatalog,
  selection: PluginSelection | undefined,
): ExtensionCatalog {
  const pluginEntries = pluginEntriesForSelection(plugins, selection)
    .flatMap((entry) => entry.materialization.extensionDefinitions.map((definition) => definition.entry));
  const entries = [...base.entries, ...pluginEntries];
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error('selected plugin extension stable ID collides with another visible extension');
  }
  return { ...base, entries };
}

/** Resolve explicit MCP stable IDs across independently-CAS-bound base and plugin candidates. */
export function composedExplicitMcpSelection(
  base: McpCatalog,
  plugins: PluginCatalog,
  pluginSelection: PluginSelection | undefined,
  requestedIds: string[],
): McpSelection {
  const ids = requestedIds.map((id) => id.toLowerCase());
  if (ids.length === 0 || ids.some((id) => !UUID_RE.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error('explicit MCP selection requires unique stable UUIDs');
  }
  const baseById = new Map(base.entries.map((entry) => [entry.serverId, entry]));
  const pluginServers = pluginEntriesForSelection(plugins, pluginSelection)
    .flatMap((entry) => entry.materialization.mcpDefinitions.map((definition) => definition.server));
  const pluginById = new Map(pluginServers.map((entry) => [entry.serverId, entry]));
  if (pluginById.size !== pluginServers.length) throw new Error('selected plugins contain duplicate MCP stable IDs');
  for (const id of ids) {
    if (baseById.has(id) && pluginById.has(id)) throw new Error(`plugin MCP stable ID ${id} collides with the base registry`);
    const configured = baseById.get(id);
    if (configured) {
      if (!configured.enabled) throw new Error(`MCP server ${configured.name} (${id}) is disabled`);
      if (configured.readiness.state !== 'ready') {
        throw new Error(`MCP server ${configured.name} (${id}) is ${configured.readiness.state}; readiness is not live health`);
      }
      continue;
    }
    const plugin = pluginById.get(id);
    if (!plugin) throw new Error(`MCP server ${id} is absent from base and selected-plugin candidates`);
    if (!plugin.enabled) throw new Error(`plugin MCP server ${plugin.name} (${id}) is disabled`);
  }
  const selectedNames = ids.map((id) => (baseById.get(id) ?? pluginById.get(id))!.name.toLowerCase());
  if (new Set(selectedNames).size !== selectedNames.length) {
    throw new Error('explicit MCP selection contains an ambiguous configured/plugin server name; use a non-colliding plugin configuration');
  }
  return { mode: 'explicit', serverIds: ids, expectedCatalogDigest: base.digest };
}

/** Single-line inert projection for protocol strings written outside JSON. */
export function safePluginInline(value: unknown): string {
  return JSON.stringify(typeof value === 'string' ? value : String(value)).slice(1, -1);
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

export function formatPluginCatalogHuman(catalog: PluginCatalog): string {
  const lines = [
    `LIVE plugin registry${catalog.projectId ? ` · project ${safePluginInline(catalog.projectId)}` : ''}`,
    `revision ${catalog.revision} · digest ${catalog.digest} · captured ${iso(catalog.capturedAt)}`,
    `installed ${catalog.entries.length} · enabled for future selection ${catalog.enabledPluginIds.length}`,
    'Enabled is eligibility for a future task, not task admission or execution.',
    'Skill/command/MCP definitions are validated and normalized at installation; their frozen set and digests are reverified at fresh task admission.',
    'Exact trusted hooks can execute only after selection into a fresh task and a matching lifecycle activation; enabled or trusted alone is not execution.',
    'Agent profiles do not execute. Unattended automation hook execution is disabled.',
    'No hot reload. Existing tasks retain their frozen plugin snapshot.',
  ];
  if (catalog.entries.length === 0) lines.push('(no visible installed plugins)');
  for (const entry of catalog.entries) {
    lines.push(
      `${entry.enabled ? '●' : '○'} ${safePluginInline(entry.manifest.name)} · ${entry.pluginId}`,
      `  installed · ${entry.enabled ? 'enabled' : 'disabled'} · hooks ${entry.hookTrust.state} · revision ${entry.revisionId}`,
      `  components ${entry.components.length} · materialized definitions ${entry.materialization.extensionDefinitions.length + entry.materialization.mcpDefinitions.length}`,
    );
  }
  for (const warning of catalog.warnings) {
    lines.push(`WARNING ${safePluginInline(warning.code)}: ${safePluginInline(warning.message)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatPluginInspectionHuman(inspection: PluginInspection): string {
  const lines = [
    `PLUGIN INSPECTION ${inspection.inspectionId} · ${inspection.status} · ${inspection.valid ? 'descriptor valid' : 'invalid'}`,
    `${safePluginInline(inspection.manifest.name)}${inspection.manifest.version ? ` ${safePluginInline(inspection.manifest.version)}` : ''} · ${inspection.format}`,
    `source ${safePluginInline(inspection.source.displayPath)} · scope ${inspection.scope}${inspection.projectId ? `:${safePluginInline(inspection.projectId)}` : ''}`,
    `bundle ${inspection.bundleSha256} · expires ${iso(inspection.expiresAt)}`,
    `files ${inspection.files.length} · discovered components ${inspection.components.length} · hooks ${inspection.hookDefinitions.length}`,
    'This is immutable descriptor capture, not installation, enablement, task admission, session configuration, or execution.',
    'Skill/command/MCP native validation is deferred until installation. Hook definitions are descriptor-validated here but cannot execute until exact trust and fresh-task planning.',
  ];
  for (const item of inspection.components) {
    lines.push(`  ${item.kind} ${safePluginInline(item.componentId)} · ${item.support} · ${safePluginInline(item.displayPath)}`);
  }
  for (const item of inspection.diagnostics) {
    lines.push(`${item.severity.toUpperCase()} ${safePluginInline(item.code)}: ${safePluginInline(item.message)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatPluginDetailHuman(detail: PluginDetailResource): string {
  const entry = detail.entry;
  const lines = [
    `PLUGIN ${entry ? safePluginInline(entry.manifest.name) : '(deleted registry pointer)'}`,
    `installed ${detail.installed ? 'yes' : 'no'} · catalog ${detail.catalogDigest} · immutable revisions ${detail.revisions.length}`,
  ];
  if (entry) {
    lines.push(
      `plugin ${entry.pluginId} · current revision ${entry.revisionId} · ${entry.enabled ? 'enabled for future tasks' : 'disabled'}`,
      `hook trust ${entry.hookTrust.state} (${entry.hookTrust.trustedHookIds.length}/${entry.hookDefinitions.length})`,
      `install-time validated definitions extensions ${entry.materialization.extensionDefinitions.length} · MCP ${entry.materialization.mcpDefinitions.length}`,
      'Installed/enabled/trusted are registry states; this view does not prove task admission or session configuration.',
    );
  }
  for (const item of detail.revisions) {
    lines.push(`  ${item.current ? '*' : ' '} ${item.revisionId} · ${item.format} · ${iso(item.createdAt)} · bundle ${item.bundleSha256}`);
  }
  lines.push('Trusted hooks are eligible only after fresh-task selection/planning; this registry view proves no activation. Agent profiles unsupported · hot reload unavailable.');
  return `${lines.join('\n')}\n`;
}

export function formatPluginRevisionHuman(resource: PluginRevisionResource): string {
  const value = resource.revision;
  const lines = [
    `PLUGIN REVISION ${value.revisionId} · plugin ${value.pluginId}`,
    `installed ${resource.installed ? 'yes' : 'no'} · current ${resource.current ? 'yes' : 'no'} · format ${value.format}`,
    `${safePluginInline(value.manifest.name)} · bundle ${value.bundleSha256}`,
    `components ${value.components.length} · install-time validated extensions ${value.materialization.extensionDefinitions.length} · MCP ${value.materialization.mcpDefinitions.length}`
      + ` · Agent Profiles ${value.materialization.parserVersion === 'spaghedag.plugin-components/2' ? value.materialization.agentProfileDefinitions.length : 0}`,
    `hook trust ${resource.hookTrust.state} · reviewed exact definitions ${resource.hookTrust.bindings.length}`,
  ];
  for (const hook of value.hookDefinitions) {
    lines.push(`  hook ${safePluginInline(hook.hookId)} · ${safePluginInline(hook.event)} · ${hook.valid ? 'valid' : 'invalid'} · trust ${resource.hookTrust.trustedHookIds.includes(hook.hookId) ? 'trusted' : 'not trusted'}`);
  }
  lines.push('Immutable registry bytes/definitions only. Hook trust proves no activation. Agent Profiles require an exact control-reachable graph mount plus fresh-task plugin/profile admission.');
  return `${lines.join('\n')}\n`;
}

export function formatTaskPluginCatalogHuman(catalog: TaskPluginCatalogView): string {
  if (!catalog.frozen) {
    return [
      `LEGACY plugin snapshot unavailable · task ${safePluginInline(catalog.taskId)}`,
      `digest ${catalog.digest} · captured ${iso(catalog.capturedAt)}`,
      'This task predates frozen plugin evidence; no plugin admission or execution is claimed.',
      'Hook execution unavailable for this legacy snapshot · agent-profile execution unsupported · hot reload unavailable.',
      '',
    ].join('\n');
  }
  const lines = [
    `FROZEN task plugin snapshot · task ${safePluginInline(catalog.taskId)} · mode ${catalog.selectionMode}`,
    `digest ${catalog.digest} · source plugin ${catalog.sourcePluginDigest} · source catalog ${catalog.sourceCatalogDigest} @ revision ${catalog.sourceCatalogRevision}`,
    `selected/admitted revisions ${catalog.revisions.length} · materialized extensions ${catalog.materializedExtensionIds.length} · materialized MCP ${catalog.materializedMcpServerIds.length}`,
    'Task admission reverified the immutable definition set and digests; this does not mean a component executed.',
    'Snapshot is selected-only and immutable. It does not hot reload from the live registry.',
  ];
  for (const entry of catalog.revisions) {
    const materialized = entry.components.filter((item) => item.status === 'materialized').length;
    const planned = entry.components.filter((item) => item.status === 'planned').length;
    const skipped = entry.components.filter((item) => item.status === 'skipped').length;
    lines.push(
      `  ${entry.pluginId} · ${entry.revisionId} · enabled at capture · materialized ${materialized} · planned hooks ${planned} · skipped ${skipped}`,
      `    hook trust snapshot ${entry.trustedHookIds.length} exact definitions; activation evidence is separate`,
    );
  }
  lines.push(
    `Hook plan ${catalog.hooks.hookPlanDigest} · ${catalog.hooks.entries.filter((entry) => entry.support === 'ready').length} ready of ${catalog.hooks.entries.length}`,
    'Trusted/planned is not executed. Inspect `task hooks` and activation evidence. Required uncertainty can only be resolved by stopping the task.',
    'Unattended automation hooks disabled · Agent Profiles use graph-mounted model/review lanes only · no hot reload.',
  );
  return `${lines.join('\n')}\n`;
}

export function parsePluginSessionConfigurationEvent(
  value: unknown,
): Extract<WsEvent, { type: 'plugin-session-configuration' }> {
  const source = object(value, 'plugin-session-configuration event');
  exact(source, [
    'type', 'phase', 'taskId', 'pluginDigest', 'sourcePluginDigest', 'hookPlanDigest', 'sourceCatalogDigest',
    'extensionCatalogDigest', 'mcpCatalogDigest', 'selectionMode', 'selectedPluginIds',
    'revisions', 'materializedExtensionIds', 'materializedMcpServerIds',
    'plannedHookIds', 'skippedComponents', 'capabilities', 'reason', 'ts',
  ], 'plugin-session-configuration event');
  if (source.type !== 'plugin-session-configuration') throw new PluginProtocolError('event type is not plugin-session-configuration');
  const revisions = array(source.revisions, 'plugin-session-configuration event.revisions', (entry, label) => {
    const item = object(entry, label);
    exact(item, [
      'pluginId', 'revisionId', 'bundleSha256', 'componentDigest', 'hookDigest',
      'trustDigest', 'materializationDigest',
    ], label);
    return {
      pluginId: uuid(item.pluginId, `${label}.pluginId`),
      revisionId: revisionId(item.revisionId, `${label}.revisionId`),
      bundleSha256: sha(item.bundleSha256, `${label}.bundleSha256`),
      componentDigest: sha(item.componentDigest, `${label}.componentDigest`),
      hookDigest: sha(item.hookDigest, `${label}.hookDigest`),
      trustDigest: sha(item.trustDigest, `${label}.trustDigest`),
      materializationDigest: sha(item.materializationDigest, `${label}.materializationDigest`),
    };
  });
  const skippedComponents = array(source.skippedComponents, 'plugin-session-configuration event.skippedComponents', (entry, label) => {
    const item = object(entry, label);
    exact(item, ['componentId', 'kind', 'reason'], label);
    return {
      componentId: text(item.componentId, `${label}.componentId`),
      kind: oneOf(item.kind, ['hook', 'agent-profile'] as const, `${label}.kind`),
      reason: oneOf(item.reason, ['invalid', 'untrusted', 'execution_unsupported', 'not_materializable'] as const, `${label}.reason`),
    };
  });
  return {
    type: 'plugin-session-configuration',
    phase: oneOf(source.phase, ['prepared', 'activated', 'failed'] as const, 'plugin-session-configuration event.phase'),
    taskId: text(source.taskId, 'plugin-session-configuration event.taskId'),
    pluginDigest: sha(source.pluginDigest, 'plugin-session-configuration event.pluginDigest'),
    sourcePluginDigest: sha(source.sourcePluginDigest, 'plugin-session-configuration event.sourcePluginDigest'),
    hookPlanDigest: sha(source.hookPlanDigest, 'plugin-session-configuration event.hookPlanDigest'),
    sourceCatalogDigest: sha(source.sourceCatalogDigest, 'plugin-session-configuration event.sourceCatalogDigest'),
    extensionCatalogDigest: sha(source.extensionCatalogDigest, 'plugin-session-configuration event.extensionCatalogDigest'),
    mcpCatalogDigest: sha(source.mcpCatalogDigest, 'plugin-session-configuration event.mcpCatalogDigest'),
    selectionMode: oneOf(source.selectionMode, ['default_none', 'none', 'enabled', 'explicit'] as const, 'plugin-session-configuration event.selectionMode'),
    selectedPluginIds: uniqueStrings(source.selectedPluginIds, 'plugin-session-configuration event.selectedPluginIds', uuid),
    revisions,
    materializedExtensionIds: uniqueStrings(source.materializedExtensionIds, 'plugin-session-configuration event.materializedExtensionIds'),
    materializedMcpServerIds: uniqueStrings(source.materializedMcpServerIds, 'plugin-session-configuration event.materializedMcpServerIds', uuid),
    plannedHookIds: uniqueStrings(source.plannedHookIds, 'plugin-session-configuration event.plannedHookIds', hookIdentifier),
    skippedComponents,
    capabilities: taskCapabilities(
      source.capabilities,
      'plugin-session-configuration event.capabilities',
      'trusted_portable_v1',
      'graph_mounted_model_review_v1',
    ),
    reason: text(source.reason, 'plugin-session-configuration event.reason'),
    ts: timestamp(source.ts, 'plugin-session-configuration event.ts'),
  };
}

export function formatPluginSessionConfigurationHuman(value: unknown): string[] {
  const event = parsePluginSessionConfigurationEvent(value);
  const lines = [
    `Plugin session configuration ${event.phase} · task ${safePluginInline(event.taskId)} · mode ${event.selectionMode}`,
    `plugin digest ${event.pluginDigest}`,
    `source plugin ${event.sourcePluginDigest} · hook plan ${event.hookPlanDigest}`,
    `source catalog ${event.sourceCatalogDigest}`,
    `composed extension catalog ${event.extensionCatalogDigest} · MCP catalog ${event.mcpCatalogDigest}`,
    `selected revisions ${event.revisions.length} · materialized extensions ${event.materializedExtensionIds.length} · materialized MCP ${event.materializedMcpServerIds.length} · planned hooks ${event.plannedHookIds.length}`,
  ];
  for (const item of event.revisions) lines.push(`revision ${item.pluginId} · ${item.revisionId} · materialization ${item.materializationDigest}`);
  for (const item of event.skippedComponents) lines.push(`skipped ${item.kind} ${safePluginInline(item.componentId)} · ${item.reason}`);
  lines.push(
    `hook execution ${event.capabilities.hookExecution} · per-activation coverage · crash ${event.capabilities.hookCrashRecovery}`,
    `unattended automation hooks ${event.capabilities.automationHookExecution} · agent profiles ${event.capabilities.agentProfileExecution} · hot reload ${event.capabilities.hotReload ? 'yes' : 'no'}`,
    `reason: ${safePluginInline(event.reason)}`,
    `timestamp ${event.ts}`,
  );
  return lines;
}
