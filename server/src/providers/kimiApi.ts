import type { RunRequest, RunResult } from "../types.js";
import { loadConfig } from "../config.js";
import { detectLimit, emptyUsage, type Provider } from "./base.js";

/**
 * Direct-HTTP Kimi provider (OpenAI-compatible endpoint, api.kimi.com/coding/v1).
 *
 * Unlike the `kimi` CLI provider this runs plain chat completions — no agentic
 * tool harness — but in exchange it:
 *  - never hits the CLI's prompt-mode permission restrictions (`-p` rejects
 *    `--auto`/`--yolo` on kimi 0.37.2),
 *  - reports real token usage incl. reasoning/cached tokens (the CLI's
 *    stream-json prompt mode emits none),
 *  - supports effort via `reasoning_effort`.
 *
 * Use it for tool-less nodes (classify, review, plan, merge drafting). Use the
 * `kimi` CLI provider when a node needs to touch the filesystem/shell.
 * Key comes from data/config.json `kimi.apiKey` (same coding-plan quota as the
 * OAuth CLI login).
 */
export const KIMI_API_MODELS = [
  "k3-256k",
  "k3",
  "kimi-for-coding",
  "kimi-for-coding-highspeed",
];

interface SseChunk {
  choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export async function runKimiApi(req: RunRequest): Promise<RunResult> {
  const cfg = loadConfig().kimi;
  const usage = emptyUsage();
  const usageKnown = { inputTokens: false, outputTokens: false };
  if (!cfg.apiKey) {
    return { status: "error", text: "", usage, error: "kimi.apiKey missing in data/config.json" };
  }

  const body: Record<string, unknown> = {
    model: req.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      ...(req.role ? [{ role: "system", content: req.role }] : []),
      { role: "user", content: req.prompt },
    ],
  };
  if (req.effort) body.reasoning_effort = req.effort;

  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: req.signal.aborted ? "error" : detectLimit(msg) ? "limit" : "error",
      text: "",
      usage,
      error: msg,
    };
  }

  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => "")).slice(0, 1024);
    const limited = res.status === 429 || detectLimit(detail);
    return {
      status: limited ? "limit" : "error",
      text: "",
      usage,
      error: `kimi api HTTP ${res.status}: ${detail}`,
    };
  }

  // Parse SSE stream: "data: {json}" lines, terminated by "data: [DONE]".
  let text = "";
  let sseBuf = "";
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = sseBuf.indexOf("\n")) >= 0) {
        const line = sseBuf.slice(0, nl).trim();
        sseBuf = sseBuf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let chunk: SseChunk;
        try {
          chunk = JSON.parse(payload) as SseChunk;
        } catch {
          continue;
        }
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) {
          text += delta;
          req.onText(delta);
        }
        if (chunk.usage) {
          if (chunk.usage.prompt_tokens !== undefined) {
            usage.inputTokens = chunk.usage.prompt_tokens;
            usageKnown.inputTokens = true;
          }
          if (chunk.usage.completion_tokens !== undefined) {
            usage.outputTokens = chunk.usage.completion_tokens;
            usageKnown.outputTokens = true;
          }
        }
      }
    }
  } catch (err) {
    if (req.signal.aborted) return { status: "error", text, usage, usageKnown, error: "aborted" };
    const msg = err instanceof Error ? err.message : String(err);
    return { status: detectLimit(msg) ? "limit" : "error", text, usage, usageKnown, error: msg };
  }

  if (!text) return { status: "error", text, usage, usageKnown, error: "no assistant output" };
  return { status: "ok", text, usage, usageKnown };
}

export const kimiApiProvider: Provider = {
  id: "kimi-api",
  models: KIMI_API_MODELS,
  run: runKimiApi,
};
