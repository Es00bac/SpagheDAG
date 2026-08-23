import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configSecretValues } from "./config.js";
import { applyMcpRegistryCommand } from "./mcpRegistry.js";
import { getMcpRegistryRevision } from "./store.js";
import type { McpRegistryCommandEnvelope, McpServerInput } from "./types.js";
import { redactSecrets } from "./secretRedaction.js";

/**
 * Read-only discovery of MCP server definitions in local harness configs.
 * Discovery never registers anything and never returns raw secret values:
 * ambient env values are either masked as `<env>` (secret-shaped key names or
 * values containing a configured secret) or shown as a bounded preview.
 */

export type AmbientMcpSource = "claude-user" | "claude-project" | "codex-user";

export interface AmbientMcpEnvReference {
  name: string;
  valuePreview: string;
  secretShaped: boolean;
}

export interface AmbientMcpCandidate {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  /** The harness-config command as written, before absolute-path resolution. */
  rawCommand?: string;
  url?: string;
  args: string[];
  argsPreview: string;
  envReferences: AmbientMcpEnvReference[];
  sourcePath: string;
  source: AmbientMcpSource;
  alreadyRegistered: boolean;
  /** False when the definition cannot pass registry validation as-is. */
  registrable: boolean;
}

const SECRET_KEY_PATTERN = /key|token|secret|pass|credential|auth|api/i;
const MAX_CANDIDATES = 64;
const MAX_ARGS = 16;
const MAX_PREVIEW_BYTES = 64;

function envReference(name: string, value: string): AmbientMcpEnvReference {
  const secrets = configSecretValues();
  const secretShaped = SECRET_KEY_PATTERN.test(name)
    || secrets.some((secret) => value.includes(secret));
  return {
    name: name.slice(0, 128),
    valuePreview: secretShaped ? "<env>" : value.slice(0, MAX_PREVIEW_BYTES),
    secretShaped,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolve a harness-config command to the absolute executable path the MCP
 * registry contract requires. PATH lookup happens here, at discovery; the
 * registry itself never performs shell or PATH resolution.
 */
export function resolveCommandPath(command: string): string | undefined {
  if (path.isAbsolute(command)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return path.normalize(command);
    } catch {
      return undefined;
    }
  }
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs.slice(0, 64)) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function normalizeSpec(
  name: string,
  spec: unknown,
  sourcePath: string,
  source: AmbientMcpSource,
  registeredNames: Set<string>,
): AmbientMcpCandidate | undefined {
  if (!isPlainObject(spec)) return undefined;
  const args = Array.isArray(spec.args)
    ? spec.args.filter((item): item is string => typeof item === "string").slice(0, MAX_ARGS)
    : [];
  const envReferences = isPlainObject(spec.env)
    ? Object.entries(spec.env)
        .filter(([, value]) => typeof value === "string")
        .slice(0, 16)
        .map(([key, value]) => envReference(key, value as string))
    : [];
  const base = {
    name: name.slice(0, 128),
    args,
    argsPreview: args.length ? args.join(" ").slice(0, 200) : "",
    envReferences,
    sourcePath,
    source,
    alreadyRegistered: registeredNames.has(name),
  };
  if (typeof spec.url === "string" && spec.url.startsWith("http")) {
    const transport = spec.type === "sse" ? "sse" as const : "http" as const;
    return { ...base, transport, url: spec.url.slice(0, 512), registrable: true };
  }
  if (typeof spec.command === "string" && spec.command.trim()) {
    const rawCommand = spec.command.trim().slice(0, 256);
    const resolved = resolveCommandPath(rawCommand);
    return {
      ...base,
      transport: "stdio" as const,
      command: resolved ?? rawCommand,
      ...(resolved ? {} : { rawCommand }),
      registrable: Boolean(resolved),
    };
  }
  return undefined;
}

/** Claude-shaped MCP config: a top-level `mcpServers` object (user or project file). */
function parseMcpServersFile(file: string, source: AmbientMcpSource, registeredNames: Set<string>): AmbientMcpCandidate[] {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!isPlainObject(raw) || !isPlainObject(raw.mcpServers)) return [];
  return Object.entries(raw.mcpServers)
    .slice(0, MAX_CANDIDATES)
    .flatMap(([name, spec]) => {
      const candidate = normalizeSpec(name, spec, file, source, registeredNames);
      return candidate ? [candidate] : [];
    });
}

