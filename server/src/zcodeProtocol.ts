import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";

export const SUPPORTED_ZCODE_CLI_VERSIONS = ["0.16.3"] as const;
export const ZCODE_PROTOCOL_MAX_LINE_BYTES = 4 * 1024 * 1024;
export const ZCODE_PROTOCOL_DEFAULT_TIMEOUT_MS = 30_000;
export const ZCODE_CODING_PLAN_CREDENTIAL_ENV = "SPAGHEDAG_ZCODE_CODING_PLAN_KEY";

export const NATIVE_ZCODE_HARNESS_IDENTITY = {
  harness: "zcode-native",
  transport: "zcode-protocol",
  provider: "glm",
} as const;

export interface ZcodeCommandSpec {
  command: string;
  /** Arguments before `--version` or `app-server`; never put credentials here. */
  prefixArgs: string[];
}

export interface ZcodeWorkspace {
  workspacePath: string;
  workspaceKey: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface ZcodeModelRef {
  providerId: string;
  modelId: string;
  variant?: string;
}

export interface ZcodeRuntimeModel {
  revision: string;
  generatedAt: number;
  model: ZcodeModelRef;
  thoughtLevel?: string;
  provider: {
    providerId: string;
    kind: "anthropic";
    apiFormat: "anthropic-messages";
    label: string;
    source: "ephemeral";
    baseURL: string;
    apiKey: { source: "env"; name: string };
    apiKeyRequired: true;
    models: Array<{
      modelId: string;
      label: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      reasoning: {
        enabled: boolean;
        levels: Array<{ value: string; label: string }>;
        defaultLevel?: string;
      };
      supportsImages: boolean;
      supportsPdf: boolean;
      supportsTools: true;
    }>;
  };
}

export interface ZcodeCodingPlanRuntimeOptions {
  revision: string;
  generatedAt?: number;
  modelId?: string;
  modelLabel?: string;
  effort?: string;
  reasoningLevels?: string[];
  defaultEffort?: string;
  baseURL?: string;
  credentialEnvName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  supportsPdf?: boolean;
}

/**
 * Build host-supplied ZCode runtime metadata without accepting or serializing a
 * credential value. The app server receives only an environment-variable
 * reference; the secret remains in the child-process environment.
 */
export function buildZcodeCodingPlanRuntime(
  options: ZcodeCodingPlanRuntimeOptions,
): ZcodeRuntimeModel {
  const modelId = options.modelId?.trim() || "GLM-5.3";
  const levels = (options.reasoningLevels ?? ["low", "high", "max"])
    .map((level) => level.trim())
    .filter((level, index, values) => level.length > 0 && values.indexOf(level) === index);
  const effort = options.effort?.trim() || options.defaultEffort?.trim() || levels[0];
  if (effort && !levels.includes(effort)) {
    throw new ZcodeProtocolError(
      "unsupported_thought_level",
      `ZCode thought level is not advertised by the configured model: ${effort}`,
    );
  }
  const credentialEnvName = options.credentialEnvName?.trim() || ZCODE_CODING_PLAN_CREDENTIAL_ENV;
  if (!/^[A-Z_][A-Z0-9_]*$/u.test(credentialEnvName)) {
    throw new ZcodeProtocolError("invalid_credential_reference", "ZCode credential environment name is invalid");
  }
  return {
    revision: options.revision,
    generatedAt: options.generatedAt ?? Date.now(),
    model: {
      providerId: "builtin:zai-coding-plan",
      modelId,
      ...(effort ? { variant: effort } : {}),
    },
    ...(effort ? { thoughtLevel: effort } : {}),
    provider: {
      providerId: "builtin:zai-coding-plan",
      kind: "anthropic",
      apiFormat: "anthropic-messages",
      label: "Z.ai - Coding Plan",
      source: "ephemeral",
      baseURL: options.baseURL?.trim() || "https://api.z.ai/api/anthropic",
      apiKey: { source: "env", name: credentialEnvName },
      apiKeyRequired: true,
      models: [{
        modelId,
        label: options.modelLabel?.trim() || modelId,
        ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
        ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
        reasoning: {
          enabled: levels.length > 0,
          levels: levels.map((value) => ({ value, label: value })),
          ...(options.defaultEffort ? { defaultLevel: options.defaultEffort } : {}),
        },
        supportsImages: options.supportsImages ?? false,
        supportsPdf: options.supportsPdf ?? false,
        supportsTools: true,
      }],
    },
  };
}

export function resolveZcodeCommand(env: NodeJS.ProcessEnv = process.env): ZcodeCommandSpec {
  const entry = env.SPAGHEDAG_ZCODE_ENTRY?.trim();
  if (entry) return { command: process.execPath, prefixArgs: [entry] };
  return {
    command: env.SPAGHEDAG_ZCODE_COMMAND?.trim() || "zcode",
    prefixArgs: [],
  };
}

export function parseZcodeVersion(output: string): string | undefined {
  return output.match(/(?:^|\s)(\d+\.\d+\.\d+)(?:\s|$)/u)?.[1];
}

export function assertSupportedZcodeVersion(
  version: string,
  supported: readonly string[] = SUPPORTED_ZCODE_CLI_VERSIONS,
): void {
  if (!supported.includes(version)) {
    throw new ZcodeProtocolError(
      "unsupported_zcode_version",
      `ZCode ${version} is not supported by this protocol adapter (expected ${supported.join(" or ")})`,
    );
  }
}

export interface ZcodeProtocolErrorOptions {
  remoteCode?: number;
  data?: unknown;
  uncertain?: boolean;
  cause?: unknown;
}

export class ZcodeProtocolError extends Error {
  readonly code: string;
  readonly remoteCode?: number;
  readonly data?: unknown;
  readonly uncertain: boolean;

