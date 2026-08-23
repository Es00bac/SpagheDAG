import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { cliStateRoot } from './taskCommands.js';
import type { TerminalSnapshot } from './types.js';

const require = createRequire(import.meta.url);
const HeadlessTerminal = (require('@xterm/headless') as typeof import('@xterm/headless')).Terminal;

const TERMINAL_REGISTRY_SCHEMA = 'spaghedag.cli-terminal-sessions' as const;
const TERMINAL_REGISTRY_VERSION = 1 as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_TERMINAL_OUTPUT_CHARS = 128 * 1024;

export interface TerminalBookmark {
  id: string;
  cwd: string;
  label: string;
  createdAt: string;
  updatedAt: string;
}

export function isTerminalSessionId(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export type TerminalClientStatus = 'unknown' | 'running' | 'exited' | 'stale' | 'error';

/** Output and command text are intentionally in-memory only. */
export interface TerminalClientSession extends TerminalBookmark {
  shell?: string;
  cursor: number;
  output: string;
  /** In-memory VT state. It is deliberately removed by bookmarkMetadata. */
  projector?: TerminalScreenProjector;
  status: TerminalClientStatus;
  exitCode?: number;
  signal?: number;
  error?: string;
  /** Prevent duplicate asynchronous exit notices after the first observed transition. */
  exitNotified?: boolean;
}

interface TerminalRegistryFile {
  schema: typeof TERMINAL_REGISTRY_SCHEMA;
  version: typeof TERMINAL_REGISTRY_VERSION;
  sessions: TerminalBookmark[];
}

export function terminalRegistryPath(stateRoot = cliStateRoot()): string {
  return join(stateRoot, 'terminal-sessions.json');
}

function validBookmark(value: unknown): value is TerminalBookmark {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Partial<TerminalBookmark>;
  return typeof item.id === 'string'
    && UUID_PATTERN.test(item.id)
    && typeof item.cwd === 'string'
    && item.cwd.length > 0
    && typeof item.label === 'string'
    && item.label.length > 0
    && item.label.length <= 120
    && typeof item.createdAt === 'string'
    && Number.isFinite(Date.parse(item.createdAt))
    && typeof item.updatedAt === 'string'
    && Number.isFinite(Date.parse(item.updatedAt));
}

function bookmarkMetadata(bookmark: TerminalBookmark): TerminalBookmark {
  return {
    id: bookmark.id,
    cwd: bookmark.cwd,
    label: bookmark.label,
    createdAt: bookmark.createdAt,
    updatedAt: bookmark.updatedAt,
  };
}

export function loadTerminalBookmarks(stateRoot = cliStateRoot()): TerminalBookmark[] {
  const path = terminalRegistryPath(stateRoot);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`invalid private terminal registry: ${path}`);
  }
  const file = value as Partial<TerminalRegistryFile>;
  if (
    file.schema !== TERMINAL_REGISTRY_SCHEMA
    || file.version !== TERMINAL_REGISTRY_VERSION
    || !Array.isArray(file.sessions)
    || !file.sessions.every(validBookmark)
  ) {
    throw new Error(`invalid private terminal registry: ${path}`);
  }
  return file.sessions.map(bookmarkMetadata);
}

function writeRegistry(sessions: TerminalBookmark[], stateRoot: string): void {
  const path = terminalRegistryPath(stateRoot);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${process.pid}-${randomUUID()}.terminal.tmp`);
  writeFileSync(temporary, `${JSON.stringify({
    schema: TERMINAL_REGISTRY_SCHEMA,
    version: TERMINAL_REGISTRY_VERSION,
    sessions: sessions.map(bookmarkMetadata),
  } satisfies TerminalRegistryFile, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  renameSync(temporary, path);
}

export function rememberTerminalBookmark(
  bookmark: TerminalBookmark,
  stateRoot = cliStateRoot(),
): TerminalBookmark[] {
  const metadata = bookmarkMetadata(bookmark);
  if (!validBookmark(metadata)) throw new Error('invalid terminal bookmark');
  const sessions = loadTerminalBookmarks(stateRoot);
  const next = [
    ...sessions.filter((item) => item.id !== metadata.id),
    metadata,
  ].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  writeRegistry(next, stateRoot);
  return next;
}

export function forgetTerminalBookmark(
  id: string,
  stateRoot = cliStateRoot(),
): TerminalBookmark[] {
  const sessions = loadTerminalBookmarks(stateRoot).filter((item) => item.id !== id);
  writeRegistry(sessions, stateRoot);
  return sessions;
}

export function sessionFromBookmark(bookmark: TerminalBookmark): TerminalClientSession {
  return {
    ...bookmark,
    cursor: 0,
    output: '',
    status: 'unknown',
  };
}

/** Strip terminal controls before rendering them inside Ink. */
export function plainTerminalText(value: string): string {
  const withoutAnsi = value
    // OSC: title, hyperlinks, clipboard, etc. BEL or ST terminated.
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    // DCS/SOS/PM/APC strings terminated by ST.
    .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, '')
    // CSI and two-byte escape sequences.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-2A-Z0-9]/g, '')
    .replace(/\x1b[@-_]/g, '')
    // Eight-bit C1 encodings of the same control families.
    .replace(/\u009d[\s\S]*?(?:\x07|\u009c)/g, '')
    .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?\u009c/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]/g, '');
  const normalized = withoutAnsi.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let result = '';
  for (const character of normalized) {
    if (character === '\b') {
      if (result && !result.endsWith('\n')) result = result.slice(0, -1);
      continue;
    }
    const code = character.charCodeAt(0);
    if (
      character === '\n'
      || character === '\t'
      || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) result += character;
  }
  return result;
}

