import type { Graph, NodeEndStatus, OperatorDecision, RunOutcome, RunRecord, TaskTurnSteerControlEvent, Usage, WsEvent } from "./types";
import { isCrashBeforeDispatchRequeue } from "./taskControl";
import { routingDataTypeKey } from "./routingLanguage";
import { parseMcpSessionConfigurationEvent } from "./mcp";
import { parsePluginSessionConfigurationEvent } from "./plugins";
import { parseHookLifecycleEvent, type HookLifecycleEvent } from "./hooks";
import { parseAgentProfileLifecycleEvent } from "./agentProfiles";

export type TaskDisplayStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "waiting_hook"
  | "ok"
  | "limit"
  | "error"
  | "stopped"
  | "interrupted";

export interface NodeView {
  id: string;
  label: string;
  type: string;
  status: TaskDisplayStatus;
  provider?: string;
  model?: string;
  durationMs?: number;
  error?: string;
}

export interface SessionView {
  nodeId: string;
  backend: string;
  sessionId: string;
  resumed: boolean;
  protocolVersion: number;
}

export interface ApprovalView {
  requestId: string;
  nodeId: string;
  sessionId: string;
  toolCall: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
  requestedAt?: number;
}

export type TimelineItem =
  | {
      id: string;
      kind: "stage";
      nodeId: string;
      provider?: string;
      model?: string;
      ts?: number;
    }
  | { id: string; kind: "reasoning"; nodeId: string; text: string }
  | { id: string; kind: "message"; nodeId: string; text: string }
  | {
      id: string;
      kind: "tool";
      nodeId: string;
      toolId: string;
      title: string;
      status?: string;
      payload: unknown;
      approvalRequestId?: string;
    }
  | { id: string; kind: "plan"; nodeId: string; payload: unknown }
  | {
      id: string;
      kind: "reference";
      nodeId: string;
      referenceId: string;
      referenceType: Extract<WsEvent, { type: "reference-delivery" }>["referenceType"];
      label?: string;
      provider: Extract<WsEvent, { type: "reference-delivery" }>["provider"];
      model: Extract<WsEvent, { type: "reference-delivery" }>["model"];
      mode: Extract<WsEvent, { type: "reference-delivery" }>["mode"];
      reason: string;
      truncated: boolean;
    }
  | {
      id: string;
      kind: "instruction";
      nodeId: string;
      delivery: Extract<WsEvent, { type: "instruction-delivery" }>;
    }
  | {
      id: string;
      kind: "extension-catalog";
      nodeId: string;
      delivery: Extract<WsEvent, { type: "extension-catalog-delivery" }>;
    }
  | {
      id: string;
      kind: "extension-invocation";
      nodeId?: string;
      event: Extract<WsEvent, { type: "extension-invocation" }>;
    }
  | {
      id: string;
      kind: "mcp-configuration";
      nodeId: string;
      event: Extract<WsEvent, { type: "mcp-session-configuration" }>;
    }
  | {
      id: string;
      kind: "plugin-configuration";
      event: Extract<WsEvent, { type: "plugin-session-configuration" }>;
    }
  | {
      id: string;
      kind: "hook-lifecycle";
      event: HookLifecycleEvent;
    }
  | {
      id: string;
      kind: "agent-profile-lifecycle";
      nodeId: string;
      event: Extract<WsEvent, { type: "agent-profile-bound" | "agent-lane-result" }>;
    }
  | {
      id: string;
      kind: "follow-up";
      nodeId?: string;
      queueItemId?: string;
      ordinal?: number;
      state: "queued" | "admitted" | "dispatched" | "cancelled";
      /** The operator's own text; filled at dispatch (or by the renderer from queue evidence). */
      text?: string;
      /** Host-constructed preamble (goal binding, replay context) admitted with the turn. */
      hostContext?: string;
      turnId?: string;
    }
  | {
      id: string;
      kind: "notice";
      nodeId?: string;
      tone: "info" | "warning" | "error" | "success";
      accent?: "queue" | "turn" | "interrupt" | "steer" | "goal" | "fork" | "context" | "loop" | "assessment" | "data" | "hook";
      /** Minimum verbosity at which this notice renders; defaults derive from tone/accent. */
      verbosity?: VerbosityLevel;
      title: string;
      detail?: string;
    };

export interface RunView {
  status: TaskDisplayStatus;
  nodes: NodeView[];
  timeline: TimelineItem[];
  approvals: ApprovalView[];
  sessions: SessionView[];
  activeNode?: NodeView;
  usage: Usage;
  context?: { used: number; size: number; cost?: { amount: number; currency: string } };
  finalOutput: string;
}

/** Mirrors the server's STALE_LEADER_DAYS: a leader older than this is stale. */
export const STALE_EVIDENCE_DAYS = 14;

export interface EvidenceAge {
  label: string;
  stale: boolean;
  days: number | undefined;
}

/** One-line evidence age for competence rows: "last seen 16d ago" + staleness. */
export function evidenceAge(lastSeenAt: number | undefined, now = Date.now()): EvidenceAge {
  if (lastSeenAt === undefined) return { label: "never seen", stale: false, days: undefined };
  const days = Math.max(0, Math.floor((now - lastSeenAt) / (24 * 60 * 60 * 1_000)));
  const label = days === 0 ? "last seen today" : `last seen ${days}d ago`;
  return { label, stale: days > STALE_EVIDENCE_DAYS, days };
}

/** Newest projected cards rendered before the "Load earlier events" control. */
export const TIMELINE_WINDOW_SIZE = 200;
export const TIMELINE_WINDOW_STEP = 200;
export const STICK_TO_BOTTOM_THRESHOLD_PX = 40;

/**
 * Transcript verbosity levels (W5.6/W7 observability minimums):
 * narrate = milestones, stage/role changes, outcomes, approvals, operator
 * decisions; work = default, adds tool cards and text; debug = everything
 * (the previous single-level behavior).
 */
export type VerbosityLevel = "narrate" | "work" | "debug";

export const VERBOSITY_STORAGE_KEY = "spaghedag.transcript.verbosity";
const VERBOSITY_RANK: Record<VerbosityLevel, number> = { narrate: 0, work: 1, debug: 2 };
const NARRATE_ACCENTS = new Set(["turn", "queue", "goal", "fork", "interrupt", "steer", "assessment"]);
const DEBUG_ACCENTS = new Set(["data", "loop", "context", "hook"]);

