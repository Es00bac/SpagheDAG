import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import type {
  Graph,
  GraphNode,
  McpCatalog,
  McpEnvironmentBinding,
  McpHeaderBinding,
  McpRegistryCommandEnvelope,
  McpRegistryCommandResult,
  McpSelection,
  McpServerEntry,
  McpServerInput,
  PluginComponentOwner,
  PluginMaterializedMcpDefinition,
  RunRecord,
} from "./types.js";
import {
  executeMcpRegistryCommand,
  getMcpRegistryRevision,
  getProject,
  listMcpServers,
} from "./store.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";

export const MCP_LIMITS = {
  maxServers: 64,
  maxSelectedServers: 16,
  maxNameBytes: 64,
  maxArgs: 64,
  maxArgBytes: 2_048,
  maxBindings: 32,
  maxUrlBytes: 4_096,
} as const;

/** Stable namespace reserved for SpagheDAG's built-in browser MCP mount. */
export const BUILTIN_BROWSER_MCP_NAME = "spaghedag-browser";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export class McpContractError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length > 0) {
    throw new McpContractError("mcp_invalid_shape", `${label} contains unsupported field ${extras[0]}`);
  }
}

function cleanString(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new McpContractError("mcp_invalid_value", `${label} must be a non-empty string`);
  }
  const text = value.trim();
  if (Buffer.byteLength(text, "utf8") > maxBytes || UNSAFE_CONTROL_RE.test(text)) {
    throw new McpContractError("mcp_invalid_value", `${label} exceeds its safe text bounds`);
  }
  return text;
}

function environmentReference(value: unknown, label: string): { kind: "environment"; variable: string } {
  if (!isRecord(value)) throw new McpContractError("mcp_invalid_binding", `${label} source is required`);
  exactKeys(value, ["kind", "variable"], `${label}.source`);
  if (value.kind !== "environment"
    || typeof value.variable !== "string"
    || Buffer.byteLength(value.variable, "utf8") > 256
    || !ENV_RE.test(value.variable)) {
    throw new McpContractError(
      "mcp_invalid_binding",
      `${label} must reference a valid host environment variable`,
    );
  }
  return { kind: "environment", variable: value.variable };
}

function environmentBindings(value: unknown): McpEnvironmentBinding[] {
  if (!Array.isArray(value) || value.length > MCP_LIMITS.maxBindings) {
    throw new McpContractError("mcp_invalid_binding", `stdio env must contain at most ${MCP_LIMITS.maxBindings} bindings`);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    if (!isRecord(item)) throw new McpContractError("mcp_invalid_binding", `stdio env[${index}] is invalid`);
    exactKeys(item, ["name", "source", "required"], `stdio env[${index}]`);
    if (typeof item.name !== "string"
      || Buffer.byteLength(item.name, "utf8") > 256
      || !ENV_RE.test(item.name)
      || seen.has(item.name)) {
      throw new McpContractError("mcp_invalid_binding", `stdio env[${index}] has an invalid or duplicate name`);
    }
    if (typeof item.required !== "boolean") {
      throw new McpContractError("mcp_invalid_binding", `stdio env[${index}].required must be boolean`);
    }
    seen.add(item.name);
    return {
      name: item.name,
      source: environmentReference(item.source, `stdio env[${index}]`),
      required: item.required,
    };
  });
}

function headerBindings(value: unknown): McpHeaderBinding[] {
  if (!Array.isArray(value) || value.length > MCP_LIMITS.maxBindings) {
    throw new McpContractError("mcp_invalid_binding", `headers must contain at most ${MCP_LIMITS.maxBindings} bindings`);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    if (!isRecord(item)) throw new McpContractError("mcp_invalid_binding", `headers[${index}] is invalid`);
    exactKeys(item, ["name", "source", "required"], `headers[${index}]`);
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const normalized = name.toLowerCase();
    if (Buffer.byteLength(name, "utf8") > 256 || !HEADER_RE.test(name) || seen.has(normalized)) {
      throw new McpContractError("mcp_invalid_binding", `headers[${index}] has an invalid or duplicate name`);
    }
    if (typeof item.required !== "boolean") {
      throw new McpContractError("mcp_invalid_binding", `headers[${index}].required must be boolean`);
    }
    seen.add(normalized);
    return {
      name,
      source: environmentReference(item.source, `headers[${index}]`),
      required: item.required,
    };
  });
}

