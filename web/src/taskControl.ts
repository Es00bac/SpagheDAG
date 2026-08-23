import type {
  PromptQueueItemView,
  PromptEnqueueResult,
  PromptQueueStatus,
  TaskControlView,
  TaskQueueAdmission,
  TaskQueueMode,
  TaskTurnDispatchState,
  TaskTurnSteerResult,
  TaskTurnSteerTarget,
  TaskTurnSteerUnavailableReason,
  TaskTurnStatus,
  TaskTurnView,
  WsEvent,
} from "./types";

const QUEUE_MODES = new Set<TaskQueueMode>(["running", "paused"]);
const ADMISSION_STATES = new Set<TaskQueueAdmission>(["eligible", "paused", "blocked"]);
const QUEUE_STATUSES = new Set<PromptQueueStatus>([
  "queued",
  "admitted",
  "running",
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
]);
const TURN_STATUSES = new Set<TaskTurnStatus>([
  "admitted",
  "dispatching",
  "running",
  "waiting_approval",
  "waiting_hook",
  "cancelling",
  "succeeded",
  "failed",
  "interrupted",
]);
const DISPATCH_STATES = new Set<TaskTurnDispatchState>([
  "not_dispatched",
  "in_flight",
  "settled",
  "uncertain",
]);
const PROVIDERS = new Set(["claude", "codex", "kimi", "kimi-api", "glm"]);
const STEER_MODES = new Set<TaskTurnSteerTarget["mode"]>(["immediate", "unsupported"]);
const STEER_AVAILABILITY = new Set<TaskTurnSteerTarget["availability"]>(["ready", "busy", "unsupported"]);
const STEER_UNAVAILABLE_REASONS = new Set<TaskTurnSteerUnavailableReason>([
  "steer_in_flight",
  "capability_not_advertised",
  "adapter_not_fail_closed",
]);
const SHA256 = /^[a-f\d]{64}$/i;
const UNSAFE_OPERATOR_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const STEER_EFFECTIVE_PROMPT_FIELDS = [
  "hookActivationId",
  "effectivePromptSha256",
  "effectivePromptBytes",
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function safeOperatorText(value: unknown): value is string {
  return text(value) && !UNSAFE_OPERATOR_TEXT.test(value);
}

function natural(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function invalid(detail: string): never {
  throw new Error(`server returned invalid task control: ${detail}`);
}

function exact(value: Record<string, unknown>, keys: readonly string[], detail: string): void {
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) invalid(`${detail} contains unsupported field ${extra}`);
}

function validateSteerEffectivePromptEvidence(
  value: Record<string, unknown>,
  label: string,
  allowed: boolean,
): boolean {
  const present = STEER_EFFECTIVE_PROMPT_FIELDS.filter((field) => value[field] !== undefined);
  if (!allowed && present.length > 0) {
    invalid(`${label} cannot carry post-hook effective prompt evidence`);
  }
  if (present.length !== 0 && present.length !== STEER_EFFECTIVE_PROMPT_FIELDS.length) {
    invalid(`${label} effective prompt evidence must be all-or-none`);
  }
  if (present.length === 0) return false;
  if (!safeOperatorText(value.hookActivationId)) {
    invalid(`${label} has an invalid hook activation ID`);
  }
  if (typeof value.effectivePromptSha256 !== "string" || !SHA256.test(value.effectivePromptSha256)) {
    invalid(`${label} has an invalid effective prompt digest`);
  }
  if (!natural(value.effectivePromptBytes)) {
    invalid(`${label} has an invalid effective prompt byte count`);
  }
  return true;
}

function parseQueueItem(value: unknown, index: number): PromptQueueItemView {
  const item = record(value);
  const label = `queue item ${index + 1}`;
  if (!item || !text(item.queueItemId)) invalid(`${label} has no queue item ID`);
  if (!natural(item.ordinal) || (item.ordinal as number) < 1) invalid(`${label} has an invalid ordinal`);
  if (item.position !== undefined && (!natural(item.position) || (item.position as number) < 1)) {
    invalid(`${label} has an invalid FIFO position`);
  }
  if (!text(item.nodeId) || typeof item.prompt !== "string" || !text(item.promptSha256)) {
    invalid(`${label} has invalid frozen prompt evidence`);
  }
  if (!stringList(item.referenceIds) || !stringList(item.extensionInvocationIds)) {
    invalid(`${label} has invalid frozen context evidence`);
  }
  if (item.extensionImplicit !== "allow" && item.extensionImplicit !== "deny") {
    invalid(`${label} has an invalid implicit-extension policy`);
  }
  if (!QUEUE_STATUSES.has(item.status as PromptQueueStatus)) invalid(`${label} has an invalid status`);
  if (item.admittedTurnId !== undefined && !text(item.admittedTurnId)) invalid(`${label} has an invalid admitted turn ID`);
  if (!text(item.createdByCommandId) || !timestamp(item.createdAt) || !timestamp(item.updatedAt)) {
    invalid(`${label} has invalid durable provenance`);
  }
  for (const field of ["contextRevisionId", "goalId"] as const) {
    if (item[field] !== undefined && !text(item[field])) invalid(`${label} has an invalid ${field}`);
  }
  return item as unknown as PromptQueueItemView;
}

function parseTurn(value: unknown): TaskTurnView {
  const turn = record(value);
  if (!turn || !text(turn.turnId)) invalid("active turn has no turn ID");
  exact(turn, ["turnId", "ordinal", "queueItemId", "nodeId", "generation", "status", "dispatchState", "promptSha256", "provider", "model", "effort", "contextRevisionId", "goalId", "hookActivationId", "startSeq", "endSeq", "startedAt", "endedAt", "reason"], "active turn");
  if (!natural(turn.ordinal) || (turn.ordinal as number) < 1) invalid("active turn has an invalid ordinal");
  if (turn.queueItemId !== undefined && !text(turn.queueItemId)) invalid("active turn has an invalid queue item ID");
  if (!text(turn.nodeId) || !natural(turn.generation) || !text(turn.promptSha256)) {
    invalid("active turn has invalid generation or prompt evidence");
  }
  if (!TURN_STATUSES.has(turn.status as TaskTurnStatus)) invalid("active turn has an invalid status");
  if (!DISPATCH_STATES.has(turn.dispatchState as TaskTurnDispatchState)) invalid("active turn has an invalid dispatch state");
  for (const field of ["provider", "model", "effort", "reason"] as const) {
    if (turn[field] !== undefined && typeof turn[field] !== "string") invalid(`active turn has an invalid ${field}`);
  }
  for (const field of ["contextRevisionId", "goalId", "hookActivationId"] as const) {
    if (turn[field] !== undefined && !text(turn[field])) invalid(`active turn has an invalid ${field}`);
  }
  for (const field of ["startSeq", "endSeq"] as const) {
    if (turn[field] !== undefined && !natural(turn[field])) invalid(`active turn has an invalid ${field}`);
  }
  for (const field of ["startedAt", "endedAt"] as const) {
    if (turn[field] !== undefined && !timestamp(turn[field])) invalid(`active turn has an invalid ${field}`);
  }
  return turn as unknown as TaskTurnView;
}

function parseSteerTarget(value: unknown, index: number): TaskTurnSteerTarget {
  const target = record(value);
  const label = `steer target ${index + 1}`;
  if (!target || !text(target.turnId) || !text(target.nodeId)) invalid(`${label} has invalid turn or node identity`);
  exact(target, [
    "turnId",
    "nodeId",
    "backend",
    "sessionId",
    "dispatchId",
    "generation",
    "mode",
    "availability",
    "reason",
  ], label);
  if (!PROVIDERS.has(String(target.backend))) invalid(`${label} has an invalid backend`);
  if (!text(target.sessionId) || !text(target.dispatchId) || !natural(target.generation)) {
    invalid(`${label} has invalid live dispatch evidence`);
  }
  if (!STEER_MODES.has(target.mode as TaskTurnSteerTarget["mode"])) invalid(`${label} has an invalid mode`);
  if (!STEER_AVAILABILITY.has(target.availability as TaskTurnSteerTarget["availability"])) {
    invalid(`${label} has invalid availability`);
  }
  if (target.reason !== undefined && !STEER_UNAVAILABLE_REASONS.has(target.reason as TaskTurnSteerUnavailableReason)) {
    invalid(`${label} has an invalid unavailability reason`);
  }
  if (target.availability === "ready" && target.mode !== "immediate") {
    invalid(`${label} claims readiness without immediate steering`);
  }
  return target as unknown as TaskTurnSteerTarget;
}

export function parseTaskControlView(value: unknown, expectedTaskId: string): TaskControlView {
  const control = record(value);
  if (!control || control.protocol !== "spaghedag.task-control" || control.version !== 1) {
    invalid("unsupported protocol");
  }
  exact(control, ["protocol", "version", "taskId", "taskRevision", "queue", "activeTurn", "hookBlock", "steerTargets", "capabilities", "updatedAt"], "task control");
  if (control.taskId !== expectedTaskId) invalid("task ID does not match the selected task");
  if (!natural(control.taskRevision)) invalid("task revision is invalid");
  const queue = record(control.queue);
  if (!queue || !QUEUE_MODES.has(queue.mode as TaskQueueMode)) invalid("queue mode is invalid");
  exact(queue, ["mode", "admission", "reason", "queued", "items"], "task queue");
  if (!ADMISSION_STATES.has(queue.admission as TaskQueueAdmission)) invalid("queue admission is invalid");
  if (queue.reason !== undefined && typeof queue.reason !== "string") invalid("queue block reason is invalid");
  if (!natural(queue.queued) || !Array.isArray(queue.items)) invalid("queue summary is invalid");
  const items = queue.items.map(parseQueueItem);
  if (new Set(items.map((item) => item.queueItemId)).size !== items.length) invalid("queue item IDs are not unique");
  if (!Array.isArray(control.steerTargets) || control.steerTargets.length > 32) invalid("steer targets are invalid or exceed the bounded limit");
  const steerTargets = control.steerTargets.map(parseSteerTarget);
  if (new Set(steerTargets.map((target) => `${target.turnId}\u0000${target.nodeId}`)).size !== steerTargets.length) {
    invalid("steer targets are ambiguous by turn and node identity");
  }
  const capabilities = record(control.capabilities);
  if (!capabilities || capabilities.queueItemEdit !== false) invalid("queue edit capability is invalid");
  exact(capabilities, ["queueItemEdit", "steerMode", "interruptMode", "sessionResume", "goalMode", "goalAutoDrive", "forkModes", "sharedWritableFork", "contextCompaction", "combinedRewind", "hookResolution"], "task control capabilities");
  if (!["immediate", "safe_boundary", "unsupported"].includes(String(capabilities.steerMode))) {
    invalid("steer capability is invalid");
  }
  const hasImmediateTarget = steerTargets.some((target) =>
    target.mode === "immediate" && (target.availability === "ready" || target.availability === "busy"));
  if ((capabilities.steerMode === "immediate") !== hasImmediateTarget) {
    invalid("steer capability does not match the authoritative live targets");
  }
  if (!["turn_native", "session_cancel", "unsupported"].includes(String(capabilities.interruptMode))) {
    invalid("interrupt capability is invalid");
  }
  if (!["native", "replay", "unsupported"].includes(String(capabilities.sessionResume))) {
    invalid("session resume capability is invalid");
  }
  if (capabilities.goalMode !== "host_bound" || capabilities.goalAutoDrive !== "unsupported") {
    invalid("goal capability is invalid");
  }
  if (!Array.isArray(capabilities.forkModes)
    || !capabilities.forkModes.every((mode) => mode === "isolated_git_worktree")
    || capabilities.sharedWritableFork !== false) {
    invalid("fork capability is invalid");
  }
  if (!["manual_fresh_replay", "unsupported"].includes(String(capabilities.contextCompaction))
    || capabilities.combinedRewind !== false) {
    invalid("context capability is invalid");
  }
  if (capabilities.hookResolution !== "task_stop_only") invalid("hook resolution capability is invalid");
  const activeTurn = control.activeTurn === undefined ? undefined : parseTurn(control.activeTurn);
  let hookBlock: TaskControlView["hookBlock"];
  if (control.hookBlock !== undefined) {
    const block = record(control.hookBlock);
    if (!block) invalid("hook block must be an object");
    exact(block, ["activationId", "event", "reason", "resolution"], "hook block");
    const hookEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd", "PostToolUseFailure", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop"];
    if (!safeOperatorText(block.activationId) || !hookEvents.includes(String(block.event)) || !safeOperatorText(block.reason) || block.resolution !== "task_stop_only") invalid("hook block identity or resolution is invalid");
    hookBlock = block as unknown as NonNullable<TaskControlView["hookBlock"]>;
  }
  if (hookBlock) {
    if (!activeTurn || activeTurn.status !== "waiting_hook" || activeTurn.hookActivationId !== hookBlock.activationId || queue.admission !== "blocked") invalid("hook block does not match the exact waiting turn and blocked queue");
  } else if (activeTurn?.status === "waiting_hook" || activeTurn?.hookActivationId !== undefined) {
    invalid("waiting hook turn has no exact task-stop-only block evidence");
  }
  if (!timestamp(control.updatedAt)) invalid("updated timestamp is invalid");
  return {
    protocol: "spaghedag.task-control",
    version: 1,
    taskId: expectedTaskId,
    taskRevision: control.taskRevision as number,
    queue: {
      mode: queue.mode as TaskQueueMode,
      admission: queue.admission as TaskQueueAdmission,
      ...(queue.reason !== undefined ? { reason: queue.reason as string } : {}),
      queued: queue.queued as number,
      items,
    },
    ...(activeTurn ? { activeTurn } : {}),
    ...(hookBlock ? { hookBlock } : {}),
    steerTargets,
    capabilities: capabilities as unknown as TaskControlView["capabilities"],
    updatedAt: control.updatedAt as number,
  };
}

