import crypto from "node:crypto";
import fs from "node:fs";
import * as pty from "node-pty";
import { resolveWorkspaceRoot } from "./workspaceTools.js";

const MAX_BUFFER_CHARS = 4 * 1024 * 1024;
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;

interface TerminalRecord {
  id: string;
  cwd: string;
  shell: string;
  process: pty.IPty;
  output: string;
  baseCursor: number;
  cursor: number;
  createdAt: number;
  lastActivityAt: number;
  exited: boolean;
  exitCode?: number;
  signal?: number;
}

export interface TerminalSnapshot {
  id: string;
  cwd: string;
  shell: string;
  data: string;
  cursor: number;
  reset: boolean;
  exited: boolean;
  exitCode?: number;
  signal?: number;
}

function terminalEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) environment[name] = value;
  }
  environment.TERM = "xterm-256color";
  environment.COLORTERM = "truecolor";
  environment.TERM_PROGRAM = "spaghedag";
  return environment;
}

function preferredShell(): string {
  const configured = process.env.SHELL;
  if (configured && fs.existsSync(configured)) return configured;
  if (fs.existsSync("/usr/bin/zsh")) return "/usr/bin/zsh";
  if (fs.existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

export class TerminalManager {
  private readonly sessions = new Map<string, TerminalRecord>();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.cleanupTimer = setInterval(() => this.cleanupIdle(), 60_000);
    this.cleanupTimer.unref();
  }

  create(cwd?: string, cols = 100, rows = 30): TerminalSnapshot {
    const resolvedCwd = resolveWorkspaceRoot(cwd);
    const shell = preferredShell();
    const terminal = pty.spawn(shell, ["-l"], {
      name: "xterm-256color",
      cols: Math.max(20, Math.min(400, Math.floor(cols))),
      rows: Math.max(5, Math.min(200, Math.floor(rows))),
      cwd: resolvedCwd,
      env: terminalEnvironment(),
    });
    const now = Date.now();
    const record: TerminalRecord = {
      id: crypto.randomUUID(),
      cwd: resolvedCwd,
      shell,
      process: terminal,
      output: "",
      baseCursor: 0,
      cursor: 0,
      createdAt: now,
      lastActivityAt: now,
      exited: false,
    };
    terminal.onData((data) => this.append(record, data));
    terminal.onExit(({ exitCode, signal }) => {
      record.exited = true;
      record.exitCode = exitCode;
      record.signal = signal;
      record.lastActivityAt = Date.now();
    });
    this.sessions.set(record.id, record);
    return this.snapshot(record.id, 0);
  }

  snapshot(id: string, requestedCursor = 0): TerminalSnapshot {
    const record = this.get(id);
    record.lastActivityAt = Date.now();
    const safeCursor = Number.isFinite(requestedCursor) ? Math.max(0, Math.floor(requestedCursor)) : 0;
    const reset = safeCursor < record.baseCursor || safeCursor > record.cursor;
    const start = reset ? 0 : safeCursor - record.baseCursor;
    return {
      id: record.id,
      cwd: record.cwd,
      shell: record.shell,
      data: record.output.slice(start),
      cursor: record.cursor,
      reset,
      exited: record.exited,
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      ...(record.signal === undefined ? {} : { signal: record.signal }),
    };
  }

  write(id: string, data: string): void {
    const record = this.get(id);
    if (record.exited) throw new Error("Terminal process has exited");
    if (Buffer.byteLength(data, "utf8") > 256 * 1024) throw new Error("Terminal input is too large");
    record.lastActivityAt = Date.now();
    record.process.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const record = this.get(id);
    if (record.exited) return;
    record.lastActivityAt = Date.now();
    record.process.resize(
      Math.max(20, Math.min(400, Math.floor(cols))),
      Math.max(5, Math.min(200, Math.floor(rows))),
    );
  }

  close(id: string): boolean {
    const record = this.sessions.get(id);
    if (!record) return false;
    this.sessions.delete(id);
    if (!record.exited) {
      try {
        record.process.kill();
      } catch {
        // It may have exited between the state check and kill.
      }
    }
    return true;
  }

  shutdown(): void {
    clearInterval(this.cleanupTimer);
    for (const id of [...this.sessions.keys()]) this.close(id);
  }

  private append(record: TerminalRecord, data: string): void {
    record.output += data;
    record.cursor += data.length;
    record.lastActivityAt = Date.now();
    if (record.output.length <= MAX_BUFFER_CHARS) return;
    const remove = record.output.length - MAX_BUFFER_CHARS;
    record.output = record.output.slice(remove);
    record.baseCursor += remove;
  }

  private get(id: string): TerminalRecord {
    const record = this.sessions.get(id);
    if (!record) throw new Error(`Unknown terminal session: ${id}`);
    return record;
  }

  private cleanupIdle(): void {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, record] of this.sessions) {
      if (record.lastActivityAt < cutoff) this.close(id);
    }
  }
}

export const terminalManager = new TerminalManager();
