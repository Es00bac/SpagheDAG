import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  PluginBundleFileManifest,
  PluginCatalog,
  PluginCatalogEntry,
  PluginComponentDescriptor,
  PluginDiagnostic,
  PluginFormat,
  PluginHookDefinition,
  PluginHookExecutor,
  PluginHookTrustBinding,
  PluginHookTrustView,
  PluginInspection,
  PluginInspectionRequest,
  PluginLifecycleEvent,
  PluginManifestSummary,
  PluginRegistryCapabilities,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandResult,
  PluginRevisionRecord,
  FrozenTaskPluginCatalog,
  LegacyTaskPluginCatalog,
  McpServerEntry,
  PluginRevisionMaterialization,
  PluginMaterializedAgentProfileDefinition,
  PluginRevisionResource,
  PluginDetailResource,
  PluginSelection,
  RunRecord,
  TaskPluginCapabilities,
  TaskHookCapabilities,
  HookCoverageEvidence,
  TaskHookExecutorBinding,
  TaskHookLimits,
  TaskHookPlan,
  TaskHookPlanEntry,
  WsEvent,
} from "./types.js";
import { materializePluginAgentProfile } from "./agentProfileParser.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import {
  ExtensionContractError,
  materializeCapturedPluginExtensions,
  readExtensionBlob,
  writeExtensionBlob,
} from "./extensions.js";
import {
  McpContractError,
  normalizePluginMcpDefinition,
  pluginMcpEntry,
} from "./mcpRegistry.js";
import {
  executePluginRegistryCommand,
  getCommandIdDomains,
  getPluginInstallation,
  getPluginInspection,
  getPluginRegistryCommand,
  getPluginRegistryRevision,
  getPluginRevision,
  getProject,
  listPluginHookTrustBindings,
  listPluginInstallations,
  listPluginRevisions,
  savePluginInspection,
} from "./store.js";

export const PLUGIN_LIMITS = Object.freeze({
  maxRegistryPlugins: 128,
  maxSelectedPlugins: 32,
  maxFiles: 1_000,
  maxDirectories: 512,
  maxDepth: 20,
  maxFileBytes: 1024 * 1024,
  maxBundleBytes: 10 * 1024 * 1024,
  maxManifestBytes: 256 * 1024,
  maxDiagnostics: 256,
  maxComponents: 512,
  maxHooks: 128,
  maxTrustBindingsPerCommand: 128,
  inspectionTtlMs: 15 * 60 * 1_000,
});

export const PLUGIN_CAPABILITIES: PluginRegistryCapabilities = Object.freeze({
  inspection: "local_directory_only",
  componentValidation: "install_time_extension_mcp",
  componentIntegrity: "task_admission_digest_reverified",
  taskSelection: "frozen_at_task_admission",
  componentMaterialization: "extensions_mcp_agent_profiles",
  hookExecution: "trusted_task_frozen_v1",
  agentProfileExecution: "graph_mounted_model_review_v1",
  remoteInspection: false,
});

export const TASK_PLUGIN_CAPABILITIES: TaskPluginCapabilities = Object.freeze({
  extensionMaterialization: "frozen_catalog",
  mcpMaterialization: "frozen_catalog",
  hookExecution: process.platform === "win32" ? "unsupported" : "trusted_portable_v1",
  hookCoverage: "per_activation_path",
  hookCrashRecovery: "no_replay_after_dispatch",
  automationHookExecution: "disabled_for_unattended",
  agentProfileExecution: "graph_mounted_model_review_v1",
  hotReload: false,
});

export const TASK_HOOK_LIMITS: TaskHookLimits = Object.freeze({
  maxEntries: 128,
  maxActivationsPerTurn: 512,
  maxConcurrentRuns: 8,
  maxInputBytes: 256 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxContextBytes: 128 * 1024,
  maxStopContinuationsPerActivation: 1,
  maxListItems: 100,
});

export const TASK_HOOK_CAPABILITIES: TaskHookCapabilities = Object.freeze({
  execution: process.platform === "win32" ? "unsupported" : "trusted_portable_v1",
  coverage: "per_activation_path",
  crashRecovery: "no_replay_after_dispatch",
  automation: "disabled_for_unattended",
  agentProfiles: "unsupported",
  hotReload: false,
  requiredObservationHooks: "invalid",
  operatorResolution: "task_stop_only",
});

const OBSERVATION_ONLY_HOOK_EVENTS = new Set<PluginLifecycleEvent>([
  "SessionEnd",
  "PostToolUseFailure",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
]);

