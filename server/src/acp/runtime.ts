import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentCapabilities,
  InitializeResponse,
  NewSessionResponse,
  McpServer,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type {
  NodeEndStatus,
  HookCoveragePath,
  HookJsonValue,
  McpServerEntry,
  PermissionPolicy,
  RunResult,
  TaskTurnSteerTarget,
  TaskReferenceRecord,
  Usage,
  WsEvent,
} from "../types.js";
import { detectLimit } from "../providers/base.js";
import { BROWSER_DIR, ROOT_DIR } from "../config.js";
import {
  getAgentSession,
  getRun,
  getTaskControlView,
  getTaskTurn,
  getTaskRuntime,
  claimHookDeferredArtifacts,
  prepareEffect,
  saveAgentSession,
  settleHookDeferredArtifacts,
  transitionEffect,
} from "../store.js";
import { canonicalJson, sha256, type EffectRecoveryClass } from "../runtimeJournal.js";
import { approvalBroker } from "./approvals.js";
import { AcpClientResources, isReadOnlyTerminalRequest } from "./clientResources.js";
import { getAcpAdapterProfile, type AcpBackendId } from "./profiles.js";
import { buildAcpReferenceBlocks } from "../taskReferences.js";
import {
  BUILTIN_BROWSER_MCP_NAME,
  McpContractError,
  mcpConfigurationDigest,
  resolveMcpConfiguration,
} from "../mcpRegistry.js";
import { runLifecycleHooks } from "../hookRuntime.js";

interface TurnDispatch {
  runId: string;
  logicalSessionId: string;
  turnId: string;
  nodeId: string;
  generation: number;
  attemptId: string;
  policy: PermissionPolicy;
  signal: AbortSignal;
  emit: (event: WsEvent) => void;
  text: string;
  toolCalls: AcpToolCallLifecycle;
  coalescer: AcpChunkCoalescer;
  hookObservations: Promise<void>[];
  providerPromptOrdinal: number;
}

interface LiveAcpSession {
  key: string;
  runId: string;
  nodeId: string;
  backend: AcpBackendId;
  cwd: string;
  browserMode: "off" | "headless" | "headed";
  hasManagedMcp: boolean;
  mcpCatalogDigest: string;
  mcpConfigurationDigest: string;
  process: ChildProcessWithoutNullStreams;
  connection: acp.ClientConnection;
  initialize: InitializeResponse;
  sessionId: string;
  modes?: SessionModeState | null;
  configOptions: SessionConfigOption[];
  createdAt: number;
  resumed: boolean;
  stderrTail: string;
  steeringContract: "claude_prompt_required_v1" | "unsupported";
  steerInFlight?: string;
  hookSessionStarted?: boolean;
  lastHookTurnId?: string;
  dispatch?: TurnDispatch;
  idleTimer?: NodeJS.Timeout;
}

export interface AcpTurnOptions {
  key: string;
  runId: string;
  /** Exact host-owned control turn; provider lanes do not allocate turns. */
  turnId: string;
  nodeId: string;
  backend: AcpBackendId;
  cwd?: string;
  prompt: string;
  references?: TaskReferenceRecord[];
  model?: string;
  effort?: string;
  sessionMode?: string;
  permissionPolicy?: PermissionPolicy;
  browserMode?: "off" | "headless" | "headed";
  mcp?: { catalogDigest: string; entries: McpServerEntry[] };
  signal: AbortSignal;
  emit: (event: WsEvent) => void;
  /** Frozen, secret-safe reusable-profile delivery evidence. The runtime adds
   * the exact live session/reconnect identity before the prompt request. */
  agentProfile?: Omit<
    Extract<WsEvent, { type: "agent-profile-bound" }>,
    "type" | "contextMode" | "session" | "phase" | "ts"
  >;
}

export interface AcpSteerTargetSnapshot extends TaskTurnSteerTarget {
  taskId: string;
  /** Private runtime identity; never returned by the public control resource. */
  sessionKey: string;
}

export interface AcpSteerPromptEvidence {
  promptSha256: string;
  promptBytes: number;
}

export class AcpSteerPreDispatchError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AcpSteerPreDispatchError";
  }
}

const MAX_LIVE_STEER_TARGETS = 32;