  constructor(code: string, message: string, options: ZcodeProtocolErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = "ZcodeProtocolError";
    this.code = code;
    this.remoteCode = options.remoteCode;
    this.data = options.data;
    this.uncertain = options.uncertain ?? false;
  }
}

function terminateProcess(child: ChildProcess): void {
  if (child.pid === undefined || child.killed) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, 3000);
  timer.unref();
}

function sanitizedTail(input: string, redactions: readonly string[]): string {
  let result = input;
  for (const secret of redactions) {
    if (secret.length >= 4) result = result.split(secret).join("[REDACTED]");
  }
  return result.slice(-4096);
}

export async function probeZcodeVersion(
  spec: ZcodeCommandSpec,
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; redactions?: string[] } = {},
): Promise<string> {
  const child = spawn(spec.command, [...spec.prefixArgs, "--version"], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const maxBytes = 16 * 1024;
  let output = "";
  let stderr = "";
  let settled = false;
  return await new Promise<string>((resolve, reject) => {
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else {
        const version = parseZcodeVersion(`${output}\n${stderr}`);
        if (!version) reject(new ZcodeProtocolError("zcode_version_unreadable", "ZCode did not report a semantic version"));
        else resolve(version);
      }
    };
    const timer = setTimeout(() => {
      terminateProcess(child);
      finish(new ZcodeProtocolError("zcode_version_timeout", "Timed out while checking the ZCode version"));
    }, options.timeoutMs ?? 10_000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output = `${output}${chunk}`.slice(-maxBytes);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = sanitizedTail(`${stderr}${chunk}`, options.redactions ?? []);
    });
    child.once("error", (error) => finish(new ZcodeProtocolError(
      "zcode_spawn_failed",
      `Unable to start the configured ZCode command: ${path.basename(spec.command)}`,
      { cause: error },
    )));
    child.once("close", (code) => {
      if (code !== 0) {
        finish(new ZcodeProtocolError(
          "zcode_version_failed",
          `ZCode version check exited with status ${String(code)}${stderr ? `: ${stderr}` : ""}`,
        ));
      } else finish();
    });
  });
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  removeAbort?: () => void;
}

export interface ZcodeServerRequest {
  id: string | number;
  method: string;
  params: unknown;
}

export interface ZcodeNotification {
  method: string;
  params: unknown;
}

export interface ZcodeProtocolClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  redactions?: string[];
  maxLineBytes?: number;
  defaultTimeoutMs?: number;
  onRequest?: (request: ZcodeServerRequest) => Promise<unknown> | unknown;
  onNotification?: (notification: ZcodeNotification) => void;
  onDiagnostic?: (message: string) => void;
}

