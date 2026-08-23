import { parseDocument } from "yaml";
import type {
  AgentProfileDefinitionInput,
  AgentProfileDiagnostic,
  AgentProfileRevisionRecord,
  AgentProfileScope,
  PluginComponentDescriptor,
  PluginFormat,
  ProviderId,
} from "./types.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";

export const AGENT_PROFILE_LIMITS = Object.freeze({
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
});

export const AGENT_PROFILE_CAPABILITIES = Object.freeze({
  execution: "graph_mounted_model_review_v1" as const,
  mountedNodeTypes: ["model", "review"] as const,
  contextIsolation: "existing_node_session" as const,
  resultHandoff: "typed_graph_edge" as const,
  promptDelivery: "ordered_prompt_prefix_v1" as const,
  modelSelection: "inherit_or_adapter_confirmed_exact" as const,
  toolAuthority: "requirements_only_no_expansion" as const,
  automation: "unsupported" as const,
  childTasks: false as const,
  background: false as const,
  nesting: false as const,
  hotReload: false as const,
});

export const AGENT_PROFILE_ID_RE = /^agent_[a-f0-9]{64}$/;
export const AGENT_PROFILE_REVISION_ID_RE = /^apr_[a-f0-9]{64}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTENSION_ID_RE = /^ext_[a-f0-9]{64}$/;
const MCP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SINGLE_LINE_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const PROMPT_UNSAFE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const PROVIDERS = new Set<ProviderId>(["claude", "codex", "kimi", "kimi-api", "glm"]);

// Imported formats are intentionally fail-closed. Field spelling differences
// (camelCase, snake_case, and kebab-case) must not change whether a field can
// widen authority, and unknown vendor fields are authority-bearing until a
// portable translation is explicitly added.
const AUTHORITY_FIELDS = new Set([
  "tools", "allowedtools", "disallowedtools", "toolpolicy", "permissionmode", "permissions",
  "mcp", "mcpservers", "inlinemcp", "skills", "hooks", "memory", "background", "isolation",
  "workspace", "subagents", "agents", "nesting", "maxturns", "prompttemplate", "variables",
  "secrets", "environment", "env", "credentials",
]);
const COSMETIC_FIELDS = new Set(["color", "icon", "whentouse", "displayname"]);

function portableFieldKey(value: string): string {
  return value.toLowerCase().replace(/[_-]/g, "");
}

export class AgentProfileContractError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function byteString(value: unknown, field: string, maxBytes: number, multiline = false): string {
  if (typeof value !== "string") throw new AgentProfileContractError("agent_profile_definition_invalid", `${field} must be a string`);
  const text = multiline ? value : value.trim();
  if (!text.trim()) throw new AgentProfileContractError("agent_profile_definition_invalid", `${field} cannot be blank`);
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new AgentProfileContractError("agent_profile_definition_limit", `${field} exceeds its ${maxBytes}-byte limit`);
  }
  if ((multiline ? PROMPT_UNSAFE_RE : SINGLE_LINE_UNSAFE_RE).test(text)) {
    throw new AgentProfileContractError("agent_profile_definition_unsafe", `${field} contains unsafe control or bidi characters`);
  }
  return text;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new AgentProfileContractError("agent_profile_definition_unknown_field", `${label} contains unsupported fields: ${unknown.sort().join(", ")}`);
  }
}

function idList(value: unknown, field: string, limit: number, pattern: RegExp): string[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new AgentProfileContractError("agent_profile_definition_limit", `${field} must be an array of at most ${limit} IDs`);
  }
  const ids = value.map((item) => {
    if (typeof item !== "string" || !pattern.test(item)) {
      throw new AgentProfileContractError("agent_profile_definition_invalid", `${field} contains an invalid stable ID`);
    }
    return item;
  });
  if (new Set(ids).size !== ids.length) {
    throw new AgentProfileContractError("agent_profile_definition_invalid", `${field} cannot contain duplicate IDs`);
  }
  return [...ids].sort();
}