export const TASK_HOOK_COVERAGE: readonly HookCoverageEvidence[] = Object.freeze([
  { path: "provider_session", coverage: "host_exact", controls: ["observe", "add_context"], contextDelivery: "current_prompt", reason: "Host-owned ACP session lifecycle; SessionEnd is observation-only" },
  { path: "provider_prompt", coverage: "host_exact", controls: ["observe", "add_context", "deny"], contextDelivery: "current_prompt", reason: "Host-owned task-start, queue, hook-continuation, and same-turn steer prompt boundary" },
  { path: "provider_stop", coverage: "host_exact", controls: ["observe", "continue"], contextDelivery: "continuation_prompt", reason: "Host-owned provider dispatch stop boundary with one durable continuation cap" },
  { path: "host_fs_read", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client filesystem read is host-mediated before the operation" },
  { path: "host_fs_write", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client filesystem write is host-mediated before the operation" },
  { path: "host_terminal_create", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client terminal creation is host-mediated before spawn" },
  { path: "host_terminal_output", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client terminal output read is host-mediated" },
  { path: "host_terminal_wait", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client terminal wait is host-mediated" },
  { path: "host_terminal_kill", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client terminal kill is host-mediated before the operation" },
  { path: "host_terminal_release", coverage: "host_exact", controls: ["observe", "add_context", "deny", "replace_input"], contextDelivery: "next_prompt", reason: "ACP client terminal release is host-mediated before the operation" },
  { path: "provider_permission_request", coverage: "host_exact", controls: ["observe", "deny", "allow"], contextDelivery: "none", reason: "Direct ACP permission request is host-mediated before resolution" },
  { path: "host_permission_request", coverage: "host_exact", controls: ["observe", "deny", "allow"], contextDelivery: "none", reason: "Synthesized write and execute approval is host-mediated before resolution" },
  { path: "managed_mcp", coverage: "unsupported", controls: [], contextDelivery: "none", reason: "ACP telemetry does not prove a stable configured-MCP call identity, so V1 does not infer this boundary" },
  { path: "provider_native_tool", coverage: "observed_only", controls: ["observe"], contextDelivery: "evidence_only", reason: "Provider-native tool calls are observed only after provider telemetry" },
  { path: "host_compaction", coverage: "unsupported", controls: [], contextDelivery: "none", reason: "Compaction command application and post-commit recovery do not yet share one exact hook journal boundary; V1 never dispatches these hooks" },
  { path: "host_subagent", coverage: "host_exact", controls: ["observe"], contextDelivery: "none", reason: "Host-owned subagent lifecycle is observable but not controllable" },
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REVISION_ID_RE = /^plugrev_[0-9a-f]{64}$/;
const HOOK_ID_RE = /^hook_[0-9a-f]{64}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const PLUGIN_EVENTS = new Set<PluginLifecycleEvent>([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "Stop",
  "SessionEnd",
  "PostToolUseFailure",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
]);

const MANIFESTS: ReadonlyArray<{ path: string; format: PluginFormat }> = [
  { path: ".spaghedag-plugin/plugin.json", format: "spaghedag" },
  { path: ".codex-plugin/plugin.json", format: "codex" },
  { path: ".claude-plugin/plugin.json", format: "claude" },
  { path: ".kimi-plugin/plugin.json", format: "kimi" },
  { path: ".zcode-plugin/plugin.json", format: "zcode" },
];

interface CapturedBundle {
  root: string;
  sourceDisplayPath: string;
  files: PluginBundleFileManifest[];
  bytesByPath: Map<string, Buffer>;
  bundleSha256: string;
}

interface InspectionOptions {
  now?: number;
  env?: NodeJS.ProcessEnv;
}

export class PluginContractError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
    this.name = "PluginContractError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra) throw new PluginContractError("plugin_invalid_shape", `${label} contains unsupported field ${extra}`);
}

function safeText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "�");
}

function pathNeutralText(value: string): boolean {
  return !/(?:^|[\s"'`=:(>])\/[A-Za-z0-9._-]/.test(value)
    && !/(?:^|[\s"'`=:(>])[A-Za-z]:[\\/]/.test(value)
    && !/file:\/\//i.test(value);
}

function cleanText(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PluginContractError("plugin_invalid_value", `${label} must be a non-empty string`);
  }
  const text = value.trim();
  if (Buffer.byteLength(text, "utf8") > maxBytes || UNSAFE_CONTROL_RE.test(text)) {
    throw new PluginContractError("plugin_invalid_value", `${label} exceeds its safe text bounds`);
  }
  return text;
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === ""
    || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function portablePath(value: string): string {
  return value.split(path.sep).join("/");
}

function mediaType(relative: string): string {
  const extension = path.extname(relative).toLowerCase();
  return ({
    ".json": "application/json",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".ts": "text/typescript",
    ".sh": "text/x-shellscript",
  } as Record<string, string>)[extension] ?? "application/octet-stream";
}

function decodeUtf8(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function containsPlaintextSecret(relative: string, bytes: Buffer): boolean {
  const base = path.posix.basename(relative).toLowerCase();
  if (base === ".env" || base.startsWith(".env.") || /\.(?:pem|key|p12|pfx)$/.test(base)) return true;
  const text = decodeUtf8(bytes);
  if (!text) return false;
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) return true;
  return /(?:^|[,{\s])["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|credential)["']?\s*[:=]\s*["']?(?!\$\{|\$[A-Za-z_]|env(?:ironment)?\b)[A-Za-z0-9+/_=-]{8,}/im.test(text)
    || /(?:--?(?:api[_-]?key|token|secret|password|credential)|[?&](?:api[_-]?key|token|secret|password|credential))[=:]["']?(?!\$\{|\$[A-Za-z_])[A-Za-z0-9+/_=-]{8,}/i.test(text)
    || /authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+[A-Za-z0-9+/_=.-]{8,}/i.test(text)
    || /https?:\/\/[^\s/:@]+:[^\s/@]{4,}@/i.test(text);
}

function descriptorRoot(): string {
  for (const candidate of ["/proc/self/fd", "/dev/fd"]) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Try the next descriptor projection.
    }
  }
  throw new PluginContractError(
    "plugin_secure_capture_unavailable",
    "Descriptor-backed plugin capture is unavailable on this host",
    500,
  );
}

function captureFile(
  absolute: string,
  containment: string,
  maxBytes: number,
  fdRoot: string,
  expected: fs.Stats,
): Buffer {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const before = fs.fstatSync(descriptor);
    if (!before.isFile()) throw new PluginContractError("plugin_special_file", "Plugin bundles may contain regular files only");
    if (expected.nlink !== 1 || before.nlink !== 1) {
      throw new PluginContractError("plugin_hardlink_rejected", "Plugin bundles may not contain hardlinked files");
    }
    if (before.dev !== expected.dev
      || before.ino !== expected.ino
      || before.nlink !== expected.nlink
      || before.size !== expected.size
      || before.mtimeMs !== expected.mtimeMs
      || before.ctimeMs !== expected.ctimeMs) {
      throw new PluginContractError("plugin_source_changed", "Plugin file identity changed before descriptor capture", 409);
    }
    if (before.size > maxBytes) {
      throw new PluginContractError("plugin_file_limit", `A plugin file exceeds the ${maxBytes}-byte limit`);
    }
    const projected = fs.realpathSync(path.join(fdRoot, String(descriptor)));
    if (!within(containment, projected)) {
      throw new PluginContractError("plugin_path_escape", "A plugin file escaped its inspected root");
    }
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor);
    if (before.dev !== after.dev
      || before.ino !== after.ino
      || before.nlink !== after.nlink
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs
      || bytes.byteLength !== before.size) {
      throw new PluginContractError("plugin_source_changed", "Plugin source changed during descriptor capture", 409);
    }
    return bytes;
  } catch (error) {
    if (error instanceof PluginContractError) throw error;
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "UNREADABLE";
    throw new PluginContractError("plugin_source_unreadable", `Plugin source could not be captured (${code})`);
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); }
      catch {
        throw new PluginContractError("plugin_descriptor_close_failed", "Plugin capture descriptor could not be closed", 500);
      }
    }
  }
}

function sourceRoot(request: PluginInspectionRequest): {
  root: string;
  displayPath: string;
  device: number;
  inode: number;
  mtimeMs: number;
  ctimeMs: number;
} {
  if (!path.isAbsolute(request.source.path)) {
    throw new PluginContractError("plugin_source_not_absolute", "Plugin source path must be absolute");
  }
  let root: string;
  let rootState: fs.Stats;
  try {
    const requestedState = fs.lstatSync(request.source.path);
    if (requestedState.isSymbolicLink() || !requestedState.isDirectory()) {
      throw new PluginContractError("plugin_source_invalid", "Plugin source must be a non-symlink directory");
    }
    root = fs.realpathSync(request.source.path);
    rootState = fs.statSync(root);
    if (!rootState.isDirectory()
      || rootState.dev !== requestedState.dev
      || rootState.ino !== requestedState.ino
      || rootState.mtimeMs !== requestedState.mtimeMs
      || rootState.ctimeMs !== requestedState.ctimeMs) {
      throw new PluginContractError(
        "plugin_source_changed",
        "Plugin source directory identity changed before descriptor capture",
        409,
      );
    }
  } catch (error) {
    if (error instanceof PluginContractError) throw error;
    throw new PluginContractError("plugin_source_unavailable", "Plugin source directory is unavailable");
  }
  if (request.scope === "project") {
    const project = getProject(request.projectId!);
    if (!project || project.archived || project.trust !== "trusted") {
      throw new PluginContractError(
        "plugin_project_untrusted",
        "Project-scoped plugin inspection requires an active trusted project",
        403,
      );
    }
    let projectRoot: string;
    try { projectRoot = fs.realpathSync(project.root); }
    catch { throw new PluginContractError("plugin_project_unavailable", "The trusted project root is unavailable", 409); }
    if (!within(projectRoot, root)) {
      throw new PluginContractError(
        "plugin_project_escape",
        "Project-scoped plugin source must be contained by the exact trusted project root",
        403,
      );
    }
    const relative = portablePath(path.relative(projectRoot, root));
    return {
      root,
      displayPath: `project:${relative || "."}`,
      device: rootState.dev,
      inode: rootState.ino,
      mtimeMs: rootState.mtimeMs,
      ctimeMs: rootState.ctimeMs,
    };
  }
  return {
    root,
    displayPath: `user:${safeText(path.basename(root) || "plugin")}`,
    device: rootState.dev,
    inode: rootState.ino,
    mtimeMs: rootState.mtimeMs,
    ctimeMs: rootState.ctimeMs,
  };
}

function captureBundle(request: PluginInspectionRequest, env: NodeJS.ProcessEnv): CapturedBundle {
  const located = sourceRoot(request);
  const fdRoot = descriptorRoot();
  const files: PluginBundleFileManifest[] = [];
  const bytesByPath = new Map<string, Buffer>();
  const queue: Array<{
    absolute: string;
    relative: string;
    depth: number;
    device: number;
    inode: number;
    mtimeMs: number;
    ctimeMs: number;
  }> = [{
    absolute: located.root,
    relative: "",
    depth: 0,
    device: located.device,
    inode: located.inode,
    mtimeMs: located.mtimeMs,
    ctimeMs: located.ctimeMs,
  }];
  const visitedDirectories: Array<{
    absolute: string;
    device: number;
    inode: number;
    mtimeMs: number;
    ctimeMs: number;
  }> = [];
  let directories = 0;
  let totalBytes = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    directories += 1;
    if (directories > PLUGIN_LIMITS.maxDirectories) {
      throw new PluginContractError("plugin_directory_limit", "Plugin bundle contains too many directories");
    }
    if (current.depth > PLUGIN_LIMITS.maxDepth) {
      throw new PluginContractError("plugin_depth_limit", "Plugin bundle exceeds its directory depth limit");
    }
    let actual: string;
    let directoryState: fs.Stats;
    try {
      actual = fs.realpathSync(current.absolute);
      directoryState = fs.statSync(actual);
    }
    catch { throw new PluginContractError("plugin_source_changed", "Plugin directory changed during inspection", 409); }
    if (!within(located.root, actual)) throw new PluginContractError("plugin_path_escape", "Plugin directory escaped its root");
    if (!directoryState.isDirectory()
      || directoryState.dev !== current.device
      || directoryState.ino !== current.inode
      || directoryState.mtimeMs !== current.mtimeMs
      || directoryState.ctimeMs !== current.ctimeMs) {
      throw new PluginContractError("plugin_source_changed", "Plugin directory identity changed during inspection", 409);
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(actual, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
    } catch {
      throw new PluginContractError("plugin_source_unreadable", "Plugin directory could not be enumerated");
    }
    visitedDirectories.push({
      absolute: current.absolute,
      device: current.device,
      inode: current.inode,
      mtimeMs: current.mtimeMs,
      ctimeMs: current.ctimeMs,
    });
    for (const entry of entries) {
      if (UNSAFE_CONTROL_RE.test(entry.name) || entry.name === "." || entry.name === "..") {
        throw new PluginContractError("plugin_path_invalid", "Plugin bundle contains an unsafe path segment");
      }
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      if (Buffer.byteLength(relative, "utf8") > 1_024) {
        throw new PluginContractError("plugin_path_limit", "Plugin bundle contains an overlong path");
      }
      const absolute = path.join(actual, entry.name);
      let state: fs.Stats;
      try { state = fs.lstatSync(absolute); }
      catch { throw new PluginContractError("plugin_source_changed", "Plugin entry changed during inspection", 409); }
      if (state.isSymbolicLink()) throw new PluginContractError("plugin_symlink_rejected", "Plugin bundles may not contain symlinks");
      if (state.isDirectory()) {
        queue.push({
          absolute,
          relative,
          depth: current.depth + 1,
          device: state.dev,
          inode: state.ino,
          mtimeMs: state.mtimeMs,
          ctimeMs: state.ctimeMs,
        });
        continue;
      }
      if (!state.isFile()) throw new PluginContractError("plugin_special_file", "Plugin bundles may contain regular files only");
      if (files.length >= PLUGIN_LIMITS.maxFiles) {
        throw new PluginContractError("plugin_file_count_limit", "Plugin bundle contains too many files");
      }
      const bytes = captureFile(absolute, located.root, PLUGIN_LIMITS.maxFileBytes, fdRoot, state);
      totalBytes += bytes.byteLength;
      if (totalBytes > PLUGIN_LIMITS.maxBundleBytes) {
        throw new PluginContractError("plugin_bundle_limit", "Plugin bundle exceeds its total byte limit");
      }
      if (containsPlaintextSecret(relative, bytes)) {
        throw new PluginContractError(
          "plugin_plaintext_secret_rejected",
          `Plugin bundle contains a plaintext credential in ${safeText(relative)}`,
        );
      }
      const contentHash = writeExtensionBlob(bytes, env);
      files.push({
        path: relative,
        sha256: contentHash,
        bytes: bytes.byteLength,
        executable: (state.mode & 0o111) !== 0,
        mediaType: mediaType(relative),
      });
      bytesByPath.set(relative, bytes);
    }
  }
  try {
    for (const visited of visitedDirectories) {
      const finalDirectory = fs.statSync(visited.absolute);
      if (!finalDirectory.isDirectory()
        || finalDirectory.dev !== visited.device
        || finalDirectory.ino !== visited.inode
        || finalDirectory.mtimeMs !== visited.mtimeMs
        || finalDirectory.ctimeMs !== visited.ctimeMs) {
        throw new PluginContractError("plugin_source_changed", "Plugin directory identity changed during inspection", 409);
      }
    }
  } catch (error) {
    if (error instanceof PluginContractError) throw error;
    throw new PluginContractError("plugin_source_changed", "Plugin bundle root changed during inspection", 409);
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    root: located.root,
    sourceDisplayPath: located.displayPath,
    files,
    bytesByPath,
    bundleSha256: sha256(canonicalJson(files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
      executable: file.executable,
    })))),
  };
}

function parseJsonFile(bytes: Buffer, label: string, limit = PLUGIN_LIMITS.maxManifestBytes): Record<string, unknown> {
  if (bytes.byteLength > limit) throw new PluginContractError("plugin_manifest_limit", `${label} exceeds its byte limit`);
  const text = decodeUtf8(bytes);
  if (text === undefined) throw new PluginContractError("plugin_json_invalid", `${label} must be UTF-8 JSON`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new PluginContractError("plugin_json_invalid", `${label} contains invalid JSON`); }
  if (!isRecord(parsed)) throw new PluginContractError("plugin_json_invalid", `${label} must contain a JSON object`);
  return parsed;
}

function manifestFor(bundle: CapturedBundle): {
  format: PluginFormat;
  manifestPath: string;
  raw: Record<string, unknown>;
  summary: PluginManifestSummary;
} {
  const found = MANIFESTS.filter((candidate) => bundle.bytesByPath.has(candidate.path));
  if (found.length === 0) {
    throw new PluginContractError(
      "plugin_manifest_missing",
      "Plugin bundle must contain exactly one supported .*-plugin/plugin.json manifest",
    );
  }
  if (found.length > 1) {
    throw new PluginContractError("plugin_manifest_ambiguous", "Plugin bundle contains multiple vendor manifests");
  }
  const marker = found[0]!;
  const raw = parseJsonFile(bundle.bytesByPath.get(marker.path)!, marker.path);
  const name = cleanText(raw.name, "plugin manifest name", 128);
  const version = raw.version === undefined ? undefined : cleanText(raw.version, "plugin manifest version", 128);
  const description = raw.description === undefined
    ? undefined
    : cleanText(raw.description, "plugin manifest description", 4_096);
  if (![name, version, description].filter((item): item is string => Boolean(item)).every(pathNeutralText)) {
    throw new PluginContractError("plugin_manifest_host_path", "Plugin manifest public metadata must not contain host paths");
  }
  return {
    format: marker.format,
    manifestPath: marker.path,
    raw,
    summary: { name, ...(version ? { version } : {}), ...(description ? { description } : {}) },
  };
}

function diagnostic(
  code: string,
  severity: PluginDiagnostic["severity"],
  message: string,
  detail: Partial<Pick<PluginDiagnostic, "displayPath" | "componentId">> = {},
): PluginDiagnostic {
  return { code, severity, message: safeText(message), ...detail };
}

function pushDiagnostic(target: PluginDiagnostic[], value: PluginDiagnostic): void {
  if (target.length < PLUGIN_LIMITS.maxDiagnostics) target.push(value);
}

function uuidFromDigest(digest: string): string {
  const chars = digest.slice(0, 32).split("");
  chars[12] = "5";
  chars[16] = (["8", "9", "a", "b"] as const)[Number.parseInt(chars[16]!, 16) & 3]!;
  const value = chars.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function componentId(kind: PluginComponentDescriptor["kind"], identity: unknown): string {
  const digest = sha256(canonicalJson(identity));
  if (kind === "skill" || kind === "command") return `ext_${digest}`;
  if (kind === "mcp") return uuidFromDigest(digest);
  if (kind === "hook") return `hook_${digest}`;
  return `agent_${digest}`;
}

function boundedString(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  return Buffer.byteLength(text, "utf8") <= maxBytes && !UNSAFE_CONTROL_RE.test(text) ? text : undefined;
}

const RESERVED_HOOK_ENV = new Set([
  "PATH", "SHELL", "ENV", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP",
  "CDPATH", "IFS", "PERL5OPT", "RUBYOPT", "HOME", "TMPDIR", "LANG", "LC_ALL", "PWD", "OLDPWD",
  "SPAGHEDAG_PLUGIN_ROOT", "SPAGHEDAG_PLUGIN_DATA", "CLAUDE_PLUGIN_ROOT", "CODEX_PLUGIN_ROOT",
  "KIMI_PLUGIN_ROOT", "ZCODE_PLUGIN_ROOT",
]);

function environmentReferences(value: unknown): { refs: string[]; reason?: string } {
  if (value === undefined) return { refs: [] };
  if (!Array.isArray(value) || value.length > 64) {
    return { refs: [], reason: "Hook environmentReferences must be an array of at most 64 names" };
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !ENV_RE.test(item)) {
      return { refs: [], reason: "Hook environmentReferences contains an invalid environment name" };
    }
    if (RESERVED_HOOK_ENV.has(item) || item.startsWith("LD_") || item.startsWith("DYLD_")
      || item.startsWith("NODE_") || item.startsWith("PYTHON") || item.startsWith("PERL") || item.startsWith("RUBY")) {
      return { refs: [], reason: "Hook environmentReferences contains a reserved runtime or loader name" };
    }
    if (seen.has(item)) {
      return { refs: [], reason: "Hook environmentReferences must not contain duplicate names" };
    }
    seen.add(item);
    refs.push(item);
  }
  return { refs: refs.sort() };
}

function pathNeutralExecutorText(value: string): boolean {
  return pathNeutralText(value);
}

function hookExecutor(value: Record<string, unknown>): { executor: PluginHookExecutor; valid: boolean } {
  const explicit = isRecord(value.executor) ? value.executor : undefined;
  if (explicit?.type === "argv") {
    const executable = boundedString(explicit.executable, 4_096);
    const argv = Array.isArray(explicit.argv)
      ? explicit.argv.filter((item): item is string => typeof item === "string" && Buffer.byteLength(item) <= 4_096 && !UNSAFE_CONTROL_RE.test(item))
      : [];
    if (executable
      && pathNeutralExecutorText(executable)
      && Array.isArray(explicit.argv)
      && argv.length === explicit.argv.length
      && argv.length <= 64
      && argv.every(pathNeutralExecutorText)) {
      return { executor: { type: "argv", executable, argv }, valid: true };
    }
  }
  const command = boundedString(explicit?.type === "shell" ? explicit.command : value.command, 8_192);
  if (command && pathNeutralExecutorText(command)) {
    return { executor: { type: "shell", command, explicitShellTrustRequired: true }, valid: true };
  }
  return {
    executor: { type: "unsupported", reason: "hook executor is not a bounded argv or explicit shell command" },
    valid: false,
  };
}

function normalizedHook(
  raw: Record<string, unknown>,
  eventValue: unknown,
  matcherValue: unknown,
  displayPath: string,
  ordinal: number,
  bundleSha256: string,
): PluginHookDefinition {
  const sourceEvent = boundedString(eventValue, 128) ?? "Unsupported";
  const event: PluginLifecycleEvent | "Unsupported" = PLUGIN_EVENTS.has(sourceEvent as PluginLifecycleEvent)
    ? sourceEvent as PluginLifecycleEvent
    : "Unsupported";
  const matcher = matcherValue === undefined ? undefined : boundedString(matcherValue, 2_048);
  const executorResult = hookExecutor(raw);
  const envResult = environmentReferences(raw.environmentReferences);
  const timeoutMs = Number.isSafeInteger(raw.timeoutMs) && Number(raw.timeoutMs) >= 100 && Number(raw.timeoutMs) <= 120_000
    ? Number(raw.timeoutMs)
    : 10_000;
  const maxOutputBytes = Number.isSafeInteger(raw.maxOutputBytes) && Number(raw.maxOutputBytes) >= 1_024 && Number(raw.maxOutputBytes) <= 1024 * 1024
    ? Number(raw.maxOutputBytes)
    : 64 * 1024;
  const maxContextBytes = Number.isSafeInteger(raw.maxContextBytes) && Number(raw.maxContextBytes) >= 0 && Number(raw.maxContextBytes) <= 128 * 1024
    ? Number(raw.maxContextBytes)
    : 16 * 1024;
  const required = raw.required === true;
  const diagnostics: PluginDiagnostic[] = [];
  if (event === "Unsupported") {
    diagnostics.push(diagnostic("plugin_hook_event_unsupported", "error", "Hook event is outside the portable V1 lifecycle", { displayPath }));
  }
  if (!executorResult.valid) {
    diagnostics.push(diagnostic("plugin_hook_executor_unsupported", "error", executorResult.executor.type === "unsupported" ? executorResult.executor.reason : "Unsupported hook executor", { displayPath }));
  }
  if (matcherValue !== undefined && matcher === undefined) {
    diagnostics.push(diagnostic("plugin_hook_matcher_invalid", "error", "Hook matcher exceeds its safe text bounds", { displayPath }));
  }
  if (envResult.reason) {
    diagnostics.push(diagnostic("plugin_hook_environment_invalid", "error", envResult.reason, { displayPath }));
  }
  if (required && event !== "Unsupported" && OBSERVATION_ONLY_HOOK_EVENTS.has(event)) {
    diagnostics.push(diagnostic(
      "plugin_hook_required_observation_invalid",
      "error",
      "Observation-only lifecycle hooks cannot be required",
      { displayPath },
    ));
  }
  const normalized = {
    event,
    sourceEvent,
    ...(matcher ? { matcher } : {}),
    executor: executorResult.executor,
    environmentReferences: envResult.refs,
    timeoutMs,
    maxOutputBytes,
    maxContextBytes,
    required,
  };
  const definitionDigest = sha256(canonicalJson(normalized));
  return {
    hookId: `hook_${sha256(canonicalJson({ bundleSha256, displayPath, ordinal, definitionDigest }))}`,
    ...normalized,
    definitionDigest,
    displayPath,
    valid: diagnostics.length === 0,
    diagnostics,
  };
}

function hooksFromFile(
  displayPath: string,
  bytes: Buffer,
  bundleSha256: string,
  alreadyDefined: number,
): PluginHookDefinition[] {
  const source = parseJsonFile(bytes, displayPath);
  const hooks = source.hooks;
  const definitions: PluginHookDefinition[] = [];
  const append = (item: Record<string, unknown>, event: unknown, matcher: unknown): void => {
    if (alreadyDefined + definitions.length >= PLUGIN_LIMITS.maxHooks) {
      throw new PluginContractError(
        "plugin_hook_limit",
        `Plugin bundle exceeds the ${PLUGIN_LIMITS.maxHooks}-hook limit`,
      );
    }
    definitions.push(normalizedHook(
      item,
      event,
      matcher,
      displayPath,
      alreadyDefined + definitions.length,
      bundleSha256,
    ));
  };
  if (Array.isArray(hooks)) {
    for (const item of hooks) {
      if (!isRecord(item)) continue;
      append(item, item.event, item.matcher);
    }
    return definitions;
  }
  if (isRecord(hooks)) {
    for (const event of Object.keys(hooks).sort()) {
      const groups = hooks[event];
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!isRecord(group)) continue;
        const nested = Array.isArray(group.hooks) ? group.hooks : [group];
        for (const item of nested) {
          if (!isRecord(item)) continue;
          append(item, event, group.matcher);
        }
      }
    }
  }
  return definitions;
}

