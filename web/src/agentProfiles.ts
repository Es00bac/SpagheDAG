import type {
  AgentProfileCapabilities,
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileDefinitionInput,
  AgentProfileDetailResource,
  AgentProfileDiagnostic,
  AgentProfileLimits,
  AgentProfileModelPolicy,
  AgentProfileNodeBinding,
  AgentProfileReference,
  AgentProfileRegistryCommandIntent,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionRecord,
  AgentProfileRevisionResource,
  AgentProfileSource,
  Graph,
  GraphNode,
  PluginFormat,
  ProviderId,
  TaskAgentProfileCatalogView,
  WsEvent,
} from "./types";

export const AGENT_PROFILE_PROTOCOL = "spaghedag.agent-profiles" as const;
export const AGENT_PROFILE_RESOURCE_PROTOCOL = "spaghedag.agent-profile" as const;
export const AGENT_PROFILE_REVISION_PROTOCOL = "spaghedag.agent-profile-revision" as const;
export const TASK_AGENT_PROFILE_PROTOCOL = "spaghedag.task-agent-profiles" as const;
export const AGENT_PROFILE_COMMAND_PROTOCOL = "spaghedag.agent-profile-commands" as const;
export const AGENT_PROFILE_COMMAND_RESULT_PROTOCOL = "spaghedag.agent-profile-command-results" as const;
export const AGENT_PROFILE_VERSION = 1 as const;

export const AGENT_PROFILE_LIMITS: AgentProfileLimits = {
  maxRegistryProfiles: 1_000,
  maxSelectedProfiles: 64,
  maxNameBytes: 128,
  maxDescriptionBytes: 4_096,
  maxInstructionBytes: 128 * 1024,
  maxTotalInstructionBytes: 1024 * 1024,
  maxRequiredExtensions: 64,
  maxRequiredMcpServers: 32,
  maxUntranslatedFields: 64,
  maxDiagnostics: 64,
};

const PROFILE_ID = /^agent_[0-9a-f]{64}$/;
const REVISION_ID = /^apr_[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTENSION_ID = /^ext_[0-9a-f]{64}$/;
const PROVIDERS = new Set<ProviderId>(["claude", "codex", "kimi", "kimi-api", "glm"]);
const PLUGIN_FORMATS = new Set<PluginFormat>(["spaghedag", "codex", "claude", "kimi", "zcode"]);
const FORBIDDEN_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const FORBIDDEN_SINGLE_LINE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const encoder = new TextEncoder();

function invalid(message: string): never {
  throw new Error(`Invalid agent profile resource: ${message}`);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exact(row: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(row).find((key) => !keys.includes(key));
  if (extra) invalid(`${label} contains unsupported field ${extra}`);
}

function text(value: unknown, label: string, maxBytes: number, options: { empty?: boolean; singleLine?: boolean } = {}): string {
  if (typeof value !== "string") invalid(`${label} must be text`);
  if (!options.empty && !value.trim()) invalid(`${label} cannot be empty`);
  if ((options.singleLine ? FORBIDDEN_SINGLE_LINE : FORBIDDEN_TEXT).test(value)) invalid(`${label} contains unsafe control text`);
  if (encoder.encode(value).byteLength > maxBytes) invalid(`${label} exceeds ${maxBytes} bytes`);
  return value;
}

function optionalText(value: unknown, label: string, maxBytes: number, singleLine = false): string | undefined {
  return value === undefined ? undefined : text(value, label, maxBytes, { singleLine });
}

function integer(value: unknown, label: string, min = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < min) invalid(`${label} must be a safe integer at least ${min}`);
  return Number(value);
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") invalid(`${label} must be boolean`);
  return value;
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) invalid(`${label} must be a lowercase SHA-256 digest`);
  return value;
}

function profileId(value: unknown, label = "profileId"): string {
  if (typeof value !== "string" || !PROFILE_ID.test(value)) invalid(`${label} must be a canonical agent profile ID`);
  return value;
}

function revisionId(value: unknown, label = "revisionId"): string {
  if (typeof value !== "string" || !REVISION_ID.test(value)) invalid(`${label} must be a canonical agent profile revision ID`);
  return value;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) invalid(`${label} must be a canonical lowercase UUID`);
  return value;
}

function projectId(value: unknown, label: string): string {
  return text(value, label, 512, { singleLine: true });
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) invalid(`${label} contains duplicate values`);
}

function stringList(value: unknown, label: string, max: number, validator?: (value: unknown, label: string) => string): string[] {
  if (!Array.isArray(value) || value.length > max) invalid(`${label} must be an array with at most ${max} entries`);
  const parsed = value.map((item, index) => validator ? validator(item, `${label}[${index}]`) : text(item, `${label}[${index}]`, 512, { singleLine: true }));
  unique(parsed, label);
  return parsed;
}

function parseProvider(value: unknown, label: string): ProviderId {
  if (typeof value !== "string" || !PROVIDERS.has(value as ProviderId)) invalid(`${label} is not a supported provider`);
  return value as ProviderId;
}

export function parseAgentProfileReference(value: unknown, label = "agent profile reference"): AgentProfileReference {
  const row = record(value, label);
  exact(row, ["profileId", "revisionId", "definitionDigest"], label);
  return { profileId: profileId(row.profileId, `${label} profileId`), revisionId: revisionId(row.revisionId, `${label} revisionId`), definitionDigest: digest(row.definitionDigest, `${label} definitionDigest`) };
}

export function parseAgentProfileModelPolicy(value: unknown, label = "agent profile model policy"): AgentProfileModelPolicy {
  const row = record(value, label);
  if (row.mode === "inherit") {
    exact(row, ["mode"], label);
    return { mode: "inherit" };
  }
  if (row.mode === "exact") {
    exact(row, ["mode", "provider", "model", "effort"], label);
    return {
      mode: "exact",
      provider: parseProvider(row.provider, `${label} provider`),
      model: text(row.model, `${label} model`, 256, { singleLine: true }),
      ...(row.effort === undefined ? {} : { effort: text(row.effort, `${label} effort`, 64, { singleLine: true }) }),
    };
  }
  invalid(`${label} mode is unsupported`);
}