export function parseTaskTurnSteerResult(
  value: unknown,
  expected: Pick<TaskTurnSteerTarget, "turnId" | "nodeId"> & { promptBytes?: number },
): TaskTurnSteerResult {
  const result = record(value);
  if (!result || result.turnId !== expected.turnId || result.nodeId !== expected.nodeId) {
    invalid("steer receipt does not match the exact target turn and node");
  }
  exact(result, [
    "turnId",
    "nodeId",
    "sessionId",
    "effectId",
    "promptSha256",
    "promptBytes",
    "outcome",
    "delivery",
    ...STEER_EFFECTIVE_PROMPT_FIELDS,
  ], "steer receipt");
  if (!text(result.sessionId) || !text(result.effectId) || typeof result.promptSha256 !== "string" || !SHA256.test(result.promptSha256)) {
    invalid("steer receipt has invalid effect or prompt evidence");
  }
  if (!natural(result.promptBytes) || (result.promptBytes as number) < 1 || (result.promptBytes as number) > 100_000) {
    invalid("steer receipt has an invalid prompt byte count");
  }
  if (expected.promptBytes !== undefined && result.promptBytes !== expected.promptBytes) {
    invalid("steer receipt prompt byte count does not match the submitted raw text");
  }
  if (result.outcome !== "injected" || result.delivery !== "adapter_accepted") {
    invalid("steer receipt overstates or omits adapter delivery evidence");
  }
  validateSteerEffectivePromptEvidence(result, "steer receipt", true);
  return result as unknown as TaskTurnSteerResult;
}

