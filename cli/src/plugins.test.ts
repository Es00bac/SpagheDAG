import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  formatPluginCatalogHuman,
  formatPluginSessionConfigurationHuman,
  formatTaskPluginCatalogHuman,
  parsePluginCatalog,
  parsePluginRegistryCommandResult,
  parsePluginSessionConfigurationEvent,
  parseTaskPluginCatalog,
  pluginSelectionFromCatalog,
} from './plugins.js';
import {
  AmbiguousPluginCommandError,
  loadLocalPluginCommand,
  PluginRegistryCommandClient,
} from './pluginCommands.js';
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandResult,
} from './types.js';

const PLUGIN_ID = '11111111-1111-4111-8111-111111111111';
const COMMAND_ID = '22222222-2222-4222-8222-222222222222';
const REVISION_ID = `plugrev_${'a'.repeat(64)}`;
const SHA = 'b'.repeat(64);

const capabilities = {
  inspection: 'local_directory_only',
  componentValidation: 'install_time_extension_mcp',
  componentIntegrity: 'task_admission_digest_reverified',
  taskSelection: 'frozen_at_task_admission',
  componentMaterialization: 'extensions_mcp_agent_profiles',
  hookExecution: 'trusted_task_frozen_v1',
  agentProfileExecution: 'graph_mounted_model_review_v1',
  remoteInspection: false,
} as const;

const taskCapabilities = {
  extensionMaterialization: 'frozen_catalog',
  mcpMaterialization: 'frozen_catalog',
  hookExecution: 'trusted_portable_v1',
  hookCoverage: 'per_activation_path',
  hookCrashRecovery: 'no_replay_after_dispatch',
  automationHookExecution: 'disabled_for_unattended',
  agentProfileExecution: 'graph_mounted_model_review_v1',
  hotReload: false,
} as const;

const hookCoverage = [
  'provider_session', 'provider_prompt', 'provider_stop', 'host_fs_read', 'host_fs_write',
  'host_terminal_create', 'host_terminal_output', 'host_terminal_wait', 'host_terminal_kill',
  'host_terminal_release', 'provider_permission_request', 'host_permission_request', 'managed_mcp',
  'provider_native_tool', 'host_compaction', 'host_subagent',
].map((path) => ({ path, coverage: 'host_exact', controls: ['observe'], contextDelivery: 'none', reason: 'test coverage' }));

function hookPlan(taskId: string, sourcePluginDigest: string) {
  return {
    protocol: 'spaghedag.task-hooks', version: 1, frozen: true, taskId,
    sourcePluginDigest, hookPlanDigest: '9'.repeat(64), reducerVersion: 'spaghedag.hook-reducer/1',
    entries: [], coverage: hookCoverage,
    limits: {
      maxEntries: 128, maxActivationsPerTurn: 512, maxConcurrentRuns: 8,
      maxInputBytes: 262_144, maxOutputBytes: 1_048_576, maxContextBytes: 131_072,
      maxStopContinuationsPerActivation: 1, maxListItems: 100,
    },
    capabilities: {
      execution: 'trusted_portable_v1', coverage: 'per_activation_path',
      crashRecovery: 'no_replay_after_dispatch', automation: 'disabled_for_unattended',
      agentProfiles: 'unsupported', hotReload: false, requiredObservationHooks: 'invalid',
      operatorResolution: 'task_stop_only',
    },
  } as const;
}

const limits = {
  maxRegistryPlugins: 128,
  maxSelectedPlugins: 32,
  maxFiles: 1_000,
  maxDirectories: 512,
  maxDepth: 20,
  maxFileBytes: 1_000_000,
  maxBundleBytes: 10_000_000,
  maxManifestBytes: 256_000,
  maxDiagnostics: 256,
  maxComponents: 512,
  maxHooks: 128,
  maxTrustBindingsPerCommand: 128,
  inspectionTtlMs: 900_000,
};

