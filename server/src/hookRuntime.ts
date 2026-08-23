import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { readExtensionBlob } from "./extensions.js";
import {
  getHookPrivateDecision,
  getHookPrivateInputs,
  getPluginRevision,
  getRun,
  isAutomationTaskTurn,
  markHookActivationDispatched,
  prepareHookActivation,
  settleHookActivation,
  settleHookRun,
} from "./store.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import { reduceHookCohort } from "./hookReducer.js";
import type {
  HookCoveragePath,
  HookDecisionEvidence,
  HookJsonValue,
  PluginHookDefinition,
  PluginHookInput,
  PluginHookOutput,
  PluginLifecycleEvent,
  ProviderId,
  TaskHookPlanEntry,
} from "./types.js";

const SHA256_RE = /^[0-9a-f]{64}$/;
const OBSERVATION_ONLY = new Set<PluginLifecycleEvent>([
  "SessionEnd", "PostToolUseFailure", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop",
]);
const SAFE_HOOK_REASON_RE = /^hook_[a-z0-9_]+$/;

function safeHookReason(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return SAFE_HOOK_REASON_RE.test(message) ? message : fallback;
}

export interface HookLifecycleRequest {
  taskId: string;
  event: PluginLifecycleEvent;
  path: HookCoveragePath;
  subjectId: string;
  subject: PluginHookInput["subject"];
  matchKey: string;
  scopeKey: string;
  generation: number;
  originalInput: HookJsonValue;
  turnId?: string;
  nodeId?: string;
  logicalSessionId?: string;
  sessionGeneration?: number;
  dispatchId?: string;
  contextRevisionId?: string;
  goalId?: string;
  provider?: ProviderId;
  model?: string;
  /** Journal the exact lifecycle boundary but suppress every portable control. */
  observeOnly?: boolean;
}

export interface HookLifecycleResult {
  activationId?: string;
  allowed: boolean;
  needsOperator: boolean;
  permission: "allow" | "deny" | "abstain" | "not_applicable";
  contexts: string[];
  effectiveInput: HookJsonValue;
  continuation?: string;
  decision?: HookDecisionEvidence;
}

interface HookExecutionOutput {
  entry: TaskHookPlanEntry;
  output?: PluginHookOutput;
  failed: boolean;
  reason: string;
  taskStopped?: boolean;
}

interface HookProcessControl {
  cancel: () => void;
}

function runtimeRoot(): string {
  return process.env.SPAGHEDAG_HOOK_RUNTIME_DIR ?? path.join(DATA_DIR, "hooks");
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function hashFile(file: string): string {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 256 * 1024 * 1024) throw new Error("hook_executor_unavailable");
  const handle = fs.openSync(file, "r");
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let offset = 0;
    while (offset < stat.size) {
      const count = fs.readSync(handle, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (count <= 0) throw new Error("hook_executor_short_read");
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(handle);
  }
}

function verifyManagedRoot(root: string, files: Array<{ path: string; sha256: string; bytes: number; executable: boolean }>): void {
  const canonicalRoot = fs.realpathSync(root);
  if (canonicalRoot !== path.resolve(root)) throw new Error("hook_root_substitution");
  for (const file of files) {
    const target = path.join(root, ...file.path.split("/"));
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || !contained(root, fs.realpathSync(target))) {
      throw new Error("hook_root_substitution");
    }
    const bytes = fs.readFileSync(target);
    if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) throw new Error("hook_root_digest_mismatch");
  }
}