const BLOCKED_OSC_IDENTIFIERS = [0, 1, 2, 4, 8, 10, 11, 12, 52, 104, 110, 111, 112];

/**
 * Stateful xterm-compatible screen projection. Raw control strings are parsed
 * into an isolated virtual terminal and are never emitted to the host TTY.
 */
export class TerminalScreenProjector {
  private readonly terminal: InstanceType<typeof HeadlessTerminal>;
  private writes: Promise<void> = Promise.resolve();

  constructor(cols = 100, rows = 30) {
    this.terminal = new HeadlessTerminal({
      cols: Math.max(20, Math.min(400, Math.floor(cols))),
      rows: Math.max(5, Math.min(200, Math.floor(rows))),
      scrollback: 1_000,
      allowProposedApi: true,
      logLevel: 'off',
    });
    // Do not retain or act on titles, hyperlinks, palette mutation, or
    // clipboard control. Screen text and SGR cell state remain available.
    for (const identifier of BLOCKED_OSC_IDENTIFIERS) {
      this.terminal.parser.registerOscHandler(identifier, () => true);
    }
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  resize(cols: number, rows: number): void {
    const nextCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const nextRows = Math.max(5, Math.min(200, Math.floor(rows)));
    if (nextCols !== this.terminal.cols || nextRows !== this.terminal.rows) {
      this.terminal.resize(nextCols, nextRows);
    }
  }

  async apply(data: string, reset = false): Promise<string> {
    const operation = this.writes.then(async () => {
      if (reset) this.terminal.reset();
      if (data) {
        await new Promise<void>((resolve) => this.terminal.write(data, resolve));
      }
    });
    this.writes = operation.catch(() => undefined);
    await operation;
    return this.screenText();
  }

  screenText(maxRows = 30): string {
    const buffer = this.terminal.buffer.active;
    const cursorLine = buffer.baseY + buffer.cursorY;
    let lastContentLine = cursorLine;
    for (let lineIndex = buffer.length - 1; lineIndex >= 0; lineIndex -= 1) {
      const text = buffer.getLine(lineIndex)?.translateToString(true) ?? '';
      if (text) {
        lastContentLine = Math.max(lastContentLine, lineIndex);
        break;
      }
    }
    const rows = Math.max(1, Math.min(maxRows, this.terminal.rows));
    const start = Math.max(0, lastContentLine - rows + 1);
    const lines: string[] = [];
    for (let lineIndex = start; lineIndex <= lastContentLine; lineIndex += 1) {
      const line = buffer.getLine(lineIndex)?.translateToString(true) ?? '';
      lines.push(plainTerminalText(line));
    }
    return lines.join('\n');
  }

  dispose(): void {
    this.terminal.dispose();
  }
}

export async function applyTerminalSnapshot(
  session: TerminalClientSession,
  snapshot: TerminalSnapshot,
  now = new Date(),
  options: { requestedCursor?: number; cols?: number; rows?: number } = {},
): Promise<TerminalClientSession> {
  if (snapshot.id !== session.id) throw new Error('terminal snapshot ID does not match its session');
  const requestedCursor = options.requestedCursor ?? session.cursor;
  if (snapshot.cursor < session.cursor) return session;
  // A response belongs to the cursor that initiated it. A reset means the
  // server compacted its retained output, not that an older request may
  // overwrite a newer virtual screen.
  if (requestedCursor !== session.cursor) return session;
  if (!snapshot.reset && snapshot.cursor < requestedCursor) return session;
  const projector = session.projector ?? new TerminalScreenProjector(options.cols, options.rows);
  if (options.cols !== undefined && options.rows !== undefined) {
    projector.resize(options.cols, options.rows);
  }
  const projected = await projector.apply(snapshot.data, snapshot.reset);
  const output = projected.length > MAX_TERMINAL_OUTPUT_CHARS
    ? projected.slice(projected.length - MAX_TERMINAL_OUTPUT_CHARS)
    : projected;
  return {
    ...session,
    cwd: snapshot.cwd,
    shell: snapshot.shell,
    cursor: snapshot.cursor,
    output,
    projector,
    status: snapshot.exited ? 'exited' : 'running',
    updatedAt: now.toISOString(),
    ...(snapshot.exitCode === undefined ? {} : { exitCode: snapshot.exitCode }),
    ...(snapshot.signal === undefined ? {} : { signal: snapshot.signal }),
    error: undefined,
  };
}

/**
 * Serialize writes per PTY while allowing unrelated sessions to proceed.
 * Known server rejections may allow the next item. Ambiguous failures poison
 * the session because a later HTTP request cannot prove ordering with a timed-
 * out request; the operator must kill it and start a replacement PTY.
 */
export class TerminalInputQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly poisoned = new Map<string, Error>();

