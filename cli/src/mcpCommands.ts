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
  parseMcpRegistryCommandResult,
  validateMcpRegistryEnvelope,
} from './mcp.js';
import {
  cliStateRoot,
  loadActorIdentity,
  loadLocalCommand,
} from './taskCommands.js';
import type {
  McpCatalog,
  McpRegistryCommandEnvelope,
  McpRegistryCommandIntent,
  McpRegistryCommandResult,
  McpServerEntry,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCAL_SCHEMA = 'spaghedag.cli-mcp-command' as const;
const LOCAL_VERSION = 1 as const;

export type LocalMcpCommandState = 'prepared' | 'dispatching' | 'uncertain' | 'settled';

export interface LocalMcpCommandRecord {
  schema: typeof LOCAL_SCHEMA;
  version: typeof LOCAL_VERSION;
  envelope: McpRegistryCommandEnvelope;
  state: LocalMcpCommandState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  lastError?: string;
  receipt?: McpRegistryCommandResult;
}

interface McpCommandApi {
  mcpCatalog(projectId?: string): Promise<McpCatalog>;
  dispatchMcpRegistryCommand(command: McpRegistryCommandEnvelope): Promise<McpRegistryCommandResult>;
}

export interface ExecutedMcpCommand {
  envelope: McpRegistryCommandEnvelope;
  result: McpRegistryCommandResult;
}

export class McpRegistryCommandRejectedError extends Error {
  readonly result: McpRegistryCommandResult;
  readonly exitCode: number;

  constructor(result: McpRegistryCommandResult) {
    const code = result.error?.code ?? 'mcp_command_rejected';
    const detail = result.error?.message ?? `MCP command ${result.commandId} was rejected`;
    const advice = code === 'mcp_revision_conflict'
      ? ' Refresh the MCP catalog and issue the mutation with a new command ID.'
      : '';
    super(`${code}: ${detail} (MCP command ${result.commandId}).${advice}`);
    this.name = 'McpRegistryCommandRejectedError';
    this.result = result;
    this.exitCode = code === 'mcp_revision_conflict'
      ? CLI_EXIT_CODE.REVISION_CONFLICT
      : commandRejectionExitCode(code);
  }
}

export class AmbiguousMcpCommandError extends Error {
  readonly commandId: string;
  readonly serverOffline: boolean;

  constructor(commandId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. MCP registry command ${commandId} may or may not have reached the server; `
        + 'it will not be retried automatically. Re-run the exact same MCP mutation with '
        + `--command-id ${commandId}; a different mutation with that ID is locked out.`,
    );
    this.name = 'AmbiguousMcpCommandError';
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
  return join(stateRoot, 'mcp-commands');
}

export function localMcpCommandPath(commandId: string, stateRoot = cliStateRoot()): string {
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

function parseLocalRecord(value: unknown, path: string): LocalMcpCommandRecord {
  const source = object(value);
  const envelope = object(source?.envelope);
  if (
    source?.schema !== LOCAL_SCHEMA
    || source.version !== LOCAL_VERSION
    || !envelope
    || envelope.protocol !== 'spaghedag.mcp-commands'
    || envelope.version !== 1
    || typeof envelope.commandId !== 'string'
    || !UUID_RE.test(envelope.commandId)
    || !Number.isSafeInteger(envelope.expectedRevision)
    || Number(envelope.expectedRevision) < 0
    || typeof envelope.actor !== 'string'
    || !object(envelope.intent)
    || !['mcp.put', 'mcp.set-enabled', 'mcp.delete'].includes(String(object(envelope.intent)?.type))
    || !['prepared', 'dispatching', 'uncertain', 'settled'].includes(String(source.state))
    || !Number.isSafeInteger(source.attempts)
    || typeof source.createdAt !== 'string'
    || typeof source.updatedAt !== 'string'
  ) {
    throw new Error(`invalid durable CLI MCP command record: ${path}`);
  }
  validateMcpRegistryEnvelope(envelope as unknown as McpRegistryCommandEnvelope);
  return value as LocalMcpCommandRecord;
}

export function loadLocalMcpCommand(
  commandId: string,
  stateRoot = cliStateRoot(),
): LocalMcpCommandRecord | undefined {
  const path = localMcpCommandPath(commandId, stateRoot);
  try {
    return parseLocalRecord(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    if (object(error)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function save(record: LocalMcpCommandRecord, stateRoot: string): void {
  atomicJson(localMcpCommandPath(record.envelope.commandId, stateRoot), record);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const source = object(value);
  if (!source) return value;
  return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
}

function sameIntent(left: McpRegistryCommandIntent, right: McpRegistryCommandIntent): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

export class McpRegistryCommandClient {
  readonly actor: string;
  private readonly api: McpCommandApi;
  private readonly stateRoot: string;
  private readonly beforeDispatch: (() => void) | undefined;

  constructor(
    api: McpCommandApi,
    options: { stateRoot?: string; actor?: string; beforeDispatch?: () => void } = {},
  ) {
    this.api = api;
    this.stateRoot = options.stateRoot ?? cliStateRoot();
    this.actor = options.actor ?? loadActorIdentity(this.stateRoot);
    this.beforeDispatch = options.beforeDispatch;
  }

  private existingEnvelope(
    commandId: string,
    intent: McpRegistryCommandIntent,
  ): McpRegistryCommandEnvelope | undefined {
    const local = loadLocalMcpCommand(commandId, this.stateRoot);
    if (!local) return undefined;
    if (!sameIntent(local.envelope.intent, intent)) {
      throw new Error(`commandId ${commandId} is locked to a different MCP registry mutation`);
    }
    return local.envelope;
  }

  private async prepare(
    intent: McpRegistryCommandIntent,
    options: { commandId?: string; projectId?: string },
  ): Promise<McpRegistryCommandEnvelope> {
    this.beforeDispatch?.();
    const commandId = assertUuid(options.commandId ?? randomUUID(), 'commandId');
    const existing = this.existingEnvelope(commandId, intent);
    if (existing) {
      claimCommandId(commandId, 'mcp', intent, this.stateRoot);
      return existing;
    }
    claimCommandId(commandId, 'mcp', intent, this.stateRoot);
    if (loadLocalCommand(commandId, this.stateRoot)) {
      throw new Error(`commandId ${commandId} is already locked to a task command`);
    }
    if (existsSync(join(this.stateRoot, 'plugin-commands', `${commandId}.json`))) {
      throw new Error(`commandId ${commandId} is already locked to a plugin registry mutation`);
    }
    const candidate: McpRegistryCommandEnvelope = {
      protocol: 'spaghedag.mcp-commands',
      version: 1,
      commandId,
      expectedRevision: 0,
      actor: this.actor,
      intent,
    };
    try {
      validateMcpRegistryEnvelope(candidate);
    } catch (error) {
      throw new Error(`invalid input: ${error instanceof Error ? error.message : String(error)}`);
    }
    const catalog = await this.api.mcpCatalog(options.projectId);
    this.beforeDispatch?.();
    const envelope: McpRegistryCommandEnvelope = {
      ...candidate,
      expectedRevision: catalog.revision,
    };
    const now = new Date().toISOString();
    const created = atomicJsonCreate(localMcpCommandPath(commandId, this.stateRoot), {
      schema: LOCAL_SCHEMA,
      version: LOCAL_VERSION,
      envelope,
      state: 'prepared',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    } satisfies LocalMcpCommandRecord);
    if (created) return envelope;
    const winner = this.existingEnvelope(commandId, intent);
    if (!winner) throw new Error(`MCP commandId ${commandId} was claimed concurrently`);
    return winner;
  }

  async execute(
    intent: McpRegistryCommandIntent,
    options: { commandId?: string; projectId?: string } = {},
  ): Promise<ExecutedMcpCommand> {
    const envelope = await this.prepare(intent, options);
    this.beforeDispatch?.();
    const prior = loadLocalMcpCommand(envelope.commandId, this.stateRoot);
    if (!prior) throw new Error(`durable MCP command ${envelope.commandId} disappeared before dispatch`);
    const attemptedAt = new Date().toISOString();
    const dispatching: LocalMcpCommandRecord = {
      ...prior,
      state: 'dispatching',
      attempts: prior.attempts + 1,
      lastAttemptAt: attemptedAt,
      updatedAt: attemptedAt,
    };
    save(dispatching, this.stateRoot);

    let result: McpRegistryCommandResult;
    try {
      result = parseMcpRegistryCommandResult(await this.api.dispatchMcpRegistryCommand(envelope));
    } catch (error) {
      const failedAt = new Date().toISOString();
      if (
        error instanceof ServerError
        && error.status !== undefined
        && error.status >= 400
        && error.status < 500
      ) {
        save({
          ...dispatching,
          state: 'settled',
          updatedAt: failedAt,
          lastError: error.message,
        }, this.stateRoot);
        throw error;
      }
      save({
        ...dispatching,
        state: 'uncertain',
        updatedAt: failedAt,
        lastError: error instanceof Error ? error.message : String(error),
      }, this.stateRoot);
      throw new AmbiguousMcpCommandError(envelope.commandId, error);
    }
    if (result.commandId !== envelope.commandId || result.intentType !== envelope.intent.type) {
      const error = new Error('server returned an MCP receipt for a different command');
      save({
        ...dispatching,
        state: 'uncertain',
        updatedAt: new Date().toISOString(),
        lastError: error.message,
      }, this.stateRoot);
      throw new AmbiguousMcpCommandError(envelope.commandId, error);
    }
    save({
      ...dispatching,
      state: 'settled',
      updatedAt: new Date().toISOString(),
      receipt: result,
      lastError: undefined,
    }, this.stateRoot);
    if (result.status === 'rejected') throw new McpRegistryCommandRejectedError(result);
    return { envelope, result };
  }
}

export function mcpResultServer(command: ExecutedMcpCommand): McpServerEntry {
  const server = command.result.result?.server;
  if (!server) throw new Error(`MCP command ${command.envelope.commandId} returned no server`);
  return server;
}