function steeringAdvertised(initialize: InitializeResponse): boolean {
  const meta = (initialize as InitializeResponse & { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return false;
  const steering = (meta as Record<string, unknown>).steering;
  return typeof steering === "object"
    && steering !== null
    && !Array.isArray(steering)
    && (steering as Record<string, unknown>).supported === true;
}

function promptEvidence(prompt: string): AcpSteerPromptEvidence {
  const bytes = Buffer.from(prompt, "utf8");
  return { promptSha256: sha256(bytes), promptBytes: bytes.byteLength };
}

class McpAdapterAdmissionError extends McpContractError {
  constructor(
    code: string,
    message: string,
    readonly adapterCapabilities: AgentCapabilities | undefined,
  ) {
    super(code, message);
  }
}

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (child.pid === undefined || child.killed) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    if (child.pid === undefined) return;
    if (!processGroupAlive(child.pid)) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, 3000);
  timer.unref();
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForProcessTreeExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  const deadline = Date.now() + Math.max(100, timeoutMs);
  while (Date.now() < deadline) {
    if ((child.exitCode !== null || child.signalCode !== null) && !processGroupAlive(pid)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  if (processGroupAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  const forcedDeadline = Date.now() + 1_000;
  while (Date.now() < forcedDeadline && processGroupAlive(pid)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

const require = createRequire(import.meta.url);

function playwrightMcpEntry(): string {
  const packageJson = require.resolve("@playwright/mcp/package.json");
  return path.join(path.dirname(packageJson), "cli.js");
}

function browserMcpServers(
  key: string,
  mode: "off" | "headless" | "headed",
): McpServer[] {
  if (mode === "off") return [];
  const digest = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  const outputDir = path.join(BROWSER_DIR, digest);
  fs.mkdirSync(outputDir, { recursive: true });
  const executable = process.env.SPAGHEDAG_BROWSER_EXECUTABLE?.trim() ||
    ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) =>
      fs.existsSync(p),
    );
  return [
    {
      name: BUILTIN_BROWSER_MCP_NAME,
      command: process.execPath,
      args: [
        playwrightMcpEntry(),
        "--isolated",
        "--output-dir",
        outputDir,
        ...(mode === "headless" ? ["--headless"] : []),
        ...(executable ? ["--executable-path", executable] : []),
      ],
      env: [],
    },
  ];
}

function browserMcpIdentity(
  key: string,
  mode: "off" | "headless" | "headed",
): unknown {
  if (mode === "off") return null;
  const executable = process.env.SPAGHEDAG_BROWSER_EXECUTABLE?.trim()
    || ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((candidate) =>
      fs.existsSync(candidate));
  const packageJson = require("@playwright/mcp/package.json") as { version?: unknown };
  return {
    name: BUILTIN_BROWSER_MCP_NAME,
    command: process.execPath,
    entry: playwrightMcpEntry(),
    packageVersion: typeof packageJson.version === "string" ? packageJson.version : "unknown",
    key,
    mode,
    executable: executable ?? null,
  };
}

const EMPTY_MCP_CATALOG_DIGEST = sha256(canonicalJson({ mcp: "legacy-empty" }));

function mcpIdentity(
  options: AcpTurnOptions,
  browserMode: "off" | "headless" | "headed",
): {
  catalogDigest: string;
  configurationDigest: string;
  entries: McpServerEntry[];
  servers: Array<{ serverId: string; name: string; transport: "stdio" | "http" | "sse" }>;
  missingEnvironmentVariables: string[];
} {
  const entries = options.mcp?.entries ?? [];
  const servers = entries.map((entry) => ({
    serverId: entry.serverId,
    name: entry.name,
    transport: entry.transport.type,
  }));
  if (browserMode !== "off") {
    servers.push({ serverId: "builtin:playwright", name: BUILTIN_BROWSER_MCP_NAME, transport: "stdio" });
  }
  const missingEnvironmentVariables = [...new Set(entries.flatMap((entry) => {
    const bindings = entry.transport.type === "stdio" ? entry.transport.env : entry.transport.headers;
    return bindings
      .filter((binding) => binding.required && !process.env[binding.source.variable])
      .map((binding) => binding.source.variable);
  }))].sort();
  return {
    catalogDigest: options.mcp?.catalogDigest ?? EMPTY_MCP_CATALOG_DIGEST,
    configurationDigest: sha256(canonicalJson({
      managed: mcpConfigurationDigest(entries),
      browser: browserMcpIdentity(options.key, browserMode),
    })),
    entries,
    servers,
    missingEnvironmentVariables,
  };
}

export function adapterSupportsClientMcp(backend: AcpBackendId): boolean {
  const support = mcpAdapterSupport(backend);
  return support.stdio || support.http || support.sse;
}

function mcpAdapterSupport(backend: AcpBackendId, capabilities?: AgentCapabilities): {
  stdio: boolean;
  http: boolean;
  sse: boolean;
} {
  // Kimi Code's current ACP v2 path accepts HTTP/SSE-shaped session input but
  // does not materialize client-supplied MCP servers into the model runtime;
  // its stdio converter rejects the ACP stdio union outright. Report the
  // effective SpagheDAG adapter capability, not the misleading shape-only
  // capability advertisement.
  if (backend === "kimi") return { stdio: false, http: false, sse: false };
  return {
    stdio: true,
    http: capabilities?.mcpCapabilities?.http === true,
    sse: capabilities?.mcpCapabilities?.sse === true,
  };
}

function emitMcpConfiguration(
  options: AcpTurnOptions,
  identity: ReturnType<typeof mcpIdentity>,
  phase: "prepared" | "adapter-accepted" | "failed",
  capabilities: AgentCapabilities | undefined,
  reason: string,
  resumed?: boolean,
): void {
  options.emit({
    type: "mcp-session-configuration",
    phase,
    nodeId: options.nodeId,
    provider: options.backend,
    sessionKey: options.key,
    catalogDigest: identity.catalogDigest,
    configurationDigest: identity.configurationDigest,
    serverIds: identity.servers.map((server) => server.serverId),
    servers: identity.servers,
    credentialState: identity.missingEnvironmentVariables.length > 0 ? "missing" : "available",
    missingEnvironmentVariables: identity.missingEnvironmentVariables,
    adapterSupport: mcpAdapterSupport(options.backend, capabilities),
    healthClaim: "configuration-only",
    ...(resumed !== undefined ? { resumed } : {}),
    reason,
    ts: Date.now(),
  });
}

function sessionRequestMetadata(backend: AcpBackendId): Record<string, unknown> | undefined {
  if (backend !== "claude") return undefined;
  return {
    claudeCode: {
      options: {
        // The Claude Agent SDK otherwise permits filesystem settings to load
        // CLAUDE.md, plugins, Skills, hooks, and MCP outside the task snapshot.
        // An explicit empty source list preserves client-provided session MCP
        // while excluding those ambient sources.
        settingSources: [],
      },
    },
  };
}

function contentText(update: SessionUpdate): string | undefined {
  if (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    update.content.type === "text"
  ) {
    return update.content.text;
  }
  return undefined;
}

/**
 * Coalescing bounds for adjacent text/thought fragments. Real adapters (GLM
 * especially) stream one-character chunks; forwarding each one as a durable
 * event amplified a single turn into thousands of stored events. The character
 * bound keeps individual events small, the latency bound keeps live output
 * progressive, and both are finite so the pending buffer can never grow
 * without limit.
 */
const DEFAULT_COALESCE_MAX_CHARS = 4096;
const DEFAULT_COALESCE_MAX_MS = 40;

export interface AcpChunkCoalescerOptions {
  maxChars?: number;
  maxMs?: number;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

function positiveSafeInteger(value: number, name: string, minimum = 1): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
  }
  return value;
}

function boundedSliceEnd(text: string, start: number, maxCodeUnits: number): number {
  let end = Math.min(text.length, start + maxCodeUnits);
  if (
    end < text.length
    && end > start
    && text.charCodeAt(end - 1) >= 0xd800
    && text.charCodeAt(end - 1) <= 0xdbff
    && text.charCodeAt(end) >= 0xdc00
    && text.charCodeAt(end) <= 0xdfff
  ) {
    end -= 1;
  }
  return end;
}

/**
 * Turn-local buffer that merges adjacent agent_message_chunk and
 * agent_thought_chunk text fragments into larger durable events without
 * changing the public event wire. Concatenated content and segment order are
 * preserved exactly; pending content is flushed before any semantic event
 * (tool, plan, usage, unknown) and before the turn is detached, so no flush
 * can ever emit after detach.
 */
export class AcpChunkCoalescer {
  private readonly maxChars: number;
  private readonly maxMs: number;
  private readonly schedule: (callback: () => void, ms: number) => unknown;
  private readonly cancelTimer: (handle: unknown) => void;
  private segments: Array<{ kind: "text" | "thought"; text: string }> = [];
  private pendingChars = 0;
  private timer: unknown;
  private timerGeneration = 0;
  private closed = false;

  constructor(
    private readonly nodeId: string,
    private readonly emit: (event: WsEvent) => void,
    options: AcpChunkCoalescerOptions = {},
  ) {
    this.maxChars = positiveSafeInteger(
      options.maxChars ?? DEFAULT_COALESCE_MAX_CHARS,
      "ACP coalescer maxChars",
      2,
    );
    this.maxMs = positiveSafeInteger(
      options.maxMs ?? DEFAULT_COALESCE_MAX_MS,
      "ACP coalescer maxMs",
    );
    this.schedule = options.schedule ?? ((callback, ms) => setTimeout(callback, ms));
    this.cancelTimer = options.cancel ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  pushText(text: string): void {
    this.push("text", text);
  }

  pushThought(text: string): void {
    this.push("thought", text);
  }

  private push(kind: "text" | "thought", text: string): void {
    if (this.closed || text.length === 0) return;
    let offset = 0;
    while (offset < text.length) {
      const remaining = this.maxChars - this.pendingChars;
      let end = boundedSliceEnd(text, offset, remaining);
      // Avoid splitting a surrogate pair when only one code unit remains in
      // the aggregate buffer. Flush what is already pending and retry with a
      // fresh, fully bounded buffer.
      if (end === offset) {
        this.flushPending();
        continue;
      }
      const piece = text.slice(offset, end);
      const last = this.segments[this.segments.length - 1];
      if (last && last.kind === kind) last.text += piece;
      else this.segments.push({ kind, text: piece });
      this.pendingChars += piece.length;
      offset = end;
      if (this.pendingChars === this.maxChars) this.flushPending();
    }
    if (this.pendingChars > 0) this.armTimer();
  }

  /** Emit every pending segment in arrival order. Safe to call when empty. */
  flushPending(): void {
    this.clearTimer();
    if (this.closed || this.segments.length === 0) return;
    const segments = this.segments;
    this.segments = [];
    this.pendingChars = 0;
    for (const segment of segments) {
      if (segment.kind === "text") {
        this.emit({ type: "text", nodeId: this.nodeId, delta: segment.text });
      } else {
        this.emit({ type: "agent-thought", nodeId: this.nodeId, content: segment.text });
      }
    }
  }

  /** Detach: stop the latency timer and drop leftovers without emitting. */
  clear(): void {
    this.closed = true;
    this.clearTimer();
    this.segments = [];
    this.pendingChars = 0;
  }

  private armTimer(): void {
    if (this.timer !== undefined) return;
    const generation = ++this.timerGeneration;
    const handle = this.schedule(() => {
      if (this.closed || generation !== this.timerGeneration) return;
      this.timer = undefined;
      this.flushPending();
    }, this.maxMs);
    (handle as { unref?: () => void } | null)?.unref?.();
    this.timer = handle;
  }

  private clearTimer(): void {
    const timer = this.timer;
    this.timer = undefined;
    this.timerGeneration += 1;
    if (timer !== undefined) this.cancelTimer(timer);
  }
}

type UnresolvedToolCallStatus = "pending" | "in_progress" | "missing" | "other";

export interface AcpAdapterProtocolErrorDetails {
  classification: "adapter_protocol";
  unresolvedCount: number;
  identityDigest: string;
  statuses: Record<UnresolvedToolCallStatus, number>;
}

/**
 * A provider adapter returned from a prompt request without completing the
 * ACP lifecycle it had already announced. Details intentionally contain only
 * counts and a one-way digest of tool-call identities: titles, inputs,
 * outputs, paths, and identifiers are never copied into the public error.
 */
export class AcpAdapterProtocolError extends Error {
  override readonly name = "AcpAdapterProtocolError";
  readonly code = "acp_tool_calls_unresolved";

  constructor(readonly details: AcpAdapterProtocolErrorDetails) {
    super(
      "ACP adapter ended the turn before every reported tool call reached completed or failed "
      + `(unresolved=${details.unresolvedCount}, identityDigest=${details.identityDigest})`,
    );
  }
}

function unresolvedStatus(status: string | undefined): UnresolvedToolCallStatus {
  if (status === "pending" || status === "in_progress") return status;
  if (status === undefined) return "missing";
  return "other";
}

/** Turn-local ACP tool-call patch reducer keyed only by the protocol identity. */
export class AcpToolCallLifecycle {
  private readonly records = new Map<string, {
    status?: string;
    rawInput?: unknown;
    rawOutput?: unknown;
    content: unknown[];
    terminalObserved: boolean;
  }>();

  observe(update: SessionUpdate): void {
    const patch = update as unknown as Record<string, unknown>;
    if (update.sessionUpdate === "tool_call") {
      this.records.set(update.toolCallId, {
        ...(typeof update.status === "string" ? { status: update.status } : {}),
        ...(patch.rawInput !== undefined ? { rawInput: patch.rawInput } : {}),
        ...(patch.rawOutput !== undefined ? { rawOutput: patch.rawOutput } : {}),
        content: patch.content === undefined ? [] : [patch.content],
        terminalObserved: false,
      });
      return;
    }
    if (update.sessionUpdate !== "tool_call_update") return;
    const record = this.records.get(update.toolCallId) ?? { content: [], terminalObserved: false };
    // ToolCallUpdate has patch semantics: an omitted/null status preserves the
    // last exact status while content/raw-output fragments arrive separately.
    if (typeof update.status === "string") record.status = update.status;
    if (patch.rawInput !== undefined) record.rawInput = patch.rawInput;
    if (patch.rawOutput !== undefined) record.rawOutput = patch.rawOutput;
    if (patch.content !== undefined) record.content.push(patch.content);
    this.records.set(update.toolCallId, record);
  }

  takeTerminalObservations(): Array<{
    toolCallId: string;
    status: "completed" | "failed";
    input: unknown;
    output: unknown;
  }> {
    const observations: Array<{
      toolCallId: string;
      status: "completed" | "failed";
      input: unknown;
      output: unknown;
    }> = [];
    for (const [toolCallId, record] of [...this.records.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      if (record.terminalObserved || (record.status !== "completed" && record.status !== "failed")) continue;
      record.terminalObserved = true;
      observations.push({
        toolCallId,
        status: record.status,
        input: record.rawInput ?? null,
        output: record.rawOutput ?? (record.content.length === 1 ? record.content[0] : record.content),
      });
    }
    return observations;
  }

  terminalError(): AcpAdapterProtocolError | undefined {
    const unresolved = [...this.records.entries()]
      .filter(([, record]) => record.status !== "completed" && record.status !== "failed")
      .map(([toolCallId, record]) => [toolCallId, record.status] as const)
      .sort(([left], [right]) => left.localeCompare(right));
    if (unresolved.length === 0) return undefined;
    const statuses: AcpAdapterProtocolErrorDetails["statuses"] = {
      pending: 0,
      in_progress: 0,
      missing: 0,
      other: 0,
    };
    for (const [, status] of unresolved) statuses[unresolvedStatus(status)] += 1;
    return new AcpAdapterProtocolError({
      classification: "adapter_protocol",
      unresolvedCount: unresolved.length,
      identityDigest: sha256(canonicalJson(unresolved)),
      statuses,
    });
  }
}

function emitSessionUpdate(live: LiveAcpSession, notification: SessionNotification): void {
  const dispatch = live.dispatch;
  if (!dispatch || notification.sessionId !== live.sessionId) return;
  const update = notification.update;
  const text = contentText(update);
  dispatch.toolCalls.observe(update);

  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (text) {
        dispatch.text += text;
        dispatch.coalescer.pushText(text);
      } else {
        dispatch.coalescer.flushPending();
        dispatch.emit({
          type: "agent-event",
          nodeId: dispatch.nodeId,
          sessionId: live.sessionId,
          eventType: update.sessionUpdate,
          payload: update,
        });
      }
      break;
    case "agent_thought_chunk":
      if (text === "") {
        // Preserve the pre-coalescing wire projection for an explicit empty
        // thought chunk; it is a real ordered update, not missing content.
        dispatch.coalescer.flushPending();
        dispatch.emit({ type: "agent-thought", nodeId: dispatch.nodeId, content: text });
      } else if (text !== undefined) {
        dispatch.coalescer.pushThought(text);
      } else {
        dispatch.coalescer.flushPending();
        dispatch.emit({
          type: "agent-thought",
          nodeId: dispatch.nodeId,
          content: update.content,
        });
      }
      break;
    case "tool_call":
      dispatch.coalescer.flushPending();
      dispatch.emit({
        type: "tool-call",
        nodeId: dispatch.nodeId,
        sessionId: live.sessionId,
        toolCall: update,
      });
      break;
    case "tool_call_update":
      dispatch.coalescer.flushPending();
      dispatch.emit({
        type: "tool-call-update",
        nodeId: dispatch.nodeId,
        sessionId: live.sessionId,
        update,
      });
      if (update.status === "completed" || update.status === "failed") {
        // Hook observation is deliberately deferred until the prompt response
        // and all preceding patch notifications have drained. Terminal status
        // may repeat and content/rawOutput may arrive in later status-omitted
        // patches; AcpToolCallLifecycle emits one accumulated record.
      }
      break;
    case "plan":
    case "plan_update":
    case "plan_removed":
      dispatch.coalescer.flushPending();
      dispatch.emit({
        type: "agent-plan",
        nodeId: dispatch.nodeId,
        sessionId: live.sessionId,
        plan: update,
      });
      break;
    case "usage_update":
      dispatch.coalescer.flushPending();
      dispatch.emit({
        type: "usage-update",
        nodeId: dispatch.nodeId,
        sessionId: live.sessionId,
        used: update.used,
        size: update.size,
        ...(update.cost ? { cost: update.cost } : {}),
      });
      break;
    default:
      dispatch.coalescer.flushPending();
      dispatch.emit({
        type: "agent-event",
        nodeId: dispatch.nodeId,
        sessionId: live.sessionId,
        eventType: update.sessionUpdate,
        payload: update,
      });
  }
}

function flattenSelectValues(option: SessionConfigOption): string[] {
  if (option.type !== "select") return [];
  const values: string[] = [];
  for (const item of option.options) {
    if ("value" in item) values.push(item.value);
    else values.push(...item.options.map((child) => child.value));
  }
  return values;
}

function requestedConfigOption(
  options: SessionConfigOption[],
  category: "model" | "thought_level",
  requested: string | undefined,
): SessionConfigOption | undefined {
  if (!requested) return undefined;
  return options.find((option) => {
    if (option.type !== "select") return false;
    const matchesCategory =
      option.category === category ||
      option.id.toLowerCase() === category ||
      (category === "thought_level" && /effort|reason/i.test(option.id));
    return matchesCategory && flattenSelectValues(option).includes(requested);
  });
}

/**
 * ACP permission requests are escalation requests, not a guarantee that an
 * agent will ask before every operation already allowed by its current mode.
 * Pick a conservative advertised mode so SpagheDAG's policy has the same
 * meaning at the agent boundary as it does in the UI.
 */
export function policySessionMode(
  modes: SessionModeState | null | undefined,
  policy: PermissionPolicy,
): string | undefined {
  if (!modes) return undefined;
  const byNormalizedId = new Map(
    modes.availableModes.map((mode) => [mode.id.replace(/[-_]/g, "").toLowerCase(), mode.id]),
  );
  const available = new Set(byNormalizedId.keys());
  // Kimi advertises the distinctive default/auto/plan/yolo mode set. Its
  // `auto` mode approves safe reads while still escalating risky operations.
  // That is the closest native implementation of both `ask` and `deny`: the
  // host broker decides whether an escalation is presented or rejected.
  // Kimi `plan` emits intention-only tool calls and cannot inspect a workspace,
  // while `default` made even `find`/`ls` block indefinitely in real 0.37.2.
  const kimiStyleModes = available.has("auto") && available.has("plan") && available.has("yolo");
  if (policy === "auto") {
    // Only a native auto-equivalent mode honors `auto`. Everything else fails
    // closed to the ask mapping; the divergence is recorded as session
    // evidence via policySessionDowngrade.
    const nativeAuto = byNormalizedId.get("auto");
    if (nativeAuto) return nativeAuto;
    policy = "ask";
  }
  const preferred =
    policy === "allow"
      ? ["agent", "yolo", "default", modes.currentModeId]
      : policy === "deny"
        ? kimiStyleModes
          ? ["auto", "plan", "default"]
          : ["dontAsk", "read-only", "plan", "default"]
        : kimiStyleModes
          ? ["auto", "default", modes.currentModeId]
          : ["read-only", "default", modes.currentModeId];
  for (const candidate of preferred) {
    const found = byNormalizedId.get(candidate.replace(/[-_]/g, "").toLowerCase());
    if (found) return found;
  }
  return undefined;
}

/**
 * The fail-closed divergence record for policies an adapter cannot honor
 * natively. Today only `auto` can be downgraded, and only to `ask`.
 */
export function policySessionDowngrade(
  modes: SessionModeState | null | undefined,
  policy: PermissionPolicy,
): { requested: "auto"; applied: "ask" } | undefined {
  if (policy !== "auto" || !modes) return undefined;
  const nativeAuto = modes.availableModes.some((mode) => mode.id.replace(/[-_]/g, "").toLowerCase() === "auto");
  return nativeAuto ? undefined : { requested: "auto", applied: "ask" };
}

function stopStatus(reason: acp.StopReason): NodeEndStatus {
  if (reason === "end_turn") return "ok";
  if (reason === "max_tokens" || reason === "max_turn_requests") return "limit";
  return "error";
}

function frozenKimiSessionMode(
  options: AcpTurnOptions,
  modes: SessionModeState,
): string | undefined {
  const node = getRun(options.runId)?.graph.nodes.find((candidate) => candidate.id === options.nodeId);
  const configuredMode = node && typeof node.config.sessionMode === "string"
    ? node.config.sessionMode
    : undefined;
  const configuredPolicy = node && (
    node.config.permissionPolicy === "ask"
    || node.config.permissionPolicy === "allow"
    || node.config.permissionPolicy === "deny"
    || node.config.permissionPolicy === "auto"
  ) ? node.config.permissionPolicy : undefined;
  return configuredMode
    ?? (configuredPolicy ? policySessionMode(modes, configuredPolicy) : undefined);
}

function drainPrecedingSessionUpdates(): Promise<void> {
  // The ACP SDK reads wire messages in order but intentionally processes
  // notification handlers concurrently. A prompt response can therefore
  // resolve while handlers for earlier session/update messages are still in
  // the microtask queue. The response itself proves those earlier NDJSON
  // records were read; crossing one event-loop boundary lets their synchronous
  // reducers settle without waiting for any later/provider-post-response data.
  return new Promise((resolve) => setImmediate(resolve));
}

function hookTextEvidence(text: string): { sha256: string; bytes: number } {
  const bytes = Buffer.from(text, "utf8");
  return { sha256: sha256(bytes), bytes: bytes.byteLength };
}

function hookTurnContext(runId: string, turnId: string): { contextRevisionId?: string; goalId?: string } {
  const turn = getTaskTurn(turnId);
  if (!turn || turn.taskId !== runId) return {};
  return {
    ...(turn.contextRevisionId ? { contextRevisionId: turn.contextRevisionId } : {}),
    ...(turn.goalId ? { goalId: turn.goalId } : {}),
  };
}

function claimNextProviderPromptContexts(dispatch: TurnDispatch): {
  contexts: string[];
  artifactIds: string[];
} {
  const consumingDispatchId = `provider-prompt:${dispatch.attemptId}:${++dispatch.providerPromptOrdinal}`;
  const artifacts = claimHookDeferredArtifacts({
    taskId: dispatch.runId,
    kind: "next_provider_prompt",
    dispatchId: consumingDispatchId,
    logicalSessionId: dispatch.logicalSessionId,
  });
  const contexts: string[] = [];
  for (const artifact of artifacts) {
    if (!Array.isArray(artifact.content) || !artifact.content.every((item): item is string => typeof item === "string")) {
      throw new Error("hook_next_prompt_artifact_invalid");
    }
    const encoded = canonicalJson(artifact.content);
    if (sha256(encoded) !== artifact.contentSha256 || Buffer.byteLength(encoded, "utf8") !== artifact.contentBytes) {
      throw new Error("hook_next_prompt_artifact_digest_mismatch");
    }
    contexts.push(...artifact.content);
  }
  return { contexts, artifactIds: artifacts.map((artifact) => artifact.artifactId) };
}

function providerPromptText(contexts: string[], prompt: string): string {
  return contexts.length > 0 ? `${contexts.join("\n\n")}\n\n${prompt}` : prompt;
}

async function runSessionStartHook(live: LiveAcpSession, options: AcpTurnOptions): Promise<string[]> {
  const dispatch = live.dispatch;
  if (!dispatch || live.hookSessionStarted) return [];
  const result = await runLifecycleHooks({
    taskId: dispatch.runId,
    event: "SessionStart",
    path: "provider_session",
    subjectId: `session:${live.key}:${dispatch.generation}:start`,
    subject: {
      type: "session",
      logicalSessionId: live.key,
      sessionGeneration: dispatch.generation,
      phase: "start",
    },
    matchKey: live.backend,
    scopeKey: `turn:${dispatch.turnId}`,
    generation: dispatch.generation,
    originalInput: { backend: live.backend, resumed: live.resumed },
    turnId: dispatch.turnId,
    nodeId: dispatch.nodeId,
    logicalSessionId: live.key,
    sessionGeneration: dispatch.generation,
    dispatchId: dispatch.attemptId,
    provider: options.backend,
    ...(options.model ? { model: options.model } : {}),
    ...hookTurnContext(dispatch.runId, dispatch.turnId),
  });
  live.hookSessionStarted = true;
  live.lastHookTurnId = dispatch.turnId;
  if (result.needsOperator) throw new Error("hook_session_start_needs_operator");
  return result.contexts;
}

async function runSessionEndHook(live: LiveAcpSession, reason: string): Promise<void> {
  const turnId = live.dispatch?.turnId ?? live.lastHookTurnId;
  if (!turnId || !live.hookSessionStarted) return;
  const generation = live.dispatch?.generation ?? getTaskRuntime(live.runId)?.generation ?? 0;
  await runLifecycleHooks({
    taskId: live.runId,
    event: "SessionEnd",
    path: "provider_session",
    subjectId: `session:${live.key}:${generation}:end`,
    subject: {
      type: "session",
      logicalSessionId: live.key,
      sessionGeneration: generation,
      phase: "end",
      reason,
    },
    matchKey: live.backend,
    scopeKey: `turn:${turnId}`,
    generation,
    originalInput: { backend: live.backend, reason },
    turnId,
    nodeId: live.nodeId,
    logicalSessionId: live.key,
    sessionGeneration: generation,
    ...(live.dispatch ? { dispatchId: live.dispatch.attemptId } : {}),
    provider: live.backend,
    ...hookTurnContext(live.runId, turnId),
    observeOnly: true,
  });
}

async function runStopHook(
  live: LiveAcpSession,
  options: AcpTurnOptions,
  status: NodeEndStatus,
  text: string,
  continuationConsumed = false,
): Promise<ReturnType<typeof runLifecycleHooks> extends Promise<infer T> ? T : never> {
  const dispatch = live.dispatch;
  if (!dispatch) throw new Error("hook_stop_without_dispatch");
  const output = hookTextEvidence(text);
  return runLifecycleHooks({
    taskId: dispatch.runId,
    event: "Stop",
    path: "provider_stop",
    subjectId: `stop:${dispatch.attemptId}${continuationConsumed ? ":post-continuation" : ""}`,
    subject: {
      type: "stop",
      dispatchId: dispatch.attemptId,
      status,
      outputSha256: output.sha256,
      outputBytes: output.bytes,
      continuationConsumed,
    },
    matchKey: dispatch.nodeId,
    scopeKey: `turn:${dispatch.turnId}`,
    generation: dispatch.generation,
    originalInput: { status, output: text },
    turnId: dispatch.turnId,
    nodeId: dispatch.nodeId,
    logicalSessionId: live.key,
    sessionGeneration: dispatch.generation,
    dispatchId: dispatch.attemptId,
    provider: options.backend,
    ...(options.model ? { model: options.model } : {}),
    ...hookTurnContext(dispatch.runId, dispatch.turnId),
    ...(continuationConsumed ? { observeOnly: true } : {}),
  });
}

async function gateHookContinuation(
  live: LiveAcpSession,
  options: AcpTurnOptions,
  activationId: string,
  prompt: string,
): Promise<string | undefined> {
  const dispatch = live.dispatch;
  if (!dispatch) throw new Error("hook_continuation_without_dispatch");
  const evidence = hookTextEvidence(prompt);
  const associationId = `hook-continuation:${activationId}`;
  const result = await runLifecycleHooks({
    taskId: dispatch.runId,
    event: "UserPromptSubmit",
    path: "provider_prompt",
    subjectId: `prompt:${associationId}`,
    subject: {
      type: "prompt",
      associationId,
      source: "hook_continuation",
      prompt,
      promptSha256: evidence.sha256,
      promptBytes: evidence.bytes,
    },
    matchKey: "hook_continuation",
    scopeKey: `turn:${dispatch.turnId}`,
    generation: dispatch.generation,
    originalInput: prompt,
    turnId: dispatch.turnId,
    nodeId: dispatch.nodeId,
    logicalSessionId: live.key,
    sessionGeneration: dispatch.generation,
    dispatchId: dispatch.attemptId,
    provider: options.backend,
    ...(options.model ? { model: options.model } : {}),
    ...hookTurnContext(dispatch.runId, dispatch.turnId),
  });
  if (result.needsOperator) throw new Error("hook_continuation_prompt_needs_operator");
  if (!result.allowed) return undefined;
  return result.contexts.length > 0 ? `${result.contexts.join("\n\n")}\n\n${prompt}` : prompt;
}

function hookJson(value: unknown): HookJsonValue {
  return JSON.parse(canonicalJson(value)) as HookJsonValue;
}

function validateHostToolInput(
  operation: string,
  value: HookJsonValue,
  sessionId: string,
): HookJsonValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("hook_tool_input_invalid");
  }
  const record = value as Record<string, HookJsonValue>;
  const allowed = operation === "fs.readTextFile"
    ? new Set(["sessionId", "path", "line", "limit", "_meta"])
    : operation === "fs.writeTextFile"
      ? new Set(["sessionId", "path", "content", "_meta"])
      : operation === "terminal.create"
        ? new Set(["sessionId", "command", "args", "env", "cwd", "outputByteLimit", "_meta"])
        : new Set(["sessionId", "terminalId", "_meta"]);
  if (Object.keys(record).some((key) => !allowed.has(key)) || record.sessionId !== sessionId) {
    throw new Error("hook_tool_input_invalid");
  }
  const meta = record._meta;
  if (meta !== undefined && meta !== null && (typeof meta !== "object" || Array.isArray(meta))) {
    throw new Error("hook_tool_input_invalid");
  }
  const text = (key: string, required = true): string | undefined => {
    const candidate = record[key];
    if (candidate === undefined && !required) return undefined;
    if (typeof candidate !== "string" || (required && candidate.length === 0)) {
      throw new Error("hook_tool_input_invalid");
    }
    return candidate;
  };
  const nullablePositiveInteger = (key: string): void => {
    const candidate = record[key];
    if (candidate === undefined || candidate === null) return;
    if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 1) {
      throw new Error("hook_tool_input_invalid");
    }
  };
  if (operation === "fs.readTextFile") {
    text("path");
    nullablePositiveInteger("line");
    nullablePositiveInteger("limit");
  } else if (operation === "fs.writeTextFile") {
    text("path");
    if (typeof record.content !== "string") throw new Error("hook_tool_input_invalid");
  } else if (operation === "terminal.create") {
    text("command");
    if (record.cwd !== undefined && record.cwd !== null && typeof record.cwd !== "string") {
      throw new Error("hook_tool_input_invalid");
    }
    if (record.args !== undefined && (!Array.isArray(record.args)
      || record.args.some((item) => typeof item !== "string"))) {
      throw new Error("hook_tool_input_invalid");
    }
    if (record.env !== undefined && (!Array.isArray(record.env) || record.env.some((item) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return true;
      const env = item as Record<string, HookJsonValue>;
      return Object.keys(env).some((key) => !["name", "value", "_meta"].includes(key))
        || typeof env.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env.name)
        || typeof env.value !== "string";
    }))) throw new Error("hook_tool_input_invalid");
    nullablePositiveInteger("outputByteLimit");
  } else {
    text("terminalId");
  }
  return value;
}

