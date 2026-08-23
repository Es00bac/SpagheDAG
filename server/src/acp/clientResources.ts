import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  ReadTextFileRequest,
  ReadTextFileResponse,
  ReleaseTerminalRequest,
  TerminalExitStatus,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from "@agentclientprotocol/sdk";

const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;
const MAX_OUTPUT_LIMIT = 10 * 1024 * 1024;
const SENSITIVE_ENV_NAME = /(api[_-]?key|auth[_-]?token|access[_-]?token|secret|password|credential)/i;
const READ_ONLY_COMMANDS = new Set([
  "pwd",
  "ls",
  "rg",
  "grep",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "find",
  "test",
  "[",
  "echo",
  "printf",
  "du",
  "df",
  "realpath",
  "readlink",
  "which",
  "whereis",
  "type",
  "uname",
  "date",
  "id",
  "whoami",
  "true",
  "false",
]);
const READ_ONLY_GIT_COMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "describe",
]);

interface TerminalRecord {
  sessionId: string;
  process: ChildProcessWithoutNullStreams;
  output: Buffer;
  outputLimit: number;
  truncated: boolean;
  exitStatus?: TerminalExitStatus;
  exited: Promise<TerminalExitStatus>;
}

export interface TextWriteProbe {
  path: string;
  beforeExists: boolean;
  beforeSha256?: string;
  desiredSha256: string;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function existingAncestor(candidate: string): string {
  let current = candidate;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

/** Resolve a client resource path without allowing `..` or symlink escapes. */
export function workspacePath(workspace: string, requested: string): string {
  const realWorkspace = fs.realpathSync(workspace);
  const resolved = path.resolve(realWorkspace, requested);
  if (!isWithin(realWorkspace, resolved)) {
    throw new Error(`ACP client resource path is outside the workspace: ${requested}`);
  }
  const ancestor = fs.realpathSync(existingAncestor(resolved));
  if (!isWithin(realWorkspace, ancestor)) {
    throw new Error(`ACP client resource path escapes the workspace through a symlink: ${requested}`);
  }
  if (fs.existsSync(resolved)) {
    const realResolved = fs.realpathSync(resolved);
    if (!isWithin(realWorkspace, realResolved)) {
      throw new Error(`ACP client resource path escapes the workspace through a symlink: ${requested}`);
    }
    return realResolved;
  }
  return resolved;
}

function retainedUtf8(buffer: Buffer, limit: number): Buffer {
  if (buffer.byteLength <= limit) return buffer;
  let start = buffer.byteLength - limit;
  while (start < buffer.byteLength && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start);
}

function sanitizedEnvironment(requested: CreateTerminalRequest["env"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !SENSITIVE_ENV_NAME.test(name)) env[name] = value;
  }
  for (const item of requested ?? []) env[item.name] = item.value;
  return env;
}

function shellSource(params: CreateTerminalRequest): string {
  const executable = path.basename(params.command);
  const args = params.args ?? [];
  if (["sh", "bash", "zsh", "dash"].includes(executable)) {
    const commandFlag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
    if (commandFlag >= 0) return args[commandFlag + 1] ?? "";
  }
  return [params.command, ...args].join(" ");
}

/**
 * Allow a terminal call without prompting only when every shell segment is a
 * small, explicit read-only command. Unknown interpreters/scripts and shell
 * redirection are deliberately treated as mutations.
 */
export function isReadOnlyTerminalRequest(params: CreateTerminalRequest): boolean {
  const source = shellSource(params).trim();
  if (!source || /[<>`\r\n]|\$\(/.test(source)) return false;
  const segments = source.split(/&&|\|\||[;|]/).map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    const tokens = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    const executable = path.basename(tokens[0] ?? "");
    if (executable === "cd") {
      const requestedCwd = params.cwd;
      const target = tokens[1]?.replace(/^(['"])(.*)\1$/, "$2");
      return Boolean(
        requestedCwd && target && path.resolve(requestedCwd, target) === path.resolve(requestedCwd),
      );
    }
    if (!READ_ONLY_COMMANDS.has(executable) && executable !== "git") return false;
    if (executable === "find" && tokens.some((token) => /^-(delete|exec|execdir|ok|okdir)$/i.test(token))) {
      return false;
    }
    if (executable === "git") {
      const subcommand = tokens.slice(1).find((token) => !token.startsWith("-"));
      return Boolean(subcommand && READ_ONLY_GIT_COMMANDS.has(subcommand));
    }
    return true;
  });
}

function killProcessTree(process: ChildProcessWithoutNullStreams): void {
  if (process.pid === undefined || process.killed) return;
  try {
    globalThis.process.kill(-process.pid, "SIGTERM");
  } catch {
    process.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    if (process.pid === undefined || process.exitCode !== null || process.signalCode !== null) return;
    try {
      globalThis.process.kill(-process.pid, "SIGKILL");
    } catch {
      process.kill("SIGKILL");
    }
  }, 3000);
  timer.unref();
}

export class AcpClientResources {
  private readonly terminals = new Map<string, TerminalRecord>();

  readTextFile(workspace: string, params: ReadTextFileRequest): ReadTextFileResponse {
    const target = workspacePath(workspace, params.path);
    const content = fs.readFileSync(target, "utf8");
    if (params.line == null && params.limit == null) return { content };
    const lines = content.split("\n");
    const start = Math.max(0, (params.line ?? 1) - 1);
    const limit = params.limit == null ? lines.length : Math.max(0, params.limit);
    return { content: lines.slice(start, start + limit).join("\n") };
  }

  probeTextWrite(workspace: string, params: WriteTextFileRequest): TextWriteProbe {
    const target = workspacePath(workspace, params.path);
    const beforeExists = fs.existsSync(target);
    const before = beforeExists ? fs.readFileSync(target) : undefined;
    return {
      path: path.relative(path.resolve(workspace), target) || ".",
      beforeExists,
      ...(before ? { beforeSha256: crypto.createHash("sha256").update(before).digest("hex") } : {}),
      desiredSha256: crypto.createHash("sha256").update(params.content, "utf8").digest("hex"),
    };
  }

  writeTextFile(workspace: string, params: WriteTextFileRequest): WriteTextFileResponse {
    const target = workspacePath(workspace, params.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, params.content, "utf8");
    return {};
  }

  createTerminal(workspace: string, params: CreateTerminalRequest): CreateTerminalResponse {
    const cwd = workspacePath(workspace, params.cwd ?? workspace);
    if (!fs.statSync(cwd).isDirectory()) throw new Error(`ACP terminal cwd is not a directory: ${cwd}`);
    const outputLimit = Math.max(
      1,
      Math.min(params.outputByteLimit ?? DEFAULT_OUTPUT_LIMIT, MAX_OUTPUT_LIMIT),
    );
    const child = spawn(params.command, params.args ?? [], {
      cwd,
      env: sanitizedEnvironment(params.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    child.stdin.end();

    const terminalId = crypto.randomUUID();
    let resolveExit!: (status: TerminalExitStatus) => void;
    const exited = new Promise<TerminalExitStatus>((resolve) => {
      resolveExit = resolve;
    });
    const record: TerminalRecord = {
      sessionId: params.sessionId,
      process: child,
      output: Buffer.alloc(0),
      outputLimit,
      truncated: false,
      exited,
    };
    const append = (chunk: Buffer | string): void => {
      const next = Buffer.concat([record.output, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (next.byteLength > record.outputLimit) record.truncated = true;
      record.output = retainedUtf8(next, record.outputLimit);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let settled = false;
    const finish = (status: TerminalExitStatus): void => {
      if (settled) return;
      settled = true;
      record.exitStatus = status;
      resolveExit(status);
    };
    child.on("error", (error) => {
      append(`${error.message}\n`);
      finish({ exitCode: null, signal: "spawn_error" });
    });
    child.on("close", (exitCode, signal) => finish({ exitCode, signal }));
    this.terminals.set(terminalId, record);
    return { terminalId };
  }

  terminalOutput(params: TerminalOutputRequest): TerminalOutputResponse {
    const record = this.terminal(params.sessionId, params.terminalId);
    return {
      output: record.output.toString("utf8"),
      truncated: record.truncated,
      ...(record.exitStatus ? { exitStatus: record.exitStatus } : {}),
    };
  }

  async waitForTerminalExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse> {
    const record = this.terminal(params.sessionId, params.terminalId);
    return record.exited;
  }

  killTerminal(params: KillTerminalRequest): Record<string, never> {
    killProcessTree(this.terminal(params.sessionId, params.terminalId).process);
    return {};
  }

  releaseTerminal(params: ReleaseTerminalRequest): Record<string, never> {
    const record = this.terminal(params.sessionId, params.terminalId);
    killProcessTree(record.process);
    this.terminals.delete(params.terminalId);
    return {};
  }

  releaseSession(sessionId: string): void {
    for (const [terminalId, record] of this.terminals) {
      if (record.sessionId !== sessionId) continue;
      killProcessTree(record.process);
      this.terminals.delete(terminalId);
    }
  }

  private terminal(sessionId: string, terminalId: string): TerminalRecord {
    const record = this.terminals.get(terminalId);
    if (!record || record.sessionId !== sessionId) {
      throw new Error(`Unknown ACP terminal: ${terminalId}`);
    }
    return record;
  }
}