export function parseAgentProfileDefinition(value: unknown, limits: AgentProfileLimits = AGENT_PROFILE_LIMITS): AgentProfileDefinitionInput {
  const row = record(value, "agent profile definition");
  exact(row, ["name", "description", "instructions", "modelPolicy", "requiredExtensionIds", "requiredMcpServerIds"], "agent profile definition");
  return {
    name: text(row.name, "agent profile name", limits.maxNameBytes, { singleLine: true }),
    description: text(row.description, "agent profile description", limits.maxDescriptionBytes),
    instructions: text(row.instructions, "agent profile instructions", limits.maxInstructionBytes),
    modelPolicy: parseAgentProfileModelPolicy(row.modelPolicy),
    requiredExtensionIds: stringList(row.requiredExtensionIds, "requiredExtensionIds", limits.maxRequiredExtensions, (item, label) => {
      if (typeof item !== "string" || !EXTENSION_ID.test(item)) invalid(`${label} must be a canonical extension ID`);
      return item;
    }),
    requiredMcpServerIds: stringList(row.requiredMcpServerIds, "requiredMcpServerIds", limits.maxRequiredMcpServers, uuid),
  };
}

function parseAgentProfileSource(value: unknown, expectedProfileId?: string): AgentProfileSource {
  const row = record(value, "agent profile source");
  if (row.type === "native") {
    exact(row, ["type", "scope", "projectId"], "native agent profile source");
    if (row.scope !== "user" && row.scope !== "project") invalid("native agent profile source scope is invalid");
    const parsedProjectId = row.projectId === undefined ? undefined : projectId(row.projectId, "native source projectId");
    if ((row.scope === "project") !== Boolean(parsedProjectId)) invalid("native project scope and projectId must agree");
    return { type: "native", scope: row.scope, ...(parsedProjectId ? { projectId: parsedProjectId } : {}) };
  }
  if (row.type === "plugin") {
    exact(row, ["type", "pluginId", "pluginRevisionId", "componentId", "format", "displayPath"], "plugin agent profile source");
    if (typeof row.format !== "string" || !PLUGIN_FORMATS.has(row.format as PluginFormat)) invalid("plugin agent profile format is invalid");
    return {
      type: "plugin",
      pluginId: uuid(row.pluginId, "plugin source pluginId"),
      pluginRevisionId: text(row.pluginRevisionId, "plugin source revisionId", 128, { singleLine: true }),
      componentId: text(row.componentId, "plugin source componentId", 512, { singleLine: true }),
      format: row.format as PluginFormat,
      displayPath: text(row.displayPath, "plugin source displayPath", 4_096, { singleLine: true }),
    };
  }
  invalid(`agent profile ${expectedProfileId ?? "source"} has an unsupported source type`);
}

function parseAgentProfileDiagnostic(value: unknown): AgentProfileDiagnostic {
  const row = record(value, "agent profile diagnostic");
  exact(row, ["code", "severity", "message", "field"], "agent profile diagnostic");
  if (row.severity !== "warning" && row.severity !== "error") invalid("agent profile diagnostic severity is invalid");
  return {
    code: text(row.code, "agent profile diagnostic code", 256, { singleLine: true }),
    severity: row.severity,
    message: text(row.message, "agent profile diagnostic message", 4_096),
    ...(row.field === undefined ? {} : { field: text(row.field, "agent profile diagnostic field", 256, { singleLine: true }) }),
  };
}

export function parseAgentProfileRevisionRecord(value: unknown, limits: AgentProfileLimits = AGENT_PROFILE_LIMITS): AgentProfileRevisionRecord {
  const row = record(value, "agent profile revision");
  exact(row, ["profileId", "revisionId", "definitionDigest", "parserVersion", "definition", "source", "translatedFields", "untranslatedFields", "diagnostics", "availability", "unavailableReason", "createdByCommandId", "createdAt"], "agent profile revision");
  if (row.parserVersion !== "spaghedag.agent-profile/1") invalid("agent profile parser version is unsupported");
  if (row.availability !== "available" && row.availability !== "unavailable") invalid("agent profile availability is invalid");
  const parsedProfileId = profileId(row.profileId);
  const translatedFields = stringList(row.translatedFields, "translatedFields", limits.maxUntranslatedFields);
  const untranslatedFields = stringList(row.untranslatedFields, "untranslatedFields", limits.maxUntranslatedFields);
  if (!Array.isArray(row.diagnostics) || row.diagnostics.length > limits.maxDiagnostics) invalid("agent profile diagnostics exceed the advertised limit");
  const diagnostics = row.diagnostics.map((item) => parseAgentProfileDiagnostic(item));
  const unavailableReason = optionalText(row.unavailableReason, "agent profile unavailableReason", 4_096);
  if ((row.availability === "unavailable") !== Boolean(unavailableReason)) invalid("unavailable agent profile revisions require a reason and available revisions must omit it");
  return {
    profileId: parsedProfileId,
    revisionId: revisionId(row.revisionId),
    definitionDigest: digest(row.definitionDigest, "definitionDigest"),
    parserVersion: "spaghedag.agent-profile/1",
    definition: parseAgentProfileDefinition(row.definition, limits),
    source: parseAgentProfileSource(row.source, parsedProfileId),
    translatedFields,
    untranslatedFields,
    diagnostics,
    availability: row.availability,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(row.createdByCommandId === undefined ? {} : { createdByCommandId: uuid(row.createdByCommandId, "agent profile createdByCommandId") }),
    createdAt: integer(row.createdAt, "agent profile createdAt"),
  };
}

function parseAgentProfileLimits(value: unknown): AgentProfileLimits {
  const row = record(value, "agent profile limits");
  const keys = Object.keys(AGENT_PROFILE_LIMITS) as Array<keyof AgentProfileLimits>;
  exact(row, keys, "agent profile limits");
  const parsed = Object.fromEntries(keys.map((key) => [key, integer(row[key], `agent profile limits ${key}`, 1)])) as unknown as AgentProfileLimits;
  return parsed;
}

