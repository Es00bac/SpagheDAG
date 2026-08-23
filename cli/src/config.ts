import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Config lives in ~/.config/spaghedag/config.json (or $XDG_CONFIG_HOME).
// data/config.json is owned by the server (glm apiKey) — the CLI must not touch it.
const CONFIG_ROOT = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
const CONFIG_PATH = join(CONFIG_ROOT, 'spaghedag', 'config.json');

export const DEFAULT_SERVER = 'http://localhost:4173';

export function configPath(): string {
  return CONFIG_PATH;
}

function readAll(): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  } catch {
    // missing or invalid file — treat as empty
  }
  return {};
}

/** Server URL resolution: SPAGHEDAG_SERVER > config > default. */
export function loadServerUrl(): string {
  const env = process.env.SPAGHEDAG_SERVER;
  if (env && env.trim()) return env.trim().replace(/\/+$/, '');
  const raw = readAll();
  if (typeof raw.server === 'string' && raw.server.trim()) {
    return raw.server.trim().replace(/\/+$/, '');
  }
  return DEFAULT_SERVER;
}

export function saveServerUrl(url: string): void {
  const obj = readAll();
  obj.server = url.trim().replace(/\/+$/, '');
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + '\n');
}

export function loadProjectId(): string | undefined {
  const raw = readAll();
  return typeof raw.projectId === 'string' && raw.projectId.trim()
    ? raw.projectId.trim()
    : undefined;
}

export function saveProjectId(projectId: string | undefined): void {
  const obj = readAll();
  if (projectId?.trim()) obj.projectId = projectId.trim();
  else delete obj.projectId;
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + '\n');
}
