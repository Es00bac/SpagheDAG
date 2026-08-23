import type {
  ExtensionAliasResolution,
  ExtensionArgumentDialect,
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionCatalogLimits,
  ExtensionConflict,
  ExtensionDetail,
  ExtensionDetailResource,
  ExtensionDiagnostic,
  ExtensionExplicitSelection,
  ExtensionInvocationRecord,
  ExtensionInvocations,
  ExtensionKind,
  ExtensionResourceManifest,
  ExtensionScope,
  ExtensionSelection,
  ExtensionSourceFormat,
  ExtensionSupport,
  ExtensionTrust,
  PluginComponentOwner,
} from './types.js';

export const EXTENSION_COLOR = '#62d6c5';
export const MAX_TUI_EXTENSION_ROWS = 80;
export const MAX_TUI_EXTENSION_DETAIL_CHARS = 8_000;
export const MAX_HUMAN_EXTENSION_DETAIL_CHARS = 24_000;

const SHA256 = /^[0-9a-f]{64}$/i;
const EXTENSION_KINDS = ['skill', 'command'] as const;
const EXTENSION_SCOPES = ['project', 'user', 'admin', 'system'] as const;
const EXTENSION_TRUST = ['trusted', 'untrusted', 'managed'] as const;
const EXTENSION_SUPPORT = ['fully-supported', 'degraded', 'unsupported'] as const;
const SOURCE_FORMATS = [
  'spaghedag-skill-v1',
  'spaghedag-command-v1',
  'agents-skill-v1',
  'codex-prompt-v1',
  'claude-skill-v1',
  'claude-command-v1',
  'kimi-skill-v1',
  'kimi-command-v1',
  'zcode-skill-v1',
  'zcode-command-v1',
] as const;
const ARGUMENT_DIALECTS = [
  'spaghedag-v1',
  'codex-one',
  'claude-zero',
  'kimi-zero',
  'arguments-only',
  'zcode-one',
  'raw-append',
] as const;
const RESOURCE_KINDS = ['entry', 'reference', 'asset', 'script', 'other'] as const;
const RESOURCE_DELIVERY = ['text', 'manifest-only', 'blocked'] as const;

export class ExtensionProtocolError extends Error {
  constructor(message: string) {
    super(`invalid spaghedag.extensions v1 response: ${message}`);
    this.name = 'ExtensionProtocolError';
  }
}

export class ExtensionSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtensionSelectionError';
  }
}

export interface ExtensionRequest {
  kind: ExtensionKind;
  selector: string;
  argsRaw?: string;
}

export interface StagedExtension {
  kind: ExtensionKind;
  extensionId: string;
  name: string;
  argsRaw?: string;
  catalogDigest: string;
  scope: ExtensionScope;
  trust: ExtensionTrust;
  support: ExtensionSupport;
  valid: boolean;
}

