import { randomUUID } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isServerDown, ServerError } from './api.js';
import {
  automationIntentEqual,
  parseAutomationCommandResult,
  parseAutomationNotificationReadResult,
  validateAutomationCommandEnvelope,
  validateAutomationNotificationReadCommand,
} from './automations.js';
import { claimCommandId } from './commandIdLocks.js';
import { CLI_EXIT_CODE, commandRejectionExitCode } from './exitCodes.js';
import { cliStateRoot, loadActorIdentity } from './taskCommands.js';
import type {
  AutomationCommandEnvelope,
  AutomationCommandIntent,
  AutomationCommandResult,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationRecord,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUTOMATION_SCHEMA = 'spaghedag.cli-automation-command' as const;
const NOTIFICATION_SCHEMA = 'spaghedag.cli-automation-notification-command' as const;
const VERSION = 1 as const;

export type LocalAutomationCommandState = 'prepared' | 'dispatching' | 'uncertain' | 'settled';

export interface LocalAutomationCommandRecord {
  schema: typeof AUTOMATION_SCHEMA;
  version: typeof VERSION;
  envelope: AutomationCommandEnvelope;
  state: LocalAutomationCommandState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  lastError?: string;
  receipt?: AutomationCommandResult;
}

export interface LocalAutomationNotificationCommandRecord {
  schema: typeof NOTIFICATION_SCHEMA;
  version: typeof VERSION;
  envelope: AutomationNotificationReadCommand;
  state: LocalAutomationCommandState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  lastError?: string;
  receipt?: AutomationNotificationReadResult;
}

interface AutomationCommandApi {
  automation(id: string): Promise<AutomationRecord>;
  dispatchAutomationCommand(command: AutomationCommandEnvelope): Promise<AutomationCommandResult>;
  automationCommandStatus(commandId: string): Promise<AutomationCommandResult | undefined>;
  dispatchAutomationNotificationRead(
    command: AutomationNotificationReadCommand,
  ): Promise<AutomationNotificationReadResult>;
}

export interface ExecutedAutomationCommand {
  envelope: AutomationCommandEnvelope;
  result: AutomationCommandResult;
}

export interface ExecutedAutomationNotificationCommand {
  envelope: AutomationNotificationReadCommand;
  result: AutomationNotificationReadResult;
}

export class AutomationCommandRejectedError extends Error {
  readonly result: AutomationCommandResult;
  readonly exitCode: number;

  constructor(result: AutomationCommandResult) {
    const code = result.error?.code ?? 'automation_command_rejected';
    const detail = result.error?.message ?? `automation command ${result.commandId} was rejected`;
    const advice = code.includes('revision_conflict')
      ? ' Refresh the automation and issue the mutation with a new command ID.'
      : '';
    super(`${code}: ${detail} (automation command ${result.commandId}).${advice}`);
    this.name = 'AutomationCommandRejectedError';
    this.result = result;
    this.exitCode = code.includes('revision_conflict')
      ? CLI_EXIT_CODE.REVISION_CONFLICT
      : commandRejectionExitCode(code);
  }
}

export class AmbiguousAutomationCommandError extends Error {
  readonly commandId: string;
  readonly serverOffline: boolean;

  constructor(commandId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. Automation command ${commandId} may or may not have reached the server; `
      + 'it will not be retried with a new identity. Re-run the exact same mutation with '
      + `--command-id ${commandId}; any different mutation with that ID is locked out.`,
    );
    this.name = 'AmbiguousAutomationCommandError';
    this.commandId = commandId;
    this.serverOffline = isServerDown(cause);
  }
}

export class AmbiguousAutomationNotificationCommandError extends Error {
  readonly commandId: string;
  readonly serverOffline: boolean;

  constructor(commandId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. Notification read command ${commandId} has an ambiguous outcome. `
      + `Re-run the same read-through mutation with --command-id ${commandId}; its exact replay is idempotent.`,
    );
    this.name = 'AmbiguousAutomationNotificationCommandError';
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

export function localAutomationCommandPath(commandId: string, stateRoot = cliStateRoot()): string {
  return join(stateRoot, 'automation-commands', `${assertUuid(commandId, 'commandId')}.json`);
}

export function localAutomationNotificationCommandPath(
  commandId: string,
  stateRoot = cliStateRoot(),
): string {
  return join(stateRoot, 'automation-notification-commands', `${assertUuid(commandId, 'commandId')}.json`);
}

function parseLocalAutomationRecord(value: unknown, path: string): LocalAutomationCommandRecord {
  const source = object(value);
  if (
    source?.schema !== AUTOMATION_SCHEMA
    || source.version !== VERSION
    || !object(source.envelope)
    || !['prepared', 'dispatching', 'uncertain', 'settled'].includes(String(source.state))
    || !Number.isSafeInteger(source.attempts)
    || Number(source.attempts) < 0
    || typeof source.createdAt !== 'string'
    || typeof source.updatedAt !== 'string'
  ) throw new Error(`invalid durable CLI automation command record: ${path}`);
  validateAutomationCommandEnvelope(source.envelope as AutomationCommandEnvelope);
  if (source.receipt !== undefined) parseAutomationCommandResult(source.receipt);
  return value as LocalAutomationCommandRecord;
}

function parseLocalNotificationRecord(
  value: unknown,
  path: string,
): LocalAutomationNotificationCommandRecord {
  const source = object(value);
  if (
    source?.schema !== NOTIFICATION_SCHEMA
    || source.version !== VERSION
    || !object(source.envelope)
    || !['prepared', 'dispatching', 'uncertain', 'settled'].includes(String(source.state))
    || !Number.isSafeInteger(source.attempts)
    || Number(source.attempts) < 0
    || typeof source.createdAt !== 'string'
    || typeof source.updatedAt !== 'string'
  ) throw new Error(`invalid durable CLI automation notification command record: ${path}`);
  validateAutomationNotificationReadCommand(source.envelope as AutomationNotificationReadCommand);
  if (source.receipt !== undefined) parseAutomationNotificationReadResult(source.receipt);
  return value as LocalAutomationNotificationCommandRecord;
}

export function loadLocalAutomationCommand(
  commandId: string,
  stateRoot = cliStateRoot(),
): LocalAutomationCommandRecord | undefined {
  const path = localAutomationCommandPath(commandId, stateRoot);
  try {
    return parseLocalAutomationRecord(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    if (object(error)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function loadLocalAutomationNotificationCommand(
  commandId: string,
  stateRoot = cliStateRoot(),
): LocalAutomationNotificationCommandRecord | undefined {
  const path = localAutomationNotificationCommandPath(commandId, stateRoot);
  try {
    return parseLocalNotificationRecord(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    if (object(error)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function settleAutomation(
  prior: LocalAutomationCommandRecord,
  receipt: AutomationCommandResult,
  stateRoot: string,
): void {
  atomicJson(localAutomationCommandPath(prior.envelope.commandId, stateRoot), {
    ...prior,
    state: receipt.status === 'pending' ? 'uncertain' : 'settled',
    updatedAt: new Date().toISOString(),
    receipt,
    lastError: receipt.status === 'pending' ? 'server receipt remains pending' : undefined,
  } satisfies LocalAutomationCommandRecord);
}

export class AutomationCommandClient {
  readonly actor: string;
  private readonly api: AutomationCommandApi;
  private readonly stateRoot: string;
  private readonly beforeDispatch: (() => void) | undefined;

  constructor(
    api: AutomationCommandApi,
    options: { stateRoot?: string; actor?: string; beforeDispatch?: () => void } = {},
  ) {
    this.api = api;
    this.stateRoot = options.stateRoot ?? cliStateRoot();
    this.actor = options.actor ?? loadActorIdentity(this.stateRoot);
    this.beforeDispatch = options.beforeDispatch;
  }

  private existingEnvelope(
    commandId: string,
    automationId: string,
    intent: AutomationCommandIntent,
  ): AutomationCommandEnvelope | undefined {
    const local = loadLocalAutomationCommand(commandId, this.stateRoot);
    if (!local) return undefined;
    if (local.envelope.automationId !== automationId) {
      throw new Error(`commandId ${commandId} is already bound to automation ${local.envelope.automationId}`);
    }
    if (!automationIntentEqual(local.envelope.intent, intent)) {
      throw new Error(`commandId ${commandId} is locked to a different automation mutation`);
    }
    return local.envelope;
  }

  private async prepare(
    automationId: string,
    intent: AutomationCommandIntent,
    commandIdInput?: string,
  ): Promise<AutomationCommandEnvelope> {
    this.beforeDispatch?.();
    const commandId = assertUuid(commandIdInput ?? randomUUID(), 'commandId');
    const normalizedAutomationId = assertUuid(automationId, 'automationId');
    const existing = this.existingEnvelope(commandId, normalizedAutomationId, intent);
    claimCommandId(commandId, 'automation', { automationId: normalizedAutomationId, intent }, this.stateRoot);
    if (existing) return existing;
    const expectedRevision = intent.type === 'automation.create'
      ? 0
      : (await this.api.automation(normalizedAutomationId)).revision;
    this.beforeDispatch?.();
    const envelope: AutomationCommandEnvelope = {
      protocol: 'spaghedag.automation-commands', version: 1, commandId,
      automationId: normalizedAutomationId, expectedRevision, actor: this.actor, intent,
    };
    validateAutomationCommandEnvelope(envelope);
    const now = new Date().toISOString();
    const created = atomicJsonCreate(localAutomationCommandPath(commandId, this.stateRoot), {
      schema: AUTOMATION_SCHEMA, version: VERSION, envelope, state: 'prepared', attempts: 0,
      createdAt: now, updatedAt: now,
    } satisfies LocalAutomationCommandRecord);
    if (created) return envelope;
    const winner = this.existingEnvelope(commandId, normalizedAutomationId, intent);
    if (!winner) throw new Error(`automation commandId ${commandId} was claimed concurrently`);
    return winner;
  }

  async execute(
    automationId: string,
    intent: AutomationCommandIntent,
    options: { commandId?: string } = {},
  ): Promise<ExecutedAutomationCommand> {
    const envelope = await this.prepare(automationId, intent, options.commandId);
    this.beforeDispatch?.();
    let prior = loadLocalAutomationCommand(envelope.commandId, this.stateRoot);
    if (!prior) throw new Error(`durable automation command ${envelope.commandId} disappeared before dispatch`);

    if (prior.attempts > 0) {
      const remote = await this.api.automationCommandStatus(envelope.commandId);
      if (remote) {
        if (remote.commandId !== envelope.commandId || remote.automationId !== envelope.automationId || remote.intentType !== envelope.intent.type) {
          throw new AmbiguousAutomationCommandError(envelope.commandId, new Error('server reconciliation returned a different automation command'));
        }
        settleAutomation(prior, remote, this.stateRoot);
        if (remote.status === 'rejected') throw new AutomationCommandRejectedError(remote);
        return { envelope, result: remote };
      }
    }

    const attemptedAt = new Date().toISOString();
    const dispatching: LocalAutomationCommandRecord = {
      ...prior, state: 'dispatching', attempts: prior.attempts + 1,
      lastAttemptAt: attemptedAt, updatedAt: attemptedAt,
    };
    atomicJson(localAutomationCommandPath(envelope.commandId, this.stateRoot), dispatching);
    let result: AutomationCommandResult;
    try {
      result = parseAutomationCommandResult(await this.api.dispatchAutomationCommand(envelope));
    } catch (error) {
      const failedAt = new Date().toISOString();
      if (error instanceof ServerError && error.status !== undefined && error.status >= 400 && error.status < 500) {
        atomicJson(localAutomationCommandPath(envelope.commandId, this.stateRoot), {
          ...dispatching, state: 'settled', updatedAt: failedAt, lastError: error.message,
        } satisfies LocalAutomationCommandRecord);
        throw error;
      }
      atomicJson(localAutomationCommandPath(envelope.commandId, this.stateRoot), {
        ...dispatching, state: 'uncertain', updatedAt: failedAt,
        lastError: error instanceof Error ? error.message : String(error),
      } satisfies LocalAutomationCommandRecord);
      throw new AmbiguousAutomationCommandError(envelope.commandId, error);
    }
    if (result.commandId !== envelope.commandId || result.automationId !== envelope.automationId || result.intentType !== envelope.intent.type) {
      const error = new Error('server returned an automation receipt for a different command');
      atomicJson(localAutomationCommandPath(envelope.commandId, this.stateRoot), {
        ...dispatching, state: 'uncertain', updatedAt: new Date().toISOString(), lastError: error.message,
      } satisfies LocalAutomationCommandRecord);
      throw new AmbiguousAutomationCommandError(envelope.commandId, error);
    }
    settleAutomation(dispatching, result, this.stateRoot);
    if (result.status === 'rejected') throw new AutomationCommandRejectedError(result);
    return { envelope, result };
  }
}

export class AutomationNotificationCommandClient {
  readonly actor: string;
  private readonly api: Pick<AutomationCommandApi, 'dispatchAutomationNotificationRead'>;
  private readonly stateRoot: string;

  constructor(
    api: Pick<AutomationCommandApi, 'dispatchAutomationNotificationRead'>,
    options: { stateRoot?: string; actor?: string } = {},
  ) {
    this.api = api;
    this.stateRoot = options.stateRoot ?? cliStateRoot();
    this.actor = options.actor ?? loadActorIdentity(this.stateRoot);
  }

  async execute(
    throughCursor: number,
    options: { commandId?: string } = {},
  ): Promise<ExecutedAutomationNotificationCommand> {
    if (!Number.isSafeInteger(throughCursor) || throughCursor < 0) {
      throw new Error('throughCursor must be a non-negative safe integer');
    }
    const commandId = assertUuid(options.commandId ?? randomUUID(), 'commandId');
    const mutation = { actor: this.actor, throughCursor };
    claimCommandId(commandId, 'automation-notification', mutation, this.stateRoot);
    let local = loadLocalAutomationNotificationCommand(commandId, this.stateRoot);
    if (local && (local.envelope.actor !== this.actor || local.envelope.throughCursor !== throughCursor)) {
      throw new Error(`commandId ${commandId} is locked to a different notification read mutation`);
    }
    if (!local) {
      const envelope: AutomationNotificationReadCommand = {
        protocol: 'spaghedag.automation-notification-commands', version: 1,
        commandId, actor: this.actor, throughCursor,
      };
      validateAutomationNotificationReadCommand(envelope);
      const now = new Date().toISOString();
      const created = atomicJsonCreate(localAutomationNotificationCommandPath(commandId, this.stateRoot), {
        schema: NOTIFICATION_SCHEMA, version: VERSION, envelope, state: 'prepared', attempts: 0,
        createdAt: now, updatedAt: now,
      } satisfies LocalAutomationNotificationCommandRecord);
      local = loadLocalAutomationNotificationCommand(commandId, this.stateRoot);
      if (!created && (!local || local.envelope.actor !== this.actor || local.envelope.throughCursor !== throughCursor)) {
        throw new Error(`notification commandId ${commandId} was claimed concurrently`);
      }
    }
    if (!local) throw new Error(`durable notification command ${commandId} disappeared before dispatch`);
    const attemptedAt = new Date().toISOString();
    const dispatching: LocalAutomationNotificationCommandRecord = {
      ...local, state: 'dispatching', attempts: local.attempts + 1,
      lastAttemptAt: attemptedAt, updatedAt: attemptedAt,
    };
    atomicJson(localAutomationNotificationCommandPath(commandId, this.stateRoot), dispatching);
    let result: AutomationNotificationReadResult;
    try {
      result = parseAutomationNotificationReadResult(
        await this.api.dispatchAutomationNotificationRead(dispatching.envelope),
      );
    } catch (error) {
      if (error instanceof ServerError && error.status !== undefined && error.status >= 400 && error.status < 500) {
        atomicJson(localAutomationNotificationCommandPath(commandId, this.stateRoot), {
          ...dispatching, state: 'settled', updatedAt: new Date().toISOString(),
          lastError: error.message,
        } satisfies LocalAutomationNotificationCommandRecord);
        throw error;
      }
      atomicJson(localAutomationNotificationCommandPath(commandId, this.stateRoot), {
        ...dispatching, state: 'uncertain', updatedAt: new Date().toISOString(),
        lastError: error instanceof Error ? error.message : String(error),
      } satisfies LocalAutomationNotificationCommandRecord);
      throw new AmbiguousAutomationNotificationCommandError(commandId, error);
    }
    if (result.commandId !== commandId || result.actor !== this.actor || result.throughCursor !== throughCursor) {
      const error = new Error('server returned a notification receipt for a different command');
      atomicJson(localAutomationNotificationCommandPath(commandId, this.stateRoot), {
        ...dispatching, state: 'uncertain', updatedAt: new Date().toISOString(), lastError: error.message,
      } satisfies LocalAutomationNotificationCommandRecord);
      throw new AmbiguousAutomationNotificationCommandError(commandId, error);
    }
    atomicJson(localAutomationNotificationCommandPath(commandId, this.stateRoot), {
      ...dispatching, state: 'settled', updatedAt: new Date().toISOString(), receipt: result,
      lastError: undefined,
    } satisfies LocalAutomationNotificationCommandRecord);
    return { envelope: dispatching.envelope, result };
  }
}