function mcpDescriptors(
  displayPath: string,
  file: PluginBundleFileManifest,
  bytes: Buffer,
  bundleSha256: string,
): PluginComponentDescriptor[] {
  const source = parseJsonFile(bytes, displayPath);
  const servers = isRecord(source.mcpServers) ? source.mcpServers : source;
  const names = Object.keys(servers).sort();
  if (names.length > PLUGIN_LIMITS.maxComponents) {
    throw new PluginContractError(
      "plugin_component_limit",
      `Plugin MCP definition file exceeds the ${PLUGIN_LIMITS.maxComponents}-component limit`,
    );
  }
  return names.map((name) => {
    const definition = servers[name];
    const definitionSha256 = sha256(canonicalJson(definition));
    const valid = isRecord(definition) && !UNSAFE_CONTROL_RE.test(name) && Buffer.byteLength(name) <= 128;
    const id = componentId("mcp", { bundleSha256, displayPath, name, definitionSha256 });
    return {
      componentId: id,
      kind: "mcp",
      displayPath: `${displayPath}#${safeText(name)}`,
      definitionSha256,
      bytes: file.bytes,
      support: valid ? "discovered_unvalidated" : "unsupported",
      diagnostics: valid ? [] : [diagnostic("plugin_mcp_definition_invalid", "error", "MCP definition must be a bounded JSON object", { displayPath, componentId: id })],
    };
  });
}

function inspectComponents(bundle: CapturedBundle, manifest: ReturnType<typeof manifestFor>): {
  components: PluginComponentDescriptor[];
  hooks: PluginHookDefinition[];
  diagnostics: PluginDiagnostic[];
} {
  const components: PluginComponentDescriptor[] = [];
  const hooks: PluginHookDefinition[] = [];
  const diagnostics: PluginDiagnostic[] = [];
  for (const file of bundle.files) {
    const lower = file.path.toLowerCase();
    const bytes = bundle.bytesByPath.get(file.path)!;
    let kind: PluginComponentDescriptor["kind"] | undefined;
    if (/(?:^|\/)skills\/(?:.+\/)?skill\.md$/i.test(file.path)) kind = "skill";
    else if (/(?:^|\/)commands\/.+\.md$/i.test(file.path)) kind = "command";
    else if (/^(?:agents|subagents)\/(?:[^/]+\/)*[^/]+\.(?:md|toml|json)$/i.test(file.path)) kind = "agent-profile";
    if (kind) {
      const id = componentId(kind, { format: manifest.format, bundleSha256: bundle.bundleSha256, path: file.path, sha256: file.sha256 });
      components.push({
        componentId: id,
        kind,
        displayPath: file.path,
        definitionSha256: file.sha256,
        bytes: file.bytes,
        support: "discovered_unvalidated",
        diagnostics: [],
      });
      continue;
    }
    if (lower === ".mcp.json" || lower === "mcp.json" || lower.endsWith("/mcp.json")) {
      try { components.push(...mcpDescriptors(file.path, file, bytes, bundle.bundleSha256)); }
      catch (error) {
        pushDiagnostic(diagnostics, diagnostic(
          "plugin_mcp_file_invalid",
          "error",
          error instanceof Error ? error.message : "MCP file is invalid",
          { displayPath: file.path },
        ));
      }
      continue;
    }
    if (lower === "hooks/hooks.json" || lower.endsWith("/hooks/hooks.json")) {
      try { hooks.push(...hooksFromFile(file.path, bytes, bundle.bundleSha256, hooks.length)); }
      catch (error) {
        if (error instanceof PluginContractError && error.code === "plugin_hook_limit") throw error;
        pushDiagnostic(diagnostics, diagnostic(
          "plugin_hook_file_invalid",
          "error",
          error instanceof Error ? error.message : "Hook file is invalid",
          { displayPath: file.path },
        ));
      }
    }
  }
  if (hooks.length > PLUGIN_LIMITS.maxHooks) {
    throw new PluginContractError("plugin_hook_limit", `Plugin bundle exceeds the ${PLUGIN_LIMITS.maxHooks}-hook limit`);
  }
  for (const hook of hooks) {
    components.push({
      componentId: hook.hookId,
      kind: "hook",
      displayPath: hook.displayPath,
      definitionSha256: hook.definitionDigest,
      bytes: Buffer.byteLength(canonicalJson(hook), "utf8"),
      support: hook.valid ? "validated" : "unsupported",
      diagnostics: structuredClone(hook.diagnostics),
    });
    for (const item of hook.diagnostics) pushDiagnostic(diagnostics, item);
  }
  for (const key of ["apps", "lspServers", "outputStyles"] as const) {
    if (manifest.raw[key] !== undefined) {
      pushDiagnostic(diagnostics, diagnostic(
        "plugin_component_deferred",
        "warning",
        `${key} is visible in the vendor manifest but is not a portable V1 component`,
        { displayPath: manifest.manifestPath },
      ));
    }
  }
  if (components.some((item) => item.kind !== "hook" && item.support === "discovered_unvalidated")) {
    pushDiagnostic(diagnostics, diagnostic(
      "plugin_component_schema_deferred",
      "warning",
      "Skill, command, MCP, and agent-profile components are discovery-only until the existing extension/MCP import seam validates and materializes them.",
    ));
  }
  if (components.length > PLUGIN_LIMITS.maxComponents) {
    throw new PluginContractError("plugin_component_limit", `Plugin bundle exceeds the ${PLUGIN_LIMITS.maxComponents}-component limit`);
  }
  components.sort((left, right) => left.componentId.localeCompare(right.componentId));
  hooks.sort((left, right) => left.hookId.localeCompare(right.hookId));
  return { components, hooks, diagnostics };
}