function absoluteExecutable(command: unknown, requireAvailable: boolean): string {
  const requested = cleanString(command, "stdio command", 4_096);
  if (!path.isAbsolute(requested)) {
    throw new McpContractError(
      "mcp_command_not_absolute",
      "stdio command must be an explicit absolute executable path; shell and PATH lookup are not used",
    );
  }
  const normalized = path.normalize(requested);
  if (!requireAvailable) return normalized;
  let canonical: string;
  try {
    canonical = fs.realpathSync(normalized);
    const stat = fs.statSync(canonical);
    if (!stat.isFile()) throw new Error("not a regular file");
    fs.accessSync(canonical, fs.constants.X_OK);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? ` (${error.code})` : "";
    throw new McpContractError("mcp_executable_unavailable", `stdio executable is unavailable${code}`);
  }
  return canonical;
}

export function normalizeServerInput(
  value: unknown,
  options: { requireExecutable: boolean; requireTrustedProject: boolean },
): McpServerInput {
  if (!isRecord(value)) throw new McpContractError("mcp_invalid_server", "server must be an object");
  exactKeys(value, ["serverId", "name", "scope", "projectId", "enabled", "transport", "timeoutMs", "provenance"], "server");
  const provenance = provenanceField(value.provenance);
  if (typeof value.serverId !== "string" || !UUID_RE.test(value.serverId)) {
    throw new McpContractError("mcp_invalid_server_id", "serverId must be a canonical UUID");
  }
  const name = cleanString(value.name, "server name", MCP_LIMITS.maxNameBytes);
  if (!NAME_RE.test(name)) {
    throw new McpContractError(
      "mcp_invalid_name",
      "server name must use letters, digits, dot, underscore, or hyphen",
    );
  }
  if (name.toLowerCase() === BUILTIN_BROWSER_MCP_NAME) {
    throw new McpContractError(
      "mcp_reserved_name",
      `${BUILTIN_BROWSER_MCP_NAME} is reserved for SpagheDAG's built-in browser MCP server`,
    );
  }
  if (value.scope !== "user" && value.scope !== "project") {
    throw new McpContractError("mcp_invalid_scope", "scope must be user or project");
  }
  let projectId: string | undefined;
  if (value.scope === "project") {
    projectId = cleanString(value.projectId, "projectId", 256);
    if (options.requireTrustedProject) {
      const project = getProject(projectId);
      if (!project || project.archived || project.trust !== "trusted") {
        throw new McpContractError(
          "mcp_project_untrusted",
          "project-scoped MCP servers require an active trusted project",
          403,
        );
      }
    }
  } else if (value.projectId !== undefined) {
    throw new McpContractError("mcp_invalid_scope", "user-scoped MCP servers cannot carry projectId");
  }
  if (typeof value.enabled !== "boolean") {
    throw new McpContractError("mcp_invalid_server", "enabled must be boolean");
  }
  if (!Number.isSafeInteger(value.timeoutMs) || Number(value.timeoutMs) < 1_000 || Number(value.timeoutMs) > 120_000) {
    throw new McpContractError("mcp_invalid_timeout", "timeoutMs must be an integer from 1000 through 120000");
  }
  if (!isRecord(value.transport) || !["stdio", "http", "sse"].includes(String(value.transport.type))) {
    throw new McpContractError("mcp_invalid_transport", "transport must be stdio, http, or sse");
  }
  const transportType = value.transport.type as "stdio" | "http" | "sse";
  let transport: McpServerInput["transport"];
  if (transportType === "stdio") {
    exactKeys(value.transport, ["type", "command", "args", "env"], "stdio transport");
    if (!Array.isArray(value.transport.args) || value.transport.args.length > MCP_LIMITS.maxArgs) {
      throw new McpContractError("mcp_invalid_args", `stdio args must contain at most ${MCP_LIMITS.maxArgs} values`);
    }
    const args = value.transport.args.map((arg, index) => {
      if (typeof arg !== "string"
        || Buffer.byteLength(arg, "utf8") > MCP_LIMITS.maxArgBytes
        || UNSAFE_CONTROL_RE.test(arg)) {
        throw new McpContractError("mcp_invalid_args", `stdio arg ${index} exceeds its safe bounds`);
      }
      // V1 deliberately has no encrypted credential store. Obvious inline
      // credential flags would otherwise be persisted and reflected by the
      // registry API despite the environment-reference-only contract.
      if (/^--?(?:api[-_]?key|token|secret|password|authorization|credential)(?:$|[=:])/i.test(arg)) {
        throw new McpContractError(
          "mcp_inline_credentials_unsupported",
          `stdio arg ${index} appears to carry a credential; use an environment binding`,
        );
      }
      return arg;
    });
    transport = {
      type: "stdio",
      command: absoluteExecutable(value.transport.command, options.requireExecutable),
      args,
      env: environmentBindings(value.transport.env),
    };
  } else {
    exactKeys(value.transport, ["type", "url", "headers"], `${String(value.transport.type)} transport`);
    const rawUrl = cleanString(value.transport.url, "MCP URL", MCP_LIMITS.maxUrlBytes);
    let url: URL;
    try { url = new URL(rawUrl); }
    catch { throw new McpContractError("mcp_invalid_url", "MCP URL is invalid"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new McpContractError(
        "mcp_invalid_url",
        "MCP URL must use HTTP(S) and cannot contain credentials or a fragment",
      );
    }
    if (url.search) {
      throw new McpContractError(
        "mcp_url_query_unsupported",
        "MCP URL query parameters are not persisted in V1; use environment-backed headers",
      );
    }
    transport = {
      type: transportType,
      url: url.toString(),
      headers: headerBindings(value.transport.headers),
    };
  }
  return {
    serverId: value.serverId.toLowerCase(),
    name,
    scope: value.scope,
    ...(projectId ? { projectId } : {}),
    enabled: value.enabled,
    transport,
    timeoutMs: Number(value.timeoutMs),
    ...(provenance ? { provenance } : {}),
  };
}

function pluginEnvironmentMap(value: unknown): McpEnvironmentBinding[] {
  if (value === undefined) return [];
  if (!isRecord(value)) throw new McpContractError("plugin_mcp_definition_invalid", "Plugin MCP env must be an object of environment references");
  return Object.keys(value).sort().map((name) => {
    const raw = value[name];
    const match = typeof raw === "string" ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw) : null;
    if (!match) {
      throw new McpContractError("plugin_mcp_literal_secret_rejected", "Plugin MCP env values must be exact ${ENV_NAME} references");
    }
    return { name, source: { kind: "environment" as const, variable: match[1]! }, required: true };
  });
}

