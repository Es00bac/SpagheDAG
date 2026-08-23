import { loadConfig } from "../config.js";
import type { RunRequest, RunResult } from "../types.js";
import type { Provider } from "./base.js";
import { runClaudeLike } from "./claude.js";

export const GLM_MODELS = ["glm-5.3", "glm-5-turbo", "glm-4.7"];

/**
 * GLM rides the claude CLI in --bare mode (OAuth/keychain are never read in
 * --bare, per `claude --help`), pointed at z.ai via per-process env vars.
 * Only the API key from data/config.json (glm.apiKey) is used — the user's
 * Max OAuth is never touched.
 */
export const glmProvider: Provider = {
  id: "glm",
  models: GLM_MODELS,
  async run(req: RunRequest): Promise<RunResult> {
    const apiKey = loadConfig().glm.apiKey;
    if (!apiKey) {
      return {
        status: "error",
        text: "",
        usage: { inputTokens: 0, outputTokens: 0 },
        error: "glm.apiKey not configured in data/config.json",
      };
    }
    return runClaudeLike(
      {
        id: "glm",
        models: GLM_MODELS,
        // NOTE: contract's example omits --verbose, but claude requires it
        // together with --output-format stream-json.
        extraArgs: ["--bare"],
        env: {
          ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
          ANTHROPIC_AUTH_TOKEN: apiKey,
        },
      },
      req,
    );
  },
};