export function steerPromptIssue(value: string): string | undefined {
  const bytes = new TextEncoder().encode(value).byteLength;
  if (!value.trim()) return "Steer text must not be blank.";
  if (bytes > 100_000) return "Steer text exceeds the 100,000-byte UTF-8 limit.";
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    return "Steer text contains a forbidden control or bidirectional formatting character.";
  }
  return undefined;
}

export function steerComposerBlockReason(input: {
  referenceCount: number;
  explicitExtensionCount: number;
  recognizedExtensionAlias?: string;
  /** Queue-only policy; intentionally not a same-turn steer blocker. */
  implicitPolicy: "allow" | "deny";
}): string | undefined {
  if (input.referenceCount > 0) {
    return `Steer is raw text only. Remove ${input.referenceCount} staged context reference${input.referenceCount === 1 ? "" : "s"}, or choose Queue next.`;
  }
  if (input.explicitExtensionCount > 0) {
    return `Steer is raw text only. Remove ${input.explicitExtensionCount} explicit extension${input.explicitExtensionCount === 1 ? "" : "s"}, or choose Queue next.`;
  }
  if (input.recognizedExtensionAlias) {
    return `“${input.recognizedExtensionAlias}” is a recognized extension alias. Queue to deliver it, or remove the alias before steering.`;
  }
  return undefined;
}