function pluginHeaderMap(value: unknown): McpHeaderBinding[] {
  if (value === undefined) return [];
  if (!isRecord(value)) throw new McpContractError("plugin_mcp_definition_invalid", "Plugin MCP headers must be an object of environment references");
  return Object.keys(value).sort().map((name) => {
    const raw = value[name];
    const match = typeof raw === "string" ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw) : null;
    if (!match) {
      throw new McpContractError("plugin_mcp_literal_secret_rejected", "Plugin MCP header values must be exact ${ENV_NAME} references");
    }
    return { name, source: { kind: "environment" as const, variable: match[1]! }, required: true };
  });
}

/** Normalize one immutable plugin definition through the ordinary MCP validator. */
export function normalizePluginMcpDefinition(input: {
  componentId: string;
  definitionSha256: string;
  name: string;
  definition: unknown;
  scope: "user" | "project";
  projectId?: string;
  owner: PluginComponentOwner;
}): PluginMaterializedMcpDefinition {
  if (!isRecord(input.definition)) {
    throw new McpContractError("plugin_mcp_definition_invalid", "Plugin MCP definition must be an object");
  }
  let candidate: McpServerInput;
  if (Object.hasOwn(input.definition, "transport")) {
    exactKeys(input.definition, ["transport", "timeoutMs"], "plugin MCP definition");
    candidate = normalizeServerInput({
      serverId: input.componentId,
      name: input.name,
      scope: input.scope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      enabled: true,
      transport: input.definition.transport,
      timeoutMs: input.definition.timeoutMs ?? 30_000,
    }, { requireExecutable: true, requireTrustedProject: true });
  } else if (Object.hasOwn(input.definition, "command")) {
    exactKeys(input.definition, ["type", "command", "args", "env", "timeoutMs"], "plugin stdio MCP definition");
    if (input.definition.type !== undefined && input.definition.type !== "stdio") {
      throw new McpContractError("plugin_mcp_definition_invalid", "Plugin command MCP definition type must be stdio");
    }
    candidate = normalizeServerInput({
      serverId: input.componentId,
      name: input.name,
      scope: input.scope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      enabled: true,
      transport: {
        type: "stdio",
        command: input.definition.command,
        args: input.definition.args ?? [],
        env: pluginEnvironmentMap(input.definition.env),
      },
      timeoutMs: input.definition.timeoutMs ?? 30_000,
    }, { requireExecutable: true, requireTrustedProject: true });
  } else if (Object.hasOwn(input.definition, "url")) {
    exactKeys(input.definition, ["type", "url", "headers", "timeoutMs"], "plugin network MCP definition");
    if (input.definition.type !== "http" && input.definition.type !== "sse") {
      throw new McpContractError("plugin_mcp_definition_invalid", "Plugin URL MCP definition type must be http or sse");
    }
    candidate = normalizeServerInput({
      serverId: input.componentId,
      name: input.name,
      scope: input.scope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      enabled: true,
      transport: {
        type: input.definition.type,
        url: input.definition.url,
        headers: pluginHeaderMap(input.definition.headers),
      },
      timeoutMs: input.definition.timeoutMs ?? 30_000,
    }, { requireExecutable: true, requireTrustedProject: true });
  } else {
    throw new McpContractError("plugin_mcp_definition_invalid", "Plugin MCP definition has no supported transport");
  }
  return {
    componentId: input.componentId,
    definitionSha256: input.definitionSha256,
    server: candidate,
    configDigest: mcpServerConfigDigest(candidate),
    owner: structuredClone(input.owner),
  };
}

