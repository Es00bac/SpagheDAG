import type {
  McpCatalog,
  McpEnvironmentBinding,
  McpHeaderBinding,
  McpRegistryCommandIntent,
  McpRegistryCommandResult,
  McpSelection,
  McpServerEntry,
  McpServerInput,
  McpServerResource,
  McpServerTransport,
  PluginComponentOwner,
  WsEvent,
} from "./types";

export const MCP_PROTOCOL = "spaghedag.mcp-catalog" as const;
export const MCP_COMMAND_PROTOCOL = "spaghedag.mcp-commands" as const;
export const MCP_RESULT_PROTOCOL = "spaghedag.mcp-command-results" as const;
export const MCP_VERSION = 1 as const;
export const MCP_DEFAULT_LIMITS = {
  maxServers: 64,
  maxSelectedServers: 16,
  maxNameBytes: 64,
  maxArgs: 64,
  maxArgBytes: 2_048,
  maxBindings: 32,
  maxUrlBytes: 4_096,
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENVIRONMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const UNSAFE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const INLINE_CREDENTIAL_ARGUMENT = /^--?(?:api[-_]?key|token|secret|password|authorization|credential)(?:$|[=:])/i;
const INTENT_TYPES = new Set<McpRegistryCommandIntent["type"]>(["mcp.put", "mcp.set-enabled", "mcp.delete"]);

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) invalid(`${label} contains unsupported field ${extra}`);
}

function invalid(detail: string): never {
  throw new Error(`server returned invalid MCP data: ${detail}`);
}