function exactHookRequestId(live: LiveAcpSession, requestId: unknown, operation: string): string {
  if (typeof requestId === "string" || typeof requestId === "number") {
    return `${live.sessionId}:${String(requestId)}`;
  }
  const plan = getRun(live.runId)?.plugins?.hooks;
  const requiresIdentity = plan?.entries.some((entry) => entry.support === "ready"
    && (entry.event === "PreToolUse" || entry.event === "PostToolUse"
      || entry.event === "PostToolUseFailure" || entry.event === "PermissionRequest"));
  if (requiresIdentity) throw new Error(`hook_request_identity_missing:${operation}`);
  return `${live.sessionId}:unhooked:${operation}`;
}

async function runToolLifecycleHook(input: {
  live: LiveAcpSession;
  event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
  path: HookCoveragePath;
  callId: string;
  operation: string;
  value: HookJsonValue;
  outcome?: "succeeded" | "failed" | "unknown";
  output?: HookJsonValue;
}) {
  const dispatch = input.live.dispatch;
  if (!dispatch) throw new Error("hook_tool_without_dispatch");
  const inputBytes = Buffer.from(canonicalJson(input.value), "utf8");
  const outputBytes = input.output === undefined
    ? undefined
    : Buffer.from(canonicalJson(input.output), "utf8");
  const result = await runLifecycleHooks({
    taskId: dispatch.runId,
    event: input.event,
    path: input.path,
    subjectId: `tool:${input.callId}:${input.event}`,
    subject: {
      type: "tool",
      callId: input.callId,
      operation: input.operation,
      matchKey: input.operation,
      input: input.value,
      inputSha256: sha256(inputBytes),
      inputBytes: inputBytes.byteLength,
      ...(input.outcome ? { outcome: input.outcome } : {}),
      ...(outputBytes ? { outputSha256: sha256(outputBytes), outputBytes: outputBytes.byteLength } : {}),
    },
    matchKey: input.operation,
    scopeKey: `turn:${dispatch.turnId}`,
    generation: dispatch.generation,
    originalInput: input.event === "PreToolUse" ? input.value : input.output ?? null,
    turnId: dispatch.turnId,
    nodeId: dispatch.nodeId,
    logicalSessionId: input.live.key,
    sessionGeneration: dispatch.generation,
    dispatchId: dispatch.attemptId,
    provider: input.live.backend,
    ...hookTurnContext(dispatch.runId, dispatch.turnId),
  });
  if (result.needsOperator) throw new Error("hook_tool_needs_operator");
  if (!result.allowed) throw new Error("hook_tool_denied");
  return result;
}