function materializeRevisionRoot(entry: TaskHookPlanEntry, taskId: string, activationId: string, runId: string): string {
  const revision = getPluginRevision(entry.revisionId);
  if (!revision || revision.pluginId !== entry.pluginId || revision.bundleSha256 !== entry.bundleSha256) {
    throw new Error("hook_revision_unavailable");
  }
  const base = runtimeRoot();
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(base, 0o700); } catch { /* verification below remains authoritative */ }
  const roots = path.join(base, "roots", taskId, activationId);
  fs.mkdirSync(roots, { recursive: true, mode: 0o700 });
  const root = path.join(roots, runId);
  // A prepared activation is retryable before the durable subprocess-dispatch
  // boundary. A process can die after materializing these immutable bytes, so
  // an exact retry must verify and reuse the same root instead of failing on
  // EEXIST or replacing it with newly sourced bytes.
  if (fs.existsSync(root)) {
    verifyManagedRoot(root, revision.files);
    return root;
  }
  const temporary = path.join(roots, `.prepare-${runId}-${process.pid}-${crypto.randomUUID()}`);
  fs.mkdirSync(temporary, { recursive: false, mode: 0o700 });
  try {
    for (const file of revision.files) {
      const target = path.join(temporary, ...file.path.split("/"));
      if (!contained(temporary, target)) throw new Error("hook_bundle_path_escape");
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const bytes = readExtensionBlob(file.sha256);
      if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) throw new Error("hook_bundle_blob_corrupt");
      fs.writeFileSync(target, bytes, { flag: "wx", mode: file.executable ? 0o500 : 0o400 });
    }
    verifyManagedRoot(temporary, revision.files);
    try {
      fs.renameSync(temporary, root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EEXIST" && code !== "ENOTEMPTY") || !fs.existsSync(root)) throw error;
      verifyManagedRoot(root, revision.files);
      fs.rmSync(temporary, { recursive: true, force: true });
      return root;
    }
    verifyManagedRoot(root, revision.files);
    return root;
  } catch (error) {
    if (contained(roots, temporary)) fs.rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

function taskDataRoot(taskId: string, entry: TaskHookPlanEntry): string {
  const root = path.join(runtimeRoot(), "data", taskId, entry.pluginId, entry.revisionId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(root) !== path.resolve(root)) {
    throw new Error("hook_data_root_substitution");
  }
  return root;
}

function hookDefinition(entry: TaskHookPlanEntry): PluginHookDefinition {
  const revision = getPluginRevision(entry.revisionId);
  const hook = revision?.hookDefinitions.find((item) => item.hookId === entry.hookId);
  if (!revision || revision.pluginId !== entry.pluginId || revision.bundleSha256 !== entry.bundleSha256
    || !hook || hook.definitionDigest !== entry.hookDefinitionDigest) {
    throw new Error("hook_definition_digest_mismatch");
  }
  return hook;
}

function expandRoot(value: string, root: string): string {
  return value
    .replaceAll("${SPAGHEDAG_PLUGIN_ROOT}", root)
    .replaceAll("${CLAUDE_PLUGIN_ROOT}", root)
    .replaceAll("${CODEX_PLUGIN_ROOT}", root)
    .replaceAll("${KIMI_PLUGIN_ROOT}", root)
    .replaceAll("${ZCODE_PLUGIN_ROOT}", root);
}

function executorCommand(entry: TaskHookPlanEntry, hook: PluginHookDefinition, root: string): { command: string; args: string[] } {
  const binding = entry.executor;
  if (!binding || hook.executor.type === "unsupported") throw new Error("hook_executor_unavailable");
  if (binding.kind === "trusted_shell") {
    const command = fs.realpathSync("/bin/sh");
    if (hashFile(command) !== binding.executableSha256 || hook.executor.type !== "shell") throw new Error("hook_executor_identity_changed");
    return { command, args: ["-c", hook.executor.command] };
  }
  if (binding.kind === "host_interpreter_argv") {
    const command = fs.realpathSync(process.execPath);
    if (binding.label !== "node" || hashFile(command) !== binding.executableSha256 || hook.executor.type !== "argv") {
      throw new Error("hook_executor_identity_changed");
    }
    const args = hook.executor.argv.map((arg) => expandRoot(arg, root));
    const script = args[0];
    if (!script || !contained(root, fs.realpathSync(script))) throw new Error("hook_executor_identity_changed");
    const revision = getPluginRevision(entry.revisionId);
    const relative = path.relative(root, script).split(path.sep).join("/");
    const manifest = revision?.files.find((file) => file.path === relative);
    if (!manifest || !relative.endsWith(".mjs") || hashFile(script) !== manifest.sha256) {
      throw new Error("hook_executor_identity_changed");
    }
    return { command, args };
  }
  if (hook.executor.type !== "argv") throw new Error("hook_executor_identity_changed");
  const executable = path.join(root, ...hook.executor.executable.replace(/^\.\//, "").split("/"));
  if (!contained(root, fs.realpathSync(executable)) || hashFile(executable) !== binding.executableSha256) {
    throw new Error("hook_executor_identity_changed");
  }
  if (binding.interpreter) {
    const bytes = fs.readFileSync(executable);
    const end = bytes.indexOf(0x0a);
    const shebang = bytes.subarray(2, end < 0 ? Math.min(bytes.length, 4_096) : end).toString("utf8").trim();
    if (!path.isAbsolute(shebang) || shebang === "/usr/bin/env" || /\s/.test(shebang)) throw new Error("hook_shebang_changed");
    const interpreter = fs.realpathSync(shebang);
    if (path.basename(interpreter) !== binding.interpreter.label || hashFile(interpreter) !== binding.interpreter.executableSha256) {
      throw new Error("hook_shebang_changed");
    }
  }
  return { command: executable, args: hook.executor.argv.map((arg) => expandRoot(arg, root)) };
}

function capturedEnvironment(entry: TaskHookPlanEntry): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const name of entry.environmentReferenceNames) {
    const value = process.env[name];
    if (value !== undefined && value !== "") captured[name] = value;
  }
  return captured;
}

function resolvedEnvironment(
  entry: TaskHookPlanEntry,
  pluginRoot: string,
  dataRoot: string,
  captured: Record<string, string>,
): { env?: NodeJS.ProcessEnv; values: string[]; missing: string[] } {
  const env: NodeJS.ProcessEnv = {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    HOME: dataRoot,
    TMPDIR: dataRoot,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    SPAGHEDAG_PLUGIN_ROOT: pluginRoot,
    SPAGHEDAG_PLUGIN_DATA: dataRoot,
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    CODEX_PLUGIN_ROOT: pluginRoot,
    KIMI_PLUGIN_ROOT: pluginRoot,
    ZCODE_PLUGIN_ROOT: pluginRoot,
  };
  const values: string[] = [];
  const missing: string[] = [];
  for (const name of entry.environmentReferenceNames) {
    const value = captured[name];
    if (value === undefined || value === "") missing.push(name);
    else {
      env[name] = value;
      values.push(value);
    }
  }
  return { ...(missing.length === 0 ? { env } : {}), values, missing };
}

function jsonValue(value: unknown, depth = 0): value is HookJsonValue {
  if (depth > 32 || value === undefined || typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 10_000 && value.every((item) => jsonValue(item, depth + 1));
  if (typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length <= 10_000
    && Object.keys(record).every((key) => !/[\u0000-\u001f\u007f-\u009f]/.test(key))
    && Object.values(record).every((item) => jsonValue(item, depth + 1));
}

function parseOutput(
  bytes: Buffer,
  event: PluginLifecycleEvent,
  maxContextBytes: number,
  maxInputBytes: number,
  coverage: PluginHookInput["coverage"],
): PluginHookOutput {
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch { throw new Error("hook_output_invalid_json"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("hook_output_invalid_schema");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const action = record.action;
  const exact = (...allowed: string[]) => keys.every((key) => allowed.includes(key)) && allowed.every((key) => key in record);
  let output: PluginHookOutput;
  if (action === "abstain" && exact("action")) output = { action };
  else if (action === "allow" && exact("action")) output = { action };
  else if (action === "add_context" && exact("action", "context") && typeof record.context === "string"
    && Buffer.byteLength(record.context, "utf8") <= maxContextBytes) output = { action, context: record.context };
  else if (action === "deny" && exact("action", "reason") && typeof record.reason === "string"
    && Buffer.byteLength(record.reason, "utf8") <= 8_192) output = { action, reason: record.reason };
  else if (action === "replace_input" && exact("action", "input") && jsonValue(record.input)
    && Buffer.byteLength(canonicalJson(record.input), "utf8") <= maxInputBytes) output = { action, input: record.input };
  else if (action === "continue" && exact("action", "prompt") && typeof record.prompt === "string"
    && Buffer.byteLength(record.prompt, "utf8") <= maxContextBytes) output = { action, prompt: record.prompt };
  else throw new Error("hook_output_invalid_schema");
  const legal = event === "SessionStart" ? new Set(["abstain", "add_context"])
    : event === "UserPromptSubmit" ? new Set(["abstain", "add_context", "deny"])
      : event === "PreToolUse" ? new Set(["abstain", "add_context", "deny", "replace_input"])
        : event === "PermissionRequest" ? new Set(["abstain", "allow", "deny"])
          : event === "PostToolUse" ? new Set(["abstain", "add_context"])
            : event === "Stop" ? new Set(["abstain", "continue"])
              : new Set(["abstain"]);
  if (!legal.has(output.action) || (OBSERVATION_ONLY.has(event) && output.action !== "abstain")) {
    throw new Error("hook_output_action_illegal");
  }
  const requiredControl = output.action === "abstain" ? "observe" : output.action;
  if (!coverage.controls.includes(requiredControl)) throw new Error("hook_output_coverage_illegal");
  return output;
}

function containsSecret(value: unknown, secrets: string[]): boolean {
  if (typeof value === "string") return secrets.some((secret) => secret !== "" && value.includes(secret));
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, secrets));
  if (value && typeof value === "object") return Object.entries(value).some(([key, item]) =>
    containsSecret(key, secrets) || containsSecret(item, secrets));
  return false;
}

let activeHookProcesses = 0;
const cancelledHookScopes = new Set<string>();
const activeHookProcessesByScope = new Map<string, Set<HookProcessControl>>();
const processWaiters: Array<{
  taskId: string;
  cancellationScope: string;
  maximum: number;
  resolve: (release: (() => void) | undefined) => void;
}> = [];

function hookCancellationScope(taskId: string, turnId: string | undefined): string {
  // Every commandable lifecycle activation belongs to an exact host turn. A
  // stop must never poison later continuations of the same durable task.
  return `${taskId}\u0000${turnId ?? "task-lifecycle"}`;
}

function releaseProcessSlot(): void {
  activeHookProcesses = Math.max(0, activeHookProcesses - 1);
  while (processWaiters.length > 0) {
    const waiter = processWaiters[0]!;
    if (cancelledHookScopes.has(waiter.cancellationScope)) {
      processWaiters.shift();
      waiter.resolve(undefined);
      continue;
    }
    if (activeHookProcesses >= waiter.maximum) return;
    processWaiters.shift();
    activeHookProcesses += 1;
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      releaseProcessSlot();
    });
  }
}

async function acquireProcessSlot(
  taskId: string,
  turnId: string | undefined,
  maximum: number,
): Promise<(() => void) | undefined> {
  const cancellationScope = hookCancellationScope(taskId, turnId);
  if (cancelledHookScopes.has(cancellationScope)) return undefined;
  if (activeHookProcesses >= maximum) {
    return await new Promise<(() => void) | undefined>((resolve) => {
      processWaiters.push({ taskId, cancellationScope, maximum, resolve });
    });
  }
  activeHookProcesses += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseProcessSlot();
  };
}