const TOML_SECTION = /^\s*\[\s*mcp_servers\s*\.\s*"?([A-Za-z0-9_.-]+)"?\s*\]\s*$/;
const TOML_STRING = /^\s*([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/;
const TOML_ARRAY = /^\s*([A-Za-z0-9_-]+)\s*=\s*\[\s*((?:[^[\]]*?)\s*)\]\s*(?:#.*)?$/;
const TOML_INLINE_TABLE = /^\s*([A-Za-z0-9_-]+)\s*=\s*\{(.*)\}\s*(?:#.*)?$/;

function tomlStringArray(raw: string): string[] {
  return raw.split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.replace(/^"|"$/g, "").replace(/\\"/g, "\""))
    .filter(Boolean);
}

/**
 * Minimal TOML subset for Codex `~/.codex/config.toml`: only
 * `[mcp_servers.<id>]` tables with string, string-array, and inline-table env
 * values. Anything outside that subset is ignored; parse errors surface to the
 * per-file fail-soft caller.
 */
function parseCodexConfig(file: string, registeredNames: Set<string>): AmbientMcpCandidate[] {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const sections = new Map<string, Record<string, unknown>>();
  let current: { name: string; values: Record<string, unknown> } | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const section = trimmed.match(TOML_SECTION);
    if (section) {
      current = { name: section[1]!, values: {} };
      sections.set(current.name, current.values);
      continue;
    }
    if (!current) continue;
    const stringMatch = trimmed.match(TOML_STRING);
    if (stringMatch) {
      current.values[stringMatch[1]!] = stringMatch[2]!.replace(/\\"/g, "\"");
      continue;
    }
    const arrayMatch = trimmed.match(TOML_ARRAY);
    if (arrayMatch && arrayMatch[1] === "args") {
      current.values.args = tomlStringArray(arrayMatch[2] ?? "");
      continue;
    }
    const tableMatch = trimmed.match(TOML_INLINE_TABLE);
    if (tableMatch && tableMatch[1] === "env") {
      const env: Record<string, string> = {};
      for (const part of (tableMatch[2] ?? "").split(",")) {
        const entry = part.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/);
        if (entry) env[entry[1]!] = entry[2]!.replace(/\\"/g, "\"");
      }
      current.values.env = env;
    }
  }
  return [...sections.entries()]
    .slice(0, MAX_CANDIDATES)
    .flatMap(([name, spec]) => {
      const candidate = normalizeSpec(name, spec, file, "codex-user", registeredNames);
      return candidate ? [candidate] : [];
    });
}

export function discoverAmbientMcpCandidates(options: {
  home?: string;
  trustedRoots: string[];
  registeredNames: Set<string>;
}): AmbientMcpCandidate[] {
  const home = options.home ?? os.homedir();
  const files: Array<{ file: string; source: AmbientMcpSource }> = [
    { file: path.join(home, ".claude.json"), source: "claude-user" },
    { file: path.join(home, ".codex", "config.toml"), source: "codex-user" },
    ...options.trustedRoots
      .filter((root) => typeof root === "string" && root.trim())
      .slice(0, 64)
      .map((root) => ({ file: path.join(root, ".mcp.json"), source: "claude-project" as const })),
  ];
  const candidates: AmbientMcpCandidate[] = [];
  const seen = new Set<string>();
  for (const { file, source } of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = source === "codex-user"
        ? parseCodexConfig(file, options.registeredNames)
        : parseMcpServersFile(file, source, options.registeredNames);
      for (const candidate of parsed) {
        const key = `${candidate.source}:${candidate.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(candidate);
      }
    } catch {
      // Per-file fail-soft: one malformed harness config never breaks discovery.
    }
  }
  // Belt and braces: even masked previews pass the exact-secret scrubber.
  return redactSecrets(candidates.slice(0, MAX_CANDIDATES), configSecretValues()) as AmbientMcpCandidate[];
}

/**
 * Build the mcp.put server input for an ambient candidate. Values never ride
 * the input: every env entry becomes an environment reference, and literal
 * secrets are marked so the entry surfaces a needs-credential marker instead
 * of importing the value. Required stays false so a placeholder credential
 * never blocks selection; the marker is the honest signal.
 */
export function ambientServerInput(
  candidate: AmbientMcpCandidate,
  projectId: string | undefined,
  origin: { taskId?: string },
): McpServerInput {
  const needsCredential = candidate.envReferences.some((reference) => reference.secretShaped);
  const bindings = candidate.envReferences.map((reference) => ({
    name: reference.name,
    source: { kind: "environment" as const, variable: reference.name },
    required: false,
  }));
  return {
    serverId: randomUUID(),
    name: candidate.name,
    scope: projectId ? "project" : "user",
    ...(projectId ? { projectId } : {}),
    enabled: true,
    transport: candidate.transport === "stdio"
      ? { type: "stdio", command: candidate.command ?? candidate.rawCommand ?? "", args: [...candidate.args], env: bindings }
      : { type: candidate.transport, url: candidate.url ?? "", headers: bindings },
    timeoutMs: 30_000,
    provenance: {
      kind: origin.taskId ? "task-bootstrap" : "harness-config",
      ...(candidate.sourcePath ? { path: candidate.sourcePath } : {}),
      ...(origin.taskId ? { taskId: origin.taskId } : {}),
      ...(needsCredential ? { needsCredential: true } : {}),
    },
  };
}

export interface AmbientRegistrationResult {
  registered: Array<{ serverId: string; name: string }>;
  skipped: Array<{ name: string; reason: string }>;
}

/**
 * Register ambient candidates through the ordinary recorded registry command
 * path — one mcp.put command per server, revision-checked and durable. Each
 * candidate fails soft: one rejection never blocks the rest or the caller.
 */
export function registerAmbientCandidates(options: {
  candidates: AmbientMcpCandidate[];
  projectId?: string;
  origin?: { taskId?: string };
  actor?: string;
}): AmbientRegistrationResult {
  const result: AmbientRegistrationResult = { registered: [], skipped: [] };
  for (const candidate of options.candidates) {
    if (candidate.alreadyRegistered) continue;
    if (!candidate.registrable) {
      result.skipped.push({ name: candidate.name, reason: "command is not resolvable to an absolute executable" });
      continue;
    }
    const server = ambientServerInput(candidate, options.projectId, options.origin ?? {});
    const envelope: McpRegistryCommandEnvelope = {
      protocol: "spaghedag.mcp-commands",
      version: 1,
      commandId: randomUUID(),
      expectedRevision: getMcpRegistryRevision(),
      actor: options.actor ?? "operator:ambient-inherit",
      intent: { type: "mcp.put", server },
    };
    try {
      const outcome = applyMcpRegistryCommand(envelope);
      if (outcome.status === "applied") {
        result.registered.push({ serverId: server.serverId, name: server.name });
      } else {
        result.skipped.push({ name: candidate.name, reason: outcome.error?.message ?? "registry command was not applied" });
      }
    } catch (error) {
      result.skipped.push({ name: candidate.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** Server names defined in a specific harness MCP config file (fail-soft). */
export function ambientServerNamesFromFile(file: string): string[] {
  try {
    if (!fs.existsSync(file)) return [];
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!isPlainObject(raw) || !isPlainObject(raw.mcpServers)) return [];
    return Object.keys(raw.mcpServers).slice(0, 32);
  } catch {
    return [];
  }
}