export interface StyledExtensionLine {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ExtensionProtocolError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function plainRecord(value: unknown, path: string): Record<string, unknown> {
  return record(value, path);
}

function stringField(source: Record<string, unknown>, key: string, path: string): string {
  const value = source[key];
  if (typeof value !== 'string' || !value) {
    throw new ExtensionProtocolError(`${path}.${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(source: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ExtensionProtocolError(`${path}.${key} must be a string when present`);
  }
  return value;
}

function booleanField(source: Record<string, unknown>, key: string, path: string): boolean {
  const value = source[key];
  if (typeof value !== 'boolean') {
    throw new ExtensionProtocolError(`${path}.${key} must be boolean`);
  }
  return value;
}

function integerField(source: Record<string, unknown>, key: string, path: string): number {
  const value = source[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ExtensionProtocolError(`${path}.${key} must be a non-negative safe integer`);
  }
  return value as number;
}

function enumField<const T extends readonly string[]>(
  source: Record<string, unknown>,
  key: string,
  allowed: T,
  path: string,
): T[number] {
  const value = source[key];
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new ExtensionProtocolError(`${path}.${key} must be one of ${allowed.join(', ')}`);
  }
  return value as T[number];
}

function stringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item)) {
    throw new ExtensionProtocolError(`${path} must be an array of non-empty strings`);
  }
  return [...value] as string[];
}

function arrayField<T>(
  source: Record<string, unknown>,
  key: string,
  path: string,
  parse: (value: unknown, path: string) => T,
): T[] {
  const value = source[key];
  if (!Array.isArray(value)) throw new ExtensionProtocolError(`${path}.${key} must be an array`);
  return value.map((item, index) => parse(item, `${path}.${key}[${index}]`));
}

function shaField(source: Record<string, unknown>, key: string, path: string): string {
  const value = stringField(source, key, path);
  if (!SHA256.test(value)) throw new ExtensionProtocolError(`${path}.${key} must be a SHA-256 hex digest`);
  return value;
}

function diagnostic(value: unknown, path: string): ExtensionDiagnostic {
  const source = record(value, path);
  return {
    code: stringField(source, 'code', path),
    severity: enumField(source, 'severity', ['warning', 'error'] as const, path),
    message: stringField(source, 'message', path),
    ...(optionalString(source, 'extensionId', path) !== undefined
      ? { extensionId: optionalString(source, 'extensionId', path) }
      : {}),
    ...(optionalString(source, 'displayPath', path) !== undefined
      ? { displayPath: optionalString(source, 'displayPath', path) }
      : {}),
  };
}

function resourceManifest(value: unknown, path: string): ExtensionResourceManifest {
  const source = record(value, path);
  return {
    id: stringField(source, 'id', path),
    path: stringField(source, 'path', path),
    kind: enumField(source, 'kind', RESOURCE_KINDS, path),
    sha256: shaField(source, 'sha256', path),
    bytes: integerField(source, 'bytes', path),
    mediaType: stringField(source, 'mediaType', path),
    binary: booleanField(source, 'binary', path),
    executable: booleanField(source, 'executable', path),
    delivery: enumField(source, 'delivery', RESOURCE_DELIVERY, path),
    ...(optionalString(source, 'omittedReason', path) !== undefined
      ? { omittedReason: optionalString(source, 'omittedReason', path) }
      : {}),
  };
}

function pluginOwner(value: unknown, path: string): PluginComponentOwner {
  const source = record(value, path);
  if (source.type !== 'plugin') {
    throw new ExtensionProtocolError(`${path}.type must be plugin`);
  }
  return {
    type: 'plugin',
    pluginId: stringField(source, 'pluginId', path),
    revisionId: stringField(source, 'revisionId', path),
  };
}

export function parseExtensionCatalogEntry(value: unknown, path = '$.entry'): ExtensionCatalogEntry {
  const source = record(value, path);
  return {
    id: stringField(source, 'id', path),
    kind: enumField(source, 'kind', EXTENSION_KINDS, path),
    name: stringField(source, 'name', path),
    aliases: stringArray(source.aliases, `${path}.aliases`),
    scope: enumField(source, 'scope', EXTENSION_SCOPES, path),
    sourceFormat: enumField(source, 'sourceFormat', SOURCE_FORMATS, path) as ExtensionSourceFormat,
    sourceId: stringField(source, 'sourceId', path),
    displayPath: stringField(source, 'displayPath', path),
    appliesTo: stringField(source, 'appliesTo', path),
    description: typeof source.description === 'string'
      ? source.description
      : (() => { throw new ExtensionProtocolError(`${path}.description must be a string`); })(),
    ...(optionalString(source, 'whenToUse', path) !== undefined
      ? { whenToUse: optionalString(source, 'whenToUse', path) }
      : {}),
    enabled: booleanField(source, 'enabled', path),
    valid: booleanField(source, 'valid', path),
    trust: enumField(source, 'trust', EXTENSION_TRUST, path),
    support: enumField(source, 'support', EXTENSION_SUPPORT, path),
    userInvocable: booleanField(source, 'userInvocable', path),
    modelInvocable: booleanField(source, 'modelInvocable', path),
    argumentDialect: enumField(source, 'argumentDialect', ARGUMENT_DIALECTS, path) as ExtensionArgumentDialect,
    ...(optionalString(source, 'argumentHint', path) !== undefined
      ? { argumentHint: optionalString(source, 'argumentHint', path) }
      : {}),
    metadata: plainRecord(source.metadata, `${path}.metadata`),
    extensions: plainRecord(source.extensions, `${path}.extensions`),
    entrySha256: shaField(source, 'entrySha256', path),
    bodySha256: shaField(source, 'bodySha256', path),
    bundleSha256: shaField(source, 'bundleSha256', path),
    entryBytes: integerField(source, 'entryBytes', path),
    bodyBytes: integerField(source, 'bodyBytes', path),
    resources: arrayField(source, 'resources', path, resourceManifest),
    warnings: arrayField(source, 'warnings', path, diagnostic),
    ...(source.owner !== undefined ? { owner: pluginOwner(source.owner, `${path}.owner`) } : {}),
  };
}

function aliasResolution(value: unknown, path: string): ExtensionAliasResolution {
  const source = record(value, path);
  return {
    alias: stringField(source, 'alias', path),
    status: enumField(source, 'status', ['unique', 'ambiguous'] as const, path),
    extensionIds: stringArray(source.extensionIds, `${path}.extensionIds`),
    reason: stringField(source, 'reason', path),
  };
}

function conflict(value: unknown, path: string): ExtensionConflict {
  const source = record(value, path);
  return {
    shortName: stringField(source, 'shortName', path),
    extensionIds: stringArray(source.extensionIds, `${path}.extensionIds`),
    resolution: enumField(source, 'resolution', ['stable-id-required'] as const, path),
    reason: stringField(source, 'reason', path),
  };
}

function limits(value: unknown, path: string): ExtensionCatalogLimits {
  const source = record(value, path);
  return {
    maxEntries: integerField(source, 'maxEntries', path),
    maxDescriptionChars: integerField(source, 'maxDescriptionChars', path),
    maxEntryBytes: integerField(source, 'maxEntryBytes', path),
    maxFilesPerBundle: integerField(source, 'maxFilesPerBundle', path),
    maxResourceFileBytes: integerField(source, 'maxResourceFileBytes', path),
    maxBundleBytes: integerField(source, 'maxBundleBytes', path),
    maxCatalogBytes: integerField(source, 'maxCatalogBytes', path),
    maxSelectedSupportBytes: integerField(source, 'maxSelectedSupportBytes', path),
    maxRenderedBytes: integerField(source, 'maxRenderedBytes', path),
    maxArgumentBytes: integerField(source, 'maxArgumentBytes', path),
    maxImplicitInvocations: integerField(source, 'maxImplicitInvocations', path),
  };
}

function protocolRoot(value: unknown, view: 'catalog' | 'detail' | 'invocations'): Record<string, unknown> {
  const source = record(value, '$');
  if (source.protocol !== 'spaghedag.extensions' || source.version !== 1 || source.view !== view) {
    throw new ExtensionProtocolError(`expected protocol spaghedag.extensions version 1 view ${view}`);
  }
  return source;
}

export function parseExtensionCatalog(value: unknown): ExtensionCatalog {
  const source = protocolRoot(value, 'catalog');
  const taskId = optionalString(source, 'taskId', '$');
  const catalog: ExtensionCatalog = {
    protocol: 'spaghedag.extensions',
    version: 1,
    view: 'catalog',
    frozen: booleanField(source, 'frozen', '$'),
    ...(taskId !== undefined ? { taskId } : {}),
    capturedAt: integerField(source, 'capturedAt', '$'),
    digest: shaField(source, 'digest', '$'),
    workspaceLabel: stringField(source, 'workspaceLabel', '$'),
    entries: arrayField(source, 'entries', '$', parseExtensionCatalogEntry),
    aliases: arrayField(source, 'aliases', '$', aliasResolution),
    conflicts: arrayField(source, 'conflicts', '$', conflict),
    warnings: arrayField(source, 'warnings', '$', diagnostic),
    limits: limits(source.limits, '$.limits'),
  };
  const ids = new Set<string>();
  for (const entry of catalog.entries) {
    if (ids.has(entry.id)) throw new ExtensionProtocolError(`duplicate entry id ${entry.id}`);
    ids.add(entry.id);
  }
  return catalog;
}

function detailResource(value: unknown, path: string): ExtensionDetailResource {
  const source = record(value, path);
  const text = optionalString(source, 'text', path);
  const blockedReason = optionalString(source, 'blockedReason', path);
  return {
    manifest: resourceManifest(source.manifest, `${path}.manifest`),
    ...(text !== undefined ? { text } : {}),
    ...(blockedReason !== undefined ? { blockedReason } : {}),
  };
}

export function parseExtensionDetail(value: unknown): ExtensionDetail {
  const source = protocolRoot(value, 'detail');
  const entryText = optionalString(source, 'entryText', '$');
  const taskId = optionalString(source, 'taskId', '$');
  const sourceDivergence = optionalString(source, 'sourceDivergence', '$');
  const frozen = booleanField(source, 'frozen', '$');
  if (sourceDivergence !== undefined && sourceDivergence !== 'live') {
    throw new ExtensionProtocolError('$.sourceDivergence must be live when present');
  }
  if (sourceDivergence === 'live') {
    if (frozen || taskId !== undefined) {
      throw new ExtensionProtocolError('live extension detail must be unfrozen and omit taskId');
    }
    if (!Array.isArray(source.diagnostics)) {
      throw new ExtensionProtocolError('live extension detail must include containment diagnostics');
    }
  } else if (taskId === undefined) {
    throw new ExtensionProtocolError('task extension detail must include taskId; live detail must declare sourceDivergence live');
  } else if (source.diagnostics !== undefined) {
    throw new ExtensionProtocolError('frozen extension detail diagnostics belong on the frozen entry');
  }
  const entry = parseExtensionCatalogEntry(source.entry, '$.entry');
  const resources = arrayField(source, 'resources', '$', detailResource);
  const expectedResources = entry.resources.filter((resource) => resource.kind !== 'entry');
  const seen = new Set<string>();
  const sameManifest = (
    left: ExtensionResourceManifest,
    right: ExtensionResourceManifest,
  ): boolean => left.id === right.id
    && left.path === right.path
    && left.kind === right.kind
    && left.sha256 === right.sha256
    && left.bytes === right.bytes
    && left.mediaType === right.mediaType
    && left.binary === right.binary
    && left.executable === right.executable
    && left.delivery === right.delivery
    && left.omittedReason === right.omittedReason;
  if (resources.length !== expectedResources.length) {
    throw new ExtensionProtocolError('$.resources must cover every non-entry manifest exactly once');
  }
  for (const resource of resources) {
    const manifest = resource.manifest;
    if (manifest.kind === 'entry') {
      throw new ExtensionProtocolError('$.resources must not repeat the entry manifest; entryText carries it');
    }
    if (seen.has(manifest.id)) {
      throw new ExtensionProtocolError(`$.resources contains duplicate manifest ${manifest.id}`);
    }
    seen.add(manifest.id);
    const expected = expectedResources.find((candidate) => candidate.id === manifest.id);
    if (!expected || !sameManifest(manifest, expected)) {
      throw new ExtensionProtocolError(`$.resources manifest ${manifest.id} does not match the catalog entry`);
    }
    if (resource.text !== undefined && resource.blockedReason !== undefined) {
      throw new ExtensionProtocolError(`$.resources manifest ${manifest.id} cannot contain both text and blockedReason`);
    }
    if (manifest.delivery === 'text') {
      if (resource.text === undefined && resource.blockedReason === undefined) {
        throw new ExtensionProtocolError(`$.resources text manifest ${manifest.id} must contain text or a divergence reason`);
      }
    } else {
      if (resource.text !== undefined || resource.blockedReason === undefined) {
        throw new ExtensionProtocolError(`$.resources non-text manifest ${manifest.id} must be blocked explicitly`);
      }
    }
  }
  if (expectedResources.some((expected) => !seen.has(expected.id))) {
    throw new ExtensionProtocolError('$.resources is missing a non-entry manifest');
  }
  return {
    protocol: 'spaghedag.extensions',
    version: 1,
    view: 'detail',
    ...(taskId !== undefined ? { taskId } : {}),
    frozen,
    ...(sourceDivergence === 'live' ? { sourceDivergence: 'live' as const } : {}),
    ...(sourceDivergence === 'live'
      ? { diagnostics: arrayField(source, 'diagnostics', '$', diagnostic) }
      : {}),
    entry,
    ...(entryText !== undefined ? { entryText } : {}),
    resources,
  };
}

function invocation(value: unknown, path: string): ExtensionInvocationRecord {
  const source = record(value, path);
  if (source.expansionEngine !== 'spaghedag.arguments/1') {
    throw new ExtensionProtocolError(`${path}.expansionEngine must be spaghedag.arguments/1`);
  }
  return {
    invocationId: stringField(source, 'invocationId', path),
    associationId: stringField(source, 'associationId', path),
    extensionId: stringField(source, 'extensionId', path),
    kind: enumField(source, 'kind', EXTENSION_KINDS, path),
    name: stringField(source, 'name', path),
    activation: enumField(source, 'activation', ['explicit', 'implicit'] as const, path),
    reason: stringField(source, 'reason', path),
    catalogDigest: shaField(source, 'catalogDigest', path),
    entrySha256: shaField(source, 'entrySha256', path),
    bundleSha256: shaField(source, 'bundleSha256', path),
    expansionEngine: 'spaghedag.arguments/1',
    argsSha256: shaField(source, 'argsSha256', path),
    argsBytes: integerField(source, 'argsBytes', path),
    expandedArgsSha256: shaField(source, 'expandedArgsSha256', path),
    renderedSha256: shaField(source, 'renderedSha256', path),
    renderedBytes: integerField(source, 'renderedBytes', path),
    selectedResourceIds: stringArray(source.selectedResourceIds, `${path}.selectedResourceIds`),
    manifestOnlyResourceIds: stringArray(source.manifestOnlyResourceIds, `${path}.manifestOnlyResourceIds`),
    support: enumField(source, 'support', EXTENSION_SUPPORT, path),
    diagnostics: arrayField(source, 'diagnostics', path, diagnostic),
    createdAt: integerField(source, 'createdAt', path),
  };
}

export function parseExtensionInvocations(value: unknown): ExtensionInvocations {
  const source = protocolRoot(value, 'invocations');
  return {
    protocol: 'spaghedag.extensions',
    version: 1,
    view: 'invocations',
    taskId: stringField(source, 'taskId', '$'),
    frozen: booleanField(source, 'frozen', '$'),
    invocations: arrayField(source, 'invocations', '$', invocation),
  };
}

function normalizeSelector(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function selectorCandidates(
  catalog: ExtensionCatalog,
  kind: ExtensionKind,
  selector: string,
): ExtensionCatalogEntry[] {
  const exactId = catalog.entries.find((entry) => entry.id === selector);
  if (exactId) return exactId.kind === kind ? [exactId] : [];
  const normalized = normalizeSelector(selector);
  const ids = new Set<string>();
  for (const entry of catalog.entries) {
    if (entry.kind !== kind) continue;
    if (
      normalizeSelector(entry.name) === normalized
      || entry.aliases.some((alias) => normalizeSelector(alias) === normalized)
    ) {
      ids.add(entry.id);
    }
  }
  for (const alias of catalog.aliases) {
    if (normalizeSelector(alias.alias) !== normalized) continue;
    for (const id of alias.extensionIds) {
      if (catalog.entries.some((entry) => entry.id === id && entry.kind === kind)) ids.add(id);
    }
  }
  return catalog.entries.filter((entry) => ids.has(entry.id));
}

export function resolveExtensionSelector(
  catalog: ExtensionCatalog,
  kind: ExtensionKind,
  rawSelector: string,
): ExtensionCatalogEntry {
  const selector = rawSelector.trim();
  if (!selector) throw new ExtensionSelectionError(`${kind} selector cannot be empty`);
  const wrongKind = catalog.entries.find((entry) => entry.id === selector && entry.kind !== kind);
  if (wrongKind) throw new ExtensionSelectionError(`${selector} is a ${wrongKind.kind}, not a ${kind}`);
  const candidates = selectorCandidates(catalog, kind, selector);
  if (candidates.length === 0) {
    throw new ExtensionSelectionError(`no ${kind} matches ${JSON.stringify(selector)} in catalog ${shortHash(catalog.digest)}`);
  }
  if (candidates.length > 1) {
    throw new ExtensionSelectionError(
      `ambiguous ${kind} ${JSON.stringify(selector)}; use one stable ID: ${candidates.map((item) => item.id).join(', ')}`,
    );
  }
  const entry = candidates[0]!;
  if (!entry.valid) throw new ExtensionSelectionError(`${kind} ${entry.name} (${entry.id}) is invalid; inspect its diagnostics`);
  if (!entry.enabled) throw new ExtensionSelectionError(`${kind} ${entry.name} (${entry.id}) is disabled by its source/configuration`);
  if (entry.trust === 'untrusted') {
    throw new ExtensionSelectionError(
      `${kind} ${entry.name} (${entry.id}) comes from an untrusted ad-hoc workspace; register and select the workspace as a trusted project before invocation`,
    );
  }
  if (!entry.userInvocable) throw new ExtensionSelectionError(`${kind} ${entry.name} (${entry.id}) is not user-invocable`);
  if (entry.support === 'unsupported') {
    throw new ExtensionSelectionError(`${kind} ${entry.name} (${entry.id}) is unsupported; inspect its diagnostics`);
  }
  return entry;
}

export function selectionFromRequests(
  catalog: ExtensionCatalog,
  requests: ExtensionRequest[],
  implicit: 'allow' | 'deny',
): ExtensionSelection {
  const explicit: ExtensionExplicitSelection[] = requests.map((request) => {
    const entry = resolveExtensionSelector(catalog, request.kind, request.selector);
    return {
      extensionId: entry.id,
      ...(request.argsRaw !== undefined ? { argsRaw: request.argsRaw } : {}),
    };
  });
  return { explicit, implicit, expectedCatalogDigest: catalog.digest };
}

export function selectionFromStaged(
  catalog: ExtensionCatalog,
  staged: StagedExtension[],
  implicit: 'allow' | 'deny',
): ExtensionSelection {
  const explicit = staged.map((draft) => {
    const entry = resolveExtensionSelector(catalog, draft.kind, draft.extensionId);
    return {
      extensionId: entry.id,
      ...(draft.argsRaw !== undefined ? { argsRaw: draft.argsRaw } : {}),
    };
  });
  return { explicit, implicit, expectedCatalogDigest: catalog.digest };
}

export function stageExtension(
  catalog: ExtensionCatalog,
  kind: ExtensionKind,
  selector: string,
  argsRaw?: string,
): StagedExtension {
  const entry = resolveExtensionSelector(catalog, kind, selector);
  return {
    kind,
    extensionId: entry.id,
    name: entry.name,
    ...(argsRaw !== undefined ? { argsRaw } : {}),
    catalogDigest: catalog.digest,
    scope: entry.scope,
    trust: entry.trust,
    support: entry.support,
    valid: entry.valid,
  };
}

export function parseExtensionArgAssignments(
  selectors: string[],
  rawAssignments: string[],
  kind: ExtensionKind,
): ExtensionRequest[] {
  const normalizedSelectors = selectors.map((selector) => selector.trim());
  if (normalizedSelectors.some((selector) => !selector)) {
    throw new Error(`--${kind} cannot be empty`);
  }
  const duplicate = normalizedSelectors.find((selector, index) => normalizedSelectors.indexOf(selector) !== index);
  if (duplicate) {
    throw new Error(`duplicate --${kind} ${JSON.stringify(duplicate)} is not allowed; invoke it once with one argument payload`);
  }
  const assignments = new Map<string, string>();
  for (const raw of rawAssignments) {
    const separator = raw.indexOf('=');
    if (separator <= 0) {
      throw new Error(`--${kind}-arg must use <selector>=<raw-arguments>`);
    }
    const selector = raw.slice(0, separator).trim();
    const argsRaw = raw.slice(separator + 1);
    if (!normalizedSelectors.includes(selector)) {
      throw new Error(`--${kind}-arg targets ${JSON.stringify(selector)}, but no matching --${kind} was supplied`);
    }
    if (assignments.has(selector)) {
      throw new Error(`--${kind}-arg for ${JSON.stringify(selector)} was supplied more than once`);
    }
    assignments.set(selector, argsRaw);
  }
  return normalizedSelectors.map((selector) => ({
    kind,
    selector,
    ...(assignments.has(selector) ? { argsRaw: assignments.get(selector)! } : {}),
  }));
}

export function extensionRequests(
  skillSelectors: string[] = [],
  commandSelectors: string[] = [],
  skillArgs: string[] = [],
  commandArgs: string[] = [],
): ExtensionRequest[] {
  return [
    ...parseExtensionArgAssignments(skillSelectors, skillArgs, 'skill'),
    ...parseExtensionArgAssignments(commandSelectors, commandArgs, 'command'),
  ];
}

export function filterExtensionEntries(
  catalog: ExtensionCatalog,
  kind?: ExtensionKind,
  query = '',
): ExtensionCatalogEntry[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return catalog.entries.filter((entry) => {
    if (kind && entry.kind !== kind) return false;
    if (terms.length === 0) return true;
    const text = [
      entry.id,
      entry.name,
      ...entry.aliases,
      entry.description,
      entry.scope,
      entry.sourceFormat,
      entry.trust,
      entry.support,
      entry.displayPath,
    ].join('\n').toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function shortHash(value: string): string {
  return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

function captured(value: number): string {
  try {
    return new Date(value).toISOString();
  } catch {
    return String(value);
  }
}

function entryBadges(entry: ExtensionCatalogEntry): string {
  const state = [
    entry.scope,
    entry.sourceFormat,
    entry.trust,
    entry.support,
    entry.valid ? 'valid' : 'INVALID',
    entry.enabled ? 'enabled' : 'DISABLED',
    entry.userInvocable ? 'explicit' : 'not-user-invocable',
    entry.modelInvocable ? 'implicit' : 'implicit-off',
  ];
  return state.join(' · ');
}

function diagnosticLine(item: ExtensionDiagnostic): string {
  return `${item.severity.toUpperCase()} ${item.code}: ${item.message}`
    + `${item.displayPath ? ` · ${item.displayPath}` : ''}`;
}

function catalogHeader(catalog: ExtensionCatalog): string[] {
  const semantics = catalog.taskId
    ? catalog.frozen
      ? `FROZEN task snapshot ${catalog.taskId}`
      : `LEGACY task ${catalog.taskId} · no frozen extension snapshot`
    : 'LIVE workspace catalog · changes before dispatch may produce a new digest';
  return [
    semantics,
    `workspace: ${catalog.workspaceLabel}`,
    `captured: ${captured(catalog.capturedAt)}`,
    `digest: ${catalog.digest}`,
    `entries: ${catalog.entries.length} · conflicts: ${catalog.conflicts.length} · implicit max ${catalog.limits.maxImplicitInvocations}`,
    `limits: args ${catalog.limits.maxArgumentBytes} B · rendered ${catalog.limits.maxRenderedBytes} B · selected support ${catalog.limits.maxSelectedSupportBytes} B`,
  ];
}

export function formatExtensionCatalogHuman(
  catalog: ExtensionCatalog,
  options: { kind?: ExtensionKind; query?: string } = {},
): string {
  const rows = filterExtensionEntries(catalog, options.kind, options.query);
  const lines = [...catalogHeader(catalog), ''];
  if (rows.length === 0) {
    lines.push(`(no ${options.kind ?? 'extension'} entries${options.query ? ` match ${JSON.stringify(options.query)}` : ''})`);
  }
  rows.forEach((entry, index) => {
    lines.push(`${index + 1}. [${entry.kind}] ${entry.name}${entry.argumentHint ? ` ${entry.argumentHint}` : ''}`);
    lines.push(`   id: ${entry.id}`);
    lines.push(`   ${entryBadges(entry)}`);
    lines.push(`   source: ${entry.displayPath} · applies ${entry.appliesTo} · dialect ${entry.argumentDialect}`);
    lines.push(`   hashes: entry ${shortHash(entry.entrySha256)} · body ${shortHash(entry.bodySha256)} · bundle ${shortHash(entry.bundleSha256)}`);
    if (entry.description) lines.push(`   ${entry.description}`);
    for (const warning of entry.warnings) lines.push(`   ${diagnosticLine(warning)}`);
    for (const resource of entry.resources.filter((item) => item.delivery !== 'text')) {
      lines.push(`   resource ${resource.path}: ${resource.delivery}${resource.executable ? ' · executable · not auto-run or frozen-delivered' : ''}${resource.omittedReason ? ` · ${resource.omittedReason}` : ''}`);
    }
  });
  if (catalog.conflicts.length > 0) {
    lines.push('', 'conflicts (stable ID required):');
    for (const item of catalog.conflicts) {
      lines.push(`  ${item.shortName}: ${item.extensionIds.join(', ')} · ${item.reason}`);
    }
  }
  if (catalog.warnings.length > 0) {
    lines.push('', 'catalog diagnostics:');
    for (const item of catalog.warnings) lines.push(`  ${diagnosticLine(item)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatTuiExtensionCatalog(
  catalog: ExtensionCatalog,
  kind: ExtensionKind,
  query = '',
): StyledExtensionLine[] {
  const rows = filterExtensionEntries(catalog, kind, query);
  const visible = rows.slice(0, MAX_TUI_EXTENSION_ROWS);
  const lines: StyledExtensionLine[] = catalogHeader(catalog).map((text, index) => ({
    text,
    color: EXTENSION_COLOR,
    bold: index === 0,
    dimColor: index > 0,
  }));
  if (visible.length === 0) lines.push({ text: `(no ${kind}s match)`, dimColor: true });
  visible.forEach((entry, index) => {
    const conflict = catalog.conflicts.some((item) => item.extensionIds.includes(entry.id));
    lines.push({
      text: `${index + 1}. ${entry.name}${entry.argumentHint ? ` ${entry.argumentHint}` : ''} · ${entry.id}`,
      color: entry.valid && entry.enabled && entry.support !== 'unsupported' ? EXTENSION_COLOR : 'yellow',
      bold: true,
    });
    lines.push({
      text: `   ${entryBadges(entry)}${conflict ? ' · CONFLICT/stable-id-required' : ''}`,
      color: entry.support === 'unsupported' || !entry.valid ? 'red' : EXTENSION_COLOR,
      dimColor: true,
    });
    if (entry.description) lines.push({ text: `   ${entry.description}`, dimColor: true });
    for (const warning of entry.warnings.slice(0, 3)) {
      lines.push({ text: `   ${diagnosticLine(warning)}`, color: warning.severity === 'error' ? 'red' : 'yellow' });
    }
  });
  if (rows.length > visible.length) {
    lines.push({ text: `… ${rows.length - visible.length} more omitted from this bounded view; refine the query`, dimColor: true });
  }
  if (catalog.conflicts.length) {
    lines.push({ text: `${catalog.conflicts.length} alias conflict${catalog.conflicts.length === 1 ? '' : 's'}; ambiguous names are never selected`, color: 'yellow' });
  }
  for (const warning of catalog.warnings.slice(0, 12)) {
    lines.push({ text: diagnosticLine(warning), color: warning.severity === 'error' ? 'red' : 'yellow' });
  }
  return lines;
}

function boundedText(value: string, max: number): { text: string; truncated: boolean } {
  const chars = Array.from(value);
  if (chars.length <= max) return { text: value, truncated: false };
  return { text: `${chars.slice(0, max).join('')}\n… [client display bound reached]`, truncated: true };
}

export function formatExtensionDetailHuman(
  detail: ExtensionDetail,
  maxChars = MAX_HUMAN_EXTENSION_DETAIL_CHARS,
): string {
  const entry = detail.entry;
  const provenance = detail.sourceDivergence === 'live'
    ? 'LIVE workspace source · sourceDivergence live · bytes may differ before task acceptance'
    : `${detail.frozen ? 'FROZEN' : 'LEGACY/UNFROZEN'} ${entry.kind} · task ${detail.taskId}`;
  const lines = [
    provenance,
    `${entry.name} · ${entry.id}`,
    entryBadges(entry),
    `source: ${entry.displayPath} · ${entry.sourceId} · applies ${entry.appliesTo}`,
    `dialect: ${entry.argumentDialect} · bundle ${entry.bundleSha256}`,
    `bytes: entry ${entry.entryBytes} · body ${entry.bodyBytes} · resources ${entry.resources.length}`,
  ];
  for (const warning of entry.warnings) lines.push(diagnosticLine(warning));
  for (const warning of detail.diagnostics ?? []) lines.push(`LIVE ${diagnosticLine(warning)}`);
  if (detail.entryText !== undefined) {
    const body = boundedText(detail.entryText, maxChars);
    lines.push('', `----- BEGIN ${entry.kind.toUpperCase()} ${entry.id} -----`, body.text, `----- END ${entry.kind.toUpperCase()} ${entry.id}${body.truncated ? ' · TRUNCATED BY CLIENT VIEW' : ''} -----`);
  } else {
    lines.push('', '(entry text unavailable)');
  }
  for (const resource of detail.resources) {
    const manifest = resource.manifest;
    lines.push('', `----- RESOURCE ${manifest.id} · ${manifest.path} -----`);
    lines.push(`${manifest.kind} · ${manifest.delivery} · ${manifest.bytes} bytes · ${manifest.sha256}`);
    if (manifest.executable) lines.push('ACTIVATION DOES NOT AUTO-RUN OR FROZEN-DELIVER THIS EXECUTABLE; ordinary downstream workspace tools may still reach the live source under their existing policy.');
    if (resource.blockedReason || manifest.omittedReason) {
      lines.push(`BLOCKED/OMITTED: ${resource.blockedReason ?? manifest.omittedReason}`);
    }
    if (resource.text !== undefined) lines.push(boundedText(resource.text, maxChars).text);
    else lines.push('(resource content not delivered in this view)');
  }
  return `${lines.join('\n')}\n`;
}

export function formatTuiExtensionDetail(detail: ExtensionDetail): StyledExtensionLine[] {
  return formatExtensionDetailHuman(detail, MAX_TUI_EXTENSION_DETAIL_CHARS)
    .trimEnd()
    .split('\n')
    .map((text, index) => ({
      text,
      color: /BLOCKED|INERT|UNSUPPORTED|ERROR/.test(text) ? 'yellow' : EXTENSION_COLOR,
      bold: index < 2 || /^-----/.test(text),
      dimColor: index > 1 && !/^-----/.test(text),
    }));
}

export function formatExtensionInvocationsHuman(value: ExtensionInvocations): string {
  const lines = [
    `${value.frozen ? 'FROZEN' : 'LEGACY/UNFROZEN'} extension invocations · task ${value.taskId}`,
    `count: ${value.invocations.length}`,
  ];
  value.invocations.forEach((item, index) => {
    lines.push(
      `${index + 1}. [${item.kind}/${item.activation}] ${item.name} · ${item.support}`,
      `   ${item.extensionId} · invocation ${item.invocationId} · association ${item.associationId}`,
      `   rendered ${item.renderedBytes} B ${shortHash(item.renderedSha256)} · args ${item.argsBytes} B ${shortHash(item.argsSha256)}`,
      `   resources ${item.selectedResourceIds.length} text + ${item.manifestOnlyResourceIds.length} manifest-only · ${captured(item.createdAt)}`,
      `   reason: ${item.reason}`,
    );
    for (const diagnostic of item.diagnostics) lines.push(`   ${diagnosticLine(diagnostic)}`);
  });
  return `${lines.join('\n')}\n`;
}

export function formatTuiExtensionInvocations(value: ExtensionInvocations): StyledExtensionLine[] {
  const visible = value.invocations.slice(-MAX_TUI_EXTENSION_ROWS);
  const lines: StyledExtensionLine[] = [{
    text: `${value.frozen ? 'FROZEN' : 'LEGACY/UNFROZEN'} extension invocations · task ${value.taskId} · ${value.invocations.length}`,
    color: EXTENSION_COLOR,
    bold: true,
  }];
  visible.forEach((item, index) => {
    const absoluteIndex = value.invocations.length - visible.length + index + 1;
    lines.push({
      text: `${absoluteIndex}. ${item.kind}/${item.activation} · ${item.name} · ${item.support} · ${item.renderedBytes} B`,
      color: item.support === 'unsupported' ? 'red' : EXTENSION_COLOR,
      bold: true,
    });
    lines.push({ text: `   ${item.extensionId} · ${item.invocationId} · ${shortHash(item.renderedSha256)} · ${item.reason}`, dimColor: true });
    for (const itemDiagnostic of item.diagnostics.slice(0, 3)) {
      lines.push({ text: `   ${diagnosticLine(itemDiagnostic)}`, color: itemDiagnostic.severity === 'error' ? 'red' : 'yellow' });
    }
  });
  if (value.invocations.length > visible.length) {
    lines.push({ text: `… ${value.invocations.length - visible.length} older invocation records omitted`, dimColor: true });
  }
  return lines;
}