/**
 * Stop is the only V1 resolution for a hook-blocked task. Waiting hooks are
 * prevented from spawning; already-dispatched process groups are terminated.
 * Their durable run evidence remains failed/uncertain rather than successful.
 */
export function cancelTaskHooks(taskId: string, turnId: string | undefined): void {
  const cancellationScope = hookCancellationScope(taskId, turnId);
  cancelledHookScopes.add(cancellationScope);
  for (let index = processWaiters.length - 1; index >= 0; index -= 1) {
    const waiter = processWaiters[index]!;
    if (waiter.cancellationScope !== cancellationScope) continue;
    processWaiters.splice(index, 1);
    waiter.resolve(undefined);
  }
  for (const process of activeHookProcessesByScope.get(cancellationScope) ?? []) process.cancel();
}

class HookCohortOutputBudget {
  private bytes = 0;
  private exceeded = false;
  private readonly cancellers = new Set<() => void>();

  constructor(private readonly maximum: number) {}

  register(cancel: () => void): () => void {
    this.cancellers.add(cancel);
    if (this.exceeded) cancel();
    return () => this.cancellers.delete(cancel);
  }

  consume(bytes: number): boolean {
    if (this.exceeded) return false;
    this.bytes += bytes;
    if (this.bytes <= this.maximum) return true;
    this.exceeded = true;
    for (const cancel of this.cancellers) cancel();
    return false;
  }
}

