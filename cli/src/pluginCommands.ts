import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isServerDown, ServerError } from './api.js';
import { CLI_EXIT_CODE, commandRejectionExitCode } from './exitCodes.js';
import { claimCommandId } from './commandIdLocks.js';
import {
  parsePluginRegistryCommandResult,
  validatePluginRegistryEnvelope,
} from './plugins.js';
import { cliStateRoot, loadActorIdentity } from './taskCommands.js';
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandIntent,
  PluginRegistryCommandResult,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCAL_SCHEMA = 'spaghedag.cli-plugin-command' as const;
const LOCAL_VERSION = 1 as const;

export type LocalPluginCommandState = 'prepared' | 'dispatching' | 'uncertain' | 'settled';

export interface LocalPluginCommandRecord {
  schema: typeof LOCAL_SCHEMA;
  version: typeof LOCAL_VERSION;
  envelope: PluginRegistryCommandEnvelope;
  state: LocalPluginCommandState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  lastError?: string;
  receipt?: PluginRegistryCommandResult;
}

interface PluginCommandApi {
  pluginCatalog(projectId?: string): Promise<PluginCatalog>;
  dispatchPluginRegistryCommand(command: PluginRegistryCommandEnvelope): Promise<PluginRegistryCommandResult>;
}

export interface ExecutedPluginCommand {
  envelope: PluginRegistryCommandEnvelope;
  result: PluginRegistryCommandResult;
}

export class PluginRegistryCommandRejectedError extends Error {
  readonly result: PluginRegistryCommandResult;
  readonly exitCode: number;

  constructor(result: PluginRegistryCommandResult) {
    const code = result.error?.code ?? 'plugin_command_rejected';
    const detail = result.error?.message ?? `plugin command ${result.commandId} was rejected`;
    const advice = code === 'plugin_revision_conflict'
      ? ' Refresh the plugin catalog and issue the mutation with a new command ID.'
      : '';
    super(`${code}: ${detail} (plugin command ${result.commandId}).${advice}`);
    this.name = 'PluginRegistryCommandRejectedError';
    this.result = result;
    this.exitCode = code === 'plugin_revision_conflict'
      ? CLI_EXIT_CODE.REVISION_CONFLICT
      : commandRejectionExitCode(code);
  }
}

export class AmbiguousPluginCommandError extends Error {
  readonly commandId: string;
  readonly serverOffline: boolean;

