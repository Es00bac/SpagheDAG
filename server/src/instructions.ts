import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  InstructionResolution,
  InstructionSource,
  ProviderId,
  RunRecord,
  WsEvent,
} from "./types.js";

export const INSTRUCTION_LIMITS: InstructionResolution["limits"] = Object.freeze({
  maxFiles: 128,
  maxFileBytes: 64 * 1024,
  maxTotalBytes: 256 * 1024,
});

const MAX_SCAN_ENTRIES = 20_000;
const MAX_WARNINGS = 256;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".spaghedag"]);
const INSTRUCTION_BEGIN = "===== BEGIN SPAGHEDAG FROZEN INSTRUCTION STACK =====";
const INSTRUCTION_END = "===== END SPAGHEDAG FROZEN INSTRUCTION STACK =====";

interface Candidate {
  absolutePath: string;
  projectRelativePath?: string;
  scope: InstructionSource["scope"];
  name: string;
  displayPath: string;
  appliesTo: string;
  target: InstructionSource["target"];
}

export interface ResolveInstructionOptions {
  cwd: string;
  capturedAt?: number;
  /** Test seam; production discovery uses the process environment. */
  env?: NodeJS.ProcessEnv;
  /** Test seam; production discovery uses os.homedir(). */
  homeDir?: string;
  /** Test seam for exercising the same bounded algorithm with smaller caps. */
  limits?: Partial<InstructionResolution["limits"]>;
  /** Test seam for deterministic scan-limit coverage. */
  maxScanEntries?: number;
}

export interface PreparedInstructionDispatch {
  prompt: string;
  sources: InstructionSource[];
  event: Extract<WsEvent, { type: "instruction-delivery" }>;
}

export type InstructionResolutionView = InstructionResolution & {
  taskId: string;
  frozen: boolean;
};

export class InstructionContainmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstructionContainmentError";
  }
}

function sha256(value: crypto.BinaryLike): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function posixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function safeLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "�");
}

function quoted(value: string): string {
  return JSON.stringify(safeLabel(value));
}

function pushWarning(warnings: string[], warning: string): void {
  if (warnings.length < MAX_WARNINGS - 1) {
    warnings.push(warning);
    return;
  }
  if (warnings.length === MAX_WARNINGS - 1) {
    warnings.push("Additional instruction-discovery warnings were omitted at the warning limit.");
  }
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) return code;
  }
  return "unreadable";
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function instructionConfigDirectory(env: NodeJS.ProcessEnv, homeDir: string): string {
  const base = env.SPAGHEDAG_CONFIG_HOME?.trim()
    || env.XDG_CONFIG_HOME?.trim()
    || path.join(homeDir, ".config");
  return path.resolve(base, "spaghedag");
}

function userCandidates(options: ResolveInstructionOptions): Candidate[] {
  const env = options.env ?? process.env;
  const configDirectory = instructionConfigDirectory(env, options.homeDir ?? os.homedir());
  return ["AGENTS.md", "INSTRUCTIONS.md"].map((name) => ({
    absolutePath: path.join(configDirectory, name),
    scope: "user" as const,
    name,
    displayPath: `user:${name}`,
    appliesTo: "*",
    target: "all" as const,
  }));
}

function fixedProjectCandidates(root: string): Candidate[] {
  const candidate = (projectRelativePath: string): Candidate => ({
    absolutePath: path.join(root, ...projectRelativePath.split("/")),
    projectRelativePath,
    scope: "project",
    name: path.posix.basename(projectRelativePath),
    displayPath: `project:${projectRelativePath}`,
    appliesTo: ".",
    target: "all",
  });
  return [
    candidate(".spaghedag/INSTRUCTIONS.md"),
    candidate("AGENTS.md"),
    candidate("AGENTS.override.md"),
  ];
}

