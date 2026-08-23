import type { ProviderId, RunRequest, RunResult } from "../types.js";
import {
  detectLimit,
  emptyUsage,
  numField,
  parseJsonLine,
  spawnCli,
  strField,
  type Provider,
} from "./base.js";

export const CLAUDE_MODELS = [
  "default",
  "opus[1m]",
  "claude-fable-5[1m]",
  "sonnet",
  "haiku",
];

export interface ClaudeLikeSpec {
  id: ProviderId;
  models: string[];
  // Extra argv (e.g. glm adds --bare); model name passed as --model <model>.
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * Shared runner for CLIs speaking the claude stream-json protocol
 * (claude itself, and glm via `claude --bare` with env overrides).
 *
 * Verified against claude v2.1.235 `--help`:
 *  - `-p <prompt>` non-interactive print mode
 *  - `--output-format stream-json` (requires `--verbose`)
 *  - `--include-partial-messages` yields real-time text deltas
 *  - `--effort <low|medium|high|xhigh|max>` is a native flag
 *    (deviation from contract, which suggested a prompt suffix — the native
 *    flag is strictly better).
 */
export async function runClaudeLike(
  spec: ClaudeLikeSpec,
  req: RunRequest,
): Promise<RunResult> {
  const args = [
    "-p",
    req.prompt,
    "--model",
    req.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--no-session-persistence",
    "--prompt-suggestions",
    "false",
    "--dangerously-skip-permissions",
    ...(spec.extraArgs ?? []),
  ];
  if (req.effort) args.push("--effort", req.effort);

  const { lines, done } = spawnCli({
    cmd: "claude",
    args,
    env: spec.env,
    cwd: req.cwd,
    promptVia: "argv",
    prompt: req.prompt,
    signal: req.signal,
  });

  const usage = emptyUsage();
  const usageKnown = { inputTokens: false, outputTokens: false };
  let text = "";
  let resultText: string | undefined;
  let sawPartial = false;
  let sawJson = false;
  let limitSeen = false;
  let errorMsg: string | undefined;

  for await (const { stream, line } of lines) {
    if (stream === "stderr") {
      if (detectLimit(line)) limitSeen = true;
      continue;
    }
    const obj = parseJsonLine(line);
    if (!obj) {
      // Graceful degrade: plain-text stdout.
      if (line.trim()) {
        text += line + "\n";
        req.onText(line + "\n");
      }
      continue;
    }
    sawJson = true;
    const type = strField(obj, "type");

    if (type === "stream_event") {
      const deltaType = strField(obj, "event", "delta", "type");
      if (deltaType === "text_delta") {
        const d = strField(obj, "event", "delta", "text");
        if (d) {
          sawPartial = true;
          text += d;
          req.onText(d);
        }
      }
    } else if (type === "assistant" && !sawPartial) {
      // Full assistant message (emitted when partials are unavailable).
      const message = obj.message as Record<string, unknown> | undefined;
      const content = message?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (
            typeof part === "object" &&
            part !== null &&
            (part as Record<string, unknown>).type === "text"
          ) {
            const t = (part as Record<string, unknown>).text;
            if (typeof t === "string" && t) {
              text += t;
              req.onText(t);
            }
          }
        }
      }
    } else if (type === "result") {
      resultText = strField(obj, "result");
      const inputTokens = numField(obj, "usage", "input_tokens");
      const outputTokens = numField(obj, "usage", "output_tokens");
      if (inputTokens !== undefined) {
        usage.inputTokens = inputTokens;
        usageKnown.inputTokens = true;
      }
      if (outputTokens !== undefined) {
        usage.outputTokens = outputTokens;
        usageKnown.outputTokens = true;
      }
      if (strField(obj, "subtype") !== "success") {
        const errs = obj.errors;
        if (Array.isArray(errs) && errs.length > 0) errorMsg = errs.map(String).join("; ");
        else errorMsg = strField(obj, "subtype") ?? "claude run failed";
      }
    }
  }

  const { code, stderrTail, killed } = await done;

  if (!text && resultText) {
    text = resultText;
    req.onText(resultText);
  }
  if (killed || req.signal.aborted) {
    return { status: "error", text, usage, usageKnown, error: "aborted" };
  }
  if (limitSeen || detectLimit(stderrTail) || (errorMsg !== undefined && detectLimit(errorMsg))) {
    return { status: "limit", text, usage, usageKnown, error: errorMsg ?? (stderrTail.trim() || "rate limit detected") };
  }
  if (code !== 0 || errorMsg) {
    return {
      status: "error",
      text,
      usage,
      usageKnown,
      error: errorMsg ?? (stderrTail.trim() || `claude exited with code ${code}`),
    };
  }
  if (sawJson && !text) {
    return { status: "error", text, usage, usageKnown, error: "no assistant output" };
  }
  return { status: "ok", text, usage, usageKnown };
}

export const claudeProvider: Provider = {
  id: "claude",
  models: CLAUDE_MODELS,
  run(req) {
    return runClaudeLike({ id: "claude", models: CLAUDE_MODELS }, req);
  },
};