export function timelineItemVerbosity(item: TimelineItem): VerbosityLevel {
  switch (item.kind) {
    case "stage":
    case "message":
    case "follow-up":
      return "narrate";
    case "reasoning":
      return "debug";
    case "notice":
      if (item.verbosity) return item.verbosity;
      if (item.tone === "error" || item.tone === "warning") return "narrate";
      if (item.accent && NARRATE_ACCENTS.has(item.accent)) return "narrate";
      if (item.accent && DEBUG_ACCENTS.has(item.accent)) return "debug";
      return "work";
    default:
      return "work";
  }
}

export function filterTimelineByVerbosity(items: TimelineItem[], level: VerbosityLevel): TimelineItem[] {
  const rank = VERBOSITY_RANK[level];
  return items.filter((item) => VERBOSITY_RANK[timelineItemVerbosity(item)] <= rank);
}

export function parseVerbosityLevel(value: string | null | undefined): VerbosityLevel | undefined {
  return value === "narrate" || value === "work" || value === "debug" ? value : undefined;
}

/** Loads the operator's persisted verbosity preference; Work when unset or invalid. */
export function loadVerbosityPreference(storage: { getItem(key: string): string | null }): VerbosityLevel {
  try {
    return parseVerbosityLevel(storage.getItem(VERBOSITY_STORAGE_KEY)) ?? "work";
  } catch {
    return "work";
  }
}

export function saveVerbosityPreference(storage: { setItem(key: string, value: string): unknown }, level: VerbosityLevel): void {
  try {
    storage.setItem(VERBOSITY_STORAGE_KEY, level);
  } catch {
    // Preference persistence is best-effort; the in-memory level still applies.
  }
}

/**
 * Operator follow-ups are dispatched with a host-constructed preamble (goal
 * binding, context replay) before the marker. Split the rewritten prompt so
 * the transcript can render the operator's own words as the message and the
 * host preamble one disclosure down.
 */
const OPERATOR_PROMPT_MARKER = "[Current operator prompt]";

export function splitHostBoundPrompt(prompt: string): { operatorText: string; hostContext?: string } {
  const markerIndex = prompt.indexOf(OPERATOR_PROMPT_MARKER);
  if (markerIndex === -1) return { operatorText: prompt };
  const hostContext = prompt.slice(0, markerIndex).trim();
  return {
    operatorText: prompt.slice(markerIndex + OPERATOR_PROMPT_MARKER.length).replace(/^\s+/, ""),
    ...(hostContext ? { hostContext } : {}),
  };
}

/**
 * A blocked queue is the opposite of "admissions resumed": the card is keyed
 * on `admission` (not `mode`) so a blocked queue can never render under a
 * resumed title. Mirrors the composer's amber chip truth.
 */
export function queueStateNotice(event: Extract<WsEvent, { type: "queue-state" }>): {
  tone: "info" | "warning" | "error" | "success";
  title: string;
  detail?: string;
} {
  if (event.admission === "blocked") {
    return {
      tone: "error",
      title: "Queue admissions blocked",
      detail: event.reason
        ? `${event.reason.replace(/_/g, " ")} — new follow-ups wait until the block clears`
        : "New follow-ups wait until the block clears",
    };
  }
  if (event.admission === "paused") {
    return {
      tone: "warning",
      title: "Queue admissions paused",
      detail: event.reason?.replace(/_/g, " "),
    };
  }
  return {
    tone: "success",
    title: "Queue admissions resumed",
    detail: event.reason?.replace(/_/g, " "),
  };
}

/** Execute-stage lane naming shared by the client-side continuation default. */
export function isExecuteStageNodeId(nodeId: string): boolean {
  const lowered = nodeId.toLowerCase();
  return lowered.includes("execute") || lowered.includes("exec-work") || lowered.includes("exec_work");
}

/**
 * Client-side reply-target default: the active turn's node when one exists,
 * then the newest execute-stage (write-capable) session, then the newest
 * session. An explicit operator selection always wins over this default.
 */
export function preferredContinuationNode(nodeIds: string[], activeNodeId?: string): string | undefined {
  if (activeNodeId) return activeNodeId;
  for (let index = nodeIds.length - 1; index >= 0; index -= 1) {
    if (isExecuteStageNodeId(nodeIds[index]!)) return nodeIds[index];
  }
  return nodeIds.at(-1);
}

/** Human-readable option label for the queue-target node select. */
export function continuationOptionLabel(nodeId: string, graphLabel?: string): string {
  const label = graphLabel?.trim();
  if (label) return label;
  const last = nodeId.includes("/") ? (nodeId.split("/").at(-1) ?? nodeId) : nodeId;
  if (!last.match(/^[a-z]+-\d+(?:-\d+)?$/i)) {
    return last
      .split(/[-_/]+/)
      .filter(Boolean)
      .join(" ")
      .replace(/^./, (letter) => letter.toUpperCase());
  }
  return runtimeNodeLabel(nodeId);
}

/**
 * Stickiness test for the transcript scroller: the user counts as stuck to
 * the tail while the remaining distance to the bottom is within the threshold.
 */
export function shouldStickToBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold = STICK_TO_BOTTOM_THRESHOLD_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

export function timelineWindow<T>(items: T[], visibleCount = TIMELINE_WINDOW_SIZE): { visible: T[]; hiddenCount: number } {
  const hiddenCount = Math.max(0, items.length - visibleCount);
  return {
    visible: hiddenCount > 0 ? items.slice(-visibleCount) : items,
    hiddenCount,
  };
}

/**
 * Sidebar outcome badge: only completed tasks carry the delivery axis, and an
 * explicit "delivered" needs no extra chrome next to the green dot.
 */
export function taskOutcomeBadge(
  status?: string,
  outcome?: RunOutcome,
): "needs_operator" | "advisory" | undefined {
  if (status !== "ok") return undefined;
  if (outcome === "needs_operator" || outcome === "advisory") return outcome;
  return undefined;
}

