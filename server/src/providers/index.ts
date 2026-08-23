import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProviderId, ProviderInfo, RunRequest, RunResult } from "../types.js";
import type { Provider } from "./base.js";
import { claudeProvider } from "./claude.js";
import { codexProvider } from "./codex.js";
import { kimiProvider } from "./kimi.js";
import { kimiApiProvider } from "./kimiApi.js";
import { glmProvider } from "./glm.js";
import { loadConfig } from "../config.js";
import { capabilitiesFor } from "../capabilities.js";

const execFileP = promisify(execFile);

export const providers: Record<ProviderId, Provider> = {
  claude: claudeProvider,
  codex: codexProvider,
  kimi: kimiProvider,
  "kimi-api": kimiApiProvider,
  glm: glmProvider,
};

export function runProvider(req: RunRequest): Promise<RunResult> {
  return providers[req.provider].run(req);
}

// ---- cheap health/configured checks for GET /api/providers ----

async function probe(cmd: string, args: string[], timeoutMs = 5000): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileP(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
    });
    return `${stdout}\n${stderr}`;
  } catch {
    return undefined;
  }
}

type ProviderCheck = Pick<ProviderInfo, "configured" | "note">;

async function checkClaude(): Promise<ProviderCheck> {
  if ((await probe("which", ["claude"])) === undefined) {
    return { configured: false, note: "claude CLI not found on PATH" };
  }
  const out = await probe("claude", ["auth", "status"]);
  try {
    const parsed = JSON.parse(out ?? "") as { loggedIn?: boolean };
    return parsed.loggedIn
      ? { configured: true }
      : { configured: false, note: "claude auth status: not logged in" };
  } catch {
    return { configured: false, note: "could not parse `claude auth status`" };
  }
}

async function checkCodex(): Promise<ProviderCheck> {
  if ((await probe("which", ["codex"])) === undefined) {
    return { configured: false, note: "codex CLI not found on PATH" };
  }
  const out = await probe("codex", ["login", "status"]);
  return out && /logged in/i.test(out)
    ? { configured: true }
    : { configured: false, note: "codex login status: not logged in" };
}

async function checkKimi(): Promise<ProviderCheck> {
  if ((await probe("which", ["kimi"])) === undefined) {
    return { configured: false, note: "kimi CLI not found on PATH" };
  }
  const out = await probe("kimi", ["provider", "list"]);
  return out && /source=oauth|managed:kimi-code/i.test(out)
    ? { configured: true }
    : { configured: false, note: "kimi provider list: no oauth provider configured" };
}

function checkGlm(): ProviderCheck {
  return loadConfig().glm.apiKey
    ? { configured: true }
    : { configured: false, note: "glm.apiKey missing in data/config.json" };
}

function checkKimiApi(): ProviderCheck {
  return loadConfig().kimi.apiKey
    ? { configured: true }
    : { configured: false, note: "kimi.apiKey missing in data/config.json" };
}

// Cached for 30s so GET /api/providers stays fast; probes run in parallel.
const CACHE_TTL_MS = 30_000;
let cache: { at: number; info: ProviderInfo[] } | undefined;
let refreshInFlight: Promise<ProviderInfo[]> | undefined;

export async function getProviderInfo(force = false): Promise<ProviderInfo[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.info;
  if (!force && refreshInFlight) return refreshInFlight;
  const refresh = (async (): Promise<ProviderInfo[]> => {
    const [claude, codex, kimi] = await Promise.all([checkClaude(), checkCodex(), checkKimi()]);
    const entry = (id: ProviderId, check: ProviderCheck): ProviderInfo => {
      const modelProfiles = capabilitiesFor(id);
      return {
        id,
        models: modelProfiles.map((profile) => profile.id),
        reasoningLevels: [...new Set(modelProfiles.flatMap((profile) => profile.reasoningLevels))],
        modelProfiles,
        ...check,
      };
    };
    const info: ProviderInfo[] = [
      entry("claude", claude),
      entry("codex", codex),
      entry("kimi", kimi),
      entry("kimi-api", checkKimiApi()),
      entry("glm", checkGlm()),
    ];
    cache = { at: Date.now(), info };
    return info;
  })();
  if (force) return refresh;
  refreshInFlight = refresh;
  try {
    return await refresh;
  } finally {
    if (refreshInFlight === refresh) refreshInFlight = undefined;
  }
}