export function normalizeAgentProfileDefinition(value: unknown): AgentProfileDefinitionInput {
  if (!isRecord(value)) throw new AgentProfileContractError("agent_profile_definition_invalid", "Agent profile definition must be an object");
  exactKeys(value, [
    "name", "description", "instructions", "modelPolicy", "requiredExtensionIds", "requiredMcpServerIds",
  ], "Agent profile definition");
  if (!isRecord(value.modelPolicy)) {
    throw new AgentProfileContractError("agent_profile_definition_invalid", "modelPolicy must be an object");
  }
  let modelPolicy: AgentProfileDefinitionInput["modelPolicy"];
  if (value.modelPolicy.mode === "inherit") {
    exactKeys(value.modelPolicy, ["mode"], "inherit modelPolicy");
    modelPolicy = { mode: "inherit" };
  } else if (value.modelPolicy.mode === "exact") {
    exactKeys(value.modelPolicy, ["mode", "provider", "model", "effort"], "exact modelPolicy");
    if (typeof value.modelPolicy.provider !== "string" || !PROVIDERS.has(value.modelPolicy.provider as ProviderId)) {
      throw new AgentProfileContractError("agent_profile_model_invalid", "Exact modelPolicy requires a supported provider");
    }
    const model = byteString(value.modelPolicy.model, "modelPolicy.model", 256);
    const effort = value.modelPolicy.effort === undefined
      ? undefined
      : byteString(value.modelPolicy.effort, "modelPolicy.effort", 64);
    modelPolicy = {
      mode: "exact",
      provider: value.modelPolicy.provider as ProviderId,
      model,
      ...(effort ? { effort } : {}),
    };
  } else {
    throw new AgentProfileContractError("agent_profile_model_invalid", "modelPolicy.mode must be inherit or exact");
  }
  return {
    name: byteString(value.name, "name", AGENT_PROFILE_LIMITS.maxNameBytes),
    description: byteString(value.description, "description", AGENT_PROFILE_LIMITS.maxDescriptionBytes),
    instructions: byteString(value.instructions, "instructions", AGENT_PROFILE_LIMITS.maxInstructionBytes, true),
    modelPolicy,
    requiredExtensionIds: idList(
      value.requiredExtensionIds,
      "requiredExtensionIds",
      AGENT_PROFILE_LIMITS.maxRequiredExtensions,
      EXTENSION_ID_RE,
    ),
    requiredMcpServerIds: idList(
      value.requiredMcpServerIds,
      "requiredMcpServerIds",
      AGENT_PROFILE_LIMITS.maxRequiredMcpServers,
      MCP_ID_RE,
    ),
  };
}

function fatalUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AgentProfileContractError("plugin_agent_profile_utf8_invalid", "Agent profile must be valid UTF-8");
  }
}

function yamlMarkdown(text: string): { metadata: Record<string, unknown>; instructions: string } {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!/^---\s*(?:\r?\n|$)/.test(normalized)) {
    return { metadata: {}, instructions: normalized };
  }
  const lines = normalized.split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) throw new AgentProfileContractError("plugin_agent_profile_frontmatter_invalid", "Agent profile YAML frontmatter is unclosed");
  const document = parseDocument(lines.slice(1, end).join("\n"), {
    prettyErrors: false,
    uniqueKeys: true,
    merge: false,
  });
  if (document.errors.length > 0) {
    throw new AgentProfileContractError("plugin_agent_profile_frontmatter_invalid", "Agent profile YAML frontmatter is invalid");
  }
  let converted: unknown;
  try {
    converted = document.toJS({ maxAliasCount: 20, mapAsMap: false });
  } catch {
    throw new AgentProfileContractError("plugin_agent_profile_frontmatter_unsafe", "Agent profile YAML frontmatter is unsafe");
  }
  if (!isRecord(converted)) {
    throw new AgentProfileContractError("plugin_agent_profile_frontmatter_invalid", "Agent profile YAML frontmatter must be a mapping");
  }
  const instructions = lines.slice(end + 1).join("\n").replace(/^\n/, "");
  return { metadata: JSON.parse(JSON.stringify(converted)) as Record<string, unknown>, instructions };
}

function parseTomlString(raw: string): string | undefined {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) as string; } catch { return undefined; }
  }
  if (value.startsWith("'") && value.endsWith("'") && !value.slice(1, -1).includes("'")) return value.slice(1, -1);
  return undefined;
}

