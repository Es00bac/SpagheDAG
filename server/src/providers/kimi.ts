import type { RunRequest, RunResult } from "../types.js";
import {
  detectLimit,
  emptyUsage,
  numField,
  parseJsonLine,
  spawnCli,
  strField,
  type Provider,
} from "./base.js";

export const KIMI_MODELS = [
  "kimi-code/k3-256k",
  "kimi-code/k3",
  "kimi-code/kimi-for-coding",
  "kimi-code/kimi-for-coding-highspeed",
];

/**
 * kimi-code 0.37.2, verified against `kimi --help` and a live run:
 *  - `-p <prompt> -m <alias> --output-format stream-json` works.
 *  - DEVIATION from contract: `--auto` (and `-y/--yolo`) CANNOT be combined
 *    with `-p` ("Cannot combine --prompt with --auto"), so they are dropped;
 *    prompt mode runs in the CLI's default permission mode.
 *  - stream-json lines look like {"role":"assistant","content":"..."} plus
 *    {"role":"meta","type":"..."} bookkeeping. There is no `-c` config flag
 *    for effort (kimi's `-c` means --continue), so `effort` is ignored
 *    (contract allows best-effort).
 */
async function run(req: RunRequest): Promise<RunResult> {
  const args = ["-p", req.prompt, "-m", req.model, "--output-format", "stream-json"];

  const { lines, done } = spawnCli({
    cmd: "kimi",
    args,
    cwd: req.cwd,
    promptVia: "argv",
    prompt: req.prompt,
    signal: req.signal,
  });

  const usage = emptyUsage();
  const usageKnown = { inputTokens: false, outputTokens: false };
  let text = "";
  let limitSeen = false;

  for await (const { stream, line } of lines) {
    if (stream === "stderr") {
      if (detectLimit(line)) limitSeen = true;
      continue;
    }
    const obj = parseJsonLine(line);
    if (!obj) {
      if (line.trim()) {
        text += line + "\n";
        req.onText(line + "\n");
      }
      continue;
    }
    const role = strField(obj, "role");
    const content = obj.content;
    if (role === "assistant") {
      if (typeof content === "string" && content) {
        text += content;
        req.onText(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === "object" && part !== null) {
            const t = (part as Record<string, unknown>).text;
            if (typeof t === "string" && t) {
              text += t;
              req.onText(t);
            }
          }
        }
      }
    }
    // Usage, if the CLI emits it on any meta line.
    const inTok =
      numField(obj, "usage", "input_tokens") ?? numField(obj, "usage", "inputTokens");
    const outTok =
      numField(obj, "usage", "output_tokens") ?? numField(obj, "usage", "outputTokens");
    if (inTok !== undefined) {
      usage.inputTokens = inTok;
      usageKnown.inputTokens = true;
    }
    if (outTok !== undefined) {
      usage.outputTokens = outTok;
      usageKnown.outputTokens = true;
    }
  }

  const { code, stderrTail, killed } = await done;

  if (killed || req.signal.aborted) {
    return { status: "error", text, usage, usageKnown, error: "aborted" };
  }
  if (limitSeen || detectLimit(stderrTail)) {
    return { status: "limit", text, usage, usageKnown, error: stderrTail.trim() || "rate limit detected" };
  }
  if (code !== 0) {
    return {
      status: "error",
      text,
      usage,
      usageKnown,
      error: stderrTail.trim() || `kimi exited with code ${code}`,
    };
  }
  return { status: "ok", text, usage, usageKnown };
}

export const kimiProvider: Provider = {
  id: "kimi",
  models: KIMI_MODELS,
  run,
};