export function mcpServerConfigDigest(server: McpServerInput): string {
  return sha256(canonicalJson({
    serverId: server.serverId,
    name: server.name,
    scope: server.scope,
    ...(server.projectId ? { projectId: server.projectId } : {}),
    enabled: server.enabled,
    transport: server.transport,
    timeoutMs: server.timeoutMs,
  }));
}

function provenanceField(value: unknown): NonNullable<McpServerInput["provenance"]> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new McpContractError("mcp_invalid_provenance", "provenance must be an object");
  exactKeys(value, ["kind", "path", "taskId", "needsCredential"], "provenance");
  if (value.kind !== "harness-config" && value.kind !== "task-bootstrap") {
    throw new McpContractError("mcp_invalid_provenance", "provenance kind must be harness-config or task-bootstrap");
  }
  return {
    kind: value.kind,
    ...(value.path !== undefined ? { path: cleanString(value.path, "provenance path", 1_024) } : {}),
    ...(value.taskId !== undefined ? { taskId: cleanString(value.taskId, "provenance taskId", 300) } : {}),
    ...(value.needsCredential !== undefined && typeof value.needsCredential === "boolean"
      ? { needsCredential: value.needsCredential }
      : {}),
  };
}

function bindingVariables(server: McpServerInput): Array<{ variable: string; required: boolean }> {
  return server.transport.type === "stdio"
    ? server.transport.env.map((binding) => ({ variable: binding.source.variable, required: binding.required }))
    : server.transport.headers.map((binding) => ({ variable: binding.source.variable, required: binding.required }));
}

function readiness(server: McpServerInput): McpServerEntry["readiness"] {
  const missingEnvironmentVariables = [...new Set(bindingVariables(server)
    .filter((binding) => binding.required && !process.env[binding.variable])
    .map((binding) => binding.variable))].sort();
  return {
    state: missingEnvironmentVariables.length > 0 ? "missing_credentials" : "ready",
    missingEnvironmentVariables,
    evidence: "static_validation",
    checkedAt: Date.now(),
    ...(missingEnvironmentVariables.length > 0
      ? { reason: "one or more required environment references are unavailable" }
      : {}),
  };
}