/** Strict bounded TOML subset used only for one profile object, never ambient config. */
function codexToml(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text, "utf8") > AGENT_PROFILE_LIMITS.maxInstructionBytes + 64 * 1024) {
    throw new AgentProfileContractError("plugin_agent_profile_limit", "Codex agent profile TOML exceeds its byte limit");
  }
  const result: Record<string, unknown> = {};
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      throw new AgentProfileContractError("plugin_agent_profile_toml_unsupported", "Codex agent profile TOML sections are unsupported in V1");
    }
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new AgentProfileContractError("plugin_agent_profile_toml_invalid", "Codex agent profile TOML contains unsupported syntax");
    const key = match[1]!;
    if (Object.hasOwn(result, key)) throw new AgentProfileContractError("plugin_agent_profile_toml_invalid", "Codex agent profile TOML contains a duplicate key");
    let rawValue = match[2]!;
    if (rawValue.startsWith('"""') || rawValue.startsWith("'''")) {
      const delimiter = rawValue.slice(0, 3);
      rawValue = rawValue.slice(3);
      const chunks: string[] = [];
      let closed = false;
      while (true) {
        const close = rawValue.indexOf(delimiter);
        if (close >= 0) {
          chunks.push(rawValue.slice(0, close));
          if (rawValue.slice(close + 3).trim()) {
            throw new AgentProfileContractError("plugin_agent_profile_toml_invalid", "Text after a multiline TOML value is unsupported");
          }
          closed = true;
          break;
        }
        chunks.push(rawValue);
        index += 1;
        if (index >= lines.length) break;
        rawValue = lines[index]!;
      }
      if (!closed) throw new AgentProfileContractError("plugin_agent_profile_toml_invalid", "Codex agent profile TOML has an unclosed multiline string");
      result[key] = chunks.join("\n");
      continue;
    }
    const parsed = parseTomlString(rawValue);
    if (parsed === undefined) {
      throw new AgentProfileContractError("plugin_agent_profile_toml_unsupported", "Codex agent profile TOML values must be strings in V1");
    }
    result[key] = parsed;
  }
  return result;
}

function pluginModelPolicy(
  format: PluginFormat,
  metadata: Record<string, unknown>,
  translated: string[],
  authorityFields: string[],
): AgentProfileDefinitionInput["modelPolicy"] {
  const raw = metadata.model ?? metadata.model_id;
  if (raw === undefined || raw === "inherit") return { mode: "inherit" };
  if (typeof raw !== "string") {
    authorityFields.push("model");
    return { mode: "inherit" };
  }
  if (format === "kimi") {
    authorityFields.push("model");
    return { mode: "inherit" };
  }
  let provider: ProviderId | undefined = format === "claude" ? "claude"
    : format === "codex" ? "codex" : undefined;
  let model = raw;
  if (format === "zcode") {
    const [qualifiedProvider, ...modelParts] = raw.split("/");
    if (!PROVIDERS.has(qualifiedProvider as ProviderId) || modelParts.length === 0) {
      authorityFields.push("model");
      return { mode: "inherit" };
    }
    provider = qualifiedProvider as ProviderId;
    model = modelParts.join("/");
  } else if (provider && raw.startsWith(`${provider}/`)) {
    model = raw.slice(provider.length + 1);
  }
  if (!provider || !model.trim()) {
    authorityFields.push("model");
    return { mode: "inherit" };
  }
  const effortRaw = metadata.effort ?? metadata.model_reasoning_effort;
  const effort = typeof effortRaw === "string" ? effortRaw : undefined;
  if (effortRaw !== undefined && typeof effortRaw !== "string") {
    authorityFields.push(metadata.effort !== undefined ? "effort" : "model_reasoning_effort");
  }
  translated.push("model");
  if (effort) translated.push("effort");
  return { mode: "exact", provider, model, ...(effort ? { effort } : {}) };
}

export function nativeProfileId(commandId: string): string {
  return `agent_${sha256(canonicalJson({ domain: "spaghedag.native-agent-profile/1", commandId }))}`;
}

export function materializeNativeAgentProfile(input: {
  profileId: string;
  definition: unknown;
  scope: AgentProfileScope;
  projectId?: string;
  commandId: string;
  at?: number;
}): AgentProfileRevisionRecord {
  if (!AGENT_PROFILE_ID_RE.test(input.profileId)) throw new AgentProfileContractError("agent_profile_id_invalid", "profileId is invalid");
  const definition = normalizeAgentProfileDefinition(input.definition);
  if (input.scope === "project" && !input.projectId) {
    throw new AgentProfileContractError("agent_profile_scope_invalid", "Project profiles require projectId");
  }
  if (input.scope === "user" && input.projectId !== undefined) {
    throw new AgentProfileContractError("agent_profile_scope_invalid", "User profiles cannot carry projectId");
  }
  const definitionDigest = sha256(canonicalJson(definition));
  const revisionId = `apr_${sha256(canonicalJson({
    domain: "spaghedag.agent-profile-revision/1",
    profileId: input.profileId,
    definitionDigest,
    parserVersion: "spaghedag.agent-profile/1",
  }))}`;
  return {
    profileId: input.profileId,
    revisionId,
    definitionDigest,
    parserVersion: "spaghedag.agent-profile/1",
    definition,
    source: {
      type: "native",
      scope: input.scope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    },
    translatedFields: ["name", "description", "instructions", "modelPolicy", "requiredExtensionIds", "requiredMcpServerIds"],
    untranslatedFields: [],
    diagnostics: [],
    availability: "available",
    createdByCommandId: input.commandId,
    createdAt: input.at ?? Date.now(),
  };
}

