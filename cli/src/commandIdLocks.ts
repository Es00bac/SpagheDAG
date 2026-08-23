import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCHEMA = 'spaghedag.cli-command-id-lock' as const;
const VERSION = 1 as const;

export type CliCommandDomain =
  | 'task'
  | 'mcp'
  | 'plugin'
  | 'agent-profile'
  | 'automation'
  | 'automation-notification';

interface CommandIdLock {
  schema: typeof SCHEMA;
  version: typeof VERSION;
  commandId: string;
  domain: CliCommandDomain;
  mutationSha256: string;
  createdAt: string;
}

const DOMAIN_DIRECTORIES: Record<CliCommandDomain, string> = {
  task: 'commands',
  mcp: 'mcp-commands',
  plugin: 'plugin-commands',
  'agent-profile': 'agent-profile-commands',
  automation: 'automation-commands',
  'automation-notification': 'automation-notification-commands',
};

const DOMAIN_LABELS: Record<CliCommandDomain, string> = {
  task: 'a task command',
  mcp: 'an MCP registry mutation',
  plugin: 'a plugin registry mutation',
  'agent-profile': 'an Agent Profile registry mutation',
  automation: 'an automation command',
  'automation-notification': 'an automation notification command',
};

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const source = object(value);
  if (!source) return value;
  return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
}

function mutationDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function lockPath(stateRoot: string, commandId: string): string {
  return join(stateRoot, 'command-id-locks', `${commandId}.json`);
}

function parseLock(value: unknown, path: string): CommandIdLock {
  const source = object(value);
  if (
    source?.schema !== SCHEMA
    || source.version !== VERSION
    || typeof source.commandId !== 'string'
    || !UUID_RE.test(source.commandId)
    || !Object.keys(DOMAIN_DIRECTORIES).includes(String(source.domain))
    || typeof source.mutationSha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(source.mutationSha256)
    || typeof source.createdAt !== 'string'
  ) throw new Error(`invalid durable CLI command-ID lock: ${path}`);
  return value as CommandIdLock;
}

function readLock(path: string): CommandIdLock | undefined {
  try {
    return parseLock(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    if (object(error)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function createLock(path: string, record: CommandIdLock): boolean {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8', flag: 'wx', mode: 0o600,
  });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (object(error)?.code === 'EEXIST') return false;
    throw error;
  } finally {
    unlinkSync(temporary);
  }
}

/**
 * Claim one UUID for one canonical mutation across all durable CLI outboxes.
 * The lock stores only a digest, so prompts and other task content are not
 * duplicated outside their private domain outbox.
 */
export function claimCommandId(
  commandId: string,
  domain: CliCommandDomain,
  mutation: unknown,
  stateRoot: string,
): void {
  const normalized = commandId.toLowerCase();
  if (!UUID_RE.test(normalized)) throw new Error('commandId must be a UUID');
  const digest = mutationDigest(mutation);

  // Preserve cross-domain safety for outboxes created by older CLI versions.
  for (const [candidateDomain, directory] of Object.entries(DOMAIN_DIRECTORIES) as Array<[CliCommandDomain, string]>) {
    if (candidateDomain === domain) continue;
    if (existsSync(join(stateRoot, directory, `${normalized}.json`))) {
      throw new Error(`commandId ${normalized} is already locked to ${DOMAIN_LABELS[candidateDomain]}`);
    }
  }

  const path = lockPath(stateRoot, normalized);
  const existing = readLock(path);
  if (existing) {
    if (existing.domain !== domain) {
      throw new Error(`commandId ${normalized} is already locked to ${DOMAIN_LABELS[existing.domain]}`);
    }
    if (existing.mutationSha256 !== digest) {
      throw new Error(`commandId ${normalized} is locked to a different ${domain} mutation`);
    }
    return;
  }
  const record: CommandIdLock = {
    schema: SCHEMA, version: VERSION, commandId: normalized, domain,
    mutationSha256: digest, createdAt: new Date().toISOString(),
  };
  if (createLock(path, record)) return;
  const winner = readLock(path);
  if (!winner) throw new Error(`commandId ${normalized} was claimed concurrently`);
  if (winner.domain !== domain || winner.mutationSha256 !== digest) {
    throw new Error(`commandId ${normalized} was claimed concurrently by a different mutation`);
  }
}