async function executeHook(
  request: HookLifecycleRequest,
  entry: TaskHookPlanEntry,
  runId: string,
  input: PluginHookInput,
  capturedEnvironmentValues: Record<string, string>,
  maxConcurrentRuns: number,
  maxInputBytes: number,
  outputBudget: HookCohortOutputBudget,
): Promise<HookExecutionOutput> {
  const hook = hookDefinition(entry);
  let root: string;
  let data: string;
  let command: { command: string; args: string[] };
  let environment: ReturnType<typeof resolvedEnvironment>;
  try {
    root = materializeRevisionRoot(entry, request.taskId, input.activationId, runId);
    data = taskDataRoot(request.taskId, entry);
    command = executorCommand(entry, hook, root);
    environment = resolvedEnvironment(entry, root, data, capturedEnvironmentValues);
  } catch (error) {
    const reason = safeHookReason(error, "hook_executor_preflight_failed");
    settleHookRun({ runId, status: "failed", reason });
    return { entry, failed: true, reason };
  }
  if (!environment.env) {
    settleHookRun({ runId, status: "failed", reason: "hook_environment_reference_missing" });
    return { entry, failed: true, reason: "hook_environment_reference_missing" };
  }
  const inputBytes = Buffer.from(canonicalJson(input), "utf8");
  const cancellationScope = hookCancellationScope(request.taskId, request.turnId);
  const release = await acquireProcessSlot(request.taskId, request.turnId, maxConcurrentRuns);
  if (!release) {
    const reason = "hook_task_stopped_before_spawn";
    settleHookRun({ runId, status: "failed", reason });
    try {
      if (contained(runtimeRoot(), root)) fs.rmSync(root, { recursive: true, force: true });
    } catch { /* non-authoritative isolated bytes are cleaned best effort */ }
    return { entry, failed: true, reason, taskStopped: true };
  }
  try {
    return await new Promise<HookExecutionOutput>((resolve) => {
      let settled = false;
      let leaderClosed = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdout: Buffer[] = [];
      const stderrHash = crypto.createHash("sha256");
      const stdoutHash = crypto.createHash("sha256");
      let killTimer: NodeJS.Timeout | undefined;
      let uncertainTimer: NodeJS.Timeout | undefined;
      let terminationPoll: NodeJS.Timeout | undefined;
      let unregisterOutputBudget: (() => void) | undefined;
      let processControl: HookProcessControl | undefined;
      let forced: {
        status: "failed" | "timed_out" | "uncertain";
        reason: string;
        taskStopped?: boolean;
      } | undefined;
      const finish = (
        status: "succeeded" | "failed" | "timed_out" | "uncertain",
        reason: string,
        output?: PluginHookOutput,
        taskStopped = false,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (uncertainTimer) clearTimeout(uncertainTimer);
        if (terminationPoll) clearInterval(terminationPoll);
        unregisterOutputBudget?.();
        if (processControl) {
          const controls = activeHookProcessesByScope.get(cancellationScope);
          controls?.delete(processControl);
          if (controls?.size === 0) activeHookProcessesByScope.delete(cancellationScope);
        }
        const stdoutSha256 = stdoutHash.digest("hex");
        const stderrSha256 = stderrHash.digest("hex");
        settleHookRun({ runId, status, stdoutSha256, stdoutBytes, stderrSha256, stderrBytes,
          ...(output ? { outputAction: output.action, privateOutput: output } : {}), reason });
        resolve({ entry, ...(output ? { output } : {}), failed: status !== "succeeded", reason,
          ...(taskStopped ? { taskStopped: true } : {}) });
      };
      const child = spawn(command.command, command.args, {
        cwd: getRun(request.taskId)?.cwd,
        env: environment.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const groupAlive = (): boolean => {
        if (!child.pid) return false;
        try {
          process.kill(-child.pid, 0);
          return true;
        } catch (error) {
          return !((error as NodeJS.ErrnoException).code === "ESRCH");
        }
      };
      const maybeFinishForced = (): void => {
        if (!forced || !leaderClosed) return;
        if (!groupAlive()) finish(forced.status, forced.reason, undefined, forced.taskStopped === true);
      };
      const terminate = (
        status: "failed" | "timed_out" | "uncertain",
        reason: string,
        taskStopped = false,
      ): void => {
        if (forced) return;
        forced = { status, reason, ...(taskStopped ? { taskStopped: true } : {}) };
        if (!child.pid) {
          finish("uncertain", "hook_process_identity_unavailable_after_dispatch", undefined, taskStopped);
          return;
        }
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch { /* process may already be gone */ }
        maybeFinishForced();
        if (settled) return;
        killTimer = setTimeout(() => {
          if (!groupAlive()) return maybeFinishForced();
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch { /* process may already be gone */ }
          terminationPoll = setInterval(maybeFinishForced, 25);
          terminationPoll.unref();
        }, 250);
        killTimer.unref();
        uncertainTimer = setTimeout(() => {
          finish("uncertain", "hook_process_exit_unproven_after_kill", undefined, taskStopped);
        }, 2_000);
        uncertainTimer.unref();
      };
      processControl = { cancel: () => terminate("uncertain", "hook_task_stopped_after_dispatch", true) };
      const controls = activeHookProcessesByScope.get(cancellationScope) ?? new Set<HookProcessControl>();
      controls.add(processControl);
      activeHookProcessesByScope.set(cancellationScope, controls);
      unregisterOutputBudget = outputBudget.register(() => terminate("failed", "hook_activation_output_limit"));
      const timer = setTimeout(() => {
        terminate("timed_out", "hook_timeout");
      }, entry.timeoutMs);
      timer.unref();
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled || forced) return;
        stdoutBytes += chunk.byteLength;
        stdoutHash.update(chunk);
        const withinCohort = outputBudget.consume(chunk.byteLength);
        if (withinCohort && stdoutBytes + stderrBytes <= entry.maxOutputBytes) stdout.push(Buffer.from(chunk));
        else {
          terminate("failed", withinCohort ? "hook_output_limit" : "hook_activation_output_limit");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (settled || forced) return;
        stderrBytes += chunk.byteLength;
        stderrHash.update(chunk);
        const withinCohort = outputBudget.consume(chunk.byteLength);
        if (!withinCohort || stdoutBytes + stderrBytes > entry.maxOutputBytes) {
          terminate("failed", withinCohort ? "hook_output_limit" : "hook_activation_output_limit");
        }
      });
      child.on("error", () => {
        if (child.pid) terminate("uncertain", "hook_spawn_error_after_dispatch");
        else finish("uncertain", "hook_spawn_error_after_dispatch");
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        leaderClosed = true;
        if (forced) return maybeFinishForced();
        if (groupAlive()) {
          terminate("failed", "hook_descendant_outlived_leader");
          return;
        }
        if (code !== 0) return finish("failed", signal ? "hook_process_signalled" : "hook_process_failed");
        try {
          const output = parseOutput(Buffer.concat(stdout), request.event, entry.maxContextBytes, maxInputBytes, input.coverage);
          if (containsSecret(output, environment.values)) throw new Error("hook_output_secret_value_rejected");
          finish("succeeded", "hook_output_valid", output);
        } catch (error) {
          finish("failed", safeHookReason(error, "hook_output_invalid"));
        }
      });
      child.stdin.on("error", () => { /* close/error decides the durable outcome */ });
      child.stdin.end(inputBytes);
    });
  } finally {
    release();
    try {
      if (contained(runtimeRoot(), root)) fs.rmSync(root, { recursive: true, force: true });
    } catch { /* isolated immutable root cleanup is best effort; bytes remain non-authoritative. */ }
  }
}

