import type { ProviderId } from "../types.js";
import { loadConfig } from "../config.js";

export type AcpBackendId = Exclude<ProviderId, "kimi-api">;

export interface AcpAdapterProfile {
  id: AcpBackendId;
  label: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  preferredAuthMethods: string[];
  source: "official" | "native" | "community";
  subscription: string;
  /** Host-audited extension contract; adapter capability metadata alone is not authority. */
  steeringContract: "claude_prompt_required_v1" | "unsupported";
}

function without(env: NodeJS.ProcessEnv, names: string[]): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const name of names) delete next[name];
  return next;
}

function commandFromEnv(name: string, fallback: string): string {
  const configured = process.env[name]?.trim();
  return configured || fallback;
}

/**
 * Adapter profiles intentionally keep authentication inside the vendor
 * harness. In particular, Claude and Codex profiles remove ambient API-key
 * overrides so a local subscription login cannot silently turn into metered
 * API traffic.
 */
export function getAcpAdapterProfile(id: AcpBackendId): AcpAdapterProfile {
  switch (id) {
    case "codex":
      return {
        id,
        label: "Codex ACP",
        command: commandFromEnv("SPAGHEDAG_CODEX_ACP_COMMAND", "npx"),
        args: ["-y", "@agentclientprotocol/codex-acp@1.6.2"],
        env: without(process.env, ["OPENAI_API_KEY", "CODEX_API_KEY"]),
        preferredAuthMethods: ["chat-gpt", "chat-gpt-device-code", "agent"],
        source: "official",
        subscription: "ChatGPT / Codex",
        steeringContract: "unsupported",
      };
    case "claude":
      return {
        id,
        label: "Claude Agent ACP",
        command: commandFromEnv("SPAGHEDAG_CLAUDE_ACP_COMMAND", "npx"),
        args: ["-y", "@agentclientprotocol/claude-agent-acp@0.70.0"],
        env: {
          ...without(process.env, [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_SAFE_MODE",
          ]),
          // SpagheDAG freezes instructions, Skills, plugins, and MCP at task
          // admission. Claude safe mode cannot be used here because it also
          // disables the task-frozen MCP servers. The ACP runtime instead
          // supplies Claude's session-scoped `settingSources: []` metadata,
          // which excludes ambient filesystem customizations without removing
          // the client-provided session configuration.
        },
        preferredAuthMethods: ["agent", "claude-login", "subscription"],
        source: "official",
        subscription: "Claude Max",
        // An operator command override may point at any binary/version. Never
        // inherit the audited fail-closed contract from the backend label.
        steeringContract: process.env.SPAGHEDAG_CLAUDE_ACP_COMMAND?.trim()
          ? "unsupported"
          : "claude_prompt_required_v1",
      };
    case "kimi":
      return {
        id,
        label: "Kimi ACP",
        command: commandFromEnv("SPAGHEDAG_KIMI_ACP_COMMAND", "kimi"),
        args: ["acp"],
        env: without(process.env, ["MOONSHOT_API_KEY", "KIMI_API_KEY"]),
        preferredAuthMethods: ["agent", "oauth", "kimi-code"],
        source: "native",
        subscription: "Kimi Code membership",
        steeringContract: "unsupported",
      };
    case "glm": {
      const apiKey = loadConfig().glm.apiKey;
      return {
        id,
        label: "GLM ACP Agent",
        command: commandFromEnv("SPAGHEDAG_GLM_ACP_COMMAND", "npx"),
        args: ["-y", "glm-acp-agent@1.6.0"],
        env: {
          ...without(process.env, ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]),
          ...(apiKey ? { Z_AI_API_KEY: apiKey } : {}),
        },
        preferredAuthMethods: ["agent", "env_var"],
        source: "community",
        subscription: "Z.AI GLM Coding Plan",
        steeringContract: "unsupported",
      };
    }
  }
}

export function listAcpAdapterProfiles(): Array<Omit<AcpAdapterProfile, "env" | "steeringContract"> & { configured: boolean }> {
  return (["codex", "claude", "kimi", "glm"] as const).map((id) => {
    const profile = getAcpAdapterProfile(id);
    const configured = id === "glm" ? Boolean(loadConfig().glm.apiKey) : true;
    const { env: _env, steeringContract: _steeringContract, ...safe } = profile;
    return { ...safe, configured };
  });
}