/** Decisions the latest synthesis deferred to the operator, if any. */
export function operatorDecisionsFor(events: WsEvent[]): OperatorDecision[] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "synthesis-evaluated") {
      return event.synthesis.assessment.operatorDecisions ?? [];
    }
  }
  return [];
}

export function runtimeNodeLabel(id: string): string {
  if (!id.includes("/")) return id;
  const raw = id.split("/").at(-1) ?? id;
  const match = raw.match(/^([a-z]+)-(\d+)(?:-(\d+))?$/i);
  if (!match) return raw.replace(/-/g, " ").replace(/^./, (letter: string) => letter.toUpperCase());
  const stage = match[1]!.replace(/^./, (letter: string) => letter.toUpperCase());
  const wave = Number(match[2]);
  const encodedLane = match[3] ? Number(match[3]) : 0;
  const lane = encodedLane >= 10 ? Math.floor(encodedLane / 10) : encodedLane;
  return [stage, wave > 0 ? `wave ${wave}` : "", lane > 0 ? `lane ${lane}` : ""]
    .filter(Boolean)
    .join(" · ");
}

function digestPreview(value: string): string {
  return `${value.slice(0, 12)}…`;
}

function steerPromptEvidenceDetail(event: TaskTurnSteerControlEvent): string {
  const submitted = `Submitted raw text: ${event.promptBytes} UTF-8 bytes · SHA-256 ${digestPreview(event.promptSha256)}`;
  if (event.action === "steer-prepared") {
    return `${submitted} · adapter-bound bytes not determined yet`;
  }
  if (
    event.hookActivationId !== undefined
    && event.effectivePromptSha256 !== undefined
    && event.effectivePromptBytes !== undefined
  ) {
    return `${submitted} · Adapter-bound after hook ${event.hookActivationId}: ${event.effectivePromptBytes} UTF-8 bytes · SHA-256 ${digestPreview(event.effectivePromptSha256)} · added hook context is not exposed`;
  }
  if (event.action === "steer-rejected") {
    return `${submitted} · no modified adapter-bound payload recorded`;
  }
  return `${submitted} · Adapter-bound payload unchanged`;
}

function loopStackLabel(stack: Array<{ loopId: string; iteration: number }> | undefined): string {
  return stack?.length
    ? stack.map((frame) => `${runtimeNodeLabel(frame.loopId)} ${frame.iteration}`).join(" › ")
    : "root flow";
}

export function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(contentText).join("");
  const object = recordOf(value);
  if (typeof object.text === "string") return object.text;
  if (object.content !== undefined) return contentText(object.content);
  return "";
}

export function toolPresentation(payload: unknown): {
  command?: string;
  output?: string;
  diffs: Array<Record<string, unknown>>;
  summary?: string;
} {
  const tool = recordOf(payload);
  const rawInput = recordOf(tool.rawInput);
  const rawOutputValue = tool.rawOutput;
  const rawOutput = recordOf(rawOutputValue);
  const content = Array.isArray(tool.content) ? tool.content.map(recordOf) : [];
  const diffs = content.filter((item) => item.type === "diff");
  if (typeof rawInput.path === "string" && typeof rawInput.content === "string") {
    diffs.push({ path: rawInput.path, newText: rawInput.content });
  }
  let command = typeof rawInput.command === "string" ? rawInput.command : undefined;
  let summary = contentText(content).trim() || undefined;
  if (!command && summary) {
    try {
      const parsed = JSON.parse(summary) as Record<string, unknown>;
      if (typeof parsed.command === "string") command = parsed.command;
    } catch {
      const match = summary.match(/(?:Running:|command["']?\s*:\s*["'])(.*?)(?:["']?$)/s);
      if (match?.[1]) command = match[1].trim();
    }
  }
  if (typeof rawInput.path === "string") summary = rawInput.path;
  const output =
    typeof rawOutputValue === "string"
      ? rawOutputValue
      : typeof rawOutput.formatted_output === "string"
      ? rawOutput.formatted_output
      : typeof tool.output === "string"
        ? tool.output
        : undefined;
  if (command && summary === command) summary = undefined;
  return { command, output, diffs, summary };
}

function terminalIds(payload: unknown): string[] {
  const content = recordOf(payload).content;
  if (!Array.isArray(content)) return [];
  return content
    .map(recordOf)
    .filter((item) => item.type === "terminal" && typeof item.terminalId === "string")
    .map((item) => String(item.terminalId));
}

function toolId(value: unknown, fallback: string): string {
  const object = recordOf(value);
  return String(object.toolCallId ?? object.id ?? fallback);
}

function statusFromNodeEnd(status: NodeEndStatus): TaskDisplayStatus {
  return status;
}