function parseAgentProfileCapabilities(value: unknown): AgentProfileCapabilities {
  const row = record(value, "agent profile capabilities");
  exact(row, ["execution", "mountedNodeTypes", "contextIsolation", "resultHandoff", "promptDelivery", "modelSelection", "toolAuthority", "automation", "childTasks", "background", "nesting", "hotReload"], "agent profile capabilities");
  if (row.execution !== "graph_mounted_model_review_v1" || row.contextIsolation !== "existing_node_session" || row.resultHandoff !== "typed_graph_edge" || row.promptDelivery !== "ordered_prompt_prefix_v1" || row.modelSelection !== "inherit_or_adapter_confirmed_exact" || row.toolAuthority !== "requirements_only_no_expansion" || row.automation !== "unsupported" || row.childTasks !== false || row.background !== false || row.nesting !== false || row.hotReload !== false) invalid("agent profile capability truth is unsupported");
  if (!Array.isArray(row.mountedNodeTypes) || row.mountedNodeTypes.length !== 2 || row.mountedNodeTypes[0] !== "model" || row.mountedNodeTypes[1] !== "review") invalid("agent profile mounted node types are unsupported");
  return {
    execution: "graph_mounted_model_review_v1",
    mountedNodeTypes: ["model", "review"],
    contextIsolation: "existing_node_session",
    resultHandoff: "typed_graph_edge",
    promptDelivery: "ordered_prompt_prefix_v1",
    modelSelection: "inherit_or_adapter_confirmed_exact",
    toolAuthority: "requirements_only_no_expansion",
    automation: "unsupported",
    childTasks: false,
    background: false,
    nesting: false,
    hotReload: false,
  };
}

function parseAgentProfileCatalogEntry(value: unknown, limits: AgentProfileLimits): AgentProfileCatalogEntry {
  const row = record(value, "agent profile catalog entry");
  exact(row, ["profileId", "scope", "projectId", "currentRevisionId", "enabled", "mutable", "sourceType", "revision", "createdAt", "updatedAt", "deletedAt"], "agent profile catalog entry");
  if (row.scope !== "user" && row.scope !== "project") invalid("agent profile catalog scope is invalid");
  if (row.sourceType !== "native" && row.sourceType !== "plugin") invalid("agent profile catalog source type is invalid");
  const parsedProjectId = row.projectId === undefined ? undefined : projectId(row.projectId, "agent profile entry projectId");
  if ((row.scope === "project") !== Boolean(parsedProjectId)) invalid("agent profile entry project scope and projectId must agree");
  const revision = parseAgentProfileRevisionRecord(row.revision, limits);
  const parsedProfileId = profileId(row.profileId);
  const currentRevisionId = revisionId(row.currentRevisionId, "currentRevisionId");
  if (revision.profileId !== parsedProfileId || revision.revisionId !== currentRevisionId) invalid("agent profile current revision identity is inconsistent");
  if (revision.source.type !== row.sourceType) invalid("agent profile entry source type contradicts its revision");
  if ((row.sourceType === "native") !== row.mutable) invalid("only native agent profiles may be mutable");
  if (revision.source.type === "native" && (revision.source.scope !== row.scope || revision.source.projectId !== parsedProjectId)) invalid("native agent profile source scope contradicts its catalog entry");
  const createdAt = integer(row.createdAt, "agent profile entry createdAt");
  const updatedAt = integer(row.updatedAt, "agent profile entry updatedAt");
  if (updatedAt < createdAt) invalid("agent profile entry updatedAt precedes createdAt");
  const deletedAt = row.deletedAt === undefined ? undefined : integer(row.deletedAt, "agent profile entry deletedAt");
  if (deletedAt !== undefined && deletedAt < updatedAt) invalid("agent profile deletedAt precedes updatedAt");
  return {
    profileId: parsedProfileId,
    scope: row.scope,
    ...(parsedProjectId ? { projectId: parsedProjectId } : {}),
    currentRevisionId,
    enabled: boolean(row.enabled, "agent profile enabled"),
    mutable: boolean(row.mutable, "agent profile mutable"),
    sourceType: row.sourceType,
    revision,
    createdAt,
    updatedAt,
    ...(deletedAt === undefined ? {} : { deletedAt }),
  };
}

export function parseAgentProfileCatalog(value: unknown, expectedProjectId?: string): AgentProfileCatalog {
  const row = record(value, "agent profile catalog");
  exact(row, ["protocol", "version", "frozen", "projectId", "revision", "pluginCatalogDigest", "capturedAt", "digest", "entries", "enabledProfileIds", "capabilities", "limits"], "agent profile catalog");
  if (row.protocol !== AGENT_PROFILE_PROTOCOL || row.version !== AGENT_PROFILE_VERSION || row.frozen !== false) invalid("agent profile catalog protocol is unsupported");
  const parsedProjectId = row.projectId === undefined ? undefined : projectId(row.projectId, "agent profile catalog projectId");
  if (parsedProjectId !== expectedProjectId) invalid("agent profile catalog does not match the selected project scope");
  const limits = parseAgentProfileLimits(row.limits);
  if (!Array.isArray(row.entries) || row.entries.length > limits.maxRegistryProfiles) invalid("agent profile catalog entries exceed the advertised limit");
  const entries = row.entries.map((item) => parseAgentProfileCatalogEntry(item, limits));
  unique(entries.map((entry) => entry.profileId), "agent profile catalog profile IDs");
  if (entries.some((entry) => entry.scope === "project" && entry.projectId !== parsedProjectId)) invalid("agent profile catalog contains another project's entry");
  const enabledProfileIds = stringList(row.enabledProfileIds, "enabledProfileIds", limits.maxRegistryProfiles, profileId);
  const expectedEnabled = entries.filter((entry) => entry.enabled).map((entry) => entry.profileId).sort();
  if (JSON.stringify([...enabledProfileIds].sort()) !== JSON.stringify(expectedEnabled)) invalid("enabledProfileIds contradict catalog entries");
  return {
    protocol: AGENT_PROFILE_PROTOCOL,
    version: AGENT_PROFILE_VERSION,
    frozen: false,
    ...(parsedProjectId ? { projectId: parsedProjectId } : {}),
    revision: integer(row.revision, "agent profile catalog revision"),
    pluginCatalogDigest: digest(row.pluginCatalogDigest, "pluginCatalogDigest"),
    capturedAt: integer(row.capturedAt, "agent profile catalog capturedAt"),
    digest: digest(row.digest, "agent profile catalog digest"),
    entries,
    enabledProfileIds,
    capabilities: parseAgentProfileCapabilities(row.capabilities),
    limits,
  };
}