export function parseMcpRegistryCommand(value: unknown): McpRegistryCommandEnvelope {
  if (!isRecord(value)) throw new McpContractError("mcp_command_invalid", "MCP command envelope is required");
  exactKeys(value, ["protocol", "version", "commandId", "expectedRevision", "actor", "intent"], "MCP command");
  if (value.protocol !== "spaghedag.mcp-commands" || value.version !== 1) {
    throw new McpContractError("mcp_command_invalid", "unsupported MCP command protocol");
  }
  if (typeof value.commandId !== "string" || !UUID_RE.test(value.commandId)) {
    throw new McpContractError("mcp_command_invalid", "commandId must be a canonical UUID");
  }
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    throw new McpContractError("mcp_command_invalid", "expectedRevision must be a non-negative safe integer");
  }
  const actor = cleanString(value.actor, "actor", 256);
  if (!isRecord(value.intent) || !["mcp.put", "mcp.set-enabled", "mcp.delete"].includes(String(value.intent.type))) {
    throw new McpContractError("mcp_command_invalid", "unsupported MCP command intent");
  }
  let intent: McpRegistryCommandEnvelope["intent"];
  if (value.intent.type === "mcp.put") {
    exactKeys(value.intent, ["type", "server"], "mcp.put intent");
    // Parsing is intentionally free of filesystem/project/environment probes.
    // That lets a byte-equivalent retry replay its durable receipt even when
    // the executable or project changed after the original command settled.
    intent = {
      type: "mcp.put",
      server: normalizeServerInput(value.intent.server, {
        requireExecutable: false,
        requireTrustedProject: false,
      }),
    };
  } else if (value.intent.type === "mcp.set-enabled") {
    exactKeys(value.intent, ["type", "serverId", "enabled"], "mcp.set-enabled intent");
    if (typeof value.intent.serverId !== "string" || !UUID_RE.test(value.intent.serverId) || typeof value.intent.enabled !== "boolean") {
      throw new McpContractError("mcp_command_invalid", "set-enabled requires serverId UUID and boolean enabled");
    }
    intent = { type: "mcp.set-enabled", serverId: value.intent.serverId.toLowerCase(), enabled: value.intent.enabled };
  } else {
    exactKeys(value.intent, ["type", "serverId"], "mcp.delete intent");
    if (typeof value.intent.serverId !== "string" || !UUID_RE.test(value.intent.serverId)) {
      throw new McpContractError("mcp_command_invalid", "delete requires a serverId UUID");
    }
    intent = { type: "mcp.delete", serverId: value.intent.serverId.toLowerCase() };
  }
  return {
    protocol: "spaghedag.mcp-commands",
    version: 1,
    commandId: value.commandId.toLowerCase(),
    expectedRevision: Number(value.expectedRevision),
    actor,
    intent,
  };
}

export function applyMcpRegistryCommand(envelope: McpRegistryCommandEnvelope): McpRegistryCommandResult {
  if (envelope.intent.type !== "mcp.put") return executeMcpRegistryCommand(envelope);
  let server: McpServerInput;
  try {
    server = normalizeServerInput(envelope.intent.server, {
      requireExecutable: true,
      requireTrustedProject: true,
    });
  } catch (error) {
    if (!(error instanceof McpContractError)) throw error;
    return executeMcpRegistryCommand(envelope, undefined, {
      code: error.code,
      message: error.message,
    });
  }
  return executeMcpRegistryCommand(envelope, {
    server,
    configDigest: mcpServerConfigDigest(server),
    readiness: readiness(server),
    maxRegistryServers: MCP_LIMITS.maxServers,
  });
}

function refreshedEntry(entry: McpServerEntry): McpServerEntry {
  return { ...structuredClone(entry), readiness: readiness(entry) };
}

export function pluginMcpEntry(
  definition: PluginMaterializedMcpDefinition,
  capturedAt = Date.now(),
): McpServerEntry {
  if (definition.server.serverId !== definition.componentId
    || mcpServerConfigDigest(definition.server) !== definition.configDigest) {
    throw new McpContractError("plugin_mcp_descriptor_mismatch", "Plugin MCP normalized definition failed digest verification", 409);
  }
  return {
    ...structuredClone(definition.server),
    source: "plugin",
    owner: structuredClone(definition.owner),
    serverRevision: 1,
    configDigest: definition.configDigest,
    readiness: readiness(definition.server),
    createdAt: capturedAt,
    updatedAt: capturedAt,
  };
}

function catalogDigest(revision: number, entries: McpServerEntry[]): string {
  return sha256(canonicalJson({
    revision,
    entries: entries.map((entry) => ({ serverId: entry.serverId, configDigest: entry.configDigest })),
  }));
}

