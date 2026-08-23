import { parseExtensionCatalogEntry } from "./extensions";
import { parseMcpServerInput } from "./mcp";
import { parseTaskHookPlan } from "./hooks";
import { parseAgentProfileRevisionRecord } from "./agentProfiles";
import type {
  PluginBundleFileManifest,
  PluginCatalog,
  PluginCatalogEntry,
  PluginComponentDescriptor,
  PluginComponentKind,
  PluginComponentOwner,
  PluginDetailResource,
  PluginDiagnostic,
  PluginFormat,
  PluginHookDefinition,
  PluginHookTrustView,
  PluginInspection,
  PluginInspectionRequest,
  PluginLimits,
  PluginManifestSummary,
  PluginRegistryCapabilities,
  PluginRegistryCommandIntent,
  PluginRegistryCommandResult,
  PluginRevisionMaterialization,
  PluginRevisionRecord,
  PluginRevisionResource,
  PluginSelection,
  TaskPluginCapabilities,
  TaskPluginCatalogView,
  TaskPluginComponentOutcome,
  TaskPluginRevisionSnapshot,
  WsEvent,
} from "./types";

export const PLUGIN_PROTOCOL = "spaghedag.plugins" as const;
export const PLUGIN_COMMAND_PROTOCOL = "spaghedag.plugin-commands" as const;
export const PLUGIN_RESULT_PROTOCOL = "spaghedag.plugin-command-results" as const;
export const PLUGIN_VERSION = 1 as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const REVISION_ID = /^plugrev_[0-9a-f]{64}$/;
const HOOK_ID = /^hook_[0-9a-f]{64}$/;
const EXTENSION_ID = /^ext_[0-9a-f]{64}$/;
const AGENT_ID = /^agent_[0-9a-f]{64}$/;
const ENVIRONMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_CONTROL_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/g;
const FORMATS = new Set<PluginFormat>(["spaghedag", "codex", "claude", "kimi", "zcode"]);
const COMPONENT_KINDS = new Set<PluginComponentKind>(["skill", "command", "mcp", "hook", "agent-profile"]);
const EVENTS = new Set([
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd",
  "PostToolUseFailure", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Unsupported",
]);
const INTENT_TYPES = new Set<PluginRegistryCommandIntent["type"]>([
  "plugin.put", "plugin.set-enabled", "plugin.set-hook-trust", "plugin.delete",
]);
const LIMIT_KEYS: Array<keyof PluginLimits> = [
  "maxRegistryPlugins", "maxSelectedPlugins", "maxFiles", "maxDirectories", "maxDepth", "maxFileBytes",
  "maxBundleBytes", "maxManifestBytes", "maxDiagnostics", "maxComponents", "maxHooks",
  "maxTrustBindingsPerCommand", "inspectionTtlMs",
];

function invalid(detail: string): never {
  throw new Error(`server returned invalid plugin data: ${detail}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) invalid(`${label} contains unsupported field ${extra}`);
}

function text(value: unknown, label: string, maxBytes = 8_192): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${label} must be a non-empty string`);
  const normalized = value.trim();
  if (UNSAFE_CONTROL.test(normalized) || new TextEncoder().encode(normalized).byteLength > maxBytes) {
    invalid(`${label} exceeds its safe text bounds`);
  }
  return normalized;
}

function natural(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(`${label} must be a non-negative safe integer`);
  return Number(value);
}

function positive(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) invalid(`${label} must be a positive safe integer`);
  return Number(value);
}

function timestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(`${label} must be an epoch-millisecond number`);
  return value;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) invalid(`${label} must be a canonical UUID`);
  return value.toLowerCase();
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) invalid(`${label} must be a lowercase SHA-256 digest`);
  return value;
}

function revisionId(value: unknown, label: string): string {
  if (typeof value !== "string" || !REVISION_ID.test(value)) invalid(`${label} must be an immutable plugin revision ID`);
  return value;
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) invalid(`${label} must be unique`);
}

function safeRelativePath(value: unknown, label: string): string {
  const path = text(value, label, 8_192);
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..")) {
    invalid(`${label} must be a relative display-safe path`);
  }
  return path;
}

function componentId(value: unknown, kind: PluginComponentKind, label: string): string {
  const id = typeof value === "string" ? value : "";
  const valid = kind === "skill" || kind === "command"
    ? EXTENSION_ID.test(id)
    : kind === "mcp"
      ? UUID.test(id)
      : kind === "hook"
        ? HOOK_ID.test(id)
        : AGENT_ID.test(id);
  if (!valid) invalid(`${label} is not canonical for ${kind}`);
  return kind === "mcp" ? id.toLowerCase() : id;
}

function parseOwner(value: unknown, label: string): PluginComponentOwner {
  const row = object(value, label);
  exact(row, ["type", "pluginId", "revisionId"], label);
  if (row.type !== "plugin") invalid(`${label}.type must be plugin`);
  return { type: "plugin", pluginId: uuid(row.pluginId, `${label}.pluginId`), revisionId: revisionId(row.revisionId, `${label}.revisionId`) };
}

function parseDiagnostic(value: unknown, label: string): PluginDiagnostic {
  const row = object(value, label);
  exact(row, ["code", "severity", "message", "displayPath", "componentId"], label);
  if (row.severity !== "warning" && row.severity !== "error") invalid(`${label}.severity is invalid`);
  return {
    code: text(row.code, `${label}.code`, 256),
    severity: row.severity,
    message: text(row.message, `${label}.message`, 8_192),
    ...(row.displayPath !== undefined ? { displayPath: text(row.displayPath, `${label}.displayPath`) } : {}),
    ...(row.componentId !== undefined ? { componentId: text(row.componentId, `${label}.componentId`, 96) } : {}),
  };
}

function parseDiagnostics(value: unknown, label: string, limit: number): PluginDiagnostic[] {
  if (!Array.isArray(value) || value.length > limit) invalid(`${label} exceeds its declared limit`);
  return value.map((entry, index) => parseDiagnostic(entry, `${label}[${index}]`));
}

function parseLimits(value: unknown): PluginLimits {
  const row = object(value, "plugin limits");
  exact(row, LIMIT_KEYS, "plugin limits");
  return Object.fromEntries(LIMIT_KEYS.map((key) => [key, positive(row[key], `plugin limits.${key}`)])) as unknown as PluginLimits;
}

function parseRegistryCapabilities(value: unknown): PluginRegistryCapabilities {
  const row = object(value, "plugin capabilities");
  exact(row, ["inspection", "componentValidation", "componentIntegrity", "taskSelection", "componentMaterialization", "hookExecution", "agentProfileExecution", "remoteInspection"], "plugin capabilities");
  if (row.inspection !== "local_directory_only"
    || row.componentValidation !== "install_time_extension_mcp"
    || row.componentIntegrity !== "task_admission_digest_reverified"
    || row.taskSelection !== "frozen_at_task_admission"
    || row.componentMaterialization !== "extensions_mcp_agent_profiles"
    || row.hookExecution !== "trusted_task_frozen_v1"
    || row.agentProfileExecution !== "graph_mounted_model_review_v1"
    || row.remoteInspection !== false) invalid("plugin capability truth is invalid");
  return {
    inspection: "local_directory_only",
    componentValidation: "install_time_extension_mcp",
    componentIntegrity: "task_admission_digest_reverified",
    taskSelection: "frozen_at_task_admission",
    componentMaterialization: "extensions_mcp_agent_profiles",
    hookExecution: "trusted_task_frozen_v1",
    agentProfileExecution: "graph_mounted_model_review_v1",
    remoteInspection: false,
  };
}