function defaultResult(input: HookJsonValue): HookLifecycleResult {
  return { allowed: true, needsOperator: false, permission: "not_applicable", contexts: [], effectiveInput: input };
}

function settledResult(activationId: string, fallbackInput: HookJsonValue, detail: ReturnType<typeof markHookActivationDispatched>["detail"]): HookLifecycleResult {
  const cached = getHookPrivateDecision(activationId) as {
    contexts?: string[]; effectiveInput?: HookJsonValue; continuation?: string; taskStopped?: boolean;
  } | undefined;
  const decision = detail.activation.decision;
  if (!decision) throw new Error("hook_settled_decision_missing");
  return {
    activationId,
    allowed: cached?.taskStopped !== true
      && decision.outcome !== "denied"
      && decision.outcome !== "conflict"
      && decision.outcome !== "needs_operator",
    needsOperator: decision.outcome === "needs_operator",
    permission: decision.permission,
    contexts: cached?.contexts ?? [],
    effectiveInput: cached?.effectiveInput ?? fallbackInput,
    ...(cached?.continuation ? { continuation: cached.continuation } : {}),
    decision,
  };
}

const hookScopeTails = new Map<string, Promise<void>>();

async function inHookScopeOrder<T>(request: HookLifecycleRequest, work: () => Promise<T>): Promise<T> {
  const key = `${request.taskId}\u0000${request.scopeKey}`;
  const predecessor = hookScopeTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = predecessor.catch(() => undefined).then(() => gate);
  hookScopeTails.set(key, tail);
  await predecessor.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    void tail.finally(() => {
      if (hookScopeTails.get(key) === tail) hookScopeTails.delete(key);
    });
  }
}