function conflicts(entries: McpServerEntry[]): McpCatalog["conflicts"] {
  const byName = new Map<string, McpServerEntry[]>();
  for (const entry of entries) {
    const key = entry.name.toLowerCase();
    const group = byName.get(key) ?? [];
    group.push(entry);
    byName.set(key, group);
  }
  return [...byName.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([name, group]) => ({
      name,
      serverIds: group.map((entry) => entry.serverId).sort(),
      resolution: "stable-id-required" as const,
      reason: "multiple visible MCP servers share this name; select no more than one before task admission",
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function liveMcpCatalog(projectId?: string): McpCatalog {
  if (projectId) {
    const project = getProject(projectId);
    if (!project || project.archived || project.trust !== "trusted") {
      throw new McpContractError("mcp_project_untrusted", "MCP catalog requires an active trusted project", 403);
    }
  }
  const revision = getMcpRegistryRevision();
  const entries = listMcpServers(projectId).map(refreshedEntry);
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: false,
    ...(projectId ? { projectId } : {}),
    revision,
    capturedAt: Date.now(),
    digest: catalogDigest(revision, entries),
    entries,
    selectedServerIds: entries.filter((entry) => entry.enabled).map((entry) => entry.serverId),
    conflicts: conflicts(entries),
    warnings: [{
      code: "mcp_timeout_advisory_only",
      message: "timeoutMs is advisory registry metadata; ACP V1 does not expose a portable per-server timeout enforcement hook.",
    }, {
      code: "mcp_network_policy_adapter_owned",
      message: "Redirect handling, DNS resolution, and outbound network policy are owned by the selected ACP adapter; SpagheDAG does not claim to enforce them.",
    }],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: { ...MCP_LIMITS },
  };
}

export function taskMcpCatalogView(run: RunRecord): McpCatalog {
  if (run.mcp) return structuredClone(run.mcp);
  const capturedAt = run.startedAt;
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: false,
    taskId: run.id,
    ...(run.projectId ? { projectId: run.projectId } : {}),
    revision: 0,
    capturedAt,
    digest: sha256(canonicalJson({ legacyTaskId: run.id, mcpSnapshot: "unavailable" })),
    entries: [],
    selectedServerIds: [],
    conflicts: [],
    warnings: [{
      code: "mcp_snapshot_unavailable",
      message: "This legacy task predates frozen MCP registry snapshots.",
    }, {
      code: "mcp_timeout_advisory_only",
      message: "timeoutMs is advisory registry metadata; ACP V1 does not expose a portable per-server timeout enforcement hook.",
    }, {
      code: "mcp_network_policy_adapter_owned",
      message: "Redirect handling, DNS resolution, and outbound network policy are owned by the selected ACP adapter; SpagheDAG does not claim to enforce them.",
    }],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: { ...MCP_LIMITS },
  };
}

function parseSelection(value: unknown): McpSelection | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new McpContractError("mcp_selection_invalid", "mcp selection must be an object");
  exactKeys(value, ["mode", "serverIds", "expectedCatalogDigest"], "mcp selection");
  if (!["enabled", "explicit", "none"].includes(String(value.mode))) {
    throw new McpContractError("mcp_selection_invalid", "mcp mode must be enabled, explicit, or none");
  }
  if (value.expectedCatalogDigest !== undefined
    && (typeof value.expectedCatalogDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.expectedCatalogDigest))) {
    throw new McpContractError("mcp_selection_invalid", "expectedCatalogDigest must be SHA-256 hex");
  }
  if (value.serverIds !== undefined && !Array.isArray(value.serverIds)) {
    throw new McpContractError("mcp_selection_invalid", "serverIds must be an array");
  }
  const serverIds = (value.serverIds ?? []).map((id) => {
    if (typeof id !== "string" || !UUID_RE.test(id)) {
      throw new McpContractError("mcp_selection_invalid", "every serverId must be a UUID");
    }
    return id.toLowerCase();
  });
  if (new Set(serverIds).size !== serverIds.length || serverIds.length > MCP_LIMITS.maxSelectedServers) {
    throw new McpContractError(
      "mcp_selection_invalid",
      `serverIds must be unique and contain at most ${MCP_LIMITS.maxSelectedServers} entries`,
    );
  }
  if (value.mode === "explicit" && serverIds.length === 0) {
    throw new McpContractError("mcp_selection_invalid", "explicit MCP selection cannot be empty");
  }
  if (value.mode !== "explicit" && serverIds.length > 0) {
    throw new McpContractError("mcp_selection_invalid", "serverIds are accepted only in explicit mode");
  }
  if ((value.mode === "enabled" || value.mode === "explicit") && value.expectedCatalogDigest === undefined) {
    throw new McpContractError(
      "mcp_catalog_digest_required",
      "enabled or explicit MCP selection requires expectedCatalogDigest so configuration changes cannot be silently accepted",
    );
  }
  return {
    mode: value.mode as McpSelection["mode"],
    ...(serverIds.length ? { serverIds } : {}),
    ...(value.expectedCatalogDigest ? { expectedCatalogDigest: value.expectedCatalogDigest } : {}),
  };
}

export function parseMcpSelection(value: unknown): McpSelection | undefined {
  return parseSelection(value);
}

