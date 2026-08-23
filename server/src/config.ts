import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import type { AppConfig } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// src/ (dev via tsx) or dist/ (built) both sit one level under server/.
export const SERVER_DIR = path.resolve(here, "..");
export const ROOT_DIR = path.resolve(SERVER_DIR, "..");
export const DATA_DIR = path.join(ROOT_DIR, "data");
export const GRAPHS_DIR = path.join(DATA_DIR, "graphs");
export const RUNS_DIR = path.join(DATA_DIR, "runs");
export const BROWSER_DIR = path.join(DATA_DIR, "browser");
export const ATTACHMENTS_DIR = path.join(DATA_DIR, "attachments");
export const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const STATE_DB_BASENAME = path.join(DATA_DIR, "spaghedag.sqlite");

// Preserve existing local history through the rename, then use only the new
// product filename. SQLite sidecars must move with the main database.
const LEGACY_STATE_DB_BASENAME = path.join(DATA_DIR, "multi-moodle.sqlite");
if (!fs.existsSync(STATE_DB_BASENAME) && fs.existsSync(LEGACY_STATE_DB_BASENAME)) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = `${LEGACY_STATE_DB_BASENAME}${suffix}`;
    if (fs.existsSync(source)) fs.renameSync(source, `${STATE_DB_BASENAME}${suffix}`);
  }
}
export const STATE_DB_PATH = STATE_DB_BASENAME;

export const PORT = Number(process.env.SPAGHEDAG_PORT ?? 4173);
export const HOST = process.env.SPAGHEDAG_HOST ?? "127.0.0.1";

export function ensureDataDirs(): void {
  fs.mkdirSync(GRAPHS_DIR, { recursive: true });
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  fs.mkdirSync(BROWSER_DIR, { recursive: true });
  fs.mkdirSync(path.join(ATTACHMENTS_DIR, "blobs"), { recursive: true });
}

export function loadConfig(): AppConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<AppConfig>;
    return {
      glm: { apiKey: raw.glm?.apiKey },
      kimi: {
        apiKey: raw.kimi?.apiKey,
        baseUrl: raw.kimi?.baseUrl ?? "https://api.kimi.com/coding/v1",
      },
      defaults: { timeoutSec: raw.defaults?.timeoutSec ?? 1800 },
    };
  } catch {
    return { glm: {}, kimi: {}, defaults: { timeoutSec: 1800 } };
  }
}

/**
 * Exact secret strings currently loaded from data/config.json. The parsed
 * values are cached per file mtime so the event hot path stays cheap while
 * config edits still apply to new events without a restart. Short values are
 * excluded: replacing them wholesale would corrupt ordinary transcript text.
 */
let cachedSecrets: { mtimeMs: number; values: string[] } | undefined;
let testSecrets: string[] | undefined;

/** Hermetic test override for exact-match event redaction; undefined restores live config reads. */
export function installConfigSecretsForTests(secrets: string[] | undefined): void {
  testSecrets = secrets;
}

export function configSecretValues(): string[] {
  if (testSecrets) return testSecrets;
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(CONFIG_PATH).mtimeMs;
  } catch {
    return [];
  }
  if (cachedSecrets?.mtimeMs === mtimeMs) return cachedSecrets.values;
  const config = loadConfig();
  const values = [config.glm.apiKey, config.kimi.apiKey]
    .filter((value): value is string => typeof value === "string" && value.length >= 8);
  cachedSecrets = { mtimeMs, values };
  return values;
}