export function parsePluginInspectionRequest(value: unknown): PluginInspectionRequest {
  if (!isRecord(value)) throw new PluginContractError("plugin_inspection_invalid", "Plugin inspection request is required");
  exactKeys(value, ["source", "scope", "projectId"], "plugin inspection");
  if (!isRecord(value.source)) throw new PluginContractError("plugin_inspection_invalid", "source is required");
  if (value.source.type !== "local_directory") {
    throw new PluginContractError(
      "plugin_remote_inspection_unsupported",
      "Only local_directory inspection is supported until a pinned archive/fetch/extraction contract exists",
    );
  }
  exactKeys(value.source, ["type", "path"], "plugin inspection source");
  const sourcePath = cleanText(value.source.path, "plugin source path", 8_192);
  if (value.scope !== "user" && value.scope !== "project") {
    throw new PluginContractError("plugin_scope_invalid", "Plugin scope must be user or project");
  }
  if (value.scope === "project") {
    const projectId = cleanText(value.projectId, "projectId", 256);
    return { source: { type: "local_directory", path: sourcePath }, scope: "project", projectId };
  }
  if (value.projectId !== undefined) {
    throw new PluginContractError("plugin_scope_invalid", "User-scoped plugin inspection cannot carry projectId");
  }
  return { source: { type: "local_directory", path: sourcePath }, scope: "user" };
}

export function inspectPluginBundle(
  request: PluginInspectionRequest,
  options: InspectionOptions = {},
): PluginInspection {
  const now = options.now ?? Date.now();
  const bundle = captureBundle(request, options.env ?? process.env);
  const manifest = manifestFor(bundle);
  const inspected = inspectComponents(bundle, manifest);
  const diagnostics = inspected.diagnostics.slice(0, PLUGIN_LIMITS.maxDiagnostics);
  const valid = diagnostics.every((item) => item.severity !== "error")
    && inspected.components.every((item) => item.support !== "unsupported")
    && inspected.hooks.every((hook) => hook.valid);
  const record: PluginInspection = {
    protocol: "spaghedag.plugin-inspection",
    version: 1,
    inspectionId: crypto.randomUUID(),
    status: "ready",
    source: { type: "local_directory", displayPath: bundle.sourceDisplayPath },
    scope: request.scope,
    ...(request.projectId ? { projectId: request.projectId } : {}),
    createdAt: now,
    expiresAt: now + PLUGIN_LIMITS.inspectionTtlMs,
    valid,
    bundleSha256: bundle.bundleSha256,
    format: manifest.format,
    manifest: manifest.summary,
    files: structuredClone(bundle.files),
    components: structuredClone(inspected.components),
    hookDefinitions: structuredClone(inspected.hooks),
    hookDigest: sha256(canonicalJson(inspected.hooks.map((hook) => ({
      hookId: hook.hookId,
      definitionDigest: hook.definitionDigest,
    })))),
    diagnostics,
    validation: {
      bundle: "descriptor_captured",
      manifest: "validated",
      hooks: "validated",
      extensions: "deferred",
      mcp: "deferred",
      agentProfiles: "deferred",
    },
    capabilities: { ...PLUGIN_CAPABILITIES },
    limits: { ...PLUGIN_LIMITS },
  };
  savePluginInspection(record);
  return structuredClone(record);
}

export function pluginInspectionView(inspectionId: string, now = Date.now()): PluginInspection | undefined {
  if (!UUID_RE.test(inspectionId)) return undefined;
  const record = getPluginInspection(inspectionId.toLowerCase());
  if (!record) return undefined;
  if (record.status === "ready" && record.expiresAt <= now) return { ...record, status: "expired" };
  return structuredClone(record);
}

export function parsePluginSelection(value: unknown): PluginSelection | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new PluginContractError("plugin_selection_invalid", "Plugin selection must be an object");
  exactKeys(value, ["mode", "pluginIds", "expectedCatalogDigest"], "plugin selection");
  if (value.mode === "none") {
    if (value.pluginIds !== undefined || value.expectedCatalogDigest !== undefined) {
      throw new PluginContractError("plugin_selection_invalid", "none selection cannot carry plugin IDs or a catalog digest");
    }
    return { mode: "none" };
  }
  if (value.mode !== "enabled" && value.mode !== "explicit") {
    throw new PluginContractError("plugin_selection_invalid", "Plugin mode must be none, enabled, or explicit");
  }
  if (typeof value.expectedCatalogDigest !== "string" || !SHA256_RE.test(value.expectedCatalogDigest)) {
    throw new PluginContractError("plugin_catalog_digest_required", "Enabled or explicit selection requires expectedCatalogDigest");
  }
  if (value.mode === "enabled") {
    if (value.pluginIds !== undefined) throw new PluginContractError("plugin_selection_invalid", "enabled selection cannot carry pluginIds");
    return { mode: "enabled", expectedCatalogDigest: value.expectedCatalogDigest };
  }
  if (!Array.isArray(value.pluginIds) || value.pluginIds.length === 0 || value.pluginIds.length > 32) {
    throw new PluginContractError("plugin_selection_invalid", "Explicit selection requires 1 through 32 plugin IDs");
  }
  const pluginIds = value.pluginIds.map((id) => {
    if (typeof id !== "string" || !UUID_RE.test(id)) {
      throw new PluginContractError("plugin_selection_invalid", "Every pluginId must be a canonical UUID");
    }
    return id.toLowerCase();
  });
  if (new Set(pluginIds).size !== pluginIds.length) {
    throw new PluginContractError("plugin_selection_invalid", "Explicit plugin IDs must be unique");
  }
  return { mode: "explicit", pluginIds, expectedCatalogDigest: value.expectedCatalogDigest };
}

export function parsePluginRegistryCommand(value: unknown): PluginRegistryCommandEnvelope {
  if (!isRecord(value)) throw new PluginContractError("plugin_command_invalid", "Plugin command envelope is required");
  exactKeys(value, ["protocol", "version", "commandId", "expectedRevision", "actor", "intent"], "plugin command");
  if (value.protocol !== "spaghedag.plugin-commands" || value.version !== 1) {
    throw new PluginContractError("plugin_command_invalid", "Unsupported plugin command protocol");
  }
  if (typeof value.commandId !== "string" || !UUID_RE.test(value.commandId)) {
    throw new PluginContractError("plugin_command_invalid", "commandId must be a canonical UUID");
  }
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    throw new PluginContractError("plugin_command_invalid", "expectedRevision must be a non-negative safe integer");
  }
  const actor = cleanText(value.actor, "actor", 256);
  if (!isRecord(value.intent)) throw new PluginContractError("plugin_command_invalid", "Plugin command intent is required");
  const type = value.intent.type;
  if (!["plugin.put", "plugin.set-enabled", "plugin.set-hook-trust", "plugin.delete"].includes(String(type))) {
    throw new PluginContractError("plugin_command_invalid", "Unsupported plugin command intent");
  }
  let intent: PluginRegistryCommandEnvelope["intent"];
  if (type === "plugin.put") {
    exactKeys(value.intent, ["type", "pluginId", "inspectionId", "expectedBundleSha256", "enabled"], "plugin.put intent");
    if (typeof value.intent.pluginId !== "string" || !UUID_RE.test(value.intent.pluginId)
      || typeof value.intent.inspectionId !== "string" || !UUID_RE.test(value.intent.inspectionId)
      || typeof value.intent.expectedBundleSha256 !== "string" || !SHA256_RE.test(value.intent.expectedBundleSha256)
      || typeof value.intent.enabled !== "boolean") {
      throw new PluginContractError("plugin_command_invalid", "plugin.put requires UUID identities, bundle SHA-256, and enabled boolean");
    }
    intent = {
      type,
      pluginId: value.intent.pluginId.toLowerCase(),
      inspectionId: value.intent.inspectionId.toLowerCase(),
      expectedBundleSha256: value.intent.expectedBundleSha256,
      enabled: value.intent.enabled,
    };
  } else if (type === "plugin.set-enabled") {
    exactKeys(value.intent, ["type", "pluginId", "enabled"], "plugin.set-enabled intent");
    if (typeof value.intent.pluginId !== "string" || !UUID_RE.test(value.intent.pluginId) || typeof value.intent.enabled !== "boolean") {
      throw new PluginContractError("plugin_command_invalid", "plugin.set-enabled requires pluginId and enabled boolean");
    }
    intent = { type, pluginId: value.intent.pluginId.toLowerCase(), enabled: value.intent.enabled };
  } else if (type === "plugin.set-hook-trust") {
    exactKeys(value.intent, ["type", "pluginId", "revisionId", "trusted", "hooks"], "plugin.set-hook-trust intent");
    if (typeof value.intent.pluginId !== "string" || !UUID_RE.test(value.intent.pluginId)
      || typeof value.intent.revisionId !== "string" || !REVISION_ID_RE.test(value.intent.revisionId)
      || typeof value.intent.trusted !== "boolean"
      || !Array.isArray(value.intent.hooks)
      || value.intent.hooks.length === 0
      || value.intent.hooks.length > PLUGIN_LIMITS.maxTrustBindingsPerCommand) {
      throw new PluginContractError("plugin_command_invalid", "plugin.set-hook-trust requires a bounded exact reviewed hook set");
    }
    const hooks = value.intent.hooks.map((item) => {
      if (!isRecord(item)) throw new PluginContractError("plugin_command_invalid", "Hook trust item must be an object");
      exactKeys(item, ["hookId", "hookDefinitionDigest"], "hook trust item");
      if (typeof item.hookId !== "string" || !HOOK_ID_RE.test(item.hookId)
        || typeof item.hookDefinitionDigest !== "string" || !SHA256_RE.test(item.hookDefinitionDigest)) {
        throw new PluginContractError("plugin_command_invalid", "Hook trust item requires exact hook ID and definition digest");
      }
      return { hookId: item.hookId, hookDefinitionDigest: item.hookDefinitionDigest };
    });
    if (new Set(hooks.map((item) => item.hookId)).size !== hooks.length) {
      throw new PluginContractError("plugin_hook_trust_duplicate", "Hook trust set contains duplicate hook IDs");
    }
    intent = {
      type,
      pluginId: value.intent.pluginId.toLowerCase(),
      revisionId: value.intent.revisionId,
      trusted: value.intent.trusted,
      hooks,
    };
  } else {
    exactKeys(value.intent, ["type", "pluginId"], "plugin.delete intent");
    if (typeof value.intent.pluginId !== "string" || !UUID_RE.test(value.intent.pluginId)) {
      throw new PluginContractError("plugin_command_invalid", "plugin.delete requires a pluginId UUID");
    }
    intent = { type: "plugin.delete", pluginId: value.intent.pluginId.toLowerCase() };
  }
  return {
    protocol: "spaghedag.plugin-commands",
    version: 1,
    commandId: value.commandId.toLowerCase(),
    expectedRevision: Number(value.expectedRevision),
    actor,
    intent,
  };
}

