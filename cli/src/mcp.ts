import { isAbsolute } from 'node:path';
import type {
  McpCatalog,
  McpEnvironmentBinding,
  McpHeaderBinding,
  McpRegistryCommandEnvelope,
  McpRegistryCommandResult,
  McpSelection,
  McpServerDetail,
  McpServerEntry,
  McpServerInput,
  McpServerTransport,
  PluginComponentOwner,
  WsEvent,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const INLINE_CREDENTIAL_ARG_RE = /^--?(?:api[-_]?key|token|secret|password|authorization|credential)(?:$|[=:])/i;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MCP_V1_LIMITS = {
  maxNameBytes: 64,
  maxArgs: 64,
  maxArgBytes: 2_048,
  maxBindings: 32,
  maxUrlBytes: 4_096,
  maxCommandBytes: 4_096,
  maxProjectIdBytes: 256,
  maxActorBytes: 256,
} as const;

export const MCP_COLOR = '#45c7d6';

export class McpProtocolError extends Error {
  constructor(message: string) {
    super(`invalid SpagheDAG MCP v1 response: ${message}`);
    this.name = 'McpProtocolError';
  }
}

/** Single-line inert projection for protocol strings written outside JSON. */
function safeInline(value: unknown): string {
  return JSON.stringify(typeof value === 'string' ? value : String(value)).slice(1, -1);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new McpProtocolError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra) throw new McpProtocolError(`${label} contains unsupported field ${extra}`);
}

function text(
  value: unknown,
  label: string,
  options: { nonempty?: boolean; maxBytes?: number } = {},
): string {
  if (typeof value !== 'string' || (options.nonempty !== false && !value)) {
    throw new McpProtocolError(`${label} must be a non-empty string`);
  }
  if (UNSAFE_CONTROL_RE.test(value)) {
    throw new McpProtocolError(`${label} contains unsafe control characters`);
  }
  if (options.maxBytes !== undefined && Buffer.byteLength(value, 'utf8') > options.maxBytes) {
    throw new McpProtocolError(`${label} exceeds ${options.maxBytes} UTF-8 bytes`);
  }
  return value;
}

function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : text(value, label);
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new McpProtocolError(`${label} must be boolean`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new McpProtocolError(`${label} must be a safe integer >= ${minimum}`);
  }
  return Number(value);
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DATE_MS) {
    throw new McpProtocolError(`${label} must be a non-negative epoch-millisecond number`);
  }
  return value;
}

function uuid(value: unknown, label: string): string {
  const result = text(value, label);
  if (!UUID_RE.test(result) || result !== result.toLowerCase()) {
    throw new McpProtocolError(`${label} must be a lowercase canonical UUID`);
  }
  return result;
}

function sha(value: unknown, label: string): string {
  const result = text(value, label);
  if (!SHA_RE.test(result)) throw new McpProtocolError(`${label} must be lowercase SHA-256 hex`);
  return result;
}

function stringArray(
  value: unknown,
  label: string,
  item: (value: unknown, label: string) => string = text,
): string[] {
  if (!Array.isArray(value)) throw new McpProtocolError(`${label} must be an array`);
  const result = value.map((entry, index) => item(entry, `${label}[${index}]`));
  if (new Set(result).size !== result.length) {
    throw new McpProtocolError(`${label} must not contain duplicates`);
  }
  return result;
}

function environmentReference(value: unknown, label: string): { kind: 'environment'; variable: string } {
  const source = record(value, label);
  exactKeys(source, ['kind', 'variable'], label);
  if (source.kind !== 'environment') {
    throw new McpProtocolError(`${label}.kind must be environment`);
  }
  const variable = text(source.variable, `${label}.variable`);
  if (!ENV_RE.test(variable)) {
    throw new McpProtocolError(`${label}.variable must be an environment-variable name`);
  }
  return { kind: 'environment', variable };
}

function environmentBindings(value: unknown, label: string): McpEnvironmentBinding[] {
  if (!Array.isArray(value) || value.length > MCP_V1_LIMITS.maxBindings) {
    throw new McpProtocolError(`${label} must contain at most ${MCP_V1_LIMITS.maxBindings} bindings`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const item = record(entry, `${label}[${index}]`);
    exactKeys(item, ['name', 'source', 'required'], `${label}[${index}]`);
    const name = text(item.name, `${label}[${index}].name`);
    if (!ENV_RE.test(name) || seen.has(name)) {
      throw new McpProtocolError(`${label}[${index}].name is invalid or duplicated`);
    }
    seen.add(name);
    return {
      name,
      source: environmentReference(item.source, `${label}[${index}].source`),
      required: bool(item.required, `${label}[${index}].required`),
    };
  });
}