function parseTaskCapabilities(value: unknown): TaskPluginCapabilities {
  const row = object(value, "task plugin capabilities");
  exact(row, ["extensionMaterialization", "mcpMaterialization", "hookExecution", "hookCoverage", "hookCrashRecovery", "automationHookExecution", "agentProfileExecution", "hotReload"], "task plugin capabilities");
  if (row.extensionMaterialization !== "frozen_catalog" || row.mcpMaterialization !== "frozen_catalog"
    || (row.hookExecution !== "trusted_portable_v1" && row.hookExecution !== "unsupported")
    || row.hookCoverage !== "per_activation_path"
    || row.hookCrashRecovery !== "no_replay_after_dispatch"
    || row.automationHookExecution !== "disabled_for_unattended"
    || (row.agentProfileExecution !== "graph_mounted_model_review_v1" && row.agentProfileExecution !== "unsupported") || row.hotReload !== false) {
    invalid("task plugin capability truth is invalid");
  }
  return {
    extensionMaterialization: "frozen_catalog",
    mcpMaterialization: "frozen_catalog",
    hookExecution: row.hookExecution,
    hookCoverage: "per_activation_path",
    hookCrashRecovery: "no_replay_after_dispatch",
    automationHookExecution: "disabled_for_unattended",
    agentProfileExecution: row.agentProfileExecution,
    hotReload: false,
  };
}

function parseManifest(value: unknown): PluginManifestSummary {
  const row = object(value, "plugin manifest");
  exact(row, ["name", "version", "description"], "plugin manifest");
  return {
    name: text(row.name, "plugin manifest name", 128),
    ...(row.version !== undefined ? { version: text(row.version, "plugin manifest version", 128) } : {}),
    ...(row.description !== undefined ? { description: text(row.description, "plugin manifest description", 4_096) } : {}),
  };
}

function parseFile(value: unknown, label: string): PluginBundleFileManifest {
  const row = object(value, label);
  exact(row, ["path", "sha256", "bytes", "executable", "mediaType"], label);
  if (typeof row.executable !== "boolean") invalid(`${label}.executable must be boolean`);
  return {
    path: safeRelativePath(row.path, `${label}.path`),
    sha256: digest(row.sha256, `${label}.sha256`),
    bytes: natural(row.bytes, `${label}.bytes`),
    executable: row.executable,
    mediaType: text(row.mediaType, `${label}.mediaType`, 256),
  };
}

function parseComponent(value: unknown, label: string, limits: Pick<PluginLimits, "maxDiagnostics">): PluginComponentDescriptor {
  const row = object(value, label);
  exact(row, ["componentId", "kind", "displayPath", "definitionSha256", "bytes", "support", "owner", "diagnostics"], label);
  if (!COMPONENT_KINDS.has(row.kind as PluginComponentKind)) invalid(`${label}.kind is invalid`);
  const kind = row.kind as PluginComponentKind;
  if (row.support !== "discovered_unvalidated" && row.support !== "validated" && row.support !== "unsupported") invalid(`${label}.support is invalid`);
  return {
    componentId: componentId(row.componentId, kind, `${label}.componentId`),
    kind,
    displayPath: text(row.displayPath, `${label}.displayPath`),
    definitionSha256: digest(row.definitionSha256, `${label}.definitionSha256`),
    bytes: natural(row.bytes, `${label}.bytes`),
    support: row.support,
    ...(row.owner !== undefined ? { owner: parseOwner(row.owner, `${label}.owner`) } : {}),
    diagnostics: parseDiagnostics(row.diagnostics, `${label}.diagnostics`, limits.maxDiagnostics),
  };
}

function parseHook(value: unknown, label: string, limits: Pick<PluginLimits, "maxDiagnostics">): PluginHookDefinition {
  const row = object(value, label);
  exact(row, ["hookId", "event", "sourceEvent", "matcher", "executor", "environmentReferences", "timeoutMs", "maxOutputBytes", "maxContextBytes", "required", "definitionDigest", "displayPath", "valid", "diagnostics", "owner"], label);
  if (typeof row.hookId !== "string" || !HOOK_ID.test(row.hookId)) invalid(`${label}.hookId is invalid`);
  if (!EVENTS.has(String(row.event))) invalid(`${label}.event is invalid`);
  const executor = object(row.executor, `${label}.executor`);
  let parsedExecutor: PluginHookDefinition["executor"];
  if (executor.type === "argv") {
    exact(executor, ["type", "executable", "argv"], `${label}.executor`);
    if (!Array.isArray(executor.argv) || executor.argv.length > 64) invalid(`${label}.executor.argv is invalid`);
    parsedExecutor = { type: "argv", executable: text(executor.executable, `${label}.executor.executable`, 4_096), argv: executor.argv.map((item, index) => typeof item === "string" && !UNSAFE_CONTROL.test(item) && new TextEncoder().encode(item).byteLength <= 4_096 ? item : invalid(`${label}.executor.argv[${index}] is invalid`)) };
  } else if (executor.type === "shell") {
    exact(executor, ["type", "command", "explicitShellTrustRequired"], `${label}.executor`);
    if (executor.explicitShellTrustRequired !== true) invalid(`${label}.executor must require explicit shell trust`);
    parsedExecutor = { type: "shell", command: text(executor.command, `${label}.executor.command`, 16_384), explicitShellTrustRequired: true };
  } else if (executor.type === "unsupported") {
    exact(executor, ["type", "reason"], `${label}.executor`);
    parsedExecutor = { type: "unsupported", reason: text(executor.reason, `${label}.executor.reason`) };
  } else invalid(`${label}.executor.type is invalid`);
  if (!Array.isArray(row.environmentReferences) || row.environmentReferences.length > 64) invalid(`${label}.environmentReferences is invalid`);
  const environmentReferences = row.environmentReferences.map((item, index) => {
    if (typeof item !== "string" || !ENVIRONMENT.test(item)) invalid(`${label}.environmentReferences[${index}] is invalid`);
    return item;
  });
  unique(environmentReferences, `${label}.environmentReferences`);
  if (typeof row.required !== "boolean" || typeof row.valid !== "boolean") invalid(`${label} boolean evidence is invalid`);
  return {
    hookId: row.hookId,
    event: row.event as PluginHookDefinition["event"],
    sourceEvent: text(row.sourceEvent, `${label}.sourceEvent`, 256),
    ...(row.matcher !== undefined ? { matcher: text(row.matcher, `${label}.matcher`, 4_096) } : {}),
    executor: parsedExecutor,
    environmentReferences,
    timeoutMs: positive(row.timeoutMs, `${label}.timeoutMs`),
    maxOutputBytes: positive(row.maxOutputBytes, `${label}.maxOutputBytes`),
    maxContextBytes: natural(row.maxContextBytes, `${label}.maxContextBytes`),
    required: row.required,
    definitionDigest: digest(row.definitionDigest, `${label}.definitionDigest`),
    displayPath: text(row.displayPath, `${label}.displayPath`),
    valid: row.valid,
    diagnostics: parseDiagnostics(row.diagnostics, `${label}.diagnostics`, limits.maxDiagnostics),
    ...(row.owner !== undefined ? { owner: parseOwner(row.owner, `${label}.owner`) } : {}),
  };
}

function parseTrust(value: unknown, hooks: PluginHookDefinition[], label: string): PluginHookTrustView {
  const row = object(value, label);
  exact(row, ["state", "trustedHookIds", "bindings"], label);
  if (row.state !== "not_applicable" && row.state !== "none" && row.state !== "partial" && row.state !== "complete") invalid(`${label}.state is invalid`);
  if (!Array.isArray(row.trustedHookIds) || !Array.isArray(row.bindings)) invalid(`${label} lists are invalid`);
  const byId = new Map(hooks.map((hook) => [hook.hookId, hook]));
  const bindings = row.bindings.map((value, index) => {
    const binding = object(value, `${label}.bindings[${index}]`);
    exact(binding, ["hookId", "hookDefinitionDigest", "trusted", "commandId", "updatedAt"], `${label}.bindings[${index}]`);
    if (typeof binding.hookId !== "string" || !HOOK_ID.test(binding.hookId) || typeof binding.trusted !== "boolean") invalid(`${label}.bindings[${index}] is invalid`);
    const definition = byId.get(binding.hookId);
    const hookDefinitionDigest = digest(binding.hookDefinitionDigest, `${label}.bindings[${index}].hookDefinitionDigest`);
    if (!definition || definition.definitionDigest !== hookDefinitionDigest) invalid(`${label}.bindings[${index}] does not bind this exact revision`);
    return { hookId: binding.hookId, hookDefinitionDigest, trusted: binding.trusted, commandId: uuid(binding.commandId, `${label}.bindings[${index}].commandId`), updatedAt: timestamp(binding.updatedAt, `${label}.bindings[${index}].updatedAt`) };
  });
  unique(bindings.map((item) => item.hookId), `${label}.binding hook IDs`);
  const trustedHookIds = row.trustedHookIds.map((id, index) => {
    if (typeof id !== "string" || !HOOK_ID.test(id)) invalid(`${label}.trustedHookIds[${index}] is invalid`);
    return id;
  });
  unique(trustedHookIds, `${label}.trustedHookIds`);
  const derived = bindings.filter((binding) => binding.trusted).map((binding) => binding.hookId);
  if (trustedHookIds.length !== derived.length || trustedHookIds.some((id) => !derived.includes(id))) invalid(`${label}.trustedHookIds contradict bindings`);
  const expectedState = hooks.length === 0 ? "not_applicable" : trustedHookIds.length === 0 ? "none" : trustedHookIds.length === hooks.length ? "complete" : "partial";
  if (row.state !== expectedState) invalid(`${label}.state contradicts exact trust bindings`);
  return { state: row.state, trustedHookIds, bindings };
}

