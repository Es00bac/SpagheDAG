import type {
  ExtensionAliasResolution,
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionConflict,
  ExtensionDetailResponse,
  ExtensionDiagnostic,
  ExtensionExplicitSelection,
  ExtensionInvocationRecord,
  ExtensionInvocationsResponse,
  ExtensionResourceManifest,
  ExtensionSelection,
  PluginComponentOwner,
} from "./types";

const SHA256 = /^[a-f\d]{64}$/i;
const ENTRY_KINDS = new Set(["skill", "command"]);
const SCOPES = new Set(["project", "user", "admin", "system"]);
const TRUST = new Set(["trusted", "untrusted", "managed"]);
const SUPPORT = new Set(["fully-supported", "degraded", "unsupported"]);
const SOURCE_FORMATS = new Set([
  "spaghedag-skill-v1",
  "spaghedag-command-v1",
  "agents-skill-v1",
  "codex-prompt-v1",
  "claude-skill-v1",
  "claude-command-v1",
  "kimi-skill-v1",
  "kimi-command-v1",
  "zcode-skill-v1",
  "zcode-command-v1",
]);
const ARGUMENT_DIALECTS = new Set([
  "spaghedag-v1",
  "codex-one",
  "claude-zero",
  "kimi-zero",
  "arguments-only",
  "zcode-one",
  "raw-append",
]);
const RESOURCE_KINDS = new Set(["entry", "reference", "asset", "script", "other"]);
const RESOURCE_DELIVERY = new Set(["text", "manifest-only", "blocked"]);
const INVOCATION_PHASES = new Set(["prepared", "delivered", "completed", "failed"]);
const CANONICAL_NODE_EXTENSION_ID = /^ext_[a-f\d]{64}$/;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmpty);
}