export function parseAgentProfileDetailResource(value: unknown, expectedProfileId: string, expectedProjectId?: string): AgentProfileDetailResource {
  const row = record(value, "agent profile detail");
  exact(row, ["protocol", "version", "catalogDigest", "installed", "entry", "revisions"], "agent profile detail");
  if (row.protocol !== AGENT_PROFILE_RESOURCE_PROTOCOL || row.version !== AGENT_PROFILE_VERSION) invalid("agent profile detail protocol is unsupported");
  if (!Array.isArray(row.revisions) || row.revisions.length > AGENT_PROFILE_LIMITS.maxRegistryProfiles) invalid("agent profile revision history is invalid");
  const revisions = row.revisions.map((item) => parseAgentProfileRevisionRecord(item));
  unique(revisions.map((item) => item.revisionId), "agent profile revision history");
  if (revisions.some((item) => item.profileId !== expectedProfileId)) invalid("agent profile detail contains another profile's revision");
  const installed = boolean(row.installed, "agent profile installed");
  const entry = row.entry === undefined ? undefined : parseAgentProfileCatalogEntry(row.entry, AGENT_PROFILE_LIMITS);
  if (installed !== Boolean(entry)) invalid("agent profile installed flag and entry presence disagree");
  if (entry && (entry.profileId !== expectedProfileId || (entry.scope === "project" && entry.projectId !== expectedProjectId))) invalid("agent profile detail entry does not match the request scope");
  return { protocol: AGENT_PROFILE_RESOURCE_PROTOCOL, version: AGENT_PROFILE_VERSION, catalogDigest: digest(row.catalogDigest, "agent profile detail catalogDigest"), installed, ...(entry ? { entry } : {}), revisions };
}

export function parseAgentProfileRevisionResource(value: unknown, expectedProfileId: string, expectedRevisionId: string): AgentProfileRevisionResource {
  const row = record(value, "agent profile revision resource");
  exact(row, ["protocol", "version", "catalogDigest", "installed", "current", "revision"], "agent profile revision resource");
  if (row.protocol !== AGENT_PROFILE_REVISION_PROTOCOL || row.version !== AGENT_PROFILE_VERSION) invalid("agent profile revision resource protocol is unsupported");
  const revision = parseAgentProfileRevisionRecord(row.revision);
  if (revision.profileId !== expectedProfileId || revision.revisionId !== expectedRevisionId) invalid("agent profile revision resource identity does not match the request");
  const installed = boolean(row.installed, "agent profile revision installed");
  const current = boolean(row.current, "agent profile revision current");
  if (current && !installed) invalid("an uninstalled agent profile revision cannot be current");
  return { protocol: AGENT_PROFILE_REVISION_PROTOCOL, version: AGENT_PROFILE_VERSION, catalogDigest: digest(row.catalogDigest, "agent profile revision catalogDigest"), installed, current, revision };
}

function parseAgentProfileBinding(value: unknown, profiles: AgentProfileRevisionRecord[], limits: AgentProfileLimits): AgentProfileNodeBinding {
  const row = record(value, "agent profile node binding");
  exact(row, ["nodeId", "profile", "bindingDigest", "instructionSha256", "instructionBytes", "promptDelivery", "modelPolicy", "requiredExtensionIds", "requiredMcpServerIds", "requirementEnforcement", "contextMode"], "agent profile node binding");
  if (row.promptDelivery !== "ordered_prompt_prefix_v1" || row.requirementEnforcement !== "verified_subset" || row.contextMode !== "node_session") invalid("agent profile binding capability truth is unsupported");
  const profile = parseAgentProfileReference(row.profile);
  const revision = profiles.find((item) => item.profileId === profile.profileId && item.revisionId === profile.revisionId && item.definitionDigest === profile.definitionDigest);
  if (!revision) invalid("agent profile binding does not resolve to the frozen profile set");
  const modelPolicy = parseAgentProfileModelPolicy(row.modelPolicy);
  const requiredExtensionIds = stringList(row.requiredExtensionIds, "binding requiredExtensionIds", limits.maxRequiredExtensions, (item, label) => {
    if (typeof item !== "string" || !EXTENSION_ID.test(item)) invalid(`${label} must be a canonical extension ID`);
    return item;
  });
  const requiredMcpServerIds = stringList(row.requiredMcpServerIds, "binding requiredMcpServerIds", limits.maxRequiredMcpServers, uuid);
  if (JSON.stringify(modelPolicy) !== JSON.stringify(revision.definition.modelPolicy) || JSON.stringify(requiredExtensionIds) !== JSON.stringify(revision.definition.requiredExtensionIds) || JSON.stringify(requiredMcpServerIds) !== JSON.stringify(revision.definition.requiredMcpServerIds)) invalid("agent profile binding contradicts its immutable revision");
  return {
    nodeId: text(row.nodeId, "agent profile binding nodeId", 512, { singleLine: true }),
    profile,
    bindingDigest: digest(row.bindingDigest, "bindingDigest"),
    instructionSha256: digest(row.instructionSha256, "instructionSha256"),
    instructionBytes: integer(row.instructionBytes, "instructionBytes"),
    promptDelivery: "ordered_prompt_prefix_v1",
    modelPolicy,
    requiredExtensionIds,
    requiredMcpServerIds,
    requirementEnforcement: "verified_subset",
    contextMode: "node_session",
  };
}