function entry(overrides: Partial<PluginCatalogEntry> = {}): PluginCatalogEntry {
  return {
    pluginId: PLUGIN_ID,
    revisionId: REVISION_ID,
    bundleSha256: SHA,
    format: 'claude',
    scope: 'user',
    manifest: { name: 'review-tools', version: '1.0.0' },
    files: [],
    components: [],
    hookDefinitions: [],
    hookDigest: 'c'.repeat(64),
    materialization: {
      protocol: 'spaghedag.plugin-materialization',
      version: 1,
      parserVersion: 'spaghedag.plugin-components/1',
      extensionDefinitions: [],
      mcpDefinitions: [],
      agentProfileComponentIds: [],
      componentDigest: 'd'.repeat(64),
      materializationDigest: 'e'.repeat(64),
    },
    createdByCommandId: COMMAND_ID,
    createdAt: 1_000,
    enabled: true,
    hookTrust: { state: 'not_applicable', trustedHookIds: [], bindings: [] },
    installedAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function catalog(overrides: Partial<PluginCatalog> = {}): PluginCatalog {
  return {
    protocol: 'spaghedag.plugins', version: 1, frozen: false,
    revision: 3, capturedAt: 2_000, digest: 'f'.repeat(64),
    entries: [entry()], enabledPluginIds: [PLUGIN_ID], warnings: [],
    capabilities, limits,
    ...overrides,
  };
}

test('strict plugin resources separate live registry, frozen task, and lifecycle truth', () => {
  const live = parsePluginCatalog(catalog());
  assert.deepEqual(pluginSelectionFromCatalog(live, 'explicit', [PLUGIN_ID]), {
    mode: 'explicit', pluginIds: [PLUGIN_ID], expectedCatalogDigest: live.digest,
  });
  assert.throws(
    () => parsePluginCatalog({ ...catalog(), surprise: true }),
    /unsupported field surprise/,
  );
  assert.throws(
    () => parsePluginCatalog(catalog({ entries: [entry({ manifest: { name: '\u001b[31mhostile' } })] })),
    /unsafe control/,
  );

  const frozen = parseTaskPluginCatalog({
    protocol: 'spaghedag.task-plugins', version: 1, frozen: true,
    coverage: 'selected_only', taskId: 'task-1', capturedAt: 2_000,
    sourceCatalogRevision: 3, sourceCatalogDigest: live.digest,
    sourcePluginDigest: '8'.repeat(64), digest: '1'.repeat(64),
    selectionMode: 'explicit', selectedPluginIds: [PLUGIN_ID],
    revisions: [{
      pluginId: PLUGIN_ID, revisionId: REVISION_ID, bundleSha256: SHA,
      format: 'claude', scope: 'user', enabledAtCapture: true,
      componentDigest: 'd'.repeat(64), hookDigest: 'c'.repeat(64),
      trustDigest: '2'.repeat(64), materializationDigest: 'e'.repeat(64),
      trustedHookIds: [], components: [],
    }],
    materializedExtensionIds: [], materializedMcpServerIds: [],
    hooks: hookPlan('task-1', '8'.repeat(64)), warnings: [],
    capabilities: taskCapabilities,
  });
  assert.equal(frozen.frozen, true);
  const human = formatTaskPluginCatalogHuman(frozen);
  assert.match(human, /selected\/admitted revisions 1/);
  assert.match(human, /Hook plan/);
  assert.match(human, /does not hot reload/i);

  const event = parsePluginSessionConfigurationEvent({
    type: 'plugin-session-configuration', phase: 'activated', taskId: 'task-1',
    pluginDigest: frozen.digest, sourcePluginDigest: frozen.sourcePluginDigest,
    hookPlanDigest: frozen.hooks.hookPlanDigest, sourceCatalogDigest: live.digest,
    extensionCatalogDigest: '3'.repeat(64), mcpCatalogDigest: '4'.repeat(64),
    selectionMode: 'explicit', selectedPluginIds: [PLUGIN_ID],
    revisions: [{
      pluginId: PLUGIN_ID, revisionId: REVISION_ID, bundleSha256: SHA,
      componentDigest: 'd'.repeat(64), hookDigest: 'c'.repeat(64),
      trustDigest: '2'.repeat(64), materializationDigest: 'e'.repeat(64),
    }],
    materializedExtensionIds: [], materializedMcpServerIds: [], plannedHookIds: [],
    skippedComponents: [], capabilities: taskCapabilities,
    reason: 'frozen definitions activated; no hook activation implied', ts: 2_100,
  });
  assert.equal(event.phase, 'activated');
  assert.match(formatPluginSessionConfigurationHuman(event).join('\n'), /no hook activation implied/);
});

test('plugin component materialization v2 preserves exact Agent Profile ownership and rejects foreign sources', () => {
  const componentId = 'agent-profile-review';
  const definitionSha256 = '4'.repeat(64);
  const profileId = `agent_${'5'.repeat(64)}`;
  const profileRevisionId = `apr_${'6'.repeat(64)}`;
  const owner = { type: 'plugin' as const, pluginId: PLUGIN_ID, revisionId: REVISION_ID };
  const profile = {
    profileId, revisionId: profileRevisionId, definitionDigest: '7'.repeat(64),
    parserVersion: 'spaghedag.agent-profile/1' as const,
    definition: {
      name: 'Plugin review lane', description: 'A bounded plugin-owned profile.',
      instructions: 'Review the typed result.', modelPolicy: { mode: 'inherit' as const },
      requiredExtensionIds: [], requiredMcpServerIds: [],
    },
    source: {
      type: 'plugin' as const, pluginId: PLUGIN_ID, pluginRevisionId: REVISION_ID,
      componentId, format: 'claude' as const, displayPath: '.claude/agents/review.md',
    },
    translatedFields: ['name', 'description', 'instructions'], untranslatedFields: [], diagnostics: [],
    availability: 'available' as const, createdAt: 1_000,
  };
  const materialization = {
    protocol: 'spaghedag.plugin-materialization' as const, version: 1 as const,
    parserVersion: 'spaghedag.plugin-components/2' as const,
    extensionDefinitions: [], mcpDefinitions: [],
    agentProfileDefinitions: [{ componentId, definitionSha256, profile, owner }],
    componentDigest: '8'.repeat(64), materializationDigest: '9'.repeat(64),
  };
  const component = {
    componentId, kind: 'agent-profile' as const, displayPath: '.claude/agents/review.md',
    definitionSha256, bytes: 128, support: 'validated' as const, owner, diagnostics: [],
  };
  const parsed = parsePluginCatalog(catalog({ entries: [entry({ components: [component], materialization })] }));
  assert.equal(parsed.entries[0]?.materialization.parserVersion, 'spaghedag.plugin-components/2');
  if (parsed.entries[0]?.materialization.parserVersion !== 'spaghedag.plugin-components/2') {
    throw new Error('expected current plugin materialization');
  }
  assert.equal(parsed.entries[0].materialization.agentProfileDefinitions[0]?.profile.profileId, profileId);

  const foreign = {
    ...materialization,
    agentProfileDefinitions: [{
      ...materialization.agentProfileDefinitions[0],
      profile: {
        ...profile,
        source: { ...profile.source, pluginId: '33333333-3333-4333-8333-333333333333' },
      },
    }],
  };
  assert.throws(
    () => parsePluginCatalog(catalog({ entries: [entry({ components: [component], materialization: foreign })] })),
    /profile source does not match the immutable plugin revision/,
  );
});

test('human plugin formatter projects hostile protocol text inertly', () => {
  const unsafe = catalog({
    entries: [entry({ manifest: { name: '\u001b[31mred\nnext' } })],
  });
  const rendered = formatPluginCatalogHuman(unsafe);
  assert.equal(rendered.includes('\u001b'), false);
  assert.equal(rendered.includes('\nnext\n'), false);
  assert.match(rendered, /\\u001b\[31mred\\nnext/);
});

test('plugin registry outbox persists exact CAS identity, locks other domains, and retries only exact intent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spaghedag-cli-plugin-'));
  try {
    const seen: PluginRegistryCommandEnvelope[] = [];
    let fail = true;
    const api = {
      pluginCatalog: async (): Promise<PluginCatalog> => catalog(),
      dispatchPluginRegistryCommand: async (command: PluginRegistryCommandEnvelope): Promise<PluginRegistryCommandResult> => {
        seen.push(structuredClone(command));
        if (fail) throw new Error('socket closed');
        return parsePluginRegistryCommandResult({
          protocol: 'spaghedag.plugin-command-results', version: 1,
          commandId: command.commandId, intentType: command.intent.type,
          status: 'applied', replayed: true, revisionBefore: 3, revisionAfter: 4,
          result: { entry: entry({ createdByCommandId: command.commandId }) },
        });
      },
    };
    const client = new PluginRegistryCommandClient(api, { stateRoot: root, actor: 'cli:33333333-3333-4333-8333-333333333333' });
    const intent = { type: 'plugin.set-enabled' as const, pluginId: PLUGIN_ID, enabled: true };
    await assert.rejects(client.execute(intent, { commandId: COMMAND_ID }), AmbiguousPluginCommandError);
    const local = loadLocalPluginCommand(COMMAND_ID, root)!;
    assert.equal(local.state, 'uncertain');
    assert.equal(local.envelope.expectedRevision, 3);
    assert.deepEqual(local.envelope, seen[0]);
    await assert.rejects(
      client.execute({ ...intent, enabled: false }, { commandId: COMMAND_ID }),
      /locked to a different plugin registry mutation/,
    );
    fail = false;
    const applied = await client.execute(intent, { commandId: COMMAND_ID });
    assert.equal(applied.result.replayed, true);
    assert.deepEqual(seen[1], seen[0]);

    const foreignId = '44444444-4444-4444-8444-444444444444';
    mkdirSync(join(root, 'mcp-commands'), { recursive: true });
    writeFileSync(join(root, 'mcp-commands', `${foreignId}.json`), '{}');
    await assert.rejects(
      client.execute(intent, { commandId: foreignId }),
      /already locked to an MCP registry mutation/,
    );
    assert.equal(readFileSync(join(root, 'plugin-commands', `${COMMAND_ID}.json`), 'utf8').includes('socket closed'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