export function parseTaskTurnControlEvent(value: unknown): Extract<WsEvent, { type: "turn-control" }> {
  const event = record(value);
  if (!event || event.type !== "turn-control" || !text(event.turnId) || !text(event.commandId) || !timestamp(event.ts)) {
    invalid("turn-control event has invalid identity evidence");
  }
  if (event.action === "interrupt-requested" || event.action === "interrupt-sent") {
    exact(event, ["type", "turnId", "action", "commandId", "ts"], "interrupt control event");
    return event as unknown as Extract<WsEvent, { type: "turn-control" }>;
  }
  if (!["steer-prepared", "steer-dispatched", "steer-injected", "steer-rejected", "steer-uncertain"].includes(String(event.action))) {
    invalid("turn-control event has an invalid action");
  }
  if (!text(event.nodeId) || typeof event.promptSha256 !== "string" || !SHA256.test(event.promptSha256)) {
    invalid("steer event has invalid target or prompt evidence");
  }
  if (!natural(event.promptBytes) || (event.promptBytes as number) < 1 || (event.promptBytes as number) > 100_000) {
    invalid("steer event has an invalid prompt byte count");
  }
  const dispatchFieldsValid = text(event.effectId) && text(event.sessionId) && PROVIDERS.has(String(event.backend));
  const effectiveFields = [...STEER_EFFECTIVE_PROMPT_FIELDS];
  if (event.action === "steer-prepared") {
    if (!dispatchFieldsValid) invalid(`${event.action} is missing dispatch evidence`);
    exact(event, ["type", "turnId", "action", "commandId", "nodeId", "promptSha256", "promptBytes", "effectId", "sessionId", "backend", "ts"], "steer dispatch event");
    validateSteerEffectivePromptEvidence(event, "steer-prepared event", false);
  } else if (event.action === "steer-dispatched") {
    if (!dispatchFieldsValid) invalid(`${event.action} is missing dispatch evidence`);
    exact(event, ["type", "turnId", "action", "commandId", "nodeId", "promptSha256", "promptBytes", "effectId", "sessionId", "backend", ...effectiveFields, "ts"], "steer dispatch event");
    validateSteerEffectivePromptEvidence(event, "steer-dispatched event", true);
  } else if (event.action === "steer-injected") {
    if (!dispatchFieldsValid || event.outcome !== "injected" || event.delivery !== "adapter_accepted") {
      invalid("steer-injected event overstates or omits adapter acceptance evidence");
    }
    exact(event, ["type", "turnId", "action", "commandId", "nodeId", "promptSha256", "promptBytes", "effectId", "sessionId", "backend", ...effectiveFields, "outcome", "delivery", "ts"], "steer injected event");
    validateSteerEffectivePromptEvidence(event, "steer-injected event", true);
  } else if (event.action === "steer-uncertain") {
    if (!dispatchFieldsValid || !text(event.reason)) invalid("steer-uncertain event is missing dispatch or reason evidence");
    exact(event, ["type", "turnId", "action", "commandId", "nodeId", "promptSha256", "promptBytes", "effectId", "sessionId", "backend", ...effectiveFields, "reason", "ts"], "steer uncertain event");
    validateSteerEffectivePromptEvidence(event, "steer-uncertain event", true);
  } else {
    if (!text(event.reason)) invalid("steer-rejected event has no reason");
    for (const field of ["effectId", "sessionId"] as const) {
      if (event[field] !== undefined && !text(event[field])) invalid(`steer-rejected event has an invalid ${field}`);
    }
    if (event.backend !== undefined && !PROVIDERS.has(String(event.backend))) invalid("steer-rejected event has an invalid backend");
    if (event.outcome !== undefined && event.outcome !== "promptRequired") invalid("steer-rejected event has an invalid outcome");
    exact(event, ["type", "turnId", "action", "commandId", "nodeId", "promptSha256", "promptBytes", "effectId", "sessionId", "backend", ...effectiveFields, "outcome", "reason", "ts"], "steer rejected event");
    validateSteerEffectivePromptEvidence(event, "steer-rejected event", true);
  }
  return event as unknown as Extract<WsEvent, { type: "turn-control" }>;
}

