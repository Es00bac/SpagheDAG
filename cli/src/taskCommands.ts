import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  linkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Api, isServerDown } from './api.js';
import { configPath } from './config.js';
import { CLI_EXIT_CODE, commandRejectionExitCode } from './exitCodes.js';
import { claimCommandId } from './commandIdLocks.js';
import {
  TASK_COMMAND_PROTOCOL,
  TASK_COMMAND_RESULT_PROTOCOL,
  TASK_COMMAND_VERSION,
  type TaskCommandEnvelope,
  type TaskCommandIntent,
  type TaskCommandResult,
  type TaskCommandStatus,
} from './types.js';
import { validateTaskTurnSteerResult } from './steer.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCAL_COMMAND_SCHEMA = 'spaghedag.cli-command' as const;
const LOCAL_COMMAND_VERSION = 1 as const;
const ACTOR_SCHEMA = 'spaghedag.cli-actor' as const;

export const REVISION_CONFLICT_EXIT_CODE = CLI_EXIT_CODE.REVISION_CONFLICT;

export type LocalCommandState = 'prepared' | 'dispatching' | 'uncertain' | 'settled';

export interface LocalCommandRecord {
  schema: typeof LOCAL_COMMAND_SCHEMA;
  version: typeof LOCAL_COMMAND_VERSION;
  envelope: TaskCommandEnvelope;
  state: LocalCommandState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  lastError?: string;
  receipt?: TaskCommandResult | TaskCommandStatus;
}

interface TaskCommandApi {
  providers(): Promise<unknown>;
  run(id: string): Promise<{ revision?: unknown }>;
  dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult>;
  taskCommandStatus(commandId: string): Promise<TaskCommandStatus | undefined>;
}

export interface ExecuteCommandOptions {
  /** Reuse this exact durable identity; required for safe retry after ambiguity. */
  commandId?: string;
  /** Existing task for every intent except task.start. */
  taskId?: string;
  /** Authoritative receipt revision, used by bounded termination cleanup. */
  expectedRevision?: number;
}

export interface ExecutedCommand {
  envelope: TaskCommandEnvelope;
  result: TaskCommandResult;
}

interface PreparedCommand {
  envelope: TaskCommandEnvelope;
  created: boolean;
}

export interface CommandLookup {
  commandId: string;
  local?: LocalCommandRecord;
  remote?: TaskCommandStatus;
  remoteKnown: boolean;
  serverOffline: boolean;
}

export class TaskCommandRejectedError extends Error {
  readonly result: TaskCommandResult;
  readonly exitCode: number;

  constructor(result: TaskCommandResult) {
    const code = result.error?.code ?? 'command_rejected';
    const detail = result.error?.message ?? `command ${result.commandId} was rejected`;
    const advice = code === 'revision_conflict'
      ? ' Refresh the task and issue the intended mutation with a new command ID.'
      : '';
    super(`${code}: ${detail} (command ${result.commandId}).${advice}`);
    this.name = 'TaskCommandRejectedError';
    this.result = result;
    this.exitCode = commandRejectionExitCode(code);
  }
}

export class AmbiguousCommandError extends Error {
  readonly commandId: string;
  readonly serverOffline: boolean;