export interface ZcodeRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function remoteError(value: unknown, method: string): ZcodeProtocolError {
  if (!isRecord(value)) {
    return new ZcodeProtocolError("remote_error", `ZCode rejected ${method}`, { uncertain: false });
  }
  const remoteCode = typeof value.code === "number" ? value.code : undefined;
  const message = typeof value.message === "string" ? value.message : `ZCode rejected ${method}`;
  return new ZcodeProtocolError("remote_error", message, {
    ...(remoteCode !== undefined ? { remoteCode } : {}),
    ...(value.data !== undefined ? { data: value.data } : {}),
    uncertain: false,
  });
}

/**
 * JSON-lines client for ZCode Protocol. ZCode messages intentionally do not
 * carry a JSON-RPC `jsonrpc` member. A request timeout is reported as
 * uncertain after bytes enter the pipe; callers must reconcile by stable ID
 * and must never automatically resend a mutating request.
 */
export class ZcodeProtocolClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly redactions: readonly string[];
  private readonly maxLineBytes: number;
  private readonly defaultTimeoutMs: number;
  private stdoutBuffer = "";
  private stderrTail = "";
  private requestOrdinal = 0;
  private terminalError?: ZcodeProtocolError;
  private closing = false;
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(private readonly options: ZcodeProtocolClientOptions) {
    this.redactions = options.redactions ?? [];
    this.maxLineBytes = options.maxLineBytes ?? ZCODE_PROTOCOL_MAX_LINE_BYTES;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? ZCODE_PROTOCOL_DEFAULT_TIMEOUT_MS;
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.acceptStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = sanitizedTail(`${this.stderrTail}${chunk}`, this.redactions);
    });
    this.child.once("error", (error) => {
      this.fail(new ZcodeProtocolError(
        "zcode_spawn_failed",
        `Unable to start the configured ZCode command: ${path.basename(options.command)}`,
        { cause: error },
      ));
    });
    this.closed = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        if (!this.closing) {
          this.fail(new ZcodeProtocolError(
            "transport_closed",
            `ZCode Protocol transport closed unexpectedly${this.stderrTail ? `: ${this.stderrTail}` : ""}`,
            { uncertain: this.pending.size > 0 },
          ));
        }
        resolve({ code, signal });
      });
    });
  }

  request<T = unknown>(method: string, params: unknown, options: ZcodeRequestOptions = {}): Promise<T> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (!method.trim()) return Promise.reject(new ZcodeProtocolError("invalid_method", "ZCode method is empty"));
    if (options.signal?.aborted) {
      return Promise.reject(new ZcodeProtocolError("request_aborted", `${method} was aborted before dispatch`));
    }
    const id = `spaghedag-zcode-${++this.requestOrdinal}`;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        removeAbort?.();
        reject(new ZcodeProtocolError(
          "request_timeout",
          `ZCode ${method} did not acknowledge the request before its deadline`,
          { uncertain: true },
        ));
      }, timeoutMs);
      timer.unref();
      let removeAbort: (() => void) | undefined;
      if (options.signal) {
        const onAbort = (): void => {
          const item = this.pending.get(id);
          if (!item) return;
          this.pending.delete(id);
          clearTimeout(item.timer);
          reject(new ZcodeProtocolError(
            "request_aborted",
            `ZCode ${method} was aborted after dispatch`,
            { uncertain: true },
          ));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        removeAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        ...(removeAbort ? { removeAbort } : {}),
      });
      try {
        this.write({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        removeAbort?.();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    const error = new ZcodeProtocolError("transport_closed", "ZCode Protocol client closed", {
      uncertain: this.pending.size > 0,
    });
    this.rejectPending(error);
    this.child.stdin.end();
    terminateProcess(this.child);
  }

  private write(message: unknown): void {
    if (this.terminalError || this.closing || this.child.stdin.destroyed) {
      throw this.terminalError ?? new ZcodeProtocolError("transport_closed", "ZCode Protocol transport is closed");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private acceptStdout(chunk: string): void {
    if (this.terminalError) return;
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > this.maxLineBytes && !this.stdoutBuffer.includes("\n")) {
      this.fail(new ZcodeProtocolError("protocol_line_too_large", "ZCode Protocol emitted an oversized JSON line"));
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/u, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
        this.fail(new ZcodeProtocolError("protocol_line_too_large", "ZCode Protocol emitted an oversized JSON line"));
        return;
      }
      if (line.trim()) this.acceptLine(line);
      if (this.terminalError) return;
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private acceptLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.fail(new ZcodeProtocolError("protocol_parse_error", "ZCode Protocol emitted invalid JSON", { cause: error }));
      return;
    }
    if (!isRecord(parsed) || Object.hasOwn(parsed, "jsonrpc")) {
      this.fail(new ZcodeProtocolError("protocol_shape_error", "ZCode emitted an invalid protocol message"));
      return;
    }
    const id = typeof parsed.id === "string" || typeof parsed.id === "number" ? parsed.id : undefined;
    const method = typeof parsed.method === "string" ? parsed.method : undefined;
    const hasResult = Object.hasOwn(parsed, "result");
    const hasError = Object.hasOwn(parsed, "error");
    if (id !== undefined && !method && hasResult !== hasError) {
      const item = this.pending.get(id);
      if (!item) {
        this.options.onDiagnostic?.(`Ignored late or unknown ZCode response ${String(id)}`);
        return;
      }
      this.pending.delete(id);
      clearTimeout(item.timer);
      item.removeAbort?.();
      if (hasError) item.reject(remoteError(parsed.error, item.method));
      else item.resolve(parsed.result);
      return;
    }
    if (method && id !== undefined && !hasResult && !hasError) {
      void this.respondToServer({ id, method, params: parsed.params });
      return;
    }
    if (method && id === undefined && !hasResult && !hasError) {
      this.options.onNotification?.({ method, params: parsed.params });
      return;
    }
    this.fail(new ZcodeProtocolError("protocol_shape_error", "ZCode emitted an ambiguous protocol message"));
  }

  private async respondToServer(request: ZcodeServerRequest): Promise<void> {
    try {
      if (!this.options.onRequest) {
        this.write({ id: request.id, error: { code: -32601, message: `Unsupported client method: ${request.method}` } });
        return;
      }
      const result = await this.options.onRequest(request);
      // JSON drops an undefined property value. Coerce it to null so a
      // callback with no explicit return still produces a valid response
      // instead of an ambiguous bare `{ id }` message.
      this.write({ id: request.id, result: result === undefined ? null : result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.write({ id: request.id, error: { code: -32020, message } });
    }
  }

  private rejectPending(error: ZcodeProtocolError): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.removeAbort?.();
      item.reject(new ZcodeProtocolError(error.code, error.message, {
        remoteCode: error.remoteCode,
        data: error.data,
        uncertain: true,
        cause: error,
      }));
    }
    this.pending.clear();
  }

  private fail(error: ZcodeProtocolError): void {
    if (this.terminalError) return;
    this.terminalError = error;
    this.options.onDiagnostic?.(error.message);
    this.rejectPending(error);
    terminateProcess(this.child);
  }
}

export interface LaunchZcodeProtocolOptions {
  command: ZcodeCommandSpec;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  redactions?: string[];
  surface?: "terminal" | "desktop" | "web";
  supportedVersions?: readonly string[];
  onRequest?: ZcodeProtocolClientOptions["onRequest"];
  onNotification?: ZcodeProtocolClientOptions["onNotification"];
  onDiagnostic?: ZcodeProtocolClientOptions["onDiagnostic"];
  defaultTimeoutMs?: number;
  maxLineBytes?: number;
}

export async function launchZcodeProtocol(
  options: LaunchZcodeProtocolOptions,
): Promise<{ client: ZcodeProtocolClient; version: string }> {
  const version = await probeZcodeVersion(options.command, {
    cwd: options.cwd,
    env: options.env,
    redactions: options.redactions,
  });
  assertSupportedZcodeVersion(version, options.supportedVersions);
  const client = new ZcodeProtocolClient({
    command: options.command.command,
    args: [
      ...options.command.prefixArgs,
      "app-server",
      "--cwd",
      options.cwd,
      "--surface",
      options.surface ?? "terminal",
      "--no-color",
    ],
    cwd: options.cwd,
    env: options.env,
    redactions: options.redactions,
    onRequest: options.onRequest,
    onNotification: options.onNotification,
    onDiagnostic: options.onDiagnostic,
    defaultTimeoutMs: options.defaultTimeoutMs,
    maxLineBytes: options.maxLineBytes,
  });
  return { client, version };
}