function text(value: unknown, label: string, maxBytes = 4_096): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${label} must be a non-empty string`);
  const normalized = value.trim();
  if (UNSAFE_CONTROL.test(normalized) || new TextEncoder().encode(normalized).byteLength > maxBytes) {
    invalid(`${label} exceeds its safe text bounds`);
  }
  return normalized;
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(`${label} must be an epoch-millisecond number`);
  return value;
}

function natural(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(`${label} must be a non-negative safe integer`);
  return Number(value);
}

function positive(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) invalid(`${label} must be a positive safe integer`);
  return Number(value);
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) invalid(`${label} must be a canonical UUID`);
  return value.toLowerCase();
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) invalid(`${label} must be a lowercase SHA-256 digest`);
  return value;
}

function pluginOwner(value: unknown, label: string): PluginComponentOwner {
  const owner = object(value, label);
  exact(owner, ["type", "pluginId", "revisionId"], label);
  if (owner.type !== "plugin") invalid(`${label}.type must be plugin`);
  return {
    type: "plugin",
    pluginId: uuid(owner.pluginId, `${label}.pluginId`),
    revisionId: text(owner.revisionId, `${label}.revisionId`, 96),
  };
}

function environmentReference(value: unknown, label: string): { kind: "environment"; variable: string } {
  const source = object(value, `${label} source`);
  exact(source, ["kind", "variable"], `${label} source`);
  if (source.kind !== "environment" || typeof source.variable !== "string" || !ENVIRONMENT.test(source.variable)) {
    invalid(`${label} must reference a valid host environment variable`);
  }
  return { kind: "environment", variable: source.variable };
}

function bindings(
  value: unknown,
  kind: "environment" | "header",
  max = MCP_DEFAULT_LIMITS.maxBindings,
): McpEnvironmentBinding[] | McpHeaderBinding[] {
  const label = kind === "environment" ? "stdio environment bindings" : "HTTP header bindings";
  if (!Array.isArray(value) || value.length > max) invalid(`${label} exceed the configured limit`);
  const seen = new Set<string>();
  return value.map((candidate, index) => {
    const binding = object(candidate, `${label}[${index}]`);
    exact(binding, ["name", "source", "required"], `${label}[${index}]`);
    const validName = typeof binding.name === "string"
      && (kind === "environment" ? ENVIRONMENT.test(binding.name) : HEADER.test(binding.name));
    const key = typeof binding.name === "string"
      ? (kind === "header" ? binding.name.trim().toLowerCase() : binding.name)
      : "";
    if (!validName || seen.has(key)) invalid(`${label}[${index}] has an invalid or duplicate name`);
    if (typeof binding.required !== "boolean") invalid(`${label}[${index}].required must be boolean`);
    seen.add(key);
    return {
      name: kind === "header" ? (binding.name as string).trim() : binding.name as string,
      source: environmentReference(binding.source, `${label}[${index}]`),
      required: binding.required,
    };
  });
}

export function parseMcpServerInput(value: unknown): McpServerInput {
  const server = object(value, "server");
  exact(server, ["serverId", "name", "scope", "projectId", "enabled", "transport", "timeoutMs", "provenance"], "server");
  const serverId = uuid(server.serverId, "serverId");
  const name = text(server.name, "server name", MCP_DEFAULT_LIMITS.maxNameBytes);
  if (!NAME.test(name)) invalid("server name must use letters, digits, dot, underscore, or hyphen");
  if (name.toLowerCase() === "spaghedag-browser") invalid("server name spaghedag-browser is reserved for the built-in browser MCP");
  if (server.scope !== "user" && server.scope !== "project") invalid("scope must be user or project");
  const projectId = server.projectId === undefined ? undefined : text(server.projectId, "projectId", 256);
  if (server.scope === "project" && !projectId) invalid("project-scoped server requires projectId");
  if (server.scope === "user" && projectId) invalid("user-scoped server cannot carry projectId");
  if (typeof server.enabled !== "boolean") invalid("enabled must be boolean");
  const timeoutMs = positive(server.timeoutMs, "timeoutMs");
  if (timeoutMs < 1_000 || timeoutMs > 120_000) invalid("timeoutMs must be from 1000 through 120000");
  const transport = object(server.transport, "transport");
  if (transport.type === "stdio") {
    exact(transport, ["type", "command", "args", "env"], "stdio transport");
    const command = text(transport.command, "stdio command", 4_096);
    if (!command.startsWith("/")) invalid("stdio command must be an absolute executable path");
    if (!Array.isArray(transport.args) || transport.args.length > MCP_DEFAULT_LIMITS.maxArgs) invalid("stdio args exceed the configured limit");
    const args = transport.args.map((argument, index) => {
      if (typeof argument !== "string" || UNSAFE_CONTROL.test(argument) || new TextEncoder().encode(argument).byteLength > MCP_DEFAULT_LIMITS.maxArgBytes) {
        invalid(`stdio arg ${index} exceeds its safe bounds`);
      }
      if (INLINE_CREDENTIAL_ARGUMENT.test(argument)) invalid(`stdio arg ${index} appears to carry a credential; use an environment binding`);
      return argument;
    });
    return {
      serverId,
      name,
      scope: server.scope,
      ...(projectId ? { projectId } : {}),
      enabled: server.enabled,
      transport: { type: "stdio", command, args, env: bindings(transport.env, "environment") as McpEnvironmentBinding[] },
      timeoutMs,
      ...parseServerProvenance(server.provenance),
    };
  }
  if (transport.type !== "http" && transport.type !== "sse") invalid("transport must be stdio, http, or sse");
  exact(transport, ["type", "url", "headers"], `${String(transport.type)} transport`);
  const rawUrl = text(transport.url, "MCP URL", MCP_DEFAULT_LIMITS.maxUrlBytes);
  let url: URL;
  try { url = new URL(rawUrl); } catch { invalid("MCP URL is invalid"); }
  if ((url!.protocol !== "http:" && url!.protocol !== "https:") || url!.username || url!.password || url!.hash) {
    invalid("MCP URL must use HTTP(S) without credentials or a fragment");
  }
  if (url!.search) invalid("MCP URL query parameters are not persisted; use environment-backed headers");
  return {
    serverId,
    name,
    scope: server.scope,
    ...(projectId ? { projectId } : {}),
    enabled: server.enabled,
    transport: {
      type: transport.type,
      url: url!.toString(),
      headers: bindings(transport.headers, "header") as McpHeaderBinding[],
    },
    timeoutMs,
    ...parseServerProvenance(server.provenance),
  };
}

function parseServerProvenance(value: unknown): { provenance?: McpServerInput["provenance"] } {
  if (value === undefined) return {};
  const provenance = object(value, "provenance");
  exact(provenance, ["kind", "path", "taskId", "needsCredential"], "provenance");
  if (provenance.kind !== "harness-config" && provenance.kind !== "task-bootstrap") {
    invalid("provenance kind must be harness-config or task-bootstrap");
  }
  return {
    provenance: {
      kind: provenance.kind,
      ...(provenance.path !== undefined ? { path: text(provenance.path, "provenance path", 1024) } : {}),
      ...(provenance.taskId !== undefined ? { taskId: text(provenance.taskId, "provenance taskId", 300) } : {}),
      ...(provenance.needsCredential !== undefined ? { needsCredential: provenance.needsCredential === true } : {}),
    },
  };
}

export function parseMcpServerEntry(value: unknown): McpServerEntry {
  const entry = object(value, "server entry");
  exact(entry, [
    "serverId", "name", "scope", "projectId", "enabled", "transport", "timeoutMs", "provenance", "source", "owner",
    "serverRevision", "configDigest", "readiness", "createdAt", "updatedAt",
  ], "server entry");
  const base = parseMcpServerInput({
    serverId: entry.serverId,
    name: entry.name,
    scope: entry.scope,
    ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
    enabled: entry.enabled,
    transport: entry.transport,
    timeoutMs: entry.timeoutMs,
    ...(entry.provenance !== undefined ? { provenance: entry.provenance } : {}),
  });
  if (entry.source !== "configured" && entry.source !== "plugin") invalid("server source must be configured or plugin");
  const owner = entry.owner === undefined ? undefined : pluginOwner(entry.owner, "server owner");
  if ((entry.source === "plugin") !== Boolean(owner)) invalid("plugin server source requires exact owner provenance, and configured servers must omit it");
  const readiness = object(entry.readiness, "server readiness");
  exact(readiness, ["state", "missingEnvironmentVariables", "evidence", "checkedAt", "reason"], "server readiness");
  if (!["ready", "missing_credentials", "invalid", "unsupported_transport"].includes(String(readiness.state))) {
    invalid("server readiness state is unsupported");
  }
  if (!Array.isArray(readiness.missingEnvironmentVariables)
    || readiness.missingEnvironmentVariables.some((item) => typeof item !== "string" || !ENVIRONMENT.test(item))
    || new Set(readiness.missingEnvironmentVariables).size !== readiness.missingEnvironmentVariables.length) {
    invalid("missing environment references are invalid or duplicated");
  }
  if (readiness.evidence !== "static_validation" && readiness.evidence !== "adapter_admission") {
    invalid("readiness evidence is unsupported");
  }
  if (readiness.reason !== undefined) text(readiness.reason, "readiness reason");
  const createdAt = timestamp(entry.createdAt, "server createdAt");
  const updatedAt = timestamp(entry.updatedAt, "server updatedAt");
  if (updatedAt < createdAt) invalid("server updatedAt predates createdAt");
  return {
    ...base,
    source: entry.source,
    ...(owner ? { owner } : {}),
    serverRevision: positive(entry.serverRevision, "serverRevision"),
    configDigest: digest(entry.configDigest, "configDigest"),
    readiness: {
      state: readiness.state as McpServerEntry["readiness"]["state"],
      missingEnvironmentVariables: [...readiness.missingEnvironmentVariables] as string[],
      evidence: readiness.evidence,
      checkedAt: timestamp(readiness.checkedAt, "readiness checkedAt"),
      ...(readiness.reason !== undefined ? { reason: readiness.reason as string } : {}),
    },
    createdAt,
    updatedAt,
  };
}

export function parseMcpCatalog(value: unknown, expected: { projectId?: string; taskId?: string } = {}): McpCatalog {
  const catalog = object(value, "catalog");
  exact(catalog, [
    "protocol", "version", "frozen", "taskId", "projectId", "revision", "capturedAt", "digest", "entries",
    "selectedServerIds", "conflicts", "warnings", "capabilities", "limits",
  ], "catalog");
  if (catalog.protocol !== MCP_PROTOCOL || catalog.version !== MCP_VERSION || typeof catalog.frozen !== "boolean") {
    invalid("catalog protocol, version, or frozen state is invalid");
  }
  const taskId = catalog.taskId === undefined ? undefined : text(catalog.taskId, "catalog taskId", 256);
  const projectId = catalog.projectId === undefined ? undefined : text(catalog.projectId, "catalog projectId", 256);
  if (expected.taskId !== undefined && taskId !== expected.taskId) invalid("catalog does not belong to the selected task");
  if (expected.projectId !== undefined && projectId !== expected.projectId) invalid("catalog does not belong to the selected project");
  if (catalog.frozen && typeof catalog.taskId !== "string") invalid("frozen catalog must belong to a task");
  if (!Array.isArray(catalog.entries)) invalid("catalog entries must be an array");
  const entries = catalog.entries.map(parseMcpServerEntry);
  const ids = new Set(entries.map((entry) => entry.serverId));
  if (ids.size !== entries.length) invalid("catalog contains duplicate server IDs");
  if (!Array.isArray(catalog.selectedServerIds)) invalid("selectedServerIds must be an array");
  const selectedServerIds = catalog.selectedServerIds.map((id, index) => uuid(id, `selectedServerIds[${index}]`));
  if (new Set(selectedServerIds).size !== selectedServerIds.length || selectedServerIds.some((id) => !ids.has(id))) {
    invalid("selected server IDs must be unique catalog members");
  }
  if (!Array.isArray(catalog.conflicts)) invalid("catalog conflicts must be an array");
  const conflicts = catalog.conflicts.map((candidate, index) => {
    const conflict = object(candidate, `conflict ${index + 1}`);
    exact(conflict, ["name", "serverIds", "resolution", "reason"], `conflict ${index + 1}`);
    if (!Array.isArray(conflict.serverIds) || conflict.serverIds.length < 2) invalid(`conflict ${index + 1} needs at least two server IDs`);
    const serverIds = conflict.serverIds.map((id) => uuid(id, `conflict ${index + 1} server ID`));
    if (new Set(serverIds).size !== serverIds.length || serverIds.some((id) => !ids.has(id))) invalid(`conflict ${index + 1} references invalid servers`);
    if (conflict.resolution !== "stable-id-required") invalid(`conflict ${index + 1} has unsupported resolution`);
    return { name: text(conflict.name, `conflict ${index + 1} name`), serverIds, resolution: "stable-id-required" as const, reason: text(conflict.reason, `conflict ${index + 1} reason`) };
  });
  if (!Array.isArray(catalog.warnings)) invalid("catalog warnings must be an array");
  const warnings = catalog.warnings.map((candidate, index) => {
    const warning = object(candidate, `warning ${index + 1}`);
    exact(warning, ["code", "message", "serverId"], `warning ${index + 1}`);
    const serverId = warning.serverId === undefined ? undefined : uuid(warning.serverId, `warning ${index + 1} serverId`);
    if (serverId && !ids.has(serverId)) invalid(`warning ${index + 1} references an unknown server`);
    return { code: text(warning.code, `warning ${index + 1} code`), message: text(warning.message, `warning ${index + 1} message`), ...(serverId ? { serverId } : {}) };
  });
  if (!warnings.some((warning) => warning.code === "mcp_timeout_advisory_only")) {
    invalid("catalog must disclose that timeout metadata is advisory and unenforced");
  }
  const capabilities = object(catalog.capabilities, "catalog capabilities");
  exact(capabilities, ["transports", "oauth", "credentialStorage", "toolPolicyEnforcement", "liveHealthProbe"], "catalog capabilities");
  if (!Array.isArray(capabilities.transports)
    || capabilities.transports.some((transport) => !["stdio", "http", "sse"].includes(String(transport)))
    || new Set(capabilities.transports).size !== capabilities.transports.length
    || capabilities.oauth !== "unsupported"
    || capabilities.credentialStorage !== "environment_references"
    || capabilities.toolPolicyEnforcement !== "provider_managed_unverified"
    || capabilities.liveHealthProbe !== false) invalid("catalog capability truth is invalid");
  const limits = object(catalog.limits, "catalog limits");
  exact(limits, Object.keys(MCP_DEFAULT_LIMITS), "catalog limits");
  const parsedLimits = Object.fromEntries(Object.keys(MCP_DEFAULT_LIMITS).map((key) => [key, positive(limits[key], `limits.${key}`)])) as unknown as McpCatalog["limits"];
  if (entries.length > parsedLimits.maxServers || selectedServerIds.length > parsedLimits.maxSelectedServers) invalid("catalog exceeds its declared limits");
  return {
    protocol: MCP_PROTOCOL,
    version: MCP_VERSION,
    frozen: catalog.frozen,
    ...(taskId ? { taskId } : {}),
    ...(projectId ? { projectId } : {}),
    revision: natural(catalog.revision, "catalog revision"),
    capturedAt: timestamp(catalog.capturedAt, "catalog capturedAt"),
    digest: digest(catalog.digest, "catalog digest"),
    entries,
    selectedServerIds,
    conflicts,
    warnings,
    capabilities: {
      transports: [...capabilities.transports] as McpServerTransport[],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: parsedLimits,
  };
}

export function parseMcpServerResponse(value: unknown, expectedServerId: string): McpServerResource {
  const response = object(value, "server response");
  exact(response, ["protocol", "version", "catalogDigest", "server"], "server response");
  if (response.protocol !== "spaghedag.mcp-server" || response.version !== 1) invalid("server response protocol is invalid");
  const server = parseMcpServerEntry(response.server);
  if (server.serverId !== uuid(expectedServerId, "expected serverId")) invalid("server response does not match requested ID");
  return { protocol: "spaghedag.mcp-server", version: 1, catalogDigest: digest(response.catalogDigest, "catalog digest"), server };
}

export function parseMcpSessionConfigurationEvent(value: unknown): Extract<WsEvent, { type: "mcp-session-configuration" }> {
  const event = object(value, "MCP session configuration event");
  exact(event, [
    "type", "phase", "nodeId", "provider", "sessionKey", "catalogDigest", "configurationDigest",
    "serverIds", "servers", "credentialState", "missingEnvironmentVariables", "adapterSupport",
    "healthClaim", "resumed", "reason", "ts",
  ], "MCP session configuration event");
  if (event.type !== "mcp-session-configuration") invalid("event type is invalid");
  if (!(["prepared", "adapter-accepted", "failed"] as unknown[]).includes(event.phase)) invalid("event phase is invalid");
  if (!(["claude", "codex", "kimi", "kimi-api", "glm"] as unknown[]).includes(event.provider)) invalid("event provider is invalid");
  if (!Array.isArray(event.serverIds) || event.serverIds.length > MCP_DEFAULT_LIMITS.maxSelectedServers + 1) invalid("event server IDs are invalid");
  const serverIds = event.serverIds.map((id, index) => {
    if (id === "builtin:playwright") return id;
    return uuid(id, `event serverIds[${index}]`);
  });
  if (new Set(serverIds).size !== serverIds.length) invalid("event server IDs must be unique");
  if (!Array.isArray(event.servers) || event.servers.length !== serverIds.length) invalid("event server evidence does not match its IDs");
  const servers = event.servers.map((candidate, index) => {
    const entry = object(candidate, `event servers[${index}]`);
    exact(entry, ["serverId", "name", "transport"], `event servers[${index}]`);
    const serverId = entry.serverId === "builtin:playwright" ? entry.serverId : uuid(entry.serverId, `event servers[${index}].serverId`);
    if (serverId !== serverIds[index]) invalid("event server evidence order does not match serverIds");
    const name = text(entry.name, `event servers[${index}].name`, MCP_DEFAULT_LIMITS.maxNameBytes);
    if (!NAME.test(name)) invalid(`event servers[${index}].name is invalid`);
    if (!(["stdio", "http", "sse"] as unknown[]).includes(entry.transport)) invalid(`event servers[${index}].transport is invalid`);
    return { serverId, name, transport: entry.transport as McpServerTransport };
  });
  if (event.credentialState !== "available" && event.credentialState !== "missing") invalid("event credential state is invalid");
  if (!Array.isArray(event.missingEnvironmentVariables)
    || event.missingEnvironmentVariables.some((variable) => typeof variable !== "string" || !ENVIRONMENT.test(variable))
    || new Set(event.missingEnvironmentVariables).size !== event.missingEnvironmentVariables.length) invalid("event missing environment references are invalid");
  if ((event.credentialState === "missing") !== (event.missingEnvironmentVariables.length > 0)) invalid("event credential state contradicts missing environment references");
  const adapterSupport = object(event.adapterSupport, "event adapter support");
  exact(adapterSupport, ["stdio", "http", "sse"], "event adapter support");
  if (typeof adapterSupport.stdio !== "boolean" || typeof adapterSupport.http !== "boolean" || typeof adapterSupport.sse !== "boolean") invalid("event adapter support is invalid");
  if (event.healthClaim !== "configuration-only") invalid("event must not claim live health");
  if (event.resumed !== undefined && typeof event.resumed !== "boolean") invalid("event resumed flag is invalid");
  return {
    type: "mcp-session-configuration",
    phase: event.phase as "prepared" | "adapter-accepted" | "failed",
    nodeId: text(event.nodeId, "event nodeId", 512),
    provider: event.provider as Extract<WsEvent, { type: "mcp-session-configuration" }>["provider"],
    sessionKey: text(event.sessionKey, "event sessionKey", 512),
    catalogDigest: digest(event.catalogDigest, "event catalog digest"),
    configurationDigest: digest(event.configurationDigest, "event configuration digest"),
    serverIds,
    servers,
    credentialState: event.credentialState,
    missingEnvironmentVariables: [...event.missingEnvironmentVariables] as string[],
    adapterSupport: { stdio: adapterSupport.stdio, http: adapterSupport.http, sse: adapterSupport.sse },
    healthClaim: "configuration-only",
    ...(event.resumed !== undefined ? { resumed: event.resumed } : {}),
    reason: text(event.reason, "event reason", 4_096),
    ts: timestamp(event.ts, "event timestamp"),
  };
}

export function parseMcpSelection(value: unknown): McpSelection {
  const selection = object(value, "selection");
  exact(selection, ["mode", "serverIds", "expectedCatalogDigest"], "selection");
  if (selection.mode !== "enabled" && selection.mode !== "explicit" && selection.mode !== "none") invalid("selection mode is invalid");
  if (selection.serverIds !== undefined && !Array.isArray(selection.serverIds)) invalid("selection serverIds must be an array");
  const serverIds = (selection.serverIds ?? []).map((id, index) => uuid(id, `selection serverIds[${index}]`));
  if (new Set(serverIds).size !== serverIds.length || serverIds.length > MCP_DEFAULT_LIMITS.maxSelectedServers) invalid("selection server IDs are duplicated or over limit");
  if (selection.mode === "explicit" && serverIds.length === 0) invalid("explicit selection cannot be empty");
  if (selection.mode !== "explicit" && serverIds.length > 0) invalid("only explicit selection accepts server IDs");
  const expectedCatalogDigest = selection.expectedCatalogDigest === undefined ? undefined : digest(selection.expectedCatalogDigest, "expected catalog digest");
  if (selection.mode !== "none" && !expectedCatalogDigest) invalid("enabled and explicit MCP selections require the expected catalog digest");
  return { mode: selection.mode, ...(serverIds.length ? { serverIds } : {}), ...(expectedCatalogDigest ? { expectedCatalogDigest } : {}) };
}

export interface McpPluginCandidate {
  server: McpServerInput;
  owner: PluginComponentOwner;
}

export function mcpSelectionIssues(
  catalog: McpCatalog | undefined,
  selection: McpSelection,
  pluginCandidates: McpPluginCandidate[] = [],
): string[] {
  if (!catalog) return selection.mode === "none"
    ? []
    : ["The MCP catalog is unavailable, so the selected configuration cannot be frozen safely. Choose None to start without MCP."];
  const issues: string[] = [];
  const selectedIds = selection.mode === "none"
    ? []
    : selection.mode === "explicit"
      ? selection.serverIds ?? []
      : [
          ...catalog.entries.filter((entry) => entry.enabled).map((entry) => entry.serverId),
          ...pluginCandidates.filter((entry) => entry.server.enabled).map((entry) => entry.server.serverId),
        ];
  // Two versions of an empty set are equivalent: drift between empty
  // catalogs never blocks; the submit path rebinds to the current digest.
  if (selection.mode !== "none" && selectedIds.length > 0 && selection.expectedCatalogDigest !== catalog.digest) {
    issues.push("Review and bind this selection to the current catalog digest.");
  }
  if (selection.mode === "explicit" && selectedIds.length === 0) issues.push("Explicit MCP selection requires at least one stable server ID.");
  if (selectedIds.length > catalog.limits.maxSelectedServers) issues.push(`At most ${catalog.limits.maxSelectedServers} MCP servers may be selected.`);
  const pluginById = new Map(pluginCandidates.map((candidate) => [candidate.server.serverId, candidate.server]));
  const entries = selectedIds.map((id) => catalog.entries.find((entry) => entry.serverId === id) ?? pluginById.get(id));
  if (entries.some((entry) => !entry)) issues.push("One or more selected MCP server IDs are no longer in this catalog.");
  for (const entry of entries.flatMap((candidate) => candidate ? [candidate] : [])) {
    if (!entry.enabled) issues.push(`${entry.name} is disabled.`);
    if ("readiness" in entry) {
      const readiness = (entry as McpServerEntry).readiness;
      if (readiness.state !== "ready") issues.push(`${entry.name} is not admission-ready (${readiness.state.replace(/_/g, " ")}).`);
    }
  }
  const names = new Set<string>();
  for (const entry of entries.flatMap((candidate) => candidate ? [candidate] : [])) {
    const key = entry.name.toLowerCase();
    if (names.has(key)) issues.push(`Selected server name ${entry.name} is ambiguous; keep only one stable ID.`);
    names.add(key);
  }
  return [...new Set(issues)];
}

/** True when the selection is digest-stale over a NON-empty effective set. */
export function mcpBindingStale(catalog: McpCatalog | undefined, selection: McpSelection, pluginCandidates: McpPluginCandidate[] = []): boolean {
  if (!catalog || selection.mode === "none") return false;
  const effective = selection.mode === "explicit"
    ? selection.serverIds ?? []
    : [
        ...catalog.entries.filter((entry) => entry.enabled).map((entry) => entry.serverId),
        ...pluginCandidates.filter((entry) => entry.server.enabled).map((entry) => entry.server.serverId),
      ];
  return effective.length > 0 && selection.expectedCatalogDigest !== catalog.digest;
}

/** Re-bind a selection to the current catalog digest without changing its shape. */
export function rebindMcpSelection(selection: McpSelection, digest: string): McpSelection {
  if (selection.mode === "none") return selection;
  return {
    mode: selection.mode,
    ...(selection.serverIds ? { serverIds: [...selection.serverIds] } : {}),
    expectedCatalogDigest: digest,
  };
}

export function bindMcpSelection(catalog: McpCatalog, mode: McpSelection["mode"], serverIds: string[] = []): McpSelection {
  return parseMcpSelection({
    mode,
    ...(mode === "explicit" ? { serverIds } : {}),
    ...(mode === "none" ? {} : { expectedCatalogDigest: catalog.digest }),
  });
}

export function parseMcpRegistryCommandResult(
  value: unknown,
  expectedCommandId?: string,
  expectedIntentType?: McpRegistryCommandIntent["type"],
): McpRegistryCommandResult {
  const receipt = object(value, "command receipt");
  exact(receipt, ["protocol", "version", "commandId", "intentType", "status", "replayed", "revisionBefore", "revisionAfter", "result", "error"], "command receipt");
  if (receipt.protocol !== MCP_RESULT_PROTOCOL || receipt.version !== MCP_VERSION) invalid("command receipt protocol is invalid");
  const commandId = uuid(receipt.commandId, "receipt commandId");
  if (expectedCommandId && commandId !== uuid(expectedCommandId, "expected commandId")) invalid("receipt commandId does not match the dispatched command");
  if (typeof receipt.intentType !== "string" || !INTENT_TYPES.has(receipt.intentType as McpRegistryCommandIntent["type"])) invalid("receipt intent type is invalid");
  if (expectedIntentType && receipt.intentType !== expectedIntentType) invalid("receipt intent type does not match the dispatched command");
  if (receipt.status !== "applied" && receipt.status !== "rejected") invalid("receipt status is invalid");
  if (typeof receipt.replayed !== "boolean") invalid("receipt replayed flag is invalid");
  const revisionBefore = natural(receipt.revisionBefore, "receipt revisionBefore");
  const revisionAfter = natural(receipt.revisionAfter, "receipt revisionAfter");
  let result: McpRegistryCommandResult["result"];
  let error: McpRegistryCommandResult["error"];
  if (receipt.status === "applied") {
    if (revisionAfter !== revisionBefore + 1 || receipt.error !== undefined) invalid("applied receipt has invalid revision or error state");
    const source = object(receipt.result, "applied result");
    exact(source, ["server", "deletedServerId"], "applied result");
    if (receipt.intentType === "mcp.delete") {
      if (source.server !== undefined || source.deletedServerId === undefined) invalid("delete receipt requires only deletedServerId");
      result = { deletedServerId: uuid(source.deletedServerId, "deletedServerId") };
    } else {
      if (source.deletedServerId !== undefined || source.server === undefined) invalid("put/set-enabled receipt requires only server");
      result = { server: parseMcpServerEntry(source.server) };
    }
  } else {
    if (revisionAfter !== revisionBefore || receipt.result !== undefined) invalid("rejected receipt has invalid revision or result state");
    const source = object(receipt.error, "rejected error");
    exact(source, ["code", "message"], "rejected error");
    error = { code: text(source.code, "error code"), message: text(source.message, "error message") };
  }
  return {
    protocol: MCP_RESULT_PROTOCOL,
    version: MCP_VERSION,
    commandId,
    intentType: receipt.intentType as McpRegistryCommandIntent["type"],
    status: receipt.status,
    replayed: receipt.replayed,
    revisionBefore,
    revisionAfter,
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
  };
}
