import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AgentProfileProtocolError,
  controlReachableAgentProfileBindings,
  formatAgentProfileLifecycleEventHuman,
  frozenTaskAgentProfileRevision,
  parseAgentLaneResultEvent,
  parseAgentProfileBoundEvent,
  parseAgentProfileCatalog,
  parseAgentProfileDetail,
  parseAgentProfileRegistryCommandResult,
  parseAgentProfileRevisionResource,
  parseTaskAgentProfileCatalog,
  preflightAgentProfiles,
  preflightAgentProfilesForStart,
} from './agentProfiles.js';
import {
  AgentProfileRegistryCommandClient,
  AmbiguousAgentProfileCommandError,
  loadLocalAgentProfileCommand,
} from './agentProfileCommands.js';
import { claimCommandId } from './commandIdLocks.js';
import { validateTaskEventEnvelope } from './taskEvents.js';
import type {
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionRecord,
  Graph,
} from './types.js';

const PROFILE_ID = `agent_${'1'.repeat(64)}`;
const REVISION_ID = `apr_${'2'.repeat(64)}`;
const OLD_REVISION_ID = `apr_${'3'.repeat(64)}`;
const DIGEST = '4'.repeat(64);
const COMMAND_ID = '11111111-1111-4111-8111-111111111111';

const capabilities = {
  execution: 'graph_mounted_model_review_v1',
  mountedNodeTypes: ['model', 'review'],
  contextIsolation: 'existing_node_session',
  resultHandoff: 'typed_graph_edge',
  promptDelivery: 'ordered_prompt_prefix_v1',
  modelSelection: 'inherit_or_adapter_confirmed_exact',
  toolAuthority: 'requirements_only_no_expansion',
  automation: 'unsupported',
  childTasks: false,
  background: false,
  nesting: false,
  hotReload: false,
} as const;

const limits = {
  maxRegistryProfiles: 1000,
  maxSelectedProfiles: 64,
  maxNameBytes: 128,
  maxDescriptionBytes: 4096,
  maxInstructionBytes: 131072,
  maxTotalInstructionBytes: 1048576,
  maxRequiredExtensions: 64,
  maxRequiredMcpServers: 32,
  maxUntranslatedFields: 64,
  maxDiagnostics: 64,
};

function revision(overrides: Partial<AgentProfileRevisionRecord> = {}): AgentProfileRevisionRecord {
  return {
    profileId: PROFILE_ID,
    revisionId: REVISION_ID,
    definitionDigest: DIGEST,
    parserVersion: 'spaghedag.agent-profile/1',
    definition: {
      name: 'Careful reviewer',
      description: 'Reviews a typed coding result.',
      instructions: 'Inspect the evidence and return a bounded review.',
      modelPolicy: { mode: 'exact', provider: 'codex', model: 'gpt-5', effort: 'high' },
      requiredExtensionIds: [],
      requiredMcpServerIds: [],
    },
    source: { type: 'native', scope: 'user' },
    translatedFields: ['name', 'description', 'instructions', 'modelPolicy'],
    untranslatedFields: [],
    diagnostics: [],
    availability: 'available',
    createdByCommandId: COMMAND_ID,
    createdAt: 1000,
    ...overrides,
  };
}