export function parsePromptEnqueueResult(value: unknown, expectedNodeId?: string): PromptEnqueueResult {
  const result = record(value);
  if (!result || !text(result.queueItemId)) invalid("enqueue receipt has no queue item ID");
  if (!natural(result.ordinal) || (result.ordinal as number) < 1) invalid("enqueue receipt has an invalid ordinal");
  if (!natural(result.position) || (result.position as number) < 1) invalid("enqueue receipt has an invalid FIFO position");
  if (result.status !== "queued") invalid("enqueue receipt has an invalid status");
  if (!text(result.nodeId) || (expectedNodeId && result.nodeId !== expectedNodeId)) {
    invalid("enqueue receipt does not match the exact target node");
  }
  if (!text(result.promptSha256) || !stringList(result.referenceIds) || !stringList(result.invocationIds)) {
    invalid("enqueue receipt has invalid frozen prompt or context evidence");
  }
  return result as unknown as PromptEnqueueResult;
}

export function isTaskControlEvent(event: WsEvent): boolean {
  return event.type === "prompt-queue"
    || event.type === "queue-state"
    || event.type === "turn-state"
    || event.type === "turn-control"
    || event.type === "hook-activation"
    || event.type === "turn-end";
}

/**
 * This terminal event closes only the orphaned turn identity. The durable
 * queue item was never dispatched and has been returned to FIFO, so clients
 * must reconcile task/control state instead of projecting an interrupted
 * task or treating the prompt as consumed.
 */
