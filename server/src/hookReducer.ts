import { canonicalJson, sha256 } from "./runtimeJournal.js";
import type {
  HookDecisionEvidence,
  HookJsonValue,
  PluginHookOutput,
  PluginLifecycleEvent,
  TaskHookPlanEntry,
} from "./types.js";

export interface HookReducerRun {
  entry: Pick<TaskHookPlanEntry, "frozenOrder" | "required">;
  output?: PluginHookOutput;
  failed: boolean;
  taskStopped?: boolean;
}

export interface HookReduction {
  evidence: HookDecisionEvidence;
  privateDecision: {
    contexts: string[];
    effectiveInput: HookJsonValue;
    continuation?: string;
    denyReasons?: string[];
    taskStopped?: boolean;
  };
  effectiveInput: HookJsonValue;
  contexts: string[];
  continuation?: string;
  needsOperator: boolean;
  allowed: boolean;
}

/** Versioned pure reducer shared by live execution and startup recovery. */
export function reduceHookCohort(input: {
  event: PluginLifecycleEvent;
  originalInput: HookJsonValue;
  originalInputSha256?: string;
  outputs: HookReducerRun[];
  maxContextBytes: number;
}): HookReduction {
  const ordered = [...input.outputs].sort((left, right) => left.entry.frozenOrder - right.entry.frozenOrder);
  const taskStopped = ordered.some((item) => item.taskStopped);
  const failedRequiredRun = ordered.some((item) => item.failed && item.entry.required);
  const failedAdvisoryRun = ordered.some((item) => item.failed && !item.entry.required);
  const successful = ordered.filter((item): item is HookReducerRun & { output: PluginHookOutput } => !!item.output);
  const values = successful.map((item) => item.output);
  const denials = values.filter((item): item is Extract<PluginHookOutput, { action: "deny" }> => item.action === "deny");
  const contextOutputs = successful.filter((item): item is HookReducerRun & {
    output: Extract<PluginHookOutput, { action: "add_context" }>;
  } => item.output.action === "add_context");
  const candidateContexts = contextOutputs.map((item) => item.output.context);
  const candidateContextBytes = candidateContexts.reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);
  const contextOverflow = candidateContextBytes > input.maxContextBytes;
  const requiredContextOverflow = contextOverflow && contextOutputs.some((item) => item.entry.required);
  const replacements = values.filter((item): item is Extract<PluginHookOutput, { action: "replace_input" }> => item.action === "replace_input");
  const replacementDigests = new Map(replacements.map((item) => [sha256(canonicalJson(item.input)), item.input]));
  const continuations = values.filter((item): item is Extract<PluginHookOutput, { action: "continue" }> => item.action === "continue");
  const continuationDigests = new Map(continuations.map((item) => [sha256(Buffer.from(item.prompt, "utf8")), item.prompt]));
  const replacementConflict = replacementDigests.size > 1;
  const continuationConflict = continuationDigests.size > 1;
  const conflict = replacementConflict || continuationConflict;
  const requiredFailure = !taskStopped && (failedRequiredRun || requiredContextOverflow);
  const controlsDiscarded = taskStopped || requiredFailure || conflict || denials.length > 0 || contextOverflow;
  const contexts = controlsDiscarded ? [] : candidateContexts;
  const permission = taskStopped
    ? input.event === "PermissionRequest" ? "abstain" as const : "not_applicable" as const
    : denials.length > 0 ? "deny" as const
      : values.some((item) => item.action === "allow") ? "allow" as const
        : input.event === "PermissionRequest" ? "abstain" as const : "not_applicable" as const;
  const effectiveInput = !controlsDiscarded && replacementDigests.size === 1
    ? [...replacementDigests.values()][0]!
    : input.originalInput;
  const continuation = !controlsDiscarded && continuationDigests.size === 1
    ? [...continuationDigests.values()][0]!
    : undefined;
  // The frozen reducer contract gives a definitive deny precedence over a
  // sibling failure. The failure remains visible in evidence, but it cannot
  // turn an already-denied effect into an operator-commandable ambiguity.
  const needsOperator = requiredFailure && denials.length === 0;
  const allowed = !taskStopped && !needsOperator && !conflict && denials.length === 0;
  const outcome = taskStopped ? "observed" as const
    : denials.length > 0 ? "denied" as const
      : needsOperator ? "needs_operator" as const
      : conflict ? "conflict" as const
        : continuation ? "continued" as const
            : replacementDigests.size === 1 || contexts.length > 0 ? "modified" as const
              : permission === "allow" ? "allowed" as const : "observed" as const;
  const contextBytes = contexts.reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);
  const computedOriginalInputSha256 = sha256(canonicalJson(input.originalInput));
  if (input.originalInputSha256 && input.originalInputSha256 !== computedOriginalInputSha256) {
    throw new Error("hook_original_input_digest_mismatch");
  }
  const effectiveInputSha256 = sha256(canonicalJson(effectiveInput));
  const evidence: HookDecisionEvidence = {
    reducerVersion: "spaghedag.hook-reducer/1",
    outcome,
    permission,
    contextCount: contexts.length,
    ...(contexts.length > 0 ? { contextSha256: sha256(canonicalJson(contexts)) } : {}),
    contextBytes,
    ...(!controlsDiscarded && replacementDigests.size === 1 ? {
      replacementSha256: [...replacementDigests.keys()][0],
      replacementBytes: Buffer.byteLength(canonicalJson(effectiveInput), "utf8"),
    } : {}),
    ...(continuation ? {
      continuationSha256: [...continuationDigests.keys()][0],
      continuationBytes: Buffer.byteLength(continuation, "utf8"),
    } : {}),
    continuationConsumed: false,
    originalInputSha256: computedOriginalInputSha256,
    effectiveInputSha256,
    requiredFailure,
    reason: taskStopped ? "hook_task_stopped"
      : denials.length > 0 ? "hook_denied"
        : needsOperator ? (requiredContextOverflow ? "required_hook_context_limit" : "required_hook_failed_or_uncertain")
          : continuationConflict ? "hook_continuation_conflict"
          : replacementConflict ? "hook_modify_conflict"
            : contextOverflow ? "advisory_hook_context_limit_discarded"
                : failedAdvisoryRun ? "advisory_hook_failure_fail_open"
                  : "hook_reducer_settled",
  };
  return {
    evidence,
    privateDecision: {
      contexts,
      effectiveInput,
      ...(continuation ? { continuation } : {}),
      ...(denials.length > 0 ? { denyReasons: denials.map((item) => item.reason) } : {}),
      ...(taskStopped ? { taskStopped: true } : {}),
    },
    effectiveInput,
    contexts,
    ...(continuation ? { continuation } : {}),
    needsOperator,
    allowed,
  };
}
