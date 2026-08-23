import type {
  InstructionResolution,
  InstructionSource,
  InstructionTarget,
  ProviderId,
  RunInstructionResolution,
} from "./types";

const PROVIDERS = new Set<ProviderId>(["claude", "codex", "kimi", "kimi-api", "glm"]);
const SCOPES = new Set<InstructionSource["scope"]>(["user", "project", "subtree"]);
const SHA256 = /^[a-f\d]{64}$/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function naturalNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function target(value: unknown): value is InstructionTarget {
  return value === "all" || (typeof value === "string" && PROVIDERS.has(value as ProviderId));
}

function invalid(detail: string): never {
  throw new Error(`server returned invalid frozen instructions: ${detail}`);
}

function parseSource(value: unknown, index: number): InstructionSource {
  const source = record(value);
  if (!source) invalid(`source ${index + 1} is not an object`);
  if (!nonEmpty(source.id)) invalid(`source ${index + 1} has no stable ID`);
  if (!SCOPES.has(source.scope as InstructionSource["scope"])) {
    invalid(`source ${String(source.id)} has an unsupported scope`);
  }
  if (!target(source.target)) invalid(`source ${String(source.id)} has an unsupported target`);
  if (!nonEmpty(source.name)) invalid(`source ${String(source.id)} has no name`);
  if (!nonEmpty(source.displayPath)) invalid(`source ${String(source.id)} has no safe display path`);
  if (!nonEmpty(source.appliesTo)) invalid(`source ${String(source.id)} has no applicability scope`);
  if (!Number.isSafeInteger(source.precedence)) invalid(`source ${String(source.id)} has invalid precedence`);
  if (typeof source.sha256 !== "string" || !SHA256.test(source.sha256)) {
    invalid(`source ${String(source.id)} has an invalid SHA-256 digest`);
  }
  if (!naturalNumber(source.bytes)) invalid(`source ${String(source.id)} has an invalid byte count`);
  if (typeof source.content !== "string") invalid(`source ${String(source.id)} has no captured content`);
  if (typeof source.truncated !== "boolean") invalid(`source ${String(source.id)} has no truncation evidence`);
  if (!timestamp(source.capturedAt)) invalid(`source ${String(source.id)} has an invalid capture time`);
  return source as unknown as InstructionSource;
}

/**
 * Fail closed on provenance responses. The operator view should never turn a
 * malformed or partial server response into apparent evidence of delivery.
 */
export function parseRunInstructionResolution(value: unknown): RunInstructionResolution {
  const response = record(value);
  if (!response || !nonEmpty(response.taskId) || typeof response.frozen !== "boolean") {
    invalid("missing task identity or frozen-state evidence");
  }
  if (response.protocol !== "spaghedag.instructions" || response.version !== 1) {
    invalid("unsupported instruction snapshot protocol");
  }
  if (!timestamp(response.capturedAt)) invalid("invalid snapshot capture time");
  if (typeof response.digest !== "string" || !SHA256.test(response.digest)) {
    invalid("invalid snapshot digest");
  }
  if (!Array.isArray(response.sources)) invalid("sources must be an array");
  const sources = response.sources.map(parseSource);
  if (new Set(sources.map((source) => source.id)).size !== sources.length) {
    invalid("source IDs must be unique");
  }
  if (!Array.isArray(response.warnings) || response.warnings.some((warning) => !nonEmpty(warning))) {
    invalid("warnings must be non-empty strings");
  }
  const limits = record(response.limits);
  if (
    !limits
    || !naturalNumber(limits.maxFiles)
    || !naturalNumber(limits.maxFileBytes)
    || !naturalNumber(limits.maxTotalBytes)
  ) {
    invalid("capture limits are incomplete");
  }
  return {
    taskId: response.taskId,
    frozen: response.frozen,
    protocol: "spaghedag.instructions",
    version: 1,
    capturedAt: response.capturedAt,
    digest: response.digest,
    sources,
    warnings: [...response.warnings] as string[],
    limits: {
      maxFiles: limits.maxFiles,
      maxFileBytes: limits.maxFileBytes,
      maxTotalBytes: limits.maxTotalBytes,
    },
  };
}

export interface InstructionSnapshotView {
  sources: InstructionSource[];
  warnings: string[];
  totalBytes: number;
  truncatedSources: number;
  hasSources: boolean;
}

/** Sort from the broadest/earliest rule to the deepest/latest precedence. */
export function projectInstructionSnapshot(snapshot: InstructionResolution): InstructionSnapshotView {
  const sources = snapshot.sources
    .map((source, index) => ({ source, index }))
    .sort((left, right) => left.source.precedence - right.source.precedence || left.index - right.index)
    .map(({ source }) => source);
  return {
    sources,
    warnings: [...snapshot.warnings],
    totalBytes: sources.reduce((sum, source) => sum + source.bytes, 0),
    truncatedSources: sources.filter((source) => source.truncated).length,
    hasSources: sources.length > 0,
  };
}

export function instructionScopeLabel(scope: InstructionSource["scope"]): string {
  if (scope === "user") return "User";
  if (scope === "project") return "Project";
  return "Subtree";
}

export function instructionTargetLabel(value: InstructionTarget): string {
  return value === "all" ? "All models" : value === "kimi-api" ? "Kimi API" : value.toUpperCase();
}

export function formatInstructionBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function shortInstructionDigest(value: string): string {
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}