  constructor(commandId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. Plugin registry command ${commandId} may or may not have reached the server; `
        + 'it will not be retried automatically. Re-run the exact same plugin mutation with '
        + `--command-id ${commandId}; a different mutation with that ID is locked out.`,
    );
    this.name = 'AmbiguousPluginCommandError';
    this.commandId = commandId;
    this.serverOffline = isServerDown(cause);
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function assertUuid(value: string, label: string): string {
  if (!UUID_RE.test(value)) throw new Error(`${label} must be a UUID`);
  return value.toLowerCase();
}

function commandRoot(stateRoot: string): string {
  return join(stateRoot, 'plugin-commands');
}

export function localPluginCommandPath(commandId: string, stateRoot = cliStateRoot()): string {
  return join(commandRoot(stateRoot), `${assertUuid(commandId, 'commandId')}.json`);
}

function atomicJson(path: string, value: unknown): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8', flag: 'wx', mode: 0o600,
  });
  try {
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* unique private temp is harmless */ }
    throw error;
  }
}

function atomicJsonCreate(path: string, value: unknown): boolean {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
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

function parseLocalRecord(value: unknown, path: string): LocalPluginCommandRecord {
  const source = object(value);
  const envelope = object(source?.envelope);
  if (
    source?.schema !== LOCAL_SCHEMA
    || source.version !== LOCAL_VERSION
    || !envelope
    || envelope.protocol !== 'spaghedag.plugin-commands'
    || envelope.version !== 1
    || typeof envelope.commandId !== 'string'
    || !UUID_RE.test(envelope.commandId)
    || !Number.isSafeInteger(envelope.expectedRevision)
    || Number(envelope.expectedRevision) < 0
    || typeof envelope.actor !== 'string'
    || !object(envelope.intent)
    || ![
      'plugin.put', 'plugin.set-enabled', 'plugin.set-hook-trust', 'plugin.delete',
    ].includes(String(object(envelope.intent)?.type))
    || !['prepared', 'dispatching', 'uncertain', 'settled'].includes(String(source.state))
    || !Number.isSafeInteger(source.attempts)
    || Number(source.attempts) < 0
    || typeof source.createdAt !== 'string'
    || typeof source.updatedAt !== 'string'
  ) throw new Error(`invalid durable CLI plugin command record: ${path}`);
  validatePluginRegistryEnvelope(envelope as unknown as PluginRegistryCommandEnvelope);
  if (source.receipt !== undefined) parsePluginRegistryCommandResult(source.receipt);
  return value as LocalPluginCommandRecord;
}

export function loadLocalPluginCommand(
  commandId: string,
  stateRoot = cliStateRoot(),
): LocalPluginCommandRecord | undefined {
  const path = localPluginCommandPath(commandId, stateRoot);
  try {
    return parseLocalRecord(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    if (object(error)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function save(record: LocalPluginCommandRecord, stateRoot: string): void {
  atomicJson(localPluginCommandPath(record.envelope.commandId, stateRoot), record);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const source = object(value);
  if (!source) return value;
  return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
}

function sameIntent(left: PluginRegistryCommandIntent, right: PluginRegistryCommandIntent): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

export class PluginRegistryCommandClient {
  readonly actor: string;
  private readonly api: PluginCommandApi;
  private readonly stateRoot: string;
  private readonly beforeDispatch: (() => void) | undefined;

  constructor(
    api: PluginCommandApi,
    options: { stateRoot?: string; actor?: string; beforeDispatch?: () => void } = {},
  ) {
    this.api = api;
    this.stateRoot = options.stateRoot ?? cliStateRoot();
    this.actor = options.actor ?? loadActorIdentity(this.stateRoot);
    this.beforeDispatch = options.beforeDispatch;
  }

  private existingEnvelope(
    commandId: string,
    intent: PluginRegistryCommandIntent,
  ): PluginRegistryCommandEnvelope | undefined {
    const local = loadLocalPluginCommand(commandId, this.stateRoot);
    if (!local) return undefined;
    if (!sameIntent(local.envelope.intent, intent)) {
      throw new Error(`commandId ${commandId} is locked to a different plugin registry mutation`);
    }
    return local.envelope;
  }

  private async prepare(
    intent: PluginRegistryCommandIntent,
    options: { commandId?: string; projectId?: string },
  ): Promise<PluginRegistryCommandEnvelope> {
    this.beforeDispatch?.();
    const commandId = assertUuid(options.commandId ?? randomUUID(), 'commandId');
    const existing = this.existingEnvelope(commandId, intent);
    if (existing) {
      claimCommandId(commandId, 'plugin', intent, this.stateRoot);
      return existing;
    }
    claimCommandId(commandId, 'plugin', intent, this.stateRoot);
    if (existsSync(join(this.stateRoot, 'commands', `${commandId}.json`))) {
      throw new Error(`commandId ${commandId} is already locked to a task command`);
    }
    if (existsSync(join(this.stateRoot, 'mcp-commands', `${commandId}.json`))) {
      throw new Error(`commandId ${commandId} is already locked to an MCP registry mutation`);
    }
    const candidate: PluginRegistryCommandEnvelope = {
      protocol: 'spaghedag.plugin-commands', version: 1, commandId,
      expectedRevision: 0, actor: this.actor, intent,
    };
    try {
      validatePluginRegistryEnvelope(candidate);
    } catch (error) {
      throw new Error(`invalid input: ${error instanceof Error ? error.message : String(error)}`);
    }
    const catalog = await this.api.pluginCatalog(options.projectId);
    this.beforeDispatch?.();
    const envelope: PluginRegistryCommandEnvelope = {
      ...candidate,
      expectedRevision: catalog.revision,
    };
    const now = new Date().toISOString();
    const created = atomicJsonCreate(localPluginCommandPath(commandId, this.stateRoot), {
      schema: LOCAL_SCHEMA, version: LOCAL_VERSION, envelope, state: 'prepared',
      attempts: 0, createdAt: now, updatedAt: now,
    } satisfies LocalPluginCommandRecord);
    if (created) return envelope;
    const winner = this.existingEnvelope(commandId, intent);
    if (!winner) throw new Error(`plugin commandId ${commandId} was claimed concurrently`);
    return winner;
  }

  async execute(
    intent: PluginRegistryCommandIntent,
    options: { commandId?: string; projectId?: string } = {},
  ): Promise<ExecutedPluginCommand> {
    const envelope = await this.prepare(intent, options);
    this.beforeDispatch?.();
    const prior = loadLocalPluginCommand(envelope.commandId, this.stateRoot);
    if (!prior) throw new Error(`durable plugin command ${envelope.commandId} disappeared before dispatch`);
    const attemptedAt = new Date().toISOString();
    const dispatching: LocalPluginCommandRecord = {
      ...prior,
      state: 'dispatching',
      attempts: prior.attempts + 1,
      lastAttemptAt: attemptedAt,
      updatedAt: attemptedAt,
    };
    save(dispatching, this.stateRoot);

    let result: PluginRegistryCommandResult;
    try {
      result = parsePluginRegistryCommandResult(await this.api.dispatchPluginRegistryCommand(envelope));
    } catch (error) {
      const failedAt = new Date().toISOString();
      if (error instanceof ServerError && error.status !== undefined && error.status >= 400 && error.status < 500) {
        save({ ...dispatching, state: 'settled', updatedAt: failedAt, lastError: error.message }, this.stateRoot);
        throw error;
      }
      save({
        ...dispatching,
        state: 'uncertain',
        updatedAt: failedAt,
        lastError: error instanceof Error ? error.message : String(error),
      }, this.stateRoot);
      throw new AmbiguousPluginCommandError(envelope.commandId, error);
    }
    if (result.commandId !== envelope.commandId || result.intentType !== envelope.intent.type) {
      const error = new Error('server returned a plugin receipt for a different command');
      save({
        ...dispatching,
        state: 'uncertain',
        updatedAt: new Date().toISOString(),
        lastError: error.message,
      }, this.stateRoot);
      throw new AmbiguousPluginCommandError(envelope.commandId, error);
    }
    save({
      ...dispatching,
      state: 'settled',
      updatedAt: new Date().toISOString(),
      receipt: result,
      lastError: undefined,
    }, this.stateRoot);
    if (result.status === 'rejected') throw new PluginRegistryCommandRejectedError(result);
    return { envelope, result };
  }
}

export function pluginResultEntry(command: ExecutedPluginCommand): PluginCatalogEntry {
  const entry = command.result.result?.entry;
  if (!entry) throw new Error(`plugin command ${command.envelope.commandId} returned no entry`);
  return entry;
}