function nestedProjectCandidates(
  root: string,
  warnings: string[],
  maxScanEntries: number,
): Candidate[] {
  const result: Candidate[] = [];
  let scanned = 0;
  let limited = false;
  let directories = [""];
  while (directories.length > 0 && !limited) {
    const nextDirectories: string[] = [];
    for (const directory of directories) {
      const absoluteDirectory = directory
        ? path.join(root, ...directory.split("/"))
        : root;
      if (directory) {
        try {
          const state = fs.lstatSync(absoluteDirectory);
          if (state.isSymbolicLink()) {
            pushWarning(warnings, `Skipped symlink directory ${quoted(directory)} during instruction scan.`);
            continue;
          }
          if (!state.isDirectory()) {
            pushWarning(warnings, `Skipped non-directory scan path ${quoted(directory)}.`);
            continue;
          }
          const real = fs.realpathSync(absoluteDirectory);
          if (!within(root, real)) {
            throw new InstructionContainmentError(
              `Instruction scan directory ${quoted(directory)} resolves outside the selected project root.`,
            );
          }
        } catch (error) {
          if (error instanceof InstructionContainmentError) throw error;
          pushWarning(
            warnings,
            `Could not validate project directory ${quoted(directory)} (${errorCode(error)}).`,
          );
          continue;
        }
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absoluteDirectory, { withFileTypes: true });
      } catch (error) {
        pushWarning(
          warnings,
          `Could not scan project directory ${quoted(directory || ".")} (${errorCode(error)}).`,
        );
        continue;
      }
      entries.sort((left, right) => compareText(left.name, right.name));
      for (const entry of entries) {
        scanned += 1;
        if (scanned > maxScanEntries) {
          limited = true;
          break;
        }
        if (entry.isSymbolicLink()) {
          const relative = directory ? `${directory}/${entry.name}` : entry.name;
          if ((entry.name === "AGENTS.md" || entry.name === "AGENTS.override.md") && directory) {
            pushWarning(warnings, `Skipped symlink instruction file ${quoted(relative)}.`);
          } else if (entry.name !== "AGENTS.md" && entry.name !== "AGENTS.override.md") {
            pushWarning(warnings, `Skipped symlink entry ${quoted(relative)} during instruction scan.`);
          }
          continue;
        }
        if (entry.name === "AGENTS.md" || entry.name === "AGENTS.override.md") {
          if (!directory) continue; // Root files are in the fixed precedence group.
          const relative = `${directory}/${entry.name}`;
          if (entry.isFile()) {
            result.push({
              absolutePath: path.join(absoluteDirectory, entry.name),
              projectRelativePath: relative,
              scope: "subtree",
              name: entry.name,
              displayPath: `project:${safeLabel(relative)}`,
              appliesTo: safeLabel(directory),
              target: "all",
            });
          }
        }
        if (!entry.isDirectory() || SKIPPED_DIRECTORIES.has(entry.name)) continue;
        const relative = directory ? `${directory}/${entry.name}` : entry.name;
        nextDirectories.push(posixPath(relative));
      }
      if (limited) break;
    }
    directories = nextDirectories.sort(compareText);
  }
  if (limited) {
    pushWarning(
      warnings,
      `Instruction discovery stopped after scanning ${maxScanEntries} project entries.`,
    );
  }
  result.sort((left, right) => {
    const leftDirectory = left.appliesTo;
    const rightDirectory = right.appliesTo;
    const depth = leftDirectory.split("/").length - rightDirectory.split("/").length;
    if (depth !== 0) return depth;
    const directoryOrder = compareText(leftDirectory, rightDirectory);
    if (directoryOrder !== 0) return directoryOrder;
    const leftOverride = left.name === "AGENTS.override.md" ? 1 : 0;
    const rightOverride = right.name === "AGENTS.override.md" ? 1 : 0;
    return leftOverride - rightOverride;
  });
  return result;
}

type CandidateState =
  | { kind: "absent" }
  | { kind: "skip"; reason: string }
  | { kind: "file"; stat: fs.Stats };

