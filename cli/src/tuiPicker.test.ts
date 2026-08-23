import assert from 'node:assert/strict';
import test from 'node:test';
import {
  automationInboxPickerOptions,
  automationPickerOptions,
  agentProfilePickerOptions,
  filterPickerOptions,
  mcpPickerOptions,
  modelPickerOptions,
  reasoningLevelsFor,
  updatePickerSearch,
  type PickerOption,
} from './tui/App.js';
import type {
  AutomationListView,
  AutomationNotificationListView,
  AgentProfileCatalog,
  McpCatalog,
  Provider,
} from './types.js';

const providers: Provider[] = [
  {
    id: 'glm',
    configured: true,
    models: ['glm-5.3'],
    reasoningLevels: ['low', 'high'],
    modelProfiles: [{
      provider: 'glm',
      id: 'glm-5.3',
      label: 'GLM 5.3',
      reasoningLevels: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      modalities: ['text'],
      strengths: ['coding', 'text-coding'],
      scores: { coding: 10 },
      agentic: true,
      note: 'strong code model',
    }],
  },
  {
    id: 'offline',
    configured: false,
    models: ['unused'],
  },
];

test('model and effort choices use per-model advertised reasoning levels', () => {
  assert.deepEqual(reasoningLevelsFor(providers, 'glm', 'glm-5.3'), ['low', 'medium', 'high']);
  assert.deepEqual(modelPickerOptions(providers), [
    {
      id: 'glm:glm-5.3',
      label: 'glm/GLM 5.3',
      detail: 'ready · coding, text-coding · reasoning low/medium/high',
      command: '/model glm glm-5.3 medium',
    },
    {
      id: 'offline:unused',
      label: 'offline/unused',
      detail: 'not configured · capabilities not advertised · provider default reasoning',
      command: '/model offline unused',
    },
  ]);
});

test('picker filtering is incremental, multi-term, case-insensitive, and can yield zero results', () => {
  const options: PickerOption[] = [
    { id: 'one', label: 'GLM 5.3', detail: 'coding text model', command: '/model glm glm-5.3' },
    { id: 'two', label: 'Claude Fable', detail: 'planning and review', command: '/model claude fable' },
  ];
  assert.deepEqual(filterPickerOptions(options, 'glm cod'), [options[0]]);
  assert.deepEqual(filterPickerOptions(options, 'FABLE REVIEW'), [options[1]]);
  assert.deepEqual(filterPickerOptions(options, 'vision'), []);
  assert.deepEqual(filterPickerOptions(options, '   '), options);
  assert.deepEqual(updatePickerSearch('glm', 'append', ' 5.3'), { query: 'glm 5.3', close: false });
  assert.deepEqual(updatePickerSearch('glm🙂', 'backspace'), { query: 'glm', close: false });
  assert.deepEqual(updatePickerSearch('glm', 'escape'), { query: '', close: false });
  assert.deepEqual(updatePickerSearch('', 'escape'), { query: '', close: true });
});

test('MCP picker offers only enabled configuration-ready stable IDs without health claims', () => {
  const readyId = '11111111-1111-4111-8111-111111111111';
  const disabledId = '22222222-2222-4222-8222-222222222222';
  const missingId = '33333333-3333-4333-8333-333333333333';
  const base = {
    name: 'tools', scope: 'user' as const, enabled: true,
    transport: { type: 'stdio' as const, command: '/bin/echo', args: [], env: [] },
    timeoutMs: 30_000, source: 'configured' as const, serverRevision: 1,
    configDigest: 'a'.repeat(64),
    readiness: {
      state: 'ready' as const, missingEnvironmentVariables: [],
      evidence: 'static_validation' as const, checkedAt: 1,
    },
    createdAt: 1, updatedAt: 1,
  };
  const catalog: McpCatalog = {
    protocol: 'spaghedag.mcp-catalog', version: 1, frozen: false,
    revision: 1, capturedAt: 1, digest: 'd'.repeat(64),
    entries: [
      { ...base, serverId: readyId },
      { ...base, serverId: disabledId, name: 'disabled', enabled: false },
      {
        ...base, serverId: missingId, name: 'missing',
        readiness: { ...base.readiness, state: 'missing_credentials' as const },
      },
    ],
    selectedServerIds: [], conflicts: [], warnings: [],
    capabilities: {
      transports: ['stdio'], oauth: 'unsupported',
      credentialStorage: 'environment_references',
      toolPolicyEnforcement: 'provider_managed_unverified', liveHealthProbe: false,
    },
    limits: {
      maxServers: 64, maxSelectedServers: 16, maxNameBytes: 64,
      maxArgs: 64, maxArgBytes: 2_048, maxBindings: 32, maxUrlBytes: 4_096,
    },
  };
  assert.deepEqual(mcpPickerOptions(catalog), [{
    id: readyId,
    label: 'tools',
    detail: 'user · stdio · ready/static_validation · configuration evidence only',
    command: `/mcp select ${readyId}`,
  }]);
  assert.doesNotMatch(mcpPickerOptions(catalog)[0]!.detail, /healthy|connected|live/i);
});

