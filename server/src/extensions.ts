import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { ATTACHMENTS_DIR } from "./config.js";
import type {
  ExecutionRuntime,
  ExtensionAliasResolution,
  ExtensionArgumentDialect,
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionConflict,
  ExtensionDiagnostic,
  ExtensionExplicitSelection,
  ExtensionExportSnapshot,
  ExtensionInvocationRecord,
  ExtensionLimits,
  ExtensionResourceManifest,
  ExtensionScope,
  ExtensionSelection,
  ExtensionSourceFormat,
  ExtensionSupport,
  ExtensionTrust,
  Graph,
  PluginBundleFileManifest,
  PluginComponentDescriptor,
  PluginComponentOwner,
  PluginFormat,
  PluginMaterializedExtensionDefinition,
  PluginScope,
  ProviderId,
  RunRecord,
  WsEvent,
} from "./types.js";

export const EXTENSION_LIMITS: ExtensionLimits = Object.freeze({
  maxEntries: 256,
  maxDescriptionChars: 1_024,
  maxEntryBytes: 256 * 1024,
  maxFilesPerBundle: 100,
  maxResourceFileBytes: 1024 * 1024,
  maxBundleBytes: 5 * 1024 * 1024,
  maxCatalogBytes: 32 * 1024 * 1024,
  maxSelectedSupportBytes: 128 * 1024,
  maxRenderedBytes: 512 * 1024,
  maxArgumentBytes: 32 * 1024,
  maxImplicitInvocations: 2,
});

const MAX_DIAGNOSTICS = 512;
const MAX_SCAN_ENTRIES = 20_000;
const ZERO_SHA256 = "0".repeat(64);
const EXTENSION_BEGIN = "===== BEGIN SPAGHEDAG FROZEN EXTENSION PAYLOAD =====";
const EXTENSION_END = "===== END SPAGHEDAG FROZEN EXTENSION PAYLOAD =====";
const TASK_PROMPT_BEGIN = "===== BEGIN RAW TASK PROMPT =====";
const TASK_PROMPT_END = "===== END RAW TASK PROMPT =====";
const ARGUMENT_ENGINE = "spaghedag.arguments/1" as const;
const METADATA_BUDGET_BYTES = 8_000;
const MAX_BUNDLE_SCAN_ENTRIES = 2_000;
const MAX_BUNDLE_DEPTH = 16;
const MAX_RESOURCE_PATH_BYTES = 1_024;

const SOURCE_FORMATS = new Set<ExtensionSourceFormat>([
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

const IMPLICIT_STOP_WORDS = new Set([
  "about", "after", "again", "also", "before", "being", "build", "could", "from", "have",
  "into", "make", "more", "need", "only", "other", "should", "skill", "task", "that", "their",
  "these", "this", "those", "through", "using", "when", "where", "which", "with", "workflow",
  "would", "your",
]);

interface DiscoveryRoot {
  directory: string;
  containmentRoot: string;
  rootKey: string;
  displayPrefix: string;
  appliesTo: string;
  scope: ExtensionScope;
  trust: ExtensionTrust;
  kind: "skill" | "command";
  sourceFormat: ExtensionSourceFormat;
  allowFlatSkills?: boolean;
}

interface ExtensionCandidate {
  root: DiscoveryRoot;
  sourceRelativePath: string;
  entryPath: string;
  bundleRoot: string;
  fallbackName: string;
  displayPath: string;
  sourceId: string;
  bundleIdentity: string;
  identityOverride?: { sourceId: string; id: string };
}

interface ParsedFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
  bodyBytes: Buffer;
  diagnostics: ExtensionDiagnostic[];
  hasFrontmatter: boolean;
}

interface DeclaredArguments {
  names: string[];
  invalid: string[];
}

export interface ResolveExtensionOptions {
  cwd: string;
  taskId?: string;
  frozen?: boolean;
  projectTrusted?: boolean;
  workspaceLabel?: string;
  capturedAt?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  adminRoot?: string;
  limits?: Partial<ExtensionLimits>;
  maxScanEntries?: number;
}

export interface ResolveExtensionInvocationOptions {
  catalog: ExtensionCatalog;
  prompt: string;
  associationId: string;
  selection?: ExtensionSelection;
  createdAt?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PreparedExtensionDispatch {
  prompt: string;
  event: Extract<WsEvent, { type: "extension-catalog-delivery" }>;
  logicalPayloadSha256: string;
}

export class ExtensionContractError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = "ExtensionContractError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function selectionObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", `${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

/** Strict public-wire parser shared by command-v1 and legacy REST admission. */
export function parseExtensionSelection(value: unknown): ExtensionSelection {
  const source = selectionObject(value, "extensions");
  const unknown = Object.keys(source).filter((key) =>
    !["explicit", "implicit", "expectedCatalogDigest"].includes(key));
  if (unknown.length > 0) {
    throw new ExtensionContractError(
      "EXTENSION_SELECTION_INVALID",
      `Unknown extensions field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}.`,
    );
  }
  if (!Array.isArray(source.explicit)) {
    throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "extensions.explicit must be an array.");
  }
  if (source.explicit.length > 32) {
    throw new ExtensionContractError("EXTENSION_SELECTION_LIMIT", "At most 32 explicit extensions may be selected per turn.");
  }
  const explicit = source.explicit.map((raw, index): ExtensionExplicitSelection => {
    const item = selectionObject(raw, `extensions.explicit[${index}]`);
    const itemUnknown = Object.keys(item).filter((key) => !["extensionId", "argsRaw"].includes(key));
    if (itemUnknown.length > 0) {
      throw new ExtensionContractError(
        "EXTENSION_SELECTION_INVALID",
        `Unknown explicit selection field${itemUnknown.length === 1 ? "" : "s"}: ${itemUnknown.join(", ")}.`,
      );
    }
    if (typeof item.extensionId !== "string" || !/^ext_[0-9a-f]{64}$/.test(item.extensionId)) {
      throw new ExtensionContractError(
        "EXTENSION_SELECTION_INVALID",
        `extensions.explicit[${index}].extensionId must be a canonical ext_<sha256> ID.`,
      );
    }
    if (item.argsRaw !== undefined && typeof item.argsRaw !== "string") {
      throw new ExtensionContractError(
        "EXTENSION_SELECTION_INVALID",
        `extensions.explicit[${index}].argsRaw must be a string.`,
      );
    }
    if (typeof item.argsRaw === "string" && Buffer.byteLength(item.argsRaw) > EXTENSION_LIMITS.maxArgumentBytes) {
      throw new ExtensionContractError(
        "EXTENSION_ARGUMENT_LIMIT",
        `extensions.explicit[${index}].argsRaw exceeds ${EXTENSION_LIMITS.maxArgumentBytes} bytes.`,
      );
    }
    return {
      extensionId: item.extensionId,
      ...(typeof item.argsRaw === "string" ? { argsRaw: item.argsRaw } : {}),
    };
  });
  if (source.implicit !== "allow" && source.implicit !== "deny") {
    throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "extensions.implicit must be allow or deny.");
  }
  if (source.expectedCatalogDigest !== undefined
    && (typeof source.expectedCatalogDigest !== "string"
      || !/^[0-9a-f]{64}$/.test(source.expectedCatalogDigest))) {
    throw new ExtensionContractError(
      "EXTENSION_SELECTION_INVALID",
      "extensions.expectedCatalogDigest must be a lowercase SHA-256 value.",
    );
  }
  return {
    explicit,
    implicit: source.implicit,
    ...(typeof source.expectedCatalogDigest === "string"
      ? { expectedCatalogDigest: source.expectedCatalogDigest }
      : {}),
  };
}

function sha256(value: crypto.BinaryLike): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value !== "object" || value === null) return value;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(source).sort().map((key) => [key, canonicalJson(source[key])]),
  );
}

function digestJson(value: unknown): string {
  return sha256(JSON.stringify(canonicalJson(value)));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function posix(value: string): string {
  return value.split(path.sep).join("/");
}

function safeText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "�");
}

function safeSegment(value: string): string {
  return safeText(value).replaceAll("\\", "/").replace(/^\/+/, "");
}

function portablePathSegment(value: string): boolean {
  return value.length > 0
    && value !== "."
    && value !== ".."
    && !/[\\\u0000-\u001f\u007f]/.test(value);
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === ""
    || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const value = (error as { code?: unknown }).code;
    if (typeof value === "string" && /^[A-Z0-9_]+$/.test(value)) return value;
  }
  return "UNREADABLE";
}

function descriptorLinkRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.SPAGHEDAG_TEST_DISABLE_SECURE_CAPTURE === "1") return [];
  return ["/proc/self/fd", "/dev/fd"].filter((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
}

function diagnostic(
  code: string,
  severity: ExtensionDiagnostic["severity"],
  message: string,
  detail: Partial<Pick<ExtensionDiagnostic, "extensionId" | "displayPath">> = {},
): ExtensionDiagnostic {
  return { code, severity, message: safeText(message), ...detail };
}

function pushDiagnostic(target: ExtensionDiagnostic[], value: ExtensionDiagnostic): void {
  if (target.length < MAX_DIAGNOSTICS - 1) {
    target.push(value);
  } else if (target.length === MAX_DIAGNOSTICS - 1) {
    target.push(diagnostic(
      "EXTENSION_DIAGNOSTIC_LIMIT",
      "warning",
      "Additional extension diagnostics were omitted at the diagnostic limit.",
    ));
  }
}

function normalizedLimits(override: Partial<ExtensionLimits> | undefined): ExtensionLimits {
  const value = { ...EXTENSION_LIMITS, ...override };
  return Object.fromEntries(Object.entries(value).map(([key, raw]) => [
    key,
    Math.max(1, Math.floor(Number(raw))),
  ])) as unknown as ExtensionLimits;
}

function extensionConfigDirectory(env: NodeJS.ProcessEnv, homeDir: string): string {
  const base = env.SPAGHEDAG_CONFIG_HOME?.trim()
    || env.XDG_CONFIG_HOME?.trim()
    || path.join(homeDir, ".config");
  return path.resolve(base, "spaghedag");
}

function ancestorDirectories(cwd: string, boundary: string): string[] {
  const directories: string[] = [];
  let cursor = cwd;
  while (true) {
    directories.push(cursor);
    if (cursor === boundary) break;
    const parent = path.dirname(cursor);
    if (parent === cursor || !within(boundary, parent)) break;
    cursor = parent;
  }
  return directories;
}

function projectLabel(boundary: string, directory: string, suffix: string): string {
  const relative = posix(path.relative(boundary, directory));
  return `project:${relative ? `${safeSegment(relative)}/` : ""}${suffix}`;
}

function makeRoot(input: Omit<DiscoveryRoot, "directory" | "containmentRoot"> & {
  directory: string;
  containmentRoot: string;
}): DiscoveryRoot {
  return {
    ...input,
    directory: path.resolve(input.directory),
    containmentRoot: path.resolve(input.containmentRoot),
  };
}

function discoveryRoots(options: ResolveExtensionOptions, root: string): DiscoveryRoot[] {
  const env = options.env ?? process.env;
  const home = path.resolve(options.homeDir ?? os.homedir());
  const config = extensionConfigDirectory(env, home);
  // A registered project grants trust only to its exact canonical root. A
  // parent Git repository is metadata, not authority over sibling/parent files.
  const boundary = root;
  const ancestors = ancestorDirectories(root, boundary);
  const trustedProject = options.projectTrusted === true;
  const projectTrust: ExtensionTrust = trustedProject ? "trusted" : "untrusted";
  const roots: DiscoveryRoot[] = [];
  const add = (entry: DiscoveryRoot): void => {
    if (!SOURCE_FORMATS.has(entry.sourceFormat)) return;
    roots.push(entry);
  };

  add(makeRoot({
    directory: path.join(config, "skills"),
    containmentRoot: config,
    rootKey: "user:spaghedag:skills",
    displayPrefix: "user:.config/spaghedag/skills",
    appliesTo: "*",
    scope: "user",
    trust: "trusted",
    kind: "skill",
    sourceFormat: "spaghedag-skill-v1",
  }));
  add(makeRoot({
    directory: path.join(config, "commands"),
    containmentRoot: config,
    rootKey: "user:spaghedag:commands",
    displayPrefix: "user:.config/spaghedag/commands",
    appliesTo: "*",
    scope: "user",
    trust: "trusted",
    kind: "command",
    sourceFormat: "spaghedag-command-v1",
  }));

  const projectNative = path.join(boundary, ".spaghedag");
  add(makeRoot({
    directory: path.join(projectNative, "skills"),
    containmentRoot: boundary,
    rootKey: "project:.spaghedag:skills",
    displayPrefix: "project:.spaghedag/skills",
    appliesTo: ".",
    scope: "project",
    trust: projectTrust,
    kind: "skill",
    sourceFormat: "spaghedag-skill-v1",
  }));
  add(makeRoot({
    directory: path.join(projectNative, "commands"),
    containmentRoot: boundary,
    rootKey: "project:.spaghedag:commands",
    displayPrefix: "project:.spaghedag/commands",
    appliesTo: ".",
    scope: "project",
    trust: projectTrust,
    kind: "command",
    sourceFormat: "spaghedag-command-v1",
  }));

  for (const directory of ancestors) {
    const relative = posix(path.relative(boundary, directory)) || ".";
    add(makeRoot({
      directory: path.join(directory, ".agents", "skills"),
      containmentRoot: boundary,
      rootKey: `project:${relative}:.agents:skills`,
      displayPrefix: projectLabel(boundary, directory, ".agents/skills"),
      appliesTo: relative,
      scope: "project",
      trust: projectTrust,
      kind: "skill",
      sourceFormat: "agents-skill-v1",
    }));
  }

  add(makeRoot({
    directory: path.join(home, ".agents", "skills"),
    containmentRoot: home,
    rootKey: "user:.agents:skills",
    displayPrefix: "user:.agents/skills",
    appliesTo: "*",
    scope: "user",
    trust: "trusted",
    kind: "skill",
    sourceFormat: "agents-skill-v1",
  }));

  const admin = path.resolve(options.adminRoot ?? "/etc");
  for (const [relative, format] of [
    ["codex/skills", "agents-skill-v1"],
    ["spaghedag/skills", "spaghedag-skill-v1"],
  ] as const) {
    add(makeRoot({
      directory: path.join(admin, ...relative.split("/")),
      containmentRoot: admin,
      rootKey: `admin:${relative}`,
      displayPrefix: `admin:${relative}`,
      appliesTo: "*",
      scope: "admin",
      trust: "managed",
      kind: "skill",
      sourceFormat: format,
    }));
  }
  add(makeRoot({
    directory: path.join(admin, "spaghedag", "commands"),
    containmentRoot: admin,
    rootKey: "admin:spaghedag:commands",
    displayPrefix: "admin:spaghedag/commands",
    appliesTo: "*",
    scope: "admin",
    trust: "managed",
    kind: "command",
    sourceFormat: "spaghedag-command-v1",
  }));

  const userCompatibility: Array<{
    relative: string;
    kind: "skill" | "command";
    format: ExtensionSourceFormat;
    allowFlatSkills?: boolean;
  }> = [
    { relative: ".codex/prompts", kind: "command", format: "codex-prompt-v1" },
    { relative: ".claude/skills", kind: "skill", format: "claude-skill-v1" },
    { relative: ".claude/commands", kind: "command", format: "claude-command-v1" },
    { relative: ".zcode/skills", kind: "skill", format: "zcode-skill-v1" },
    { relative: ".zcode/commands", kind: "command", format: "zcode-command-v1" },
  ];
  for (const entry of userCompatibility) {
    add(makeRoot({
      directory: path.join(home, ...entry.relative.split("/")),
      containmentRoot: home,
      rootKey: `user:${entry.relative}:${entry.kind}`,
      displayPrefix: `user:${entry.relative}`,
      appliesTo: "*",
      scope: "user",
      trust: "trusted",
      kind: entry.kind,
      sourceFormat: entry.format,
      ...(entry.allowFlatSkills ? { allowFlatSkills: true } : {}),
    }));
  }

  const configuredKimiHome = env.KIMI_CODE_HOME?.trim();
  const defaultKimiHome = path.resolve(home, ".kimi-code");
  const kimiHome = path.resolve(configuredKimiHome || defaultKimiHome);
  const kimiUsesDefaultHome = kimiHome === defaultKimiHome;
  for (const [kind, format] of [
    ["skill", "kimi-skill-v1"],
    ["command", "kimi-command-v1"],
  ] as const) {
    add(makeRoot({
      directory: path.join(kimiHome, `${kind}s`),
      containmentRoot: kimiHome,
      rootKey: `user:kimi-home:${kind}s`,
      displayPrefix: kimiUsesDefaultHome
        ? `user:.kimi-code/${kind}s`
        : `user:KIMI_CODE_HOME/${kind}s`,
      appliesTo: "*",
      scope: "user",
      trust: "trusted",
      kind,
      sourceFormat: format,
      ...(kind === "skill" ? { allowFlatSkills: true } : {}),
    }));
  }

  if (trustedProject) {
    for (const directory of ancestors) {
      const relative = posix(path.relative(boundary, directory)) || ".";
      for (const vendor of ["claude", "kimi-code", "zcode"] as const) {
        if (vendor === "kimi-code" && directory !== boundary) continue;
        const prefix = vendor === "claude" ? ".claude" : vendor === "kimi-code" ? ".kimi-code" : ".zcode";
        const formatPrefix = vendor === "kimi-code" ? "kimi" : vendor;
        const skillFormat = `${formatPrefix}-skill-v1` as ExtensionSourceFormat;
        const commandFormat = `${formatPrefix}-command-v1` as ExtensionSourceFormat;
        add(makeRoot({
          directory: path.join(directory, prefix, "skills"),
          containmentRoot: boundary,
          rootKey: `project:${relative}:${prefix}:skills`,
          displayPrefix: projectLabel(boundary, directory, `${prefix}/skills`),
          appliesTo: relative,
          scope: "project",
          trust: "trusted",
          kind: "skill",
          sourceFormat: skillFormat,
          ...(vendor === "kimi-code" ? { allowFlatSkills: true } : {}),
        }));
        add(makeRoot({
          directory: path.join(directory, prefix, "commands"),
          containmentRoot: boundary,
          rootKey: `project:${relative}:${prefix}:commands`,
          displayPrefix: projectLabel(boundary, directory, `${prefix}/commands`),
          appliesTo: relative,
          scope: "project",
          trust: "trusted",
          kind: "command",
          sourceFormat: commandFormat,
        }));
      }
    }
  }

  return roots.sort((left, right) => compareText(left.rootKey, right.rootKey));
}

function validateDiscoveryRoot(root: DiscoveryRoot, warnings: ExtensionDiagnostic[]): string | undefined {
  let state: fs.Stats;
  try {
    state = fs.lstatSync(root.directory);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      pushDiagnostic(warnings, diagnostic(
        "EXTENSION_ROOT_UNREADABLE",
        "warning",
        `Could not read extension root ${root.displayPrefix} (${errorCode(error)}).`,
        { displayPath: root.displayPrefix },
      ));
    }
    return undefined;
  }
  if (!state.isDirectory() && !state.isSymbolicLink()) {
    pushDiagnostic(warnings, diagnostic(
      "EXTENSION_ROOT_NOT_DIRECTORY",
      "warning",
      `Skipped non-directory extension root ${root.displayPrefix}.`,
      { displayPath: root.displayPrefix },
    ));
    return undefined;
  }
  let real: string;
  try {
    real = fs.realpathSync(root.directory);
  } catch (error) {
    pushDiagnostic(warnings, diagnostic(
      "EXTENSION_ROOT_UNRESOLVED",
      "warning",
      `Could not resolve extension root ${root.displayPrefix} (${errorCode(error)}).`,
      { displayPath: root.displayPrefix },
    ));
    return undefined;
  }
  let containment: string;
  try {
    containment = fs.realpathSync(root.containmentRoot);
  } catch {
    containment = path.resolve(root.containmentRoot);
  }
  if (!within(containment, real)) {
    pushDiagnostic(warnings, diagnostic(
      "EXTENSION_ROOT_ESCAPE",
      "error",
      `Extension root ${root.displayPrefix} resolves outside its trusted scope.`,
      { displayPath: root.displayPrefix },
    ));
    return undefined;
  }
  try {
    if (!fs.statSync(real).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return real;
}

function sourceIdentity(root: DiscoveryRoot, relativePath: string): { sourceId: string; id: string } {
  const sourceId = sha256(JSON.stringify({
    root: root.rootKey,
    kind: root.kind,
    sourceFormat: root.sourceFormat,
    relativePath: posix(relativePath),
  }));
  return { sourceId, id: `ext_${sourceId}` };
}

function discoverCandidates(
  roots: DiscoveryRoot[],
  warnings: ExtensionDiagnostic[],
  maxScanEntries: number,
): ExtensionCandidate[] {
  const candidates: ExtensionCandidate[] = [];
  const seen = new Set<string>();
  const seenPhysicalRoots = new Set<string>();
  let scanned = 0;
  for (const root of roots) {
    const directory = validateDiscoveryRoot(root, warnings);
    if (!directory) continue;
    const physicalRootKey = `${directory}\u0000${root.kind}\u0000${root.sourceFormat}`;
    if (seenPhysicalRoots.has(physicalRootKey)) continue;
    seenPhysicalRoots.add(physicalRootKey);
    if (root.kind === "command") {
      const queue: Array<{ directory: string; relative: string }> = [{ directory, relative: "" }];
      let containment: string;
      let rootState: fs.Stats;
      try {
        containment = fs.realpathSync(root.containmentRoot);
        rootState = fs.statSync(directory);
      } catch (error) {
        pushDiagnostic(warnings, diagnostic(
          "EXTENSION_COMMAND_ROOT_CHANGED",
          "warning",
          `Command root ${root.displayPrefix} changed during discovery (${errorCode(error)}).`,
          { displayPath: root.displayPrefix },
        ));
        continue;
      }
      const bundleIdentity = `${rootState.dev}:${rootState.ino}`;
      while (queue.length > 0) {
        const current = queue.shift()!;
        let commandEntries: fs.Dirent[];
        try {
          const realDirectory = fs.realpathSync(current.directory);
          if (!within(containment, realDirectory) || !within(directory, realDirectory)) {
            throw new ExtensionContractError("EXTENSION_COMMAND_PATH_ESCAPE", "Nested command directory escaped its root.");
          }
          commandEntries = fs.readdirSync(realDirectory, { withFileTypes: true });
        } catch (error) {
          pushDiagnostic(warnings, diagnostic(
            "EXTENSION_COMMAND_SCAN_FAILED",
            "warning",
            `Could not scan nested commands under ${root.displayPrefix} (${errorCode(error)}).`,
            { displayPath: root.displayPrefix },
          ));
          continue;
        }
        commandEntries.sort((left, right) => compareText(left.name, right.name));
        for (const entry of commandEntries) {
          scanned += 1;
          if (scanned > maxScanEntries) {
            pushDiagnostic(warnings, diagnostic(
              "EXTENSION_SCAN_LIMIT",
              "warning",
              `Extension discovery stopped after ${maxScanEntries} root entries.`,
            ));
            return candidates.sort((left, right) => compareText(left.sourceId, right.sourceId));
          }
          if (entry.name.startsWith(".")) continue;
          if (!portablePathSegment(entry.name)) {
            pushDiagnostic(warnings, diagnostic(
              "EXTENSION_PATH_ALPHABET_INVALID",
              "warning",
              `Skipped a nested command whose filename is outside the portable path alphabet under ${root.displayPrefix}.`,
              { displayPath: root.displayPrefix },
            ));
            continue;
          }
          const relative = posix(current.relative ? `${current.relative}/${entry.name}` : entry.name);
          const absolute = path.join(current.directory, entry.name);
          let state: fs.Stats;
          try {
            state = fs.lstatSync(absolute);
          } catch {
            continue;
          }
          if (state.isSymbolicLink()) {
            pushDiagnostic(warnings, diagnostic(
              "EXTENSION_COMMAND_SYMLINK_BLOCKED",
              "warning",
              `Skipped command symlink ${root.displayPrefix}/${safeSegment(relative)}.`,
              { displayPath: `${root.displayPrefix}/${safeSegment(relative)}` },
            ));
            continue;
          }
          if (state.isDirectory()) {
            queue.push({ directory: absolute, relative });
            queue.sort((left, right) => compareText(left.relative, right.relative));
            continue;
          }
          if (!state.isFile() || !entry.name.endsWith(".md")) continue;
          const identity = sourceIdentity(root, relative);
          if (seen.has(identity.sourceId)) continue;
          seen.add(identity.sourceId);
          candidates.push({
            root,
            sourceRelativePath: relative,
            entryPath: absolute,
            bundleRoot: directory,
            // Vendor command folders organize entries but do not rewrite the
            // typed command name. The complete relative path remains in the
            // stable source identity and display provenance.
            fallbackName: path.basename(entry.name, ".md"),
            displayPath: `${root.displayPrefix}/${safeSegment(relative)}`,
            sourceId: identity.sourceId,
            bundleIdentity,
          });
        }
      }
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      pushDiagnostic(warnings, diagnostic(
        "EXTENSION_ROOT_SCAN_FAILED",
        "warning",
        `Could not scan ${root.displayPrefix} (${errorCode(error)}).`,
        { displayPath: root.displayPrefix },
      ));
      continue;
    }
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      scanned += 1;
      if (scanned > maxScanEntries) {
        pushDiagnostic(warnings, diagnostic(
          "EXTENSION_SCAN_LIMIT",
          "warning",
          `Extension discovery stopped after ${maxScanEntries} root entries.`,
        ));
        return candidates.sort((left, right) => compareText(left.sourceId, right.sourceId));
      }
      if (entry.name.startsWith(".")) continue;
      if (!portablePathSegment(entry.name)) {
        pushDiagnostic(warnings, diagnostic(
          "EXTENSION_PATH_ALPHABET_INVALID",
          "warning",
          `Skipped an extension source whose filename is outside the portable path alphabet under ${root.displayPrefix}.`,
          { displayPath: root.displayPrefix },
        ));
        continue;
      }
      let candidatePath = path.join(directory, entry.name);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(candidatePath);
      } catch (error) {
        pushDiagnostic(warnings, diagnostic(
          "EXTENSION_SOURCE_UNREADABLE",
          "warning",
          `Could not inspect ${root.displayPrefix}/${safeSegment(entry.name)} (${errorCode(error)}).`,
          { displayPath: `${root.displayPrefix}/${safeSegment(entry.name)}` },
        ));
        continue;
      }
      if (lstat.isSymbolicLink()) {
        try {
          candidatePath = fs.realpathSync(candidatePath);
          const containment = fs.realpathSync(root.containmentRoot);
          if (!within(containment, candidatePath)) {
            pushDiagnostic(warnings, diagnostic(
              "EXTENSION_SOURCE_ESCAPE",
              "error",
              `Skipped ${root.displayPrefix}/${safeSegment(entry.name)} because its symlink target escapes the trusted scope.`,
              { displayPath: `${root.displayPrefix}/${safeSegment(entry.name)}` },
            ));
            continue;
          }
          lstat = fs.lstatSync(candidatePath);
        } catch (error) {
          pushDiagnostic(warnings, diagnostic(
            "EXTENSION_SOURCE_SYMLINK_INVALID",
            "error",
            `Could not safely resolve ${root.displayPrefix}/${safeSegment(entry.name)} (${errorCode(error)}).`,
            { displayPath: `${root.displayPrefix}/${safeSegment(entry.name)}` },
          ));
          continue;
        }
      }

      let entryPath: string | undefined;
      let bundleRoot: string | undefined;
      let sourceRelativePath: string | undefined;
      if (root.kind === "skill") {
        if (lstat.isDirectory()) {
          entryPath = path.join(candidatePath, "SKILL.md");
          bundleRoot = candidatePath;
          sourceRelativePath = `${entry.name}/SKILL.md`;
        } else if (root.allowFlatSkills && lstat.isFile() && entry.name.endsWith(".md")) {
          entryPath = candidatePath;
          bundleRoot = directory;
          sourceRelativePath = entry.name;
        }
      } else if (lstat.isFile() && entry.name.endsWith(".md")) {
        entryPath = candidatePath;
        bundleRoot = directory;
        sourceRelativePath = entry.name;
      }
      if (!entryPath || !bundleRoot || !sourceRelativePath) continue;
      let bundleIdentity: string;
      try {
        const realBundle = fs.realpathSync(bundleRoot);
        const realContainment = fs.realpathSync(root.containmentRoot);
        const bundleState = fs.statSync(realBundle);
        if (!bundleState.isDirectory() || !within(realContainment, realBundle)) {
          pushDiagnostic(warnings, diagnostic(
            "EXTENSION_BUNDLE_ESCAPE",
            "error",
            `Skipped ${root.displayPrefix}/${safeSegment(entry.name)} because its bundle root is outside the trusted scope.`,
            { displayPath: `${root.displayPrefix}/${safeSegment(entry.name)}` },
          ));
          continue;
        }
        bundleIdentity = `${bundleState.dev}:${bundleState.ino}`;
      } catch (error) {
        pushDiagnostic(warnings, diagnostic(
          "EXTENSION_BUNDLE_UNRESOLVED",
          "error",
          `Could not safely resolve ${root.displayPrefix}/${safeSegment(entry.name)} (${errorCode(error)}).`,
          { displayPath: `${root.displayPrefix}/${safeSegment(entry.name)}` },
        ));
        continue;
      }
      const identity = sourceIdentity(root, sourceRelativePath);
      if (seen.has(identity.sourceId)) continue;
      seen.add(identity.sourceId);
      candidates.push({
        root,
        sourceRelativePath,
        entryPath,
        bundleRoot,
        fallbackName: root.kind === "skill" && sourceRelativePath.endsWith("/SKILL.md")
          ? path.posix.dirname(posix(sourceRelativePath)).split("/").at(-1) ?? entry.name
          : path.basename(entry.name, path.extname(entry.name)),
        displayPath: `${root.displayPrefix}/${safeSegment(sourceRelativePath)}`,
        sourceId: identity.sourceId,
        bundleIdentity,
      });
    }
  }
  return candidates.sort((left, right) => compareText(left.sourceId, right.sourceId));
}

function extensionBlobDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(
    env.SPAGHEDAG_EXTENSION_BLOB_DIR?.trim()
      || path.join(ATTACHMENTS_DIR, "extensions"),
  );
}

function blobPath(hash: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("invalid extension blob hash");
  return path.join(extensionBlobDirectory(env), hash);
}

/**
 * Shared managed content-addressed byte store. Plugin inspection reuses the
 * same descriptor-verified, immutable blob discipline; storing a blob never
 * makes an extension or plugin executable.
 */
export function writeExtensionBlob(bytes: Buffer, env: NodeJS.ProcessEnv = process.env): string {
  const hash = sha256(bytes);
  const directory = extensionBlobDirectory(env);
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new ExtensionContractError(
      "EXTENSION_BLOB_STORE_UNAVAILABLE",
      `Extension blob storage is unavailable (${errorCode(error)}).`,
      500,
    );
  }
  const destination = blobPath(hash, env);
  const acceptExisting = (): boolean => {
    try {
      if (!fs.lstatSync(destination).isFile()) return false;
    } catch {
      return false;
    }
    const existing = readExactRegularFile(destination, directory, bytes.byteLength);
    return existing.bytes !== undefined
      && existing.bytes.byteLength === bytes.byteLength
      && sha256(existing.bytes) === hash;
  };
  if (fs.existsSync(destination)) {
    if (!acceptExisting()) {
      throw new ExtensionContractError(
        "EXTENSION_BLOB_CONFLICT",
        `Content-addressed extension blob ${hash} does not match its existing bytes.`,
        500,
      );
    }
    return hash;
  }
  const temporary = `${destination}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    throw new ExtensionContractError(
      "EXTENSION_BLOB_WRITE_FAILED",
      `Extension blob write failed (${errorCode(error)}).`,
      500,
    );
  }
  try {
    fs.renameSync(temporary, destination);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // The rename may already have removed the temporary file.
    }
    if (!acceptExisting()) {
      throw new ExtensionContractError(
        "EXTENSION_BLOB_COMMIT_FAILED",
        `Extension blob commit failed (${errorCode(error)}).`,
        500,
      );
    }
  }
  return hash;
}