function trustView(revision: PluginRevisionRecord, bindings: PluginHookTrustBinding[]): PluginHookTrustView {
  if (revision.hookDefinitions.length === 0) return { state: "not_applicable", trustedHookIds: [], bindings: [] };
  const exactById = new Map(revision.hookDefinitions.map((hook) => [hook.hookId, hook.definitionDigest]));
  const relevant = bindings
    .filter((binding) => exactById.get(binding.hookId) === binding.hookDefinitionDigest)
    .sort((left, right) => left.hookId.localeCompare(right.hookId));
  const trustedHookIds = relevant.filter((binding) => binding.trusted).map((binding) => binding.hookId);
  return {
    state: trustedHookIds.length === 0
      ? "none"
      : trustedHookIds.length === revision.hookDefinitions.length ? "complete" : "partial",
    trustedHookIds,
    bindings: structuredClone(relevant),
  };
}

function catalogEntry(pluginId: string): PluginCatalogEntry | undefined {
  const installation = getPluginInstallation(pluginId);
  if (!installation || installation.deletedAt !== undefined) return undefined;
  const revision = getPluginRevision(installation.currentRevisionId);
  if (!revision) throw new PluginContractError("plugin_registry_corrupt", "Plugin revision metadata is unavailable", 500);
  return {
    ...structuredClone(revision),
    enabled: installation.enabled,
    hookTrust: trustView(revision, listPluginHookTrustBindings(pluginId, revision.revisionId)),
    installedAt: installation.installedAt,
    updatedAt: installation.updatedAt,
  };
}

function validateCatalogProject(projectId: string | undefined): void {
  if (!projectId) return;
  const project = getProject(projectId);
  if (!project || project.archived || project.trust !== "trusted") {
    throw new PluginContractError("plugin_project_untrusted", "Plugin catalog requires an active trusted project", 403);
  }
}

export function livePluginCatalog(projectId?: string): PluginCatalog {
  validateCatalogProject(projectId);
  const revision = getPluginRegistryRevision();
  const entries = listPluginInstallations(projectId)
    .filter((item) => item.deletedAt === undefined)
    .map((item) => catalogEntry(item.pluginId))
    .filter((item): item is PluginCatalogEntry => Boolean(item))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  const digest = sha256(canonicalJson({
    protocol: "spaghedag.plugins",
    version: 1,
    revision,
    entries: entries.map((entry) => ({
      pluginId: entry.pluginId,
      revisionId: entry.revisionId,
      enabled: entry.enabled,
      hookTrust: entry.hookTrust.bindings,
    })),
  }));
  return {
    protocol: "spaghedag.plugins",
    version: 1,
    frozen: false,
    ...(projectId ? { projectId } : {}),
    revision,
    capturedAt: Date.now(),
    digest,
    entries,
    enabledPluginIds: entries.filter((entry) => entry.enabled).map((entry) => entry.pluginId),
    warnings: [diagnostic(
      "plugin_future_task_eligibility",
      "warning",
      "Enabled state affects only future task eligibility. Selected Skill, command, MCP, trusted hook, and Agent Profile definitions are frozen at task admission; task-frozen plugins never hot-reload.",
    )],
    capabilities: { ...PLUGIN_CAPABILITIES },
    limits: { ...PLUGIN_LIMITS },
  };
}

function assertVisibleInstallation(pluginId: string, projectId?: string): ReturnType<typeof getPluginInstallation> {
  const installation = getPluginInstallation(pluginId);
  if (!installation) throw new PluginContractError("plugin_not_found", "Plugin not found", 404);
  if (installation.scope === "project" && installation.projectId !== projectId) {
    throw new PluginContractError("plugin_not_found", "Plugin not found", 404);
  }
  return installation;
}

export function pluginDetailView(pluginId: string, projectId?: string): PluginDetailResource {
  validateCatalogProject(projectId);
  const installation = assertVisibleInstallation(pluginId, projectId)!;
  const catalog = livePluginCatalog(projectId);
  const revisions = listPluginRevisions(pluginId).map((revision) => ({
    revisionId: revision.revisionId,
    bundleSha256: revision.bundleSha256,
    format: revision.format,
    createdAt: revision.createdAt,
    current: installation.deletedAt === undefined && installation.currentRevisionId === revision.revisionId,
  }));
  const entry = installation.deletedAt === undefined ? catalogEntry(pluginId) : undefined;
  return {
    protocol: "spaghedag.plugin",
    version: 1,
    catalogDigest: catalog.digest,
    installed: installation.deletedAt === undefined,
    ...(entry ? { entry } : {}),
    revisions,
  };
}

export function pluginRevisionView(pluginId: string, revisionId: string, projectId?: string): PluginRevisionResource {
  validateCatalogProject(projectId);
  const installation = assertVisibleInstallation(pluginId, projectId)!;
  const revision = getPluginRevision(revisionId);
  if (!revision || revision.pluginId !== pluginId) throw new PluginContractError("plugin_revision_not_found", "Plugin revision not found", 404);
  return {
    protocol: "spaghedag.plugin-revision",
    version: 1,
    catalogDigest: livePluginCatalog(projectId).digest,
    installed: installation.deletedAt === undefined,
    current: installation.deletedAt === undefined && installation.currentRevisionId === revisionId,
    revision: structuredClone(revision),
    hookTrust: trustView(revision, listPluginHookTrustBindings(pluginId, revisionId)),
  };
}

function revisionFromInspection(
  pluginId: string,
  commandId: string,
  inspection: PluginInspection,
  createdAt: number,
): PluginRevisionRecord {
  const provisionalDigest = sha256(canonicalJson({
    pluginId,
    bundleSha256: inspection.bundleSha256,
    format: inspection.format,
    scope: inspection.scope,
    projectId: inspection.projectId,
    manifest: inspection.manifest,
    components: inspection.components.map((item) => ({
      componentId: item.componentId,
      kind: item.kind,
      definitionSha256: item.definitionSha256,
    })),
    hooks: inspection.hookDefinitions.map((hook) => ({ hookId: hook.hookId, definitionDigest: hook.definitionDigest })),
  }));
  const provisionalRevisionId = `plugrev_${provisionalDigest}`;
  const provisionalOwner = { type: "plugin" as const, pluginId, revisionId: provisionalRevisionId };
  const extensionMaterialization = materializeCapturedPluginExtensions({
    pluginId,
    revisionId: provisionalRevisionId,
    format: inspection.format,
    scope: inspection.scope,
    ...(inspection.projectId ? { projectId: inspection.projectId } : {}),
    files: inspection.files,
    components: inspection.components,
  });
  const expectedMcp = new Map(inspection.components
    .filter((component) => component.kind === "mcp")
    .map((component) => [component.componentId, component]));
  const mcpDefinitions = [] as PluginRevisionMaterialization["mcpDefinitions"];
  for (const file of inspection.files) {
    const lower = file.path.toLowerCase();
    if (!(lower === ".mcp.json" || lower === "mcp.json" || lower.endsWith("/mcp.json"))) continue;
    const bytes = readExtensionBlob(file.sha256);
    if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) {
      throw new PluginContractError("plugin_component_blob_missing", "Plugin MCP blob failed immutable manifest verification", 500);
    }
    const source = parseJsonFile(bytes, file.path);
    const servers = isRecord(source.mcpServers) ? source.mcpServers : source;
    const names = Object.keys(servers).sort();
    if (names.length > PLUGIN_LIMITS.maxComponents) {
      throw new PluginContractError("plugin_component_limit", "Plugin MCP definition set exceeds its exact component limit");
    }
    for (const name of names) {
      const definition = servers[name];
      const definitionSha256 = sha256(canonicalJson(definition));
      const id = componentId("mcp", {
        bundleSha256: inspection.bundleSha256,
        displayPath: file.path,
        name,
        definitionSha256,
      });
      const descriptor = expectedMcp.get(id);
      if (!descriptor
        || descriptor.definitionSha256 !== definitionSha256
        || descriptor.bytes !== file.bytes
        || descriptor.displayPath !== `${file.path}#${safeText(name)}`) {
        throw new PluginContractError("plugin_component_set_mismatch", "Plugin MCP descriptor set does not match immutable source bytes");
      }
      mcpDefinitions.push(normalizePluginMcpDefinition({
        componentId: id,
        definitionSha256,
        name,
        definition,
        scope: inspection.scope,
        ...(inspection.projectId ? { projectId: inspection.projectId } : {}),
        owner: provisionalOwner,
      }));
      expectedMcp.delete(id);
    }
  }
  if (expectedMcp.size > 0 || mcpDefinitions.length !== inspection.components.filter((component) => component.kind === "mcp").length) {
    throw new PluginContractError("plugin_component_set_mismatch", "Plugin MCP materialization was incomplete");
  }
  mcpDefinitions.sort((left, right) => left.componentId.localeCompare(right.componentId));
  const profileDescriptors = inspection.components
    .filter((component) => component.kind === "agent-profile")
    .sort((left, right) => left.componentId.localeCompare(right.componentId));
  const agentProfileDefinitions: PluginMaterializedAgentProfileDefinition[] = profileDescriptors.map((descriptor) => {
    const manifest = inspection.files.find((file) => file.path === descriptor.displayPath);
    if (!manifest || manifest.sha256 !== descriptor.definitionSha256 || manifest.bytes !== descriptor.bytes) {
      throw new PluginContractError("plugin_component_set_mismatch", "Agent profile descriptor does not match the immutable file manifest");
    }
    const bytes = readExtensionBlob(manifest.sha256);
    if (bytes.byteLength !== manifest.bytes || sha256(bytes) !== manifest.sha256) {
      throw new PluginContractError("plugin_component_blob_missing", "Plugin agent profile blob failed immutable manifest verification", 500);
    }
    try {
      return {
        componentId: descriptor.componentId,
        definitionSha256: descriptor.definitionSha256,
        profile: materializePluginAgentProfile({
          pluginId,
          pluginRevisionId: provisionalRevisionId,
          format: inspection.format,
          descriptor,
          bytes,
          createdAt,
        }),
        owner: provisionalOwner,
      };
    } catch (error) {
      if (error instanceof PluginContractError) throw error;
      throw new PluginContractError(
        "plugin_agent_profile_invalid",
        error instanceof Error ? safeText(error.message) : "Plugin agent profile could not be normalized",
      );
    }
  });
  const componentIdentity = inspection.components.map((item) => ({
    componentId: item.componentId,
    kind: item.kind,
    definitionSha256: item.definitionSha256,
    support: item.kind === "skill" || item.kind === "command" || item.kind === "mcp" || item.kind === "agent-profile"
      ? "validated" as const
      : item.support,
  }));
  const componentDigest = sha256(canonicalJson(componentIdentity));
  const extensionIdentity = extensionMaterialization.definitions.map((definition) => {
    const { owner: _owner, ...definitionWithoutOwner } = definition;
    const { owner: _entryOwner, ...entryWithoutOwner } = definition.entry;
    return { ...definitionWithoutOwner, entry: entryWithoutOwner };
  });
  const mcpIdentity = mcpDefinitions.map(({ owner: _owner, ...definition }) => definition);
  const profileIdentity = agentProfileDefinitions.map((definition) => {
    const { owner: _owner, ...withoutOwner } = definition;
    const source = definition.profile.source;
    const { createdAt: _createdAt, ...profileWithoutCreatedAt } = definition.profile;
    const profile = source.type === "plugin"
      ? { ...profileWithoutCreatedAt, source: { ...source, pluginRevisionId: "<bound-after-materialization>" } }
      : profileWithoutCreatedAt;
    return { ...withoutOwner, profile };
  });
  const materializationIdentity = {
    protocol: "spaghedag.plugin-materialization" as const,
    version: 1 as const,
    parserVersion: "spaghedag.plugin-components/2" as const,
    extensionDefinitions: extensionIdentity,
    mcpDefinitions: mcpIdentity,
    agentProfileDefinitions: profileIdentity,
    componentDigest,
  };
  const materializationDigest = sha256(canonicalJson(materializationIdentity));
  const revisionId = `plugrev_${sha256(canonicalJson({
    provisionalDigest,
    parserVersion: "spaghedag.plugin-components/2",
    materializationDigest,
  }))}`;
  const owner = { type: "plugin" as const, pluginId, revisionId };
  const extensionDefinitions = extensionMaterialization.definitions.map((definition) => ({
    ...definition,
    owner,
    entry: { ...definition.entry, owner },
  }));
  const reboundMcpDefinitions = mcpDefinitions.map((definition) => ({ ...definition, owner }));
  const reboundAgentProfileDefinitions = agentProfileDefinitions.map((definition) => ({
    ...definition,
    owner,
    profile: definition.profile.source.type === "plugin"
      ? {
          ...definition.profile,
          source: { ...definition.profile.source, pluginRevisionId: revisionId },
        }
      : definition.profile,
  }));
  const components = inspection.components.map((item) => ({
    ...structuredClone(item),
    owner,
    ...(item.kind === "skill" || item.kind === "command" || item.kind === "mcp" || item.kind === "agent-profile"
      ? { support: "validated" as const, diagnostics: [] }
      : {}),
  }));
  const materializationBase = {
    protocol: "spaghedag.plugin-materialization" as const,
    version: 1 as const,
    parserVersion: "spaghedag.plugin-components/2" as const,
    extensionDefinitions,
    mcpDefinitions: reboundMcpDefinitions,
    agentProfileDefinitions: reboundAgentProfileDefinitions,
    componentDigest,
  };
  const materialization: PluginRevisionMaterialization = {
    ...materializationBase,
    materializationDigest,
  };
  return {
    pluginId,
    revisionId,
    bundleSha256: inspection.bundleSha256,
    format: inspection.format,
    scope: inspection.scope,
    ...(inspection.projectId ? { projectId: inspection.projectId } : {}),
    manifest: structuredClone(inspection.manifest),
    files: structuredClone(inspection.files),
    components,
    hookDefinitions: inspection.hookDefinitions.map((hook) => ({ ...structuredClone(hook), owner })),
    hookDigest: inspection.hookDigest,
    materialization,
    createdByCommandId: commandId,
    createdAt,
  };
}