function validateGraphMcp(graph: Graph, selected: Set<string>, catalog: McpCatalog): void {
  const known = new Set(catalog.entries.map((entry) => entry.serverId));
  for (const node of graph.nodes) {
    const config = node.config.mcpServers;
    if (config && (!["inherit", "none", "explicit"].includes(config.mode)
      || !Array.isArray(config.serverIds)
      || config.serverIds.length > MCP_LIMITS.maxSelectedServers
      || new Set(config.serverIds).size !== config.serverIds.length
      || config.serverIds.some((id) => typeof id !== "string" || !UUID_RE.test(id))
      || (config.mode === "explicit" ? config.serverIds.length === 0 : config.serverIds.length > 0))) {
      throw new McpContractError("mcp_graph_invalid", `${node.label}: invalid MCP node selection`);
    }
    for (const id of config?.serverIds ?? []) {
      if (!known.has(id) || !selected.has(id)) {
        throw new McpContractError(
          "mcp_graph_selection_unavailable",
          `${node.label}: MCP server ${id} is not in the task-frozen selected set`,
          409,
        );
      }
    }
    const effectiveIds = config?.mode === "none"
      ? []
      : config?.mode === "explicit"
        ? config.serverIds
        : [...selected];
    if (effectiveIds.length === 0) continue;
    const fixedProvider = node.type === "classify"
      ? node.config.classifierModel?.provider
      : node.config.provider;
    const fixedModelLane = ["classify", "model", "review", "rubric-examiner", "synthesis-judge"].includes(node.type);
    const staticallyLegacy = (fixedModelLane && node.config.runtime !== "acp")
      || (fixedModelLane && fixedProvider === "kimi-api")
      || (node.type === "reflection" && node.config.reflection?.provider === "kimi-api");
    if (staticallyLegacy) {
      throw new McpContractError(
        "mcp_runtime_unsupported",
        `${node.label}: its effective MCP set is nonempty but this node resolves to a legacy provider runtime`,
        409,
      );
    }
  }
}

export function resolveTaskMcpCatalog(input: {
  taskId: string;
  projectId?: string;
  selection?: unknown;
  graph: Graph;
  pluginEntries?: McpServerEntry[];
}): McpCatalog {
  const live = liveMcpCatalog(input.projectId);
  const selection = parseSelection(input.selection);
  if (selection?.expectedCatalogDigest && selection.expectedCatalogDigest !== live.digest) {
    throw new McpContractError("mcp_catalog_changed", "MCP catalog changed before task admission", 409);
  }
  const pluginEntries = (input.pluginEntries ?? []).map((entry) => refreshedEntry(entry));
  if (live.entries.length + pluginEntries.length > MCP_LIMITS.maxServers) {
    throw new McpContractError("plugin_mcp_limit", "Configured and selected-plugin MCP servers exceed the combined catalog limit", 409);
  }
  const combinedEntries = [...live.entries, ...pluginEntries];
  const combinedIds = new Set<string>();
  for (const entry of combinedEntries) {
    if (combinedIds.has(entry.serverId)) {
      throw new McpContractError("plugin_mcp_collision", `Plugin MCP server ${entry.serverId} collides with the configured catalog`, 409);
    }
    combinedIds.add(entry.serverId);
  }
  const selectedIds = selection?.mode === "none"
    ? []
    : selection?.mode === "explicit"
      ? selection.serverIds ?? []
      : combinedEntries.filter((entry) => entry.enabled).map((entry) => entry.serverId);
  if (selectedIds.length > MCP_LIMITS.maxSelectedServers) {
    throw new McpContractError("plugin_mcp_limit", "Configured and selected-plugin MCP servers exceed the combined selected-server limit", 409);
  }
  const byId = new Map(combinedEntries.map((entry) => [entry.serverId, entry]));
  const selectedEntries = selectedIds.map((id) => {
    const entry = byId.get(id);
    if (!entry) throw new McpContractError("mcp_server_not_found", `selected MCP server ${id} is unavailable`, 409);
    if (!entry.enabled) throw new McpContractError("mcp_server_disabled", `selected MCP server ${entry.name} is disabled`, 409);
    if (entry.readiness.state !== "ready") {
      throw new McpContractError(
        "mcp_credentials_missing",
        `selected MCP server ${entry.name} is missing required environment references`,
        409,
      );
    }
    return entry;
  });
  if (selectedEntries.some((entry) => entry.name.toLowerCase() === BUILTIN_BROWSER_MCP_NAME)) {
    throw new McpContractError(
      "mcp_reserved_name",
      `selected MCP configuration uses reserved server name ${BUILTIN_BROWSER_MCP_NAME}`,
      409,
    );
  }
  const selectedNames = new Set<string>();
  for (const entry of selectedEntries) {
    const name = entry.name.toLowerCase();
    if (selectedNames.has(name)) {
      throw new McpContractError(
        "mcp_name_conflict",
        `selected MCP server name ${entry.name} is ambiguous; choose only one stable ID`,
        409,
      );
    }
    selectedNames.add(name);
  }
  const composedLive: McpCatalog = {
    ...structuredClone(live),
    entries: combinedEntries,
    conflicts: conflicts(combinedEntries),
  };
  validateGraphMcp(input.graph, new Set(selectedIds), composedLive);
  const capturedAt = Date.now();
  return {
    ...composedLive,
    frozen: true,
    taskId: input.taskId,
    capturedAt,
    selectedServerIds: [...selectedIds],
    digest: sha256(canonicalJson({
      sourceCatalogDigest: live.digest,
      pluginEntries: pluginEntries.map((entry) => ({
        serverId: entry.serverId,
        configDigest: entry.configDigest,
        owner: entry.owner,
      })),
      selectedServerIds: selectedIds,
    })),
  };
}