function parseMaterialization(value: unknown, owner: PluginComponentOwner, components: PluginComponentDescriptor[]): PluginRevisionMaterialization {
  const row = object(value, "plugin materialization");
  const current = row.parserVersion === "spaghedag.plugin-components/2";
  exact(row, current
    ? ["protocol", "version", "parserVersion", "extensionDefinitions", "mcpDefinitions", "agentProfileDefinitions", "componentDigest", "materializationDigest"]
    : ["protocol", "version", "parserVersion", "extensionDefinitions", "mcpDefinitions", "agentProfileComponentIds", "componentDigest", "materializationDigest"], "plugin materialization");
  if (row.protocol !== "spaghedag.plugin-materialization" || row.version !== 1 || (!current && row.parserVersion !== "spaghedag.plugin-components/1")) invalid("plugin materialization protocol is invalid");
  if (!Array.isArray(row.extensionDefinitions) || !Array.isArray(row.mcpDefinitions) || (current ? !Array.isArray(row.agentProfileDefinitions) : !Array.isArray(row.agentProfileComponentIds))) invalid("plugin materialization lists are invalid");
  const expectedExtensions = new Set(components.filter((item) => item.kind === "skill" || item.kind === "command").map((item) => item.componentId));
  const extensionDefinitions = row.extensionDefinitions.map((value, index) => {
    const item = object(value, `plugin materialization extension[${index}]`);
    exact(item, ["componentId", "definitionSha256", "entry", "owner"], `plugin materialization extension[${index}]`);
    const kind = components.find((candidate) => candidate.componentId === item.componentId)?.kind;
    if (kind !== "skill" && kind !== "command") invalid(`plugin materialization extension[${index}] is not a declared extension component`);
    const id = componentId(item.componentId, kind, `plugin materialization extension[${index}].componentId`);
    const entry = parseExtensionCatalogEntry(item.entry);
    const entryOwner = entry.owner;
    const definitionOwner = parseOwner(item.owner, `plugin materialization extension[${index}].owner`);
    const definitionSha256 = digest(item.definitionSha256, `plugin materialization extension[${index}].definitionSha256`);
    if (entry.id !== id || !entryOwner || entryOwner.pluginId !== owner.pluginId || entryOwner.revisionId !== owner.revisionId
      || definitionOwner.pluginId !== owner.pluginId || definitionOwner.revisionId !== owner.revisionId
      || definitionSha256 !== components.find((candidate) => candidate.componentId === id)?.definitionSha256) invalid(`plugin materialization extension[${index}] has inconsistent ownership or definition identity`);
    expectedExtensions.delete(id);
    return { componentId: id, definitionSha256, entry, owner: definitionOwner };
  });
  if (expectedExtensions.size) invalid("plugin materialization omits declared extension components");
  const expectedMcp = new Set(components.filter((item) => item.kind === "mcp").map((item) => item.componentId));
  const mcpDefinitions = row.mcpDefinitions.map((value, index) => {
    const item = object(value, `plugin materialization MCP[${index}]`);
    exact(item, ["componentId", "definitionSha256", "server", "configDigest", "owner"], `plugin materialization MCP[${index}]`);
    const id = componentId(item.componentId, "mcp", `plugin materialization MCP[${index}].componentId`);
    const server = parseMcpServerInput(item.server);
    const definitionOwner = parseOwner(item.owner, `plugin materialization MCP[${index}].owner`);
    const definitionSha256 = digest(item.definitionSha256, `plugin materialization MCP[${index}].definitionSha256`);
    if (!expectedMcp.delete(id) || server.serverId !== id || definitionOwner.pluginId !== owner.pluginId || definitionOwner.revisionId !== owner.revisionId
      || definitionSha256 !== components.find((candidate) => candidate.componentId === id)?.definitionSha256) invalid(`plugin materialization MCP[${index}] has inconsistent ownership or definition identity`);
    return { componentId: id, definitionSha256, server, configDigest: digest(item.configDigest, `plugin materialization MCP[${index}].configDigest`), owner: definitionOwner };
  });
  if (expectedMcp.size) invalid("plugin materialization omits declared MCP components");
  const expectedAgents = new Set(components.filter((item) => item.kind === "agent-profile").map((item) => item.componentId));
  if (!current) {
    const agentProfileComponentIds = (row.agentProfileComponentIds as unknown[]).map((id, index) => componentId(id, "agent-profile", `plugin materialization agentProfileComponentIds[${index}]`));
    unique(agentProfileComponentIds, "plugin materialization agent profile IDs");
    if (agentProfileComponentIds.length !== expectedAgents.size || agentProfileComponentIds.some((id) => !expectedAgents.has(id))) invalid("plugin materialization agent profile list contradicts descriptors");
    return { protocol: "spaghedag.plugin-materialization", version: 1, parserVersion: "spaghedag.plugin-components/1", extensionDefinitions, mcpDefinitions, agentProfileComponentIds, componentDigest: digest(row.componentDigest, "plugin materialization componentDigest"), materializationDigest: digest(row.materializationDigest, "plugin materialization materializationDigest") };
  }
  const agentProfileDefinitions = (row.agentProfileDefinitions as unknown[]).map((value, index) => {
    const item = object(value, `plugin materialization agent profile[${index}]`);
    exact(item, ["componentId", "definitionSha256", "profile", "owner"], `plugin materialization agent profile[${index}]`);
    const id = componentId(item.componentId, "agent-profile", `plugin materialization agent profile[${index}].componentId`);
    const definitionSha256 = digest(item.definitionSha256, `plugin materialization agent profile[${index}].definitionSha256`);
    const profile = parseAgentProfileRevisionRecord(item.profile);
    const definitionOwner = parseOwner(item.owner, `plugin materialization agent profile[${index}].owner`);
    const descriptor = components.find((candidate) => candidate.componentId === id);
    if (!expectedAgents.delete(id) || profile.profileId !== id || profile.definitionDigest !== definitionSha256 || profile.source.type !== "plugin"
      || profile.source.pluginId !== owner.pluginId || profile.source.pluginRevisionId !== owner.revisionId || profile.source.componentId !== id
      || definitionOwner.pluginId !== owner.pluginId || definitionOwner.revisionId !== owner.revisionId || descriptor?.definitionSha256 !== definitionSha256) invalid(`plugin materialization agent profile[${index}] has inconsistent ownership or definition identity`);
    return { componentId: id, definitionSha256, profile, owner: definitionOwner };
  });
  unique(agentProfileDefinitions.map((item) => item.componentId), "plugin materialization agent profile IDs");
  if (expectedAgents.size) invalid("plugin materialization omits declared agent profiles");
  return { protocol: "spaghedag.plugin-materialization", version: 1, parserVersion: "spaghedag.plugin-components/2", extensionDefinitions, mcpDefinitions, agentProfileDefinitions, componentDigest: digest(row.componentDigest, "plugin materialization componentDigest"), materializationDigest: digest(row.materializationDigest, "plugin materialization materializationDigest") };
}