export function materializePluginAgentProfile(input: {
  pluginId: string;
  pluginRevisionId: string;
  format: PluginFormat;
  descriptor: PluginComponentDescriptor;
  bytes: Buffer;
  createdAt: number;
}): AgentProfileRevisionRecord {
  const text = fatalUtf8(input.bytes);
  const path = input.descriptor.displayPath;
  let raw: Record<string, unknown>;
  let instructions: string;
  if (input.format === "codex") {
    raw = codexToml(text);
    instructions = typeof raw.instructions === "string" ? raw.instructions
      : typeof raw.developer_instructions === "string" ? raw.developer_instructions : "";
  } else if (input.format === "spaghedag") {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new AgentProfileContractError("plugin_agent_profile_json_invalid", "Native plugin agent profile must be JSON"); }
    if (!isRecord(parsed)) throw new AgentProfileContractError("plugin_agent_profile_json_invalid", "Native plugin agent profile must be an object");
    raw = parsed;
    instructions = typeof raw.instructions === "string" ? raw.instructions : "";
  } else {
    const parsed = yamlMarkdown(text);
    raw = parsed.metadata;
    instructions = parsed.instructions;
  }

  if (input.format === "spaghedag") {
    const portableKeys = [
      "name", "description", "instructions", "modelPolicy", "requiredExtensionIds", "requiredMcpServerIds",
    ] as const;
    const unsupportedFields = Object.keys(raw).filter((key) => !portableKeys.includes(key as typeof portableKeys[number]));
    if (unsupportedFields.length > AGENT_PROFILE_LIMITS.maxUntranslatedFields) {
      throw new AgentProfileContractError("plugin_agent_profile_field_limit", "Agent profile has too many untranslated fields");
    }
    const portable = Object.fromEntries(portableKeys
      .filter((key) => Object.hasOwn(raw, key))
      .map((key) => [key, raw[key]]));
    const definition = normalizeAgentProfileDefinition(portable);
    const unavailable = unsupportedFields
      .filter((field) => !COSMETIC_FIELDS.has(portableFieldKey(field)))
      .sort();
    const cosmetic = unsupportedFields
      .filter((field) => COSMETIC_FIELDS.has(portableFieldKey(field)))
      .sort();
    const profileId = `agent_${sha256(canonicalJson({
      domain: "spaghedag.plugin-agent-profile/1",
      pluginId: input.pluginId,
      sourcePath: input.descriptor.displayPath,
    }))}`;
    const definitionDigest = sha256(canonicalJson(definition));
    const translatedFields = ["name", "description", "instructions", "modelPolicy", "requiredExtensionIds", "requiredMcpServerIds"];
    const untranslatedFields = [...unavailable, ...cosmetic].sort();
    const diagnostics: AgentProfileDiagnostic[] = [
      ...unavailable.map((field) => ({
        code: "plugin_agent_profile_authority_unsupported",
        severity: "error" as const,
        message: `Authority-bearing field ${field} is not portable in Agent Profile V1`,
        field,
      })),
      ...cosmetic.map((field) => ({
        code: "plugin_agent_profile_field_untranslated",
        severity: "warning" as const,
        message: `Field ${field} is retained as untranslated provenance only`,
        field,
      })),
    ];
    const revisionId = `apr_${sha256(canonicalJson({
      domain: "spaghedag.agent-profile-revision/1",
      profileId,
      definitionDigest,
      sourceSha256: input.descriptor.definitionSha256,
      translatedFields,
      untranslatedFields,
      availability: unavailable.length === 0 ? "available" : "unavailable",
      parserVersion: "spaghedag.agent-profile/1",
    }))}`;
    return {
      profileId,
      revisionId,
      definitionDigest,
      parserVersion: "spaghedag.agent-profile/1",
      definition,
      source: {
        type: "plugin",
        pluginId: input.pluginId,
        pluginRevisionId: input.pluginRevisionId,
        componentId: input.descriptor.componentId,
        format: input.format,
        displayPath: input.descriptor.displayPath,
      },
      translatedFields,
      untranslatedFields,
      diagnostics,
      availability: unavailable.length === 0 ? "available" : "unavailable",
      ...(unavailable.length > 0 ? { unavailableReason: "unsupported_authority_fields" } : {}),
      createdAt: input.createdAt,
    };
  }

  const fallbackName = path.split("/").at(-1)?.replace(/\.(?:md|toml|json)$/i, "") ?? "agent";
  const translated: string[] = [];
  const authorityFields: string[] = [];
  const cosmeticFields: string[] = [];
  const known = new Set([
    "name", "description", "instructions", "developerinstructions", "model", "modelid", "effort",
    "modelreasoningeffort", "requiredextensionids", "requiredmcpserverids",
  ]);
  for (const key of Object.keys(raw)) {
    const normalizedKey = portableFieldKey(key);
    if (known.has(normalizedKey)) continue;
    if (COSMETIC_FIELDS.has(normalizedKey)) cosmeticFields.push(key);
    else if (AUTHORITY_FIELDS.has(normalizedKey)) authorityFields.push(key);
    else authorityFields.push(key);
  }
  if (authorityFields.length + cosmeticFields.length > AGENT_PROFILE_LIMITS.maxUntranslatedFields) {
    throw new AgentProfileContractError("plugin_agent_profile_field_limit", "Agent profile has too many untranslated fields");
  }
  const modelPolicy = pluginModelPolicy(input.format, raw, translated, authorityFields);
  const candidate = {
    name: raw.name ?? fallbackName,
    description: raw.description ?? fallbackName,
    instructions,
    modelPolicy,
    requiredExtensionIds: raw.requiredExtensionIds ?? [],
    requiredMcpServerIds: raw.requiredMcpServerIds ?? [],
  };
  let definition: AgentProfileDefinitionInput;
  try {
    definition = normalizeAgentProfileDefinition(candidate);
  } catch (error) {
    if (!(error instanceof AgentProfileContractError)) throw error;
    definition = {
      name: byteString(fallbackName, "name", AGENT_PROFILE_LIMITS.maxNameBytes),
      description: "Unavailable imported agent profile",
      instructions: "Unavailable imported agent profile",
      modelPolicy: { mode: "inherit" },
      requiredExtensionIds: [],
      requiredMcpServerIds: [],
    };
    authorityFields.push("portable_definition");
  }
  for (const field of ["name", "description", "instructions"] as const) {
    if (raw[field] !== undefined || (field === "instructions" && instructions)) translated.push(field);
  }
  if (raw.requiredExtensionIds !== undefined) translated.push("requiredExtensionIds");
  if (raw.requiredMcpServerIds !== undefined) translated.push("requiredMcpServerIds");
  const unavailable = [...new Set(authorityFields)].sort();
  const cosmetic = [...new Set(cosmeticFields)].sort();
  const diagnostics: AgentProfileDiagnostic[] = [
    ...unavailable.map((field) => ({
      code: "plugin_agent_profile_authority_unsupported",
      severity: "error" as const,
      message: `Authority-bearing field ${field} is not portable in Agent Profile V1`,
      field,
    })),
    ...cosmetic.map((field) => ({
      code: "plugin_agent_profile_field_untranslated",
      severity: "warning" as const,
      message: `Field ${field} is retained as untranslated provenance only`,
      field,
    })),
  ].slice(0, AGENT_PROFILE_LIMITS.maxDiagnostics);
  const profileId = `agent_${sha256(canonicalJson({
    domain: "spaghedag.plugin-agent-profile/1",
    pluginId: input.pluginId,
    sourcePath: path,
  }))}`;
  const definitionDigest = sha256(canonicalJson(definition));
  const revisionId = `apr_${sha256(canonicalJson({
    domain: "spaghedag.agent-profile-revision/1",
    profileId,
    definitionDigest,
    sourceSha256: input.descriptor.definitionSha256,
    translatedFields: [...new Set(translated)].sort(),
    untranslatedFields: [...unavailable, ...cosmetic].sort(),
    availability: unavailable.length === 0 ? "available" : "unavailable",
    parserVersion: "spaghedag.agent-profile/1",
  }))}`;
  return {
    profileId,
    revisionId,
    definitionDigest,
    parserVersion: "spaghedag.agent-profile/1",
    definition,
    source: {
      type: "plugin",
      pluginId: input.pluginId,
      pluginRevisionId: input.pluginRevisionId,
      componentId: input.descriptor.componentId,
      format: input.format,
      displayPath: path,
    },
    translatedFields: [...new Set(translated)].sort(),
    untranslatedFields: [...unavailable, ...cosmetic].sort(),
    diagnostics,
    availability: unavailable.length === 0 ? "available" : "unavailable",
    ...(unavailable.length > 0 ? { unavailableReason: "unsupported_authority_fields" } : {}),
    createdAt: input.createdAt,
  };
}