function entry(overrides: Partial<AgentProfileCatalogEntry> = {}): AgentProfileCatalogEntry {
  const immutable = overrides.revision ?? revision();
  return {
    profileId: immutable.profileId,
    scope: 'user',
    currentRevisionId: immutable.revisionId,
    enabled: true,
    mutable: true,
    sourceType: immutable.source.type,
    revision: immutable,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function catalog(overrides: Partial<AgentProfileCatalog> = {}): AgentProfileCatalog {
  return {
    protocol: 'spaghedag.agent-profiles', version: 1, frozen: false,
    revision: 3, pluginCatalogDigest: '5'.repeat(64), capturedAt: 2000,
    digest: '6'.repeat(64), entries: [entry()], enabledProfileIds: [PROFILE_ID],
    capabilities, limits,
    ...overrides,
  };
}

function graph(): Graph {
  const ref = { profileId: PROFILE_ID, revisionId: REVISION_ID, definitionDigest: DIGEST };
  return {
    id: 'profile-flow', name: 'Profile flow',
    nodes: [
      { id: 'input', type: 'input', label: 'Input', config: {}, position: { x: 0, y: 0 } },
      { id: 'review', type: 'review', label: 'Review', config: { agentProfile: ref }, position: { x: 1, y: 0 } },
      { id: 'data-only', type: 'model', label: 'Data only', config: { agentProfile: ref }, position: { x: 1, y: 1 } },
      { id: 'draft', type: 'review', label: 'Draft', config: { agentProfile: ref }, position: { x: 2, y: 2 } },
    ],
    edges: [
      { id: 'control', from: 'input', to: 'review', kind: 'fail' },
      { id: 'data', from: 'input', to: 'data-only', kind: 'success', channel: 'data', dataType: 'text' },
    ],
  };
}

test('Agent Profile catalog and frozen task resources preserve exact bounded truth', () => {
  const parsed = parseAgentProfileCatalog(catalog());
  assert.equal(parsed.entries[0]?.revision.definition.modelPolicy.mode, 'exact');
  assert.throws(
    () => parseAgentProfileCatalog({ ...catalog(), capabilities: { ...capabilities, childTasks: true } }),
    /overclaims/,
  );
  assert.throws(
    () => parseAgentProfileCatalog({
      ...catalog(),
      limits: { ...limits, maxRegistryProfiles: 1 },
      entries: [entry(), entry({
        profileId: `agent_${'f'.repeat(64)}`,
        currentRevisionId: `apr_${'f'.repeat(64)}`,
        revision: revision({ profileId: `agent_${'f'.repeat(64)}`, revisionId: `apr_${'f'.repeat(64)}` }),
      })],
      enabledProfileIds: [PROFILE_ID, `agent_${'f'.repeat(64)}`].sort(),
    }),
    /advertised registry limit/,
  );
  assert.throws(
    () => parseAgentProfileCatalog(catalog({ entries: [entry({
      revision: revision({ definition: { ...revision().definition, name: '\u001b[31mhostile' } }),
    })] })),
    /unsafe control/,
  );

  const old = revision({ revisionId: OLD_REVISION_ID, definitionDigest: '7'.repeat(64) });
  const frozen = parseTaskAgentProfileCatalog({
    protocol: 'spaghedag.task-agent-profiles', version: 1, frozen: true,
    taskId: 'task-one', capturedAt: 3000, sourceCatalogDigest: parsed.digest,
    digest: '8'.repeat(64), profiles: [old, revision()],
    bindings: [{
      nodeId: 'review',
      profile: { profileId: PROFILE_ID, revisionId: OLD_REVISION_ID, definitionDigest: old.definitionDigest },
      bindingDigest: '9'.repeat(64), instructionSha256: 'a'.repeat(64), instructionBytes: 12,
      promptDelivery: 'ordered_prompt_prefix_v1', modelPolicy: old.definition.modelPolicy,
      requiredExtensionIds: [], requiredMcpServerIds: [],
      requirementEnforcement: 'verified_subset', contextMode: 'node_session',
    }],
    capabilities, limits,
  }, 'task-one');
  assert.equal(frozen.frozen, true);
  assert.equal(frozen.profiles.length, 2, 'historical revisions of one logical profile remain distinct');
  assert.throws(
    () => frozenTaskAgentProfileRevision(frozen, PROFILE_ID),
    /multiple frozen revisions.*exact revision ID/,
  );
  assert.equal(frozenTaskAgentProfileRevision(frozen, PROFILE_ID, OLD_REVISION_ID)?.revisionId, OLD_REVISION_ID);
  assert.throws(
    () => parseTaskAgentProfileCatalog({
      ...frozen,
      limits: { ...limits, maxSelectedProfiles: 1 },
    }),
    /advertised selection limit/,
  );
  assert.throws(
    () => parseTaskAgentProfileCatalog({ ...frozen, bindings: [{ ...frozen.bindings[0], surprise: true }] }),
    /unsupported field surprise/,
  );
  assert.throws(
    () => parseTaskAgentProfileCatalog({
      ...frozen,
      bindings: [{ ...frozen.bindings[0], modelPolicy: { mode: 'inherit' } }],
    }),
    /policy or requirements disagree/,
  );

  const deletedDetail = parseAgentProfileDetail({
    protocol: 'spaghedag.agent-profile', version: 1,
    catalogDigest: parsed.digest, installed: false, revisions: [old, revision()],
  }, PROFILE_ID);
  assert.equal(deletedDetail.installed, false);
  assert.equal(deletedDetail.revisions.length, 2);
  assert.throws(
    () => parseAgentProfileDetail({
      protocol: 'spaghedag.agent-profile', version: 1,
      catalogDigest: parsed.digest, installed: false,
      revisions: [revision({ profileId: `agent_${'f'.repeat(64)}` })],
    }, PROFILE_ID),
    /exact requested profile identity/,
  );
  assert.throws(
    () => parseAgentProfileRevisionResource({
      protocol: 'spaghedag.agent-profile-revision', version: 1,
      catalogDigest: parsed.digest, installed: false, current: true, revision: old,
    }),
    /deleted profile revision cannot be current/,
  );
});

test('profile preflight follows control reachability and resolves exact retained native history', async () => {
  const candidate = graph();
  assert.deepEqual(
    controlReachableAgentProfileBindings(candidate).map((item) => item.nodeId),
    ['review'],
    'omitted channel is control while data-only and disconnected draft nodes are ignored',
  );
  const resolved = preflightAgentProfiles(candidate, parseAgentProfileCatalog(catalog()));
  assert.equal(resolved?.expectedCatalogDigest, catalog().digest);
  assert.deepEqual(resolved?.bindings.map((item) => item.nodeId), ['review']);

  assert.throws(
    () => preflightAgentProfiles(candidate, parseAgentProfileCatalog(catalog({ entries: [entry({ enabled: false })], enabledProfileIds: [] }))),
    /disabled/,
  );
  const stale = structuredClone(candidate);
  stale.nodes[1]!.config.agentProfile = {
    ...stale.nodes[1]!.config.agentProfile!,
    revisionId: OLD_REVISION_ID,
    definitionDigest: '7'.repeat(64),
  };
  assert.throws(
    () => preflightAgentProfiles(stale, parseAgentProfileCatalog(catalog())),
    /exact retained native revision lookup/,
  );
  let lookups = 0;
  const retained = await preflightAgentProfilesForStart(stale, parseAgentProfileCatalog(catalog()), async (profileId, revisionId) => {
    lookups += 1;
    return {
      protocol: 'spaghedag.agent-profile-revision', version: 1,
      catalogDigest: catalog().digest, installed: true, current: false,
      revision: revision({ profileId, revisionId, definitionDigest: '7'.repeat(64) }),
    };
  });
  assert.equal(retained?.expectedCatalogDigest, catalog().digest);
  assert.equal(lookups, 1);

  await assert.rejects(
    preflightAgentProfilesForStart(stale, parseAgentProfileCatalog(catalog()), async (profileId, revisionId) => ({
      protocol: 'spaghedag.agent-profile-revision', version: 1,
      catalogDigest: catalog().digest, installed: false, current: false,
      revision: revision({ profileId, revisionId, definitionDigest: '7'.repeat(64) }),
    })),
    /deleted.*not admissible/,
  );
});

test('Agent Profile lifecycle parsers reject forged evidence and render unverified handoff truth', () => {
  const bound = parseAgentProfileBoundEvent({
    type: 'agent-profile-bound', laneActivationId: 'lane-1', nodeId: 'review',
    turnId: '22222222-2222-4222-8222-222222222222', profileId: PROFILE_ID,
    profileRevisionId: REVISION_ID, definitionDigest: DIGEST,
    agentProfileDigest: 'b'.repeat(64), bindingDigest: 'c'.repeat(64),
    instructionSha256: 'd'.repeat(64), instructionBytes: 42,
    deliveryDigest: 'e'.repeat(64), delegatedInputSha256: 'f'.repeat(64), delegatedInputBytes: 12,
    effectivePromptSha256: '1'.repeat(64), effectivePromptBytes: 54,
    contextMode: 'fresh', provider: 'codex', model: 'gpt-5', effort: 'high', runtime: 'acp',
    session: { kind: 'acp', logicalSessionId: 'logical-1', nativeSessionId: 'native-1', generation: 1 },
    hostContextDigest: '2'.repeat(64), workspaceDigest: '3'.repeat(64),
    requiredExtensionIds: [], requiredMcpServerIds: [], requirementEnforcement: 'verified_subset',
    ambientRuntimeControl: 'controlled', phase: 'prepared', ts: 4000,
  });
  assert.match(formatAgentProfileLifecycleEventHuman(bound), /node session.*output not yet verified/);
  assert.throws(() => parseAgentProfileBoundEvent({ ...bound, rawPrompt: 'secret' }), /unsupported field rawPrompt/);
  const envelope = {
    protocol: 'spaghedag.task-events', version: 1, eventId: 'event-profile-bound', taskId: 'task-one',
    turnId: bound.turnId, seq: 1, parentEventId: null, timestamp: '2026-08-22T12:00:00.000Z',
    type: bound.type, payload: bound, schema: 'spaghedag.task-events/agent-profile-bound@1',
  };
  assert.equal(validateTaskEventEnvelope(envelope).type, 'agent-profile-bound');
  assert.throws(
    () => validateTaskEventEnvelope({ ...envelope, turnId: '33333333-3333-4333-8333-333333333333' }),
    /turnId does not match its envelope/,
  );

  const result = parseAgentLaneResultEvent({
    type: 'agent-lane-result', laneActivationId: 'lane-1', nodeId: 'review',
    turnId: bound.turnId, profileId: PROFILE_ID, profileRevisionId: REVISION_ID,
    bindingDigest: bound.bindingDigest, provider: 'codex', model: 'gpt-5', effort: 'high',
    status: 'ok', outputSha256: '4'.repeat(64), outputBytes: 10,
    handoffSha256: '5'.repeat(64), handoffBytes: 10, route: 'success', edgeIds: ['edge-1'],
    usage: { inputTokens: 20, outputTokens: 10 },
    usageKnown: { inputTokens: true, outputTokens: true },
    verificationStatus: 'execution_completed_unverified', durationMs: 500, ts: 4500,
  });
  assert.match(formatAgentProfileLifecycleEventHuman(result), /execution completed, unverified/);
  assert.throws(
    () => parseAgentLaneResultEvent({ ...result, verificationStatus: 'verified' }),
    /overclaims verification/,
  );
  assert.throws(
    () => parseAgentLaneResultEvent({ ...result, usage: {}, edgeIds: [] }),
    /inputTokens|route and exact edge identity/,
  );
});

test('Agent Profile outbox reconciles an ambiguous mutation by GET only and locks other domains', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-agent-profile-command-'));
  try {
    let posts = 0;
    let gets = 0;
    const intent = {
      type: 'agent-profile.set-enabled' as const,
      profileId: PROFILE_ID,
      expectedProfileRevisionId: REVISION_ID,
      enabled: false,
    };
    let sent: AgentProfileRegistryCommandEnvelope | undefined;
    const receipt = (): AgentProfileRegistryCommandResult => parseAgentProfileRegistryCommandResult({
      protocol: 'spaghedag.agent-profile-command-results', version: 1,
      commandId: sent!.commandId, intentType: intent.type, status: 'applied', replayed: false,
      revisionBefore: 3, revisionAfter: 4,
      result: { entry: entry({ enabled: false, updatedAt: 2000 }) },
    });
    const api = {
      agentProfileCatalog: async () => parseAgentProfileCatalog(catalog()),
      dispatchAgentProfileRegistryCommand: async (envelope: AgentProfileRegistryCommandEnvelope) => {
        posts += 1;
        sent = structuredClone(envelope);
        throw new Error('socket closed after write');
      },
      agentProfileCommandStatus: async () => {
        gets += 1;
        return receipt();
      },
    };
    const client = new AgentProfileRegistryCommandClient(api, {
      stateRoot, actor: 'cli:33333333-3333-4333-8333-333333333333',
    });
    await assert.rejects(client.execute(intent, { commandId: COMMAND_ID }), AmbiguousAgentProfileCommandError);
    assert.equal(loadLocalAgentProfileCommand(COMMAND_ID, stateRoot)?.state, 'uncertain');
    const applied = await client.execute(intent, { commandId: COMMAND_ID });
    assert.equal(applied.result.status, 'applied');
    assert.equal(posts, 1, 'ambiguity reconciliation must never POST again');
    assert.equal(gets, 1);

    const foreign = '44444444-4444-4444-8444-444444444444';
    claimCommandId(foreign, 'task', { taskId: 'task', intent: { type: 'task.stop' } }, stateRoot);
    assert.throws(
      () => claimCommandId(foreign, 'agent-profile', intent, stateRoot),
      /task command/,
    );
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('strict Agent Profile receipt rejects unknown fields and contradictory outcomes', () => {
  assert.throws(
    () => parseAgentProfileRegistryCommandResult({
      protocol: 'spaghedag.agent-profile-command-results', version: 1,
      commandId: COMMAND_ID, intentType: 'agent-profile.delete', status: 'rejected', replayed: false,
      revisionBefore: 3, revisionAfter: 3,
      error: { code: 'agent_profile_revision_conflict', message: 'stale', raw: true },
    }),
    AgentProfileProtocolError,
  );
  assert.throws(
    () => parseAgentProfileRegistryCommandResult({
      protocol: 'spaghedag.agent-profile-command-results', version: 1,
      commandId: COMMAND_ID, intentType: 'agent-profile.delete', status: 'applied', replayed: false,
      revisionBefore: 3, revisionAfter: 4, result: { entry: entry() },
    }),
    /target shape disagrees/,
  );
});

test('Agent Profile outbox locks a forged applied target and reconciles by GET without repost', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'spaghedag-agent-profile-forged-'));
  try {
    let posts = 0;
    let gets = 0;
    const intent = {
      type: 'agent-profile.set-enabled' as const,
      profileId: PROFILE_ID,
      expectedProfileRevisionId: REVISION_ID,
      enabled: false,
    };
    const forged = (commandId: string) => parseAgentProfileRegistryCommandResult({
      protocol: 'spaghedag.agent-profile-command-results', version: 1,
      commandId, intentType: intent.type, status: 'applied', replayed: false,
      revisionBefore: 3, revisionAfter: 4,
      result: {
        entry: entry({
          profileId: `agent_${'f'.repeat(64)}`,
          revision: revision({ profileId: `agent_${'f'.repeat(64)}` }),
          enabled: false,
        }),
      },
    });
    const api = {
      agentProfileCatalog: async () => parseAgentProfileCatalog(catalog()),
      dispatchAgentProfileRegistryCommand: async (envelope: AgentProfileRegistryCommandEnvelope) => {
        posts += 1;
        return forged(envelope.commandId);
      },
      agentProfileCommandStatus: async (commandId: string) => {
        gets += 1;
        return forged(commandId);
      },
    };
    const client = new AgentProfileRegistryCommandClient(api, {
      stateRoot, actor: 'cli:33333333-3333-4333-8333-333333333333',
    });
    await assert.rejects(client.execute(intent, { commandId: COMMAND_ID }), /different profile/);
    assert.equal(loadLocalAgentProfileCommand(COMMAND_ID, stateRoot)?.state, 'uncertain');
    await assert.rejects(client.execute(intent, { commandId: COMMAND_ID }), /different profile/);
    assert.equal(posts, 1);
    assert.equal(gets, 1);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