function parseRevision(value: unknown, limits: PluginLimits, expectedPluginId?: string): PluginRevisionRecord {
  const row = object(value, "plugin revision");
  exact(row, ["pluginId", "revisionId", "bundleSha256", "format", "scope", "projectId", "manifest", "files", "components", "hookDefinitions", "hookDigest", "materialization", "createdByCommandId", "createdAt"], "plugin revision");
  const pluginId = uuid(row.pluginId, "plugin revision pluginId");
  if (expectedPluginId && pluginId !== uuid(expectedPluginId, "expected pluginId")) invalid("plugin revision does not belong to the requested plugin");
  const revision = revisionId(row.revisionId, "plugin revision revisionId");
  if (!FORMATS.has(row.format as PluginFormat)) invalid("plugin revision format is invalid");
  if (row.scope !== "user" && row.scope !== "project") invalid("plugin revision scope is invalid");
  const projectId = row.projectId === undefined ? undefined : text(row.projectId, "plugin revision projectId", 256);
  if ((row.scope === "project") !== Boolean(projectId)) invalid("project plugin revision must carry exactly one projectId");
  if (!Array.isArray(row.files) || row.files.length > limits.maxFiles) invalid("plugin revision files exceed the declared limit");
  const files = row.files.map((entry, index) => parseFile(entry, `plugin revision file[${index}]`));
  unique(files.map((entry) => entry.path), "plugin revision file paths");
  if (files.reduce((sum, entry) => sum + entry.bytes, 0) > limits.maxBundleBytes) invalid("plugin revision bundle exceeds its declared byte limit");
  if (!Array.isArray(row.components) || row.components.length > limits.maxComponents) invalid("plugin revision components exceed the declared limit");
  const components = row.components.map((entry, index) => parseComponent(entry, `plugin revision component[${index}]`, limits));
  unique(components.map((entry) => entry.componentId), "plugin revision component IDs");
  if (!Array.isArray(row.hookDefinitions) || row.hookDefinitions.length > limits.maxHooks) invalid("plugin revision hooks exceed the declared limit");
  const hookDefinitions = row.hookDefinitions.map((entry, index) => parseHook(entry, `plugin revision hook[${index}]`, limits));
  unique(hookDefinitions.map((entry) => entry.hookId), "plugin revision hook IDs");
  const owner = { type: "plugin" as const, pluginId, revisionId: revision };
  for (const descriptor of components) {
    if (!descriptor.owner || descriptor.owner.pluginId !== pluginId || descriptor.owner.revisionId !== revision) invalid("installed component descriptor must carry exact revision ownership");
  }
  for (const hook of hookDefinitions) {
    if (!hook.owner || hook.owner.pluginId !== pluginId || hook.owner.revisionId !== revision) invalid("installed hook must carry exact revision ownership");
  }
  return {
    pluginId,
    revisionId: revision,
    bundleSha256: digest(row.bundleSha256, "plugin revision bundleSha256"),
    format: row.format as PluginFormat,
    scope: row.scope,
    ...(projectId ? { projectId } : {}),
    manifest: parseManifest(row.manifest),
    files,
    components,
    hookDefinitions,
    hookDigest: digest(row.hookDigest, "plugin revision hookDigest"),
    materialization: parseMaterialization(row.materialization, owner, components),
    createdByCommandId: uuid(row.createdByCommandId, "plugin revision createdByCommandId"),
    createdAt: timestamp(row.createdAt, "plugin revision createdAt"),
  };
}

function parseCatalogEntry(value: unknown, limits: PluginLimits): PluginCatalogEntry {
  const row = object(value, "plugin catalog entry");
  const revisionKeys = ["pluginId", "revisionId", "bundleSha256", "format", "scope", "projectId", "manifest", "files", "components", "hookDefinitions", "hookDigest", "materialization", "createdByCommandId", "createdAt"];
  exact(row, [...revisionKeys, "enabled", "hookTrust", "installedAt", "updatedAt"], "plugin catalog entry");
  const revision = parseRevision(Object.fromEntries(revisionKeys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]])), limits);
  if (typeof row.enabled !== "boolean") invalid("plugin catalog entry enabled state is invalid");
  const installedAt = timestamp(row.installedAt, "plugin installedAt");
  const updatedAt = timestamp(row.updatedAt, "plugin updatedAt");
  if (updatedAt < installedAt || revision.createdAt < installedAt) invalid("plugin catalog timestamps are inconsistent");
  return { ...revision, enabled: row.enabled, hookTrust: parseTrust(row.hookTrust, revision.hookDefinitions, "plugin hook trust"), installedAt, updatedAt };
}

export function parsePluginCatalog(value: unknown, expectedProjectId?: string): PluginCatalog {
  const row = object(value, "plugin catalog");
  exact(row, ["protocol", "version", "frozen", "projectId", "revision", "capturedAt", "digest", "entries", "enabledPluginIds", "warnings", "capabilities", "limits"], "plugin catalog");
  if (row.protocol !== PLUGIN_PROTOCOL || row.version !== PLUGIN_VERSION || row.frozen !== false) invalid("plugin catalog protocol or frozen state is invalid");
  const projectId = row.projectId === undefined ? undefined : text(row.projectId, "plugin catalog projectId", 256);
  if (expectedProjectId !== undefined && projectId !== expectedProjectId) invalid("plugin catalog does not belong to the selected project");
  const limits = parseLimits(row.limits);
  if (!Array.isArray(row.entries) || row.entries.length > limits.maxRegistryPlugins) invalid("plugin catalog entries exceed the declared limit");
  const entries = row.entries.map((entry) => parseCatalogEntry(entry, limits));
  unique(entries.map((entry) => entry.pluginId), "plugin catalog plugin IDs");
  if (!Array.isArray(row.enabledPluginIds)) invalid("plugin catalog enabledPluginIds must be an array");
  const enabledPluginIds = row.enabledPluginIds.map((id, index) => uuid(id, `plugin catalog enabledPluginIds[${index}]`));
  unique(enabledPluginIds, "plugin catalog enabled plugin IDs");
  const derivedEnabled = entries.filter((entry) => entry.enabled).map((entry) => entry.pluginId);
  if (enabledPluginIds.length !== derivedEnabled.length || enabledPluginIds.some((id) => !derivedEnabled.includes(id))) invalid("plugin catalog enabled IDs contradict installed entries");
  return {
    protocol: PLUGIN_PROTOCOL,
    version: PLUGIN_VERSION,
    frozen: false,
    ...(projectId ? { projectId } : {}),
    revision: natural(row.revision, "plugin catalog revision"),
    capturedAt: timestamp(row.capturedAt, "plugin catalog capturedAt"),
    digest: digest(row.digest, "plugin catalog digest"),
    entries,
    enabledPluginIds,
    warnings: parseDiagnostics(row.warnings, "plugin catalog warnings", limits.maxDiagnostics),
    capabilities: parseRegistryCapabilities(row.capabilities),
    limits,
  };
}

export function parsePluginInspectionRequest(value: unknown): PluginInspectionRequest {
  const row = object(value, "plugin inspection request");
  exact(row, ["source", "scope", "projectId"], "plugin inspection request");
  const source = object(row.source, "plugin inspection source");
  exact(source, ["type", "path"], "plugin inspection source");
  if (source.type !== "local_directory") invalid("plugin inspection supports local_directory only");
  if (row.scope !== "user" && row.scope !== "project") invalid("plugin inspection scope is invalid");
  const projectId = row.projectId === undefined ? undefined : text(row.projectId, "plugin inspection projectId", 256);
  if ((row.scope === "project") !== Boolean(projectId)) invalid("project plugin inspection must carry exactly one projectId");
  return { source: { type: "local_directory", path: text(source.path, "plugin inspection path", 8_192) }, scope: row.scope, ...(projectId ? { projectId } : {}) };
}