test('Agent Profile picker exposes only enabled available future-task entries without isolation claims', () => {
  const availableId = `agent_${'a'.repeat(64)}`;
  const disabledId = `agent_${'b'.repeat(64)}`;
  const unavailableId = `agent_${'c'.repeat(64)}`;
  const revision = (profileId: string, available = true) => ({
    profileId, revisionId: `apr_${profileId.slice(6)}`, definitionDigest: profileId.slice(6),
    parserVersion: 'spaghedag.agent-profile/1' as const,
    definition: {
      name: `Profile ${profileId.slice(6, 8)}`, description: 'Bounded lane', instructions: 'Review.',
      modelPolicy: { mode: 'inherit' as const }, requiredExtensionIds: [], requiredMcpServerIds: [],
    },
    source: { type: 'native' as const, scope: 'user' as const },
    translatedFields: [], untranslatedFields: [], diagnostics: [],
    availability: available ? 'available' as const : 'unavailable' as const,
    ...(!available ? { unavailableReason: 'unsupported source field' } : {}),
    createdAt: 1,
  });
  const entries = [
    { profileId: availableId, enabled: true, revision: revision(availableId) },
    { profileId: disabledId, enabled: false, revision: revision(disabledId) },
    { profileId: unavailableId, enabled: false, revision: revision(unavailableId, false) },
  ].map((item) => ({
    ...item, scope: 'user' as const, currentRevisionId: item.revision.revisionId,
    mutable: true, sourceType: 'native' as const, createdAt: 1, updatedAt: 1,
  }));
  const catalog = {
    protocol: 'spaghedag.agent-profiles', version: 1, frozen: false,
    revision: 1, pluginCatalogDigest: 'd'.repeat(64), capturedAt: 1, digest: 'e'.repeat(64),
    entries, enabledProfileIds: [availableId],
    capabilities: {
      execution: 'graph_mounted_model_review_v1', mountedNodeTypes: ['model', 'review'],
      contextIsolation: 'existing_node_session', resultHandoff: 'typed_graph_edge',
      promptDelivery: 'ordered_prompt_prefix_v1', modelSelection: 'inherit_or_adapter_confirmed_exact',
      toolAuthority: 'requirements_only_no_expansion', automation: 'unsupported',
      childTasks: false, background: false, nesting: false, hotReload: false,
    },
    limits: {
      maxRegistryProfiles: 1000, maxSelectedProfiles: 64, maxNameBytes: 128,
      maxDescriptionBytes: 4096, maxInstructionBytes: 131072, maxTotalInstructionBytes: 1048576,
      maxRequiredExtensions: 64, maxRequiredMcpServers: 32, maxUntranslatedFields: 64,
      maxDiagnostics: 64,
    },
  } satisfies AgentProfileCatalog;
  assert.deepEqual(agentProfilePickerOptions(catalog), [{
    id: availableId,
    label: 'Profile aa',
    detail: 'user · native · inherit model · in-turn node-session lane · output unverified',
    command: `/profile show --live ${availableId}`,
  }]);
  assert.doesNotMatch(agentProfilePickerOptions(catalog)[0]!.detail, /workspace isolat|child task|background/i);
});

test('automation and inbox pickers retain durable identities without implying verified success', () => {
  const automationId = '44444444-4444-4444-8444-444444444444';
  const occurrenceId = '55555555-5555-4555-8555-555555555555';
  const eventId = '66666666-6666-4666-8666-666666666666';
  const commandId = '77777777-7777-4777-8777-777777777777';
  const taskId = '88888888-8888-4888-8888-888888888888';
  const automations = {
    protocol: 'spaghedag.automations', version: 1,
    items: [{
      protocol: 'spaghedag.automation', version: 1, cursor: 4,
      automationId, revision: 1, definitionRevision: 1, status: 'active',
      definition: {
        name: 'Nightly', schedule: { kind: 'at', at: 1_900_000_000_000 },
        target: { kind: 'existing_task', taskId, nodeId: 'node', prompt: 'go', projectId: 'project' },
        misfirePolicy: { mode: 'skip' },
        concurrencyPolicy: { maxActive: 1, overlap: 'skip', maxPending: 1 },
        unattendedPolicy: { approvalPolicy: 'deny', uncertainEffect: 'needs_attention' },
        notifications: { notifyOn: ['failure'] },
      },
      frozen: {
        templateDigest: 'a'.repeat(64), staticReferenceDigest: 'b'.repeat(64),
        mutableReferencePolicyDigest: 'c'.repeat(64),
      },
      createdByCommandId: commandId, createdAt: 1, updatedAt: 1,
      capabilities: {
        executionHost: 'local_host', requiresServerRunning: true, providerNativeSchedule: false,
        unattendedWrite: 'unsupported', externalNotifications: false, approvalPolicy: 'deny_only',
        sharedWritableWorkspace: false, successSemantics: 'execution_completed_unverified',
      },
    }],
    limits: {
      maxAutomations: 1000, maxPendingOccurrences: 100, maxCatchUpOccurrences: 10,
      maxManagedWorktrees: 128,
      occurrenceHistoryRetention: 'durable_unbounded_v1', eventHistoryRetention: 'durable_unbounded_v1',
    },
  } satisfies AutomationListView;
  const inbox = {
    protocol: 'spaghedag.automation-notifications', version: 1, actor: 'cli:test', readThroughCursor: 0,
    items: [{
      protocol: 'spaghedag.automation-events', version: 1, cursor: 4, seq: 2, eventId,
      automationId, occurrenceId, timestamp: '2027-01-01T00:00:00.000Z',
      type: 'occurrence-state', notification: true,
      schema: 'spaghedag.automation-events/occurrence-state@1',
      payload: {
        type: 'occurrence-state', occurrenceId, definitionRevision: 1, trigger: 'scheduled',
        scheduledFor: 1_800_000_000_000, status: 'succeeded', taskId, ts: 1_800_000_000_100,
      },
    }],
  } satisfies AutomationNotificationListView;
  assert.equal(automationPickerOptions(automations)[0]?.command, `/automations show ${automationId}`);
  assert.match(automationPickerOptions(automations)[0]?.detail ?? '', /local host/);
  assert.equal(automationInboxPickerOptions(inbox)[0]?.command, `/automations occurrence ${occurrenceId}`);
  assert.doesNotMatch(automationInboxPickerOptions(inbox)[0]?.detail ?? '', /verified|correct/i);
});