async function runLifecycleHooksInOrder(request: HookLifecycleRequest): Promise<HookLifecycleResult> {
  const run = getRun(request.taskId);
  const plan = run?.plugins?.hooks;
  if (!run || !plan || !plan.frozen || plan.entries.length === 0) return defaultResult(request.originalInput);
  if (process.platform === "win32" && plan.entries.some((entry) => entry.support === "ready")) {
    throw new Error("hook_execution_unsupported_platform");
  }
  if ((run.automation || (request.turnId && isAutomationTaskTurn(request.taskId, request.turnId)))
    && plan.entries.some((entry) => entry.support === "ready")) {
    throw new Error("hook_execution_disabled_for_automation");
  }
  const coverage = plan.coverage.find((item) => item.path === request.path);
  if (!coverage || coverage.coverage === "unsupported") return defaultResult(request.originalInput);
  const cohort = plan.entries.filter((entry) => entry.event === request.event
    && entry.support === "ready"
    && (entry.matcher.value === undefined || entry.matcher.value === request.matchKey));
  if (cohort.length === 0) return defaultResult(request.originalInput);
  const subjectSha256 = sha256(canonicalJson(request.subject));
  const activationId = `hookact_${sha256(canonicalJson({
    domain: "spaghedag.hook-activation/1",
    taskId: request.taskId,
    event: request.event,
    subjectId: request.subjectId,
    subjectSha256,
    hookPlanDigest: plan.hookPlanDigest,
  }))}`;
  const preparedInputs = cohort.map((entry) => {
    const runId = `hookrun_${sha256(canonicalJson({
      domain: "spaghedag.hook-run/1", activationId, frozenOrder: entry.frozenOrder,
      hookDefinitionDigest: entry.hookDefinitionDigest,
    }))}`;
    const input: PluginHookInput = {
      protocol: "spaghedag.hook-input",
      version: 1,
      activationId,
      runId,
      taskId: request.taskId,
      ...(request.turnId ? { turnId: request.turnId } : {}),
      ...(request.logicalSessionId ? { sessionId: request.logicalSessionId } : {}),
      generation: request.generation,
      ...(request.contextRevisionId ? { contextRevisionId: request.contextRevisionId } : {}),
      ...(request.goalId ? { goalId: request.goalId } : {}),
      event: request.event,
      cwdIdentity: `cwd_${sha256(Buffer.from(run.cwd ?? "", "utf8"))}`,
      ...(request.provider ? { provider: request.provider } : {}),
      ...(request.model ? { model: request.model } : {}),
      pluginDigest: run.plugins!.digest,
      hookPlanDigest: plan.hookPlanDigest,
      coverage: structuredClone(coverage),
      subject: structuredClone(request.subject),
    };
    const bytes = Buffer.byteLength(canonicalJson(input), "utf8");
    return { entry, runId, input, bytes, environment: capturedEnvironment(entry) };
  });
  const prepared = prepareHookActivation({
    activationId,
    taskId: request.taskId,
    event: request.event,
    subjectId: request.subjectId,
    subjectSha256,
    scopeKey: request.scopeKey,
    ...(request.turnId ? { turnId: request.turnId } : {}),
    ...(request.nodeId ? { nodeId: request.nodeId } : {}),
    ...(request.logicalSessionId ? { logicalSessionId: request.logicalSessionId } : {}),
    ...(request.sessionGeneration !== undefined ? { sessionGeneration: request.sessionGeneration } : {}),
    ...(request.dispatchId ? { dispatchId: request.dispatchId } : {}),
    ...(request.contextRevisionId ? { contextRevisionId: request.contextRevisionId } : {}),
    coverage,
    sourcePluginDigest: plan.sourcePluginDigest,
    hookPlanDigest: plan.hookPlanDigest,
    originalInputSha256: sha256(canonicalJson(request.originalInput)),
    originalInput: request.originalInput,
    limits: plan.limits,
    subject: request.subject,
    cohort: preparedInputs.map((item) => ({
      entry: item.entry,
      inputSha256: sha256(canonicalJson(item.input)),
      inputBytes: item.bytes,
      input: item.input,
      environment: item.environment,
    })),
  });
  if (prepared.detail.activation.status === "settled" || prepared.detail.activation.status === "needs_operator") {
    return settledResult(activationId, request.originalInput, prepared.detail);
  }
  if (prepared.detail.activation.status === "running") {
    throw new Error("hook_activation_in_flight_uncertain");
  }
  const privateInputs = new Map(getHookPrivateInputs(activationId).map((item) => [item.runId, item]));
  const exactInputs = preparedInputs.map((item) => {
    const frozen = privateInputs.get(item.runId);
    if (!frozen) throw new Error("hook_private_input_missing");
    return { ...item, input: frozen.input, environment: frozen.environment };
  });
  const preflightFailures: HookExecutionOutput[] = [];
  for (const item of exactInputs) {
    const entry = item.entry;
    try {
      const missingEnvironment = entry.environmentReferenceNames.some((name) => !item.environment[name]);
      if (missingEnvironment) {
        settleHookRun({ runId: item.runId, status: "failed", reason: "hook_environment_reference_missing" });
        preflightFailures.push({ entry, failed: true, reason: "hook_environment_reference_missing" });
      }
    } catch (error) {
      const reason = safeHookReason(error, "hook_preflight_failed");
      settleHookRun({ runId: item.runId, status: "failed", reason });
      preflightFailures.push({ entry, failed: true, reason });
    }
  }
  const failedOrders = new Set(preflightFailures.map((item) => item.entry.frozenOrder));
  const dispatchable = exactInputs.filter((item) => !failedOrders.has(item.entry.frozenOrder));
  if (dispatchable.length > 0) {
    const dispatchClaim = markHookActivationDispatched(activationId);
    if (!dispatchClaim.claimed) {
      if (dispatchClaim.detail.activation.status === "settled"
        || dispatchClaim.detail.activation.status === "needs_operator") {
        return settledResult(activationId, request.originalInput, dispatchClaim.detail);
      }
      throw new Error("hook_activation_in_flight_uncertain");
    }
  }
  const outputBudget = new HookCohortOutputBudget(plan.limits.maxOutputBytes);
  const executed = await Promise.all(dispatchable.map((item) => executeHook(
    request, item.entry, item.runId, item.input, item.environment,
    plan.limits.maxConcurrentRuns, plan.limits.maxInputBytes, outputBudget,
  )));
  const evidenceOnly = request.observeOnly === true
    || coverage.coverage === "observed_only"
    || OBSERVATION_ONLY.has(request.event);
  const reductionInputs = evidenceOnly
    ? [...preflightFailures, ...executed].map((item) => ({
        ...item,
        failed: false,
        ...(item.output ? { output: { action: "abstain" as const } } : {}),
      }))
    : [...preflightFailures, ...executed];
  const reduced = reduceHookCohort({
    event: request.event,
    originalInput: request.originalInput,
    originalInputSha256: sha256(canonicalJson(request.originalInput)),
    outputs: reductionInputs,
    maxContextBytes: plan.limits.maxContextBytes,
  });
  const deferredArtifacts: NonNullable<Parameters<typeof settleHookActivation>[0]["deferredArtifacts"]> = [];
  if (coverage.contextDelivery === "next_prompt" && reduced.contexts.length > 0) {
    deferredArtifacts.push({
        artifactId: `hookartifact_${sha256(canonicalJson({ activationId, kind: "next_provider_prompt", contexts: reduced.contexts }))}`,
        taskId: request.taskId,
        ...(request.turnId ? { turnId: request.turnId } : {}),
        ...(request.dispatchId ? { dispatchId: request.dispatchId } : {}),
        ...(request.logicalSessionId ? { logicalSessionId: request.logicalSessionId } : {}),
        kind: "next_provider_prompt" as const,
        contentSha256: sha256(canonicalJson(reduced.contexts)),
        contentBytes: Buffer.byteLength(canonicalJson(reduced.contexts), "utf8"),
        content: reduced.contexts,
      });
  }
  if (coverage.contextDelivery === "continuation_prompt" && reduced.continuation) {
    deferredArtifacts.push({
      artifactId: `hookartifact_${sha256(canonicalJson({
        activationId,
        kind: "stop_continuation",
        continuationSha256: reduced.evidence.continuationSha256,
      }))}`,
      taskId: request.taskId,
      ...(request.turnId ? { turnId: request.turnId } : {}),
      ...(request.dispatchId ? { dispatchId: request.dispatchId } : {}),
      kind: "stop_continuation",
      contentSha256: reduced.evidence.continuationSha256!,
      contentBytes: reduced.evidence.continuationBytes!,
      content: reduced.continuation,
    });
  }
  settleHookActivation({
    activationId,
    status: reduced.needsOperator ? "needs_operator" : "settled",
    decision: reduced.evidence,
    privateDecision: reduced.privateDecision,
    deferredArtifacts,
  });
  return {
    activationId,
    allowed: reduced.allowed,
    needsOperator: reduced.needsOperator,
    permission: reduced.evidence.permission,
    contexts: reduced.contexts,
    effectiveInput: reduced.effectiveInput,
    ...(reduced.continuation ? { continuation: reduced.continuation } : {}),
    decision: reduced.evidence,
  };
}

export async function runLifecycleHooks(request: HookLifecycleRequest): Promise<HookLifecycleResult> {
  return await inHookScopeOrder(request, () => runLifecycleHooksInOrder(request));
}

export function hookDigestLooksValid(value: string): boolean {
  return SHA256_RE.test(value);
}