function freezeOrHashExtensionBlob(
  bytes: Buffer,
  env: NodeJS.ProcessEnv,
  materialize: boolean,
): string {
  return materialize ? writeExtensionBlob(bytes, env) : sha256(bytes);
}

export function readExtensionBlob(hash: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  const read = readExactRegularFile(
    blobPath(hash, env),
    extensionBlobDirectory(env),
    EXTENSION_LIMITS.maxBundleBytes,
  );
  if (!read.bytes) {
    throw new ExtensionContractError(
      "EXTENSION_BLOB_UNAVAILABLE",
      `Frozen extension blob ${hash} is unavailable (${read.code ?? "UNREADABLE"}).`,
      500,
    );
  }
  const bytes = read.bytes;
  if (sha256(bytes) !== hash) {
    throw new ExtensionContractError(
      "EXTENSION_BLOB_CORRUPT",
      `Frozen extension blob ${hash} failed content verification.`,
      500,
    );
  }
  return bytes;
}

function decodeUtf8(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function readExactRegularFile(
  absolutePath: string,
  containmentRoot: string,
  maxBytes: number,
): { bytes?: Buffer; size: number; code?: string } {
  let real: string;
  let containment: string;
  try {
    real = fs.realpathSync(absolutePath);
    containment = fs.realpathSync(containmentRoot);
    if (!within(containment, real)) return { size: 0, code: "EXTENSION_PATH_ESCAPE" };
  } catch (error) {
    return { size: 0, code: errorCode(error) === "ENOENT" ? "EXTENSION_ENTRY_MISSING" : "EXTENSION_PATH_UNREADABLE" };
  }
  let state: fs.Stats;
  try {
    state = fs.lstatSync(real);
  } catch {
    return { size: 0, code: "EXTENSION_PATH_UNREADABLE" };
  }
  if (!state.isFile()) return { size: state.size, code: "EXTENSION_PATH_NOT_REGULAR" };
  if (state.size > maxBytes) return { size: state.size, code: "EXTENSION_FILE_TOO_LARGE" };
  try {
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    const handle = fs.openSync(real, fs.constants.O_RDONLY | noFollow);
    try {
      const opened = fs.fstatSync(handle);
      if (!opened.isFile()
        || opened.size !== state.size
        || opened.dev !== state.dev
        || opened.ino !== state.ino) {
        return { size: opened.size, code: "EXTENSION_FILE_CHANGED" };
      }
      let descriptorPath: string | undefined;
      for (const root of descriptorLinkRoots()) {
        try {
          descriptorPath = fs.realpathSync(path.join(root, String(handle)));
          break;
        } catch {
          // Try the next descriptor link facility without weakening checks.
        }
      }
      if (!descriptorPath) {
        return { size: opened.size, code: "EXTENSION_FILE_DESCRIPTOR_UNVERIFIED" };
      }
      if (!within(containment, descriptorPath)) {
        return { size: opened.size, code: "EXTENSION_PATH_ESCAPE" };
      }
      const bytes = Buffer.alloc(opened.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(handle, bytes, offset, bytes.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      const finalState = fs.fstatSync(handle);
      if (offset !== bytes.length
        || finalState.size !== opened.size
        || finalState.dev !== opened.dev
        || finalState.ino !== opened.ino) {
        return { size: finalState.size, code: "EXTENSION_FILE_CHANGED" };
      }
      return { bytes, size: opened.size };
    } finally {
      fs.closeSync(handle);
    }
  } catch (error) {
    return { size: state.size, code: `EXTENSION_FILE_${errorCode(error)}` };
  }
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>));
}

function jsonRecord(value: unknown): Record<string, unknown> {
  const source = plainRecord(value);
  if (!source) return {};
  try {
    const serialized = JSON.stringify(source);
    return plainRecord(JSON.parse(serialized) as unknown) ?? {};
  } catch {
    return {};
  }
}

function parseFrontmatter(text: string, displayPath: string, requireFrontmatter: boolean): ParsedFrontmatter {
  const diagnostics: ExtensionDiagnostic[] = [];
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!/^---\s*(?:\r?\n|$)/.test(normalized)) {
    if (requireFrontmatter) {
      diagnostics.push(diagnostic(
        "EXTENSION_FRONTMATTER_MISSING",
        "error",
        "SKILL.md must start with YAML frontmatter between --- lines.",
        { displayPath },
      ));
    }
    const bytes = Buffer.from(normalized, "utf8");
    return { frontmatter: {}, body: normalized, bodyBytes: bytes, diagnostics, hasFrontmatter: false };
  }
  const lines = normalized.split(/\r?\n/);
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[index] ?? "")) {
      end = index;
      break;
    }
  }
  if (end < 0) {
    diagnostics.push(diagnostic(
      "EXTENSION_FRONTMATTER_UNCLOSED",
      "error",
      "YAML frontmatter is missing its closing --- line.",
      { displayPath },
    ));
    const bytes = Buffer.from(normalized, "utf8");
    return { frontmatter: {}, body: normalized, bodyBytes: bytes, diagnostics, hasFrontmatter: true };
  }
  const yamlText = lines.slice(1, end).join("\n");
  const body = lines.slice(end + 1).join("\n").replace(/^\n+/, "");
  const bodyBytes = Buffer.from(body, "utf8");
  const document = parseDocument(yamlText, {
    prettyErrors: false,
    uniqueKeys: true,
    merge: false,
  });
  if (document.errors.length > 0) {
    diagnostics.push(diagnostic(
      "EXTENSION_FRONTMATTER_INVALID",
      "error",
      `Invalid YAML frontmatter: ${document.errors.map((error) => error.message).join("; ")}`,
      { displayPath },
    ));
    return { frontmatter: {}, body, bodyBytes, diagnostics, hasFrontmatter: true };
  }
  let converted: unknown;
  try {
    converted = document.toJS({ maxAliasCount: 20, mapAsMap: false });
  } catch (error) {
    diagnostics.push(diagnostic(
      "EXTENSION_FRONTMATTER_UNSAFE",
      "error",
      `Could not safely materialize YAML frontmatter (${errorCode(error)}).`,
      { displayPath },
    ));
    return { frontmatter: {}, body, bodyBytes, diagnostics, hasFrontmatter: true };
  }
  const frontmatter = plainRecord(converted);
  if (!frontmatter) {
    diagnostics.push(diagnostic(
      "EXTENSION_FRONTMATTER_NOT_MAPPING",
      "error",
      "YAML frontmatter must contain a mapping.",
      { displayPath },
    ));
    return { frontmatter: {}, body, bodyBytes, diagnostics, hasFrontmatter: true };
  }
  return { frontmatter: jsonRecord(frontmatter), body, bodyBytes, diagnostics, hasFrontmatter: true };
}

