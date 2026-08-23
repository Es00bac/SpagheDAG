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

export const CODEX_MODELS = [
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
];

/**
 * codex 0.147.0, verified against `codex exec --help`:
 *  - DEVIATION from contract: `--full-auto` no longer exists. Closest modern
 *    equivalent is `-s workspace-write` (sandboxed, non-interactive exec auto-
 *    approves inside the sandbox). `--skip-git-repo-check` so runs work in
 *    any cwd. `--dangerously-bypass-approvals-and-sandbox` was rejected as
 *    too risky for a local tool.
 *  - `--json` prints JSONL events on stdout:
 *    {"type":"item.updated"/"item.completed","item":{"type":"agent_message","text":...}}
 *    {"type":"turn.completed","usage":{"input_tokens":...,"output_tokens":...}}
 *    (older builds used {"msg":{"type":"agent_message(_delta)"}}; both handled).
 *  - effort: `-c model_reasoning_effort="<e>"` per contract (`-c` verified).
 *  - legacy model calls are ephemeral and ignore the user's Codex config. The
 *    ACP runtime is the integration surface for user plugins/MCP/session state;
 *    loading those again in a one-shot model transport makes unrelated MCP
 *    startup failures poison an otherwise valid response.
 */
async function run(req: RunRequest): Promise<RunResult> {
  const args = [
    "exec",
    "--ignore-user-config",
    "--ephemeral",
    "-m",
    req.model,
    "--json",
    "--color",
    "never",
    "-s",
    "workspace-write",
    "--skip-git-repo-check",
  ];
  if (req.effort) {
    args.push("-c", `model_reasoning_effort="${req.effort}"`);
  }
  args.push(req.prompt);

  const { lines, done } = spawnCli({
    cmd: "codex",
    args,
    cwd: req.cwd,
    promptVia: "argv",
    prompt: req.prompt,
    signal: req.signal,
  });

  const usage = emptyUsage();
  const usageKnown = { inputTokens: false, outputTokens: false };
  let text = "";
  let agentMsgLen = 0; // item.updated sends cumulative snapshots; emit suffixes only
  let limitSeen = false;
  let errorMsg: string | undefined;

  const emitAgentMessage = (full: string, final: boolean): void => {
    // final completes the snapshot; intermediate events may repeat prefixes.
    const from = final ? Math.min(agentMsgLen, full.length) : agentMsgLen;
    const delta = full.slice(from);
    agentMsgLen = Math.max(agentMsgLen, full.length);
    if (delta) {
      text += delta;
      req.onText(delta);
    }
  };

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
    const type = strField(obj, "type");

    if (type === "item.updated" || type === "item.completed") {
      const item = obj.item as Record<string, unknown> | undefined;
      if (item && item.type === "agent_message" && typeof item.text === "string") {
        emitAgentMessage(item.text, type === "item.completed");
      }
    } else if (type === "response_item" || type === "event_msg") {
      // Legacy envelope.
      const msgType = strField(obj, "msg", "type");
      if (msgType === "agent_message") {
        const m = strField(obj, "msg", "message");
        if (m) {
          text += m;
          req.onText(m);
        }
      } else if (msgType === "agent_message_delta") {
        const d = strField(obj, "msg", "delta");
        if (d) {
          text += d;
          req.onText(d);
        }
      }
    } else if (type === "turn.completed") {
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
    } else if (type === "turn.failed" || type === "error") {
      errorMsg =
        strField(obj, "error", "message") ?? strField(obj, "message") ?? `codex ${type}`;
    }
  }

  const { code, stderrTail, killed } = await done;

  if (killed || req.signal.aborted) {
    return { status: "error", text, usage, usageKnown, error: "aborted" };
  }
  if (limitSeen || detectLimit(stderrTail) || (errorMsg !== undefined && detectLimit(errorMsg))) {
    return {
      status: "limit",
      text,
      usage,
      usageKnown,
      error: errorMsg ?? (stderrTail.trim() || "rate limit detected"),
    };
  }
  if (code !== 0 || errorMsg) {
    return {
      status: "error",
      text,
      usage,
      usageKnown,
      error: errorMsg ?? (stderrTail.trim() || `codex exited with code ${code}`),
    };
  }
  return { status: "ok", text, usage, usageKnown };
}

export const codexProvider: Provider = {
  id: "codex",
  models: CODEX_MODELS,
  run,
};
