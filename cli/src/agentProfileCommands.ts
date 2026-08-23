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
  parseAgentProfileRegistryCommandResult,
  validateAgentProfileRegistryEnvelope,
} from './agentProfiles.js';
import { claimCommandId } from './commandIdLocks.js';
import { CLI_EXIT_CODE, commandRejectionExitCode } from './exitCodes.js';
import { cliStateRoot, loadActorIdentity } from './taskCommands.js';
import type {
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandIntent,
  AgentProfileRegistryCommandResult,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCHEMA = 'spaghedag.cli-agent-profile-command' as const;
const VERSION = 1 as const;

export type LocalAgentProfileCommandState = 'prepared' | 'dispatching' | 'uncertain' | 'settled';

export interface LocalAgentProfileCommandRecord {
  schema: typeof SCHEMA;
  version: typeof VERSION;
  envelope: AgentProfileRegistryCommandEnvelope;
  state: LocalAgentProfileCommandState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  lastError?: string;
  receipt?: AgentProfileRegistryCommandResult;
}

interface AgentProfileCommandApi {
  agentProfileCatalog(projectId?: string): Promise<AgentProfileCatalog>;
  dispatchAgentProfileRegistryCommand(
    command: AgentProfileRegistryCommandEnvelope,
  ): Promise<AgentProfileRegistryCommandResult>;
  agentProfileCommandStatus(commandId: string): Promise<AgentProfileRegistryCommandResult | undefined>;
}

export interface ExecutedAgentProfileCommand {
  envelope: AgentProfileRegistryCommandEnvelope;
  result: AgentProfileRegistryCommandResult;
}

export class AgentProfileRegistryCommandRejectedError extends Error {
  readonly result: AgentProfileRegistryCommandResult;
  readonly exitCode: number;

  constructor(result: AgentProfileRegistryCommandResult) {
    const code = result.error?.code ?? 'agent_profile_command_rejected';
    const detail = result.error?.message ?? `Agent Profile command ${result.commandId} was rejected`;
    const advice = code.includes('revision_conflict') || code.includes('catalog')
      ? ' Refresh the Agent Profile catalog and issue the mutation with a new command ID.'
      : '';
    super(`${code}: ${detail} (Agent Profile command ${result.commandId}).${advice}`);
    this.name = 'AgentProfileRegistryCommandRejectedError';
    this.result = result;
    this.exitCode = code.includes('revision_conflict')
      ? CLI_EXIT_CODE.REVISION_CONFLICT
      : commandRejectionExitCode(code);
  }
}

export class AmbiguousAgentProfileCommandError extends Error {
  readonly commandId: string;
  readonly serverOffline: boolean;

  constructor(commandId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. Agent Profile command ${commandId} has an ambiguous outcome and is locked. `
      + 'Re-run the exact mutation with the same --command-id to reconcile it by GET; '
      + 'the CLI will never POST that uncertain command again.',
    );
    this.name = 'AmbiguousAgentProfileCommandError';
    this.commandId = commandId;
    this.serverOffline = isServerDown(cause);
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function uuid(value: string, label: string): string {
  const normalized = value.toLowerCase();
  if (!UUID_RE.test(normalized)) throw new Error(`${label} must be a canonical UUID`);
  return normalized;
}

function pathFor(commandId: string, stateRoot: string): string {
  return join(stateRoot, 'agent-profile-commands', `${uuid(commandId, 'commandId')}.json`);
}

export function localAgentProfileCommandPath(
  commandId: string,
  stateRoot = cliStateRoot(),
): string {
  return pathFor(commandId, stateRoot);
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
    try { unlinkSync(temporary); } catch { /* private unique temp */ }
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

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const item = object(value);
  if (!item) return value;
  return Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])]));
}

function sameIntent(left: AgentProfileRegistryCommandIntent, right: AgentProfileRegistryCommandIntent): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function assertReceiptTarget(
  envelope: AgentProfileRegistryCommandEnvelope,
  receipt: AgentProfileRegistryCommandResult,
): void {
  if (receipt.status !== 'applied') return;
  const intent = envelope.intent;
  if (intent.type === 'agent-profile.delete') {
    if (receipt.result?.deletedProfileId !== intent.profileId) {
      throw new Error('server Agent Profile receipt identifies a different deleted profile');
    }
    return;
  }
  const entry = receipt.result?.entry;
  if (!entry) throw new Error('server Agent Profile receipt omits the applied profile entry');
  if (intent.type === 'agent-profile.create') {
    if (entry.sourceType !== 'native'
      || entry.scope !== intent.scope
      || entry.projectId !== intent.projectId
      || entry.enabled !== intent.enabled
      || !sameIntent(
        { type: 'agent-profile.create', scope: entry.scope, ...(entry.projectId ? { projectId: entry.projectId } : {}), enabled: entry.enabled, definition: entry.revision.definition },
        intent,
      )) {
      throw new Error('server Agent Profile create receipt contradicts the exact requested definition or scope');
    }
    return;
  }
  if (entry.profileId !== intent.profileId) {
    throw new Error('server Agent Profile receipt identifies a different profile');
  }
  if (intent.type === 'agent-profile.set-enabled'
    && (entry.currentRevisionId !== intent.expectedProfileRevisionId || entry.enabled !== intent.enabled)) {
    throw new Error('server Agent Profile enablement receipt contradicts the exact requested state');
  }
  if (intent.type === 'agent-profile.update'
    && JSON.stringify(canonical(entry.revision.definition)) !== JSON.stringify(canonical(intent.definition))) {
    throw new Error('server Agent Profile update receipt contradicts the exact requested definition');
  }
}

function parseLocal(value: unknown, path: string): LocalAgentProfileCommandRecord {
  const item = object(value);
  if (
    item?.schema !== SCHEMA
    || item.version !== VERSION
    || !object(item.envelope)
    || !['prepared', 'dispatching', 'uncertain', 'settled'].includes(String(item.state))
    || !Number.isSafeInteger(item.attempts)
    || Number(item.attempts) < 0
    || typeof item.createdAt !== 'string'
    || typeof item.updatedAt !== 'string'
  ) throw new Error(`invalid durable CLI Agent Profile command record: ${path}`);
  validateAgentProfileRegistryEnvelope(item.envelope);
  if (item.receipt !== undefined) parseAgentProfileRegistryCommandResult(item.receipt);
  return value as LocalAgentProfileCommandRecord;
}

export function loadLocalAgentProfileCommand(
  commandId: string,
  stateRoot = cliStateRoot(),
): LocalAgentProfileCommandRecord | undefined {
  const path = pathFor(commandId, stateRoot);
  try {
    return parseLocal(JSON.parse(readFileSync(path, 'utf8')), path);
  } catch (error) {
    if (object(error)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function save(record: LocalAgentProfileCommandRecord, stateRoot: string): void {
  atomicJson(pathFor(record.envelope.commandId, stateRoot), record);
}

function settle(
  prior: LocalAgentProfileCommandRecord,
  receipt: AgentProfileRegistryCommandResult,
  stateRoot: string,
): void {
  save({
    ...prior,
    state: 'settled',
    updatedAt: new Date().toISOString(),
    receipt,
    lastError: undefined,
  }, stateRoot);
}

export class AgentProfileRegistryCommandClient {
  readonly actor: string;
  private readonly api: AgentProfileCommandApi;
  private readonly stateRoot: string;
  private readonly beforeDispatch: (() => void) | undefined;

  constructor(
    api: AgentProfileCommandApi,
    options: { stateRoot?: string; actor?: string; beforeDispatch?: () => void } = {},
  ) {
    this.api = api;
    this.stateRoot = options.stateRoot ?? cliStateRoot();
    this.actor = options.actor ?? loadActorIdentity(this.stateRoot);
    this.beforeDispatch = options.beforeDispatch;
  }

  private existingEnvelope(
    commandId: string,
    intent: AgentProfileRegistryCommandIntent,
  ): AgentProfileRegistryCommandEnvelope | undefined {
    const local = loadLocalAgentProfileCommand(commandId, this.stateRoot);
    if (!local) return undefined;
    if (!sameIntent(local.envelope.intent, intent)) {
      throw new Error(`commandId ${commandId} is locked to a different Agent Profile mutation`);
    }
    return local.envelope;
  }

  private async prepare(
    intent: AgentProfileRegistryCommandIntent,
    options: { commandId?: string; projectId?: string },
  ): Promise<AgentProfileRegistryCommandEnvelope> {
    this.beforeDispatch?.();
    const commandId = uuid(options.commandId ?? randomUUID(), 'commandId');
    const existing = this.existingEnvelope(commandId, intent);
    if (existing) {
      claimCommandId(commandId, 'agent-profile', intent, this.stateRoot);
      return existing;
    }
    claimCommandId(commandId, 'agent-profile', intent, this.stateRoot);
    const candidate: AgentProfileRegistryCommandEnvelope = {
      protocol: 'spaghedag.agent-profile-commands', version: 1,
      commandId, expectedRevision: 0, actor: this.actor, intent,
    };
    let validated: AgentProfileRegistryCommandEnvelope;
    try {
      validated = validateAgentProfileRegistryEnvelope(candidate);
    } catch (error) {
      throw new Error(`invalid input: ${error instanceof Error ? error.message : String(error)}`);
    }
    const catalog = await this.api.agentProfileCatalog(options.projectId);
    this.beforeDispatch?.();
    const envelope = { ...validated, expectedRevision: catalog.revision };
    const now = new Date().toISOString();
    const created = atomicJsonCreate(pathFor(commandId, this.stateRoot), {
      schema: SCHEMA, version: VERSION, envelope, state: 'prepared', attempts: 0,
      createdAt: now, updatedAt: now,
    } satisfies LocalAgentProfileCommandRecord);
    if (created) return envelope;
    const winner = this.existingEnvelope(commandId, intent);
    if (!winner) throw new Error(`Agent Profile commandId ${commandId} was claimed concurrently`);
    return winner;
  }

  async execute(
    intent: AgentProfileRegistryCommandIntent,
    options: { commandId?: string; projectId?: string } = {},
  ): Promise<ExecutedAgentProfileCommand> {
    const envelope = await this.prepare(intent, options);
    this.beforeDispatch?.();
    let prior = loadLocalAgentProfileCommand(envelope.commandId, this.stateRoot);
    if (!prior) throw new Error(`durable Agent Profile command ${envelope.commandId} disappeared before dispatch`);

    if (prior.receipt) {
      assertReceiptTarget(envelope, prior.receipt);
      if (prior.receipt.status === 'rejected') throw new AgentProfileRegistryCommandRejectedError(prior.receipt);
      return { envelope, result: prior.receipt };
    }
    if (prior.attempts > 0) {
      let remote: AgentProfileRegistryCommandResult | undefined;
      try {
        remote = await this.api.agentProfileCommandStatus(envelope.commandId);
      } catch (error) {
        throw new AmbiguousAgentProfileCommandError(envelope.commandId, error);
      }
      if (!remote) {
        throw new AmbiguousAgentProfileCommandError(
          envelope.commandId,
          new Error('server has no terminal receipt for the previously attempted command'),
        );
      }
      if (remote.commandId !== envelope.commandId || remote.intentType !== envelope.intent.type) {
        throw new AmbiguousAgentProfileCommandError(
          envelope.commandId,
          new Error('server reconciliation returned a different Agent Profile command'),
        );
      }
      try {
        assertReceiptTarget(envelope, remote);
      } catch (error) {
        throw new AmbiguousAgentProfileCommandError(envelope.commandId, error);
      }
      settle(prior, remote, this.stateRoot);
      if (remote.status === 'rejected') throw new AgentProfileRegistryCommandRejectedError(remote);
      return { envelope, result: remote };
    }

    const attemptedAt = new Date().toISOString();
    const dispatching: LocalAgentProfileCommandRecord = {
      ...prior,
      state: 'dispatching',
      attempts: prior.attempts + 1,
      lastAttemptAt: attemptedAt,
      updatedAt: attemptedAt,
    };
    save(dispatching, this.stateRoot);
    let result: AgentProfileRegistryCommandResult;
    try {
      result = parseAgentProfileRegistryCommandResult(
        await this.api.dispatchAgentProfileRegistryCommand(envelope),
      );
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
      throw new AmbiguousAgentProfileCommandError(envelope.commandId, error);
    }
    if (result.commandId !== envelope.commandId || result.intentType !== envelope.intent.type) {
      const mismatch = new Error('server returned an Agent Profile receipt for a different command');
      save({
        ...dispatching, state: 'uncertain', updatedAt: new Date().toISOString(), lastError: mismatch.message,
      }, this.stateRoot);
      throw new AmbiguousAgentProfileCommandError(envelope.commandId, mismatch);
    }
    try {
      assertReceiptTarget(envelope, result);
    } catch (error) {
      save({
        ...dispatching,
        state: 'uncertain',
        updatedAt: new Date().toISOString(),
        lastError: error instanceof Error ? error.message : String(error),
      }, this.stateRoot);
      throw new AmbiguousAgentProfileCommandError(envelope.commandId, error);
    }
    settle(dispatching, result, this.stateRoot);
    if (result.status === 'rejected') throw new AgentProfileRegistryCommandRejectedError(result);
    return { envelope, result };
  }
}

export function agentProfileResultEntry(command: ExecutedAgentProfileCommand): AgentProfileCatalogEntry {
  const entry = command.result.result?.entry;
  if (!entry) throw new Error(`Agent Profile command ${command.envelope.commandId} returned no entry`);
  return entry;
}
