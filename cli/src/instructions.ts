import { plainTerminalText } from './terminal.js';
import type {
  InstructionSource,
  TaskInstructionResolution,
} from './types.js';

/** Shared with the web provenance view; deliberately distinct from model/context colors. */
export const INSTRUCTION_COLOR = '#ff8f70';
export const MAX_TUI_INSTRUCTION_SUMMARY_SOURCES = 32;
export const MAX_TUI_INSTRUCTION_WARNINGS = 8;
export const MAX_TUI_INSTRUCTION_CONTENT_CHARS = 64 * 1024;

export interface InstructionDisplayLine {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

function safeText(value: string): string {
  return plainTerminalText(value);
}

function oneLine(value: string): string {
  return safeText(value).replace(/\s+/g, ' ').trim();
}

function isoTime(value: number): string {
  return Number.isFinite(value) ? new Date(value).toISOString() : 'unknown';
}

function bytes(value: number): string {
  return `${Number.isFinite(value) ? Math.max(0, Math.floor(value)).toLocaleString('en-US') : '?'} bytes`;
}

/** Stable precedence ordering; the server remains authoritative for equal ranks. */
export function orderedInstructionSources(
  resolution: Pick<TaskInstructionResolution, 'sources'>,
): InstructionSource[] {
  return resolution.sources
    .map((source, index) => ({ source, index }))
    .sort((left, right) => left.source.precedence - right.source.precedence || left.index - right.index)
    .map(({ source }) => source);
}

function sourceMetadata(source: InstructionSource, index: number): string[] {
  return [
    `${index}. ${oneLine(source.name) || '(unnamed)'} · precedence ${source.precedence} · ${source.scope}/${source.target}`,
    `   path: ${oneLine(source.displayPath) || '(none)'} · applies to: ${oneLine(source.appliesTo) || '(none)'}`,
    `   ${bytes(source.bytes)} · sha256 ${oneLine(source.sha256) || '(missing)'} · captured ${isoTime(source.capturedAt)}${source.truncated ? ' · TRUNCATED' : ''}`,
    `   id: ${oneLine(source.id) || '(missing)'}`,
  ];
}

/** Human headless view. JSON mode bypasses this and echoes the server shape unchanged. */
export function formatTaskInstructionsHuman(resolution: TaskInstructionResolution): string {
  const lines: string[] = [];
  if (!resolution.frozen) {
    lines.push(`task ${oneLine(resolution.taskId)} · no frozen instruction snapshot`);
    lines.push('This legacy task predates durable instruction capture; no delivery provenance can be reconstructed.');
    lines.push(`normalized captured anchor: ${isoTime(resolution.capturedAt)}`);
    lines.push(`normalized digest: ${oneLine(resolution.digest) || '(empty)'}`);
    lines.push(
      `limits: ${resolution.limits.maxFiles} files · ${bytes(resolution.limits.maxFileBytes)}/file · ${bytes(resolution.limits.maxTotalBytes)} total`,
    );
    return `${lines.join('\n')}\n`;
  }

  const sources = orderedInstructionSources(resolution);
  lines.push(`task ${oneLine(resolution.taskId)} · frozen instruction snapshot`);
  lines.push(`captured: ${isoTime(resolution.capturedAt)}`);
  lines.push(`digest: ${oneLine(resolution.digest) || '(empty)'}`);
  lines.push(
    `limits: ${resolution.limits.maxFiles} files · ${bytes(resolution.limits.maxFileBytes)}/file · ${bytes(resolution.limits.maxTotalBytes)} total`,
  );
  lines.push(`sources: ${sources.length} · ordered by precedence (least to most specific)`);

  if (sources.length === 0) {
    lines.push('(frozen snapshot contains no instruction sources)');
  } else {
    sources.forEach((source, index) => lines.push(...sourceMetadata(source, index + 1)));
  }

  if (resolution.warnings.length > 0) {
    lines.push('warnings:');
    for (const warning of resolution.warnings) lines.push(`  - ${oneLine(warning)}`);
  } else {
    lines.push('warnings: none');
  }

  if (sources.length > 0) {
    lines.push('frozen content blocks:');
    sources.forEach((source, index) => {
      const label = `${index + 1} · ${oneLine(source.id)} · ${oneLine(source.displayPath)}`;
      lines.push(`----- BEGIN SPAGHEDAG INSTRUCTION ${label} -----`);
      const content = safeText(source.content);
      lines.push(content.endsWith('\n') ? content.slice(0, -1) : content);
      lines.push(`----- END SPAGHEDAG INSTRUCTION ${label} -----`);
    });
  }
  return `${lines.join('\n')}\n`;
}

export function parseTuiInstructionsArgs(args: string[]): { taskId?: string } {
  const [taskId, extra] = args;
  if (extra) throw new Error('usage: /instructions [task-id]');
  return taskId ? { taskId } : {};
}

export function parseTuiInstructionArgs(args: string[]): { specifier: string } {
  const [specifier, extra] = args;
  if (!specifier || extra) throw new Error('usage: /instruction <index|id>');
  return { specifier };
}

export function resolveInstructionSourceSpecifier(
  resolution: TaskInstructionResolution,
  specifier: string,
): { source: InstructionSource; index: number } {
  const sources = orderedInstructionSources(resolution);
  if (/^[1-9]\d*$/.test(specifier)) {
    const index = Number(specifier);
    if (!Number.isSafeInteger(index) || index > sources.length) {
      throw new Error(`instruction index must be between 1 and ${Math.max(1, sources.length)}`);
    }
    return { source: sources[index - 1]!, index };
  }
  const index = sources.findIndex((source) => source.id === specifier);
  if (index < 0) throw new Error(`instruction source ${JSON.stringify(specifier)} was not found`);
  return { source: sources[index]!, index: index + 1 };
}

/** Bounded metadata-only summary. Source content is never retained by the caller. */
export function formatTuiInstructionSummary(
  resolution: TaskInstructionResolution,
  maxSources = MAX_TUI_INSTRUCTION_SUMMARY_SOURCES,
  maxWarnings = MAX_TUI_INSTRUCTION_WARNINGS,
): InstructionDisplayLine[] {
  if (!Number.isSafeInteger(maxSources) || maxSources < 1) {
    throw new Error('instruction summary maxSources must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxWarnings) || maxWarnings < 0) {
    throw new Error('instruction summary maxWarnings must be a non-negative safe integer');
  }
  if (!resolution.frozen) {
    return [
      {
        text: `instructions · task ${oneLine(resolution.taskId)} · NO FROZEN SNAPSHOT`,
        color: INSTRUCTION_COLOR,
        bold: true,
      },
      {
        text: '  Legacy task: durable instruction capture did not exist, so delivery provenance cannot be reconstructed.',
        color: INSTRUCTION_COLOR,
        dimColor: true,
      },
    ];
  }

  const sources = orderedInstructionSources(resolution);
  const visible = sources.slice(0, maxSources);
  const lines: InstructionDisplayLine[] = [
    {
      text: `instructions · task ${oneLine(resolution.taskId)} · FROZEN ${isoTime(resolution.capturedAt)}`,
      color: INSTRUCTION_COLOR,
      bold: true,
    },
    {
      text: `  digest ${oneLine(resolution.digest) || '(empty)'} · ${sources.length} source${sources.length === 1 ? '' : 's'} · limits ${resolution.limits.maxFiles} files/${bytes(resolution.limits.maxFileBytes)}/${bytes(resolution.limits.maxTotalBytes)} total`,
      color: INSTRUCTION_COLOR,
      dimColor: true,
    },
  ];

  if (sources.length === 0) {
    lines.push({
      text: '  (frozen snapshot contains no instruction sources)',
      color: INSTRUCTION_COLOR,
      dimColor: true,
    });
  }
  visible.forEach((source, index) => {
    lines.push({
      text: `  ${index + 1}. p${source.precedence} · ${source.scope}/${source.target} · ${oneLine(source.displayPath)} · applies ${oneLine(source.appliesTo)} · ${bytes(source.bytes)} · ${oneLine(source.sha256)}${source.truncated ? ' · TRUNCATED' : ''}`,
      color: INSTRUCTION_COLOR,
    });
    lines.push({
      text: `     ${oneLine(source.name)} · id ${oneLine(source.id)}`,
      color: INSTRUCTION_COLOR,
      dimColor: true,
    });
  });
  if (sources.length > visible.length) {
    lines.push({
      text: `  … ${sources.length - visible.length} more source${sources.length - visible.length === 1 ? '' : 's'} omitted by the ${maxSources}-source TUI bound`,
      color: INSTRUCTION_COLOR,
      dimColor: true,
    });
  }

  const warnings = resolution.warnings.slice(0, maxWarnings);
  warnings.forEach((warning) => lines.push({
    text: `  warning: ${oneLine(warning)}`,
    color: INSTRUCTION_COLOR,
    bold: true,
  }));
  if (resolution.warnings.length > warnings.length) {
    lines.push({
      text: `  … ${resolution.warnings.length - warnings.length} more warning${resolution.warnings.length - warnings.length === 1 ? '' : 's'} omitted by the TUI bound`,
      color: INSTRUCTION_COLOR,
      dimColor: true,
    });
  }
  if (sources.length > 0) {
    lines.push({
      text: '  /instruction <index|id> expands one frozen source; task completion does not change this snapshot.',
      color: INSTRUCTION_COLOR,
      dimColor: true,
    });
  }
  return lines;
}

/** Bounded expanded source view; callers refetch the resolution and retain no content cache. */
export function formatTuiInstructionSource(
  resolution: TaskInstructionResolution,
  source: InstructionSource,
  index: number,
  maxChars = MAX_TUI_INSTRUCTION_CONTENT_CHARS,
): InstructionDisplayLine[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new Error('instruction content maxChars must be a positive safe integer');
  }
  const safeContent = safeText(source.content);
  const clipped = safeContent.length > maxChars;
  const content = clipped ? safeContent.slice(0, maxChars) : safeContent;
  const label = `${index} · ${oneLine(source.id)} · ${oneLine(source.displayPath)}`;
  return [
    {
      text: `instruction ${label} · task ${oneLine(resolution.taskId)} · FROZEN ${isoTime(resolution.capturedAt)}`,
      color: INSTRUCTION_COLOR,
      bold: true,
    },
    {
      text: `  precedence ${source.precedence} · ${source.scope}/${source.target} · applies ${oneLine(source.appliesTo)} · ${bytes(source.bytes)} · sha256 ${oneLine(source.sha256)} · captured ${isoTime(source.capturedAt)}${source.truncated ? ' · SOURCE TRUNCATED' : ''}`,
      color: INSTRUCTION_COLOR,
      dimColor: true,
    },
    {
      text: `----- BEGIN FROZEN INSTRUCTION ${label} -----`,
      color: INSTRUCTION_COLOR,
      bold: true,
    },
    { text: content || '(empty)', color: INSTRUCTION_COLOR },
    ...(clipped ? [{
      text: `… TUI display truncated after ${maxChars.toLocaleString('en-US')} characters; "spaghedag task instructions <task-id> --json" preserves the complete server shape.`,
      color: INSTRUCTION_COLOR,
      bold: true,
    } satisfies InstructionDisplayLine] : []),
    {
      text: `----- END FROZEN INSTRUCTION ${label} -----`,
      color: INSTRUCTION_COLOR,
      bold: true,
    },
  ];
}