export function parseTaskAgentProfileCatalog(value: unknown, expectedTaskId: string): TaskAgentProfileCatalogView {
  const row = record(value, "task agent profile catalog");
  if (row.frozen === true) {
    exact(row, ["protocol", "version", "frozen", "taskId", "capturedAt", "sourceCatalogDigest", "digest", "profiles", "bindings", "capabilities", "limits"], "frozen task agent profile catalog");
    if (row.protocol !== TASK_AGENT_PROFILE_PROTOCOL || row.version !== AGENT_PROFILE_VERSION || row.taskId !== expectedTaskId) invalid("frozen task agent profile catalog identity is invalid");
    const limits = parseAgentProfileLimits(row.limits);
    if (!Array.isArray(row.profiles) || row.profiles.length > limits.maxSelectedProfiles || !Array.isArray(row.bindings) || row.bindings.length > limits.maxSelectedProfiles) invalid("frozen task agent profile lists exceed limits");
    const profiles = row.profiles.map((item) => parseAgentProfileRevisionRecord(item, limits));
    unique(profiles.map((item) => `${item.profileId}:${item.revisionId}`), "frozen agent profile revisions");
    const bindings = row.bindings.map((item) => parseAgentProfileBinding(item, profiles, limits));
    unique(bindings.map((item) => item.nodeId), "frozen agent profile binding node IDs");
    return { protocol: TASK_AGENT_PROFILE_PROTOCOL, version: AGENT_PROFILE_VERSION, frozen: true, taskId: expectedTaskId, capturedAt: integer(row.capturedAt, "task agent profile capturedAt"), sourceCatalogDigest: digest(row.sourceCatalogDigest, "sourceCatalogDigest"), digest: digest(row.digest, "task agent profile digest"), profiles, bindings, capabilities: parseAgentProfileCapabilities(row.capabilities), limits };
  }
  exact(row, ["protocol", "version", "frozen", "taskId", "capturedAt", "digest", "profiles", "bindings", "capabilities", "limits", "reason"], "legacy task agent profile catalog");
  if (row.protocol !== TASK_AGENT_PROFILE_PROTOCOL || row.version !== AGENT_PROFILE_VERSION || row.frozen !== false || row.taskId !== expectedTaskId || row.reason !== "legacy_snapshot_unavailable" || !Array.isArray(row.profiles) || row.profiles.length !== 0 || !Array.isArray(row.bindings) || row.bindings.length !== 0) invalid("legacy task agent profile catalog is invalid");
  return { protocol: TASK_AGENT_PROFILE_PROTOCOL, version: AGENT_PROFILE_VERSION, frozen: false, taskId: expectedTaskId, capturedAt: integer(row.capturedAt, "legacy task agent profile capturedAt"), digest: digest(row.digest, "legacy task agent profile digest"), profiles: [], bindings: [], capabilities: parseAgentProfileCapabilities(row.capabilities), limits: parseAgentProfileLimits(row.limits), reason: "legacy_snapshot_unavailable" };
}

export function parseAgentProfileRegistryIntent(value: unknown, limits: AgentProfileLimits = AGENT_PROFILE_LIMITS): AgentProfileRegistryCommandIntent {
  const row = record(value, "agent profile registry intent");
  if (row.type === "agent-profile.create") {
    exact(row, ["type", "scope", "projectId", "enabled", "definition"], "agent-profile.create intent");
    if (row.scope !== "user" && row.scope !== "project") invalid("agent-profile.create scope is invalid");
    const parsedProjectId = row.projectId === undefined ? undefined : projectId(row.projectId, "agent-profile.create projectId");
    if ((row.scope === "project") !== Boolean(parsedProjectId)) invalid("agent-profile.create project scope and projectId must agree");
    return { type: "agent-profile.create", scope: row.scope, ...(parsedProjectId ? { projectId: parsedProjectId } : {}), enabled: boolean(row.enabled, "agent-profile.create enabled"), definition: parseAgentProfileDefinition(row.definition, limits) };
  }
  if (row.type === "agent-profile.update") {
    exact(row, ["type", "profileId", "expectedProfileRevisionId", "definition"], "agent-profile.update intent");
    return { type: "agent-profile.update", profileId: profileId(row.profileId), expectedProfileRevisionId: revisionId(row.expectedProfileRevisionId, "expectedProfileRevisionId"), definition: parseAgentProfileDefinition(row.definition, limits) };
  }
  if (row.type === "agent-profile.set-enabled") {
    exact(row, ["type", "profileId", "expectedProfileRevisionId", "enabled"], "agent-profile.set-enabled intent");
    return { type: "agent-profile.set-enabled", profileId: profileId(row.profileId), expectedProfileRevisionId: revisionId(row.expectedProfileRevisionId, "expectedProfileRevisionId"), enabled: boolean(row.enabled, "agent-profile.set-enabled enabled") };
  }
  if (row.type === "agent-profile.delete") {
    exact(row, ["type", "profileId", "expectedProfileRevisionId"], "agent-profile.delete intent");
    return { type: "agent-profile.delete", profileId: profileId(row.profileId), expectedProfileRevisionId: revisionId(row.expectedProfileRevisionId, "expectedProfileRevisionId") };
  }
  invalid("agent profile registry intent type is unsupported");
}