export function parsePluginInspection(value: unknown, expectedInspectionId?: string): PluginInspection {
  const row = object(value, "plugin inspection");
  exact(row, ["protocol", "version", "inspectionId", "status", "source", "scope", "projectId", "createdAt", "expiresAt", "valid", "bundleSha256", "format", "manifest", "files", "components", "hookDefinitions", "hookDigest", "diagnostics", "consumedBy", "validation", "capabilities", "limits"], "plugin inspection");
  if (row.protocol !== "spaghedag.plugin-inspection" || row.version !== 1) invalid("plugin inspection protocol is invalid");
  const inspectionId = uuid(row.inspectionId, "plugin inspection ID");
  if (expectedInspectionId && inspectionId !== uuid(expectedInspectionId, "expected inspection ID")) invalid("plugin inspection does not match requested ID");
  if (row.status !== "ready" && row.status !== "consumed" && row.status !== "expired") invalid("plugin inspection status is invalid");
  const source = object(row.source, "plugin inspection source");
  exact(source, ["type", "displayPath"], "plugin inspection source");
  if (source.type !== "local_directory") invalid("plugin inspection source type is invalid");
  if (row.scope !== "user" && row.scope !== "project") invalid("plugin inspection scope is invalid");
  const projectId = row.projectId === undefined ? undefined : text(row.projectId, "plugin inspection projectId", 256);
  if ((row.scope === "project") !== Boolean(projectId)) invalid("project plugin inspection must carry exactly one projectId");
  const limits = parseLimits(row.limits);
  if (!Array.isArray(row.files) || row.files.length > limits.maxFiles || !Array.isArray(row.components) || row.components.length > limits.maxComponents || !Array.isArray(row.hookDefinitions) || row.hookDefinitions.length > limits.maxHooks) invalid("plugin inspection exceeds declared limits");
  const files = row.files.map((entry, index) => parseFile(entry, `plugin inspection file[${index}]`));
  const components = row.components.map((entry, index) => parseComponent(entry, `plugin inspection component[${index}]`, limits));
  const hookDefinitions = row.hookDefinitions.map((entry, index) => parseHook(entry, `plugin inspection hook[${index}]`, limits));
  unique(files.map((entry) => entry.path), "plugin inspection file paths");
  unique(components.map((entry) => entry.componentId), "plugin inspection component IDs");
  unique(hookDefinitions.map((entry) => entry.hookId), "plugin inspection hook IDs");
  if (components.some((entry) => entry.owner) || hookDefinitions.some((entry) => entry.owner)) invalid("uninstalled inspection must not claim installed ownership");
  const validation = object(row.validation, "plugin inspection validation");
  exact(validation, ["bundle", "manifest", "hooks", "extensions", "mcp", "agentProfiles"], "plugin inspection validation");
  if (validation.bundle !== "descriptor_captured" || validation.manifest !== "validated" || validation.hooks !== "validated"
    || validation.extensions !== "deferred" || validation.mcp !== "deferred" || validation.agentProfiles !== "deferred") invalid("plugin inspection validation truth is invalid");
  const createdAt = timestamp(row.createdAt, "plugin inspection createdAt");
  const expiresAt = timestamp(row.expiresAt, "plugin inspection expiresAt");
  if (expiresAt <= createdAt || typeof row.valid !== "boolean") invalid("plugin inspection timing or validity is invalid");
  let consumedBy: PluginInspection["consumedBy"];
  if (row.consumedBy !== undefined) {
    const consumed = object(row.consumedBy, "plugin inspection consumedBy");
    exact(consumed, ["pluginId", "revisionId"], "plugin inspection consumedBy");
    consumedBy = { pluginId: uuid(consumed.pluginId, "plugin inspection consumed pluginId"), revisionId: revisionId(consumed.revisionId, "plugin inspection consumed revisionId") };
  }
  if ((row.status === "consumed") !== Boolean(consumedBy)) invalid("plugin inspection consumption evidence contradicts status");
  return {
    protocol: "spaghedag.plugin-inspection",
    version: 1,
    inspectionId,
    status: row.status,
    source: { type: "local_directory", displayPath: text(source.displayPath, "plugin inspection displayPath") },
    scope: row.scope,
    ...(projectId ? { projectId } : {}),
    createdAt,
    expiresAt,
    valid: row.valid,
    bundleSha256: digest(row.bundleSha256, "plugin inspection bundleSha256"),
    format: FORMATS.has(row.format as PluginFormat) ? row.format as PluginFormat : invalid("plugin inspection format is invalid"),
    manifest: parseManifest(row.manifest),
    files,
    components,
    hookDefinitions,
    hookDigest: digest(row.hookDigest, "plugin inspection hookDigest"),
    diagnostics: parseDiagnostics(row.diagnostics, "plugin inspection diagnostics", limits.maxDiagnostics),
    ...(consumedBy ? { consumedBy } : {}),
    validation: { bundle: "descriptor_captured", manifest: "validated", hooks: "validated", extensions: "deferred", mcp: "deferred", agentProfiles: "deferred" },
    capabilities: parseRegistryCapabilities(row.capabilities),
    limits,
  };
}

export function parsePluginDetailResource(value: unknown, expectedPluginId: string, limits: PluginLimits): PluginDetailResource {
  const row = object(value, "plugin detail");
  exact(row, ["protocol", "version", "catalogDigest", "installed", "entry", "revisions"], "plugin detail");
  if (row.protocol !== "spaghedag.plugin" || row.version !== 1 || typeof row.installed !== "boolean") invalid("plugin detail protocol or installed state is invalid");
  const pluginId = uuid(expectedPluginId, "expected plugin ID");
  const entry = row.entry === undefined ? undefined : parseCatalogEntry(row.entry, limits);
  if ((row.installed !== Boolean(entry)) || (entry && entry.pluginId !== pluginId)) invalid("plugin detail entry contradicts requested installation");
  if (!Array.isArray(row.revisions)) invalid("plugin detail revisions must be an array");
  const revisions = row.revisions.map((value, index) => {
    const revision = object(value, `plugin detail revision[${index}]`);
    exact(revision, ["revisionId", "bundleSha256", "format", "createdAt", "current"], `plugin detail revision[${index}]`);
    if (!FORMATS.has(revision.format as PluginFormat) || typeof revision.current !== "boolean") invalid(`plugin detail revision[${index}] is invalid`);
    return { revisionId: revisionId(revision.revisionId, `plugin detail revision[${index}].revisionId`), bundleSha256: digest(revision.bundleSha256, `plugin detail revision[${index}].bundleSha256`), format: revision.format as PluginFormat, createdAt: timestamp(revision.createdAt, `plugin detail revision[${index}].createdAt`), current: revision.current };
  });
  unique(revisions.map((revision) => revision.revisionId), "plugin detail revision IDs");
  if (revisions.filter((revision) => revision.current).length !== (row.installed ? 1 : 0) || (entry && !revisions.some((revision) => revision.current && revision.revisionId === entry.revisionId))) invalid("plugin detail current revision evidence is inconsistent");
  return { protocol: "spaghedag.plugin", version: 1, catalogDigest: digest(row.catalogDigest, "plugin detail catalogDigest"), installed: row.installed, ...(entry ? { entry } : {}), revisions };
}

export function parsePluginRevisionResource(value: unknown, expectedPluginId: string, expectedRevisionId: string, limits: PluginLimits): PluginRevisionResource {
  const row = object(value, "plugin revision resource");
  exact(row, ["protocol", "version", "catalogDigest", "installed", "current", "revision", "hookTrust"], "plugin revision resource");
  if (row.protocol !== "spaghedag.plugin-revision" || row.version !== 1 || typeof row.installed !== "boolean" || typeof row.current !== "boolean") invalid("plugin revision resource protocol or state is invalid");
  const revision = parseRevision(row.revision, limits, expectedPluginId);
  if (revision.revisionId !== revisionId(expectedRevisionId, "expected revision ID")) invalid("plugin revision resource does not match requested revision");
  if (row.current && !row.installed) invalid("deleted plugin cannot claim a current revision");
  return { protocol: "spaghedag.plugin-revision", version: 1, catalogDigest: digest(row.catalogDigest, "plugin revision catalogDigest"), installed: row.installed, current: row.current, revision, hookTrust: parseTrust(row.hookTrust, revision.hookDefinitions, "plugin revision hook trust") };
}