export function applyPluginRegistryCommand(
  envelope: PluginRegistryCommandEnvelope,
  now = Date.now(),
): PluginRegistryCommandResult {
  if (getCommandIdDomains(envelope.commandId).some((domain) => domain !== "plugin")) {
    throw new PluginContractError(
      "plugin_command_domain_conflict",
      "commandId is already owned by another command protocol",
      409,
    );
  }
  const prior = getPluginRegistryCommand(envelope.commandId);
  if (prior) {
    if (prior.envelopeJson !== canonicalJson(envelope)) {
      throw new PluginContractError(
        "plugin_command_id_conflict",
        "commandId is already bound to a different plugin mutation",
        409,
      );
    }
    return { ...structuredClone(prior.result), replayed: true };
  }
  if (envelope.intent.type !== "plugin.put") return executePluginRegistryCommand(envelope, undefined, undefined, now);
  const inspection = getPluginInspection(envelope.intent.inspectionId);
  let rejection: { code: string; message: string } | undefined;
  if (!inspection) rejection = { code: "plugin_inspection_not_found", message: "Plugin inspection not found" };
  else if (inspection.status !== "ready") rejection = { code: "plugin_inspection_consumed", message: "Plugin inspection was already consumed" };
  else if (inspection.expiresAt <= now) rejection = { code: "plugin_inspection_expired", message: "Plugin inspection expired before first install" };
  else if (!inspection.valid) rejection = { code: "plugin_inspection_invalid", message: "Plugin inspection contains validation errors" };
  else if (inspection.bundleSha256 !== envelope.intent.expectedBundleSha256) {
    rejection = { code: "plugin_bundle_digest_mismatch", message: "Plugin bundle digest does not match the inspected immutable bytes" };
  }
  let revision: PluginRevisionRecord | undefined;
  if (inspection && !rejection) {
    try {
      revision = revisionFromInspection(envelope.intent.pluginId, envelope.commandId, inspection, now);
    } catch (error) {
      if (error instanceof ExtensionContractError || error instanceof McpContractError || error instanceof PluginContractError) {
        rejection = {
          code: error instanceof PluginContractError ? error.code : error.code.toLowerCase(),
          message: error.message,
        };
      } else {
        throw error;
      }
    }
  }
  return executePluginRegistryCommand(
    envelope,
    revision && inspection
      ? { inspectionId: inspection.inspectionId, revision, maxRegistryPlugins: PLUGIN_LIMITS.maxRegistryPlugins }
      : undefined,
    rejection,
    now,
  );
}

export function resolvePluginSelection(input: {
  projectId?: string;
  selection?: unknown;
}): { catalog: PluginCatalog; pluginIds: string[] } {
  const catalog = livePluginCatalog(input.projectId);
  const selection = parsePluginSelection(input.selection);
  if (selection && selection.mode !== "none" && selection.expectedCatalogDigest !== catalog.digest) {
    throw new PluginContractError("plugin_catalog_changed", "Plugin catalog changed before selection", 409);
  }
  const pluginIds = selection === undefined || selection.mode === "none"
    ? []
    : selection?.mode === "explicit"
      ? selection.pluginIds
      : catalog.enabledPluginIds;
  if (pluginIds.length > PLUGIN_LIMITS.maxSelectedPlugins) {
    throw new PluginContractError(
      "plugin_selection_limit",
      `Selected plugin set exceeds the ${PLUGIN_LIMITS.maxSelectedPlugins}-plugin task limit`,
      409,
    );
  }
  const byId = new Map(catalog.entries.map((entry) => [entry.pluginId, entry]));
  for (const id of pluginIds) {
    const entry = byId.get(id);
    if (!entry) throw new PluginContractError("plugin_not_found", `Selected plugin ${id} is unavailable`, 409);
    if (!entry.enabled) throw new PluginContractError("plugin_disabled", `Selected plugin ${entry.manifest.name} is disabled`, 409);
  }
  return { catalog, pluginIds: [...pluginIds] };
}

function verifiedMaterialization(revision: PluginRevisionRecord): PluginRevisionMaterialization {
  const materialization = revision.materialization;
  if (!materialization
    || materialization.protocol !== "spaghedag.plugin-materialization"
    || materialization.version !== 1
    || (materialization.parserVersion !== "spaghedag.plugin-components/1"
      && materialization.parserVersion !== "spaghedag.plugin-components/2")) {
    throw new PluginContractError(
      "plugin_revision_unavailable",
      "Selected plugin revision predates immutable component materialization",
      409,
    );
  }
  const componentDigest = sha256(canonicalJson(revision.components.map((item) => ({
    componentId: item.componentId,
    kind: item.kind,
    definitionSha256: item.definitionSha256,
    support: item.support,
  }))));
  if (componentDigest !== materialization.componentDigest) {
    throw new PluginContractError("plugin_component_digest_mismatch", "Selected plugin component set failed digest verification", 409);
  }
  const extensionIdentity = materialization.extensionDefinitions.map((definition) => {
    const { owner: _owner, ...definitionWithoutOwner } = definition;
    const { owner: _entryOwner, ...entryWithoutOwner } = definition.entry;
    return { ...definitionWithoutOwner, entry: entryWithoutOwner };
  });
  const mcpIdentity = materialization.mcpDefinitions.map(({ owner: _owner, ...definition }) => definition);
  const profileIdentity = materialization.parserVersion === "spaghedag.plugin-components/2"
    ? materialization.agentProfileDefinitions.map((definition) => {
        const { owner: _owner, ...withoutOwner } = definition;
        const source = definition.profile.source;
        const { createdAt: _createdAt, ...profileWithoutCreatedAt } = definition.profile;
        const profile = source.type === "plugin"
          ? { ...profileWithoutCreatedAt, source: { ...source, pluginRevisionId: "<bound-after-materialization>" } }
          : profileWithoutCreatedAt;
        return { ...withoutOwner, profile };
      })
    : undefined;
  const calculatedMaterializationDigest = sha256(canonicalJson(materialization.parserVersion === "spaghedag.plugin-components/2"
    ? {
        protocol: materialization.protocol,
        version: materialization.version,
        parserVersion: materialization.parserVersion,
        extensionDefinitions: extensionIdentity,
        mcpDefinitions: mcpIdentity,
        agentProfileDefinitions: profileIdentity,
        componentDigest,
      }
    : {
        protocol: materialization.protocol,
        version: materialization.version,
        parserVersion: materialization.parserVersion,
        extensionDefinitions: extensionIdentity,
        mcpDefinitions: mcpIdentity,
        agentProfileComponentIds: materialization.agentProfileComponentIds,
        componentDigest,
      }));
  if (calculatedMaterializationDigest !== materialization.materializationDigest) {
    throw new PluginContractError("plugin_materialization_digest_mismatch", "Selected plugin materialization failed digest verification", 409);
  }
  const revisionIdentity = `plugrev_${sha256(canonicalJson({
    provisionalDigest: sha256(canonicalJson({
      pluginId: revision.pluginId,
      bundleSha256: revision.bundleSha256,
      format: revision.format,
      scope: revision.scope,
      projectId: revision.projectId,
      manifest: revision.manifest,
      components: revision.components.map((item) => ({
        componentId: item.componentId,
        kind: item.kind,
        definitionSha256: item.definitionSha256,
      })),
      hooks: revision.hookDefinitions.map((hook) => ({ hookId: hook.hookId, definitionDigest: hook.definitionDigest })),
    })),
    parserVersion: materialization.parserVersion,
    materializationDigest: materialization.materializationDigest,
  }))}`;
  if (revisionIdentity !== revision.revisionId) {
    throw new PluginContractError("plugin_revision_digest_mismatch", "Selected plugin revision identity failed materialization verification", 409);
  }
  const expectedExtensions = new Set(revision.components
    .filter((component) => component.kind === "skill" || component.kind === "command")
    .map((component) => component.componentId));
  const expectedMcp = new Set(revision.components
    .filter((component) => component.kind === "mcp")
    .map((component) => component.componentId));
  const expectedProfiles = new Map(revision.components
    .filter((component) => component.kind === "agent-profile")
    .map((component) => [component.componentId, component]));
  for (const definition of materialization.extensionDefinitions) {
    if (!expectedExtensions.delete(definition.componentId)
      || definition.owner.pluginId !== revision.pluginId
      || definition.owner.revisionId !== revision.revisionId
      || definition.entry.id !== definition.componentId
      || definition.entry.owner?.pluginId !== revision.pluginId
      || definition.entry.owner?.revisionId !== revision.revisionId) {
      throw new PluginContractError("plugin_component_set_mismatch", "Selected plugin extension materialization is inconsistent", 409);
    }
  }
  for (const definition of materialization.mcpDefinitions) {
    if (!expectedMcp.delete(definition.componentId)
      || definition.owner.pluginId !== revision.pluginId
      || definition.owner.revisionId !== revision.revisionId
      || definition.server.serverId !== definition.componentId) {
      throw new PluginContractError("plugin_component_set_mismatch", "Selected plugin MCP materialization is inconsistent", 409);
    }
  }
  if (materialization.parserVersion === "spaghedag.plugin-components/2") {
    for (const definition of materialization.agentProfileDefinitions) {
      const descriptor = expectedProfiles.get(definition.componentId);
      const source = definition.profile.source;
      const manifest = revision.files.find((file) => file.path === descriptor?.displayPath);
      const bytes = manifest ? readExtensionBlob(manifest.sha256) : undefined;
      const definitionDigest = sha256(canonicalJson(definition.profile.definition));
      const expectedProfileId = source.type === "plugin" ? `agent_${sha256(canonicalJson({
        domain: "spaghedag.plugin-agent-profile/1",
        pluginId: revision.pluginId,
        sourcePath: descriptor?.displayPath,
      }))}` : "";
      if (!descriptor
        || !manifest
        || !bytes
        || bytes.byteLength !== manifest.bytes
        || sha256(bytes) !== manifest.sha256
        || descriptor.definitionSha256 !== manifest.sha256
        || definition.definitionSha256 !== descriptor.definitionSha256
        || definition.owner.pluginId !== revision.pluginId
        || definition.owner.revisionId !== revision.revisionId
        || source.type !== "plugin"
        || source.pluginId !== revision.pluginId
        || source.pluginRevisionId !== revision.revisionId
        || source.componentId !== descriptor.componentId
        || definition.profile.profileId !== expectedProfileId
        || definition.profile.definitionDigest !== definitionDigest) {
        throw new PluginContractError("plugin_component_set_mismatch", "Selected plugin agent profile materialization is inconsistent", 409);
      }
      expectedProfiles.delete(definition.componentId);
    }
  }
  if (expectedExtensions.size > 0 || expectedMcp.size > 0
    || (materialization.parserVersion === "spaghedag.plugin-components/2" && expectedProfiles.size > 0)) {
    throw new PluginContractError("plugin_component_set_mismatch", "Selected plugin materialization is incomplete", 409);
  }
  return materialization;
}

