import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Api } from './api.js';
import { runAgentProfileCli } from './agentProfileCli.js';
import type {
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandResult,
} from './types.js';

const PROFILE_ID = `agent_${'1'.repeat(64)}`;
const COMMANDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
];

const capabilities = {
  execution: 'graph_mounted_model_review_v1', mountedNodeTypes: ['model', 'review'],
  contextIsolation: 'existing_node_session', resultHandoff: 'typed_graph_edge',
  promptDelivery: 'ordered_prompt_prefix_v1', modelSelection: 'inherit_or_adapter_confirmed_exact',
  toolAuthority: 'requirements_only_no_expansion', automation: 'unsupported',
  childTasks: false, background: false, nesting: false, hotReload: false,
} as const;
const limits = {
  maxRegistryProfiles: 1000, maxSelectedProfiles: 64, maxNameBytes: 128,
  maxDescriptionBytes: 4096, maxInstructionBytes: 131072, maxTotalInstructionBytes: 1048576,
  maxRequiredExtensions: 64, maxRequiredMcpServers: 32, maxUntranslatedFields: 64,
  maxDiagnostics: 64,
};
const definition = {
  name: 'Review lane', description: 'Reviews one graph result.', instructions: 'Review exactly.',
  modelPolicy: { mode: 'inherit' as const }, requiredExtensionIds: [], requiredMcpServerIds: [],
};