export function parsePluginSelection(value: unknown, maxSelected = 32): PluginSelection {
  const row = object(value, "plugin selection");
  exact(row, ["mode", "pluginIds", "expectedCatalogDigest"], "plugin selection");
  if (row.mode === "none") {
    if (row.pluginIds !== undefined || row.expectedCatalogDigest !== undefined) invalid("none plugin selection cannot carry IDs or digest");
    return { mode: "none" };
  }
  if (row.mode !== "enabled" && row.mode !== "explicit") invalid("plugin selection mode is invalid");
  const expectedCatalogDigest = digest(row.expectedCatalogDigest, "plugin selection expectedCatalogDigest");
  if (row.mode === "enabled") {
    if (row.pluginIds !== undefined) invalid("enabled plugin selection cannot carry explicit IDs");
    return { mode: "enabled", expectedCatalogDigest };
  }
  if (!Array.isArray(row.pluginIds) || row.pluginIds.length < 1 || row.pluginIds.length > maxSelected) invalid("explicit plugin selection requires a bounded non-empty ID set");
  const pluginIds = row.pluginIds.map((id, index) => uuid(id, `plugin selection pluginIds[${index}]`));
  unique(pluginIds, "plugin selection plugin IDs");
  return { mode: "explicit", pluginIds, expectedCatalogDigest };
}

export function bindPluginSelection(catalog: PluginCatalog, mode: PluginSelection["mode"], pluginIds: string[] = []): PluginSelection {
  return parsePluginSelection({ mode, ...(mode === "explicit" ? { pluginIds } : {}), ...(mode === "none" ? {} : { expectedCatalogDigest: catalog.digest }) }, catalog.limits.maxSelectedPlugins);
}