/**
 * A tool-scoped fit must name a server the frozen catalog actually carries;
 * otherwise the fit could never produce tool evidence. Admission rejects on
 * the first offender.
 */
export function unknownModelFitMcpServer(
  graph: Graph,
  catalog: McpCatalog,
): { nodeId: string; serverId: string } | undefined {
  const serverIds = new Set(catalog.entries.map((entry) => entry.serverId));
  for (const node of graph.nodes) {
    const serverId = node.config.modelFit?.mcpServerId;
    if (serverId !== undefined && !serverIds.has(serverId)) return { nodeId: node.id, serverId };
  }
  return undefined;
}

export function mcpEntriesForNode(catalog: McpCatalog | undefined, node?: GraphNode): McpServerEntry[] {
  if (!catalog) return [];
  const selected = new Set(catalog.selectedServerIds);
  const config = node?.config.mcpServers;
  const ids = config?.mode === "none"
    ? []
    : config?.mode === "explicit"
      ? config.serverIds
      : catalog.selectedServerIds;
  return ids
    .filter((id) => selected.has(id))
    .map((id) => catalog.entries.find((entry) => entry.serverId === id))
    .filter((entry): entry is McpServerEntry => Boolean(entry));
}

export interface ResolvedMcpConfiguration {
  servers: McpServer[];
  configurationDigest: string;
  serverEvidence: Array<{ serverId: string; name: string; transport: McpServerEntry["transport"]["type"] }>;
  missingEnvironmentVariables: string[];
}

export function mcpConfigurationDigest(entries: McpServerEntry[]): string {
  return sha256(canonicalJson(entries.map((entry) => ({
    serverId: entry.serverId,
    name: entry.name,
    transport: entry.transport.type,
    configDigest: entry.configDigest,
  }))));
}

export function resolveMcpConfiguration(entries: McpServerEntry[]): ResolvedMcpConfiguration {
  const missing = new Set<string>();
  const servers: McpServer[] = entries.map((entry) => {
    if (entry.transport.type === "stdio") {
      const env = entry.transport.env.flatMap((binding) => {
        const value = process.env[binding.source.variable];
        if (value === undefined || value.length === 0) {
          if (binding.required) missing.add(binding.source.variable);
          return [];
        }
        return [{ name: binding.name, value }];
      });
      return {
        name: entry.name,
        command: entry.transport.command,
        args: [...entry.transport.args],
        env,
        _meta: { "spaghedag/serverId": entry.serverId, "spaghedag/configDigest": entry.configDigest },
      };
    }
    const headers = entry.transport.headers.flatMap((binding) => {
      const value = process.env[binding.source.variable];
      if (value === undefined || value.length === 0) {
        if (binding.required) missing.add(binding.source.variable);
        return [];
      }
      return [{ name: binding.name, value }];
    });
    return {
      type: entry.transport.type,
      name: entry.name,
      url: entry.transport.url,
      headers,
      _meta: { "spaghedag/serverId": entry.serverId, "spaghedag/configDigest": entry.configDigest },
    };
  });
  if (missing.size > 0) {
    throw new McpContractError(
      "mcp_credentials_missing",
      "one or more selected MCP credential references are unavailable",
      409,
    );
  }
  return {
    servers,
    configurationDigest: mcpConfigurationDigest(entries),
    serverEvidence: entries.map((entry) => ({
      serverId: entry.serverId,
      name: entry.name,
      transport: entry.transport.type,
    })),
    missingEnvironmentVariables: [],
  };
}

export function newMcpServerId(): string {
  return crypto.randomUUID();
}