  constructor(commandId: string, cause: unknown) {
    const offline = isServerDown(cause);
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. Command ${commandId} may or may not have reached the server; `
        + `it will not be retried automatically. Re-run the same operation with `
        + `--command-id ${commandId}, or inspect it with "spaghedag command status ${commandId}".`,
    );
    this.name = 'AmbiguousCommandError';
    this.commandId = commandId;
    this.serverOffline = offline;
  }
}

function assertUuid(value: string, label: string): string {
  if (!UUID_PATTERN.test(value)) throw new Error(`${label} must be a UUID`);
  return value.toLowerCase();
}

function commandRoot(stateRoot: string): string {
  return join(stateRoot, 'commands');
}

export function cliStateRoot(): string {
  return dirname(configPath());
}

export function localCommandPath(commandId: string, stateRoot = cliStateRoot()): string {
  return join(commandRoot(stateRoot), `${assertUuid(commandId, 'commandId')}.json`);
}

function atomicJson(path: string, value: unknown): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporary, path);
  } catch (error) {
    // A unique temporary file is harmless if cleanup itself fails. Avoid a
    // destructive unlink in this durability path.
    throw error;
  }
}

/** Atomically publish a new record without replacing a concurrent winner. */
function atomicJsonCreate(path: string, value: unknown): boolean {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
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

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseLocalRecord(value: unknown, path: string): LocalCommandRecord {
  const source = object(value);
  const envelope = object(source?.envelope);
  if (
    source?.schema !== LOCAL_COMMAND_SCHEMA
    || source.version !== LOCAL_COMMAND_VERSION
    || !envelope
    || envelope.protocol !== TASK_COMMAND_PROTOCOL
    || envelope.version !== TASK_COMMAND_VERSION
    || typeof envelope.commandId !== 'string'
    || !UUID_PATTERN.test(envelope.commandId)
    || typeof envelope.taskId !== 'string'
    || typeof envelope.actor !== 'string'
    || !Number.isSafeInteger(envelope.expectedRevision)
    || !object(envelope.intent)
    || typeof object(envelope.intent)?.type !== 'string'
    || !['prepared', 'dispatching', 'uncertain', 'settled'].includes(String(source.state))
    || !Number.isSafeInteger(source.attempts)
    || typeof source.createdAt !== 'string'
    || typeof source.updatedAt !== 'string'
  ) {
    throw new Error(`invalid durable CLI command record: ${path}`);
  }
  return value as LocalCommandRecord;
}

export function loadLocalCommand(
  commandId: string,
  stateRoot = cliStateRoot(),
): LocalCommandRecord | undefined {
  const path = localCommandPath(commandId, stateRoot);
  try {
    return parseLocalRecord(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    const code = object(error)?.code;
    if (code === 'ENOENT') return undefined;
    throw error;
  }
}

function saveLocalCommand(record: LocalCommandRecord, stateRoot: string): void {
  atomicJson(localCommandPath(record.envelope.commandId, stateRoot), record);
}

function createLocalCommand(record: LocalCommandRecord, stateRoot: string): boolean {
  return atomicJsonCreate(localCommandPath(record.envelope.commandId, stateRoot), record);
}

export function loadActorIdentity(stateRoot = cliStateRoot()): string {
  const path = join(stateRoot, 'actor.json');
  try {
    const source = object(JSON.parse(readFileSync(path, 'utf8')));
    if (
      source?.schema !== ACTOR_SCHEMA
      || source.version !== 1
      || typeof source.actor !== 'string'
      || !source.actor.startsWith('cli:')
      || !UUID_PATTERN.test(source.actor.slice(4))
    ) {
      throw new Error(`invalid durable CLI actor identity: ${path}`);
    }
    return source.actor;
  } catch (error) {
    const code = object(error)?.code;
    if (code !== 'ENOENT') throw error;
  }
  const actor = `cli:${randomUUID()}`;
  const created = atomicJsonCreate(
    path,
    { schema: ACTOR_SCHEMA, version: 1, actor, createdAt: new Date().toISOString() },
  );
  return created ? actor : loadActorIdentity(stateRoot);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const source = object(value);
  if (!source) return value;
  return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
}

function sameIntent(left: TaskCommandIntent, right: TaskCommandIntent): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function taskRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error('server returned a task without a valid revision; v1 command dispatch is unsafe');
  }
  return value as number;
}

function resultObject(result: TaskCommandResult): Record<string, unknown> {
  return object(result.result) ?? {};
}

export function resultRunId(command: ExecutedCommand): string {
  const runId = resultObject(command.result).runId;
  if (typeof runId !== 'string' || !runId) {
    throw new Error(`task.start command ${command.envelope.commandId} returned no runId`);
  }
  return runId;
}

/**
 * Durable v1 command dispatcher. Every envelope is persisted before its first
 * mutation attempt. Network ambiguity never triggers an automatic resend.
 */
export class TaskCommandClient {
  readonly actor: string;
  private readonly api: TaskCommandApi;
  private readonly stateRoot: string;
  private readonly beforeDispatch: (() => void) | undefined;

  constructor(
    api: Api | TaskCommandApi,
    options: { stateRoot?: string; actor?: string; beforeDispatch?: () => void } = {},
  ) {
    this.api = api;
    this.stateRoot = options.stateRoot ?? cliStateRoot();
    this.actor = options.actor ?? loadActorIdentity(this.stateRoot);
    this.beforeDispatch = options.beforeDispatch;
  }

  private existingEnvelope(
    commandId: string,
    taskId: string | undefined,
    intent: TaskCommandIntent,
  ): TaskCommandEnvelope | undefined {
    const local = loadLocalCommand(commandId, this.stateRoot);
    if (!local) return undefined;
    const envelope = local.envelope;
    if (taskId !== undefined && envelope.taskId !== taskId) {
      throw new Error(`commandId ${commandId} is already bound to task ${envelope.taskId}`);
    }
    if (!sameIntent(envelope.intent, intent)) {
      throw new Error(`commandId ${commandId} is already bound to a different intent`);
    }
    return envelope;
  }

  private async prepare(
    intent: TaskCommandIntent,
    options: ExecuteCommandOptions,
  ): Promise<PreparedCommand> {
    this.beforeDispatch?.();
    const commandId = assertUuid(options.commandId ?? randomUUID(), 'commandId');
    const existing = this.existingEnvelope(commandId, options.taskId, intent);
    if (existing) {
      claimCommandId(commandId, 'task', { taskId: existing.taskId, intent }, this.stateRoot);
      return { envelope: existing, created: false };
    }
    if (existsSync(join(this.stateRoot, 'mcp-commands', `${commandId}.json`))) {
      throw new Error(`commandId ${commandId} is already locked to an MCP registry mutation`);
    }
    if (existsSync(join(this.stateRoot, 'plugin-commands', `${commandId}.json`))) {
      throw new Error(`commandId ${commandId} is already locked to a plugin registry mutation`);
    }

    let taskId: string;
    let expectedRevision: number;
    if (intent.type === 'task.start') {
      if (options.taskId !== undefined) {
        throw new Error('task.start assigns its taskId from the durable command outbox');
      }
      // This read-only preflight ensures a command is not silently queued when
      // the server is already known to be offline. A subsequent transport loss
      // remains ambiguous and is retained for an explicit exact-ID retry.
      await this.api.providers();
      taskId = randomUUID();
      expectedRevision = 0;
    } else {
      if (!options.taskId) throw new Error(`${intent.type} requires a taskId`);
      taskId = options.taskId;
      expectedRevision = options.expectedRevision === undefined
        ? taskRevision((await this.api.run(taskId)).revision)
        : taskRevision(options.expectedRevision);
    }
    claimCommandId(commandId, 'task', { taskId, intent }, this.stateRoot);
    // The read-only revision/provider preflight may have crossed a client
    // deadline. Do not publish an outbox record for a command that is already
    // forbidden from beginning its first dispatch.
    this.beforeDispatch?.();

    const envelope: TaskCommandEnvelope = {
      protocol: TASK_COMMAND_PROTOCOL,
      version: TASK_COMMAND_VERSION,
      commandId,
      taskId,
      expectedRevision,
      actor: this.actor,
      intent,
    };
    const now = new Date().toISOString();
    const created = createLocalCommand({
      schema: LOCAL_COMMAND_SCHEMA,
      version: LOCAL_COMMAND_VERSION,
      envelope,
      state: 'prepared',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    }, this.stateRoot);
    if (created) return { envelope, created: true };
    const winner = this.existingEnvelope(commandId, options.taskId, intent);
    if (!winner) throw new Error(`commandId ${commandId} was claimed concurrently`);
    return { envelope: winner, created: false };
  }

  async execute(
    intent: TaskCommandIntent,
    options: ExecuteCommandOptions = {},
  ): Promise<ExecutedCommand> {
    const { envelope } = await this.prepare(intent, options);
    // This second guard is deliberately immediately before the durable
    // dispatching transition. A caller may still abort fetch at its hard wall
    // deadline; that outcome is persisted as uncertain for exact-ID lookup.
    this.beforeDispatch?.();
    const prior = loadLocalCommand(envelope.commandId, this.stateRoot);
    if (!prior) throw new Error(`durable command ${envelope.commandId} disappeared before dispatch`);
    const attemptedAt = new Date().toISOString();
    const dispatching: LocalCommandRecord = {
      ...prior,
      state: 'dispatching',
      attempts: prior.attempts + 1,
      lastAttemptAt: attemptedAt,
      updatedAt: attemptedAt,
    };
    saveLocalCommand(dispatching, this.stateRoot);

    let result: TaskCommandResult;
    try {
      result = await this.api.dispatchTaskCommand(envelope);
    } catch (error) {
      const failedAt = new Date().toISOString();
      saveLocalCommand({
        ...dispatching,
        state: 'uncertain',
        updatedAt: failedAt,
        lastError: error instanceof Error ? error.message : String(error),
      }, this.stateRoot);
      throw new AmbiguousCommandError(envelope.commandId, error);
    }

    if (
      result.protocol !== TASK_COMMAND_RESULT_PROTOCOL
      || result.version !== TASK_COMMAND_VERSION
      || result.commandId !== envelope.commandId
      || result.taskId !== envelope.taskId
      || result.intentType !== envelope.intent.type
    ) {
      const failedAt = new Date().toISOString();
      const error = new Error('server returned a command receipt for a different command');
      saveLocalCommand({
        ...dispatching,
        state: 'uncertain',
        updatedAt: failedAt,
        lastError: error.message,
      }, this.stateRoot);
      throw new AmbiguousCommandError(envelope.commandId, error);
    }

    const settledAt = new Date().toISOString();
    saveLocalCommand({
      ...dispatching,
      state: result.status === 'pending' ? 'uncertain' : 'settled',
      updatedAt: settledAt,
      receipt: result,
      ...(result.status === 'pending'
        ? { lastError: 'server reports this command is still pending' }
        : { lastError: undefined }),
    }, this.stateRoot);

    if (result.status === 'rejected') throw new TaskCommandRejectedError(result);
    if (result.status !== 'applied') {
      throw new AmbiguousCommandError(
        envelope.commandId,
        new Error('server reports this command is still pending'),
      );
    }
    return { envelope, result };
  }

  /**
   * Same-turn steer is a non-repeatable live injection. Its first locally
   * created envelope is posted exactly once. Any later exact-ID invocation is
   * receipt reconciliation only; a missing or pending server record remains
   * locked and is never converted into another POST or a queued prompt.
   */
  async steerForTask(
    taskId: string,
    intent: Extract<TaskCommandIntent, { type: 'turn.steer' }>,
    commandId?: string,
    expectedRevision?: number,
  ): Promise<ExecutedCommand> {
    const prepared = await this.prepare(intent, { taskId, commandId, expectedRevision });
    const { envelope } = prepared;
    const prior = loadLocalCommand(envelope.commandId, this.stateRoot);
    if (!prior) throw new Error(`durable command ${envelope.commandId} disappeared before steer dispatch`);

    const receiptMatches = (result: TaskCommandResult): boolean => (
      result.protocol === TASK_COMMAND_RESULT_PROTOCOL
      && result.version === TASK_COMMAND_VERSION
      && result.commandId === envelope.commandId
      && result.taskId === envelope.taskId
      && result.intentType === 'turn.steer'
      && ['pending', 'applied', 'rejected'].includes(String(result.status))
      && typeof result.replayed === 'boolean'
      && (result.revisionBefore === undefined
        || (Number.isSafeInteger(result.revisionBefore) && result.revisionBefore >= 0))
      && (result.revisionAfter === undefined
        || (Number.isSafeInteger(result.revisionAfter) && result.revisionAfter >= 0))
      && (result.error === undefined || (
        typeof result.error === 'object'
        && result.error !== null
        && typeof result.error.code === 'string'
        && result.error.code.length > 0
        && typeof result.error.message === 'string'
        && result.error.message.length > 0
      ))
      && (result.status !== 'rejected' || result.error !== undefined)
    );
    const settle = (result: TaskCommandResult): ExecutedCommand => {
      if (!receiptMatches(result)) {
        throw new Error('server returned a steer receipt for a different command');
      }
      if (result.status === 'applied') validateTaskTurnSteerResult(result, intent);
      const now = new Date().toISOString();
      saveLocalCommand({
        ...loadLocalCommand(envelope.commandId, this.stateRoot)!,
        state: result.status === 'pending' ? 'uncertain' : 'settled',
        updatedAt: now,
        receipt: result,
        ...(result.status === 'pending'
          ? { lastError: 'server reports this steer is still pending' }
          : { lastError: undefined }),
      }, this.stateRoot);
      if (result.status === 'rejected') throw new TaskCommandRejectedError(result);
      if (result.status !== 'applied') {
        throw new AmbiguousCommandError(
          envelope.commandId,
          new Error('server reports this steer is still pending; no prompt was queued'),
        );
      }
      return { envelope, result };
    };
    const markUncertain = (error: unknown): never => {
      const now = new Date().toISOString();
      const current = loadLocalCommand(envelope.commandId, this.stateRoot) ?? prior;
      saveLocalCommand({
        ...current,
        state: 'uncertain',
        updatedAt: now,
        lastError: error instanceof Error ? error.message : String(error),
      }, this.stateRoot);
      throw new AmbiguousCommandError(envelope.commandId, error);
    };

    if (!prepared.created) {
      let remote: TaskCommandStatus | undefined;
      try {
        remote = await this.api.taskCommandStatus(envelope.commandId);
      } catch (error) {
        return markUncertain(error);
      }
      if (!remote) {
        return markUncertain(new Error(
          `server has no receipt for locked steer ${envelope.commandId}; it was not resent and nothing was queued`,
        ));
      }
      if (
        remote.actor !== envelope.actor
        || remote.expectedRevision !== envelope.expectedRevision
        || !remote.intent
        || !sameIntent(remote.intent, envelope.intent)
      ) {
        return markUncertain(new Error('server returned steer status with mismatched envelope ownership'));
      }
      try {
        return settle(remote);
      } catch (error) {
        if (error instanceof TaskCommandRejectedError || error instanceof AmbiguousCommandError) throw error;
        return markUncertain(error);
      }
    }

    this.beforeDispatch?.();
    const attemptedAt = new Date().toISOString();
    const dispatching: LocalCommandRecord = {
      ...prior,
      state: 'dispatching',
      attempts: prior.attempts + 1,
      lastAttemptAt: attemptedAt,
      updatedAt: attemptedAt,
    };
    saveLocalCommand(dispatching, this.stateRoot);
    let result: TaskCommandResult;
    try {
      result = await this.api.dispatchTaskCommand(envelope);
    } catch (error) {
      return markUncertain(error);
    }
    try {
      return settle(result);
    } catch (error) {
      if (error instanceof TaskCommandRejectedError || error instanceof AmbiguousCommandError) throw error;
      return markUncertain(error);
    }
  }

  start(
    intent: Extract<TaskCommandIntent, { type: 'task.start' }>,
    commandId?: string,
  ): Promise<ExecutedCommand> {
    return this.execute(intent, { commandId });
  }

  forTask(
    taskId: string,
    intent: Exclude<TaskCommandIntent, { type: 'task.start' }>,
    commandId?: string,
    expectedRevision?: number,
  ): Promise<ExecutedCommand> {
    return this.execute(intent, { taskId, commandId, expectedRevision });
  }

  async status(commandId: string): Promise<CommandLookup> {
    const normalized = assertUuid(commandId, 'commandId');
    const local = loadLocalCommand(normalized, this.stateRoot);
    try {
      const remote = await this.api.taskCommandStatus(normalized);
      if (remote && local) {
        const now = new Date().toISOString();
        const receipt: LocalCommandRecord = {
          ...local,
          state: remote.status === 'pending' ? 'uncertain' : 'settled',
          receipt: remote,
          updatedAt: now,
          ...(remote.status === 'pending'
            ? { lastError: 'server reports this command is still pending' }
            : { lastError: undefined }),
        };
        saveLocalCommand(receipt, this.stateRoot);
        return { commandId: normalized, local: receipt, remote, remoteKnown: true, serverOffline: false };
      }
      return {
        commandId: normalized,
        ...(local ? { local } : {}),
        ...(remote ? { remote } : {}),
        remoteKnown: remote !== undefined,
        serverOffline: false,
      };
    } catch (error) {
      if (!isServerDown(error)) throw error;
      return {
        commandId: normalized,
        ...(local ? { local } : {}),
        remoteKnown: false,
        serverOffline: true,
      };
    }
  }
}

export function formatCommandLookup(lookup: CommandLookup): string {
  const receipt = lookup.remote ?? lookup.local?.receipt;
  const lines = [`command ${lookup.commandId}`];
  if (receipt) {
    lines.push(`status: ${receipt.status}${receipt.replayed ? ' (replayed)' : ''}`);
    lines.push(`task: ${receipt.taskId}`);
    lines.push(`intent: ${receipt.intentType}`);
    if (receipt.revisionBefore !== undefined || receipt.revisionAfter !== undefined) {
      lines.push(`revision: ${receipt.revisionBefore ?? '?'} -> ${receipt.revisionAfter ?? '?'}`);
    }
    if (receipt.error) lines.push(`error: ${receipt.error.code}: ${receipt.error.message}`);
  } else if (lookup.local) {
    lines.push(`status: ${lookup.local.state} (local outbox)`);
    lines.push(`task: ${lookup.local.envelope.taskId}`);
    lines.push(`intent: ${lookup.local.envelope.intent.type}`);
    lines.push(`attempts: ${lookup.local.attempts}`);
  } else {
    lines.push(lookup.serverOffline ? 'status: unknown (server offline)' : 'status: not found');
  }
  if (lookup.serverOffline) lines.push('server: offline; showing durable local state only');
  else if (!lookup.remoteKnown) lines.push('server: command not found');
  if (lookup.local?.state === 'uncertain' && !lookup.remoteKnown) {
    if (lookup.local.envelope.intent.type === 'turn.steer') {
      lines.push(
        `reconcile: re-run the exact steer with --command-id ${lookup.commandId}; the CLI uses GET only and never reposts or queues it`,
      );
    } else {
      lines.push(`retry: re-run the original operation with --command-id ${lookup.commandId}`);
    }
  }
  return lines.join('\n');
}

export function commandResultProtocolIsValid(value: TaskCommandResult): boolean {
  return value.protocol === TASK_COMMAND_RESULT_PROTOCOL && value.version === TASK_COMMAND_VERSION;
}