export function parseAgentProfileRegistryCommandResult(value: unknown, expectedCommandId?: string, expectedIntentType?: AgentProfileRegistryCommandIntent["type"]): AgentProfileRegistryCommandResult {
  const row = record(value, "agent profile command result");
  exact(row, ["protocol", "version", "commandId", "intentType", "status", "replayed", "revisionBefore", "revisionAfter", "result", "error"], "agent profile command result");
  if (row.protocol !== AGENT_PROFILE_COMMAND_RESULT_PROTOCOL || row.version !== AGENT_PROFILE_VERSION) invalid("agent profile command result protocol is unsupported");
  const commandId = uuid(row.commandId, "agent profile command result commandId");
  if (expectedCommandId && commandId !== expectedCommandId) invalid("agent profile command result commandId does not match the request");
  if (!["agent-profile.create", "agent-profile.update", "agent-profile.set-enabled", "agent-profile.delete"].includes(String(row.intentType))) invalid("agent profile command result intent type is invalid");
  const intentType = row.intentType as AgentProfileRegistryCommandIntent["type"];
  if (expectedIntentType && intentType !== expectedIntentType) invalid("agent profile command result intent type does not match the request");
  if (row.status !== "applied" && row.status !== "rejected") invalid("agent profile command result status is invalid");
  const revisionBefore = integer(row.revisionBefore, "agent profile command revisionBefore");
  const revisionAfter = integer(row.revisionAfter, "agent profile command revisionAfter");
  const replayed = boolean(row.replayed, "agent profile command replayed");
  let result: AgentProfileRegistryCommandResult["result"];
  if (row.result !== undefined) {
    const resultRow = record(row.result, "agent profile command applied result");
    exact(resultRow, ["entry", "deletedProfileId"], "agent profile command applied result");
    const entry = resultRow.entry === undefined ? undefined : parseAgentProfileCatalogEntry(resultRow.entry, AGENT_PROFILE_LIMITS);
    const deletedProfileId = resultRow.deletedProfileId === undefined ? undefined : profileId(resultRow.deletedProfileId, "deletedProfileId");
    if (Boolean(entry) === Boolean(deletedProfileId)) invalid("agent profile command result must identify exactly one applied target");
    result = { ...(entry ? { entry } : {}), ...(deletedProfileId ? { deletedProfileId } : {}) };
  }
  let error: AgentProfileRegistryCommandResult["error"];
  if (row.error !== undefined) {
    const errorRow = record(row.error, "agent profile command error");
    exact(errorRow, ["code", "message"], "agent profile command error");
    error = { code: text(errorRow.code, "agent profile command error code", 256, { singleLine: true }), message: text(errorRow.message, "agent profile command error message", 4_096) };
  }
  if (row.status === "applied" ? (!result || error || revisionAfter !== revisionBefore + 1) : (!error || result || revisionAfter !== revisionBefore)) invalid("agent profile command result status evidence is inconsistent");
  if (row.status === "applied" && ((intentType === "agent-profile.delete") !== Boolean(result?.deletedProfileId))) invalid("agent profile command result target shape disagrees with its intent type");
  return { protocol: AGENT_PROFILE_COMMAND_RESULT_PROTOCOL, version: AGENT_PROFILE_VERSION, commandId, intentType, status: row.status, replayed, revisionBefore, revisionAfter, ...(result ? { result } : {}), ...(error ? { error } : {}) };
}

function parseUsage(value: unknown): { inputTokens: number; outputTokens: number } {
  const row = record(value, "agent lane usage");
  exact(row, ["inputTokens", "outputTokens"], "agent lane usage");
  return { inputTokens: integer(row.inputTokens, "agent lane inputTokens"), outputTokens: integer(row.outputTokens, "agent lane outputTokens") };
}