async function flushProviderToolHookObservations(live: LiveAcpSession): Promise<void> {
  const dispatch = live.dispatch;
  if (!dispatch) return;
  for (const observation of dispatch.toolCalls.takeTerminalObservations()) {
    dispatch.hookObservations.push(runToolLifecycleHook({
      live,
      event: observation.status === "completed" ? "PostToolUse" : "PostToolUseFailure",
      path: "provider_native_tool",
      callId: `${live.sessionId}:${observation.toolCallId}`,
      operation: "provider.tool",
      value: hookJson(observation.input),
      outcome: observation.status === "completed" ? "succeeded" : "failed",
      output: hookJson(observation.output),
    }).then(() => undefined, () => undefined));
  }
  const pending = dispatch.hookObservations.splice(0);
  if (pending.length > 0) await Promise.all(pending);
}

async function runPermissionHook(input: {
  live: LiveAcpSession;
  path: "provider_permission_request" | "host_permission_request";
  requestId: string;
  operation: string;
  value: HookJsonValue;
  optionKinds: string[];
}) {
  const dispatch = input.live.dispatch;
  if (!dispatch) throw new Error("hook_permission_without_dispatch");
  const bytes = Buffer.from(canonicalJson(input.value), "utf8");
  const result = await runLifecycleHooks({
    taskId: dispatch.runId,
    event: "PermissionRequest",
    path: input.path,
    subjectId: `permission:${input.requestId}:${input.path}`,
    subject: {
      type: "permission",
      requestId: input.requestId,
      origin: input.path === "provider_permission_request" ? "provider" : "host",
      operation: input.operation,
      matchKey: input.operation,
      inputSha256: sha256(bytes),
      inputBytes: bytes.byteLength,
      optionKinds: [...input.optionKinds].sort(),
    },
    matchKey: input.operation,
    scopeKey: `turn:${dispatch.turnId}`,
    generation: dispatch.generation,
    originalInput: input.value,
    turnId: dispatch.turnId,
    nodeId: dispatch.nodeId,
    logicalSessionId: input.live.key,
    sessionGeneration: dispatch.generation,
    dispatchId: dispatch.attemptId,
    provider: input.live.backend,
    ...hookTurnContext(dispatch.runId, dispatch.turnId),
  });
  if (result.needsOperator) throw new Error("hook_permission_needs_operator");
  return result;
}

