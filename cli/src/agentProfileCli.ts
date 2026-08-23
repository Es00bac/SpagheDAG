import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { Api } from './api.js';
import {
  formatAgentProfileCatalogHuman,
  formatAgentProfileRevisionHuman,
  parseAgentProfileDefinition,
} from './agentProfiles.js';
import {
  AgentProfileRegistryCommandClient,
  agentProfileResultEntry,
  loadLocalAgentProfileCommand,
} from './agentProfileCommands.js';
import { resolveProjectSpec } from './projects.js';
import type {
  AgentProfileDefinitionInput,
  AgentProfileRegistryCommandIntent,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROFILE_RE = /^agent_[0-9a-f]{64}$/;
const REVISION_RE = /^apr_[0-9a-f]{64}$/;
const MAX_DEFINITION_FILE_BYTES = 1_200_000;

export const AGENT_PROFILE_OPTION_NAMES = ['definition-file'] as const;

interface Io {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
}

interface Context {
  api: Api;
  args: string[];
  values: Record<string, unknown>;
  io?: Io;
  /** Private test/embedder override; normal CLI uses its configured state root. */
  commandStateRoot?: string;
}

function supplied(value: unknown): boolean {
  return value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0);
}

function allowed(values: Record<string, unknown>, names: readonly string[], usage: string): void {
  const permit = new Set([...names, 'help', 'version']);
  const unknown = Object.entries(values).find(([key, value]) => !permit.has(key) && supplied(value));
  if (unknown) throw new Error(`${usage}; --${unknown[0]} is not valid for this command`);
}

function profileId(value: string): string {
  if (!PROFILE_RE.test(value)) throw new Error('profile ID must be agent_ followed by 64 lowercase hex characters');
  return value;
}

function commandId(value: unknown): string {
  const result = String(value ?? randomUUID()).toLowerCase();
  if (!UUID_RE.test(result)) throw new Error('--command-id must be a canonical UUID');
  return result;
}

function readDefinition(path: string): AgentProfileDefinitionInput {
  const size = statSync(path).size;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_DEFINITION_FILE_BYTES) {
    throw new Error(`Agent Profile definition file must be 1..${MAX_DEFINITION_FILE_BYTES} bytes`);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Agent Profile definition file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseAgentProfileDefinition(decoded);
}

function canonical(value: unknown): string {
  const normalize = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(normalize);
    if (typeof candidate !== 'object' || candidate === null) return candidate;
    const record = candidate as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, normalize(record[key])]));
  };
  return JSON.stringify(normalize(value));
}

function requireSameDefinition(
  prior: AgentProfileDefinitionInput,
  requested: AgentProfileDefinitionInput,
  id: string,
): void {
  if (canonical(prior) !== canonical(requested)) {
    throw new Error(`commandId ${id} is locked to a different Agent Profile definition`);
  }
}