export function deriveRunView(
  graph: Graph,
  events: WsEvent[],
  recordStatus: RunRecord["status"] | "idle",
  recordFinalOutput = "",
): RunView {
  const nodes = new Map<string, NodeView>();
  for (const node of graph.nodes) {
    nodes.set(node.id, {
      id: node.id,
      label: node.label,
      type: node.type,
      status: node.type === "input" ? "ok" : "idle",
      provider: node.config.provider,
      model: node.config.model,
    });
  }

  const timeline: TimelineItem[] = [];
  const approvals = new Map<string, ApprovalView>();
  const sessions = new Map<string, SessionView>();
  const tools = new Map<string, Extract<TimelineItem, { kind: "tool" }>>();
  const followUps = new Map<string, Extract<TimelineItem, { kind: "follow-up" }>>();
  const terminalOutputs = new Map<string, Extract<WsEvent, { type: "terminal-output" }>>();
  const plans = new Map<string, Extract<TimelineItem, { kind: "plan" }>>();
  const turnNodes = new Map<string, string>();
  const statusBeforeTurn = new Map<string, TaskDisplayStatus | undefined>();
  let currentReasoning: Extract<TimelineItem, { kind: "reasoning" }> | undefined;
  let currentMessage: Extract<TimelineItem, { kind: "message" }> | undefined;
  let context: RunView["context"];
  let finalOutput = recordFinalOutput;
  let runEndStatus: TaskDisplayStatus | undefined;
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };

  const nodeFor = (id: string): NodeView => {
    const existing = nodes.get(id);
    if (existing) return existing;
    const created: NodeView = {
      id,
      label: runtimeNodeLabel(id),
      type: "runtime",
      status: "idle",
    };
    nodes.set(id, created);
    return created;
  };
  const breakStreamingGroups = (): void => {
    currentReasoning = undefined;
    currentMessage = undefined;
  };

  events.forEach((event, index) => {
    const id = `${index}:${event.type}`;
    switch (event.type) {
      case "node-start": {
        breakStreamingGroups();
        const node = nodeFor(event.nodeId);
        node.status = "running";
        node.provider = event.provider ?? node.provider;
        node.model = event.model ?? node.model;
        if (node.type !== "input" && node.type !== "output") {
          timeline.push({
            id,
            kind: "stage",
            nodeId: event.nodeId,
            provider: event.provider,
            model: event.model,
            ts: event.ts,
          });
        }
        break;
      }
      case "text": {
        if (nodeFor(event.nodeId).type === "output") break;
        currentReasoning = undefined;
        if (currentMessage?.nodeId === event.nodeId) currentMessage.text += event.delta;
        else {
          currentMessage = { id, kind: "message", nodeId: event.nodeId, text: event.delta };
          timeline.push(currentMessage);
        }
        break;
      }
      case "agent-thought": {
        currentMessage = undefined;
        const text = contentText(event.content);
        if (!text) break;
        if (currentReasoning?.nodeId === event.nodeId) currentReasoning.text += text;
        else {
          currentReasoning = { id, kind: "reasoning", nodeId: event.nodeId, text };
          timeline.push(currentReasoning);
        }
        break;
      }
      case "agent-session":
        sessions.set(event.nodeId, {
          nodeId: event.nodeId,
          backend: event.backend,
          sessionId: event.sessionId,
          resumed: event.resumed,
          protocolVersion: event.protocolVersion,
        });
        break;
      case "agent-turn-start":
        breakStreamingGroups();
        nodeFor(event.nodeId).status = "running";
        if (event.continued) {
          const { operatorText, hostContext } = splitHostBoundPrompt(event.prompt);
          // Prefer the admitted follow-up for this node; fall back to the
          // newest admitted item when continuation targeting re-seated the
          // dispatch onto a different write-capable node.
          const admitted = [...followUps.values()].reverse()
            .find((item) => item.nodeId === event.nodeId && item.state === "admitted")
            ?? [...followUps.values()].reverse()
              .find((item) => item.state === "admitted");
          if (admitted) {
            admitted.state = "dispatched";
            admitted.nodeId = event.nodeId;
            admitted.text = operatorText;
            if (hostContext) admitted.hostContext = hostContext;
          } else if (hostContext) {
            // Operator-shaped continuation without a tracked queue item (for
            // example a dispatch path that skipped queue admission): the
            // words after the marker are still the operator's own.
            const item: Extract<TimelineItem, { kind: "follow-up" }> = {
              id,
              kind: "follow-up",
              nodeId: event.nodeId,
              state: "dispatched",
              text: operatorText,
              hostContext,
            };
            timeline.push(item);
          } else {
            // Host-authored continuation (goal-loop feedback, retries): not
            // an operator message — render as a bounded notice, never as a
            // user bubble and never as a full prompt dump.
            timeline.push({
              id,
              kind: "notice",
              nodeId: event.nodeId,
              tone: "info",
              accent: "turn",
              title: "Continuation turn",
              detail: event.prompt.length > 200 ? `${event.prompt.slice(0, 200)}…` : event.prompt,
            });
          }
        }
        break;
      case "condition":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          title: `${event.signal}: ${String(event.value)} → ${event.branch}`,
          detail: event.nextNodeId ? `Continuing through ${event.nextNodeId}.` : "No matching branch was connected.",
        });
        break;
      case "routing-value":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          accent: "data",
          title: `${event.port} · ${routingDataTypeKey(event.dataType)}`,
          detail: [event.loopStack?.length ? loopStackLabel(event.loopStack) : "", typeof event.value === "object" ? pretty(event.value) : String(event.value)].filter(Boolean).join(" — "),
        });
        break;
      case "route-decision":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "success",
          title: `${event.mode === "branch" ? "Branch" : "Switch"} → ${event.branch}`,
          detail: event.nextNodeId
            ? `Value ${pretty(event.value)} selected ${event.nextNodeId}.`
            : `Value ${pretty(event.value)} selected an unconnected route.`,
        });
        break;
      case "loop-plan-created":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "success",
          accent: "data",
          title: `Purpose-specific loop plan · ${event.plan.purpose}`,
          detail: [
            event.loopStack?.length ? `created in ${loopStackLabel(event.loopStack)}` : "",
            `template ${event.plan.targetLoopId} · entry ${event.plan.entryId}`,
            `≤${event.plan.bounds.maxIterations} iterations${event.plan.bounds.maxElapsedMs ? ` · ≤${event.plan.bounds.maxElapsedMs} ms` : ""}`,
            `${event.plan.conditions.length} condition${event.plan.conditions.length === 1 ? "" : "s"}`,
            `${event.plan.workItems?.items.length ?? 0} work item${event.plan.workItems?.items.length === 1 ? "" : "s"}`,
            `${event.plan.modelCandidates?.items.length ?? 0} model candidate${event.plan.modelCandidates?.items.length === 1 ? "" : "s"}`,
            event.plan.planId,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "loop-plan-bound":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          accent: "loop",
          title: `Bound runtime plan · ${event.purpose}`,
          detail: [
            `${runtimeNodeLabel(event.loopId)} via ${event.entryId}`,
            `≤${event.maxIterations} iterations${event.maxElapsedMs ? ` · ≤${event.maxElapsedMs} ms` : ""}`,
            `${event.conditionIds.length} conditions`,
            `${event.workItemCount} work · ${event.modelCandidateCount} candidates`,
            event.planId,
          ].join(" — "),
        });
        break;
      case "loop-state":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.phase === "discarded" ? "warning" : event.phase === "finalized" ? "success" : "info",
          accent: "data",
          title: `Loop state ${event.phase} · ${runtimeNodeLabel(event.nodeId)}`,
          detail: [
            loopStackLabel(event.loopStack),
            `iteration ${event.fromIteration}${event.toIteration === undefined ? "" : ` → ${event.toIteration}`}`,
            `${event.bytes} bytes · ${routingDataTypeKey(event.valueType)}`,
            event.valueId,
            event.reason,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "gate-evaluated":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.assessment.verdict === "pass" ? "success" : "warning",
          accent: "assessment",
          title: `${event.conditionId ? `Condition ${event.conditionId}` : "Fact gate"} → ${event.assessment.verdict}`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            event.assessment.reason,
            `${event.assessment.evidence.length} evidence reference${event.assessment.evidence.length === 1 ? "" : "s"}`,
            event.assessment.assessmentId,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "model-fit-bound": {
        breakStreamingGroups();
        const known = event.snapshot.candidates.filter((candidate) => candidate.known);
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          accent: "data",
          title: `Frozen model fit · ${event.snapshot.taskCategory} / ${event.snapshot.projectArea}`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            `${known.length}/${event.snapshot.candidates.length} candidates have contextual evidence`,
            `stage ${event.snapshot.stage} · scope ${event.snapshot.scope}`,
            event.snapshot.preferred ? `memory preference ${event.snapshot.preferred.provider}/${event.snapshot.preferred.model}` : "no established memory preference",
            event.snapshot.costBasis === "time-token-proxy" ? "observed time/token proxy available; monetary cost unknown" : "comparable cost unavailable",
            event.snapshot.snapshotId,
          ].filter(Boolean).join(" — "),
        });
        break;
      }
      case "model-map-started":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          accent: "data",
          title: `Model map · ${event.candidates.length} candidates · ≤${event.maxParallel} parallel`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            `stage ${event.stage}`,
            event.candidates.map((candidate) => `${candidate.provider}/${candidate.model}${candidate.effort ? ` · ${candidate.effort}` : ""}`).join(", "),
            event.batchId,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "model-map-result":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.status === "ok" ? "success" : event.status === "limit" ? "warning" : "error",
          accent: "data",
          title: `Lane ${event.lane} · ${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""} → ${event.status}`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            `${event.durationMs} ms${event.outputTruncated ? " · output truncated" : ""}`,
            event.error,
            event.resultId,
            `source ${event.sourceItemId}`,
            event.batchId,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "synthesis-evaluated":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.synthesis.assessment.verdict === "pass" ? "success" : event.synthesis.assessment.verdict === "fail" ? "warning" : "info",
          accent: "assessment",
          title: `Synthesis → ${event.synthesis.assessment.verdict}${event.synthesis.assessment.score === undefined ? "" : ` · ${Math.round(event.synthesis.assessment.score * 100)}%`}`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            `judge ${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""}`,
            event.synthesis.assessment.reason,
            `${event.synthesis.sourceResultIds.length} source result${event.synthesis.sourceResultIds.length === 1 ? "" : "s"}`,
            event.synthesis.synthesisId,
            `rubric ${event.synthesis.rubricSha256}`,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "examiner-selected":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          accent: "assessment",
          title: `${event.stage} examiner · ${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""}`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            event.selection.replace(/-/g, " "),
            event.reasons.join("; "),
            event.costComparable ? "selected by comparable observed time/token proxy among qualified candidates" : "cost incomparable; fit/capability rank used without treating unknown cost as zero",
            event.modelFitSnapshotId ? `fit ${event.modelFitSnapshotId}` : "",
            `${event.alternatives.filter((candidate) => candidate.qualified).length} qualified / ${event.alternatives.length} considered`,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "examiner-evaluated":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.assessment.verdict === "pass" ? "success" : event.assessment.verdict === "fail" ? "warning" : "info",
          accent: "assessment",
          title: `Rubric assessment → ${event.assessment.verdict}${event.assessment.score === undefined ? "" : ` · ${Math.round(event.assessment.score * 100)}%`}`,
          detail: [
            event.loopStack?.length ? loopStackLabel(event.loopStack) : "",
            `threshold ${Math.round(event.passThreshold * 100)}%`,
            event.assessment.reason,
            `${event.assessment.evidence.length} cited evidence item${event.assessment.evidence.length === 1 ? "" : "s"}`,
            event.assessment.assessmentId,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "loop-enter":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          accent: "loop",
          title: `Enter ${runtimeNodeLabel(event.loopId)} via ${event.entryId} · iteration ${event.iteration}/${event.maxIterations}`,
          detail: `${loopStackLabel(event.loopStack)} — named entry ${event.entryId} — activation ${event.activationId}`,
        });
        break;
      case "loop-iteration":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.phase === "completed" ? "success" : "info",
          accent: "loop",
          title: `${runtimeNodeLabel(event.loopId)} · iteration ${event.iteration} ${event.phase}`,
          detail: `${loopStackLabel(event.loopStack)} — ${event.iterationId}`,
        });
        break;
      case "loop-control":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.action === "break" ? "success" : "info",
          accent: "loop",
          title: `${event.action === "break" ? "Break" : event.action === "continue" ? "Continue" : "Next iteration"} → ${runtimeNodeLabel(event.targetLoopId)}`,
          detail: [
            loopStackLabel(event.loopStack),
            event.unwindLoopIds.length ? `unwind ${event.unwindLoopIds.map(runtimeNodeLabel).join(" → ")}` : "remain in current scope",
            event.reason,
            event.assessmentId,
          ].filter(Boolean).join(" — "),
        });
        break;
      case "loop-exit":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.outcome === "error" ? "error" : event.outcome === "exhausted" || event.outcome === "needs-operator" || event.outcome === "unsupported" ? "warning" : "success",
          accent: "loop",
          verbosity: "narrate",
          title: `Exit ${runtimeNodeLabel(event.loopId)} · ${event.exitLabel ?? event.exitId ?? event.outcome}`,
          detail: [
            `${event.completedIterations} completed iteration${event.completedIterations === 1 ? "" : "s"} · ${event.elapsedMs} ms`,
            event.reason,
            `activation ${event.activationId}`,
          ].join(" — "),
        });
        break;
      case "memory-recall":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          verbosity: "debug",
          title: `Memory recalled · ${event.entries} record${event.entries === 1 ? "" : "s"}`,
          detail: event.preferredModel
            ? `${event.preferredModel} is the current context fit at ${Math.round(event.confidence * 100)}% confidence. ${event.comparisonRecommended ? "A comparison may be valuable." : "Existing evidence is sufficient for this route."}`
            : "No established model fit yet; all eligible models remain available for exploration.",
        });
        break;
      case "model-experiment":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.action === "run" ? "success" : "info",
          verbosity: "debug",
          title: event.action === "run" ? `Selective ${event.stage} comparison completed` : `${event.stage} comparison skipped`,
          detail: [`information value ${Math.round(event.value * 100)}%`, event.reason, event.candidates?.length ? `Candidates: ${event.candidates.join(", ")}` : ""].filter(Boolean).join(" — "),
        });
        break;
      case "knowledge-written":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "success",
          verbosity: "debug",
          title: `${event.action === "updated" ? "Updated durable knowledge" : "Created durable knowledge"} · ${event.title}`,
          detail: [
            event.kind.replace(/-/g, " "),
            event.occurrenceCount ? `${event.occurrenceCount} accumulated occurrence${event.occurrenceCount === 1 ? "" : "s"}` : "",
            event.addendumAdded ? "new addendum attached" : event.action === "updated" ? "duplicate evidence tallied without repeating text" : "",
            event.successRate === undefined ? "" : `${Math.round(event.successRate * 100)}% smoothed outcome estimate`,
            event.entryId,
          ].filter(Boolean).join(" · "),
        });
        break;
      case "reflection":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.action === "run" ? "success" : "info",
          verbosity: "debug",
          title: event.action === "run" ? `Reflection consolidated ${event.entries} durable insight${event.entries === 1 ? "" : "s"}` : "Reflection not due",
          detail: `${event.observations} new observations — ${event.reason}`,
        });
        break;
      case "adaptive-decision": {
        breakStreamingGroups();
        const selected = event.selected
          ? `${event.selected.provider}/${event.selected.model}${event.selected.effort ? ` · ${event.selected.effort}` : ""} · score ${event.selected.score}`
          : undefined;
        const alternatives = (event.alternatives ?? [])
          .map((item) => `${item.provider}/${item.model}${item.effort ? ` · ${item.effort}` : ""} (${item.score})`)
          .join(", ");
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.stage === "replan" ? "warning" : "info",
          title: event.stage === "profile"
            ? `Adaptive profile · ${event.taskKind} · complexity ${event.complexity}/5`
            : `${event.parallel ? "Parallel " : ""}${event.stage} route${event.wave ? ` · wave ${event.wave}` : ""}`,
          detail: [
            selected,
            event.selected?.effortReason ? `Reasoning: ${event.selected.effortReason}` : "",
            event.selected?.reasons?.length ? `Model fit: ${event.selected.reasons.join("; ")}` : event.reason,
            alternatives ? `Next choices: ${alternatives}` : "",
          ].filter(Boolean).join(" — "),
        });
        break;
      }
      case "agent-turn-end": {
        breakStreamingGroups();
        const node = nodeFor(event.nodeId);
        node.status = statusFromNodeEnd(event.status);
        node.durationMs = event.durationMs;
        node.error = event.error;
        usage.inputTokens += event.usage.inputTokens;
        usage.outputTokens += event.usage.outputTokens;
        break;
      }
      case "tool-call": {
        breakStreamingGroups();
        const object = recordOf(event.toolCall);
        const callId = toolId(event.toolCall, id);
        const item: Extract<TimelineItem, { kind: "tool" }> = {
          id: `tool:${callId}`,
          kind: "tool",
          nodeId: event.nodeId,
          toolId: callId,
          title: String(object.title ?? object.name ?? "Tool"),
          status: typeof object.status === "string" ? object.status : "pending",
          payload: event.toolCall,
        };
        tools.set(callId, item);
        timeline.push(item);
        break;
      }
      case "tool-call-update": {
        breakStreamingGroups();
        const update = recordOf(event.update);
        const callId = toolId(event.update, id);
        const existing = tools.get(callId);
        if (existing) {
          existing.title = String(update.title ?? existing.title);
          existing.status = typeof update.status === "string" ? update.status : existing.status;
          existing.payload = { ...recordOf(existing.payload), ...update };
          for (const terminalId of terminalIds(update)) {
            const terminal = terminalOutputs.get(terminalId);
            if (terminal) {
              existing.payload = {
                ...recordOf(existing.payload),
                output: terminal.output,
                terminalTruncated: terminal.truncated,
                terminalExitStatus: terminal.exitStatus,
              };
            }
          }
        } else {
          const item: Extract<TimelineItem, { kind: "tool" }> = {
            id: `tool:${callId}`,
            kind: "tool",
            nodeId: event.nodeId,
            toolId: callId,
            title: String(update.title ?? "Tool"),
            status: typeof update.status === "string" ? update.status : undefined,
            payload: event.update,
          };
          tools.set(callId, item);
          timeline.push(item);
        }
        break;
      }
      case "terminal-output": {
        terminalOutputs.set(event.terminalId, event);
        const tool = [...tools.values()]
          .reverse()
          .find((candidate) => terminalIds(candidate.payload).includes(event.terminalId));
        if (tool) {
          tool.payload = {
            ...recordOf(tool.payload),
            output: event.output,
            terminalTruncated: event.truncated,
            terminalExitStatus: event.exitStatus,
          };
        }
        break;
      }
      case "agent-plan": {
        breakStreamingGroups();
        const existing = plans.get(event.nodeId);
        if (existing) existing.payload = event.plan;
        else {
          const item: Extract<TimelineItem, { kind: "plan" }> = {
            id: `plan:${event.nodeId}`,
            kind: "plan",
            nodeId: event.nodeId,
            payload: event.plan,
          };
          plans.set(event.nodeId, item);
          timeline.push(item);
        }
        break;
      }
      case "approval-request": {
        breakStreamingGroups();
        const approval: ApprovalView = {
          requestId: event.requestId,
          nodeId: event.nodeId,
          sessionId: event.sessionId,
          toolCall: event.toolCall,
          options: event.options,
          requestedAt: event.ts,
        };
        approvals.set(event.requestId, approval);
        const callId = toolId(event.toolCall, "");
        const tool = tools.get(callId);
        if (tool) tool.approvalRequestId = event.requestId;
        break;
      }
      case "approval-resolved":
        breakStreamingGroups();
        approvals.delete(event.requestId);
        for (const tool of tools.values()) {
          if (tool.approvalRequestId === event.requestId) tool.approvalRequestId = undefined;
        }
        break;
      case "usage-update":
        context = { used: event.used, size: event.size, cost: event.cost };
        break;
      case "node-end": {
        breakStreamingGroups();
        const node = nodeFor(event.nodeId);
        node.status = statusFromNodeEnd(event.status);
        node.durationMs = event.durationMs;
        node.error = event.error;
        if (event.usage) {
          usage.inputTokens += event.usage.inputTokens;
          usage.outputTokens += event.usage.outputTokens;
        }
        if (event.status !== "ok") {
          timeline.push({
            id,
            kind: "notice",
            nodeId: event.nodeId,
            tone: event.status === "limit" ? "warning" : "error",
            title: event.status === "limit" ? "Provider limit reached" : "Stage failed",
            detail: event.error,
          });
        }
        break;
      }
      case "failover":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.toNodeId,
          tone: "warning",
          title: event.reason === "limit" ? "Limit reached — switching provider" : "Stage failed — switching provider",
          detail: `${nodeFor(event.fromNodeId).label} → ${nodeFor(event.toNodeId).label}`,
        });
        break;
      case "classify":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          title: `Routed as ${event.class}`,
          detail: event.nextNodeId ? `Next: ${nodeFor(event.nextNodeId).label}` : undefined,
        });
        break;
      case "workspace":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: "info",
          title: event.isolation === "git-worktree" ? "Created isolated worktree" : "Using shared workspace",
          detail: event.path ?? event.reason,
        });
        break;
      case "reference-delivery":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "reference",
          nodeId: event.nodeId,
          referenceId: event.referenceId,
          referenceType: event.referenceType,
          label: event.label,
          provider: event.provider,
          model: event.model,
          mode: event.mode,
          reason: event.reason,
          truncated: event.truncated,
        });
        break;
      case "instruction-delivery":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "instruction",
          nodeId: event.nodeId,
          delivery: event,
        });
        break;
      case "extension-catalog-delivery":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "extension-catalog",
          nodeId: event.nodeId,
          delivery: event,
        });
        break;
      case "extension-invocation":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "extension-invocation",
          nodeId: event.nodeId,
          event,
        });
        break;
      case "mcp-session-configuration":
        breakStreamingGroups();
        try {
          const configuration = parseMcpSessionConfigurationEvent(event);
          timeline.push({ id, kind: "mcp-configuration", nodeId: configuration.nodeId, event: configuration });
        } catch (error) {
          timeline.push({
            id,
            kind: "notice",
            tone: "warning",
            accent: "data",
            title: "Invalid MCP configuration evidence",
            detail: (error as Error).message,
          });
        }
        break;
      case "plugin-session-configuration":
        breakStreamingGroups();
        try {
          timeline.push({ id, kind: "plugin-configuration", event: parsePluginSessionConfigurationEvent(event) });
        } catch (error) {
          timeline.push({
            id,
            kind: "notice",
            tone: "warning",
            accent: "data",
            title: "Invalid plugin configuration evidence",
            detail: (error as Error).message,
          });
        }
        break;
      case "hook-activation":
      case "hook-run":
      case "hook-decision":
        breakStreamingGroups();
        try {
          timeline.push({ id, kind: "hook-lifecycle", event: parseHookLifecycleEvent(event) });
        } catch (error) {
          timeline.push({
            id,
            kind: "notice",
            tone: "warning",
            accent: "data",
            title: "Invalid hook lifecycle evidence",
            detail: (error as Error).message,
          });
        }
        break;
      case "agent-profile-bound":
      case "agent-lane-result":
        breakStreamingGroups();
        try {
          const profileEvent = parseAgentProfileLifecycleEvent(event);
          timeline.push({ id, kind: "agent-profile-lifecycle", nodeId: profileEvent.nodeId, event: profileEvent });
        } catch (error) {
          timeline.push({
            id,
            kind: "notice",
            tone: "warning",
            accent: "data",
            title: "Invalid agent profile lifecycle evidence",
            detail: (error as Error).message,
          });
        }
        break;
      case "recovery":
        breakStreamingGroups();
        timeline.push({ id, kind: "notice", tone: "warning", title: "Recovered after restart", detail: event.message });
        break;
      case "goal-state":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          tone: event.state === "complete" ? "success" : event.state === "blocked" || event.budgetBlocked ? "warning" : event.state === "cancelled" ? "error" : "info",
          accent: "goal",
          title: `Goal ${event.state}`,
          detail: `${event.goalId}${event.reason ? ` · ${event.reason}` : ""}`,
        });
        break;
      case "goal-evidence":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          tone: event.outcome === "supports" ? "success" : event.outcome === "contradicts" ? "warning" : "info",
          accent: "goal",
          title: `${event.kind.replace("_", " ")} evidence · ${event.outcome}`,
          detail: event.summary,
        });
        break;
      case "goal-verification":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          tone: event.status === "verified" ? "success" : event.status === "failed" ? "error" : "info",
          accent: "goal",
          title: `Goal verification ${event.status}`,
          detail: event.summary ?? `${event.evidenceIds.length} linked evidence IDs`,
        });
        break;
      case "task-fork":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          tone: "success",
          accent: "fork",
          title: event.action === "created" ? "Conversation fork created" : "Task opened from fork",
          detail: `Parent ${event.parentTaskId} · child ${event.childTaskId} · turn ${event.baseTurnId} · event ${event.baseEventSeq}`,
        });
        break;
      case "context-revision":
        breakStreamingGroups();
        timeline.push({
          id,
          kind: "notice",
          tone: "info",
          accent: "context",
          title: `Context ${event.action}`,
          detail: `${event.kind.replace("_", " ")} · ${event.sourceFromSeq > event.sourceToSeq ? "empty native base" : `events ${event.sourceFromSeq}–${event.sourceToSeq}`} · revision ${event.contextRevisionId}`,
        });
        break;
      case "prompt-queue": {
        breakStreamingGroups();
        const existing = event.queueItemId ? followUps.get(event.queueItemId) : undefined;
        if (existing) {
          if (event.action === "admitted") {
            existing.state = "admitted";
            if (event.turnId) existing.turnId = event.turnId;
          } else if (event.action === "cancelled") {
            existing.state = "cancelled";
          }
          break;
        }
        const item: Extract<TimelineItem, { kind: "follow-up" }> = {
          id,
          kind: "follow-up",
          nodeId: event.nodeId,
          queueItemId: event.queueItemId,
          ordinal: event.ordinal,
          state: event.action === "enqueued" ? "queued" : event.action === "admitted" ? "admitted" : "cancelled",
          ...(event.turnId ? { turnId: event.turnId } : {}),
        };
        if (event.queueItemId) followUps.set(event.queueItemId, item);
        timeline.push(item);
        break;
      }
      case "queue-state": {
        breakStreamingGroups();
        const card = queueStateNotice(event);
        timeline.push({
          id,
          kind: "notice",
          tone: card.tone,
          accent: "queue",
          verbosity: "narrate",
          title: card.title,
          ...(card.detail ? { detail: card.detail } : {}),
        });
        break;
      }
      case "turn-state": {
        breakStreamingGroups();
        if (!statusBeforeTurn.has(event.turnId)) statusBeforeTurn.set(event.turnId, runEndStatus);
        turnNodes.set(event.turnId, event.nodeId);
        const node = nodeFor(event.nodeId);
        node.status = event.status === "waiting_approval" ? "waiting_approval" : event.status === "waiting_hook" ? "waiting_hook" : "running";
        runEndStatus = node.status;
        timeline.push({
          id,
          kind: "notice",
          nodeId: event.nodeId,
          tone: event.status === "cancelling" ? "warning" : "info",
          accent: event.status === "cancelling" ? "interrupt" : "turn",
          title: event.status === "cancelling" ? "Turn cancellation pending" : `Turn ${event.status.replace(/_/g, " ")}`,
          detail: `Turn ${event.turnId}${event.queueItemId ? ` · queue item ${event.queueItemId}` : ""}`,
        });
        break;
      }
      case "turn-control":
        breakStreamingGroups();
        if (!("nodeId" in event)) {
          timeline.push({
            id,
            kind: "notice",
            tone: "warning",
            accent: "interrupt",
            title: event.action === "interrupt-requested" ? "Interrupt requested" : "Interrupt sent to runtime",
            detail: `Turn ${event.turnId}`,
          });
        } else {
          const steerReason = "reason" in event ? event.reason : undefined;
          const title = event.action === "steer-prepared"
            ? "Same-turn steer prepared"
            : event.action === "steer-dispatched"
              ? "Same-turn steer dispatched"
              : event.action === "steer-injected"
                ? "Steer adapter-accepted"
                : event.action === "steer-rejected"
                  ? "Same-turn steer rejected"
                  : "Steer delivery uncertain";
          timeline.push({
            id,
            kind: "notice",
            nodeId: event.nodeId,
            tone: event.action === "steer-injected"
              ? "success"
              : event.action === "steer-rejected" ? "error" : event.action === "steer-uncertain" ? "warning" : "info",
            accent: "steer",
            title,
            detail: `Same turn ${event.turnId} · node ${event.nodeId} · ${steerPromptEvidenceDetail(event)}${event.backend ? ` · ${event.backend}` : ""}${event.action === "steer-injected" ? " · adapter acceptance, not model consumption" : ""}${steerReason ? ` · ${steerReason.replace(/_/g, " ")}` : ""}`,
          });
        }
        break;
      case "turn-end": {
        breakStreamingGroups();
        const turnNode = turnNodes.get(event.turnId);
        if (isCrashBeforeDispatchRequeue(event)) {
          if (turnNode) nodeFor(turnNode).status = "idle";
          runEndStatus = statusBeforeTurn.get(event.turnId);
          timeline.push({
            id,
            kind: "notice",
            nodeId: turnNode,
            tone: "warning",
            accent: "queue",
            title: "Undispatched turn returned to queue",
            detail: `Queue item ${event.queueItemId} kept · orphan turn ${event.turnId} closed before provider dispatch`,
          });
          break;
        }
        finalOutput = event.finalOutput;
        usage.inputTokens = event.totalUsage.inputTokens;
        usage.outputTokens = event.totalUsage.outputTokens;
        runEndStatus = event.status === "succeeded" ? "ok" : event.status === "interrupted" ? "interrupted" : "error";
        if (turnNode) {
          nodeFor(turnNode).status = event.status === "succeeded"
            ? "ok"
            : event.status === "interrupted" ? "interrupted" : "error";
        }
        timeline.push({
          id,
          kind: "notice",
          tone: event.status === "succeeded" ? "success" : event.status === "interrupted" ? "warning" : "error",
          accent: "turn",
          title: event.status === "succeeded" ? "Turn completed" : event.status === "interrupted" ? "Turn interrupted" : "Turn failed",
          detail: event.reason ?? `Turn ${event.turnId}`,
        });
        break;
      }
      case "run-end":
        breakStreamingGroups();
        runEndStatus = event.status;
        finalOutput = event.finalOutput;
        if (event.totalUsage) {
          usage.inputTokens = event.totalUsage.inputTokens;
          usage.outputTokens = event.totalUsage.outputTokens;
        }
        break;
      case "backend-log":
      case "agent-event":
        // Useful for diagnostics, but far too noisy for the primary task
        // transcript. Raw events remain available from the durable API.
        break;
    }
  });

  for (const approval of approvals.values()) {
    nodeFor(approval.nodeId).status = "waiting_approval";
  }
  const nodeList = [...nodes.values()];
  const activeNode = [...nodeList]
    .reverse()
    .find((node) => node.status === "waiting_hook" || node.status === "waiting_approval" || node.status === "running");
  const status: TaskDisplayStatus =
    recordStatus === "stopped" || recordStatus === "interrupted"
      ? recordStatus
      : approvals.size > 0
        ? "waiting_approval"
        : runEndStatus ?? (recordStatus === "running" ? "running" : recordStatus);

  return {
    status,
    nodes: nodeList,
    timeline,
    approvals: [...approvals.values()],
    sessions: [...sessions.values()],
    activeNode,
    usage,
    context,
    finalOutput,
  };
}