export class AcpRuntimeManager {
  private readonly sessions = new Map<string, LiveAcpSession>();
  private readonly clientResources = new AcpClientResources();
  private readonly idleMs = Number(process.env.SPAGHEDAG_ACP_IDLE_MS ?? 30 * 60 * 1000);

  constructor(
    private readonly coalescerOptions: AcpChunkCoalescerOptions = {},
    /** Test-only fixture seam; production always trusts the pinned profile contract. */
    private readonly steeringContractOverrideForTests?: (
      profile: ReturnType<typeof getAcpAdapterProfile>,
    ) => LiveAcpSession["steeringContract"],
  ) {}

  private async withHostTool<T>(
    live: LiveAcpSession,
    input: {
      requestId: unknown;
      path: HookCoveragePath;
      operation: string;
      value: HookJsonValue;
    },
    action: (effectiveInput: HookJsonValue, callId: string) => T | Promise<T>,
  ): Promise<T> {
    const callId = exactHookRequestId(live, input.requestId, input.operation);
    const pre = await runToolLifecycleHook({
      live,
      event: "PreToolUse",
      path: input.path,
      callId,
      operation: input.operation,
      value: input.value,
    });
    const effectiveInput = validateHostToolInput(input.operation, pre.effectiveInput, live.sessionId);
    let result: T;
    try {
      result = await action(effectiveInput, callId);
    } catch (error) {
      try {
        await runToolLifecycleHook({
          live,
          event: "PostToolUseFailure",
          path: input.path,
          callId,
          operation: input.operation,
          value: effectiveInput,
          outcome: "failed",
          output: { category: "host_operation_failed" },
        });
      } catch {
        // Preserve the original host operation failure.
      }
      throw error;
    }
    try {
      await runToolLifecycleHook({
        live,
        event: "PostToolUse",
        path: input.path,
        callId,
        operation: input.operation,
        value: effectiveInput,
        outcome: "succeeded",
        output: hookJson(result ?? null),
      });
    } catch (error) {
      // The host operation has already completed. A required post-effect
      // block stops provider progress but is never relabelled tool failure.
      if (getTaskControlView(live.runId)?.hookBlock) {
        throw new Error("required_post_tool_hook_needs_operator");
      }
      // Advisory post-effect failure is evidence-only and fail-open.
      void error;
    }
    return result;
  }

  private async authorizeHostAction(
    live: LiveAcpSession,
    action: { callId: string; title: string; kind: "edit" | "execute"; rawInput: Record<string, unknown> },
  ): Promise<void> {
    const dispatch = live.dispatch;
    if (!dispatch) throw new Error("ACP client action requested outside an active turn");
    const allowOnce = `host-allow:${crypto.randomUUID()}`;
    const rejectOnce = `host-reject:${crypto.randomUUID()}`;
    const options = [
      { optionId: allowOnce, name: "Allow once", kind: "allow_once" as const },
      { optionId: rejectOnce, name: "Deny", kind: "reject_once" as const },
    ];
    const hook = await runPermissionHook({
      live,
      path: "host_permission_request",
      requestId: action.callId,
      operation: action.kind,
      value: hookJson(action.rawInput),
      optionKinds: options.map((option) => option.kind),
    });
    if (hook.permission === "deny" || !hook.allowed) {
      throw new Error(`Permission denied by hook: ${action.title}`);
    }
    const response = await approvalBroker.request({
      runId: dispatch.runId,
      nodeId: dispatch.nodeId,
      policy: hook.permission === "allow" && (dispatch.policy === "ask" || dispatch.policy === "allow")
        ? "allow"
        : dispatch.policy,
      params: {
        sessionId: live.sessionId,
        toolCall: {
          toolCallId: action.callId,
          title: action.title,
          kind: action.kind,
          status: "pending",
          rawInput: action.rawInput,
        },
        options,
      },
      signal: dispatch.signal,
      emit: dispatch.emit,
    });
    if (response.outcome.outcome !== "selected" || response.outcome.optionId !== allowOnce) {
      throw new Error(`Permission denied: ${action.title}`);
    }
  }