test('Agent Profile CLI covers list/show/create/update/enable/disable/delete with stdout discipline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spaghedag-agent-profile-cli-'));
  const definitionPath = join(root, 'profile.json');
  writeFileSync(definitionPath, JSON.stringify(definition), { mode: 0o600 });
  let registryRevision = 0;
  let immutableCounter = 1;
  let current: AgentProfileCatalogEntry | undefined;
  let posts = 0;
  const revisions: AgentProfileCatalogEntry['revision'][] = [];
  const catalog = (): AgentProfileCatalog => ({
    protocol: 'spaghedag.agent-profiles', version: 1, frozen: false,
    revision: registryRevision, pluginCatalogDigest: 'a'.repeat(64), capturedAt: 1000,
    digest: String(registryRevision + 1).repeat(64).slice(0, 64),
    entries: current ? [current] : [], enabledProfileIds: current?.enabled ? [current.profileId] : [],
    capabilities, limits,
  });
  const makeEntry = (command: AgentProfileRegistryCommandEnvelope, enabled: boolean): AgentProfileCatalogEntry => {
    const sourceDefinition = command.intent.type === 'agent-profile.create' || command.intent.type === 'agent-profile.update'
      ? command.intent.definition
      : current!.revision.definition;
    const revisionId = command.intent.type === 'agent-profile.update'
      ? `apr_${String(++immutableCounter).repeat(64).slice(0, 64)}`
      : current?.currentRevisionId ?? `apr_${String(immutableCounter).repeat(64).slice(0, 64)}`;
    const revision = command.intent.type === 'agent-profile.update' || command.intent.type === 'agent-profile.create'
      ? {
          profileId: PROFILE_ID, revisionId, definitionDigest: String(immutableCounter + 5).repeat(64).slice(0, 64),
          parserVersion: 'spaghedag.agent-profile/1' as const, definition: sourceDefinition,
          source: { type: 'native' as const, scope: 'user' as const },
          translatedFields: [], untranslatedFields: [], diagnostics: [], availability: 'available' as const,
          createdByCommandId: command.commandId, createdAt: 1000 + registryRevision,
        }
      : current!.revision;
    if (!revisions.some((item) => item.revisionId === revision.revisionId)) revisions.unshift(revision);
    return {
      profileId: PROFILE_ID, scope: 'user', currentRevisionId: revision.revisionId,
      enabled, mutable: true, sourceType: 'native', revision,
      createdAt: current?.createdAt ?? 1000, updatedAt: 1000 + registryRevision,
    };
  };
  const api = {
    projects: async () => [],
    agentProfileCatalog: async () => catalog(),
    agentProfileDetail: async () => ({
      protocol: 'spaghedag.agent-profile' as const, version: 1 as const,
      catalogDigest: catalog().digest, installed: Boolean(current),
      ...(current ? { entry: current } : {}), revisions,
    }),
    agentProfileRevision: async (_profileId: string, revisionId: string) => ({
      protocol: 'spaghedag.agent-profile-revision' as const, version: 1 as const,
      catalogDigest: catalog().digest, installed: Boolean(current),
      current: current?.currentRevisionId === revisionId,
      revision: revisions.find((item) => item.revisionId === revisionId)!,
    }),
    agentProfileCommandStatus: async () => undefined,
    dispatchAgentProfileRegistryCommand: async (
      command: AgentProfileRegistryCommandEnvelope,
    ): Promise<AgentProfileRegistryCommandResult> => {
      posts += 1;
      assert.equal(command.expectedRevision, registryRevision);
      const revisionBefore = registryRevision++;
      if (command.intent.type === 'agent-profile.delete') {
        current = undefined;
        return {
          protocol: 'spaghedag.agent-profile-command-results', version: 1,
          commandId: command.commandId, intentType: command.intent.type, status: 'applied', replayed: false,
          revisionBefore, revisionAfter: registryRevision, result: { deletedProfileId: PROFILE_ID },
        };
      }
      const enabled = command.intent.type === 'agent-profile.set-enabled'
        ? command.intent.enabled
        : command.intent.type === 'agent-profile.create'
          ? command.intent.enabled
          : current?.enabled ?? true;
      current = makeEntry(command, enabled);
      return {
        protocol: 'spaghedag.agent-profile-command-results', version: 1,
        commandId: command.commandId, intentType: command.intent.type, status: 'applied', replayed: false,
        revisionBefore, revisionAfter: registryRevision, result: { entry: current },
      };
    },
  } as unknown as Api;
  const run = async (args: string[], values: Record<string, unknown>) => {
    let stdout = '';
    let stderr = '';
    const code = await runAgentProfileCli({
      api, args, values, commandStateRoot: join(root, 'state'),
      io: {
        stdout: { write: (value) => { stdout += value; return true; } },
        stderr: { write: (value) => { stderr += value; return true; } },
      },
    });
    return { code, stdout, stderr };
  };
  try {
    const create = await run(['create'], {
      scope: 'user', 'definition-file': definitionPath, 'command-id': COMMANDS[0], json: false,
    });
    assert.equal(create.code, 0);
    assert.equal(create.stdout, '');
    assert.match(create.stderr, /in-turn model\/review lane only.*not workspace isolation/s);

    const list = await run(['list'], { json: true });
    assert.equal(JSON.parse(list.stdout).protocol, 'spaghedag.agent-profiles');
    const show = await run(['show', PROFILE_ID], { json: false });
    assert.match(show.stdout, /output correctness remains unverified|verification: unverified/);

    const update = await run(['update', PROFILE_ID], {
      'definition-file': definitionPath, 'command-id': COMMANDS[1], json: false,
    });
    assert.match(update.stderr, /existing exact native pins remain valid; explicitly rebind/);
    await run(['disable', PROFILE_ID], { 'command-id': COMMANDS[2], json: true });
    assert.equal(current?.enabled, false);
    await run(['enable', PROFILE_ID], { 'command-id': COMMANDS[3], json: true });
    assert.equal(current?.enabled, true);
    const remove = await run(['delete', PROFILE_ID], { 'command-id': COMMANDS[4], json: false });
    assert.match(remove.stderr, /immutable revisions and frozen tasks remain/);
    assert.equal(current, undefined);
    const deleted = await run(['show', PROFILE_ID], { json: false });
    assert.match(deleted.stdout, /Installed: no · immutable revisions: 2/);
    assert.equal(posts, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