interface OpenAiSkillMetadata {
  raw: Record<string, unknown>;
  allowImplicitInvocation?: boolean;
  toolDependencies: Array<Record<string, unknown>>;
  diagnostics: ExtensionDiagnostic[];
}

function parseOpenAiSkillMetadata(
  candidate: ExtensionCandidate,
  extensionId: string,
  text: string | undefined,
  present: boolean,
): OpenAiSkillMetadata {
  const empty = (): OpenAiSkillMetadata => ({ raw: {}, toolDependencies: [], diagnostics: [] });
  if (candidate.root.kind !== "skill" || !candidate.sourceRelativePath.endsWith("/SKILL.md")) return empty();
  if (!present) return empty();
  const diagnostics: ExtensionDiagnostic[] = [];
  const displayPath = `${candidate.displayPath}:agents/openai.yaml`;
  if (text === undefined) {
    diagnostics.push(diagnostic(
      "EXTENSION_OPENAI_METADATA_INVALID_UTF8",
      "error",
      "agents/openai.yaml must be valid UTF-8 text.",
      { extensionId, displayPath },
    ));
    return { raw: {}, toolDependencies: [], diagnostics };
  }
  const document = parseDocument(text, { prettyErrors: false, uniqueKeys: true, merge: false });
  if (document.errors.length > 0) {
    diagnostics.push(diagnostic(
      "EXTENSION_OPENAI_METADATA_INVALID",
      "error",
      `Invalid agents/openai.yaml: ${document.errors.map((error) => error.message).join("; ")}`,
      { extensionId, displayPath },
    ));
    return { raw: {}, toolDependencies: [], diagnostics };
  }
  let converted: unknown;
  try {
    converted = document.toJS({ maxAliasCount: 20, mapAsMap: false });
  } catch (error) {
    diagnostics.push(diagnostic(
      "EXTENSION_OPENAI_METADATA_UNSAFE",
      "error",
      `Could not safely materialize agents/openai.yaml (${errorCode(error)}).`,
      { extensionId, displayPath },
    ));
    return { raw: {}, toolDependencies: [], diagnostics };
  }
  const raw = plainRecord(converted);
  if (!raw) {
    diagnostics.push(diagnostic(
      "EXTENSION_OPENAI_METADATA_NOT_MAPPING",
      "error",
      "agents/openai.yaml must contain a mapping.",
      { extensionId, displayPath },
    ));
    return { raw: {}, toolDependencies: [], diagnostics };
  }
  const policy = plainRecord(raw.policy);
  let allowImplicitInvocation: boolean | undefined;
  if (policy && Object.hasOwn(policy, "allow_implicit_invocation")) {
    if (typeof policy.allow_implicit_invocation !== "boolean") {
      diagnostics.push(diagnostic(
        "EXTENSION_OPENAI_IMPLICIT_POLICY_INVALID",
        "error",
        "policy.allow_implicit_invocation must be a boolean.",
        { extensionId, displayPath },
      ));
    } else {
      allowImplicitInvocation = policy.allow_implicit_invocation;
    }
  }
  const dependencies = plainRecord(raw.dependencies);
  const tools = dependencies?.tools;
  const toolDependencies: Array<Record<string, unknown>> = [];
  if (tools !== undefined && !Array.isArray(tools)) {
    diagnostics.push(diagnostic(
      "EXTENSION_OPENAI_TOOL_DEPENDENCIES_INVALID",
      "error",
      "dependencies.tools must be an array.",
      { extensionId, displayPath },
    ));
  } else if (Array.isArray(tools)) {
    for (const [index, value] of tools.entries()) {
      const dependency = plainRecord(value);
      if (!dependency
        || typeof dependency.type !== "string"
        || !dependency.type.trim()
        || typeof dependency.value !== "string"
        || !dependency.value.trim()) {
        diagnostics.push(diagnostic(
          "EXTENSION_OPENAI_TOOL_DEPENDENCY_INVALID",
          "error",
          `dependencies.tools[${index}] must declare non-empty string type and value fields.`,
          { extensionId, displayPath },
        ));
        continue;
      }
      toolDependencies.push(jsonRecord(dependency));
    }
  }
  return {
    raw: jsonRecord(raw),
    ...(allowImplicitInvocation !== undefined ? { allowImplicitInvocation } : {}),
    toolDependencies,
    diagnostics,
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLocaleLowerCase();
  if (["true", "yes", "on", "1"].includes(normalized)) return true;
  if (["false", "no", "off", "0"].includes(normalized)) return false;
  return undefined;
}

function stringList(value: unknown): string[] {
  const source = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  return [...new Set(source.flatMap((item) =>
    typeof item === "string" && item.trim() ? [item.trim()] : []))].sort(compareText);
}

function declaredArguments(value: unknown): DeclaredArguments {
  const candidates: unknown[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : plainRecord(value)
        ? Object.keys(plainRecord(value)!)
        : value === undefined
          ? []
          : [value];
  const names: string[] = [];
  const invalid: string[] = [];
  for (const candidate of candidates) {
    const raw = typeof candidate === "string"
      ? candidate
      : stringValue(plainRecord(candidate)?.name);
    if (!raw || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw) || raw.length > 64) {
      invalid.push(typeof raw === "string" ? safeText(raw) : "<invalid declaration>");
      continue;
    }
    if (!names.includes(raw)) names.push(raw);
  }
  return { names, invalid };
}

const VENDOR_RUNTIME_VARIABLE = /\$\{(CLAUDE_[A-Z0-9_]+|KIMI_SKILL_DIR)\}/g;

function vendorRuntimeVariables(body: string): string[] {
  return [...new Set([...body.matchAll(VENDOR_RUNTIME_VARIABLE)].map((match) => match[1]!))]
    .sort(compareText);
}

function claudeFileReferences(body: string): string[] {
  return [...new Set([...body.matchAll(/(?:^|[\s(])@((?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)/gm)]
    .map((match) => match[1]!))].sort(compareText);
}

function mapVendorRuntimeVariables(body: string, extensionId: string): string {
  return body.replace(VENDOR_RUNTIME_VARIABLE, (_placeholder, name: string) => {
    if (name === "CLAUDE_SKILL_DIR" || name === "KIMI_SKILL_DIR") {
      return `[SPAGHEDAG_FROZEN_RESOURCE_ROOT:${extensionId}]`;
    }
    if (name === "CLAUDE_PROJECT_DIR") {
      return "[SPAGHEDAG_BOUND_PROJECT_ROOT]";
    }
    return `[SPAGHEDAG_UNSUPPORTED_VENDOR_VARIABLE:${name}]`;
  });
}

function firstValue(source: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (Object.hasOwn(source, key)) return source[key];
  return undefined;
}

function sourceDialect(format: ExtensionSourceFormat): ExtensionArgumentDialect {
  if (format === "codex-prompt-v1") return "codex-one";
  if (format === "agents-skill-v1") return "raw-append";
  if (format.startsWith("claude-")) return "claude-zero";
  if (format === "kimi-skill-v1") return "kimi-zero";
  if (format === "kimi-command-v1") return "arguments-only";
  if (format === "zcode-command-v1") return "zcode-one";
  if (format === "zcode-skill-v1") return "raw-append";
  return "spaghedag-v1";
}

function mediaType(filePath: string, binary: boolean): string {
  const extension = path.extname(filePath).toLocaleLowerCase();
  const text = new Map([
    [".md", "text/markdown"], [".txt", "text/plain"], [".json", "application/json"],
    [".yaml", "application/yaml"], [".yml", "application/yaml"], [".toml", "application/toml"],
    [".csv", "text/csv"], [".ts", "text/typescript"], [".tsx", "text/tsx"],
    [".js", "text/javascript"], [".jsx", "text/jsx"], [".py", "text/x-python"],
    [".sh", "text/x-shellscript"], [".html", "text/html"], [".css", "text/css"],
    [".svg", "image/svg+xml"],
  ]);
  if (!binary && text.has(extension)) return text.get(extension)!;
  const media = new Map([
    [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
    [".gif", "image/gif"], [".webp", "image/webp"], [".pdf", "application/pdf"],
    [".zip", "application/zip"],
  ]);
  return media.get(extension) ?? (binary ? "application/octet-stream" : "text/plain");
}

function resourceKind(relativePath: string): ExtensionResourceManifest["kind"] {
  if (relativePath === "SKILL.md") return "entry";
  const first = relativePath.split("/", 1)[0]?.toLocaleLowerCase();
  if (first === "references") return "reference";
  if (first === "assets") return "asset";
  if (first === "scripts") return "script";
  return "other";
}

function resourceId(extensionId: string, relativePath: string): string {
  return `res_${sha256(`${extensionId}\n${relativePath}`)}`;
}

function resolveCandidateBundleRoot(
  candidate: ExtensionCandidate,
  extensionId: string,
  diagnostics: ExtensionDiagnostic[],
): string | undefined {
  try {
    const containment = fs.realpathSync(candidate.root.containmentRoot);
    const bundle = fs.realpathSync(candidate.bundleRoot);
    const state = fs.statSync(bundle);
    if (!state.isDirectory() || !within(containment, bundle)) {
      throw new ExtensionContractError("EXTENSION_BUNDLE_ESCAPE", "Bundle root escaped its trusted scope.");
    }
    if (`${state.dev}:${state.ino}` !== candidate.bundleIdentity) {
      throw new ExtensionContractError("EXTENSION_BUNDLE_CHANGED", "Bundle directory identity changed after discovery.");
    }
    return bundle;
  } catch (error) {
    pushDiagnostic(diagnostics, diagnostic(
      error instanceof ExtensionContractError ? error.code : "EXTENSION_BUNDLE_CHANGED",
      "error",
      error instanceof ExtensionContractError
        ? error.message
        : `Bundle root could not be revalidated (${errorCode(error)}).`,
      { extensionId, displayPath: candidate.displayPath },
    ));
    return undefined;
  }
}

function scanBundleResources(
  candidate: ExtensionCandidate,
  extensionId: string,
  entryBytes: Buffer,
  limits: ExtensionLimits,
  env: NodeJS.ProcessEnv,
  materialize: boolean,
  diagnostics: ExtensionDiagnostic[],
  resolvedBundleRoot: string | undefined,
): {
  resources: ExtensionResourceManifest[];
  bundleBytes: number;
  valid: boolean;
  capturedText: Record<string, string>;
} {
  const capturedText: Record<string, string> = {};
  const entryRelative = candidate.root.kind === "skill" && candidate.sourceRelativePath.endsWith("/SKILL.md")
    ? "SKILL.md"
    : path.basename(candidate.entryPath);
  const entryHash = freezeOrHashExtensionBlob(entryBytes, env, materialize);
  const entryManifest: ExtensionResourceManifest = {
    id: resourceId(extensionId, entryRelative),
    path: posix(entryRelative),
    kind: "entry",
    sha256: entryHash,
    bytes: entryBytes.byteLength,
    mediaType: "text/markdown",
    binary: false,
    executable: false,
    delivery: "text",
  };
  if (candidate.root.kind === "command" || !candidate.sourceRelativePath.endsWith("/SKILL.md")) {
    return {
      resources: [entryManifest],
      bundleBytes: entryBytes.byteLength,
      valid: resolvedBundleRoot !== undefined,
      capturedText,
    };
  }

  const resources = [entryManifest];
  let bundleBytes = entryBytes.byteLength;
  let valid = resolvedBundleRoot !== undefined;
  if (!resolvedBundleRoot) return { resources, bundleBytes, valid, capturedText };
  const realBundleRoot = resolvedBundleRoot;
  const directories = [""];
  let visitedEntries = 0;
  while (directories.length > 0) {
    const relativeDirectory = directories.shift()!;
    const absoluteDirectory = relativeDirectory
      ? path.join(realBundleRoot, ...relativeDirectory.split("/"))
      : realBundleRoot;
    let entries: fs.Dirent[];
    try {
      const realDirectory = fs.realpathSync(absoluteDirectory);
      if (!within(realBundleRoot, realDirectory)) {
        throw new ExtensionContractError("EXTENSION_RESOURCE_ESCAPE", "Bundle directory escaped its captured root.");
      }
      entries = fs.readdirSync(realDirectory, { withFileTypes: true });
    } catch (error) {
      valid = false;
      pushDiagnostic(diagnostics, diagnostic(
        "EXTENSION_RESOURCE_SCAN_FAILED",
        "error",
        `Could not scan bundle directory ${candidate.displayPath} (${errorCode(error)}).`,
        { extensionId, displayPath: candidate.displayPath },
      ));
      break;
    }
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_BUNDLE_SCAN_ENTRIES) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_BUNDLE_SCAN_LIMIT",
          "error",
          `Bundle scan exceeds the ${MAX_BUNDLE_SCAN_ENTRIES}-entry admission limit.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        return { resources, bundleBytes, valid, capturedText };
      }
      const relative = posix(relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name);
      if (relative === "SKILL.md") continue;
      if (!portablePathSegment(entry.name)) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_PATH_ALPHABET_INVALID",
          "error",
          "Bundle resource filenames may not contain backslashes or control characters.",
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      const depth = relative.split("/").length;
      if (depth > MAX_BUNDLE_DEPTH || Buffer.byteLength(relative) > MAX_RESOURCE_PATH_BYTES) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_RESOURCE_PATH_LIMIT",
          "error",
          `Bundle resource paths may not exceed ${MAX_BUNDLE_DEPTH} components or ${MAX_RESOURCE_PATH_BYTES} UTF-8 bytes.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      if (resources.length >= limits.maxFilesPerBundle) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_RESOURCE_COUNT_LIMIT",
          "error",
          `Bundle exceeds the ${limits.maxFilesPerBundle}-file limit; no partial bundle is activatable.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        return { resources, bundleBytes, valid, capturedText };
      }
      const absolute = path.join(absoluteDirectory, entry.name);
      let state: fs.Stats;
      try {
        state = fs.lstatSync(absolute);
      } catch (error) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_RESOURCE_UNREADABLE",
          "error",
          `Could not inspect resource ${candidate.displayPath}:${relative} (${errorCode(error)}).`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      if (state.isSymbolicLink()) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_RESOURCE_SYMLINK_BLOCKED",
          "error",
          `Resource symlink ${candidate.displayPath}:${relative} is blocked in v1.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      if (state.isDirectory()) {
        directories.push(relative);
        directories.sort(compareText);
        continue;
      }
      if (!state.isFile()) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_RESOURCE_NOT_REGULAR",
          "error",
          `Special resource ${candidate.displayPath}:${relative} is not permitted.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      if (state.size > limits.maxResourceFileBytes) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_RESOURCE_TOO_LARGE",
          "error",
          `Resource ${candidate.displayPath}:${relative} exceeds ${limits.maxResourceFileBytes} bytes.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      if (bundleBytes + state.size > limits.maxBundleBytes) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          "EXTENSION_BUNDLE_TOO_LARGE",
          "error",
          `Bundle exceeds ${limits.maxBundleBytes} bytes; no partial bundle is activatable.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        return { resources, bundleBytes, valid, capturedText };
      }
      // The descriptor must remain inside the captured bundle itself, not merely
      // inside the wider project/user scope. Otherwise an ancestor swap below
      // the bundle root could redirect a resource to a different in-project file.
      const read = readExactRegularFile(absolute, realBundleRoot, limits.maxResourceFileBytes);
      if (!read.bytes) {
        valid = false;
        pushDiagnostic(diagnostics, diagnostic(
          read.code ?? "EXTENSION_RESOURCE_UNREADABLE",
          "error",
          `Resource ${candidate.displayPath}:${relative} could not be frozen safely.`,
          { extensionId, displayPath: candidate.displayPath },
        ));
        continue;
      }
      const text = decodeUtf8(read.bytes);
      if (text !== undefined) capturedText[relative] = text;
      const binary = text === undefined;
      const kind = resourceKind(relative);
      const executable = (state.mode & 0o111) !== 0;
      const hash = freezeOrHashExtensionBlob(read.bytes, env, materialize);
      const blocked = kind === "script" || executable;
      resources.push({
        id: resourceId(extensionId, relative),
        path: relative,
        kind,
        sha256: hash,
        bytes: state.size,
        mediaType: mediaType(relative, binary),
        binary,
        executable,
        delivery: blocked ? "blocked" : binary ? "manifest-only" : "text",
        ...(blocked
          ? { omittedReason: "Script bytes are not delivered or auto-executed by extension selection; live workspace access remains governed by the downstream runtime's actual or ambient policy." }
          : binary
            ? { omittedReason: "Binary resources are manifest-only in extension v1." }
            : {}),
      });
      bundleBytes += state.size;
    }
  }
  try {
    const finalBundle = fs.realpathSync(candidate.bundleRoot);
    const finalState = fs.statSync(finalBundle);
    if (finalBundle !== realBundleRoot || `${finalState.dev}:${finalState.ino}` !== candidate.bundleIdentity) {
      valid = false;
      pushDiagnostic(diagnostics, diagnostic(
        "EXTENSION_BUNDLE_CHANGED",
        "error",
        "Bundle directory identity changed during snapshot capture; the whole extension is invalid.",
        { extensionId, displayPath: candidate.displayPath },
      ));
    }
  } catch {
    valid = false;
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_BUNDLE_CHANGED",
      "error",
      "Bundle directory disappeared or became unreadable during snapshot capture; the whole extension is invalid.",
      { extensionId, displayPath: candidate.displayPath },
    ));
  }
  resources.sort((left, right) => compareText(left.path, right.path));
  return { resources, bundleBytes, valid, capturedText };
}

function validName(value: string): boolean {
  const length = Array.from(value).length;
  return length >= 1
    && length <= 128
    && !/[\u0000-\u001f\u007f/\\]/.test(value)
    && value !== "."
    && value !== "..";
}

function validAgentsSkillName(value: string): boolean {
  return value.length >= 1
    && value.length <= 64
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function firstMarkdownParagraph(body: string): string | undefined {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(trimmed.replace(/^#{1,6}\s+/, ""));
  }
  const value = paragraph.join(" ").trim();
  return value || undefined;
}

function aliasesFor(kind: "skill" | "command", name: string, format: ExtensionSourceFormat): string[] {
  const aliases = new Set([name, kind === "skill" ? `$${name}` : `/${name}`]);
  if (format === "codex-prompt-v1") aliases.add(`/prompts:${name}`);
  if (kind === "skill" && format.startsWith("claude-")) aliases.add(`/${name}`);
  if (kind === "skill" && format.startsWith("kimi-")) aliases.add(`/skill:${name}`);
  return [...aliases].sort(compareText);
}

function dynamicShellRequested(body: string, frontmatter: Record<string, unknown>): boolean {
  return /(?:^|\s)!\s*`[^`\n]+`/.test(body)
    || /```!/.test(body)
    || firstValue(frontmatter, ["shell", "dynamic-shell", "dynamicShell"]) !== undefined;
}

function parsedEntry(
  candidate: ExtensionCandidate,
  limits: ExtensionLimits,
  env: NodeJS.ProcessEnv,
  materialize: boolean,
): { entry: ExtensionCatalogEntry; catalogBytes: number } {
  const identity = candidate.identityOverride ?? sourceIdentity(candidate.root, candidate.sourceRelativePath);
  const diagnostics: ExtensionDiagnostic[] = [];
  const resolvedBundleRoot = resolveCandidateBundleRoot(candidate, identity.id, diagnostics);
  const read = resolvedBundleRoot
    ? readExactRegularFile(candidate.entryPath, resolvedBundleRoot, limits.maxEntryBytes)
    : { size: 0, code: "EXTENSION_BUNDLE_CHANGED" };
  let entryBytes: Buffer = Buffer.alloc(0);
  let text = "";
  if (!read.bytes) {
    pushDiagnostic(diagnostics, diagnostic(
      read.code ?? "EXTENSION_ENTRY_UNREADABLE",
      "error",
      read.code === "EXTENSION_FILE_TOO_LARGE"
        ? `Entry exceeds the ${limits.maxEntryBytes}-byte limit; whole-file freezing is required.`
        : "Entry could not be frozen as a regular contained file.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  } else {
    entryBytes = read.bytes;
    const decoded = decodeUtf8(entryBytes);
    if (decoded === undefined) {
      pushDiagnostic(diagnostics, diagnostic(
        "EXTENSION_ENTRY_INVALID_UTF8",
        "error",
        "Entry must be valid UTF-8 text without NUL bytes.",
        { extensionId: identity.id, displayPath: candidate.displayPath },
      ));
    } else {
      text = decoded;
    }
  }

  const parsed = parseFrontmatter(
    text,
    candidate.displayPath,
    candidate.root.kind === "skill"
      && candidate.root.sourceFormat !== "claude-skill-v1"
      && !(candidate.root.sourceFormat === "kimi-skill-v1"
        && !candidate.sourceRelativePath.endsWith("/SKILL.md")),
  );
  for (const item of parsed.diagnostics) pushDiagnostic(diagnostics, { ...item, extensionId: identity.id });
  const frontmatter = parsed.frontmatter;
  const resourcesResult = scanBundleResources(
    candidate,
    identity.id,
    entryBytes,
    limits,
    env,
    materialize,
    diagnostics,
    resolvedBundleRoot,
  );
  if (!resolveCandidateBundleRoot(candidate, identity.id, diagnostics)) {
    resourcesResult.valid = false;
  }
  const openAiResource = resourcesResult.resources.find((resource) => resource.path === "agents/openai.yaml");
  const openAiMetadata = parseOpenAiSkillMetadata(
    candidate,
    identity.id,
    resourcesResult.capturedText["agents/openai.yaml"],
    openAiResource !== undefined,
  );
  for (const item of openAiMetadata.diagnostics) pushDiagnostic(diagnostics, item);
  const directorySkill = candidate.root.kind === "skill" && candidate.sourceRelativePath.endsWith("/SKILL.md");
  const nativeRequiresName = candidate.root.sourceFormat === "spaghedag-skill-v1"
    || candidate.root.sourceFormat === "agents-skill-v1"
    || (directorySkill && candidate.root.sourceFormat === "kimi-skill-v1");
  const declaredFrontmatterName = stringValue(frontmatter.name);
  // Claude Code treats the containing directory as the invocation identity;
  // frontmatter name is display metadata and must not change the stable alias.
  let name = ((candidate.root.sourceFormat === "claude-skill-v1" && directorySkill)
      || candidate.root.sourceFormat === "claude-command-v1"
      || candidate.root.sourceFormat === "codex-prompt-v1")
    ? candidate.fallbackName
    : declaredFrontmatterName;
  if (!name && candidate.root.kind === "skill" && nativeRequiresName) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_NAME_MISSING",
      "error",
      "Portable and native Skills require a non-empty frontmatter name.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (!name) {
    name = candidate.fallbackName;
    if (candidate.root.kind === "skill" && candidate.root.sourceFormat !== "claude-skill-v1") {
      pushDiagnostic(diagnostics, diagnostic(
        "EXTENSION_NAME_DEFAULTED",
        "warning",
        `Compatibility Skill name defaulted to directory or filename ${JSON.stringify(name)}.`,
        { extensionId: identity.id, displayPath: candidate.displayPath },
      ));
    }
  }
  if (!validName(name)) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_NAME_INVALID",
      "error",
      "Extension name must be 1-128 printable characters without path separators.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (candidate.root.sourceFormat === "agents-skill-v1") {
    const parentName = candidate.fallbackName;
    if (!validAgentsSkillName(name) || name !== parentName) {
      pushDiagnostic(diagnostics, diagnostic(
        "EXTENSION_AGENTS_SKILL_NAME_INVALID",
        "error",
        "Portable .agents Skill names must be 1-64 lowercase letters, digits, or single hyphens and exactly match the parent directory.",
        { extensionId: identity.id, displayPath: candidate.displayPath },
      ));
    }
  }

  let description = stringValue(frontmatter.description);
  let descriptionFallback = false;
  if (!description && candidate.root.sourceFormat === "kimi-skill-v1") {
    description = firstMarkdownParagraph(parsed.body)?.slice(0, 240) || `Kimi Skill ${name}`;
    descriptionFallback = true;
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_KIMI_DESCRIPTION_FALLBACK",
      "warning",
      "Kimi Skill description was derived from the first instruction line because frontmatter description was absent.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  } else if (!description && candidate.root.sourceFormat === "claude-skill-v1") {
    description = firstMarkdownParagraph(parsed.body)?.slice(0, 240) || `Claude Skill ${name}`;
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_CLAUDE_DESCRIPTION_DEFAULTED",
      "warning",
      "Claude Skill description defaulted to the first Markdown paragraph, matching native discovery semantics.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  } else if (!description && candidate.root.kind === "skill") {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_DESCRIPTION_MISSING",
      "error",
      "Skills require a non-empty description for safe activation.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
    description = `Invalid Skill ${name}`;
  } else if (!description) {
    const firstLine = parsed.body.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    description = firstLine?.replace(/^#+\s*/, "").slice(0, 240) || `Saved command ${name}`;
  }
  if (Array.from(description).length > limits.maxDescriptionChars) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_DESCRIPTION_TOO_LONG",
      "error",
      `Description exceeds the ${limits.maxDescriptionChars}-character limit; it is not truncated.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (!parsed.body.trim()) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_BODY_EMPTY",
      "error",
      "Extension instructions must not be empty.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }

  const enabled = booleanValue(firstValue(frontmatter, ["enabled"])) ?? true;
  const userInvocableRaw = booleanValue(firstValue(frontmatter, [
    "userInvocable", "user-invocable", "user_invocable",
  ]));
  const disableModel = booleanValue(firstValue(frontmatter, [
    "disableModelInvocation", "disable-model-invocation", "disable_model_invocation",
  ]));
  const modelInvocableRaw = booleanValue(firstValue(frontmatter, [
    "modelInvocable", "model-invocable", "model_invocable",
  ]));
  const vendorCompatibility = !candidate.root.sourceFormat.startsWith("spaghedag-")
    && candidate.root.sourceFormat !== "agents-skill-v1";
  let userInvocable = candidate.root.kind === "command" ? true : (userInvocableRaw ?? true);
  let modelInvocable = candidate.root.kind === "command"
    ? false
    : disableModel === true
      ? false
      : (modelInvocableRaw ?? true);
  if (vendorCompatibility && modelInvocable) {
    modelInvocable = false;
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_VENDOR_IMPLICIT_DISABLED",
      "warning",
      "Vendor-compatibility entries default to explicit-only invocation in provider-neutral v1.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (openAiMetadata.allowImplicitInvocation === false) {
    modelInvocable = false;
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_OPENAI_IMPLICIT_DISABLED",
      "warning",
      "agents/openai.yaml disables implicit invocation; explicit stable-ID invocation remains available.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  const type = stringValue(frontmatter.type)?.toLocaleLowerCase();
  if (type === "flow") modelInvocable = false;
  if (!enabled) {
    userInvocable = false;
    modelInvocable = false;
  }

  const allowedTools = stringList(firstValue(frontmatter, ["allowed-tools", "allowedTools", "allowed_tools"]));
  const disallowedTools = stringList(firstValue(frontmatter, ["disallowed-tools", "disallowedTools", "disallowed_tools"]));
  const declared = declaredArguments(frontmatter.arguments);
  const argumentHint = stringValue(firstValue(frontmatter, ["argument-hint", "argumentHint", "argument_hint"]));
  if (argumentHint) {
    for (const match of argumentHint.matchAll(/\b([A-Z][A-Z0-9_]*)\s*=/g)) {
      if (!declared.names.includes(match[1]!)) declared.names.push(match[1]!);
    }
  }
  if (declared.names.length > 32) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_ARGUMENT_DECLARATION_LIMIT",
      "error",
      "At most 32 named arguments may be declared.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (declared.invalid.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_ARGUMENT_NAME_INVALID",
      "error",
      `Named arguments must use safe identifiers ([A-Za-z_][A-Za-z0-9_]*): ${declared.invalid.slice(0, 8).join(", ")}.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  const dynamicShell = dynamicShellRequested(parsed.body, frontmatter);
  const runtimeVariables = vendorRuntimeVariables(parsed.body);
  const zcodeRawAppend = candidate.root.sourceFormat === "zcode-skill-v1";
  const fileReferences = candidate.root.sourceFormat === "claude-command-v1"
    || candidate.root.sourceFormat === "claude-skill-v1"
    ? claudeFileReferences(parsed.body)
    : [];
  const unsupportedBehaviorKeys = candidate.root.sourceFormat.startsWith("claude-")
    ? ["model", "effort", "context", "agent", "background", "hooks", "paths"].filter((key) =>
        Object.hasOwn(frontmatter, key))
    : [];
  const partialCompatibilityImport = candidate.root.sourceFormat === "kimi-command-v1"
    || candidate.root.sourceFormat.startsWith("zcode-");
  const bodyHash = freezeOrHashExtensionBlob(parsed.bodyBytes, env, materialize);
  const scripts = resourcesResult.resources.filter((resource) => resource.kind === "script" || resource.executable);
  const binary = resourcesResult.resources.filter((resource) => resource.binary);
  if (scripts.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_SCRIPT_DELIVERY_OMITTED",
      "warning",
      `${scripts.length} script or executable resource${scripts.length === 1 ? " is" : "s are"} omitted from delivery and never auto-executed by selection; downstream workspace tools may still access live source under their actual or ambient policy.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (binary.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_BINARY_MANIFEST_ONLY",
      "warning",
      `${binary.length} binary resource${binary.length === 1 ? " is" : "s are"} retained by hash but omitted from model delivery.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (dynamicShell) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_DYNAMIC_SHELL_DISABLED",
      "error",
      "Dynamic shell expansion is disabled and cannot be invoked in extension v1.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (allowedTools.length > 0 || disallowedTools.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_TOOL_POLICY_UNENFORCED",
      "warning",
      "Restrictive tool metadata is recorded for audit but is not enforced by the provider-neutral engine in v1; it never grants or preapproves a capability.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (runtimeVariables.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_VENDOR_RUNTIME_VARIABLE_DEGRADED",
      "warning",
      `Vendor runtime variables are replaced with provider-neutral labels or explicit unsupported markers: ${runtimeVariables.join(", ")}.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (zcodeRawAppend) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_ZCODE_ARGUMENT_DIALECT_UNVERIFIED",
      "warning",
      "No authoritative ZCode positional placeholder contract is available; v1 leaves placeholders literal and appends raw arguments.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (fileReferences.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_CLAUDE_FILE_REFERENCES_UNRESOLVED",
      "warning",
      `Claude @path references remain literal in provider-neutral v1 and are not frozen automatically: ${fileReferences.slice(0, 8).join(", ")}.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (unsupportedBehaviorKeys.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_VENDOR_BEHAVIOR_UNSUPPORTED",
      "warning",
      `Vendor execution behavior is preserved as metadata but is not applied in provider-neutral v1: ${unsupportedBehaviorKeys.join(", ")}.`,
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (partialCompatibilityImport) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_VENDOR_IMPORT_PARTIAL",
      "warning",
      "This vendor compatibility directory is imported as a labeled best-effort adapter; its standalone discovery scope is not fully established by current official documentation.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }
  if (openAiMetadata.toolDependencies.length > 0) {
    pushDiagnostic(diagnostics, diagnostic(
      "EXTENSION_OPENAI_TOOL_DEPENDENCIES_UNVERIFIED",
      "warning",
      "agents/openai.yaml tool dependencies are recorded but cannot be proven satisfied by the provider-neutral v1 capability lattice.",
      { extensionId: identity.id, displayPath: candidate.displayPath },
    ));
  }

  const recognized = new Set([
    "name", "description", "whenToUse", "when-to-use", "when_to_use", "enabled", "type",
    "userInvocable", "user-invocable", "user_invocable", "modelInvocable", "model-invocable",
    "model_invocable", "disableModelInvocation", "disable-model-invocation", "disable_model_invocation",
    "argument-hint", "argumentHint", "argument_hint", "metadata", "allowed-tools", "allowedTools",
    "allowed_tools", "disallowed-tools", "disallowedTools", "disallowed_tools", "arguments",
  ]);
  const vendorExtensions = Object.fromEntries(Object.entries(frontmatter).filter(([key]) => !recognized.has(key)));
  const extensions: Record<string, unknown> = {
    ...vendorExtensions,
    restrictions: {
      allowedTools,
      disallowedTools,
      semantics: "declared-restrictive-metadata",
      enforcement: "unavailable-v1",
      grantsCapabilities: false,
    },
    dynamicShell: { requested: dynamicShell, enabled: false },
    scripts: {
      count: scripts.length,
      delivery: "omitted-v1",
      autoExecution: false,
      workspaceAccess: "ambient-policy-dependent",
    },
    declaredArguments: declared.names.slice(0, 32),
    ...(candidate.root.sourceFormat.startsWith("claude-") && declaredFrontmatterName
      ? { declaredDisplayName: declaredFrontmatterName }
      : {}),
    vendorRuntimeVariables: runtimeVariables,
    claudeFileReferences: {
      paths: fileReferences,
      resolution: fileReferences.length > 0 ? "unavailable-v1" : "not-requested",
    },
    openai: {
      metadata: openAiMetadata.raw,
      implicitPolicy: openAiMetadata.allowImplicitInvocation ?? true,
      toolDependencies: openAiMetadata.toolDependencies,
      toolDependencyEnforcement: openAiMetadata.toolDependencies.length > 0
        ? "unavailable-v1"
        : "not-requested",
    },
    modelRequestProtocol: { available: false, reason: "No provider-neutral mid-turn Skill request tool exists in v1." },
  };
  const valid = resourcesResult.valid && !diagnostics.some((item) => item.severity === "error");
  const support: ExtensionSupport = dynamicShell
    ? "unsupported"
    : scripts.length > 0 || binary.length > 0 || allowedTools.length > 0 || disallowedTools.length > 0
        || runtimeVariables.length > 0
        || openAiMetadata.toolDependencies.length > 0
        || zcodeRawAppend
        || fileReferences.length > 0
        || unsupportedBehaviorKeys.length > 0
        || partialCompatibilityImport
        || descriptionFallback
      ? "degraded"
      : "fully-supported";
  const entryHash = entryBytes.byteLength > 0
    ? freezeOrHashExtensionBlob(entryBytes, env, materialize)
    : ZERO_SHA256;
  const bundleSha256 = digestJson({
    entrySha256: entryHash,
    bodySha256: bodyHash,
    resources: resourcesResult.resources.map((resource) => ({
      path: resource.path,
      sha256: resource.sha256,
      bytes: resource.bytes,
      delivery: resource.delivery,
    })),
  });
  const entry: ExtensionCatalogEntry = {
    id: identity.id,
    kind: candidate.root.kind,
    name,
    aliases: aliasesFor(candidate.root.kind, name, candidate.root.sourceFormat),
    scope: candidate.root.scope,
    sourceFormat: candidate.root.sourceFormat,
    sourceId: identity.sourceId,
    displayPath: candidate.displayPath,
    appliesTo: candidate.root.appliesTo,
    description,
    ...(stringValue(firstValue(frontmatter, ["whenToUse", "when-to-use", "when_to_use"]))
      ? { whenToUse: stringValue(firstValue(frontmatter, ["whenToUse", "when-to-use", "when_to_use"]))! }
      : {}),
    enabled,
    valid,
    trust: candidate.root.trust,
    support,
    userInvocable,
    modelInvocable,
    argumentDialect: sourceDialect(candidate.root.sourceFormat),
    ...(argumentHint
      ? { argumentHint }
      : {}),
    metadata: jsonRecord(frontmatter.metadata),
    extensions,
    entrySha256: entryHash,
    bodySha256: bodyHash,
    bundleSha256,
    entryBytes: entryBytes.byteLength,
    bodyBytes: parsed.bodyBytes.byteLength,
    resources: resourcesResult.resources,
    warnings: diagnostics,
  };
  return { entry, catalogBytes: resourcesResult.bundleBytes + parsed.bodyBytes.byteLength };
}

function aliasResolution(entries: ExtensionCatalogEntry[]): {
  aliases: ExtensionAliasResolution[];
  conflicts: ExtensionConflict[];
} {
  const byAlias = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  for (const entry of entries) {
    for (const alias of entry.aliases) {
      const normalized = alias.toLocaleLowerCase();
      const ids = byAlias.get(normalized) ?? new Set<string>();
      ids.add(entry.id);
      byAlias.set(normalized, ids);
    }
    const name = entry.name.toLocaleLowerCase();
    const ids = byName.get(name) ?? new Set<string>();
    ids.add(entry.id);
    byName.set(name, ids);
  }
  const aliases = [...byAlias].map(([alias, ids]): ExtensionAliasResolution => {
    const extensionIds = [...ids].sort(compareText);
    const status = extensionIds.length === 1 ? "unique" : "ambiguous";
    return {
      alias,
      status,
      extensionIds,
      reason: status === "unique"
        ? "The alias maps to one stable extension ID in this frozen catalog."
        : "The alias is ambiguous; callers must choose one stable extension ID.",
    };
  }).sort((left, right) => compareText(left.alias, right.alias));
  const conflicts = [...byName].flatMap(([shortName, ids]): ExtensionConflict[] => {
    const extensionIds = [...ids].sort(compareText);
    return extensionIds.length > 1
      ? [{
          shortName,
          extensionIds,
          resolution: "stable-id-required",
          reason: "Duplicate short names remain distinct; scope does not silently choose a winner.",
        }]
      : [];
  }).sort((left, right) => compareText(left.shortName, right.shortName));
  return { aliases, conflicts };
}

function stableEntry(entry: ExtensionCatalogEntry): ExtensionCatalogEntry {
  return {
    ...entry,
    aliases: [...entry.aliases],
    metadata: canonicalJson(entry.metadata) as Record<string, unknown>,
    extensions: canonicalJson(entry.extensions) as Record<string, unknown>,
    resources: entry.resources.map((resource) => ({ ...resource })),
    warnings: entry.warnings.map((warning) => ({ ...warning })),
  };
}

function catalogDigest(input: {
  entries: ExtensionCatalogEntry[];
  aliases: ExtensionAliasResolution[];
  conflicts: ExtensionConflict[];
  warnings: ExtensionDiagnostic[];
  limits: ExtensionLimits;
}): string {
  return digestJson({
    protocol: "spaghedag.extensions",
    version: 1,
    entries: input.entries.map(stableEntry),
    aliases: input.aliases,
    conflicts: input.conflicts,
    warnings: input.warnings,
    limits: input.limits,
  });
}

const PLUGIN_EXTENSION_PARSER_VERSION = "spaghedag.plugin-components/1" as const;

function pluginSourceFormat(format: PluginFormat, kind: "skill" | "command"): ExtensionSourceFormat {
  if (format === "spaghedag") return kind === "skill" ? "spaghedag-skill-v1" : "spaghedag-command-v1";
  if (format === "codex") return kind === "skill" ? "agents-skill-v1" : "codex-prompt-v1";
  if (format === "claude") return kind === "skill" ? "claude-skill-v1" : "claude-command-v1";
  if (format === "kimi") return kind === "skill" ? "kimi-skill-v1" : "kimi-command-v1";
  return kind === "skill" ? "zcode-skill-v1" : "zcode-command-v1";
}

function exactPluginRelativePath(value: string): string {
  const normalized = posix(value);
  if (!normalized || normalized.startsWith("/") || normalized.includes("\\")
    || normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new ExtensionContractError("PLUGIN_COMPONENT_PATH_INVALID", "Plugin component has an invalid captured path.");
  }
  return normalized;
}

/**
 * Validate immutable plugin Skill/command bytes through the same parser used
 * by ordinary extensions. This runs when the immutable plugin revision is
 * created; task admission consumes the normalized records and never reparses
 * an old revision under newer parser code.
 */
export function materializeCapturedPluginExtensions(input: {
  pluginId: string;
  revisionId: string;
  format: PluginFormat;
  scope: PluginScope;
  projectId?: string;
  files: PluginBundleFileManifest[];
  components: PluginComponentDescriptor[];
  env?: NodeJS.ProcessEnv;
}): { parserVersion: typeof PLUGIN_EXTENSION_PARSER_VERSION; definitions: PluginMaterializedExtensionDefinition[] } {
  const owner: PluginComponentOwner = { type: "plugin", pluginId: input.pluginId, revisionId: input.revisionId };
  const descriptors = input.components.filter((component) => component.kind === "skill" || component.kind === "command");
  const byPath = new Map(input.files.map((file) => [exactPluginRelativePath(file.path), file]));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-plugin-components-"));
  try {
    for (const file of input.files) {
      const relative = exactPluginRelativePath(file.path);
      const bytes = readExtensionBlob(file.sha256, input.env);
      if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) {
        throw new ExtensionContractError("PLUGIN_COMPONENT_BLOB_MISMATCH", "Plugin component blob failed immutable manifest verification.", 500);
      }
      const target = path.join(temporary, ...relative.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, bytes, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
    }
    const limits = normalizedLimits(undefined);
    const definitions: PluginMaterializedExtensionDefinition[] = [];
    const seen = new Set<string>();
    for (const descriptor of descriptors) {
      if (!/^ext_[0-9a-f]{64}$/.test(descriptor.componentId) || seen.has(descriptor.componentId)) {
        throw new ExtensionContractError("PLUGIN_EXTENSION_ID_INVALID", "Plugin extension component identity is invalid or duplicated.");
      }
      seen.add(descriptor.componentId);
      const relative = exactPluginRelativePath(descriptor.displayPath);
      const manifest = byPath.get(relative);
      if (!manifest || manifest.sha256 !== descriptor.definitionSha256 || manifest.bytes !== descriptor.bytes) {
        throw new ExtensionContractError("PLUGIN_EXTENSION_DESCRIPTOR_MISMATCH", "Plugin extension descriptor does not match its immutable file manifest.");
      }
      if (descriptor.kind !== "skill" && descriptor.kind !== "command") {
        throw new ExtensionContractError("PLUGIN_EXTENSION_SET_MISMATCH", "Non-extension component reached extension materialization.");
      }
      const kind: "skill" | "command" = descriptor.kind;
      const entryPath = path.join(temporary, ...relative.split("/"));
      const bundleRoot = kind === "skill" ? path.dirname(entryPath) : path.dirname(entryPath);
      const state = fs.statSync(bundleRoot);
      const root: DiscoveryRoot = {
        directory: bundleRoot,
        containmentRoot: temporary,
        rootKey: `plugin:${input.pluginId}:${input.revisionId}:${descriptor.componentId}`,
        displayPrefix: `plugin:${input.pluginId}`,
        appliesTo: input.scope === "project" ? "." : "*",
        scope: input.scope,
        trust: "trusted",
        kind,
        sourceFormat: pluginSourceFormat(input.format, kind),
      };
      const parsed = parsedEntry({
        root,
        sourceRelativePath: relative,
        entryPath,
        bundleRoot,
        fallbackName: kind === "skill"
          ? path.basename(path.dirname(relative))
          : path.basename(relative, path.extname(relative)),
        displayPath: `plugin:${input.pluginId}/${relative}`,
        sourceId: descriptor.componentId.slice(4),
        bundleIdentity: `${state.dev}:${state.ino}`,
        identityOverride: { sourceId: descriptor.componentId.slice(4), id: descriptor.componentId },
      }, limits, input.env ?? process.env, true);
      if (parsed.entry.id !== descriptor.componentId
        || parsed.entry.entrySha256 !== descriptor.definitionSha256
        || !parsed.entry.valid
        || parsed.entry.support === "unsupported") {
        throw new ExtensionContractError(
          "PLUGIN_EXTENSION_DEFINITION_INVALID",
          `Plugin ${kind} ${descriptor.componentId} is not a valid provider-neutral extension.`,
        );
      }
      definitions.push({
        componentId: descriptor.componentId,
        definitionSha256: descriptor.definitionSha256,
        entry: { ...parsed.entry, owner },
        owner,
      });
    }
    if (definitions.length !== descriptors.length) {
      throw new ExtensionContractError("PLUGIN_EXTENSION_SET_MISMATCH", "Plugin extension materialization was incomplete.");
    }
    definitions.sort((left, right) => compareText(left.componentId, right.componentId));
    return { parserVersion: PLUGIN_EXTENSION_PARSER_VERSION, definitions };
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

/** Compose plugin-owned normalized definitions through the core catalog logic. */
export function composeExtensionCatalog(
  base: ExtensionCatalog,
  definitions: PluginMaterializedExtensionDefinition[],
  taskId: string,
  capturedAt = Date.now(),
): ExtensionCatalog {
  const byId = new Map(base.entries.map((entry) => [entry.id, entry]));
  for (const definition of definitions) {
    if (definition.entry.id !== definition.componentId
      || definition.entry.owner?.pluginId !== definition.owner.pluginId
      || definition.entry.owner?.revisionId !== definition.owner.revisionId) {
      throw new ExtensionContractError("PLUGIN_EXTENSION_DESCRIPTOR_MISMATCH", "Plugin extension ownership evidence is inconsistent.");
    }
    if (byId.has(definition.componentId)) {
      throw new ExtensionContractError("PLUGIN_EXTENSION_COLLISION", `Plugin extension ${definition.componentId} collides with the base catalog.`, 409);
    }
    byId.set(definition.componentId, stableEntry(definition.entry));
  }
  const entries = [...byId.values()].sort((left, right) => compareText(left.id, right.id));
  if (entries.length > base.limits.maxEntries) {
    throw new ExtensionContractError("PLUGIN_EXTENSION_LIMIT", "Selected plugin extensions exceed the combined catalog entry limit.", 409);
  }
  const uniqueBytes = new Map<string, number>();
  for (const entry of entries) {
    uniqueBytes.set(entry.bodySha256, entry.bodyBytes);
    for (const resource of entry.resources) uniqueBytes.set(resource.sha256, resource.bytes);
  }
  const totalBytes = [...uniqueBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
  if (totalBytes > base.limits.maxCatalogBytes) {
    throw new ExtensionContractError("PLUGIN_EXTENSION_LIMIT", "Selected plugin extensions exceed the combined catalog byte limit.", 409);
  }
  const resolution = aliasResolution(entries);
  const warnings = base.warnings.map((warning) => ({ ...warning }));
  for (const conflict of resolution.conflicts) {
    pushDiagnostic(warnings, diagnostic(
      "EXTENSION_ALIAS_AMBIGUOUS",
      "warning",
      `Short name ${JSON.stringify(conflict.shortName)} maps to ${conflict.extensionIds.length} stable IDs.`,
    ));
  }
  return {
    ...structuredClone(base),
    frozen: true,
    taskId,
    capturedAt,
    entries,
    aliases: resolution.aliases,
    conflicts: resolution.conflicts,
    warnings,
    digest: catalogDigest({ entries, aliases: resolution.aliases, conflicts: resolution.conflicts, warnings, limits: base.limits }),
  };
}

/**
 * Resolve a deterministic catalog. A live preview hashes but does not persist
 * file bytes. A frozen task snapshot copies every accepted byte into the
 * content-addressed store before provider dispatch; orphan hashes are harmless
 * and GC-safe if later admission validation rejects the task.
 */
export function resolveExtensionCatalog(options: ResolveExtensionOptions): ExtensionCatalog {
  let root: string;
  try {
    root = fs.realpathSync(options.cwd);
  } catch (error) {
    throw new ExtensionContractError(
      "EXTENSION_WORKSPACE_INVALID",
      `Selected extension workspace is unavailable (${errorCode(error)}).`,
    );
  }
  let workspaceDirectory = false;
  try {
    workspaceDirectory = fs.statSync(root).isDirectory();
  } catch (error) {
    throw new ExtensionContractError(
      "EXTENSION_WORKSPACE_INVALID",
      `Selected extension workspace changed during admission (${errorCode(error)}).`,
    );
  }
  if (!workspaceDirectory) {
    throw new ExtensionContractError("EXTENSION_WORKSPACE_INVALID", "Selected extension workspace is not a directory.");
  }
  const env = options.env ?? process.env;
  const limits = normalizedLimits(options.limits);
  const warnings: ExtensionDiagnostic[] = [];
  if (descriptorLinkRoots(env).length === 0) {
    pushDiagnostic(warnings, diagnostic(
      "EXTENSION_SECURE_CAPTURE_UNAVAILABLE",
      "error",
      "Secure descriptor-backed extension capture is unavailable on this host; no filesystem extensions were cataloged.",
    ));
    const entries: ExtensionCatalogEntry[] = [];
    const aliases: ExtensionAliasResolution[] = [];
    const conflicts: ExtensionConflict[] = [];
    return {
      protocol: "spaghedag.extensions",
      version: 1,
      view: "catalog",
      frozen: options.frozen === true,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      capturedAt: options.capturedAt ?? Date.now(),
      digest: catalogDigest({ entries, aliases, conflicts, warnings, limits }),
      workspaceLabel: safeText(options.workspaceLabel?.trim() || path.basename(root) || "workspace"),
      entries,
      aliases,
      conflicts,
      warnings,
      limits,
    };
  }
  const candidates = discoverCandidates(
    discoveryRoots(options, root),
    warnings,
    Math.max(1, Math.floor(options.maxScanEntries ?? MAX_SCAN_ENTRIES)),
  );
  const entries: ExtensionCatalogEntry[] = [];
  let catalogBytes = 0;
  const materialize = options.frozen === true;
  for (const candidate of candidates) {
    if (entries.length >= limits.maxEntries) {
      pushDiagnostic(warnings, diagnostic(
        "EXTENSION_ENTRY_LIMIT",
        "warning",
        `Additional extensions were omitted at the ${limits.maxEntries}-entry limit.`,
      ));
      break;
    }
    const parsed = parsedEntry(candidate, limits, env, materialize);
    if (catalogBytes + parsed.catalogBytes > limits.maxCatalogBytes) {
      pushDiagnostic(warnings, diagnostic(
        "EXTENSION_CATALOG_BYTE_LIMIT",
        "warning",
        `Omitted ${candidate.displayPath} because the ${limits.maxCatalogBytes}-byte catalog limit was reached.`,
        { displayPath: candidate.displayPath },
      ));
      continue;
    }
    entries.push(parsed.entry);
    catalogBytes += parsed.catalogBytes;
  }
  entries.sort((left, right) => compareText(left.id, right.id));
  const resolution = aliasResolution(entries);
  for (const conflict of resolution.conflicts) {
    pushDiagnostic(warnings, diagnostic(
      "EXTENSION_ALIAS_AMBIGUOUS",
      "warning",
      `Short name ${JSON.stringify(conflict.shortName)} maps to ${conflict.extensionIds.length} stable IDs.`,
    ));
  }
  const digest = catalogDigest({
    entries,
    aliases: resolution.aliases,
    conflicts: resolution.conflicts,
    warnings,
    limits,
  });
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "catalog",
    frozen: options.frozen === true,
    ...(options.taskId ? { taskId: options.taskId } : {}),
    capturedAt: options.capturedAt ?? Date.now(),
    digest,
    workspaceLabel: safeText(options.workspaceLabel?.trim() || path.basename(root) || "workspace"),
    entries,
    aliases: resolution.aliases,
    conflicts: resolution.conflicts,
    warnings,
    limits,
  };
}

export function emptyExtensionCatalogView(run: RunRecord): ExtensionCatalog {
  const limits = { ...EXTENSION_LIMITS };
  const warnings = [diagnostic(
    "EXTENSION_LEGACY_TASK_UNFROZEN",
    "warning",
    "This legacy task predates provider-neutral extension snapshots; no catalog or invocation provenance can be reconstructed.",
  )];
  const entries: ExtensionCatalogEntry[] = [];
  const aliases: ExtensionAliasResolution[] = [];
  const conflicts: ExtensionConflict[] = [];
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "catalog",
    frozen: false,
    taskId: run.id,
    capturedAt: run.startedAt,
    digest: catalogDigest({ entries, aliases, conflicts, warnings, limits }),
    workspaceLabel: path.basename(run.cwd ?? "workspace") || "workspace",
    entries,
    aliases,
    conflicts,
    warnings,
    limits,
  };
}

export function extensionCatalogView(run: RunRecord): ExtensionCatalog {
  if (!run.extensions) return emptyExtensionCatalogView(run);
  return { ...structuredClone(run.extensions), frozen: true, taskId: run.id };
}

/**
 * Inspect current source bytes without materializing content-addressed blobs.
 * Every byte is re-contained and re-hashed against the just-resolved live
 * catalog so source mutation cannot silently change the displayed snapshot.
 */
export function liveExtensionDetailView(
  options: ResolveExtensionOptions,
  extensionId: string,
): {
  protocol: "spaghedag.extensions";
  version: 1;
  view: "detail";
  frozen: false;
  sourceDivergence: "live";
  entry?: ExtensionCatalogEntry;
  entryText?: string;
  resources: Array<{ manifest: ExtensionResourceManifest; text?: string; blockedReason?: string }>;
  diagnostics: ExtensionDiagnostic[];
} {
  if (!/^ext_[0-9a-f]{64}$/.test(extensionId)) {
    throw new ExtensionContractError(
      "EXTENSION_ID_INVALID",
      "extensionId must be a canonical ext_<sha256> ID.",
    );
  }
  const catalog = resolveExtensionCatalog({ ...options, frozen: false });
  const entry = catalog.entries.find((candidate) => candidate.id === extensionId);
  if (!entry) {
    return {
      protocol: "spaghedag.extensions",
      version: 1,
      view: "detail",
      frozen: false,
      sourceDivergence: "live",
      resources: [],
      diagnostics: [],
    };
  }
  const discoveryWarnings: ExtensionDiagnostic[] = [];
  let root: string;
  try {
    root = fs.realpathSync(options.cwd);
  } catch (error) {
    discoveryWarnings.push(diagnostic(
      "EXTENSION_SOURCE_DIVERGED",
      "warning",
      `The live workspace changed before detail inspection (${errorCode(error)}).`,
      { extensionId, displayPath: entry.displayPath },
    ));
    return {
      protocol: "spaghedag.extensions",
      version: 1,
      view: "detail",
      frozen: false,
      sourceDivergence: "live",
      entry: structuredClone(entry),
      resources: entry.resources.filter((resource) => resource.kind !== "entry").map((resource) => ({
        manifest: { ...resource },
        blockedReason: "The live workspace diverged or became unavailable during detail inspection.",
      })),
      diagnostics: discoveryWarnings,
    };
  }
  const candidate = discoverCandidates(
    discoveryRoots(options, root),
    discoveryWarnings,
    Math.max(1, Math.floor(options.maxScanEntries ?? MAX_SCAN_ENTRIES)),
  ).find((item) => `ext_${item.sourceId}` === extensionId);
  const diagnostics = [...discoveryWarnings];
  if (!candidate) {
    diagnostics.push(diagnostic(
      "EXTENSION_SOURCE_DIVERGED",
      "warning",
      "The live source disappeared between catalog resolution and detail inspection.",
      { extensionId, displayPath: entry.displayPath },
    ));
    return {
      protocol: "spaghedag.extensions",
      version: 1,
      view: "detail",
      frozen: false,
      sourceDivergence: "live",
      entry: structuredClone(entry),
      resources: entry.resources.filter((resource) => resource.kind !== "entry").map((resource) => ({
        manifest: { ...resource },
        blockedReason: "The live source diverged or became unavailable during detail inspection.",
      })),
      diagnostics,
    };
  }
  const liveBundleRoot = resolveCandidateBundleRoot(candidate, extensionId, diagnostics);
  const entryRead = liveBundleRoot
    ? readExactRegularFile(candidate.entryPath, liveBundleRoot, catalog.limits.maxEntryBytes)
    : { size: 0, code: "EXTENSION_BUNDLE_CHANGED" };
  let entryText: string | undefined;
  if (entryRead.bytes && sha256(entryRead.bytes) === entry.entrySha256) {
    entryText = decodeUtf8(entryRead.bytes);
  } else {
    diagnostics.push(diagnostic(
      "EXTENSION_SOURCE_DIVERGED",
      "warning",
      "The live entry changed during detail inspection; bytes were withheld.",
      { extensionId, displayPath: entry.displayPath },
    ));
  }
  const resources = entry.resources.filter((resource) => resource.kind !== "entry").map((resource) => {
    if (resource.delivery !== "text") {
      return {
        manifest: { ...resource },
        blockedReason: resource.omittedReason ?? "This resource is manifest-only.",
      };
    }
    if (!liveBundleRoot) {
      return {
        manifest: { ...resource },
        blockedReason: "The live bundle root diverged or became unavailable during detail inspection.",
      };
    }
    const absolute = path.resolve(liveBundleRoot, ...resource.path.split("/"));
    const read = readExactRegularFile(absolute, liveBundleRoot, catalog.limits.maxResourceFileBytes);
    if (!read.bytes || sha256(read.bytes) !== resource.sha256) {
      return {
        manifest: { ...resource },
        blockedReason: "The live resource changed during detail inspection; bytes were withheld.",
      };
    }
    const text = decodeUtf8(read.bytes);
    return text === undefined
      ? { manifest: { ...resource }, blockedReason: "The live resource is not valid UTF-8 text." }
      : { manifest: { ...resource }, text };
  });
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "detail",
    frozen: false,
    sourceDivergence: "live",
    entry: structuredClone(entry),
    ...(entryText !== undefined ? { entryText } : {}),
    resources,
    diagnostics,
  };
}

function shellTokens(input: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let active = false;
  for (const character of input) {
    if (escaped) {
      current += character;
      escaped = false;
      active = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      active = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
      active = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      active = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (active) {
        result.push(current);
        current = "";
        active = false;
      }
      continue;
    }
    current += character;
    active = true;
  }
  if (escaped) current += "\\";
  if (quote) {
    throw new ExtensionContractError(
      "EXTENSION_ARGUMENT_QUOTE_UNCLOSED",
      "Extension arguments contain an unclosed quote.",
    );
  }
  if (active) result.push(current);
  return result;
}

interface ExpandedArguments {
  renderedBody: string;
  expandedArgsSha256: string;
  tokens: string[];
}

function expandClaudeArguments(
  body: string,
  argsRaw: string,
  declaredNames: string[],
): ExpandedArguments {
  const tokens = shellTokens(argsRaw);
  const declaredOrder = declaredNames.filter((name, index) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && declaredNames.indexOf(name) === index);
  const declared = new Set(declaredOrder);
  const positionalNames = Object.fromEntries(declaredOrder.map((name, index) => [name, tokens[index] ?? ""]));
  let rendered = "";
  let matched = false;
  let rawArgumentsMatched = false;
  for (let index = 0; index < body.length;) {
    if (body[index] !== "$") {
      rendered += body[index]!;
      index += 1;
      continue;
    }
    const source = body.slice(index);
    const indexed = /^\$ARGUMENTS\[(\d+)\]/.exec(source);
    const raw = /^\$ARGUMENTS(?![A-Za-z0-9_\[])/.exec(source);
    const positional = /^\$(\d+)/.exec(source);
    const named = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(source);
    let placeholder: string | undefined;
    let replacement: string | undefined;
    let isRaw = false;
    if (indexed) {
      placeholder = indexed[0];
      replacement = tokens[Number(indexed[1])] ?? placeholder;
    } else if (raw) {
      placeholder = raw[0];
      replacement = argsRaw;
      isRaw = true;
    } else if (positional) {
      placeholder = positional[0];
      replacement = tokens[Number(positional[1])] ?? placeholder;
    } else if (named && declared.has(named[1]!)) {
      placeholder = named[0];
      replacement = positionalNames[named[1]!] ?? "";
    }
    if (!placeholder || replacement === undefined) {
      rendered += "$";
      index += 1;
      continue;
    }
    let slashCount = 0;
    for (let cursor = index - 1; cursor >= 0 && body[cursor] === "\\"; cursor -= 1) slashCount += 1;
    if (slashCount === 1) {
      // Native Claude escaping applies only when exactly one backslash is
      // directly before an otherwise eligible placeholder. Unrelated dollar
      // expressions and doubled backslashes are not consumed.
      rendered = rendered.slice(0, -1) + placeholder;
    } else {
      rendered += replacement;
      matched = true;
      if (isRaw) rawArgumentsMatched = true;
    }
    index += placeholder.length;
  }
  const renderedBody = argsRaw && !rawArgumentsMatched
    ? `${rendered.trimEnd()}\n\nARGUMENTS: ${argsRaw}`
    : rendered;
  return {
    renderedBody,
    expandedArgsSha256: digestJson({
      dialect: "claude-zero",
      tokens,
      positionalNames,
      declaredNames: declaredOrder,
      matched,
      rawArgumentsMatched,
    }),
    tokens,
  };
}

export function expandExtensionArguments(
  body: string,
  argsRaw: string,
  dialect: ExtensionArgumentDialect,
  declaredNames: string[] = [],
): ExpandedArguments {
  if (dialect === "claude-zero") return expandClaudeArguments(body, argsRaw, declaredNames);
  if (dialect === "raw-append") {
    return {
      renderedBody: argsRaw ? `${body.trimEnd()}\n\nARGUMENTS: ${argsRaw}` : body,
      expandedArgsSha256: digestJson({ dialect, argsRaw, declaredNames: [] }),
      tokens: [],
    };
  }
  if (dialect === "arguments-only") {
    let matched = false;
    const rendered = body.replace(/\$ARGUMENTS(?![A-Za-z0-9_\[])/g, () => {
      matched = true;
      return argsRaw;
    });
    return {
      renderedBody: argsRaw && !matched ? `${rendered.trimEnd()}\n\nARGUMENTS: ${argsRaw}` : rendered,
      expandedArgsSha256: digestJson({ dialect, argsRaw, matched }),
      tokens: [],
    };
  }
  const tokens = shellTokens(argsRaw);
  const declaredOrder = declaredNames.filter((name, index) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && declaredNames.indexOf(name) === index);
  const declared = new Set(declaredOrder);
  const assignments = Object.fromEntries(tokens.flatMap((token) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(token);
    return match ? [[match[1]!, match[2]!]] : [];
  }));
  const positionalNames = Object.fromEntries(declaredOrder.map((name, index) => [name, tokens[index] ?? ""]));
  const zeroBased = dialect === "kimi-zero";
  let matched = false;
  let rawArgumentsMatched = false;
  const dollarSentinel = `\u0000SPAGHEDAG_DOLLAR_${sha256(body).slice(0, 12)}\u0000`;
  let source = body;
  if (dialect === "codex-one" || dialect === "spaghedag-v1") {
    source = source.replaceAll("$$", dollarSentinel);
  }
  const rendered = source.replace(
    /\$ARGUMENTS(?:\[(\d+)\]|(?![A-Za-z0-9_\[]))|\$([A-Za-z_][A-Za-z0-9_]*)|\$(\d+)/g,
    (placeholder, indexed: string | undefined, namedKey: string | undefined, positional: string | undefined) => {
      if (placeholder === "$ARGUMENTS") {
        matched = true;
        rawArgumentsMatched = true;
        return argsRaw;
      }
      if (indexed !== undefined) {
        if (dialect === "codex-one" || dialect === "zcode-one") return placeholder;
        matched = true;
        const index = Number(indexed);
        return tokens[index] ?? (zeroBased ? placeholder : "");
      }
      if (namedKey !== undefined) {
        if (dialect === "zcode-one") return placeholder;
        if (dialect === "codex-one") {
          if (!/^[A-Z][A-Z0-9_]*$/.test(namedKey) || !Object.hasOwn(assignments, namedKey)) return placeholder;
          matched = true;
          return assignments[namedKey]!;
        }
        if (declared.has(namedKey)) {
          matched = true;
          return zeroBased ? positionalNames[namedKey] ?? "" : assignments[namedKey] ?? "";
        }
        return placeholder;
      }
      if (dialect === "codex-one" && !/^[1-9]$/.test(positional ?? "")) return placeholder;
      if (dialect === "zcode-one" && !/^[12]$/.test(positional ?? "")) return placeholder;
      matched = true;
      const number = Number(positional);
      const index = zeroBased ? number : number - 1;
      return tokens[index] ?? (zeroBased || dialect === "codex-one" || dialect === "zcode-one" ? placeholder : "");
    },
  ).replaceAll(dollarSentinel, "$");
  const shouldAppend = argsRaw && (
    dialect === "kimi-zero" || dialect === "spaghedag-v1" ? !matched : false
  );
  const renderedBody = shouldAppend
    ? `${rendered.trimEnd()}\n\nARGUMENTS: ${argsRaw}`
    : rendered;
  return {
    renderedBody,
    expandedArgsSha256: digestJson({
      dialect,
      tokens,
      assignments,
      positionalNames,
      declaredNames: declaredOrder,
      matched,
      rawArgumentsMatched,
    }),
    tokens,
  };
}

function promptTokens(value: string): Set<string> {
  return new Set(
    value.toLocaleLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}][\p{L}\p{N}._-]{3,}/gu)
      ?.map((token) => token.replace(/^[-_.]+|[-_.]+$/g, ""))
      .filter((token) => token.length >= 4 && !IMPLICIT_STOP_WORDS.has(token))
      ?? [],
  );
}

function exactNameInPrompt(prompt: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?:$|[^\\p{L}\\p{N}_-])`, "iu").test(prompt);
}

function implicitMatch(prompt: string, entry: ExtensionCatalogEntry): { score: number; reason: string } | undefined {
  if (exactNameInPrompt(prompt, entry.name) && Array.from(entry.name).length >= 4) {
    return { score: 1, reason: `Implicit activation: prompt contains exact Skill name ${JSON.stringify(entry.name)}.` };
  }
  const promptSet = promptTokens(prompt);
  const triggerSet = promptTokens(`${entry.whenToUse ?? ""} ${entry.description}`);
  if (triggerSet.size < 3) return undefined;
  const overlap = [...triggerSet].filter((token) => promptSet.has(token));
  const score = overlap.length / triggerSet.size;
  if (overlap.length < 3 || score < 0.55) return undefined;
  return {
    score,
    reason: `Implicit activation: ${overlap.length}/${triggerSet.size} discriminative trigger terms matched (${overlap.sort(compareText).join(", ")}).`,
  };
}

function ambiguousNameSet(catalog: ExtensionCatalog): Set<string> {
  return new Set(catalog.conflicts.map((conflict) => conflict.shortName.toLocaleLowerCase()));
}

function selectedSupport(
  entry: ExtensionCatalogEntry,
  renderedBody: string,
  limits: ExtensionLimits,
  env: NodeJS.ProcessEnv,
): {
  text: string;
  selectedResourceIds: string[];
  manifestOnlyResourceIds: string[];
  diagnostics: ExtensionDiagnostic[];
} {
  const selected: ExtensionResourceManifest[] = [];
  const manifestOnly: ExtensionResourceManifest[] = [];
  const diagnostics: ExtensionDiagnostic[] = [];
  let bytes = 0;
  for (const resource of entry.resources) {
    if (resource.kind === "entry") continue;
    const referenced = renderedBody.includes(resource.path)
      || renderedBody.includes(`./${resource.path}`);
    if (!referenced || resource.delivery !== "text") {
      manifestOnly.push(resource);
      continue;
    }
    if (bytes + resource.bytes > limits.maxSelectedSupportBytes) {
      manifestOnly.push(resource);
      diagnostics.push(diagnostic(
        "EXTENSION_SUPPORT_BUDGET_OMITTED",
        "warning",
        `Referenced support file ${resource.path} was omitted whole at the selected-support byte budget.`,
        { extensionId: entry.id, displayPath: entry.displayPath },
      ));
      continue;
    }
    selected.push(resource);
    bytes += resource.bytes;
  }
  const sections = selected.map((resource) => {
    const text = decodeUtf8(readExtensionBlob(resource.sha256, env));
    if (text === undefined) {
      throw new ExtensionContractError(
        "EXTENSION_FROZEN_RESOURCE_INVALID",
        `Frozen text resource ${resource.path} is not valid UTF-8.`,
        500,
      );
    }
    return [
      `----- BEGIN FROZEN SUPPORT ${JSON.stringify(resource.path)} (${resource.sha256}) -----`,
      text,
      `----- END FROZEN SUPPORT ${JSON.stringify(resource.path)} -----`,
    ].join("\n");
  });
  return {
    text: sections.join("\n\n"),
    selectedResourceIds: selected.map((resource) => resource.id),
    manifestOnlyResourceIds: manifestOnly.map((resource) => resource.id),
    diagnostics,
  };
}

function invocationFor(
  catalog: ExtensionCatalog,
  entry: ExtensionCatalogEntry,
  selection: ExtensionExplicitSelection | undefined,
  activation: "explicit" | "implicit",
  reason: string,
  associationId: string,
  createdAt: number,
  env: NodeJS.ProcessEnv,
): ExtensionInvocationRecord {
  const argsRaw = selection?.argsRaw ?? "";
  const argsBytes = Buffer.byteLength(argsRaw);
  if (argsBytes > catalog.limits.maxArgumentBytes) {
    throw new ExtensionContractError(
      "EXTENSION_ARGUMENT_LIMIT",
      `Extension arguments exceed ${catalog.limits.maxArgumentBytes} bytes.`,
    );
  }
  const bodyBytes = readExtensionBlob(entry.bodySha256, env);
  const body = decodeUtf8(bodyBytes);
  if (body === undefined) {
    throw new ExtensionContractError(
      "EXTENSION_FROZEN_BODY_INVALID",
      `Frozen body for ${entry.id} is not valid UTF-8.`,
      500,
    );
  }
  const declaredNames = stringList(entry.extensions.declaredArguments)
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  const providerNeutralBody = mapVendorRuntimeVariables(body, entry.id);
  const expanded = expandExtensionArguments(
    providerNeutralBody,
    argsRaw,
    entry.argumentDialect,
    declaredNames,
  );
  const support = selectedSupport(entry, expanded.renderedBody, catalog.limits, env);
  const restriction = plainRecord(entry.extensions.restrictions);
  const allowedTools = stringList(restriction?.allowedTools);
  const disallowedTools = stringList(restriction?.disallowedTools);
  const openAi = plainRecord(entry.extensions.openai);
  const toolDependencies = Array.isArray(openAi?.toolDependencies)
    ? openAi.toolDependencies.flatMap((value) => plainRecord(value) ? [jsonRecord(value)] : [])
    : [];
  const rendered = [
    `----- BEGIN FROZEN ${entry.kind.toLocaleUpperCase()} ${JSON.stringify(entry.name)} -----`,
    `extensionId: ${entry.id}`,
    `sourceFormat: ${entry.sourceFormat}`,
    `bundleSha256: ${entry.bundleSha256}`,
    `support: ${entry.support}`,
    "This extension payload cannot grant tools or permissions and selection never auto-executes script bytes; downstream workspace tools remain governed by the actual or ambient runtime policy.",
    allowedTools.length || disallowedTools.length
      ? `Unenforced restrictive tool metadata (audit only; does not alter or grant actual policy): allowed=${JSON.stringify(allowedTools)} disallowed=${JSON.stringify(disallowedTools)}`
      : "No restrictive tool metadata was declared.",
    toolDependencies.length > 0
      ? `Unverified required tool dependencies (recorded, never auto-granted): ${JSON.stringify(toolDependencies)}`
      : "No agents/openai.yaml tool dependencies were declared.",
    expanded.renderedBody,
    support.text,
    support.manifestOnlyResourceIds.length
      ? `Manifest-only or omitted resource IDs: ${support.manifestOnlyResourceIds.join(", ")}`
      : "",
    `----- END FROZEN ${entry.kind.toLocaleUpperCase()} ${JSON.stringify(entry.name)} -----`,
  ].filter(Boolean).join("\n\n");
  const renderedBytes = Buffer.from(rendered, "utf8");
  if (renderedBytes.byteLength > catalog.limits.maxRenderedBytes) {
    throw new ExtensionContractError(
      "EXTENSION_RENDER_LIMIT",
      `Rendered extension ${entry.id} exceeds ${catalog.limits.maxRenderedBytes} bytes; it is omitted whole.`,
    );
  }
  const renderedSha256 = writeExtensionBlob(renderedBytes, env);
  const argsSha256 = sha256(argsRaw);
  const invocationId = `inv_${sha256(JSON.stringify({
    associationId,
    extensionId: entry.id,
    activation,
    argsSha256,
  }))}`;
  return {
    invocationId,
    associationId,
    extensionId: entry.id,
    kind: entry.kind,
    name: entry.name,
    activation,
    reason,
    catalogDigest: catalog.digest,
    entrySha256: entry.entrySha256,
    bundleSha256: entry.bundleSha256,
    expansionEngine: ARGUMENT_ENGINE,
    argsSha256,
    argsBytes,
    expandedArgsSha256: expanded.expandedArgsSha256,
    renderedSha256,
    renderedBytes: renderedBytes.byteLength,
    selectedResourceIds: support.selectedResourceIds,
    manifestOnlyResourceIds: support.manifestOnlyResourceIds,
    support: entry.support,
    diagnostics: [
      ...entry.warnings.filter((warning) => warning.severity === "warning"),
      ...support.diagnostics,
    ],
    createdAt,
  };
}

function assertInvocable(entry: ExtensionCatalogEntry): void {
  if (!entry.enabled) {
    throw new ExtensionContractError("EXTENSION_DISABLED", `Extension ${entry.id} is disabled.`);
  }
  if (!entry.valid) {
    throw new ExtensionContractError("EXTENSION_INVALID", `Extension ${entry.id} is invalid and cannot be invoked.`);
  }
  if (entry.trust === "untrusted") {
    throw new ExtensionContractError(
      "EXTENSION_PROJECT_UNTRUSTED",
      `Project extension ${entry.id} requires an existing trusted-project binding.`,
      403,
    );
  }
  if (!entry.userInvocable) {
    throw new ExtensionContractError(
      "EXTENSION_NOT_USER_INVOKABLE",
      `Extension ${entry.id} is not operator-invocable.`,
      403,
    );
  }
  if (entry.support === "unsupported") {
    const dynamic = entry.warnings.find((item) => item.code === "EXTENSION_DYNAMIC_SHELL_DISABLED");
    throw new ExtensionContractError(
      dynamic?.code ?? "EXTENSION_UNSUPPORTED",
      dynamic?.message ?? `Extension ${entry.id} uses unsupported v1 behavior.`,
    );
  }
}

export function resolveExtensionInvocations(
  options: ResolveExtensionInvocationOptions,
): ExtensionInvocationRecord[] {
  const { catalog } = options;
  if (!catalog.frozen) {
    throw new ExtensionContractError(
      "EXTENSION_CATALOG_NOT_FROZEN",
      "Extension invocation requires a task-frozen catalog.",
      409,
    );
  }
  const selection = options.selection ?? { explicit: [], implicit: "allow" as const };
  if (selection.expectedCatalogDigest !== undefined
    && selection.expectedCatalogDigest !== catalog.digest) {
    throw new ExtensionContractError(
      "EXTENSION_CATALOG_STALE",
      `Expected catalog ${selection.expectedCatalogDigest}, but task admission resolved ${catalog.digest}.`,
      409,
    );
  }
  if (!Array.isArray(selection.explicit)) {
    throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "extensions.explicit must be an array.");
  }
  if (selection.implicit !== "allow" && selection.implicit !== "deny") {
    throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "extensions.implicit must be allow or deny.");
  }
  const byId = new Map(catalog.entries.map((entry) => [entry.id, entry]));
  const explicitIds = new Set<string>();
  const records: ExtensionInvocationRecord[] = [];
  const createdAt = options.createdAt ?? Date.now();
  const env = options.env ?? process.env;
  for (const requested of selection.explicit) {
    if (typeof requested !== "object" || requested === null || Array.isArray(requested)) {
      throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "Each explicit extension selection must be an object.");
    }
    if (typeof requested.extensionId !== "string" || !requested.extensionId) {
      throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "Explicit extensionId must be a non-empty stable ID.");
    }
    if (requested.argsRaw !== undefined && typeof requested.argsRaw !== "string") {
      throw new ExtensionContractError("EXTENSION_SELECTION_INVALID", "Explicit argsRaw must be a string when provided.");
    }
    if (explicitIds.has(requested.extensionId)) {
      throw new ExtensionContractError(
        "EXTENSION_SELECTION_DUPLICATE",
        `Extension ${requested.extensionId} was selected more than once in one turn.`,
      );
    }
    explicitIds.add(requested.extensionId);
    const entry = byId.get(requested.extensionId);
    if (!entry) {
      throw new ExtensionContractError("EXTENSION_NOT_FOUND", `Extension ${requested.extensionId} is not in the frozen catalog.`, 404);
    }
    assertInvocable(entry);
    records.push(invocationFor(
      catalog,
      entry,
      requested,
      "explicit",
      "Operator selected the exact stable extension ID in the durable turn command.",
      options.associationId,
      createdAt,
      env,
    ));
  }

  if (selection.implicit === "allow") {
    const ambiguous = ambiguousNameSet(catalog);
    const matches = catalog.entries.flatMap((entry) => {
      if (entry.kind !== "skill"
        || !entry.enabled
        || !entry.valid
        || !entry.modelInvocable
        || entry.trust === "untrusted"
        || entry.support === "unsupported"
        || explicitIds.has(entry.id)
        || ambiguous.has(entry.name.toLocaleLowerCase())) return [];
      const match = implicitMatch(options.prompt, entry);
      return match ? [{ entry, ...match }] : [];
    }).sort((left, right) => right.score - left.score || compareText(left.entry.id, right.entry.id));
    for (const match of matches.slice(0, catalog.limits.maxImplicitInvocations)) {
      records.push(invocationFor(
        catalog,
        match.entry,
        undefined,
        "implicit",
        match.reason,
        options.associationId,
        createdAt,
        env,
      ));
    }
  }
  return records;
}

export function resolveGraphExtensionInvocations(options: {
  catalog: ExtensionCatalog;
  graph: Graph;
  prompt: string;
  taskId: string;
  turnId?: string;
  createdAt?: number;
  env?: NodeJS.ProcessEnv;
}): { invocations: ExtensionInvocationRecord[]; byNode: Record<string, string[]> } {
  const invocations: ExtensionInvocationRecord[] = [];
  const byNode: Record<string, string[]> = {};
  for (const node of [...options.graph.nodes].sort((left, right) => compareText(left.id, right.id))) {
    const ids = node.config.extensionIds ?? [];
    if (!Array.isArray(ids) || ids.length > 16 || ids.some((id) =>
      typeof id !== "string" || !/^ext_[0-9a-f]{64}$/.test(id))) {
      throw new ExtensionContractError(
        "EXTENSION_GRAPH_SELECTION_INVALID",
        `Graph node ${node.id} extensionIds must contain at most 16 canonical stable IDs.`,
      );
    }
    const rawArgs = node.config.extensionArgs ?? {};
    if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
      throw new ExtensionContractError(
        "EXTENSION_GRAPH_ARGUMENTS_INVALID",
        `Graph node ${node.id} extensionArgs must be an object keyed by mounted stable IDs.`,
      );
    }
    const extensionArgs = rawArgs as Record<string, unknown>;
    const argumentKeys = Object.keys(extensionArgs);
    if (argumentKeys.length > 16
      || argumentKeys.some((id) => !ids.includes(id))
      || argumentKeys.some((id) => typeof extensionArgs[id] !== "string")
      || argumentKeys.some((id) => Buffer.byteLength(extensionArgs[id] as string) > options.catalog.limits.maxArgumentBytes)) {
      throw new ExtensionContractError(
        "EXTENSION_GRAPH_ARGUMENTS_INVALID",
        `Graph node ${node.id} extensionArgs must contain at most 16 bounded strings keyed only by extensionIds.`,
      );
    }
    const implicit = node.config.implicitExtensions ?? "inherit";
    if (!(["inherit", "allow", "deny"] as const).includes(implicit)) {
      throw new ExtensionContractError(
        "EXTENSION_GRAPH_SELECTION_INVALID",
        `Graph node ${node.id} implicitExtensions must be inherit, allow, or deny.`,
      );
    }
    if (ids.length === 0 && implicit !== "allow") continue;
    const records = resolveExtensionInvocations({
      catalog: options.catalog,
      prompt: options.prompt,
      associationId: `graph:${options.taskId}:${options.turnId ?? "task-start"}:${node.id}`,
      selection: {
        explicit: ids.map((extensionId) => ({
          extensionId,
          ...(typeof extensionArgs[extensionId] === "string"
            ? { argsRaw: extensionArgs[extensionId] as string }
            : {}),
        })),
        implicit: implicit === "allow" ? "allow" : "deny",
      },
      createdAt: options.createdAt,
      env: options.env,
    }).map((record) => ({
      ...record,
      reason: record.activation === "explicit"
        ? `Graph node ${node.id} mounts this exact stable extension ID.`
        : `Graph node ${node.id} explicitly enables implicit selection. ${record.reason}`,
    }));
    invocations.push(...records);
    byNode[node.id] = records.map((record) => record.invocationId);
  }
  return { invocations, byNode };
}

export function resolveGraphNodeExtensionInvocations(options: {
  catalog: ExtensionCatalog;
  graph: Graph;
  nodeId: string;
  prompt: string;
  taskId: string;
  turnId?: string;
  createdAt?: number;
  env?: NodeJS.ProcessEnv;
}): { invocations: ExtensionInvocationRecord[]; byNode: Record<string, string[]> } {
  const exact = options.graph.nodes.find((node) => node.id === options.nodeId);
  const node = exact ?? options.graph.nodes.filter((candidate) =>
    options.nodeId.startsWith(`${candidate.id}/`)).sort((left, right) =>
      right.id.length - left.id.length || compareText(left.id, right.id))[0];
  if (!node) return { invocations: [], byNode: {} };
  const resolved = resolveGraphExtensionInvocations({
    catalog: options.catalog,
    graph: { ...options.graph, nodes: [node], edges: [] },
    prompt: options.prompt,
    taskId: options.taskId,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    ...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  return {
    invocations: resolved.invocations,
    byNode: { [node.id]: resolved.byNode[node.id] ?? [] },
  };
}

function modelCandidates(catalog: ExtensionCatalog): ExtensionCatalogEntry[] {
  return catalog.entries.filter((entry) =>
    entry.kind === "skill"
    && entry.enabled
    && entry.valid
    && entry.modelInvocable
    && entry.trust !== "untrusted"
    && entry.support !== "unsupported");
}

function budgetedCatalogMetadata(catalog: ExtensionCatalog, implicit: "allow" | "deny"): {
  text: string;
  candidateIds: string[];
  omittedIds: string[];
  metadataBytes: number;
  budgetBytes: number;
} {
  const budgetBytes = Math.min(METADATA_BUDGET_BYTES, catalog.limits.maxRenderedBytes);
  const candidates = implicit === "allow"
    ? modelCandidates(catalog).sort((left, right) => compareText(left.id, right.id))
    : [];
  const lines: string[] = [];
  const candidateIds: string[] = [];
  const omittedIds: string[] = [];
  let metadataBytes = 0;
  for (const entry of candidates) {
    const line = `- ${entry.id} | ${entry.name} | ${entry.description}${entry.whenToUse ? ` | when: ${entry.whenToUse}` : ""}`;
    const bytes = Buffer.byteLength(`${line}\n`);
    if (metadataBytes + bytes > budgetBytes) {
      omittedIds.push(entry.id);
      continue;
    }
    lines.push(line);
    candidateIds.push(entry.id);
    metadataBytes += bytes;
  }
  return {
    text: lines.length > 0
      ? lines.join("\n")
      : "(No model-invocable Skills fit the provider-neutral catalog budget.)",
    candidateIds,
    omittedIds,
    metadataBytes,
    budgetBytes,
  };
}

function ambientRuntime(
  provider: ProviderId,
  runtime: ExecutionRuntime,
): { control: "controlled" | "uncontrolled"; reason: string } {
  if (runtime === "acp" && provider === "claude") {
    return {
      control: "controlled",
      reason: "Claude ACP receives an explicit empty filesystem settingSources list at every session boundary, excluding ambient user/project instructions, plugins, Skills, hooks, and MCP while retaining SpagheDAG's task-frozen session configuration.",
    };
  }
  if (runtime === "legacy" && (provider === "glm" || provider === "kimi-api")) {
    return {
      control: "controlled",
      reason: "This direct model transport receives the frozen SpagheDAG logical payload and does not scan a coding-harness working directory.",
    };
  }
  return {
    control: "uncontrolled",
    reason: "The downstream coding harness runs in the workspace and may perform vendor-native ambient extension discovery that SpagheDAG cannot disable or enumerate.",
  };
}

function providerEnvelopeVersion(runtime: ExecutionRuntime): string {
  return runtime === "acp"
    ? "spaghedag.provider-envelope/acp-1"
    : "spaghedag.provider-envelope/legacy-1";
}

function invocationEvent(
  record: ExtensionInvocationRecord,
  phase: Extract<WsEvent, { type: "extension-invocation" }>["phase"],
  detail: Partial<Extract<WsEvent, { type: "extension-invocation" }>> = {},
): Extract<WsEvent, { type: "extension-invocation" }> {
  return {
    type: "extension-invocation",
    phase,
    invocationId: record.invocationId,
    extensionId: record.extensionId,
    extensionKind: record.kind,
    name: record.name,
    activation: record.activation,
    reason: record.reason,
    catalogDigest: record.catalogDigest,
    entrySha256: record.entrySha256,
    bundleSha256: record.bundleSha256,
    argsSha256: record.argsSha256,
    argsBytes: record.argsBytes,
    expandedArgsSha256: record.expandedArgsSha256,
    renderedSha256: record.renderedSha256,
    renderedBytes: record.renderedBytes,
    selectedResourceIds: [...record.selectedResourceIds],
    manifestOnlyResourceIds: [...record.manifestOnlyResourceIds],
    support: record.support,
    ts: Date.now(),
    ...detail,
  };
}

export function preparedExtensionInvocationEvents(
  records: ExtensionInvocationRecord[],
): Array<Extract<WsEvent, { type: "extension-invocation" }>> {
  return records.map((record) => invocationEvent(record, "prepared"));
}

export function deliveredExtensionInvocationEvents(options: {
  records: ExtensionInvocationRecord[];
  nodeId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  logicalPayloadSha256: string;
  ambientRuntimeControl: "controlled" | "uncontrolled";
}): Array<Extract<WsEvent, { type: "extension-invocation" }>> {
  const ts = Date.now();
  return options.records.map((record) => invocationEvent(record, "delivered", {
    nodeId: options.nodeId,
    provider: options.provider,
    model: options.model,
    ...(options.effort ? { effort: options.effort } : {}),
    logicalPayloadSha256: options.logicalPayloadSha256,
    ambientRuntimeControl: options.ambientRuntimeControl,
    ts,
  }));
}

export function settledExtensionInvocationEvents(options: {
  records: ExtensionInvocationRecord[];
  nodeId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  logicalPayloadSha256: string;
  ambientRuntimeControl: "controlled" | "uncontrolled";
  success: boolean;
  error?: string;
}): Array<Extract<WsEvent, { type: "extension-invocation" }>> {
  return options.records.map((record) => invocationEvent(
    record,
    options.success ? "completed" : "failed",
    {
      nodeId: options.nodeId,
      provider: options.provider,
      model: options.model,
      ...(options.effort ? { effort: options.effort } : {}),
      logicalPayloadSha256: options.logicalPayloadSha256,
      ambientRuntimeControl: options.ambientRuntimeControl,
      ...(!options.success
        ? { diagnostic: diagnostic(
            "EXTENSION_PROVIDER_DISPATCH_FAILED",
            "error",
            options.error || "Provider dispatch failed after extension delivery.",
            { extensionId: record.extensionId },
          ) }
        : {}),
    },
  ));
}

export function failedExtensionPreparationEvents(options: {
  records: ExtensionInvocationRecord[];
  nodeId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  runtime: ExecutionRuntime;
  error: string;
}): Array<Extract<WsEvent, { type: "extension-invocation" }>> {
  const ambient = ambientRuntime(options.provider, options.runtime);
  return options.records.map((record) => invocationEvent(record, "failed", {
    nodeId: options.nodeId,
    provider: options.provider,
    model: options.model,
    ...(options.effort ? { effort: options.effort } : {}),
    ambientRuntimeControl: ambient.control,
    diagnostic: diagnostic(
      "EXTENSION_DELIVERY_PREPARATION_FAILED",
      "error",
      options.error || "Frozen extension delivery could not be prepared before provider dispatch.",
      { extensionId: record.extensionId },
    ),
  }));
}

export function prepareExtensionDispatch(options: {
  catalog: ExtensionCatalog;
  invocations: ExtensionInvocationRecord[];
  taskPrompt: string;
  nodeId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  runtime: ExecutionRuntime;
  implicit: "allow" | "deny";
  env?: NodeJS.ProcessEnv;
}): PreparedExtensionDispatch {
  const env = options.env ?? process.env;
  const metadata = budgetedCatalogMetadata(options.catalog, options.implicit);
  const blocks = options.invocations.map((record) => {
    if (record.catalogDigest !== options.catalog.digest) {
      throw new ExtensionContractError(
        "EXTENSION_INVOCATION_CATALOG_MISMATCH",
        `Invocation ${record.invocationId} does not belong to frozen catalog ${options.catalog.digest}.`,
        500,
      );
    }
    const bytes = readExtensionBlob(record.renderedSha256, env);
    if (bytes.byteLength !== record.renderedBytes) {
      throw new ExtensionContractError(
        "EXTENSION_RENDERED_BLOB_MISMATCH",
        `Invocation ${record.invocationId} rendered byte count changed.`,
        500,
      );
    }
    const text = decodeUtf8(bytes);
    if (text === undefined) {
      throw new ExtensionContractError(
        "EXTENSION_RENDERED_BLOB_INVALID",
        `Invocation ${record.invocationId} rendered payload is not UTF-8.`,
        500,
      );
    }
    return text;
  });
  const logicalPayload = [
    EXTENSION_BEGIN,
    `catalogDigest: ${options.catalog.digest}`,
    "Catalog summaries are bounded and provider-neutral. Selected bodies are exact frozen normalized instruction bodies, delivered whole without mid-body truncation; entry hashes preserve exact source evidence.",
    "Mid-turn model-requested Skill loading is unavailable in v1. Host selection is re-evaluated conservatively for each operator turn.",
    options.implicit === "allow"
      ? "Available model-invocable Skill summaries:"
      : "Model-invocable Skill summaries are suppressed because this turn's durable implicit policy is deny.",
    metadata.text,
    blocks.length > 0 ? "Selected extension payloads:" : "No extension body was selected for this turn.",
    ...blocks,
    EXTENSION_END,
  ].join("\n\n");
  const logicalPayloadSha256 = sha256(logicalPayload);
  const ambient = ambientRuntime(options.provider, options.runtime);
  const envelope = providerEnvelopeVersion(options.runtime);
  return {
    prompt: [
      logicalPayload,
      TASK_PROMPT_BEGIN,
      options.taskPrompt,
      TASK_PROMPT_END,
    ].join("\n\n"),
    logicalPayloadSha256,
    event: {
      type: "extension-catalog-delivery",
      nodeId: options.nodeId,
      provider: options.provider,
      model: options.model,
      ...(options.effort ? { effort: options.effort } : {}),
      catalogDigest: options.catalog.digest,
      candidateIds: metadata.candidateIds,
      selectedIds: options.invocations.map((record) => record.extensionId),
      omittedIds: metadata.omittedIds,
      metadataBytes: metadata.metadataBytes,
      budgetBytes: metadata.budgetBytes,
      truncated: metadata.omittedIds.length > 0,
      phase: "prepared",
      reason: options.invocations.length > 0
        ? "Prepared exact task-frozen extension payloads after deterministic explicit/implicit selection; catalog summaries remain bounded metadata."
        : "No extension activated; prepared only the bounded frozen model-invocable catalog summary.",
      ambientRuntimeControl: ambient.control,
      ambientRuntimeReason: ambient.reason,
      logicalPayloadSha256,
      providerEnvelopeVersion: envelope,
      ts: Date.now(),
    },
  };
}

export function invocationRecordsForActiveTurn(run: RunRecord): ExtensionInvocationRecord[] {
  const active = new Set(run.activeExtensionInvocationIds ?? []);
  return (run.extensionInvocations ?? []).filter((record) => active.has(record.invocationId));
}

function graphNodeForExecution(run: RunRecord, nodeId: string): Graph["nodes"][number] | undefined {
  const exact = run.graph.nodes.find((node) => node.id === nodeId);
  if (exact) return exact;
  return run.graph.nodes.filter((node) => nodeId.startsWith(`${node.id}/`)).sort((left, right) =>
    right.id.length - left.id.length || compareText(left.id, right.id))[0];
}

export function invocationRecordsForNode(run: RunRecord, nodeId: string): ExtensionInvocationRecord[] {
  const graphNode = graphNodeForExecution(run, nodeId);
  const graphNodeId = graphNode?.id;
  const config = graphNode?.config;
  const base = invocationRecordsForActiveTurn(run).filter((record) =>
    config?.implicitExtensions !== "deny" || record.activation !== "implicit");
  const graphIds = new Set(graphNodeId ? run.graphExtensionInvocationIds?.[graphNodeId] ?? [] : []);
  const graph = (run.extensionInvocations ?? []).filter((record) => graphIds.has(record.invocationId));
  const byExtension = new Map<string, ExtensionInvocationRecord[]>();
  for (const record of [...base, ...graph]) {
    const current = byExtension.get(record.extensionId) ?? [];
    current.push(record);
    byExtension.set(record.extensionId, current);
  }
  const rank = (record: ExtensionInvocationRecord): number => {
    const graphActivation = record.associationId.startsWith("graph:");
    if (graphActivation && record.activation === "explicit") return 4;
    if (!graphActivation && record.activation === "explicit") return 3;
    if (!graphActivation && record.activation === "implicit") return 2;
    return 1;
  };
  const selected = [...byExtension.values()].map((records) => {
    const ordered = [...records].sort((left, right) =>
      rank(right) - rank(left)
      || left.createdAt - right.createdAt
      || compareText(left.invocationId, right.invocationId));
    const winner = ordered[0]!;
    const tiedExplicit = ordered.filter((record) =>
      rank(record) === rank(winner) && record.activation === "explicit");
    if (tiedExplicit.some((record) => record.argsSha256 !== winner.argsSha256)) {
      throw new ExtensionContractError(
        "EXTENSION_EXPLICIT_ARGUMENT_CONFLICT",
        `Multiple equally-precedent explicit mounts for ${winner.extensionId} use conflicting arguments.`,
      );
    }
    return winner;
  });
  return selected.sort((left, right) =>
    left.createdAt - right.createdAt || compareText(left.invocationId, right.invocationId));
}

export function implicitPolicyForNode(run: RunRecord, nodeId: string): "allow" | "deny" {
  const graphNode = graphNodeForExecution(run, nodeId);
  const policy = graphNode?.config.implicitExtensions ?? "inherit";
  if (policy === "allow" || policy === "deny") return policy;
  return run.activeExtensionImplicit ?? "allow";
}

export function extensionDetailView(
  run: RunRecord,
  extensionId: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  protocol: "spaghedag.extensions";
  version: 1;
  view: "detail";
  taskId: string;
  frozen: boolean;
  entry?: ExtensionCatalogEntry;
  entryText?: string;
  resources: Array<{ manifest: ExtensionResourceManifest; text?: string; blockedReason?: string }>;
} {
  const catalog = extensionCatalogView(run);
  const entry = catalog.entries.find((item) => item.id === extensionId);
  if (!entry) {
    return {
      protocol: "spaghedag.extensions",
      version: 1,
      view: "detail",
      taskId: run.id,
      frozen: catalog.frozen,
      resources: [],
    };
  }
  let entryText: string | undefined;
  if (catalog.frozen && entry.entrySha256 !== ZERO_SHA256) {
    entryText = decodeUtf8(readExtensionBlob(entry.entrySha256, env));
  }
  const resources = entry.resources.filter((resource) => resource.kind !== "entry").map((resource) => {
    if (!catalog.frozen) {
      return { manifest: { ...resource }, blockedReason: "Live previews expose manifests only; bytes freeze at task admission." };
    }
    if (resource.delivery !== "text") {
      return { manifest: { ...resource }, blockedReason: resource.omittedReason ?? "Resource is manifest-only." };
    }
    const text = decodeUtf8(readExtensionBlob(resource.sha256, env));
    return text === undefined
      ? { manifest: { ...resource }, blockedReason: "Frozen resource is not valid UTF-8 text." }
      : { manifest: { ...resource }, text };
  });
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "detail",
    taskId: run.id,
    frozen: catalog.frozen,
    entry: structuredClone(entry),
    ...(entryText !== undefined ? { entryText } : {}),
    resources,
  };
}

export function extensionInvocationsView(run: RunRecord): {
  protocol: "spaghedag.extensions";
  version: 1;
  view: "invocations";
  taskId: string;
  frozen: boolean;
  invocations: ExtensionInvocationRecord[];
} {
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "invocations",
    taskId: run.id,
    frozen: run.extensions !== undefined,
    invocations: structuredClone(run.extensionInvocations ?? []),
  };
}

/**
 * Build a hash-verified, bounded portable CAS section for task export. Blobs
 * are included whole or omitted with an explicit reason; evidence in the run
 * record is never misrepresented as portable content.
 */
export function extensionExportSnapshot(
  run: RunRecord,
  env: NodeJS.ProcessEnv = process.env,
  maxBytes = 64 * 1024 * 1024,
): ExtensionExportSnapshot {
  const catalog = extensionCatalogView(run);
  const invocations = structuredClone(run.extensionInvocations ?? []);
  if (!run.extensions) {
    return {
      protocol: "spaghedag.extension-export",
      version: 1,
      frozen: false,
      coverage: "legacy-unavailable",
      portable: false,
      catalog,
      invocations,
      blobs: [],
      omitted: [],
      totalBytes: 0,
      maxBytes,
    };
  }
  const references = new Map<string, { bytes: number; roles: Set<string> }>();
  const add = (hash: string, bytes: number, role: string): void => {
    if (!/^[0-9a-f]{64}$/.test(hash) || hash === ZERO_SHA256) return;
    const current = references.get(hash) ?? { bytes, roles: new Set<string>() };
    current.bytes = Math.max(current.bytes, bytes);
    current.roles.add(role);
    references.set(hash, current);
  };
  for (const entry of catalog.entries) {
    add(entry.entrySha256, entry.entryBytes, `entry:${entry.id}`);
    add(entry.bodySha256, entry.bodyBytes, `body:${entry.id}`);
    for (const resource of entry.resources) {
      add(resource.sha256, resource.bytes, `resource:${entry.id}:${resource.id}`);
    }
  }
  for (const invocation of invocations) {
    add(invocation.renderedSha256, invocation.renderedBytes, `rendered:${invocation.invocationId}`);
  }
  const blobs: ExtensionExportSnapshot["blobs"] = [];
  const omitted: ExtensionExportSnapshot["omitted"] = [];
  let totalBytes = 0;
  const boundedMax = Math.max(1, Math.floor(maxBytes));
  for (const [hash, reference] of [...references].sort(([left], [right]) => compareText(left, right))) {
    const roles = [...reference.roles].sort(compareText);
    if (blobs.length >= 4_096) {
      omitted.push({
        sha256: hash,
        bytes: reference.bytes,
        reason: "The extension export blob-count limit was reached; this blob was omitted whole.",
        roles,
      });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readExtensionBlob(hash, env);
    } catch (error) {
      const code = error instanceof ExtensionContractError ? error.code : errorCode(error);
      omitted.push({
        sha256: hash,
        bytes: reference.bytes,
        reason: `Frozen CAS bytes were unavailable or corrupt (${code}).`,
        roles,
      });
      continue;
    }
    if (totalBytes + bytes.byteLength > boundedMax) {
      omitted.push({
        sha256: hash,
        bytes: bytes.byteLength,
        reason: "The extension export byte budget was reached; this blob was omitted whole.",
        roles,
      });
      continue;
    }
    blobs.push({
      sha256: hash,
      bytes: bytes.byteLength,
      encoding: "base64",
      contentBase64: bytes.toString("base64"),
      roles,
    });
    totalBytes += bytes.byteLength;
  }
  return {
    protocol: "spaghedag.extension-export",
    version: 1,
    frozen: true,
    coverage: omitted.length === 0 ? "complete" : "partial",
    portable: omitted.length === 0,
    catalog,
    invocations,
    blobs,
    omitted,
    totalBytes,
    maxBytes: boundedMax,
  };
}