export function isCrashBeforeDispatchRequeue(
  event: WsEvent,
): event is Extract<WsEvent, { type: "turn-end" }> & { reason: "crash_before_dispatch_requeued" } {
  return event.type === "turn-end"
    && event.status === "interrupted"
    && event.reason === "crash_before_dispatch_requeued"
    && typeof event.queueItemId === "string"
    && event.queueItemId.length > 0;
}

export function queueAdmissionLabel(control: TaskControlView): string {
  if (control.queue.admission === "eligible") return "Ready to admit";
  if (control.queue.admission === "paused") return "Admissions paused";
  return "Admissions blocked";
}

/**
 * Frozen prompt text per queue item, from durable queue evidence. The
 * transcript uses this to render a queued follow-up as the operator's own
 * message before dispatch rewrites it.
 */
export function queuePromptIndex(control: TaskControlView | undefined): Map<string, string> {
  const index = new Map<string, string>();
  for (const item of control?.queue.items ?? []) {
    if (typeof item.prompt === "string" && item.prompt.trim()) index.set(item.queueItemId, item.prompt);
  }
  return index;
}

/**
 * Steer is offered only when a live target actually supports immediate
 * steering. A steerTargets list full of "unsupported" entries must render a
 * queue-only composer with a quiet hint — never a Steer toggle that wedges
 * the draft with "Steer target unavailable · nothing queues".
 */
export function steerToggleOffered(steerTargets: TaskTurnSteerTarget[]): boolean {
  return steerTargets.some((target) => target.mode === "immediate");
}

export function steerUnavailableHint(steerTargets: TaskTurnSteerTarget[]): string | undefined {
  return steerTargets.length > 0 && !steerToggleOffered(steerTargets)
    ? "same-turn steer unavailable"
    : undefined;
}

export function taskControlRunning(control: TaskControlView | undefined): boolean {
  return Boolean(control?.activeTurn);
}