function digestHostExecutable(file: string): { label: string; executableSha256: string } {
  let canonical: string;
  let stat: fs.Stats;
  try {
    canonical = fs.realpathSync(file);
    stat = fs.statSync(canonical);
  } catch {
    throw new PluginContractError("plugin_hook_executor_unavailable", "Hook host executable is unavailable", 409);
  }
  if (!stat.isFile() || stat.size > 256 * 1024 * 1024) {
    throw new PluginContractError("plugin_hook_executor_unavailable", "Hook host executable is not a bounded regular file", 409);
  }
  const handle = fs.openSync(canonical, "r");
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    let offset = 0;
    while (offset < stat.size) {
      const count = fs.readSync(handle, chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
      if (count <= 0) throw new Error("short read");
      hash.update(chunk.subarray(0, count));
      offset += count;
    }
  } catch {
    throw new PluginContractError("plugin_hook_executor_unavailable", "Hook host executable could not be verified", 409);
  } finally {
    fs.closeSync(handle);
  }
  return { label: path.basename(canonical), executableSha256: hash.digest("hex") };
}

function normalizedBundlePath(value: string): string | undefined {
  if (path.posix.isAbsolute(value) || value.includes("\\")) return undefined;
  const normalized = path.posix.normalize(value.replace(/^\.\//, ""));
  return normalized && normalized !== "." && normalized !== ".." && !normalized.startsWith("../")
    ? normalized
    : undefined;
}

function pluginRootArgPath(value: string): string | undefined {
  for (const token of [
    "${SPAGHEDAG_PLUGIN_ROOT}",
    "${CLAUDE_PLUGIN_ROOT}",
    "${CODEX_PLUGIN_ROOT}",
    "${KIMI_PLUGIN_ROOT}",
    "${ZCODE_PLUGIN_ROOT}",
  ]) {
    if (value.startsWith(`${token}/`)) return normalizedBundlePath(value.slice(token.length + 1));
  }
  return undefined;
}

function bindHookExecutor(
  revision: PluginRevisionRecord,
  hook: PluginHookDefinition,
): TaskHookExecutorBinding {
  if (hook.executor.type === "unsupported") {
    throw new PluginContractError("plugin_hook_executor_unsupported", "Hook executor is unsupported", 409);
  }
  if (hook.executor.type === "shell") {
    const host = digestHostExecutable("/bin/sh");
    return {
      kind: "trusted_shell",
      label: "/bin/sh",
      executableSha256: host.executableSha256,
      identityDigest: sha256(canonicalJson({
        domain: "spaghedag.hook-executor/1",
        kind: "trusted_shell",
        executableSha256: host.executableSha256,
        commandSha256: sha256(Buffer.from(hook.executor.command, "utf8")),
      })),
      explicitShellTrustRequired: true,
    };
  }
  const executable = hook.executor.executable;
  if (executable === "node") {
    // Node treats several argv flags and its script operand as executable
    // authority. V1 permits only one manifest-bound bundle script as argv[0];
    // arguments after the script are data and cannot redirect module loading.
    const scriptPath = hook.executor.argv[0] ? pluginRootArgPath(hook.executor.argv[0]) : undefined;
    const script = scriptPath ? revision.files.find((file) => file.path === scriptPath) : undefined;
    if (!scriptPath || !script || !script.path.endsWith(".mjs")) {
      throw new PluginContractError(
        "plugin_hook_executor_unsupported",
        "Node hooks must name one captured bundle .mjs file as their first argument",
        409,
      );
    }
    const host = digestHostExecutable(process.execPath);
    return {
      kind: "host_interpreter_argv",
      label: "node",
      executableSha256: host.executableSha256,
      identityDigest: sha256(canonicalJson({
        domain: "spaghedag.hook-executor/1",
        kind: "host_interpreter_argv",
        token: "node",
        executableSha256: host.executableSha256,
        scriptPath,
        scriptSha256: script.sha256,
        argv: hook.executor.argv,
      })),
      explicitShellTrustRequired: false,
    };
  }
  const relative = normalizedBundlePath(executable);
  const manifest = relative ? revision.files.find((file) => file.path === relative) : undefined;
  if (!relative || !manifest || !manifest.executable) {
    throw new PluginContractError(
      "plugin_hook_executor_unsupported",
      "Hook argv executable must be a captured executable bundle file or the pinned node interpreter token",
      409,
    );
  }
  const bytes = readExtensionBlob(manifest.sha256);
  if (bytes.byteLength !== manifest.bytes || sha256(bytes) !== manifest.sha256) {
    throw new PluginContractError("plugin_hook_executor_corrupt", "Hook executable failed immutable byte verification", 409);
  }
  let interpreter: { label: string; executableSha256: string } | undefined;
  if (bytes.subarray(0, 2).toString("ascii") === "#!") {
    const end = bytes.indexOf(0x0a);
    const line = bytes.subarray(2, end < 0 ? Math.min(bytes.byteLength, 4_096) : end).toString("utf8").trim();
    if (!line || line.includes("\u0000") || /\s/.test(line) || line === "/usr/bin/env" || line.startsWith("/usr/bin/env ")) {
      throw new PluginContractError("plugin_hook_shebang_unsupported", "Hook shebang must bind one absolute interpreter without arguments", 409);
    }
    if (!path.isAbsolute(line)) {
      throw new PluginContractError("plugin_hook_shebang_unsupported", "Hook shebang interpreter must be absolute", 409);
    }
    interpreter = digestHostExecutable(line);
  }
  const identityDigest = sha256(canonicalJson({
    domain: "spaghedag.hook-executor/1",
    kind: "bundle_argv",
    executableSha256: manifest.sha256,
    interpreter,
    argv: hook.executor.argv,
  }));
  return {
    kind: "bundle_argv",
    label: path.posix.basename(relative),
    executableSha256: manifest.sha256,
    ...(interpreter ? { interpreter } : {}),
    identityDigest,
    explicitShellTrustRequired: false,
  };
}

function taskHookPlan(
  taskId: string,
  entries: PluginCatalogEntry[],
  sourcePluginDigest: string,
): TaskHookPlan {
  const planned: TaskHookPlanEntry[] = [];
  for (const entry of [...entries].sort((left, right) => left.pluginId.localeCompare(right.pluginId))) {
    const trusted = new Set(entry.hookTrust.bindings
      .filter((binding) => binding.trusted)
      .map((binding) => `${binding.hookId}:${binding.hookDefinitionDigest}`));
    const trustDigest = sha256(canonicalJson({
      state: entry.hookTrust.state,
      bindings: entry.hookTrust.bindings.map((binding) => ({
        hookId: binding.hookId,
        hookDefinitionDigest: binding.hookDefinitionDigest,
        trusted: binding.trusted,
      })),
    }));
    for (const hook of [...entry.hookDefinitions].sort((left, right) => left.hookId.localeCompare(right.hookId))) {
      const isTrusted = trusted.has(`${hook.hookId}:${hook.definitionDigest}`);
      let support: TaskHookPlanEntry["support"] = !hook.valid ? "invalid" : !isTrusted ? "untrusted" : "unsupported_executor";
      let executor: TaskHookExecutorBinding | undefined;
      let reason = !hook.valid
        ? "Hook definition failed install-time validation"
        : !isTrusted ? "Hook definition is not trusted for this exact revision" : undefined;
      if (hook.valid && isTrusted) {
        if (hook.event === "PreCompact" || hook.event === "PostCompact") {
          reason = "Compaction hooks are unavailable until command acceptance and post-commit obligation share one crash-exact journal";
        } else {
          const missingEnvironment = hook.environmentReferences.filter((name) => !process.env[name]);
          if (hook.required && missingEnvironment.length > 0) {
            throw new PluginContractError(
              "plugin_required_hook_environment_unavailable",
              "A required hook environment reference is unavailable at task admission",
              409,
            );
          }
        }
        if (hook.event === "PreCompact" || hook.event === "PostCompact") {
          // Explicitly unsupported above; never bind an executor that cannot
          // be invoked at a crash-exact command boundary.
        } else if (process.platform === "win32") {
          reason = "Executable hooks are unsupported on Windows until descendant process-tree termination is proven";
        } else {
          try {
            executor = bindHookExecutor(entry, hook);
            support = "ready";
          } catch (error) {
            reason = error instanceof PluginContractError ? error.message : "Hook executor could not be bound";
          }
        }
      }
      if (hook.required && support !== "ready") {
        throw new PluginContractError(
          support === "untrusted" ? "plugin_required_hook_untrusted" : "plugin_required_hook_unavailable",
          "A required hook is not trusted and execution-ready for this task",
          409,
        );
      }
      planned.push({
        frozenOrder: planned.length,
        pluginId: entry.pluginId,
        revisionId: entry.revisionId,
        bundleSha256: entry.bundleSha256,
        hookId: hook.hookId,
        hookDefinitionDigest: hook.definitionDigest,
        trustDigest,
        event: hook.event as PluginLifecycleEvent,
        matcher: { grammar: "exact-or-star-v1", ...(hook.matcher ? { value: hook.matcher } : {}) },
        required: hook.required,
        trust: isTrusted ? "trusted" : "untrusted",
        ...(executor ? { executor } : {}),
        environmentReferenceNames: [...hook.environmentReferences],
        timeoutMs: hook.timeoutMs,
        maxOutputBytes: hook.maxOutputBytes,
        maxContextBytes: hook.maxContextBytes,
        support,
        ...(reason ? { reason } : {}),
      });
    }
  }
  if (planned.length > TASK_HOOK_LIMITS.maxEntries) {
    throw new PluginContractError("plugin_hook_plan_limit", "Selected plugin hook plan exceeds its exact entry limit", 409);
  }
  const planEvidence = {
    domain: "spaghedag.task-hook-plan/1",
    sourcePluginDigest,
    reducerVersion: "spaghedag.hook-reducer/1" as const,
    entries: planned,
    coverage: TASK_HOOK_COVERAGE,
    limits: TASK_HOOK_LIMITS,
    capabilities: TASK_HOOK_CAPABILITIES,
  };
  return {
    protocol: "spaghedag.task-hooks",
    version: 1,
    frozen: true,
    taskId,
    sourcePluginDigest,
    hookPlanDigest: sha256(canonicalJson(planEvidence)),
    reducerVersion: "spaghedag.hook-reducer/1",
    entries: planned,
    coverage: TASK_HOOK_COVERAGE.map((item) => ({ ...item, controls: [...item.controls] })),
    limits: { ...TASK_HOOK_LIMITS },
    capabilities: { ...TASK_HOOK_CAPABILITIES },
  };
}

export function resolveTaskPlugins(input: {
  taskId: string;
  projectId?: string;
  selection?: unknown;
  capturedAt?: number;
}): {
  catalog: FrozenTaskPluginCatalog;
  extensionDefinitions: PluginRevisionMaterialization["extensionDefinitions"];
  mcpEntries: McpServerEntry[];
} {
  const resolved = resolvePluginSelection({ projectId: input.projectId, selection: input.selection });
  const parsedSelection = parsePluginSelection(input.selection);
  const capturedAt = input.capturedAt ?? Date.now();
  const byId = new Map(resolved.catalog.entries.map((entry) => [entry.pluginId, entry]));
  const extensionDefinitions: PluginRevisionMaterialization["extensionDefinitions"] = [];
  const mcpEntries: McpServerEntry[] = [];
  const revisions: FrozenTaskPluginCatalog["revisions"] = [];
  const selectedEntries: PluginCatalogEntry[] = [];
  const warnings: PluginDiagnostic[] = [];
  for (const pluginId of resolved.pluginIds) {
    const entry = byId.get(pluginId);
    if (!entry || !entry.enabled) {
      throw new PluginContractError(entry ? "plugin_disabled" : "plugin_not_found", "Selected plugin is unavailable", 409);
    }
    if (entry.scope === "project" && entry.projectId !== input.projectId) {
      throw new PluginContractError("plugin_project_untrusted", "Selected project plugin does not belong to this trusted project", 403);
    }
    selectedEntries.push(entry);
    const materialization = verifiedMaterialization(entry);
    extensionDefinitions.push(...materialization.extensionDefinitions.map((definition) => structuredClone(definition)));
    mcpEntries.push(...materialization.mcpDefinitions.map((definition) => pluginMcpEntry(definition, capturedAt)));
    const trusted = new Set(entry.hookTrust.trustedHookIds);
    const trustDigest = sha256(canonicalJson({
      state: entry.hookTrust.state,
      bindings: entry.hookTrust.bindings.map((binding) => ({
        hookId: binding.hookId,
        hookDefinitionDigest: binding.hookDefinitionDigest,
        trusted: binding.trusted,
      })),
    }));
    const components = entry.components.map((component) => {
      if (component.kind === "skill" || component.kind === "command") {
        return {
          componentId: component.componentId,
          kind: component.kind,
          definitionSha256: component.definitionSha256,
          status: "materialized" as const,
          extensionId: component.componentId,
        };
      }
      if (component.kind === "mcp") {
        return {
          componentId: component.componentId,
          kind: component.kind,
          definitionSha256: component.definitionSha256,
          status: "materialized" as const,
          mcpServerId: component.componentId,
        };
      }
      if (component.kind === "agent-profile"
        && materialization.parserVersion === "spaghedag.plugin-components/2"
        && materialization.agentProfileDefinitions.some((definition) => definition.componentId === component.componentId)) {
        return {
          componentId: component.componentId,
          kind: component.kind,
          definitionSha256: component.definitionSha256,
          status: "materialized" as const,
        };
      }
      const reason = component.kind === "hook"
        ? component.support === "unsupported" ? "invalid" as const
          : trusted.has(component.componentId) ? "execution_unsupported" as const : "untrusted" as const
        : "execution_unsupported" as const;
      if (component.kind === "agent-profile") {
        warnings.push(diagnostic(
          "plugin_agent_profile_materialization_unavailable",
          "warning",
          `Agent profile ${component.componentId} predates portable normalized materialization`,
          { componentId: component.componentId },
        ));
      }
      return {
        componentId: component.componentId,
        kind: component.kind,
        definitionSha256: component.definitionSha256,
        status: "skipped" as const,
        reason,
      };
    }).sort((left, right) => left.componentId.localeCompare(right.componentId));
    revisions.push({
      pluginId: entry.pluginId,
      revisionId: entry.revisionId,
      bundleSha256: entry.bundleSha256,
      format: entry.format,
      scope: entry.scope,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      enabledAtCapture: true,
      componentDigest: materialization.componentDigest,
      hookDigest: entry.hookDigest,
      trustDigest,
      materializationDigest: materialization.materializationDigest,
      trustedHookIds: [...trusted].sort(),
      components,
    });
  }
  extensionDefinitions.sort((left, right) => left.componentId.localeCompare(right.componentId));
  mcpEntries.sort((left, right) => left.serverId.localeCompare(right.serverId));
  revisions.sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  const sourcePluginDigest = sha256(canonicalJson({
    domain: "spaghedag.task-plugin-source/1",
    sourceCatalogRevision: resolved.catalog.revision,
    sourceCatalogDigest: resolved.catalog.digest,
    selectionMode: parsedSelection?.mode ?? "default_none",
    selectedPluginIds: [...resolved.pluginIds],
    revisions: revisions.map((revision) => ({
      pluginId: revision.pluginId,
      revisionId: revision.revisionId,
      bundleSha256: revision.bundleSha256,
      componentDigest: revision.componentDigest,
      hookDigest: revision.hookDigest,
      trustDigest: revision.trustDigest,
      materializationDigest: revision.materializationDigest,
      trustedHookIds: revision.trustedHookIds,
    })),
  }));
  const hooks = taskHookPlan(input.taskId, selectedEntries, sourcePluginDigest);
  const plannedById = new Map(hooks.entries.map((hook) => [`${hook.pluginId}:${hook.hookId}`, hook]));
  for (const revision of revisions) {
    revision.components = revision.components.map((component) => {
      if (component.kind !== "hook") return component;
      const planned = plannedById.get(`${revision.pluginId}:${component.componentId}`);
      if (planned?.support === "ready") {
        return {
          componentId: component.componentId,
          kind: component.kind,
          definitionSha256: component.definitionSha256,
          status: "planned" as const,
        };
      }
      return {
        componentId: component.componentId,
        kind: component.kind,
        definitionSha256: component.definitionSha256,
        status: "skipped" as const,
        reason: planned?.support === "untrusted" ? "untrusted" as const
          : planned?.support === "invalid" ? "invalid" as const
            : "execution_unsupported" as const,
      };
    });
  }
  for (const hook of hooks.entries) {
    if (hook.support === "ready") continue;
    warnings.push(diagnostic(
      hook.support === "untrusted" ? "plugin_hook_untrusted"
        : hook.support === "invalid" ? "plugin_hook_invalid"
          : "plugin_hook_executor_unsupported",
      "warning",
      `Hook ${hook.hookId} was not planned (${hook.support})`,
      { componentId: hook.hookId },
    ));
  }
  const base = {
    protocol: "spaghedag.task-plugins" as const,
    version: 1 as const,
    frozen: true as const,
    coverage: "selected_only" as const,
    taskId: input.taskId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    capturedAt,
    sourceCatalogRevision: resolved.catalog.revision,
    sourceCatalogDigest: resolved.catalog.digest,
    sourcePluginDigest,
    selectionMode: parsedSelection?.mode ?? "default_none" as const,
    selectedPluginIds: [...resolved.pluginIds],
    revisions,
    materializedExtensionIds: extensionDefinitions.map((definition) => definition.componentId),
    materializedMcpServerIds: mcpEntries.map((entry) => entry.serverId),
    hooks,
    warnings: warnings.slice(0, PLUGIN_LIMITS.maxDiagnostics),
    capabilities: { ...TASK_PLUGIN_CAPABILITIES },
  };
  const { taskId: _taskId, capturedAt: _capturedAt, ...digestEvidence } = base;
  const { taskId: _hookTaskId, ...hookDigestEvidence } = digestEvidence.hooks;
  const catalog: FrozenTaskPluginCatalog = {
    ...base,
    digest: sha256(canonicalJson({
      domain: "spaghedag.task-plugin-snapshot/2",
      ...digestEvidence,
      hooks: hookDigestEvidence,
    })),
  };
  return { catalog, extensionDefinitions, mcpEntries };
}

export function taskPluginCatalogView(run: RunRecord): FrozenTaskPluginCatalog | LegacyTaskPluginCatalog {
  if (run.plugins) return {
    ...structuredClone(run.plugins),
    taskId: run.id,
    frozen: true,
    hooks: { ...structuredClone(run.plugins.hooks), taskId: run.id },
  };
  const base = {
    protocol: "spaghedag.task-plugins" as const,
    version: 1 as const,
    frozen: false as const,
    coverage: "legacy_unavailable" as const,
    taskId: run.id,
    capturedAt: run.startedAt,
    selectionMode: "legacy_unavailable" as const,
    selectedPluginIds: [] as [],
    revisions: [] as [],
    materializedExtensionIds: [] as [],
    materializedMcpServerIds: [] as [],
    hooks: {
      protocol: "spaghedag.task-hooks" as const,
      version: 1 as const,
      frozen: false as const,
      taskId: run.id,
      hookPlanDigest: sha256(canonicalJson({
        domain: "spaghedag.task-hook-plan-unavailable/1",
        reason: "legacy_snapshot_unavailable",
      })),
      reducerVersion: "spaghedag.hook-reducer/1" as const,
      entries: [] as [],
      coverage: TASK_HOOK_COVERAGE.map((item) => ({ ...item, controls: [...item.controls] })),
      limits: { ...TASK_HOOK_LIMITS },
      capabilities: { ...TASK_HOOK_CAPABILITIES, execution: "unsupported" as const },
      reason: "legacy_snapshot_unavailable" as const,
    },
    warnings: [diagnostic(
      "plugin_snapshot_unavailable",
      "warning",
      "This legacy task predates task-frozen plugin admission; no plugin selection is inferred",
    )],
    capabilities: { ...TASK_PLUGIN_CAPABILITIES, hookExecution: "unsupported" as const },
  };
  return { ...base, digest: sha256(canonicalJson(base)) };
}

export function pluginSessionConfigurationEvent(
  catalog: FrozenTaskPluginCatalog,
  extensionCatalogDigest: string,
  mcpCatalogDigest: string,
  phase: "prepared" | "activated" | "failed" = "activated",
  reason = "Selected immutable plugin revisions were materialized through frozen extension, MCP, and agent-profile catalogs; trusted hooks and graph-mounted profiles remain separately activation-bound.",
): Extract<WsEvent, { type: "plugin-session-configuration" }> {
  return {
    type: "plugin-session-configuration",
    phase,
    taskId: catalog.taskId,
    pluginDigest: catalog.digest,
    sourcePluginDigest: catalog.sourcePluginDigest,
    hookPlanDigest: catalog.hooks.hookPlanDigest,
    sourceCatalogDigest: catalog.sourceCatalogDigest,
    extensionCatalogDigest,
    mcpCatalogDigest,
    selectionMode: catalog.selectionMode,
    selectedPluginIds: [...catalog.selectedPluginIds],
    revisions: catalog.revisions.map((revision) => ({
      pluginId: revision.pluginId,
      revisionId: revision.revisionId,
      bundleSha256: revision.bundleSha256,
      componentDigest: revision.componentDigest,
      hookDigest: revision.hookDigest,
      trustDigest: revision.trustDigest,
      materializationDigest: revision.materializationDigest,
    })),
    materializedExtensionIds: [...catalog.materializedExtensionIds],
    materializedMcpServerIds: [...catalog.materializedMcpServerIds],
    plannedHookIds: catalog.hooks.entries
      .filter((entry) => entry.support === "ready")
      .map((entry) => entry.hookId),
    skippedComponents: catalog.revisions.flatMap((revision) => revision.components.flatMap((component) =>
      component.status === "skipped" && (component.kind === "hook" || component.kind === "agent-profile")
        ? [{ componentId: component.componentId, kind: component.kind, reason: component.reason ?? "not_materializable" }]
        : [])),
    capabilities: { ...catalog.capabilities },
    reason,
    ts: Date.now(),
  };
}