function projectCandidateState(root: string, candidate: Candidate): CandidateState {
  const relative = candidate.projectRelativePath;
  if (!relative) throw new InstructionContainmentError("Project instruction candidate has no relative path.");
  const target = path.resolve(root, ...relative.split("/"));
  if (!within(root, target)) {
    throw new InstructionContainmentError(
      `Instruction path ${quoted(relative)} escapes the selected project root.`,
    );
  }
  const segments = relative.split("/").filter(Boolean);
  let cursor = root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { kind: "absent" };
      return { kind: "skip", reason: `Could not read instruction path ${quoted(relative)} (${errorCode(error)}).` };
    }
    if (stat.isSymbolicLink()) {
      return { kind: "skip", reason: `Skipped symlink instruction path ${quoted(relative)}.` };
    }
  }
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch (error) {
    return { kind: "skip", reason: `Could not resolve instruction path ${quoted(relative)} (${errorCode(error)}).` };
  }
  if (!within(root, real)) {
    throw new InstructionContainmentError(
      `Instruction path ${quoted(relative)} resolves outside the selected project root.`,
    );
  }
  const stat = fs.lstatSync(target);
  if (!stat.isFile()) {
    return { kind: "skip", reason: `Skipped non-regular instruction path ${quoted(relative)}.` };
  }
  return { kind: "file", stat };
}

function userCandidateState(candidate: Candidate): CandidateState {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidate.absolutePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "absent" };
    return {
      kind: "skip",
      reason: `Could not read user instruction ${quoted(candidate.displayPath)} (${errorCode(error)}).`,
    };
  }
  if (stat.isSymbolicLink()) {
    return { kind: "skip", reason: `Skipped symlink user instruction ${quoted(candidate.displayPath)}.` };
  }
  if (!stat.isFile()) {
    return { kind: "skip", reason: `Skipped non-regular user instruction ${quoted(candidate.displayPath)}.` };
  }
  return { kind: "file", stat };
}

function decodeUtf8Prefix(buffer: Buffer, limit: number): { content: string; bytes: number } | undefined {
  if (buffer.subarray(0, limit).includes(0)) return undefined;
  const minimum = Math.max(0, limit - 3);
  for (let end = limit; end >= minimum; end -= 1) {
    try {
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(buffer.subarray(0, end));
      return { content, bytes: end };
    } catch {
      // A multi-byte code point may cross the retained byte boundary.
    }
  }
  return undefined;
}