export function selectedPluginEntries(catalog: PluginCatalog, selection: PluginSelection): PluginCatalogEntry[] {
  if (selection.mode === "none") return [];
  const ids = selection.mode === "enabled" ? catalog.enabledPluginIds : selection.pluginIds;
  const byId = new Map(catalog.entries.map((entry) => [entry.pluginId, entry]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export function pluginSelectionIssues(catalog: PluginCatalog | undefined, selection: PluginSelection): string[] {
  if (!catalog) return selection.mode === "none" ? [] : ["The plugin catalog is unavailable. Choose None to start without plugins."];
  const issues: string[] = [];
  if (selection.mode !== "none" && selection.expectedCatalogDigest !== catalog.digest) issues.push("Review and bind the plugin selection to the current catalog digest.");
  const ids = selection.mode === "none" ? [] : selection.mode === "enabled" ? catalog.enabledPluginIds : selection.pluginIds;
  if (selection.mode === "explicit" && ids.length === 0) issues.push("Explicit plugin selection requires at least one stable plugin ID.");
  if (ids.length > catalog.limits.maxSelectedPlugins) issues.push(`At most ${catalog.limits.maxSelectedPlugins} plugins may be selected.`);
  const byId = new Map(catalog.entries.map((entry) => [entry.pluginId, entry]));
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) issues.push(`Plugin ${id} is no longer in this catalog.`);
    else if (!entry.enabled) issues.push(`${entry.manifest.name} is disabled and cannot be admitted.`);
  }
  return [...new Set(issues)];
}

function parseTaskOutcome(value: unknown, label: string): TaskPluginComponentOutcome {
  const row = object(value, label);
  exact(row, ["componentId", "kind", "definitionSha256", "status", "extensionId", "mcpServerId", "reason"], label);
  if (!COMPONENT_KINDS.has(row.kind as PluginComponentKind)) invalid(`${label}.kind is invalid`);
  const kind = row.kind as PluginComponentKind;
  const id = componentId(row.componentId, kind, `${label}.componentId`);
  if (row.status !== "materialized" && row.status !== "planned" && row.status !== "skipped") invalid(`${label}.status is invalid`);
  if (row.status === "materialized") {
    if (row.reason !== undefined) invalid(`${label} materialized outcome cannot carry a skip reason`);
    if (kind === "skill" || kind === "command") {
      if (row.extensionId !== id || row.mcpServerId !== undefined) invalid(`${label} extension materialization identity is inconsistent`);
    } else if (kind === "mcp") {
      if (row.mcpServerId !== id || row.extensionId !== undefined) invalid(`${label} MCP materialization identity is inconsistent`);
    } else if (kind === "agent-profile") {
      if (row.extensionId !== undefined || row.mcpServerId !== undefined) invalid(`${label} agent profile materialization cannot claim extension or MCP identity`);
    } else invalid(`${label} cannot claim hook materialization`);
  } else if (row.status === "planned") {
    if (kind !== "hook" || row.reason !== undefined || row.extensionId !== undefined || row.mcpServerId !== undefined) invalid(`${label} planned outcome must be an execution-ready hook without materialization claims`);
  } else {
    if (!["invalid", "untrusted", "execution_unsupported", "not_materializable"].includes(String(row.reason)) || row.extensionId !== undefined || row.mcpServerId !== undefined) invalid(`${label} skipped outcome is invalid`);
  }
  return { componentId: id, kind, definitionSha256: digest(row.definitionSha256, `${label}.definitionSha256`), status: row.status, ...(row.extensionId !== undefined ? { extensionId: row.extensionId as string } : {}), ...(row.mcpServerId !== undefined ? { mcpServerId: row.mcpServerId as string } : {}), ...(row.reason !== undefined ? { reason: row.reason as TaskPluginComponentOutcome["reason"] } : {}) };
}

function parseTaskSnapshot(value: unknown, label: string): TaskPluginRevisionSnapshot {
  const row = object(value, label);
  exact(row, ["pluginId", "revisionId", "bundleSha256", "format", "scope", "projectId", "enabledAtCapture", "componentDigest", "hookDigest", "trustDigest", "materializationDigest", "trustedHookIds", "components"], label);
  if (!FORMATS.has(row.format as PluginFormat) || (row.scope !== "user" && row.scope !== "project") || row.enabledAtCapture !== true) invalid(`${label} format, scope, or enabled evidence is invalid`);
  const projectId = row.projectId === undefined ? undefined : text(row.projectId, `${label}.projectId`, 256);
  if ((row.scope === "project") !== Boolean(projectId)) invalid(`${label} project scope is inconsistent`);
  if (!Array.isArray(row.trustedHookIds) || !Array.isArray(row.components)) invalid(`${label} component or trust lists are invalid`);
  const components = row.components.map((entry, index) => parseTaskOutcome(entry, `${label}.components[${index}]`));
  unique(components.map((entry) => entry.componentId), `${label} component IDs`);
  const trustedHookIds = row.trustedHookIds.map((id, index) => {
    if (typeof id !== "string" || !HOOK_ID.test(id) || !components.some((component) => component.kind === "hook" && component.componentId === id)) invalid(`${label}.trustedHookIds[${index}] is invalid`);
    return id;
  });
  unique(trustedHookIds, `${label} trusted hook IDs`);
  return { pluginId: uuid(row.pluginId, `${label}.pluginId`), revisionId: revisionId(row.revisionId, `${label}.revisionId`), bundleSha256: digest(row.bundleSha256, `${label}.bundleSha256`), format: row.format as PluginFormat, scope: row.scope, ...(projectId ? { projectId } : {}), enabledAtCapture: true, componentDigest: digest(row.componentDigest, `${label}.componentDigest`), hookDigest: digest(row.hookDigest, `${label}.hookDigest`), trustDigest: digest(row.trustDigest, `${label}.trustDigest`), materializationDigest: digest(row.materializationDigest, `${label}.materializationDigest`), trustedHookIds, components };
}

export function parseTaskPluginCatalog(value: unknown, expectedTaskId: string): TaskPluginCatalogView {
  const row = object(value, "task plugin catalog");
  const common = ["protocol", "version", "frozen", "coverage", "taskId", "capturedAt", "digest", "selectionMode", "selectedPluginIds", "revisions", "materializedExtensionIds", "materializedMcpServerIds", "hooks", "warnings", "capabilities"];
  exact(row, [...common, "projectId", "sourceCatalogRevision", "sourceCatalogDigest", "sourcePluginDigest"], "task plugin catalog");
  if (row.protocol !== "spaghedag.task-plugins" || row.version !== 1) invalid("task plugin catalog protocol is invalid");
  const taskId = text(row.taskId, "task plugin catalog taskId", 256);
  if (taskId !== expectedTaskId) invalid("task plugin catalog does not belong to the selected task");
  const capturedAt = timestamp(row.capturedAt, "task plugin catalog capturedAt");
  const catalogDigest = digest(row.digest, "task plugin catalog digest");
  const capabilities = parseTaskCapabilities(row.capabilities);
  const hooks = parseTaskHookPlan(row.hooks, expectedTaskId);
  if (!Array.isArray(row.selectedPluginIds) || !Array.isArray(row.revisions) || !Array.isArray(row.materializedExtensionIds) || !Array.isArray(row.materializedMcpServerIds) || !Array.isArray(row.warnings)) invalid("task plugin catalog lists are invalid");
  if (row.selectedPluginIds.length > 32 || row.revisions.length > 32 || row.warnings.length > 256) invalid("task plugin catalog exceeds its bounded view limits");
  if (row.frozen === false) {
    if (row.coverage !== "legacy_unavailable" || row.selectionMode !== "legacy_unavailable" || row.projectId !== undefined || row.sourceCatalogRevision !== undefined || row.sourceCatalogDigest !== undefined || row.sourcePluginDigest !== undefined
      || row.selectedPluginIds.length || row.revisions.length || row.materializedExtensionIds.length || row.materializedMcpServerIds.length) invalid("legacy task plugin catalog overclaims unavailable evidence");
    if (hooks.frozen || capabilities.hookExecution !== "unsupported") invalid("legacy task plugin catalog overclaims hook execution evidence");
    return { protocol: "spaghedag.task-plugins", version: 1, frozen: false, coverage: "legacy_unavailable", taskId, capturedAt, digest: catalogDigest, selectionMode: "legacy_unavailable", selectedPluginIds: [], revisions: [], materializedExtensionIds: [], materializedMcpServerIds: [], hooks, warnings: row.warnings.map((entry, index) => parseDiagnostic(entry, `task plugin warning[${index}]`)), capabilities };
  }
  if (row.frozen !== true || row.coverage !== "selected_only" || !["default_none", "none", "enabled", "explicit"].includes(String(row.selectionMode))) invalid("frozen task plugin catalog state is invalid");
  const selectedPluginIds = row.selectedPluginIds.map((id, index) => uuid(id, `task plugin selectedPluginIds[${index}]`));
  unique(selectedPluginIds, "task plugin selected plugin IDs");
  const revisions = row.revisions.map((entry, index) => parseTaskSnapshot(entry, `task plugin revision[${index}]`));
  unique(revisions.map((entry) => entry.pluginId), "task plugin revision plugin IDs");
  if (selectedPluginIds.length !== revisions.length || selectedPluginIds.some((id) => !revisions.some((revision) => revision.pluginId === id))) invalid("task plugin revisions do not match selected IDs");
  if ((row.selectionMode === "default_none" || row.selectionMode === "none") && selectedPluginIds.length) invalid("none task plugin selection cannot contain revisions");
  const materializedExtensionIds = row.materializedExtensionIds.map((id, index) => {
    if (typeof id !== "string" || !EXTENSION_ID.test(id)) invalid(`task plugin materializedExtensionIds[${index}] is invalid`);
    return id;
  });
  const materializedMcpServerIds = row.materializedMcpServerIds.map((id, index) => uuid(id, `task plugin materializedMcpServerIds[${index}]`));
  unique(materializedExtensionIds, "task plugin materialized extension IDs");
  unique(materializedMcpServerIds, "task plugin materialized MCP IDs");
  const outcomes = revisions.flatMap((revision) => revision.components);
  const outcomeExtensionIds = outcomes.flatMap((outcome) => outcome.status === "materialized" && outcome.extensionId ? [outcome.extensionId] : []);
  const outcomeMcpIds = outcomes.flatMap((outcome) => outcome.status === "materialized" && outcome.mcpServerId ? [outcome.mcpServerId] : []);
  if (materializedExtensionIds.length !== outcomeExtensionIds.length || materializedExtensionIds.some((id) => !outcomeExtensionIds.includes(id))
    || materializedMcpServerIds.length !== outcomeMcpIds.length || materializedMcpServerIds.some((id) => !outcomeMcpIds.includes(id))) invalid("task plugin materialized IDs do not exactly match component outcomes");
  if (!hooks.frozen) invalid("frozen task plugin catalog does not carry a frozen hook plan");
  const sourcePluginDigest = digest(row.sourcePluginDigest, "task plugin sourcePluginDigest");
  if (hooks.sourcePluginDigest !== sourcePluginDigest) invalid("task plugin source digest contradicts its hook plan");
  const plannedComponents = revisions.flatMap((revision) => revision.components
    .filter((component) => component.kind === "hook" && component.status === "planned")
    .map((component) => `${revision.pluginId}:${component.componentId}`));
  const readyEntries = hooks.entries.filter((entry) => entry.support === "ready").map((entry) => `${entry.pluginId}:${entry.hookId}`);
  if (plannedComponents.length !== readyEntries.length || plannedComponents.some((key) => !readyEntries.includes(key))) invalid("task plugin planned hooks do not exactly match execution-ready hook entries");
  if (capabilities.hookExecution === "unsupported" && readyEntries.length > 0) invalid("task plugin capability cannot expose execution-ready hooks when hook execution is unsupported");
  return { protocol: "spaghedag.task-plugins", version: 1, frozen: true, coverage: "selected_only", taskId, ...(row.projectId !== undefined ? { projectId: text(row.projectId, "task plugin projectId", 256) } : {}), capturedAt, sourceCatalogRevision: natural(row.sourceCatalogRevision, "task plugin sourceCatalogRevision"), sourceCatalogDigest: digest(row.sourceCatalogDigest, "task plugin sourceCatalogDigest"), sourcePluginDigest, digest: catalogDigest, selectionMode: row.selectionMode as "default_none" | "none" | "enabled" | "explicit", selectedPluginIds, revisions, materializedExtensionIds, materializedMcpServerIds, hooks, warnings: row.warnings.map((entry, index) => parseDiagnostic(entry, `task plugin warning[${index}]`)), capabilities };
}

export function parsePluginRegistryCommandResult(value: unknown, expectedCommandId?: string, expectedIntentType?: PluginRegistryCommandIntent["type"]): PluginRegistryCommandResult {
  const row = object(value, "plugin command receipt");
  exact(row, ["protocol", "version", "commandId", "intentType", "status", "replayed", "revisionBefore", "revisionAfter", "result", "error"], "plugin command receipt");
  if (row.protocol !== PLUGIN_RESULT_PROTOCOL || row.version !== 1) invalid("plugin command receipt protocol is invalid");
  const commandId = uuid(row.commandId, "plugin command receipt commandId");
  if (expectedCommandId && commandId !== uuid(expectedCommandId, "expected commandId")) invalid("plugin command receipt does not match dispatched command ID");
  if (!INTENT_TYPES.has(row.intentType as PluginRegistryCommandIntent["type"]) || (expectedIntentType && row.intentType !== expectedIntentType)) invalid("plugin command receipt intent type is invalid");
  if (row.status !== "applied" && row.status !== "rejected" || typeof row.replayed !== "boolean") invalid("plugin command receipt status is invalid");
  const revisionBefore = natural(row.revisionBefore, "plugin command receipt revisionBefore");
  const revisionAfter = natural(row.revisionAfter, "plugin command receipt revisionAfter");
  let result: PluginRegistryCommandResult["result"];
  let error: PluginRegistryCommandResult["error"];
  if (row.status === "rejected") {
    if (revisionAfter !== revisionBefore || row.result !== undefined) invalid("rejected plugin receipt has invalid result or revision");
    const rejected = object(row.error, "plugin command rejection");
    exact(rejected, ["code", "message"], "plugin command rejection");
    error = { code: text(rejected.code, "plugin rejection code", 256), message: text(rejected.message, "plugin rejection message") };
  } else {
    if (revisionAfter !== revisionBefore + 1 || row.error !== undefined) invalid("applied plugin receipt has invalid error or revision");
    const applied = object(row.result, "plugin command applied result");
    exact(applied, ["entry", "deletedPluginId", "trustedHookIds"], "plugin command applied result");
    if (row.intentType === "plugin.delete") {
      if (applied.entry !== undefined || applied.trustedHookIds !== undefined || applied.deletedPluginId === undefined) invalid("plugin delete receipt must contain only deletedPluginId");
      result = { deletedPluginId: uuid(applied.deletedPluginId, "deleted plugin ID") };
    } else {
      if (applied.entry === undefined || applied.deletedPluginId !== undefined) invalid("plugin mutation receipt must contain current entry");
      const entry = parseCatalogEntry(applied.entry, { maxRegistryPlugins: 128, maxSelectedPlugins: 32, maxFiles: 1_000, maxDirectories: 512, maxDepth: 20, maxFileBytes: 1_048_576, maxBundleBytes: 10_485_760, maxManifestBytes: 262_144, maxDiagnostics: 256, maxComponents: 512, maxHooks: 128, maxTrustBindingsPerCommand: 128, inspectionTtlMs: 900_000 });
      if (row.intentType === "plugin.set-hook-trust") {
        if (!Array.isArray(applied.trustedHookIds)) invalid("hook trust receipt must contain trustedHookIds");
        const trustedHookIds = applied.trustedHookIds.map((id, index) => typeof id === "string" && HOOK_ID.test(id) ? id : invalid(`trustedHookIds[${index}] is invalid`));
        unique(trustedHookIds, "trustedHookIds");
        if (trustedHookIds.length !== entry.hookTrust.trustedHookIds.length || trustedHookIds.some((id) => !entry.hookTrust.trustedHookIds.includes(id))) invalid("hook trust receipt contradicts entry trust state");
        result = { entry, trustedHookIds };
      } else {
        if (applied.trustedHookIds !== undefined) invalid("put/set-enabled receipt cannot carry hook trust summary");
        result = { entry };
      }
    }
  }
  return { protocol: PLUGIN_RESULT_PROTOCOL, version: 1, commandId, intentType: row.intentType as PluginRegistryCommandIntent["type"], status: row.status, replayed: row.replayed, revisionBefore, revisionAfter, ...(result ? { result } : {}), ...(error ? { error } : {}) };
}

export function parsePluginSessionConfigurationEvent(value: unknown): Extract<WsEvent, { type: "plugin-session-configuration" }> {
  const row = object(value, "plugin session configuration event");
  exact(row, ["type", "phase", "taskId", "pluginDigest", "sourcePluginDigest", "hookPlanDigest", "sourceCatalogDigest", "extensionCatalogDigest", "mcpCatalogDigest", "selectionMode", "selectedPluginIds", "revisions", "materializedExtensionIds", "materializedMcpServerIds", "plannedHookIds", "skippedComponents", "capabilities", "reason", "ts"], "plugin session configuration event");
  if (row.type !== "plugin-session-configuration" || !["prepared", "activated", "failed"].includes(String(row.phase)) || !["default_none", "none", "enabled", "explicit"].includes(String(row.selectionMode))) invalid("plugin session event type, phase, or selection mode is invalid");
  if (!Array.isArray(row.selectedPluginIds) || !Array.isArray(row.revisions) || !Array.isArray(row.materializedExtensionIds) || !Array.isArray(row.materializedMcpServerIds) || !Array.isArray(row.plannedHookIds) || !Array.isArray(row.skippedComponents)) invalid("plugin session event lists are invalid");
  const selectedPluginIds = row.selectedPluginIds.map((id, index) => uuid(id, `plugin session selectedPluginIds[${index}]`));
  unique(selectedPluginIds, "plugin session selected plugin IDs");
  const revisions = row.revisions.map((value, index) => {
    const revision = object(value, `plugin session revision[${index}]`);
    exact(revision, ["pluginId", "revisionId", "bundleSha256", "componentDigest", "hookDigest", "trustDigest", "materializationDigest"], `plugin session revision[${index}]`);
    return { pluginId: uuid(revision.pluginId, `plugin session revision[${index}].pluginId`), revisionId: revisionId(revision.revisionId, `plugin session revision[${index}].revisionId`), bundleSha256: digest(revision.bundleSha256, `plugin session revision[${index}].bundleSha256`), componentDigest: digest(revision.componentDigest, `plugin session revision[${index}].componentDigest`), hookDigest: digest(revision.hookDigest, `plugin session revision[${index}].hookDigest`), trustDigest: digest(revision.trustDigest, `plugin session revision[${index}].trustDigest`), materializationDigest: digest(revision.materializationDigest, `plugin session revision[${index}].materializationDigest`) };
  });
  unique(revisions.map((revision) => revision.pluginId), "plugin session revision plugin IDs");
  if (selectedPluginIds.length !== revisions.length || selectedPluginIds.some((id) => !revisions.some((revision) => revision.pluginId === id))) invalid("plugin session revisions do not match selected plugins");
  const materializedExtensionIds = row.materializedExtensionIds.map((id, index) => typeof id === "string" && EXTENSION_ID.test(id) ? id : invalid(`plugin session materializedExtensionIds[${index}] is invalid`));
  const materializedMcpServerIds = row.materializedMcpServerIds.map((id, index) => uuid(id, `plugin session materializedMcpServerIds[${index}]`));
  unique(materializedExtensionIds, "plugin session materialized extension IDs");
  unique(materializedMcpServerIds, "plugin session materialized MCP IDs");
  const plannedHookIds = row.plannedHookIds.map((id, index) => typeof id === "string" && HOOK_ID.test(id) ? id : invalid(`plugin session plannedHookIds[${index}] is invalid`));
  unique(plannedHookIds, "plugin session planned hook IDs");
  const skippedComponents = row.skippedComponents.map((value, index) => {
    const skipped = object(value, `plugin session skippedComponents[${index}]`);
    exact(skipped, ["componentId", "kind", "reason"], `plugin session skippedComponents[${index}]`);
    if (skipped.kind !== "hook" && skipped.kind !== "agent-profile" || !["invalid", "untrusted", "execution_unsupported", "not_materializable"].includes(String(skipped.reason))) invalid(`plugin session skippedComponents[${index}] is invalid`);
    const kind = skipped.kind as "hook" | "agent-profile";
    return { componentId: componentId(skipped.componentId, kind, `plugin session skippedComponents[${index}].componentId`), kind, reason: skipped.reason as "invalid" | "untrusted" | "execution_unsupported" | "not_materializable" };
  });
  return { type: "plugin-session-configuration", phase: row.phase as "prepared" | "activated" | "failed", taskId: text(row.taskId, "plugin session taskId", 256), pluginDigest: digest(row.pluginDigest, "plugin session pluginDigest"), sourcePluginDigest: digest(row.sourcePluginDigest, "plugin session sourcePluginDigest"), hookPlanDigest: digest(row.hookPlanDigest, "plugin session hookPlanDigest"), sourceCatalogDigest: digest(row.sourceCatalogDigest, "plugin session sourceCatalogDigest"), extensionCatalogDigest: digest(row.extensionCatalogDigest, "plugin session extensionCatalogDigest"), mcpCatalogDigest: digest(row.mcpCatalogDigest, "plugin session mcpCatalogDigest"), selectionMode: row.selectionMode as "default_none" | "none" | "enabled" | "explicit", selectedPluginIds, revisions, materializedExtensionIds, materializedMcpServerIds, plannedHookIds, skippedComponents, capabilities: parseTaskCapabilities(row.capabilities), reason: text(row.reason, "plugin session reason"), ts: timestamp(row.ts, "plugin session timestamp") };
}

export function pluginDisplayText(value: string): string {
  return value.replace(UNSAFE_CONTROL_GLOBAL, "�");
}