export async function runAgentProfileCli(context: Context): Promise<number> {
  const { api, args, values } = context;
  const io = context.io ?? { stdout: process.stdout, stderr: process.stderr };
  const [sub, ...rest] = args;
  const resolveProject = async (): Promise<string | undefined> => {
    const spec = typeof values.project === 'string' ? values.project : undefined;
    return spec ? resolveProjectSpec(await api.projects(), spec).id : undefined;
  };

  if (sub === 'list') {
    if (rest.length) throw new Error('usage: spaghedag agent-profile list [--project <id-or-name>] [--json]');
    allowed(values, ['project', 'json'], 'usage: spaghedag agent-profile list [--project <id-or-name>] [--json]');
    const catalog = await api.agentProfileCatalog(await resolveProject());
    io.stdout.write(values.json ? `${JSON.stringify(catalog)}\n` : `${formatAgentProfileCatalogHuman(catalog)}\n`);
    return 0;
  }

  if (sub === 'show') {
    const [rawProfileId, revisionId, extra] = rest;
    if (!rawProfileId || extra) throw new Error('usage: spaghedag agent-profile show <profile-id> [revision-id] [--project <id-or-name>] [--json]');
    allowed(values, ['project', 'json'], 'usage: spaghedag agent-profile show <profile-id> [revision-id] [--project <id-or-name>] [--json]');
    const id = profileId(rawProfileId);
    const projectId = await resolveProject();
    if (revisionId) {
      if (!REVISION_RE.test(revisionId)) throw new Error('revision ID must be apr_ followed by 64 lowercase hex characters');
      const resource = await api.agentProfileRevision(id, revisionId, projectId);
      io.stdout.write(values.json ? `${JSON.stringify(resource)}\n` : `${formatAgentProfileRevisionHuman(resource.revision)}\n`);
    } else {
      const detail = await api.agentProfileDetail(id, projectId);
      if (detail.entry && detail.entry.profileId !== id) throw new Error('server returned a different Agent Profile');
      if (values.json) io.stdout.write(`${JSON.stringify(detail)}\n`);
      else {
        const current = detail.entry?.revision ?? detail.revisions[0];
        if (!current) throw new Error('Agent Profile detail contains no immutable revisions');
        io.stdout.write(`${formatAgentProfileRevisionHuman(current)}\n`);
        io.stdout.write(`Installed: ${detail.installed ? 'yes' : 'no'} · immutable revisions: ${detail.revisions.length}\n`);
      }
    }
    return 0;
  }

  if (sub === 'create') {
    if (rest.length) throw new Error('usage: spaghedag agent-profile create --scope <user|project> --definition-file <json> [--disabled] [--project <id-or-name>] [--command-id <uuid>] [--json]');
    allowed(values, ['scope', 'definition-file', 'disabled', 'project', 'command-id', 'json'], 'usage: spaghedag agent-profile create --scope <user|project> --definition-file <json> [...]');
    const scope = String(values.scope ?? '');
    if (scope !== 'user' && scope !== 'project') throw new Error('--scope must be user or project');
    if (typeof values['definition-file'] !== 'string') throw new Error('agent-profile create requires --definition-file <json>');
    const definition = readDefinition(values['definition-file']);
    const id = commandId(values['command-id']);
    const projectId = await resolveProject();
    if (scope === 'project' && !projectId) throw new Error('project-scoped Agent Profile create requires --project');
    if (scope === 'user' && projectId) throw new Error('user-scoped Agent Profile create forbids --project');
    const enabled = values.disabled !== true;
    const prior = loadLocalAgentProfileCommand(id, context.commandStateRoot);
    let commandIntent: Extract<AgentProfileRegistryCommandIntent, { type: 'agent-profile.create' }>;
    if (prior) {
      if (prior.envelope.intent.type !== 'agent-profile.create') throw new Error(`commandId ${id} is locked to a different Agent Profile mutation`);
      commandIntent = prior.envelope.intent;
      if (commandIntent.scope !== scope || commandIntent.projectId !== projectId || commandIntent.enabled !== enabled) {
        throw new Error(`commandId ${id} is locked to different Agent Profile create options`);
      }
      requireSameDefinition(commandIntent.definition, definition, id);
    } else {
      commandIntent = { type: 'agent-profile.create', scope, ...(projectId ? { projectId } : {}), enabled, definition };
    }
    const executed = await new AgentProfileRegistryCommandClient(api, {
      ...(context.commandStateRoot ? { stateRoot: context.commandStateRoot } : {}),
    }).execute(commandIntent, {
      commandId: id, ...(projectId ? { projectId } : {}),
    });
    const entry = agentProfileResultEntry(executed);
    if (values.json) io.stdout.write(`${JSON.stringify(executed.result)}\n`);
    else io.stderr.write(
      `created Agent Profile ${entry.revision.definition.name} · ${entry.profileId} · ${entry.currentRevisionId}`
      + ` · ${entry.enabled ? 'enabled' : 'disabled'} for future task admission · command ${id}\n`
      + 'in-turn model/review lane only; node-session context is not workspace isolation; output correctness remains unverified\n',
    );
    return 0;
  }

  if (sub === 'update') {
    const [rawProfileId, extra] = rest;
    if (!rawProfileId || extra) throw new Error('usage: spaghedag agent-profile update <profile-id> --definition-file <json> [--project <id-or-name>] [--command-id <uuid>] [--json]');
    allowed(values, ['definition-file', 'project', 'command-id', 'json'], 'usage: spaghedag agent-profile update <profile-id> --definition-file <json> [...]');
    if (typeof values['definition-file'] !== 'string') throw new Error('agent-profile update requires --definition-file <json>');
    const id = commandId(values['command-id']);
    const target = profileId(rawProfileId);
    const definition = readDefinition(values['definition-file']);
    const projectId = await resolveProject();
    const prior = loadLocalAgentProfileCommand(id, context.commandStateRoot);
    let commandIntent: Extract<AgentProfileRegistryCommandIntent, { type: 'agent-profile.update' }>;
    if (prior) {
      if (prior.envelope.intent.type !== 'agent-profile.update' || prior.envelope.intent.profileId !== target) {
        throw new Error(`commandId ${id} is locked to a different Agent Profile mutation`);
      }
      requireSameDefinition(prior.envelope.intent.definition, definition, id);
      commandIntent = prior.envelope.intent;
    } else {
      const detail = await api.agentProfileDetail(target, projectId);
      if (!detail.entry?.mutable) throw new Error('Agent Profile is not a mutable installed native profile');
      commandIntent = {
        type: 'agent-profile.update', profileId: target,
        expectedProfileRevisionId: detail.entry.currentRevisionId, definition,
      };
    }
    const executed = await new AgentProfileRegistryCommandClient(api, {
      ...(context.commandStateRoot ? { stateRoot: context.commandStateRoot } : {}),
    }).execute(commandIntent, {
      commandId: id, ...(projectId ? { projectId } : {}),
    });
    const entry = agentProfileResultEntry(executed);
    if (values.json) io.stdout.write(`${JSON.stringify(executed.result)}\n`);
    else io.stderr.write(
      `updated Agent Profile ${entry.revision.definition.name} · ${entry.profileId} · ${entry.currentRevisionId}`
      + ` · existing exact native pins remain valid; explicitly rebind a graph to use this revision · command ${id}\n`,
    );
    return 0;
  }

  if (sub === 'enable' || sub === 'disable' || sub === 'delete') {
    const [rawProfileId, extra] = rest;
    if (!rawProfileId || extra) throw new Error(`usage: spaghedag agent-profile ${sub} <profile-id> [--project <id-or-name>] [--command-id <uuid>] [--json]`);
    allowed(values, ['project', 'command-id', 'json'], `usage: spaghedag agent-profile ${sub} <profile-id> [...]`);
    const target = profileId(rawProfileId);
    const id = commandId(values['command-id']);
    const projectId = await resolveProject();
    const prior = loadLocalAgentProfileCommand(id, context.commandStateRoot);
    let commandIntent: AgentProfileRegistryCommandIntent;
    if (prior) {
      commandIntent = prior.envelope.intent;
      const expectedType = sub === 'delete' ? 'agent-profile.delete' : 'agent-profile.set-enabled';
      if (commandIntent.type !== expectedType
        || !('profileId' in commandIntent)
        || commandIntent.profileId !== target
        || (commandIntent.type === 'agent-profile.set-enabled' && commandIntent.enabled !== (sub === 'enable'))) {
        throw new Error(`commandId ${id} is locked to a different Agent Profile mutation`);
      }
    } else {
      const detail = await api.agentProfileDetail(target, projectId);
      if (!detail.entry?.mutable) throw new Error('Agent Profile is not a mutable installed native profile');
      commandIntent = sub === 'delete'
        ? { type: 'agent-profile.delete', profileId: target, expectedProfileRevisionId: detail.entry.currentRevisionId }
        : { type: 'agent-profile.set-enabled', profileId: target, expectedProfileRevisionId: detail.entry.currentRevisionId, enabled: sub === 'enable' };
    }
    const executed = await new AgentProfileRegistryCommandClient(api, {
      ...(context.commandStateRoot ? { stateRoot: context.commandStateRoot } : {}),
    }).execute(commandIntent, {
      commandId: id, ...(projectId ? { projectId } : {}),
    });
    if (values.json) io.stdout.write(`${JSON.stringify(executed.result)}\n`);
    else if (sub === 'delete') io.stderr.write(
      `deleted live Agent Profile pointer ${executed.result.result?.deletedProfileId}`
      + ` · immutable revisions and frozen tasks remain · command ${id}\n`,
    );
    else {
      const entry = agentProfileResultEntry(executed);
      io.stderr.write(
        `${entry.enabled ? 'enabled' : 'disabled'} Agent Profile ${entry.revision.definition.name} · ${entry.profileId}`
        + ` · future task admission only; no hot reload · command ${id}\n`,
      );
    }
    return 0;
  }

  throw new Error('usage: spaghedag agent-profile list|show|create|update|enable|disable|delete ...');
}