export function parseAgentProfileLifecycleEvent(value: unknown): Extract<WsEvent, { type: "agent-profile-bound" | "agent-lane-result" }> {
  const row = record(value, "agent profile lifecycle event");
  if (row.type === "agent-profile-bound") {
    exact(row, ["type", "laneActivationId", "nodeId", "turnId", "profileId", "profileRevisionId", "definitionDigest", "agentProfileDigest", "bindingDigest", "instructionSha256", "instructionBytes", "deliveryDigest", "delegatedInputSha256", "delegatedInputBytes", "effectivePromptSha256", "effectivePromptBytes", "contextMode", "provider", "model", "effort", "runtime", "session", "hostContextDigest", "workspaceDigest", "requiredExtensionIds", "requiredMcpServerIds", "requirementEnforcement", "ambientRuntimeControl", "phase", "ts"], "agent-profile-bound event");
    if (!["fresh", "continued", "natively_resumed", "one_shot_fresh"].includes(String(row.contextMode)) || (row.runtime !== "acp" && row.runtime !== "legacy") || row.requirementEnforcement !== "verified_subset" || (row.ambientRuntimeControl !== "controlled" && row.ambientRuntimeControl !== "uncontrolled") || row.phase !== "prepared") invalid("agent-profile-bound event capability truth is invalid");
    const session = record(row.session, "agent-profile-bound session");
    exact(session, ["kind", "logicalSessionId", "nativeSessionId", "generation"], "agent-profile-bound session");
    if (session.kind !== "acp" && session.kind !== "legacy") invalid("agent-profile-bound session kind is invalid");
    if ((row.runtime === "acp") !== (session.kind === "acp")) invalid("agent-profile-bound runtime and session kind disagree");
    const requiredExtensionIds = stringList(row.requiredExtensionIds, "agent-profile-bound requiredExtensionIds", AGENT_PROFILE_LIMITS.maxRequiredExtensions, (item, label) => {
      if (typeof item !== "string" || !EXTENSION_ID.test(item)) invalid(`${label} must be a canonical extension ID`);
      return item;
    });
    const requiredMcpServerIds = stringList(row.requiredMcpServerIds, "agent-profile-bound requiredMcpServerIds", AGENT_PROFILE_LIMITS.maxRequiredMcpServers, uuid);
    return {
      type: "agent-profile-bound",
      laneActivationId: text(row.laneActivationId, "laneActivationId", 512, { singleLine: true }),
      nodeId: text(row.nodeId, "agent-profile-bound nodeId", 512, { singleLine: true }),
      turnId: uuid(row.turnId, "agent-profile-bound turnId"),
      profileId: profileId(row.profileId),
      profileRevisionId: revisionId(row.profileRevisionId, "profileRevisionId"),
      definitionDigest: digest(row.definitionDigest, "definitionDigest"),
      agentProfileDigest: digest(row.agentProfileDigest, "agentProfileDigest"),
      bindingDigest: digest(row.bindingDigest, "bindingDigest"),
      instructionSha256: digest(row.instructionSha256, "instructionSha256"),
      instructionBytes: integer(row.instructionBytes, "instructionBytes"),
      deliveryDigest: digest(row.deliveryDigest, "deliveryDigest"),
      delegatedInputSha256: digest(row.delegatedInputSha256, "delegatedInputSha256"),
      delegatedInputBytes: integer(row.delegatedInputBytes, "delegatedInputBytes"),
      effectivePromptSha256: digest(row.effectivePromptSha256, "effectivePromptSha256"),
      effectivePromptBytes: integer(row.effectivePromptBytes, "effectivePromptBytes"),
      contextMode: row.contextMode as Extract<WsEvent, { type: "agent-profile-bound" }>["contextMode"],
      provider: parseProvider(row.provider, "agent-profile-bound provider"),
      model: text(row.model, "agent-profile-bound model", 256, { singleLine: true }),
      ...(row.effort === undefined ? {} : { effort: text(row.effort, "agent-profile-bound effort", 64, { singleLine: true }) }),
      runtime: row.runtime,
      session: {
        kind: session.kind,
        logicalSessionId: text(session.logicalSessionId, "logicalSessionId", 512, { singleLine: true }),
        ...(session.nativeSessionId === undefined ? {} : { nativeSessionId: text(session.nativeSessionId, "nativeSessionId", 512, { singleLine: true }) }),
        ...(session.generation === undefined ? {} : { generation: integer(session.generation, "session generation") }),
      },
      hostContextDigest: digest(row.hostContextDigest, "hostContextDigest"),
      workspaceDigest: digest(row.workspaceDigest, "workspaceDigest"),
      requiredExtensionIds,
      requiredMcpServerIds,
      requirementEnforcement: "verified_subset",
      ambientRuntimeControl: row.ambientRuntimeControl,
      phase: "prepared",
      ts: integer(row.ts, "agent-profile-bound ts"),
    };
  }
  if (row.type === "agent-lane-result") {
    exact(row, ["type", "laneActivationId", "nodeId", "turnId", "profileId", "profileRevisionId", "bindingDigest", "provider", "model", "effort", "status", "outputSha256", "outputBytes", "handoffSha256", "handoffBytes", "route", "edgeIds", "usage", "usageKnown", "verificationStatus", "durationMs", "ts"], "agent-lane-result event");
    if (!["ok", "limit", "error"].includes(String(row.status)) || !["success", "failover", "terminal"].includes(String(row.route)) || row.verificationStatus !== "execution_completed_unverified") invalid("agent-lane-result terminal truth is invalid");
    const usageKnown = record(row.usageKnown, "agent lane usageKnown");
    exact(usageKnown, ["inputTokens", "outputTokens"], "agent lane usageKnown");
    const edgeIds = stringList(row.edgeIds, "agent lane edgeIds", 10_000);
    const status = row.status as "ok" | "limit" | "error";
    const route = row.route as "success" | "failover" | "terminal";
    if ((status === "ok" && route === "failover") || (status !== "ok" && route === "success")) invalid("agent-lane-result status and route disagree");
    if ((route === "terminal") !== (edgeIds.length === 0) || edgeIds.length > 1) invalid("agent-lane-result route and exact edge identity disagree");
    return {
      type: "agent-lane-result",
      laneActivationId: text(row.laneActivationId, "laneActivationId", 512, { singleLine: true }),
      nodeId: text(row.nodeId, "agent-lane-result nodeId", 512, { singleLine: true }),
      turnId: uuid(row.turnId, "agent-lane-result turnId"),
      profileId: profileId(row.profileId),
      profileRevisionId: revisionId(row.profileRevisionId, "profileRevisionId"),
      bindingDigest: digest(row.bindingDigest, "bindingDigest"),
      provider: parseProvider(row.provider, "agent-lane-result provider"),
      model: text(row.model, "agent-lane-result model", 256, { singleLine: true }),
      ...(row.effort === undefined ? {} : { effort: text(row.effort, "agent-lane-result effort", 64, { singleLine: true }) }),
      status,
      outputSha256: digest(row.outputSha256, "outputSha256"),
      outputBytes: integer(row.outputBytes, "outputBytes"),
      handoffSha256: digest(row.handoffSha256, "handoffSha256"),
      handoffBytes: integer(row.handoffBytes, "handoffBytes"),
      route,
      edgeIds,
      usage: parseUsage(row.usage),
      usageKnown: { inputTokens: boolean(usageKnown.inputTokens, "usageKnown inputTokens"), outputTokens: boolean(usageKnown.outputTokens, "usageKnown outputTokens") },
      verificationStatus: "execution_completed_unverified",
      durationMs: integer(row.durationMs, "durationMs"),
      ts: integer(row.ts, "agent-lane-result ts"),
    };
  }
  invalid("agent profile lifecycle event type is unsupported");
}

export function controlReachableNodeIds(graph: Graph): Set<string> {
  const input = graph.nodes.filter((node) => node.type === "input");
  if (input.length !== 1) return new Set();
  const reachable = new Set<string>();
  const queue = [input[0].id];
  while (queue.length) {
    const nodeId = queue.shift()!;
    if (reachable.has(nodeId)) continue;
    reachable.add(nodeId);
    for (const edge of graph.edges) {
      if (edge.from === nodeId && (edge.channel === undefined || edge.channel === "control") && !reachable.has(edge.to)) queue.push(edge.to);
    }
  }
  return reachable;
}

export function mountedAgentProfileNodes(graph: Graph): GraphNode[] {
  const reachable = controlReachableNodeIds(graph);
  return graph.nodes.filter((node) => reachable.has(node.id) && (node.type === "model" || node.type === "review") && node.config.agentProfile);
}

export function resolveAgentProfileEntry(catalog: AgentProfileCatalog | undefined, reference: AgentProfileReference | undefined): AgentProfileCatalogEntry | undefined {
  if (!catalog || !reference) return undefined;
  return catalog.entries.find((entry) => entry.profileId === reference.profileId);
}

export function agentProfileRevisionKey(reference: Pick<AgentProfileReference, "profileId" | "revisionId">): string {
  return `${reference.profileId}:${reference.revisionId}`;
}

export function resolveAgentProfileRevision(
  catalog: AgentProfileCatalog | undefined,
  reference: AgentProfileReference | undefined,
  historical?: ReadonlyMap<string, AgentProfileRevisionResource>,
): AgentProfileRevisionRecord | undefined {
  if (!reference) return undefined;
  const entry = resolveAgentProfileEntry(catalog, reference);
  if (entry?.revision.revisionId === reference.revisionId && entry.revision.definitionDigest === reference.definitionDigest) return entry.revision;
  const resource = historical?.get(agentProfileRevisionKey(reference));
  if (!resource || resource.revision.profileId !== reference.profileId || resource.revision.revisionId !== reference.revisionId || resource.revision.definitionDigest !== reference.definitionDigest) return undefined;
  return resource.revision;
}