function headerBindings(value: unknown, label: string): McpHeaderBinding[] {
  if (!Array.isArray(value) || value.length > MCP_V1_LIMITS.maxBindings) {
    throw new McpProtocolError(`${label} must contain at most ${MCP_V1_LIMITS.maxBindings} bindings`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const item = record(entry, `${label}[${index}]`);
    exactKeys(item, ['name', 'source', 'required'], `${label}[${index}]`);
    const name = text(item.name, `${label}[${index}].name`);
    const key = name.toLowerCase();
    if (!HEADER_RE.test(name) || seen.has(key)) {
      throw new McpProtocolError(`${label}[${index}].name is invalid or duplicated`);
    }
    seen.add(key);
    return {
      name,
      source: environmentReference(item.source, `${label}[${index}].source`),
      required: bool(item.required, `${label}[${index}].required`),
    };
  });
}

function transport(value: unknown, label: string): McpServerInput['transport'] {
  const source = record(value, label);
  if (source.type === 'stdio') {
    exactKeys(source, ['type', 'command', 'args', 'env'], label);
    const command = text(source.command, `${label}.command`, { maxBytes: MCP_V1_LIMITS.maxCommandBytes });
    if (!isAbsolute(command)) throw new McpProtocolError(`${label}.command must be absolute`);
    if (!Array.isArray(source.args) || source.args.length > MCP_V1_LIMITS.maxArgs) {
      throw new McpProtocolError(`${label}.args must contain at most ${MCP_V1_LIMITS.maxArgs} values`);
    }
    const args = stringArray(source.args, `${label}.args`, (item, itemLabel) => (
      text(item, itemLabel, { nonempty: false, maxBytes: MCP_V1_LIMITS.maxArgBytes })
    ));
    if (args.some((arg) => INLINE_CREDENTIAL_ARG_RE.test(arg))) {
      throw new McpProtocolError(`${label}.args appears to contain an inline credential; use an environment binding`);
    }
    return { type: 'stdio', command, args, env: environmentBindings(source.env, `${label}.env`) };
  }
  if (source.type !== 'http' && source.type !== 'sse') {
    throw new McpProtocolError(`${label}.type must be stdio, http, or sse`);
  }
  exactKeys(source, ['type', 'url', 'headers'], label);
  const rawUrl = text(source.url, `${label}.url`, { maxBytes: MCP_V1_LIMITS.maxUrlBytes });
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpProtocolError(`${label}.url must be a valid URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new McpProtocolError(`${label}.url must be credential-free HTTP(S) without a query or fragment`);
  }
  return {
    type: source.type,
    url: rawUrl,
    headers: headerBindings(source.headers, `${label}.headers`),
  };
}

export function parseMcpServerInput(value: unknown, label = 'server'): McpServerInput {
  const source = record(value, label);
  const allowed = ['serverId', 'name', 'scope', 'projectId', 'enabled', 'transport', 'timeoutMs'];
  exactKeys(source, allowed, label);
  const serverId = uuid(source.serverId, `${label}.serverId`);
  const name = text(source.name, `${label}.name`, { maxBytes: MCP_V1_LIMITS.maxNameBytes });
  if (!NAME_RE.test(name)) throw new McpProtocolError(`${label}.name is invalid`);
  if (name.toLowerCase() === 'spaghedag-browser') {
    throw new McpProtocolError(`${label}.name is reserved for the built-in browser bridge`);
  }
  if (source.scope !== 'user' && source.scope !== 'project') {
    throw new McpProtocolError(`${label}.scope must be user or project`);
  }
  const projectId = source.projectId === undefined
    ? undefined
    : text(source.projectId, `${label}.projectId`, { maxBytes: MCP_V1_LIMITS.maxProjectIdBytes });
  if (source.scope === 'project' && !projectId) {
    throw new McpProtocolError(`${label}.projectId is required for project scope`);
  }
  if (source.scope === 'user' && projectId !== undefined) {
    throw new McpProtocolError(`${label}.projectId is forbidden for user scope`);
  }
  const timeoutMs = integer(source.timeoutMs, `${label}.timeoutMs`, 1_000);
  if (timeoutMs > 120_000) throw new McpProtocolError(`${label}.timeoutMs exceeds 120000`);
  return {
    serverId,
    name,
    scope: source.scope,
    ...(projectId ? { projectId } : {}),
    enabled: bool(source.enabled, `${label}.enabled`),
    transport: transport(source.transport, `${label}.transport`),
    timeoutMs,
  };
}

export function parseMcpServerEntry(value: unknown, label = 'server'): McpServerEntry {
  const source = record(value, label);
  exactKeys(source, [
    'serverId', 'name', 'scope', 'projectId', 'enabled', 'transport', 'timeoutMs',
    'source', 'owner', 'serverRevision', 'configDigest', 'readiness', 'createdAt', 'updatedAt',
  ], label);
  const base = parseMcpServerInput(Object.fromEntries(
    Object.entries(source).filter(([key]) => [
      'serverId', 'name', 'scope', 'projectId', 'enabled', 'transport', 'timeoutMs',
    ].includes(key)),
  ), label);
  if (source.source !== 'configured' && source.source !== 'plugin') {
    throw new McpProtocolError(`${label}.source must be configured or plugin`);
  }
  let owner: PluginComponentOwner | undefined;
  if (source.owner !== undefined) {
    const candidate = record(source.owner, `${label}.owner`);
    exactKeys(candidate, ['type', 'pluginId', 'revisionId'], `${label}.owner`);
    if (candidate.type !== 'plugin') throw new McpProtocolError(`${label}.owner.type must be plugin`);
    owner = {
      type: 'plugin',
      pluginId: uuid(candidate.pluginId, `${label}.owner.pluginId`),
      revisionId: text(candidate.revisionId, `${label}.owner.revisionId`),
    };
  }
  if (source.source === 'plugin' && !owner) {
    throw new McpProtocolError(`${label}.owner is required for plugin source`);
  }
  if (source.source === 'configured' && owner) {
    throw new McpProtocolError(`${label}.owner is forbidden for configured source`);
  }
  const readiness = record(source.readiness, `${label}.readiness`);
  exactKeys(readiness, [
    'state', 'missingEnvironmentVariables', 'evidence', 'checkedAt', 'reason',
  ], `${label}.readiness`);
  if (!['ready', 'missing_credentials', 'invalid', 'unsupported_transport'].includes(String(readiness.state))) {
    throw new McpProtocolError(`${label}.readiness.state is unsupported`);
  }
  if (readiness.evidence !== 'static_validation' && readiness.evidence !== 'adapter_admission') {
    throw new McpProtocolError(`${label}.readiness.evidence is unsupported`);
  }
  const missingEnvironmentVariables = stringArray(
    readiness.missingEnvironmentVariables,
    `${label}.readiness.missingEnvironmentVariables`,
    (item, itemLabel) => {
      const variable = text(item, itemLabel);
      if (!ENV_RE.test(variable)) throw new McpProtocolError(`${itemLabel} is invalid`);
      return variable;
    },
  );
  return {
    ...base,
    source: source.source,
    ...(owner ? { owner } : {}),
    serverRevision: integer(source.serverRevision, `${label}.serverRevision`, 1),
    configDigest: sha(source.configDigest, `${label}.configDigest`),
    readiness: {
      state: readiness.state as McpServerEntry['readiness']['state'],
      missingEnvironmentVariables,
      evidence: readiness.evidence,
      checkedAt: timestamp(readiness.checkedAt, `${label}.readiness.checkedAt`),
      ...(readiness.reason !== undefined
        ? { reason: text(readiness.reason, `${label}.readiness.reason`) }
        : {}),
    },
    createdAt: timestamp(source.createdAt, `${label}.createdAt`),
    updatedAt: timestamp(source.updatedAt, `${label}.updatedAt`),
  };
}

function catalogLimits(value: unknown): McpCatalog['limits'] {
  const source = record(value, 'catalog.limits');
  const keys = [
    'maxServers', 'maxSelectedServers', 'maxNameBytes', 'maxArgs', 'maxArgBytes',
    'maxBindings', 'maxUrlBytes',
  ];
  exactKeys(source, keys, 'catalog.limits');
  return Object.fromEntries(keys.map((key) => [key, integer(source[key], `catalog.limits.${key}`, 1)])) as unknown as McpCatalog['limits'];
}

export function parseMcpCatalog(value: unknown): McpCatalog {
  const source = record(value, 'catalog');
  exactKeys(source, [
    'protocol', 'version', 'frozen', 'taskId', 'projectId', 'revision', 'capturedAt',
    'digest', 'entries', 'selectedServerIds', 'conflicts', 'warnings', 'capabilities', 'limits',
  ], 'catalog');
  if (source.protocol !== 'spaghedag.mcp-catalog' || source.version !== 1) {
    throw new McpProtocolError('catalog protocol must be spaghedag.mcp-catalog version 1');
  }
  const frozen = bool(source.frozen, 'catalog.frozen');
  const taskId = optionalText(source.taskId, 'catalog.taskId');
  const projectId = optionalText(source.projectId, 'catalog.projectId');
  if (frozen && !taskId) throw new McpProtocolError('frozen catalog must identify its taskId');
  if (!Array.isArray(source.entries)) throw new McpProtocolError('catalog.entries must be an array');
  const limits = catalogLimits(source.limits);
  const entries = source.entries.map((entry, index) => parseMcpServerEntry(entry, `catalog.entries[${index}]`));
  if (entries.length > limits.maxServers) throw new McpProtocolError('catalog.entries exceeds maxServers');
  for (const [index, entry] of entries.entries()) {
    if (Buffer.byteLength(entry.name, 'utf8') > limits.maxNameBytes) {
      throw new McpProtocolError(`catalog.entries[${index}].name exceeds catalog maxNameBytes`);
    }
    if (entry.transport.type === 'stdio') {
      if (entry.transport.args.length > limits.maxArgs) {
        throw new McpProtocolError(`catalog.entries[${index}].transport.args exceeds catalog maxArgs`);
      }
      if (entry.transport.args.some((arg) => Buffer.byteLength(arg, 'utf8') > limits.maxArgBytes)) {
        throw new McpProtocolError(`catalog.entries[${index}].transport.args exceeds catalog maxArgBytes`);
      }
      if (entry.transport.env.length > limits.maxBindings) {
        throw new McpProtocolError(`catalog.entries[${index}].transport.env exceeds catalog maxBindings`);
      }
    } else {
      if (Buffer.byteLength(entry.transport.url, 'utf8') > limits.maxUrlBytes) {
        throw new McpProtocolError(`catalog.entries[${index}].transport.url exceeds catalog maxUrlBytes`);
      }
      if (entry.transport.headers.length > limits.maxBindings) {
        throw new McpProtocolError(`catalog.entries[${index}].transport.headers exceeds catalog maxBindings`);
      }
    }
  }
  const byId = new Map(entries.map((entry) => [entry.serverId, entry]));
  if (byId.size !== entries.length) throw new McpProtocolError('catalog.entries contains duplicate serverId');
  const selectedServerIds = stringArray(source.selectedServerIds, 'catalog.selectedServerIds', uuid);
  if (selectedServerIds.length > limits.maxSelectedServers) {
    throw new McpProtocolError('catalog.selectedServerIds exceeds maxSelectedServers');
  }
  for (const serverId of selectedServerIds) {
    if (!byId.has(serverId)) throw new McpProtocolError(`selected MCP server ${serverId} is absent from entries`);
  }
  if (!Array.isArray(source.conflicts)) throw new McpProtocolError('catalog.conflicts must be an array');
  const conflicts = source.conflicts.map((conflict, index) => {
    const item = record(conflict, `catalog.conflicts[${index}]`);
    exactKeys(item, ['name', 'serverIds', 'resolution', 'reason'], `catalog.conflicts[${index}]`);
    if (item.resolution !== 'stable-id-required') {
      throw new McpProtocolError(`catalog.conflicts[${index}].resolution is unsupported`);
    }
    const serverIds = stringArray(item.serverIds, `catalog.conflicts[${index}].serverIds`, uuid);
    if (serverIds.length < 2 || serverIds.some((id) => !byId.has(id))) {
      throw new McpProtocolError(`catalog.conflicts[${index}] must identify visible servers`);
    }
    return {
      name: text(item.name, `catalog.conflicts[${index}].name`),
      serverIds,
      resolution: 'stable-id-required' as const,
      reason: text(item.reason, `catalog.conflicts[${index}].reason`),
    };
  });
  if (!Array.isArray(source.warnings)) throw new McpProtocolError('catalog.warnings must be an array');
  const warnings = source.warnings.map((warning, index) => {
    const item = record(warning, `catalog.warnings[${index}]`);
    exactKeys(item, ['code', 'message', 'serverId'], `catalog.warnings[${index}]`);
    return {
      code: text(item.code, `catalog.warnings[${index}].code`),
      message: text(item.message, `catalog.warnings[${index}].message`),
      ...(item.serverId !== undefined ? { serverId: uuid(item.serverId, `catalog.warnings[${index}].serverId`) } : {}),
    };
  });
  for (const [index, warning] of warnings.entries()) {
    if (warning.serverId && !byId.has(warning.serverId)) {
      throw new McpProtocolError(`catalog.warnings[${index}].serverId is absent from visible entries`);
    }
  }
  const capabilities = record(source.capabilities, 'catalog.capabilities');
  exactKeys(capabilities, [
    'transports', 'oauth', 'credentialStorage', 'toolPolicyEnforcement', 'liveHealthProbe',
  ], 'catalog.capabilities');
  const transports = stringArray(capabilities.transports, 'catalog.capabilities.transports');
  if (transports.some((item) => !['stdio', 'http', 'sse'].includes(item))) {
    throw new McpProtocolError('catalog.capabilities.transports contains an unsupported transport');
  }
  if (
    capabilities.oauth !== 'unsupported'
    || capabilities.credentialStorage !== 'environment_references'
    || capabilities.toolPolicyEnforcement !== 'provider_managed_unverified'
    || capabilities.liveHealthProbe !== false
  ) {
    throw new McpProtocolError('catalog capability truth differs from MCP V1');
  }
  return {
    protocol: 'spaghedag.mcp-catalog',
    version: 1,
    frozen,
    ...(taskId ? { taskId } : {}),
    ...(projectId ? { projectId } : {}),
    revision: integer(source.revision, 'catalog.revision'),
    capturedAt: timestamp(source.capturedAt, 'catalog.capturedAt'),
    digest: sha(source.digest, 'catalog.digest'),
    entries,
    selectedServerIds,
    conflicts,
    warnings,
    capabilities: {
      transports: transports as McpServerTransport[],
      oauth: 'unsupported',
      credentialStorage: 'environment_references',
      toolPolicyEnforcement: 'provider_managed_unverified',
      liveHealthProbe: false,
    },
    limits,
  };
}

export function parseMcpServerDetail(value: unknown): McpServerDetail {
  const source = record(value, 'MCP server detail');
  exactKeys(source, ['protocol', 'version', 'catalogDigest', 'server'], 'MCP server detail');
  if (source.protocol !== 'spaghedag.mcp-server' || source.version !== 1) {
    throw new McpProtocolError('server detail protocol must be spaghedag.mcp-server version 1');
  }
  return {
    protocol: 'spaghedag.mcp-server',
    version: 1,
    catalogDigest: sha(source.catalogDigest, 'MCP server detail.catalogDigest'),
    server: parseMcpServerEntry(source.server, 'MCP server detail.server'),
  };
}

export function parseMcpRegistryCommandResult(value: unknown): McpRegistryCommandResult {
  const source = record(value, 'MCP command result');
  exactKeys(source, [
    'protocol', 'version', 'commandId', 'intentType', 'status', 'replayed',
    'revisionBefore', 'revisionAfter', 'result', 'error',
  ], 'MCP command result');
  if (source.protocol !== 'spaghedag.mcp-command-results' || source.version !== 1) {
    throw new McpProtocolError('command result protocol must be spaghedag.mcp-command-results version 1');
  }
  if (!['mcp.put', 'mcp.set-enabled', 'mcp.delete'].includes(String(source.intentType))) {
    throw new McpProtocolError('MCP command result intentType is unsupported');
  }
  if (source.status !== 'applied' && source.status !== 'rejected') {
    throw new McpProtocolError('MCP command result status must be applied or rejected');
  }
  let result: McpRegistryCommandResult['result'];
  if (source.result !== undefined) {
    const item = record(source.result, 'MCP command result.result');
    exactKeys(item, ['server', 'deletedServerId'], 'MCP command result.result');
    result = {
      ...(item.server !== undefined ? { server: parseMcpServerEntry(item.server, 'MCP command result.result.server') } : {}),
      ...(item.deletedServerId !== undefined
        ? { deletedServerId: uuid(item.deletedServerId, 'MCP command result.result.deletedServerId') }
        : {}),
    };
  }
  let error: McpRegistryCommandResult['error'];
  if (source.error !== undefined) {
    const item = record(source.error, 'MCP command result.error');
    exactKeys(item, ['code', 'message'], 'MCP command result.error');
    error = {
      code: text(item.code, 'MCP command result.error.code'),
      message: text(item.message, 'MCP command result.error.message'),
    };
  }
  if (source.status === 'applied' && (!result || error)) {
    throw new McpProtocolError('applied MCP command result must contain result and omit error');
  }
  if (source.status === 'rejected' && (result || !error)) {
    throw new McpProtocolError('rejected MCP command result must contain error and omit result');
  }
  if (source.intentType === 'mcp.delete' && source.status === 'applied') {
    if (!result?.deletedServerId || result.server) {
      throw new McpProtocolError('applied mcp.delete must contain only deletedServerId');
    }
  } else if (source.status === 'applied' && (!result?.server || result.deletedServerId)) {
    throw new McpProtocolError('applied MCP put/set-enabled must contain only server');
  }
  return {
    protocol: 'spaghedag.mcp-command-results',
    version: 1,
    commandId: uuid(source.commandId, 'MCP command result.commandId'),
    intentType: source.intentType as McpRegistryCommandResult['intentType'],
    status: source.status,
    replayed: bool(source.replayed, 'MCP command result.replayed'),
    revisionBefore: integer(source.revisionBefore, 'MCP command result.revisionBefore'),
    revisionAfter: integer(source.revisionAfter, 'MCP command result.revisionAfter'),
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
  };
}

export function mcpSelectionFromCatalog(
  catalog: McpCatalog,
  mode: McpSelection['mode'],
  serverIds: string[] = [],
): McpSelection {
  if (catalog.frozen) throw new Error('new-task MCP selection requires a live catalog');
  const normalized = serverIds.map((id) => id.toLowerCase());
  if (normalized.some((id) => !UUID_RE.test(id)) || new Set(normalized).size !== normalized.length) {
    throw new Error('MCP server selections must be unique stable UUIDs');
  }
  if (mode === 'explicit' && normalized.length === 0) {
    throw new Error('explicit MCP selection requires at least one stable server ID');
  }
  if (mode !== 'explicit' && normalized.length > 0) {
    throw new Error(`${mode} MCP selection does not accept explicit server IDs`);
  }
  const selectedIds = mode === 'none'
    ? []
    : mode === 'explicit'
      ? normalized
      : catalog.entries.filter((entry) => entry.enabled).map((entry) => entry.serverId);
  if (selectedIds.length > catalog.limits.maxSelectedServers) {
    throw new Error(`MCP selection exceeds server maximum ${catalog.limits.maxSelectedServers}`);
  }
  const byId = new Map(catalog.entries.map((entry) => [entry.serverId, entry]));
  const selected = selectedIds.map((serverId) => {
    const entry = byId.get(serverId);
    if (!entry) throw new Error(`MCP server ${serverId} is not visible in catalog ${catalog.digest}`);
    if (!entry.enabled) throw new Error(`MCP server ${entry.name} (${serverId}) is disabled`);
    if (entry.readiness.state !== 'ready') {
      throw new Error(
        `MCP server ${entry.name} (${serverId}) is ${entry.readiness.state}; `
          + 'readiness is configuration evidence, not a live health claim',
      );
    }
    return entry;
  });
  const names = new Map<string, string>();
  for (const entry of selected) {
    const key = entry.name.toLowerCase();
    const prior = names.get(key);
    if (prior) {
      throw new Error(`MCP name ${entry.name} is ambiguous between stable IDs ${prior} and ${entry.serverId}`);
    }
    names.set(key, entry.serverId);
  }
  return {
    mode,
    ...(mode === 'explicit' ? { serverIds: selectedIds } : {}),
    expectedCatalogDigest: catalog.digest,
  };
}

function bindingLine(binding: McpEnvironmentBinding | McpHeaderBinding): string {
  return `${safeInline(binding.name)} <- environment:${safeInline(binding.source.variable)}`
    + `${binding.required ? ' (required)' : ' (optional)'}`;
}

export function formatMcpCatalogHuman(catalog: McpCatalog): string {
  const kind = catalog.frozen ? 'FROZEN' : catalog.taskId ? 'LEGACY/UNFROZEN' : 'LIVE';
  const lines = [
    `${kind} MCP catalog${catalog.taskId ? ` · task ${safeInline(catalog.taskId)}` : ''}${catalog.projectId ? ` · project ${safeInline(catalog.projectId)}` : ''}`,
    `revision ${catalog.revision} · digest ${catalog.digest} · captured ${new Date(catalog.capturedAt).toISOString()}`,
    `selected ${catalog.selectedServerIds.length}/${catalog.entries.length} · transports ${catalog.capabilities.transports.join('/') || 'none'}`,
    'credentials environment references only · OAuth unsupported · live health probe unavailable',
    'tool policy provider-managed/unverified · readiness is static/admission evidence, never a connectivity claim',
  ];
  if (catalog.entries.length === 0) lines.push('(no visible MCP servers)');
  for (const entry of catalog.entries) {
    const selected = catalog.selectedServerIds.includes(entry.serverId) ? 'SELECTED' : 'not selected';
    lines.push(
      `${entry.enabled ? '●' : '○'} ${safeInline(entry.name)} · ${entry.scope}${entry.projectId ? `:${safeInline(entry.projectId)}` : ''}`
        + ` · ${entry.transport.type} · ${entry.readiness.state}/${entry.readiness.evidence} · ${selected}`,
      `  ${entry.serverId} · server rev ${entry.serverRevision} · config ${entry.configDigest}`,
    );
    if (entry.readiness.missingEnvironmentVariables.length) {
      lines.push(`  missing environment refs: ${entry.readiness.missingEnvironmentVariables.map(safeInline).join(', ')}`);
    }
    if (entry.readiness.reason) lines.push(`  ${safeInline(entry.readiness.reason)}`);
  }
  for (const conflict of catalog.conflicts) {
    lines.push(`CONFLICT ${safeInline(conflict.name)}: ${conflict.serverIds.join(', ')} · ${safeInline(conflict.reason)}`);
  }
  for (const warning of catalog.warnings) {
    lines.push(`WARNING ${safeInline(warning.code)}${warning.serverId ? ` · ${warning.serverId}` : ''}: ${safeInline(warning.message)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatMcpServerHuman(detail: McpServerDetail): string {
  const entry = detail.server;
  const lines = [
    `MCP server ${safeInline(entry.name)} · ${entry.serverId}`,
    `scope ${entry.scope}${entry.projectId ? ` · project ${safeInline(entry.projectId)}` : ''} · ${entry.enabled ? 'enabled' : 'disabled'}`,
    `transport ${entry.transport.type} · timeout hint ${entry.timeoutMs}ms (advisory; unenforced by ACP V1)`,
  ];
  if (entry.transport.type === 'stdio') {
    lines.push(`command ${safeInline(entry.transport.command)}`);
    lines.push(`args (${entry.transport.args.length}): ${JSON.stringify(entry.transport.args)}`);
    lines.push(`environment references (${entry.transport.env.length}):`);
    for (const binding of entry.transport.env) lines.push(`  ${bindingLine(binding)}`);
  } else {
    lines.push(`url ${safeInline(entry.transport.url)}`);
    lines.push(`header environment references (${entry.transport.headers.length}):`);
    for (const binding of entry.transport.headers) lines.push(`  ${bindingLine(binding)}`);
  }
  lines.push(
    `readiness ${entry.readiness.state} · evidence ${entry.readiness.evidence} · checked ${new Date(entry.readiness.checkedAt).toISOString()}`,
    `missing environment refs: ${entry.readiness.missingEnvironmentVariables.join(', ') || 'none'}`,
    ...(entry.readiness.reason ? [`reason: ${safeInline(entry.readiness.reason)}`] : []),
    `server revision ${entry.serverRevision} · config digest ${entry.configDigest}`,
    `catalog digest ${detail.catalogDigest}`,
    `created ${new Date(entry.createdAt).toISOString()} · updated ${new Date(entry.updatedAt).toISOString()}`,
    'No credential values are stored or returned. Readiness is not a live health probe.',
  );
  return `${lines.join('\n')}\n`;
}

export function formatMcpSessionConfigurationHuman(
  event: Extract<WsEvent, { type: 'mcp-session-configuration' }>,
): string[] {
  const raw = event as unknown as Record<string, unknown>;
  const serverIds = Array.isArray(raw.serverIds) ? raw.serverIds : [];
  const servers = Array.isArray(raw.servers) ? raw.servers : [];
  const missingEnvironmentVariables = Array.isArray(raw.missingEnvironmentVariables)
    ? raw.missingEnvironmentVariables
    : [];
  const adapterSupport = typeof raw.adapterSupport === 'object'
    && raw.adapterSupport !== null
    && !Array.isArray(raw.adapterSupport)
    ? raw.adapterSupport as Record<string, unknown>
    : {};
  const lines = [
    `MCP session configuration ${safeInline(raw.phase)} · node ${safeInline(raw.nodeId)} · provider ${safeInline(raw.provider)}`
      + ` · session key ${safeInline(raw.sessionKey)} · resumed ${raw.resumed === undefined ? 'not reported' : raw.resumed === true ? 'yes' : 'no'}`,
    `catalog digest ${safeInline(raw.catalogDigest)}`,
    `configuration digest ${safeInline(raw.configurationDigest)}`,
    `server IDs (${serverIds.length}): ${serverIds.map(safeInline).join(', ') || 'none'}`,
  ];
  for (const candidate of servers) {
    const server = typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
      ? candidate as Record<string, unknown>
      : {};
    lines.push(`server ${safeInline(server.serverId)} · ${safeInline(server.name)} · ${safeInline(server.transport)}`);
  }
  lines.push(
    `credentials ${safeInline(raw.credentialState)} · missing environment refs: ${missingEnvironmentVariables.map(safeInline).join(', ') || 'none'}`,
    `adapter support stdio ${adapterSupport.stdio === true ? 'yes' : 'no'} · http ${adapterSupport.http === true ? 'yes' : 'no'} · sse ${adapterSupport.sse === true ? 'yes' : 'no'}`,
    `health claim ${safeInline(raw.healthClaim)} · no live connectivity inferred`,
    `reason: ${safeInline(raw.reason)}`,
    `timestamp ${safeInline(raw.ts)}`,
  );
  return lines;
}

export function parseMcpReferenceBindings(
  required: string[],
  optional: string[],
  kind: 'environment' | 'header',
): McpEnvironmentBinding[] | McpHeaderBinding[] {
  const seen = new Set<string>();
  const parse = (spec: string, requiredValue: boolean): McpEnvironmentBinding | McpHeaderBinding => {
    const equals = spec.indexOf('=');
    if (equals < 1 || equals === spec.length - 1) {
      throw new Error(`--${requiredValue ? '' : 'optional-'}${kind === 'header' ? 'header-ref' : 'env-ref'} must be TARGET=HOST_ENV_NAME`);
    }
    const name = spec.slice(0, equals);
    const variable = spec.slice(equals + 1);
    const key = kind === 'header' ? name.toLowerCase() : name;
    if ((kind === 'header' ? !HEADER_RE.test(name) : !ENV_RE.test(name)) || seen.has(key)) {
      throw new Error(`${kind} binding target ${JSON.stringify(name)} is invalid or duplicated`);
    }
    if (!ENV_RE.test(variable)) {
      throw new Error(`${kind} binding ${name} must name a host environment variable, never a plaintext value`);
    }
    seen.add(key);
    return { name, source: { kind: 'environment', variable }, required: requiredValue };
  };
  return [
    ...required.map((spec) => parse(spec, true)),
    ...optional.map((spec) => parse(spec, false)),
  ];
}

export function validateMcpRegistryEnvelope(value: McpRegistryCommandEnvelope): void {
  const source = record(value, 'MCP command envelope');
  exactKeys(source, [
    'protocol', 'version', 'commandId', 'expectedRevision', 'actor', 'intent',
  ], 'MCP command envelope');
  if (source.protocol !== 'spaghedag.mcp-commands' || source.version !== 1) {
    throw new Error('invalid local MCP command protocol');
  }
  uuid(source.commandId, 'MCP command envelope.commandId');
  integer(source.expectedRevision, 'MCP command envelope.expectedRevision');
  text(source.actor, 'MCP command envelope.actor', { maxBytes: MCP_V1_LIMITS.maxActorBytes });
  const intent = record(source.intent, 'MCP command envelope.intent');
  if (intent.type === 'mcp.put') {
    exactKeys(intent, ['type', 'server'], 'MCP command envelope.intent');
    parseMcpServerInput(intent.server, 'MCP command envelope.intent.server');
    return;
  }
  if (intent.type === 'mcp.set-enabled') {
    exactKeys(intent, ['type', 'serverId', 'enabled'], 'MCP command envelope.intent');
    uuid(intent.serverId, 'MCP command envelope.intent.serverId');
    bool(intent.enabled, 'MCP command envelope.intent.enabled');
    return;
  }
  if (intent.type === 'mcp.delete') {
    exactKeys(intent, ['type', 'serverId'], 'MCP command envelope.intent');
    uuid(intent.serverId, 'MCP command envelope.intent.serverId');
    return;
  }
  throw new Error('invalid local MCP command intent');
}