function readCandidate(
  root: string,
  candidate: Candidate,
  remainingBytes: number,
  maxFileBytes: number,
  warnings: string[],
): Omit<InstructionSource, "id" | "precedence" | "capturedAt"> | undefined {
  const state = candidate.projectRelativePath
    ? projectCandidateState(root, candidate)
    : userCandidateState(candidate);
  if (state.kind === "absent") return undefined;
  if (state.kind === "skip") {
    pushWarning(warnings, state.reason);
    return undefined;
  }
  if (remainingBytes <= 0) {
    pushWarning(
      warnings,
      `Omitted instruction ${quoted(candidate.displayPath)} because the aggregate byte limit was reached.`,
    );
    return undefined;
  }
  const inspectLimit = Math.min(state.stat.size, maxFileBytes + 4);
  let buffer: Buffer;
  try {
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    const handle = fs.openSync(candidate.absolutePath, fs.constants.O_RDONLY | noFollow);
    try {
      const opened = fs.fstatSync(handle);
      if (!opened.isFile()) {
        pushWarning(warnings, `Skipped non-regular instruction ${quoted(candidate.displayPath)}.`);
        return undefined;
      }
      buffer = Buffer.alloc(inspectLimit);
      let offset = 0;
      while (offset < inspectLimit) {
        const count = fs.readSync(handle, buffer, offset, inspectLimit - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      buffer = buffer.subarray(0, offset);
    } finally {
      fs.closeSync(handle);
    }
  } catch (error) {
    pushWarning(
      warnings,
      `Could not read instruction ${quoted(candidate.displayPath)} (${errorCode(error)}).`,
    );
    return undefined;
  }
  const retainedLimit = Math.min(buffer.length, maxFileBytes, remainingBytes);
  const decoded = decodeUtf8Prefix(buffer, retainedLimit);
  if (!decoded) {
    pushWarning(warnings, `Skipped binary or invalid UTF-8 instruction ${quoted(candidate.displayPath)}.`);
    return undefined;
  }
  const truncated = state.stat.size > decoded.bytes;
  if (truncated) {
    const reason = remainingBytes < Math.min(state.stat.size, maxFileBytes)
      ? "aggregate byte limit"
      : "per-file byte limit";
    pushWarning(warnings, `Truncated instruction ${quoted(candidate.displayPath)} at the ${reason}.`);
  }
  const retained = buffer.subarray(0, decoded.bytes);
  return {
    scope: candidate.scope,
    target: candidate.target,
    name: candidate.name,
    displayPath: candidate.displayPath,
    appliesTo: candidate.appliesTo,
    sha256: sha256(retained),
    bytes: decoded.bytes,
    content: decoded.content,
    truncated,
  };
}

function stableSource(source: InstructionSource): Omit<InstructionSource, "capturedAt"> {
  const { capturedAt: _capturedAt, ...stable } = source;
  return stable;
}

function resolutionDigest(
  sources: InstructionSource[],
  warnings: string[],
  limits: InstructionResolution["limits"],
): string {
  return sha256(JSON.stringify({
    protocol: "spaghedag.instructions",
    version: 1,
    sources: sources.map(stableSource),
    warnings,
    limits,
  }));
}

/** Discover and freeze the complete deterministic instruction stack for a task. */
export function resolveInstructionResolution(options: ResolveInstructionOptions): InstructionResolution {
  const root = fs.realpathSync(options.cwd);
  if (!fs.statSync(root).isDirectory()) throw new Error("Selected instruction root is not a directory.");
  const capturedAt = options.capturedAt ?? Date.now();
  const limits: InstructionResolution["limits"] = {
    maxFiles: Math.max(1, Math.floor(options.limits?.maxFiles ?? INSTRUCTION_LIMITS.maxFiles)),
    maxFileBytes: Math.max(1, Math.floor(options.limits?.maxFileBytes ?? INSTRUCTION_LIMITS.maxFileBytes)),
    maxTotalBytes: Math.max(1, Math.floor(options.limits?.maxTotalBytes ?? INSTRUCTION_LIMITS.maxTotalBytes)),
  };
  const warnings: string[] = [];
  const candidates = [
    ...userCandidates(options),
    ...fixedProjectCandidates(root),
    ...nestedProjectCandidates(
      root,
      warnings,
      Math.max(1, Math.floor(options.maxScanEntries ?? MAX_SCAN_ENTRIES)),
    ),
  ];
  const sources: InstructionSource[] = [];
  let totalBytes = 0;
  let sourceLimitWarned = false;
  for (const candidate of candidates) {
    if (sources.length >= limits.maxFiles) {
      const state = candidate.projectRelativePath
        ? projectCandidateState(root, candidate)
        : userCandidateState(candidate);
      if (state.kind === "skip") pushWarning(warnings, state.reason);
      if (state.kind === "file" && !sourceLimitWarned) {
        pushWarning(
          warnings,
          `Additional regular instruction files were omitted at the ${limits.maxFiles}-file limit.`,
        );
        sourceLimitWarned = true;
      }
      if (sourceLimitWarned) break;
      continue;
    }
    const source = readCandidate(
      root,
      candidate,
      limits.maxTotalBytes - totalBytes,
      limits.maxFileBytes,
      warnings,
    );
    if (!source) continue;
    const precedence = sources.length + 1;
    const stable = { ...source, precedence };
    const id = `instruction_${sha256(JSON.stringify(stable))}`;
    sources.push({ id, ...stable, capturedAt });
    totalBytes += source.bytes;
  }
  return {
    protocol: "spaghedag.instructions",
    version: 1,
    capturedAt,
    digest: resolutionDigest(sources, warnings, limits),
    sources,
    warnings,
    limits,
  };
}

/** Stable normalized view for pre-v1 tasks that have no frozen snapshot. */
export function emptyInstructionResolution(capturedAt = 0): InstructionResolution {
  const limits = { ...INSTRUCTION_LIMITS };
  const sources: InstructionSource[] = [];
  const warnings: string[] = [];
  return {
    protocol: "spaghedag.instructions",
    version: 1,
    capturedAt,
    digest: resolutionDigest(sources, warnings, limits),
    sources,
    warnings,
    limits,
  };
}

/** Stable API shape for both frozen v1 tasks and pre-v1 legacy records. */
export function instructionResolutionView(run: RunRecord): InstructionResolutionView {
  const frozen = run.instructions !== undefined;
  const resolution = run.instructions ?? emptyInstructionResolution(run.startedAt);
  return { taskId: run.id, frozen, ...resolution };
}

export function instructionSourcesForProvider(
  resolution: InstructionResolution,
  provider: ProviderId,
): InstructionSource[] {
  return resolution.sources.filter(
    (source) => source.target === "all" || source.target === provider,
  );
}

function formatInstructionPrompt(
  taskPrompt: string,
  resolution: InstructionResolution,
  sources: InstructionSource[],
): string {
  const sections = sources.map((source) => [
    `----- BEGIN INSTRUCTION SOURCE ${JSON.stringify(source.id)} -----`,
    `name: ${JSON.stringify(source.name)}`,
    `path: ${JSON.stringify(source.displayPath)}`,
    `scope: ${source.scope}`,
    `appliesTo: ${JSON.stringify(source.appliesTo)}`,
    `precedence: ${source.precedence}`,
    `sha256: ${source.sha256}`,
    source.content,
    `----- END INSTRUCTION SOURCE ${JSON.stringify(source.id)} -----`,
  ].join("\n"));
  return [
    INSTRUCTION_BEGIN,
    "This is the provider-neutral instruction stack frozen when the task started.",
    `Frozen resolution digest: ${resolution.digest}`,
    "Sources are ordered from lower to higher precedence.",
    "For files under an appliesTo path, deeper appliesTo scopes override broader scopes; at the same scope, later sources override earlier sources.",
    "User scope '*' applies everywhere. Do not rely on vendor-specific ambient instruction discovery.",
    sources.length > 0 ? sections.join("\n\n") : "(No instruction sources apply to this provider.)",
    INSTRUCTION_END,
    "===== BEGIN TASK PROMPT =====",
    taskPrompt,
    "===== END TASK PROMPT =====",
  ].join("\n\n");
}

/** Build one explicit prompt prefix and its matching provenance event. */
export function prepareInstructionDispatch(options: {
  resolution: InstructionResolution;
  taskPrompt: string;
  nodeId: string;
  provider: ProviderId;
  model: string;
  ts?: number;
}): PreparedInstructionDispatch {
  const sources = instructionSourcesForProvider(options.resolution, options.provider);
  const totalBytes = sources.reduce((total, source) => total + source.bytes, 0);
  return {
    prompt: formatInstructionPrompt(options.taskPrompt, options.resolution, sources),
    sources,
    event: {
      type: "instruction-delivery",
      nodeId: options.nodeId,
      provider: options.provider,
      model: options.model,
      instructionIds: sources.map((source) => source.id),
      digest: options.resolution.digest,
      sourceCount: sources.length,
      totalBytes,
      truncated: sources.some((source) => source.truncated),
      phase: "prepared",
      reason: sources.length > 0
        ? "Delivered the task-start frozen instruction stack in deterministic precedence order; deeper appliesTo scopes override broader scopes, with durable source IDs and digest as provenance."
        : "No applicable instruction source was available for this dispatch; the normalized applicable set and resolution digest are still recorded as provenance.",
      ts: options.ts ?? Date.now(),
    },
  };
}