function natural(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function digest(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function safeDisplay(value: unknown): value is string {
  return nonEmpty(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

function safeResourcePath(value: unknown): value is string {
  if (!safeDisplay(value) || value.startsWith("/") || value.includes("\\")) return false;
  const parts = value.split("/");
  return parts.every((part) => part && part !== "." && part !== "..");
}

function invalid(detail: string): never {
  throw new Error(`server returned invalid extension evidence: ${detail}`);
}

function unique(values: string[], detail: string): void {
  if (new Set(values).size !== values.length) invalid(`${detail} must be unique`);
}

function exact(row: Record<string, unknown>, keys: readonly string[], detail: string): void {
  const extra = Object.keys(row).find((key) => !keys.includes(key));
  if (extra) invalid(`${detail} contains unsupported field ${extra}`);
}

function parsePluginOwner(value: unknown, context: string): PluginComponentOwner {
  const row = object(value);
  if (!row) invalid(`${context} is not an object`);
  exact(row, ["type", "pluginId", "revisionId"], context);
  if (row.type !== "plugin" || !nonEmpty(row.pluginId) || !nonEmpty(row.revisionId)) {
    invalid(`${context} has invalid plugin provenance`);
  }
  return { type: "plugin", pluginId: row.pluginId, revisionId: row.revisionId };
}

function parseDiagnostic(value: unknown, context: string): ExtensionDiagnostic {
  const row = object(value);
  if (!row || !nonEmpty(row.code)) invalid(`${context} has no diagnostic code`);
  if (row.severity !== "warning" && row.severity !== "error") {
    invalid(`${context} has an unsupported severity`);
  }
  if (!nonEmpty(row.message)) invalid(`${context} has no diagnostic message`);
  if (row.extensionId !== undefined && !nonEmpty(row.extensionId)) {
    invalid(`${context} has an invalid extension ID`);
  }
  if (row.displayPath !== undefined && !safeDisplay(row.displayPath)) {
    invalid(`${context} has an unsafe display path`);
  }
  return {
    code: row.code,
    severity: row.severity,
    message: row.message,
    ...(row.extensionId !== undefined ? { extensionId: row.extensionId as string } : {}),
    ...(row.displayPath !== undefined ? { displayPath: row.displayPath as string } : {}),
  };
}

function parseResource(value: unknown, context: string): ExtensionResourceManifest {
  const row = object(value);
  if (!row || !nonEmpty(row.id)) invalid(`${context} has no stable resource ID`);
  if (!safeResourcePath(row.path)) invalid(`${context} has an unsafe resource path`);
  if (!RESOURCE_KINDS.has(String(row.kind))) invalid(`${context} has an unsupported resource kind`);
  if (!digest(row.sha256)) invalid(`${context} has an invalid SHA-256 digest`);
  if (!natural(row.bytes)) invalid(`${context} has an invalid byte count`);
  if (!nonEmpty(row.mediaType)) invalid(`${context} has no media type`);
  if (typeof row.binary !== "boolean" || typeof row.executable !== "boolean") {
    invalid(`${context} is missing binary or executable evidence`);
  }
  if (!RESOURCE_DELIVERY.has(String(row.delivery))) invalid(`${context} has unsupported delivery evidence`);
  if (row.omittedReason !== undefined && !nonEmpty(row.omittedReason)) {
    invalid(`${context} has an empty omitted reason`);
  }
  return row as unknown as ExtensionResourceManifest;
}

function parseEntry(value: unknown, index: number): ExtensionCatalogEntry {
  const row = object(value);
  const context = `entry ${index + 1}`;
  if (!row || !nonEmpty(row.id)) invalid(`${context} has no stable ID`);
  exact(row, [
    "id", "kind", "name", "aliases", "scope", "sourceFormat", "sourceId", "displayPath", "appliesTo",
    "description", "whenToUse", "enabled", "valid", "trust", "support", "userInvocable", "modelInvocable",
    "argumentDialect", "argumentHint", "metadata", "extensions", "entrySha256", "bodySha256", "bundleSha256",
    "entryBytes", "bodyBytes", "resources", "warnings", "owner",
  ], context);
  if (!ENTRY_KINDS.has(String(row.kind))) invalid(`${context} has an unsupported kind`);
  if (!nonEmpty(row.name)) invalid(`${context} has no name`);
  if (!strings(row.aliases)) invalid(`${context} aliases must be non-empty strings`);
  unique(row.aliases, `${context} aliases`);
  if (!SCOPES.has(String(row.scope))) invalid(`${context} has an unsupported scope`);
  if (!SOURCE_FORMATS.has(String(row.sourceFormat))) invalid(`${context} has an unsupported source format`);
  if (!nonEmpty(row.sourceId)) invalid(`${context} has no source ID`);
  if (!safeDisplay(row.displayPath)) invalid(`${context} has an unsafe display path`);
  if (!safeDisplay(row.appliesTo)) invalid(`${context} has an invalid applicability path`);
  if (typeof row.description !== "string") invalid(`${context} has no description string`);
  if (row.whenToUse !== undefined && typeof row.whenToUse !== "string") invalid(`${context} has invalid activation guidance`);
  if (typeof row.enabled !== "boolean" || typeof row.valid !== "boolean") {
    invalid(`${context} is missing enabled or valid evidence`);
  }
  if (!TRUST.has(String(row.trust))) invalid(`${context} has an unsupported trust state`);
  if (!SUPPORT.has(String(row.support))) invalid(`${context} has an unsupported support state`);
  if (typeof row.userInvocable !== "boolean" || typeof row.modelInvocable !== "boolean") {
    invalid(`${context} is missing invocation policy evidence`);
  }
  if (!ARGUMENT_DIALECTS.has(String(row.argumentDialect))) invalid(`${context} has an unsupported argument dialect`);
  if (row.argumentHint !== undefined && typeof row.argumentHint !== "string") invalid(`${context} has an invalid argument hint`);
  if (!object(row.metadata) || !object(row.extensions)) invalid(`${context} metadata and extensions must be objects`);
  if (!digest(row.entrySha256) || !digest(row.bodySha256) || !digest(row.bundleSha256)) {
    invalid(`${context} has invalid content digests`);
  }
  if (!natural(row.entryBytes) || !natural(row.bodyBytes)) invalid(`${context} has invalid byte evidence`);
  if (!Array.isArray(row.resources)) invalid(`${context} resources must be an array`);
  const resources = row.resources.map((resource, resourceIndex) => parseResource(resource, `${context} resource ${resourceIndex + 1}`));
  unique(resources.map((resource) => resource.id), `${context} resource IDs`);
  if (!Array.isArray(row.warnings)) invalid(`${context} warnings must be an array`);
  const warnings = row.warnings.map((warning, warningIndex) => parseDiagnostic(warning, `${context} warning ${warningIndex + 1}`));
  const owner = row.owner === undefined ? undefined : parsePluginOwner(row.owner, `${context} owner`);
  return {
    ...row,
    aliases: [...row.aliases],
    metadata: { ...row.metadata as Record<string, unknown> },
    extensions: { ...row.extensions as Record<string, unknown> },
    resources,
    warnings,
    ...(owner ? { owner } : {}),
  } as unknown as ExtensionCatalogEntry;
}

export function parseExtensionCatalogEntry(value: unknown): ExtensionCatalogEntry {
  return parseEntry(value, 0);
}

function parseAlias(value: unknown, index: number): ExtensionAliasResolution {
  const row = object(value);
  if (!row || !nonEmpty(row.alias)) invalid(`alias ${index + 1} has no name`);
  if (row.status !== "unique" && row.status !== "ambiguous") invalid(`alias ${row.alias} has an unsupported status`);
  if (!strings(row.extensionIds) || row.extensionIds.length === 0) invalid(`alias ${row.alias} has no extension IDs`);
  unique(row.extensionIds, `alias ${row.alias} extension IDs`);
  if (row.status === "unique" && row.extensionIds.length !== 1) invalid(`unique alias ${row.alias} must resolve to one extension`);
  if (row.status === "ambiguous" && row.extensionIds.length < 2) invalid(`ambiguous alias ${row.alias} must identify every conflict`);
  if (!nonEmpty(row.reason)) invalid(`alias ${row.alias} has no resolution reason`);
  return row as unknown as ExtensionAliasResolution;
}

function parseConflict(value: unknown, index: number): ExtensionConflict {
  const row = object(value);
  if (!row || !nonEmpty(row.shortName)) invalid(`conflict ${index + 1} has no short name`);
  if (!strings(row.extensionIds) || row.extensionIds.length < 2) invalid(`conflict ${row.shortName} must identify at least two extensions`);
  unique(row.extensionIds, `conflict ${row.shortName} extension IDs`);
  if (row.resolution !== "stable-id-required") invalid(`conflict ${row.shortName} has an unsupported resolution`);
  if (!nonEmpty(row.reason)) invalid(`conflict ${row.shortName} has no reason`);
  return row as unknown as ExtensionConflict;
}

function parseLimits(value: unknown): ExtensionCatalog["limits"] {
  const row = object(value);
  const keys: Array<keyof ExtensionCatalog["limits"]> = [
    "maxEntries",
    "maxDescriptionChars",
    "maxEntryBytes",
    "maxFilesPerBundle",
    "maxResourceFileBytes",
    "maxBundleBytes",
    "maxCatalogBytes",
    "maxSelectedSupportBytes",
    "maxRenderedBytes",
    "maxArgumentBytes",
    "maxImplicitInvocations",
  ];
  if (!row || keys.some((key) => !natural(row[key]))) invalid("catalog limits are incomplete");
  return Object.fromEntries(keys.map((key) => [key, row[key]])) as unknown as ExtensionCatalog["limits"];
}

export function parseExtensionCatalog(value: unknown): ExtensionCatalog {
  const row = object(value);
  if (!row || row.protocol !== "spaghedag.extensions" || row.version !== 1 || row.view !== "catalog") {
    invalid("unsupported catalog protocol");
  }
  if (typeof row.frozen !== "boolean") invalid("catalog has no frozen-state evidence");
  if (row.taskId !== undefined && !nonEmpty(row.taskId)) invalid("catalog has an invalid task ID");
  if (row.frozen && !nonEmpty(row.taskId)) invalid("a frozen catalog must identify its task");
  if (!timestamp(row.capturedAt)) invalid("catalog has an invalid capture time");
  if (!digest(row.digest)) invalid("catalog has an invalid digest");
  if (!safeDisplay(row.workspaceLabel)) invalid("catalog has no safe workspace label");
  if (!Array.isArray(row.entries)) invalid("catalog entries must be an array");
  const entries = row.entries.map(parseEntry);
  unique(entries.map((entry) => entry.id), "catalog entry IDs");
  const entryIds = new Set(entries.map((entry) => entry.id));
  if (!Array.isArray(row.aliases)) invalid("catalog aliases must be an array");
  const aliases = row.aliases.map(parseAlias);
  unique(aliases.map((alias) => alias.alias), "catalog aliases");
  for (const alias of aliases) {
    if (alias.extensionIds.some((id) => !entryIds.has(id))) invalid(`alias ${alias.alias} refers to an unknown extension`);
  }
  if (!Array.isArray(row.conflicts)) invalid("catalog conflicts must be an array");
  const conflicts = row.conflicts.map(parseConflict);
  unique(conflicts.map((conflict) => conflict.shortName), "catalog conflict names");
  for (const conflict of conflicts) {
    if (conflict.extensionIds.some((id) => !entryIds.has(id))) invalid(`conflict ${conflict.shortName} refers to an unknown extension`);
  }
  if (!Array.isArray(row.warnings)) invalid("catalog warnings must be an array");
  const warnings = row.warnings.map((warning, index) => parseDiagnostic(warning, `catalog warning ${index + 1}`));
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "catalog",
    frozen: row.frozen,
    ...(row.taskId !== undefined ? { taskId: row.taskId as string } : {}),
    capturedAt: row.capturedAt,
    digest: row.digest,
    workspaceLabel: row.workspaceLabel,
    entries,
    aliases,
    conflicts,
    warnings,
    limits: parseLimits(row.limits),
  };
}

export function parseExtensionDetail(value: unknown): ExtensionDetailResponse {
  const row = object(value);
  if (!row || row.protocol !== "spaghedag.extensions" || row.version !== 1 || row.view !== "detail") {
    invalid("unsupported detail protocol");
  }
  if (typeof row.frozen !== "boolean") invalid("detail has no frozen-state evidence");
  if (row.frozen) {
    if (!nonEmpty(row.taskId)) invalid("frozen detail has no task identity");
    if (row.sourceDivergence !== undefined) invalid("frozen detail cannot claim live source divergence");
    if (row.diagnostics !== undefined) invalid("frozen detail diagnostics belong on the frozen entry");
  } else {
    if (row.taskId !== undefined) invalid("live detail cannot claim a frozen task identity");
    if (row.sourceDivergence !== "live") invalid("live detail has no source-divergence evidence");
    if (!Array.isArray(row.diagnostics)) invalid("live detail has no containment diagnostics");
  }
  const entry = parseEntry(row.entry, 0);
  if (row.entryText !== undefined && typeof row.entryText !== "string") invalid("detail entry text must be a string");
  if (!Array.isArray(row.resources)) invalid("detail resources must be an array");
  const resources = row.resources.map((value, index) => {
    const item = object(value);
    if (!item) invalid(`detail resource ${index + 1} is not an object`);
    const manifest = parseResource(item.manifest, `detail resource ${index + 1}`);
    if (item.text !== undefined && typeof item.text !== "string") invalid(`detail resource ${manifest.id} text is invalid`);
    if (item.blockedReason !== undefined && !nonEmpty(item.blockedReason)) invalid(`detail resource ${manifest.id} blocked reason is empty`);
    const hasText = item.text !== undefined;
    const hasBlockedReason = item.blockedReason !== undefined;
    if (hasText === hasBlockedReason) invalid(`detail resource ${manifest.id} must provide exactly one of text or blockedReason`);
    const catalogResource = entry.resources.find((candidate) => candidate.id === manifest.id);
    if (!catalogResource || catalogResource.sha256 !== manifest.sha256) {
      invalid(`detail resource ${manifest.id} does not match the frozen manifest`);
    }
    return {
      manifest,
      ...(item.text !== undefined ? { text: item.text as string } : {}),
      ...(item.blockedReason !== undefined ? { blockedReason: item.blockedReason as string } : {}),
    };
  });
  unique(resources.map((resource) => resource.manifest.id), "detail resource IDs");
  const supportingManifests = entry.resources.filter((manifest) => manifest.kind !== "entry");
  if (resources.some((resource) => resource.manifest.kind === "entry")) {
    invalid("detail resources must not duplicate entryText");
  }
  if (resources.length !== supportingManifests.length
    || supportingManifests.some((manifest) => !resources.some((resource) => resource.manifest.id === manifest.id))) {
    invalid("detail resources do not cover the complete supporting-file manifest");
  }
  const base = {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "detail",
    entry,
    ...(row.entryText !== undefined ? { entryText: row.entryText } : {}),
    resources,
  } as const;
  return row.frozen
    ? { ...base, frozen: true, taskId: row.taskId as string }
    : {
        ...base,
        frozen: false,
        sourceDivergence: "live",
        diagnostics: (row.diagnostics as unknown[]).map((diagnostic, index) => parseDiagnostic(diagnostic, `live detail diagnostic ${index + 1}`)),
      };
}

function parseInvocation(value: unknown, index: number): ExtensionInvocationRecord {
  const row = object(value);
  const context = `invocation ${index + 1}`;
  if (!row || !nonEmpty(row.invocationId) || !nonEmpty(row.associationId) || !nonEmpty(row.extensionId)) {
    invalid(`${context} has incomplete identity evidence`);
  }
  if (!ENTRY_KINDS.has(String(row.kind)) || !nonEmpty(row.name)) invalid(`${context} has an invalid extension identity`);
  if (row.activation !== "explicit" && row.activation !== "implicit") invalid(`${context} has an invalid activation`);
  if (!nonEmpty(row.reason)) invalid(`${context} has no activation reason`);
  if (![row.catalogDigest, row.entrySha256, row.bundleSha256, row.argsSha256, row.expandedArgsSha256, row.renderedSha256].every(digest)) {
    invalid(`${context} has invalid digests`);
  }
  if (row.expansionEngine !== "spaghedag.arguments/1") invalid(`${context} has an unsupported expansion engine`);
  if (!natural(row.argsBytes) || !natural(row.renderedBytes)) invalid(`${context} has invalid byte evidence`);
  if (!strings(row.selectedResourceIds) || !strings(row.manifestOnlyResourceIds)) invalid(`${context} resource IDs must be arrays`);
  unique(row.selectedResourceIds, `${context} selected resource IDs`);
  unique(row.manifestOnlyResourceIds, `${context} manifest resource IDs`);
  if (!SUPPORT.has(String(row.support))) invalid(`${context} has an unsupported support state`);
  if (!Array.isArray(row.diagnostics)) invalid(`${context} diagnostics must be an array`);
  const diagnostics = row.diagnostics.map((diagnostic, diagnosticIndex) => parseDiagnostic(diagnostic, `${context} diagnostic ${diagnosticIndex + 1}`));
  if (!timestamp(row.createdAt)) invalid(`${context} has an invalid creation time`);
  return { ...row, diagnostics } as unknown as ExtensionInvocationRecord;
}

export function parseExtensionInvocations(value: unknown): ExtensionInvocationsResponse {
  const row = object(value);
  if (!row || row.protocol !== "spaghedag.extensions" || row.version !== 1 || row.view !== "invocations") {
    invalid("unsupported invocation protocol");
  }
  if (!nonEmpty(row.taskId) || typeof row.frozen !== "boolean") invalid("invocations have no task or frozen-state evidence");
  if (!Array.isArray(row.invocations)) invalid("invocations must be an array");
  const invocations = row.invocations.map(parseInvocation);
  unique(invocations.map((invocation) => invocation.invocationId), "invocation IDs");
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "invocations",
    taskId: row.taskId,
    frozen: row.frozen,
    invocations,
  };
}

export interface ExtensionCatalogView {
  entries: ExtensionCatalogEntry[];
  skills: number;
  commands: number;
  enabled: number;
  degraded: number;
  unsupported: number;
  invalid: number;
  warningCount: number;
}

export function projectExtensionCatalog(catalog: ExtensionCatalog): ExtensionCatalogView {
  const entries = [...catalog.entries];
  return {
    entries,
    skills: entries.filter((entry) => entry.kind === "skill").length,
    commands: entries.filter((entry) => entry.kind === "command").length,
    enabled: entries.filter((entry) => entry.enabled).length,
    degraded: entries.filter((entry) => entry.support === "degraded").length,
    unsupported: entries.filter((entry) => entry.support === "unsupported").length,
    invalid: entries.filter((entry) => !entry.valid).length,
    warningCount: catalog.warnings.length + entries.reduce((total, entry) => total + entry.warnings.length, 0),
  };
}

export function filterExtensionEntries(
  entries: ExtensionCatalogEntry[],
  query: string,
  kind: "all" | ExtensionCatalogEntry["kind"] = "all",
): ExtensionCatalogEntry[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((entry) => {
    if (kind !== "all" && entry.kind !== kind) return false;
    const haystack = [
      entry.name,
      ...entry.aliases,
      entry.id,
      entry.description,
      entry.whenToUse ?? "",
      entry.scope,
      entry.sourceFormat,
      entry.displayPath,
      entry.appliesTo,
      entry.support,
      entry.trust,
    ].join(" ").toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export interface ExtensionComposerTrigger {
  kind: "skill" | "command";
  start: number;
  end: number;
  query: string;
}

/** Find an active @ token anywhere, or a / command token only at message start. */
export function findExtensionTrigger(value: string, caret = value.length): ExtensionComposerTrigger | undefined {
  const prefix = value.slice(0, caret);
  const command = prefix.match(/^\/([^\s/]*)$/u);
  if (command) return { kind: "command", start: 0, end: caret, query: command[1] ?? "" };
  const skill = prefix.match(/(?:^|\s)@([^\s@]*)$/u);
  if (!skill) return undefined;
  const token = skill[0];
  const atOffset = token.lastIndexOf("@");
  const start = caret - token.length + atOffset;
  return { kind: "skill", start, end: caret, query: skill[1] ?? "" };
}

export function removeExtensionTrigger(value: string, trigger: ExtensionComposerTrigger): string {
  return `${value.slice(0, trigger.start)}${value.slice(trigger.end)}`;
}

/**
 * Detect only unambiguous, explicit extension spellings in already-authored
 * text. Plain names are intentionally ignored because ordinary prose must not
 * be mistaken for an invocation. This is a UI safety check for raw-text steer;
 * the server remains the sole extension resolver for queued turns.
 */
export function recognizedExtensionAliasInPrompt(
  value: string,
  catalog: ExtensionCatalog | undefined,
): string | undefined {
  if (!catalog || !value) return undefined;
  const uniqueAliases = new Set(
    catalog.aliases
      .filter((resolution) => resolution.status === "unique")
      .map((resolution) => resolution.alias.toLocaleLowerCase()),
  );
  const firstToken = value.match(/^([^\s]+)/u)?.[1]?.toLocaleLowerCase();
  if (firstToken?.startsWith("/") && uniqueAliases.has(firstToken)) return firstToken;

  for (const token of value.matchAll(/(?:^|\s)(\$[^\s$]+)/gu)) {
    const alias = token[1]?.toLocaleLowerCase();
    if (alias && uniqueAliases.has(alias)) return alias;
  }

  const names = new Map<string, number>();
  for (const entry of catalog.entries) {
    const name = entry.name.toLocaleLowerCase();
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  for (const token of value.matchAll(/(?:^|\s)@([^\s@]+)/gu)) {
    const name = token[1]?.toLocaleLowerCase();
    if (name && names.get(name) === 1) return `@${name}`;
  }
  return undefined;
}

export interface StagedExtension {
  extensionId: string;
  kind: ExtensionCatalogEntry["kind"];
  name: string;
  argsRaw: string;
  catalogDigest: string;
}

// Graph-mounted definitions use the same provider-neutral v1 argument ceiling
// as the catalog resolver. Callers with a concrete catalog should pass its
// advertised limit to validation/UI instead of assuming this fallback.
export const DEFAULT_EXTENSION_ARGUMENT_BYTES = 32 * 1024;

export function extensionArgumentBytes(argsRaw: string): number {
  return new TextEncoder().encode(argsRaw).byteLength;
}

export function setNodeExtensionArgs(
  current: Record<string, string> | undefined,
  extensionId: string,
  argsRaw: string,
): Record<string, string> {
  // Deliberately preserve the exact raw string. Placeholder expansion belongs
  // exclusively to the server's frozen-catalog argument engine.
  return { ...(current ?? {}), [extensionId]: argsRaw };
}

export function retainNodeExtensionArgs(
  current: Record<string, string> | undefined,
  extensionIds: string[],
): Record<string, string> | undefined {
  if (!current) return undefined;
  const mounted = new Set(extensionIds);
  const retained = Object.entries(current).filter(([id]) => mounted.has(id));
  return retained.length ? Object.fromEntries(retained) : undefined;
}

export function stageExtension(
  staged: StagedExtension[],
  entry: ExtensionCatalogEntry,
  catalogDigest: string,
): StagedExtension[] {
  if (staged.some((item) => item.extensionId === entry.id)) return staged;
  return [...staged, {
    extensionId: entry.id,
    kind: entry.kind,
    name: entry.name,
    argsRaw: "",
    catalogDigest,
  }];
}

export function buildExtensionSelection(
  staged: StagedExtension[],
  implicit: ExtensionSelection["implicit"],
  catalogDigest?: string,
): ExtensionSelection {
  const explicit: ExtensionExplicitSelection[] = staged.map((item) => ({
    extensionId: item.extensionId,
    ...(item.argsRaw ? { argsRaw: item.argsRaw } : {}),
  }));
  return {
    explicit,
    implicit,
    ...(catalogDigest ? { expectedCatalogDigest: catalogDigest } : {}),
  };
}

/** True when any staged skill came from a different catalog snapshot. */
export function stagedSnapshotsStale(catalog: ExtensionCatalog | undefined, staged: StagedExtension[]): boolean {
  if (!catalog || staged.length === 0) return false;
  return staged.some((selection) => selection.catalogDigest !== catalog.digest);
}

/** Re-bind staged skills to the current catalog; unknown ids stay untouched. */
export function rebindStagedExtensions(staged: StagedExtension[], catalog: ExtensionCatalog): StagedExtension[] {
  return staged.map((selection) =>
    catalog.entries.some((entry) => entry.id === selection.extensionId)
      ? { ...selection, catalogDigest: catalog.digest }
      : selection,
  );
}

export function stagedExtensionIssues(catalog: ExtensionCatalog | undefined, staged: StagedExtension[]): string[] {
  if (!staged.length) return [];
  if (!catalog) return ["The extension catalog is unavailable; staged IDs cannot be verified."];
  const entries = new Map(catalog.entries.map((entry) => [entry.id, entry]));
  const issues: string[] = [];
  for (const selection of staged) {
    const entry = entries.get(selection.extensionId);
    if (!entry) issues.push(`${selection.name} is not present in this catalog.`);
    else {
      const blocked = extensionStageBlockReason(entry);
      if (blocked) issues.push(`${entry.name}: ${blocked}`);
    }
    if (extensionArgumentBytes(selection.argsRaw) > catalog.limits.maxArgumentBytes) {
      issues.push(`${selection.name} arguments exceed the ${catalog.limits.maxArgumentBytes}-byte limit.`);
    }
    if (selection.catalogDigest !== catalog.digest) issues.push(`${selection.name} was staged from a different catalog snapshot.`);
  }
  return issues;
}

export function extensionStageBlockReason(entry: ExtensionCatalogEntry): string | undefined {
  if (!entry.enabled) return "This definition is disabled by its source configuration.";
  if (!entry.valid) return "This definition is invalid and cannot be invoked.";
  if (entry.trust === "untrusted") return "Bind or register this workspace as a trusted project before invoking this definition.";
  if (!entry.userInvocable) return "This definition is model-only and cannot be staged explicitly.";
  if (entry.support === "unsupported") return "This definition uses behavior the safe v1 runtime cannot execute.";
  return undefined;
}

export function extensionInvocationPolicy(entry: ExtensionCatalogEntry): string {
  if (entry.userInvocable && entry.modelInvocable) return "Operator + model";
  if (entry.userInvocable) return "Operator only";
  if (entry.modelInvocable) return "Model only";
  return "Not invocable";
}

export function extensionScopeLabel(scope: ExtensionCatalogEntry["scope"]): string {
  if (scope === "admin") return "Admin";
  if (scope === "system") return "System";
  if (scope === "user") return "User";
  return "Project";
}

export function extensionSupportLabel(support: ExtensionCatalogEntry["support"]): string {
  if (support === "fully-supported") return "Supported";
  if (support === "degraded") return "Degraded";
  return "Unsupported";
}

export function formatExtensionBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function shortExtensionDigest(value: string): string {
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

export function isCanonicalNodeExtensionId(value: string): boolean {
  return CANONICAL_NODE_EXTENSION_ID.test(value);
}

export function addNodeExtensionId(
  current: string[],
  candidate: string,
): { ids: string[]; issue?: string } {
  const id = candidate.trim();
  if (!isCanonicalNodeExtensionId(id)) {
    return { ids: current, issue: "Use the canonical ext_ ID followed by its 64-character SHA-256 identity." };
  }
  if (current.includes(id)) return { ids: current, issue: "That extension is already mounted on this node." };
  if (current.length >= 16) return { ids: current, issue: "A graph node can mount at most 16 extensions." };
  return { ids: [...current, id] };
}

export function invocationPhaseRank(phase: string): number {
  return INVOCATION_PHASES.has(phase) ? ["prepared", "delivered", "completed", "failed"].indexOf(phase) : -1;
}