export function agentProfileNodeIssues(
  node: GraphNode,
  graph: Graph,
  catalog?: AgentProfileCatalog,
  historical?: ReadonlyMap<string, AgentProfileRevisionResource>,
): string[] {
  const reference = node.config.agentProfile;
  if (!reference) return [];
  const issues: string[] = [];
  if (node.type !== "model" && node.type !== "review") return ["Reusable agent profiles may be mounted only on visible Model or Review lanes."];
  const reachable = controlReachableNodeIds(graph).has(node.id);
  if (!reachable) issues.push("This profile lane is not structurally control-reachable and will not be admitted for a task.");
  const entry = resolveAgentProfileEntry(catalog, reference);
  const revision = resolveAgentProfileRevision(catalog, reference, historical);
  if (!revision) {
    issues.push(catalog ? "The exact pinned revision is not visible in this user/project registry scope." : "The live profile catalog is unavailable, so this exact pin cannot be verified.");
    return issues;
  }
  if (!entry) {
    issues.push("The immutable revision is inspectable, but no eligible live profile entry exists in this scope; new task admission is blocked.");
    return issues;
  }
  const historicalResource = entry.currentRevisionId === reference.revisionId ? undefined : historical?.get(agentProfileRevisionKey(reference));
  if (historicalResource && catalog && historicalResource.catalogDigest !== catalog.digest) issues.push("The historical revision was read from a different live catalog generation; refresh before task admission.");
  if (historicalResource && !historicalResource.installed) issues.push("The immutable revision is inspectable, but its live profile is no longer installed; new task admission is blocked.");
  if (!entry.enabled) issues.push("This profile is disabled for future task admission.");
  if (revision.availability !== "available") issues.push(revision.unavailableReason ?? "This profile revision is unavailable.");
  const definition = revision.definition;
  const candidateEdge = graph.edges.some((edge) => edge.to === node.id && edge.targetHandle === "candidate");
  if (definition.modelPolicy.mode === "exact") {
    if (candidateEdge) issues.push("An exact-model profile forbids a connected model-candidate edge.");
    if (node.config.provider && node.config.provider !== definition.modelPolicy.provider) issues.push("The node provider conflicts with the profile's exact provider.");
    if (node.config.model && node.config.model !== definition.modelPolicy.model) issues.push("The node model conflicts with the profile's exact model.");
    if (definition.modelPolicy.effort && node.config.effort && node.config.effort !== definition.modelPolicy.effort) issues.push("The node reasoning effort conflicts with the profile's exact effort.");
  }
  const mountedExtensions = new Set(node.config.extensionIds ?? []);
  if (definition.requiredExtensionIds.some((id) => !mountedExtensions.has(id))) issues.push("Required extensions must already be mounted explicitly on this node; profiles cannot expand tool authority.");
  const mcp = node.config.mcpServers;
  if (definition.requiredMcpServerIds.length && (mcp?.mode === "none" || (mcp?.mode === "explicit" && definition.requiredMcpServerIds.some((id) => !mcp.serverIds.includes(id))))) issues.push("The node's MCP narrowing excludes one or more profile requirements.");
  return issues;
}

export function agentProfileReference(entry: AgentProfileCatalogEntry): AgentProfileReference {
  return { profileId: entry.profileId, revisionId: entry.currentRevisionId, definitionDigest: entry.revision.definitionDigest };
}

/** Apply a profile to one already-visible Model or Review lane. The lane keeps
 * ownership of runtime and authority, so creation writes those defaults
 * explicitly instead of inheriting ambiguous legacy behavior. */
export function configureAgentProfileLaneNode(base: GraphNode, entry: AgentProfileCatalogEntry): GraphNode {
  if (base.type !== "model" && base.type !== "review") throw new Error("Agent profiles can be mounted only on Model or Review nodes.");
  const policy = entry.revision.definition.modelPolicy;
  return {
    ...base,
    label: `${entry.revision.definition.name} · ${base.type === "model" ? "Model" : "Review"}`,
    config: {
      ...base.config,
      runtime: policy.mode === "exact" && policy.provider === "kimi-api" ? "legacy" : "acp",
      permissionPolicy: "ask",
      browserMode: "off",
      workspaceIsolation: "shared",
      agentProfile: agentProfileReference(entry),
      ...(policy.mode === "exact" ? { provider: policy.provider, model: policy.model, ...(policy.effort ? { effort: policy.effort } : {}) } : {}),
    },
  };
}

export function shortAgentProfileId(value: string, size = 8): string {
  return value.length <= size + 6 ? value : `${value.slice(0, value.indexOf("_") + 1)}${value.slice(-size)}`;
}

export function agentProfileEffectiveRoute(node: GraphNode, revision?: AgentProfileRevisionRecord): string {
  const policy = revision?.definition.modelPolicy;
  if (policy?.mode === "exact") return `${policy.provider}/${policy.model}${policy.effort ? ` · ${policy.effort}` : node.config.effort ? ` · node ${node.config.effort}` : " · provider default effort"}`;
  return node.config.provider && node.config.model ? `${node.config.provider}/${node.config.model} · ${node.config.effort ?? "provider default"}` : "visible candidate edge or node fallback";
}

export function frozenProfileForBinding(catalog: TaskAgentProfileCatalogView | undefined, nodeId: string): { binding: AgentProfileNodeBinding; profile: AgentProfileRevisionRecord } | undefined {
  if (!catalog?.frozen) return undefined;
  const binding = catalog.bindings.find((item) => item.nodeId === nodeId);
  if (!binding) return undefined;
  const profile = catalog.profiles.find((item) => item.profileId === binding.profile.profileId && item.revisionId === binding.profile.revisionId && item.definitionDigest === binding.profile.definitionDigest);
  return profile ? { binding, profile } : undefined;
}