  private async executeJournaledEffect<T>(
    live: LiveAcpSession,
    opts: {
      sourceCallId: string;
      operation: string;
      recoveryClass: EffectRecoveryClass;
      intent: unknown;
      redactedIntent: unknown;
      evidence?: unknown;
    },
    action: () => T | Promise<T>,
  ): Promise<T> {
    const dispatch = live.dispatch;
    if (!dispatch) throw new Error("ACP client effect requested outside an active turn");
    const prepared = prepareEffect({
      taskId: dispatch.runId,
      generation: dispatch.generation,
      attemptId: dispatch.attemptId,
      sourceKind: "acp-client",
      sourceCallId: opts.sourceCallId,
      operation: opts.operation,
      recoveryClass: opts.recoveryClass,
      intent: opts.intent,
      redactedIntent: opts.redactedIntent,
      ...(opts.evidence !== undefined ? { evidence: opts.evidence } : {}),
    });
    if (!prepared.created) {
      if (prepared.record.state === "succeeded") return prepared.record.result as T;
      if (prepared.record.state !== "prepared") {
        throw new Error(
          `Effect ${prepared.record.effectId} is ${prepared.record.state}; operator reconciliation is required`,
        );
      }
    }
    transitionEffect(prepared.record.effectId, "in_flight", {
      reason: "external dispatch started",
      evidence: opts.evidence,
    });
    let result: T;
    try {
      result = await action();
    } catch (error) {
      // Once a mutating/probeable/opaque effect has crossed the dispatch
      // boundary, an exception is not proof that nothing happened. A file
      // write may be partial and a child process may already exist. Keep that
      // outcome operator-visible instead of recording a false safe failure.
      const failureState = opts.recoveryClass === "replayable" ? "failed" : "uncertain";
      transitionEffect(prepared.record.effectId, failureState, {
        reason: failureState === "failed"
          ? "replayable dispatch failed"
          : "external dispatch outcome is uncertain",
        evidence: { message: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
    // If this settlement commit fails, leave the effect in_flight. Startup
    // classifies it uncertain; marking it failed could duplicate a mutation
    // that actually reached the filesystem or child process.
    transitionEffect(prepared.record.effectId, "succeeded", {
      reason: "external dispatch returned",
      result,
      evidence: opts.evidence,
    });
    return result;
  }

  async runTurn(options: AcpTurnOptions): Promise<RunResult> {
    let live: LiveAcpSession | undefined;
    let detachedText = "";
    const identity = mcpIdentity(options, options.browserMode ?? "off");
    try {
      const continuingLiveSession = this.sessions.has(options.key);
      live = await this.getOrCreate(options);
      if (live.dispatch) throw new Error(`ACP session ${options.key} already has an active turn`);
      if (identity.servers.length > 0) {
        emitMcpConfiguration(
          options,
          identity,
          "adapter-accepted",
          live.initialize.agentCapabilities,
          "The exact task-frozen configuration is bound to this ACP session; individual MCP connectivity is not inferred.",
          live.resumed,
        );
      }
      if (live.idleTimer) {
        clearTimeout(live.idleTimer);
        live.idleTimer = undefined;
      }

      await this.applySessionOptions(live, options);
      const taskRuntime = getTaskRuntime(options.runId);
      if (!taskRuntime) throw new Error(`Task ${options.runId} has no durable runtime generation`);
      live.dispatch = {
        runId: options.runId,
        logicalSessionId: live.key,
        turnId: options.turnId,
        nodeId: options.nodeId,
        generation: taskRuntime.generation,
        attemptId: crypto.randomUUID(),
        policy: options.permissionPolicy ?? "ask",
        signal: options.signal,
        emit: options.emit,
        text: "",
        toolCalls: new AcpToolCallLifecycle(),
        coalescer: new AcpChunkCoalescer(options.nodeId, options.emit, this.coalescerOptions),
        hookObservations: [],
        providerPromptOrdinal: 0,
      };
      live.lastHookTurnId = options.turnId;
      this.persist(live, "running");
      if (options.agentProfile) {
        options.emit({
          type: "agent-profile-bound",
          ...options.agentProfile,
          contextMode: continuingLiveSession
            ? "continued"
            : live.resumed ? "natively_resumed" : "fresh",
          session: {
            kind: "acp",
            logicalSessionId: live.key,
            nativeSessionId: live.sessionId,
            generation: live.dispatch.generation,
          },
          phase: "prepared",
          ts: Date.now(),
        });
      }
      const sessionContexts = await runSessionStartHook(live, options);
      const deferredInitial = claimNextProviderPromptContexts(live.dispatch);
      const initialPrompt = providerPromptText([...deferredInitial.contexts, ...sessionContexts], options.prompt);

      const preparedReferences = buildAcpReferenceBlocks(
        options.references ?? [],
        live.initialize.agentCapabilities?.promptCapabilities,
      );
      const preparedAt = Date.now();
      for (const plan of preparedReferences.plans) {
        options.emit({
          type: "reference-delivery",
          nodeId: options.nodeId,
          referenceId: plan.referenceId,
          referenceType: plan.referenceType,
          ...(plan.label ? { label: plan.label } : {}),
          provider: options.backend,
          model: options.model ?? "default",
          phase: "prepared",
          mode: plan.mode,
          reason: plan.reason,
          truncated: plan.truncated,
          ts: preparedAt,
        });
      }

      const cancel = (): void => {
        void live?.connection.agent.notify(acp.methods.agent.session.cancel, {
          sessionId: live.sessionId,
        });
        approvalBroker.cancelRun(options.runId);
      };
      options.signal.addEventListener("abort", cancel, { once: true });
      try {
        let response;
        try {
          response = await live.connection.agent.request(
            acp.methods.agent.session.prompt,
            {
              sessionId: live.sessionId,
              prompt: [{ type: "text", text: initialPrompt }, ...preparedReferences.blocks],
            },
            { cancellationSignal: options.signal },
          );
        } finally {
          // Claim is the conservative provider-dispatch boundary. After this
          // point a crash/error can never prove the prompt was not written.
          settleHookDeferredArtifacts(deferredInitial.artifactIds, true);
        }
        const usage: Usage = {
          inputTokens: response.usage?.inputTokens ?? 0,
          outputTokens: response.usage?.outputTokens ?? 0,
        };
        let inputUsageKnown = response.usage?.inputTokens !== undefined;
        let outputUsageKnown = response.usage?.outputTokens !== undefined;
        await drainPrecedingSessionUpdates();
        let protocolError = live.dispatch.toolCalls.terminalError();
        let status = protocolError ? "error" as const : stopStatus(response.stopReason);
        await flushProviderToolHookObservations(live);
        const stop = await runStopHook(live, options, status, live.dispatch.text);
        if (stop.needsOperator) throw new Error("hook_stop_needs_operator");
        if (!stop.allowed) throw new Error("hook_stop_rejected");
        if (stop.continuation && stop.activationId) {
          const continuationPrompt = await gateHookContinuation(
            live, options, stop.activationId, stop.continuation,
          );
          if (!continuationPrompt) {
            const artifactId = `hookartifact_${sha256(canonicalJson({
              activationId: stop.activationId,
              kind: "stop_continuation",
              continuationSha256: stop.decision?.continuationSha256,
            }))}`;
            settleHookDeferredArtifacts([artifactId], false);
          } else {
            const dispatch = live.dispatch;
            const artifacts = claimHookDeferredArtifacts({
              taskId: dispatch.runId,
              turnId: dispatch.turnId,
              kind: "stop_continuation",
              dispatchId: `hook-continuation:${dispatch.attemptId}`,
              sourceDispatchId: dispatch.attemptId,
            });
            if (artifacts.length !== 1 || artifacts[0]!.content !== stop.continuation) {
              throw new Error("hook_continuation_artifact_mismatch");
            }
            const deferredContinuation = claimNextProviderPromptContexts(dispatch);
            const effectiveContinuationPrompt = providerPromptText(
              deferredContinuation.contexts,
              continuationPrompt,
            );
            try {
              response = await live.connection.agent.request(
                acp.methods.agent.session.prompt,
                {
                  sessionId: live.sessionId,
                  prompt: [{ type: "text", text: effectiveContinuationPrompt }],
                },
                { cancellationSignal: options.signal },
              );
            } finally {
              // The prompt request crossed its no-replay boundary. A thrown
              // result is still delivery-uncertain and must never be retried.
              settleHookDeferredArtifacts(artifacts.map((artifact) => artifact.artifactId), true);
              settleHookDeferredArtifacts(deferredContinuation.artifactIds, true);
            }
            usage.inputTokens += response.usage?.inputTokens ?? 0;
            usage.outputTokens += response.usage?.outputTokens ?? 0;
            inputUsageKnown &&= response.usage?.inputTokens !== undefined;
            outputUsageKnown &&= response.usage?.outputTokens !== undefined;
            await drainPrecedingSessionUpdates();
            protocolError = live.dispatch.toolCalls.terminalError();
            status = protocolError ? "error" : stopStatus(response.stopReason);
            await flushProviderToolHookObservations(live);
            // The continuation cap is already durably consumed. The second
            // provider stop is still journaled, but every returned control is
            // reduced to observation and can never create another prompt.
            await runStopHook(live, options, status, live.dispatch.text, true);
          }
        }
        return {
          status,
          text: live.dispatch.text,
          usage,
          usageKnown: {
            inputTokens: inputUsageKnown,
            outputTokens: outputUsageKnown,
          },
          ...(protocolError
            ? {
                error: `${protocolError.code}: ${protocolError.message}`,
                outcomeCause: "harness-config" as const,
              }
            : status === "ok" ? {} : { error: `ACP turn stopped: ${response.stopReason}` }),
        };
      } finally {
        options.signal.removeEventListener("abort", cancel);
        const dispatch = live.dispatch;
        try {
          // On error/abort the response settled while handlers for earlier
          // wire notifications may still be queued; let those synchronous
          // reducers run before the final flush so content is not dropped.
          await drainPrecedingSessionUpdates();
          detachedText = dispatch?.text ?? detachedText;
          // Flush success, protocol error, cancellation, and adapter
          // exceptions before detaching the exact turn.
          dispatch?.coalescer.flushPending();
        } finally {
          detachedText = dispatch?.text ?? detachedText;
          dispatch?.coalescer.clear();
          if (live.dispatch === dispatch) live.dispatch = undefined;
          // An external dispose owns the terminal session state and must not
          // be overwritten with an idle projection or a new idle timer.
          if (this.sessions.get(live.key) === live) {
            this.persist(live, "idle");
            this.armIdleClose(live);
          }
        }
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = identity.servers.length > 0
        ? error instanceof McpContractError
          ? `${error.code}: ${error.message}`
          : "ACP turn failed while a managed MCP configuration was active; provider diagnostics were redacted"
        : rawMessage;
      if (identity.servers.length > 0) {
        emitMcpConfiguration(
          options,
          identity,
          "failed",
          error instanceof McpAdapterAdmissionError
            ? error.adapterCapabilities
            : live?.initialize.agentCapabilities,
          "MCP session preparation or adapter admission failed; no connectivity is inferred.",
        );
      }
      if (live) {
        const text = live.dispatch?.text ?? detachedText;
        live.dispatch?.coalescer.clear();
        live.dispatch = undefined;
        if (this.sessions.get(options.key) === live) {
          this.persist(live, "error");
          this.dispose(options.key, error);
        }
        return {
          status: detectLimit(rawMessage) ? "limit" : "error",
          text,
          usage: { inputTokens: 0, outputTokens: 0 },
          error: message,
        };
      }
      return {
        status: detectLimit(rawMessage) ? "limit" : "error",
        text: "",
        usage: { inputTokens: 0, outputTokens: 0 },
        error: message,
      };
    }
  }

  /**
   * True only while this process still owns the exact ACP session. A durable
   * session row alone is not proof that a provider can resume it after a
   * restart; queue admission uses this distinction to avoid silently opening
   * a fresh conversation.
   */
  listSteerTargets(taskId: string): AcpSteerTargetSnapshot[] {
    const liveTargets = [...this.sessions.values()]
      .filter((live) => live.dispatch?.runId === taskId)
      .sort((left, right) =>
        (left.dispatch?.nodeId ?? "").localeCompare(right.dispatch?.nodeId ?? "")
        || left.key.localeCompare(right.key));
    // More than the public bound is not safely representable. Fail the whole
    // projection closed instead of exposing a truncated set that could make
    // an unseen lane commandable by inference.
    if (liveTargets.length > MAX_LIVE_STEER_TARGETS) return [];
    const identities = new Set<string>();
    const result: AcpSteerTargetSnapshot[] = [];
    for (const live of liveTargets) {
      const dispatch = live.dispatch!;
      const identityKey = `${dispatch.turnId}\u0000${dispatch.nodeId}`;
      // turn.steer intentionally has no “latest dispatch” selector. A duplicate
      // command identity therefore makes the entire projection non-commandable.
      if (identities.has(identityKey)) return [];
      identities.add(identityKey);
      const advertised = steeringAdvertised(live.initialize);
      const audited = live.backend === "claude"
        && live.steeringContract === "claude_prompt_required_v1";
      const mode = audited && advertised ? "immediate" as const : "unsupported" as const;
      const availability = mode === "unsupported"
        ? "unsupported" as const
        : live.steerInFlight ? "busy" as const : "ready" as const;
      result.push({
        taskId,
        sessionKey: live.key,
        turnId: dispatch.turnId,
        nodeId: dispatch.nodeId,
        backend: live.backend,
        sessionId: live.sessionId,
        dispatchId: dispatch.attemptId,
        generation: dispatch.generation,
        mode,
        availability,
        ...(!audited
          ? { reason: "adapter_not_fail_closed" as const }
          : !advertised
            ? { reason: "capability_not_advertised" as const }
            : live.steerInFlight
              ? { reason: "steer_in_flight" as const }
              : {}),
      });
    }
    return result;
  }

  getSteerTarget(taskId: string, turnId: string, nodeId: string): AcpSteerTargetSnapshot | undefined {
    return this.listSteerTargets(taskId).find((target) =>
      target.turnId === turnId && target.nodeId === nodeId);
  }

  /**
   * Send text to exactly one already-running provider dispatch. The callback
   * is synchronous and must durably cross the host in-flight boundary before
   * any adapter bytes are written.
   */
  async steerExact(
    target: AcpSteerTargetSnapshot,
    prompt: string,
    onDispatched: (evidence: AcpSteerPromptEvidence) => void,
  ): Promise<unknown> {
    const live = this.sessions.get(target.sessionKey);
    const dispatch = live?.dispatch;
    if (
      !live
      || !dispatch
      || live.runId !== target.taskId
      || dispatch.runId !== target.taskId
      || dispatch.turnId !== target.turnId
      || dispatch.nodeId !== target.nodeId
      || live.nodeId !== target.nodeId
      || live.backend !== target.backend
      || live.sessionId !== target.sessionId
      || dispatch.attemptId !== target.dispatchId
      || dispatch.generation !== target.generation
    ) {
      throw new AcpSteerPreDispatchError(
        "steer_target_changed",
        "the exact live provider dispatch changed before steering",
      );
    }
    if (live.backend !== "claude" || live.steeringContract !== "claude_prompt_required_v1") {
      throw new AcpSteerPreDispatchError(
        "steer_adapter_unsupported",
        "the pinned adapter is not audited for fail-closed same-turn steering",
      );
    }
    if (!steeringAdvertised(live.initialize)) {
      throw new AcpSteerPreDispatchError(
        "steer_capability_not_advertised",
        "the live initialized session does not advertise steering support",
      );
    }
    if (live.steerInFlight) {
      throw new AcpSteerPreDispatchError(
        "steer_busy",
        "another steer is already in flight for this provider dispatch",
      );
    }
    const token = crypto.randomUUID();
    live.steerInFlight = token;
    try {
      const evidence = promptEvidence(prompt);
      onDispatched(evidence);
      return await live.connection.agent.request<unknown, {
        sessionId: string;
        prompt: Array<{ type: "text"; text: string }>;
        _meta: { steering: { idleBehavior: "promptRequired" } };
      }>("_session/steering", {
        sessionId: live.sessionId,
        prompt: [{ type: "text", text: prompt }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      });
    } finally {
      if (live.steerInFlight === token) live.steerInFlight = undefined;
    }
  }

  hasLiveSession(key: string): boolean {
    return this.sessions.has(key);
  }

  dispose(key: string, error?: unknown): boolean {
    const live = this.sessions.get(key);
    if (!live) return false;
    this.sessions.delete(key);
    if (live.idleTimer) clearTimeout(live.idleTimer);
    void runSessionEndHook(live, error ? "error" : "closed").catch(() => undefined);
    // Flush any buffered fragments while the turn is still attached; the
    // turn's own cleanup clears the coalescer before detaching.
    live.dispatch?.coalescer.flushPending();
    live.connection.close(error);
    this.clientResources.releaseSession(live.sessionId);
    killProcessTree(live.process);
    this.persist(live, error ? "error" : "closed");
    return true;
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    const children = [...this.sessions.values()].map((live) => live.process);
    for (const key of [...this.sessions.keys()]) this.dispose(key);
    await Promise.all(children.map((child) => waitForProcessTreeExit(child, timeoutMs)));
  }

  private async getOrCreate(options: AcpTurnOptions): Promise<LiveAcpSession> {
    const current = this.sessions.get(options.key);
    const cwd = path.resolve(options.cwd ?? ROOT_DIR);
    const browserMode = options.browserMode ?? "off";
    const identity = mcpIdentity(options, browserMode);
    if (identity.missingEnvironmentVariables.length > 0) {
      throw new McpContractError(
        "mcp_credentials_missing",
        "one or more selected MCP credential references are unavailable",
        409,
      );
    }
    if (current) {
      if (
        current.backend !== options.backend ||
        current.cwd !== cwd ||
        current.browserMode !== browserMode ||
        current.mcpConfigurationDigest !== identity.configurationDigest
      ) {
        this.dispose(options.key, new Error("ACP backend, cwd, browser, or MCP configuration changed"));
      } else {
        return current;
      }
    }

    const previous = getAgentSession(options.key);
    const managedConfiguration = identity.entries.length > 0 || browserMode !== "off";
    if (previous?.cwd === cwd && (
      previous.mcpConfigurationDigest !== undefined
        ? previous.mcpConfigurationDigest !== identity.configurationDigest
        : managedConfiguration
    )) {
      throw new McpContractError(
        "mcp_session_configuration_mismatch",
        "durable ACP session MCP configuration does not match the task-frozen snapshot",
        409,
      );
    }

    const profile = getAcpAdapterProfile(options.backend);
    const configuredMcp = resolveMcpConfiguration(identity.entries);
    const mcpServers = [
      ...configuredMcp.servers,
      ...browserMcpServers(options.key, browserMode),
    ];
    const names = new Set<string>();
    for (const server of mcpServers) {
      const name = server.name.toLowerCase();
      if (names.has(name)) throw new Error(`MCP server name conflict: ${server.name}`);
      names.add(name);
    }
    const child = spawn(profile.command, profile.args, {
      cwd,
      env: profile.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let live: LiveAcpSession | undefined;
    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-8192);
      if (!live?.dispatch) return;
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        live.dispatch.emit({
          type: "backend-log",
          nodeId: live.dispatch.nodeId,
          backend: live.backend,
          line: live.hasManagedMcp
            ? "[ACP backend log redacted while managed MCP configuration is active]"
            : line,
        });
      }
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const app = acp
      .client({ name: "spaghedag" })
      .onRequest(acp.methods.client.session.requestPermission, async (context) => {
        if (!live?.dispatch) return { outcome: { outcome: "cancelled" } };
        const requestId = exactHookRequestId(live, context.requestId, "provider.permission");
        const operation = typeof context.params.toolCall?.kind === "string"
          ? context.params.toolCall.kind
          : "provider_tool";
        const hook = await runPermissionHook({
          live,
          path: "provider_permission_request",
          requestId,
          operation,
          value: hookJson(context.params),
          optionKinds: context.params.options.map((option) => option.kind),
        });
        if (hook.permission === "deny" || !hook.allowed) {
          return { outcome: { outcome: "cancelled" } };
        }
        return approvalBroker.request({
          runId: live.dispatch.runId,
          nodeId: live.dispatch.nodeId,
          policy: hook.permission === "allow"
            && (live.dispatch.policy === "ask" || live.dispatch.policy === "allow")
            ? "allow"
            : live.dispatch.policy,
          params: context.params,
          signal: live.dispatch.signal,
          emit: live.dispatch.emit,
        });
      })
      .onRequest(acp.methods.client.fs.readTextFile, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) {
          throw new Error("ACP file read requested for an inactive session");
        }
        const current = live;
        return this.withHostTool(current, {
          requestId: context.requestId,
          path: "host_fs_read",
          operation: "fs.readTextFile",
          value: hookJson(context.params),
        }, (effective) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          return this.clientResources.readTextFile(current.cwd, params);
        });
      })
      .onRequest(acp.methods.client.fs.writeTextFile, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) {
          throw new Error("ACP file write requested for an inactive session");
        }
        const current = live;
        return this.withHostTool(current, {
          requestId: context.requestId,
          path: "host_fs_write",
          operation: "fs.writeTextFile",
          value: hookJson(context.params),
        }, async (effective, callId) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          await this.authorizeHostAction(current, {
            callId,
            title: `Write ${path.relative(current.cwd, path.resolve(current.cwd, params.path))}`,
            kind: "edit",
            rawInput: { path: params.path },
          });
          const probe = this.clientResources.probeTextWrite(current.cwd, params);
          return this.executeJournaledEffect(current, {
            sourceCallId: callId,
            operation: "fs.writeTextFile",
            recoveryClass: "probeable",
            intent: { path: probe.path, content: params.content },
            redactedIntent: { path: probe.path, desiredSha256: probe.desiredSha256 },
            evidence: probe,
          }, () => this.clientResources.writeTextFile(current.cwd, params));
        });
      })
      .onRequest(acp.methods.client.terminal.create, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) {
          throw new Error("ACP terminal requested for an inactive session");
        }
        const current = live;
        return this.withHostTool(current, {
          requestId: context.requestId,
          path: "host_terminal_create",
          operation: "terminal.create",
          value: hookJson(context.params),
        }, async (effective, callId) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          if (!isReadOnlyTerminalRequest(params)) {
            await this.authorizeHostAction(current, {
              callId,
              title: `Run ${[params.command, ...(params.args ?? [])].join(" ")}`,
              kind: "execute",
              rawInput: {
                command: params.command,
                args: params.args ?? [],
                cwd: params.cwd ?? current.cwd,
              },
            });
            const fullIntent = {
              command: params.command,
              args: params.args ?? [],
              cwd: params.cwd ?? current.cwd,
              env: params.env ?? [],
            };
            return this.executeJournaledEffect(current, {
              sourceCallId: callId,
              operation: "terminal.create",
              recoveryClass: "manual",
              intent: fullIntent,
              redactedIntent: {
                command: params.command,
                argCount: (params.args ?? []).length,
                argsSha256: sha256(canonicalJson(params.args ?? [])),
                cwd: params.cwd ?? ".",
                envKeys: (params.env ?? []).map((item) => item.name).sort(),
              },
            }, () => this.clientResources.createTerminal(current.cwd, params));
          }
          return this.clientResources.createTerminal(current.cwd, params);
        });
      })
      .onRequest(acp.methods.client.terminal.output, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) throw new Error("ACP terminal output requested for an inactive session");
        const current = live;
        return this.withHostTool(current, {
          requestId: context.requestId,
          path: "host_terminal_output",
          operation: "terminal.output",
          value: hookJson(context.params),
        }, (effective) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          const output = this.clientResources.terminalOutput(params);
          current.dispatch?.emit({
            type: "terminal-output",
            nodeId: current.dispatch.nodeId,
            sessionId: current.sessionId,
            terminalId: params.terminalId,
            ...output,
          });
          return output;
        });
      })
      .onRequest(acp.methods.client.terminal.waitForExit, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) throw new Error("ACP terminal wait requested for an inactive session");
        const current = live;
        return this.withHostTool(current, { requestId: context.requestId, path: "host_terminal_wait", operation: "terminal.waitForExit", value: hookJson(context.params) }, (effective) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          return this.clientResources.waitForTerminalExit(params);
        });
      })
      .onRequest(acp.methods.client.terminal.kill, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) throw new Error("ACP terminal kill requested for an inactive session");
        const current = live;
        return this.withHostTool(current, { requestId: context.requestId, path: "host_terminal_kill", operation: "terminal.kill", value: hookJson(context.params) }, (effective) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          return this.clientResources.killTerminal(params);
        });
      })
      .onRequest(acp.methods.client.terminal.release, async (context) => {
        if (!live || context.params.sessionId !== live.sessionId) throw new Error("ACP terminal release requested for an inactive session");
        const current = live;
        return this.withHostTool(current, { requestId: context.requestId, path: "host_terminal_release", operation: "terminal.release", value: hookJson(context.params) }, (effective) => {
          const params = effective as unknown as typeof context.params;
          if (params.sessionId !== current.sessionId) throw new Error("hook_tool_identity_changed");
          return this.clientResources.releaseTerminal(params);
        });
      })
      .onNotification(acp.methods.client.session.update, (context) => {
        if (live) emitSessionUpdate(live, context.params);
      });
    const connection = app.connect(stream);

    let negotiatedCapabilities: AgentCapabilities | undefined;
    try {
      const initialize = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: "spaghedag", version: "0.2.0", title: "SpagheDAG" },
      });
      negotiatedCapabilities = initialize.agentCapabilities;
      if (identity.servers.length > 0) {
        emitMcpConfiguration(
          options,
          identity,
          "prepared",
          initialize.agentCapabilities,
          "Exact frozen MCP configuration validated before ACP session admission; per-server timeoutMs remains advisory and is not enforced by ACP V1.",
        );
      }
      const support = mcpAdapterSupport(options.backend, initialize.agentCapabilities);
      if (options.backend === "kimi" && identity.servers.length > 0) {
        throw new McpAdapterAdmissionError(
          "mcp_adapter_configuration_unsupported",
          "Kimi ACP v2 does not materialize client-supplied MCP servers into the model session",
          initialize.agentCapabilities,
        );
      }
      const unsupported = identity.servers.find((server) => !support[server.transport]);
      if (unsupported) {
        throw new McpAdapterAdmissionError(
          "mcp_transport_unsupported",
          `ACP adapter ${options.backend} does not advertise ${unsupported.transport} MCP support for ${unsupported.name}`,
          initialize.agentCapabilities,
        );
      }
      await this.authenticate(connection, initialize, profile.preferredAuthMethods);

      const restored = await this.restoreSession(
        connection,
        initialize.agentCapabilities,
        previous,
        cwd,
        mcpServers,
        identity.configurationDigest,
        managedConfiguration,
        options.backend,
      );
      if (restored) await drainPrecedingSessionUpdates();
      const requestMetadata = sessionRequestMetadata(options.backend);
      const session = restored ?? (await connection.agent.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers,
        ...(requestMetadata ? { _meta: requestMetadata } : {}),
      }));
      const sessionId = restored ? previous!.agentSessionId : (session as NewSessionResponse).sessionId;
      let modes = session.modes;
      let configOptions = session.configOptions ?? [];
      if (restored && options.backend === "kimi" && modes) {
        // Kimi persists the effective mode but reports `default` after restore.
        // Prefer our last durable effective mode. Pre-column sessions are
        // upgraded once from the same frozen node policy that created this
        // session key; a later genuine change is rejected before prompting.
        const restoredMode = previous?.sessionMode
          ?? frozenKimiSessionMode(options, modes);
        if (restoredMode) {
          modes = { ...modes, currentModeId: restoredMode };
          configOptions = configOptions.map((option) =>
            option.type === "select" && (option.category === "mode" || option.id === "mode")
              ? { ...option, currentValue: restoredMode }
              : option);
        }
      }
      const now = Date.now();
      live = {
        key: options.key,
        runId: options.runId,
        nodeId: options.nodeId,
        backend: options.backend,
        cwd,
        browserMode,
        hasManagedMcp: identity.entries.length > 0 || browserMode !== "off",
        mcpCatalogDigest: identity.catalogDigest,
        mcpConfigurationDigest: identity.configurationDigest,
        process: child,
        connection,
        initialize,
        sessionId,
        modes,
        configOptions,
        createdAt: previous?.createdAt ?? now,
        resumed: Boolean(restored),
        stderrTail,
        steeringContract: this.steeringContractOverrideForTests?.(profile)
          ?? profile.steeringContract,
      };
      this.sessions.set(options.key, live);
      this.persist(live, "idle");
      const policyDowngrade = policySessionDowngrade(live.modes, options.permissionPolicy ?? "ask");
      options.emit({
        type: "agent-session",
        nodeId: options.nodeId,
        backend: options.backend,
        sessionId,
        protocolVersion: initialize.protocolVersion,
        capabilities: initialize.agentCapabilities ?? {},
        modes: live.modes,
        configOptions: live.configOptions,
        resumed: live.resumed,
        ...(policyDowngrade ? { policyDowngrade } : {}),
      });
      return live;
    } catch (error) {
      connection.close(error);
      killProcessTree(child);
      const detail = stderrTail.trim();
      const message = error instanceof Error ? error.message : String(error);
      if (identity.servers.length > 0) {
        if (error instanceof McpAdapterAdmissionError) throw error;
        if (error instanceof McpContractError) {
          throw new McpAdapterAdmissionError(error.code, error.message, negotiatedCapabilities);
        }
        throw new McpAdapterAdmissionError(
          "mcp_adapter_admission_failed",
          "ACP session initialization failed for the configured MCP set",
          negotiatedCapabilities,
        );
      }
      throw new Error(detail ? `${message}: ${detail}` : message);
    }
  }

  private async authenticate(
    connection: acp.ClientConnection,
    initialize: InitializeResponse,
    preferred: string[],
  ): Promise<void> {
    const methods = initialize.authMethods ?? [];
    if (methods.length === 0) return;
    const selected =
      preferred.map((id) => methods.find((method) => method.id === id)).find(Boolean) ??
      methods.find((method) => !("type" in method)) ??
      methods[0];
    if (!selected) return;
    await connection.agent.request(acp.methods.agent.authenticate, { methodId: selected.id });
  }

  private async restoreSession(
    connection: acp.ClientConnection,
    capabilities: AgentCapabilities | undefined,
    previous: ReturnType<typeof getAgentSession>,
    cwd: string,
    mcpServers: McpServer[],
    configurationDigest: string,
    managedConfiguration: boolean,
    backend: AcpBackendId,
  ): Promise<{
    modes?: SessionModeState | null;
    configOptions?: SessionConfigOption[] | null;
  } | undefined> {
    if (!previous || previous.cwd !== cwd) return undefined;
    if (
      previous.mcpConfigurationDigest !== undefined
        ? previous.mcpConfigurationDigest !== configurationDigest
        : managedConfiguration
    ) {
      throw new Error("durable ACP session MCP configuration does not match the task-frozen snapshot");
    }
    const requestMetadata = sessionRequestMetadata(backend);
    if (capabilities?.sessionCapabilities?.resume) {
      return connection.agent.request(acp.methods.agent.session.resume, {
        sessionId: previous.agentSessionId,
        cwd,
        mcpServers,
        ...(requestMetadata ? { _meta: requestMetadata } : {}),
      });
    }
    if (capabilities?.loadSession) {
      return connection.agent.request(acp.methods.agent.session.load, {
        sessionId: previous.agentSessionId,
        cwd,
        mcpServers,
        ...(requestMetadata ? { _meta: requestMetadata } : {}),
      });
    }
    return undefined;
  }

  private async applySessionOptions(live: LiveAcpSession, options: AcpTurnOptions): Promise<void> {
    const requestedMode =
      options.sessionMode ?? policySessionMode(live.modes, options.permissionPolicy ?? "ask");
    if (requestedMode && requestedMode !== live.modes?.currentModeId) {
      if (live.backend === "kimi" && live.resumed) {
        throw new Error("kimi_restored_session_mode_change_unsupported");
      }
      await live.connection.agent.request(acp.methods.agent.session.setMode, {
        sessionId: live.sessionId,
        modeId: requestedMode,
      });
      if (live.modes) live.modes = { ...live.modes, currentModeId: requestedMode };
    }
    for (const [category, requested] of [
      ["model", options.model],
      ["thought_level", options.effort],
    ] as const) {
      const option = requestedConfigOption(live.configOptions, category, requested);
      if (!option || !requested) continue;
      if (option.type === "select" && option.currentValue === requested) continue;
      const response = await live.connection.agent.request(
        acp.methods.agent.session.setConfigOption,
        { sessionId: live.sessionId, configId: option.id, value: requested },
      );
      live.configOptions = response.configOptions;
    }
  }

  private persist(live: LiveAcpSession, status: "idle" | "running" | "closed" | "error"): void {
    saveAgentSession({
      key: live.key,
      runId: live.runId,
      nodeId: live.nodeId,
      backend: live.backend,
      agentSessionId: live.sessionId,
      cwd: live.cwd,
      status,
      protocolVersion: live.initialize.protocolVersion,
      capabilities: live.initialize.agentCapabilities ?? {},
      ...(live.modes?.currentModeId ? { sessionMode: live.modes.currentModeId } : {}),
      mcpConfigurationDigest: live.mcpConfigurationDigest,
      createdAt: live.createdAt,
      updatedAt: Date.now(),
    });
  }

  private armIdleClose(live: LiveAcpSession): void {
    live.idleTimer = setTimeout(() => this.dispose(live.key), this.idleMs);
    live.idleTimer.unref();
  }
}

export const acpRuntime = new AcpRuntimeManager();

export function normalizeAcpUpdateForTest(update: SessionUpdate): {
  text?: string;
  kind: string;
} {
  return { kind: update.sessionUpdate, ...(contentText(update) ? { text: contentText(update) } : {}) };
}