  enqueue(
    id: string,
    write: () => Promise<void>,
    options: { ambiguous?: (error: unknown) => boolean } = {},
  ): Promise<void> {
    const prior = this.tails.get(id) ?? Promise.resolve();
    const operation = prior.catch(() => undefined).then(async () => {
      const poison = this.poisoned.get(id);
      if (poison) {
        throw new Error(
          `PTY ${id.slice(0, 8)} input is paused after an ambiguous write; kill it and start a replacement PTY before sending more input`,
          { cause: poison },
        );
      }
      try {
        await write();
      } catch (error) {
        if (options.ambiguous?.(error) ?? true) {
          this.poisoned.set(
            id,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
        throw error;
      }
    });
    const settled = operation.then(() => undefined, () => undefined);
    this.tails.set(id, settled);
    void settled.then(() => {
      if (this.tails.get(id) === settled) this.tails.delete(id);
    });
    return operation;
  }

  clear(id: string): void {
    this.tails.delete(id);
    this.poisoned.delete(id);
  }
}

export class TerminalRequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`terminal request timed out after ${timeoutMs}ms`);
    this.name = 'TerminalRequestTimeoutError';
  }
}

/** Deadline that settles even if an HTTP implementation ignores abort. */
export async function withTerminalRequestTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 5_000,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TerminalRequestTimeoutError(timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function terminalViewport(output: string, rows = 18): string {
  const lines = output.split('\n');
  return lines.slice(Math.max(0, lines.length - Math.max(1, rows))).join('\n');
}

export interface TerminalKey {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  pageDown?: boolean;
  pageUp?: boolean;
  home?: boolean;
  end?: boolean;
  return?: boolean;
  escape?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  tab?: boolean;
  backspace?: boolean;
  delete?: boolean;
}

export function terminalInputSequence(input: string, key: TerminalKey): string | undefined {
  if (key.return) return '\r';
  if (key.backspace) return '\x7f';
  if (key.delete) return '\x1b[3~';
  if (key.upArrow) return '\x1b[A';
  if (key.downArrow) return '\x1b[B';
  if (key.rightArrow) return '\x1b[C';
  if (key.leftArrow) return '\x1b[D';
  if (key.pageUp) return '\x1b[5~';
  if (key.pageDown) return '\x1b[6~';
  if (key.home) return '\x1b[H';
  if (key.end) return '\x1b[F';
  if (key.tab) return '\t';
  if (key.escape) return '\x1b';
  if (key.ctrl && input.length === 1) {
    const code = input.toLocaleLowerCase().charCodeAt(0);
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 96);
  }
  if (!input) return undefined;
  return key.meta ? `\x1b${input}` : input;
}

export type AttachedTerminalInputDecision =
  | { handled: true; action: 'detach'; reason: 'operator' | 'inactive' }
  | { handled: true; action: 'input'; data: string; interrupt: boolean }
  | { handled: true; action: 'none' };

/**
 * Attached PTY input is a modal priority boundary. Every result is handled,
 * so Ctrl-C can never fall through to task-stop or application-exit logic.
 */
export function routeAttachedTerminalInput(
  status: TerminalClientStatus | undefined,
  input: string,
  key: TerminalKey,
): AttachedTerminalInputDecision {
  if (key.ctrl && (input === ']' || input === '\x1d')) {
    return { handled: true, action: 'detach', reason: 'operator' };
  }
  if (key.ctrl && input.toLocaleLowerCase() === 'c') {
    return status === 'exited' || status === 'stale' || status === undefined
      ? { handled: true, action: 'detach', reason: 'inactive' }
      : { handled: true, action: 'input', data: '\x03', interrupt: true };
  }
  if (status === 'exited' || status === 'stale' || status === undefined) {
    return { handled: true, action: 'none' };
  }
  const data = terminalInputSequence(input, key);
  return data === undefined
    ? { handled: true, action: 'none' }
    : { handled: true, action: 'input', data, interrupt: false };
}

export function resolveTerminalSpecifier(
  sessions: TerminalClientSession[],
  spec: string,
): TerminalClientSession {
  const ordered = [...sessions].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const exact = ordered.find((item) => item.id === spec);
  if (exact) return exact;
  const index = Number(spec);
  if (Number.isSafeInteger(index) && index >= 1 && index <= ordered.length) return ordered[index - 1]!;
  if (spec.length >= 4) {
    const prefix = ordered.filter((item) => item.id.startsWith(spec));
    if (prefix.length === 1) return prefix[0]!;
    if (prefix.length > 1) throw new Error(`terminal prefix ${spec} is ambiguous`);
  }
  throw new Error(`terminal session ${spec} is not in this CLI's known registry`);
}
