import assert from 'node:assert/strict';
import test from 'node:test';
import {
  expandedEventText,
  normalizeTaskEventEnvelope,
  presentTaskEvent,
  TUI_STAGE_COLORS,
} from './tui/eventView.js';
import {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type TaskEventEnvelope,
  type WsEvent,
} from './types.js';

function envelope<T>(seq: number, type: string, payload: T): TaskEventEnvelope<T> {
  return {
    protocol: TASK_EVENT_PROTOCOL,
    version: TASK_EVENT_VERSION,
    eventId: `event-${seq}`,
    taskId: 'task-one',
    turnId: 'turn-one',
    seq,
    parentEventId: seq === 1 ? null : `event-${seq - 1}`,
    timestamp: `2026-08-20T12:34:${String(seq).padStart(2, '0')}.000Z`,
    type,
    payload,
    schema: `${TASK_EVENT_PROTOCOL}/${type}@${TASK_EVENT_VERSION}`,
  };
}

test('TUI normalization preserves the complete payload and trusts the envelope discriminator', () => {
  const item = envelope(1, 'future-routing-event', {
    type: 'stale-payload-type',
    nested: { durable: true },
    futureField: 9,
  });
  assert.deepEqual(normalizeTaskEventEnvelope(item), {
    type: 'future-routing-event',
    nested: { durable: true },
    futureField: 9,
  });
  const rendered = presentTaskEvent(item);
  assert.match(rendered.lines[0]!.text, /^\[1\] future-routing-event/);
  assert.match(rendered.lines[0]!.text, /\/event 1/);
  assert.match(expandedEventText(item), /"futureField": 9/);
  assert.match(expandedEventText(item), /"protocol": "spaghedag\.task-events"/);
  assert.match(expandedEventText(item), /"schema": "spaghedag\.task-events\/future-routing-event@1"/);
});

test('TUI stage rendering exposes concrete model and reasoning effort with graph palette colors', () => {
  const item = envelope<WsEvent>(1, 'node-start', {
    type: 'node-start',
    nodeId: 'execute-1-10',
    provider: 'glm',
    model: 'glm-5.3',
    effort: 'high',
    ts: 1,
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.liveNode, 'execute-1-10');
  assert.equal(rendered.liveColor, TUI_STAGE_COLORS.model);
  assert.equal(rendered.lines[0]!.color, TUI_STAGE_COLORS.model);
  assert.match(rendered.lines[0]!.text, /glm\/glm-5\.3/);
  assert.match(rendered.lines[0]!.text, /reasoning high/);
});

test('Agent Profile lifecycle uses its own color and preserves unverified one-lane truth', () => {
  const profileId = `agent_${'a'.repeat(64)}`;
  const revisionId = `apr_${'b'.repeat(64)}`;
  const turnId = '11111111-1111-4111-8111-111111111111';
  const boundPayload: Extract<WsEvent, { type: 'agent-profile-bound' }> = {
    type: 'agent-profile-bound', laneActivationId: 'lane-one', nodeId: 'review', turnId,
    profileId, profileRevisionId: revisionId, definitionDigest: 'c'.repeat(64),
    agentProfileDigest: 'd'.repeat(64), bindingDigest: 'e'.repeat(64),
    instructionSha256: 'f'.repeat(64), instructionBytes: 17,
    deliveryDigest: '1'.repeat(64), delegatedInputSha256: '2'.repeat(64), delegatedInputBytes: 9,
    effectivePromptSha256: '3'.repeat(64), effectivePromptBytes: 28,
    contextMode: 'fresh', provider: 'codex', model: 'gpt-5', effort: 'high', runtime: 'acp',
    session: { kind: 'acp', logicalSessionId: 'logical-one', nativeSessionId: 'native-one', generation: 1 },
    hostContextDigest: '4'.repeat(64), workspaceDigest: '5'.repeat(64),
    requiredExtensionIds: [], requiredMcpServerIds: [], requirementEnforcement: 'verified_subset',
    ambientRuntimeControl: 'controlled', phase: 'prepared', ts: 1,
  };
  const bound = presentTaskEvent(envelope<WsEvent>(2, 'agent-profile-bound', boundPayload));
  assert.equal(bound.liveColor, TUI_STAGE_COLORS.agentProfile);
  assert.ok(bound.lines.every((line) => line.color === TUI_STAGE_COLORS.agentProfile));
  assert.match(bound.lines[0]!.text, /fresh node session.*output not yet verified/);
  assert.doesNotMatch(bound.lines[0]!.text, /workspace isolation|child task|background/i);

  const resultPayload: Extract<WsEvent, { type: 'agent-lane-result' }> = {
    type: 'agent-lane-result', laneActivationId: 'lane-one', nodeId: 'review', turnId,
    profileId, profileRevisionId: revisionId, bindingDigest: 'e'.repeat(64),
    provider: 'codex', model: 'gpt-5', effort: 'high', status: 'ok',
    outputSha256: '6'.repeat(64), outputBytes: 31, handoffSha256: '7'.repeat(64),
    handoffBytes: 31, route: 'success', edgeIds: ['review-to-output'],
    usage: { inputTokens: 20, outputTokens: 10 },
    usageKnown: { inputTokens: true, outputTokens: true },
    verificationStatus: 'execution_completed_unverified', durationMs: 120, ts: 2,
  };
  const result = presentTaskEvent(envelope<WsEvent>(3, 'agent-lane-result', resultPayload));
  assert.equal(result.liveColor, TUI_STAGE_COLORS.agentProfile);
  assert.match(result.lines[0]!.text, /execution completed, unverified/);

  const forged = presentTaskEvent(envelope<WsEvent>(4, 'agent-lane-result', {
    ...resultPayload, verificationStatus: 'verified', rawOutput: 'forged',
  } as unknown as WsEvent));
  assert.equal(forged.liveColor, TUI_STAGE_COLORS.error);
  assert.match(forged.lines[0]!.text, /invalid Agent Profile lifecycle evidence/);
});

test('automation-origin timeline rendering exposes frozen occurrence provenance without success inference', () => {
  const item = envelope<WsEvent>(2, 'automation-origin', {
    type: 'automation-origin',
    automationId: '11111111-1111-4111-8111-111111111111',
    definitionRevision: 3,
    occurrenceId: '22222222-2222-4222-8222-222222222222',
    trigger: 'scheduled',
    scheduledFor: 1_800_000_000_000,
    scheduledUtc: 1_800_000_000_000,
    capturedAt: 1_800_000_000_010,
    targetKind: 'existing_task',
    templateDigest: 'a'.repeat(64),
    selectorDigest: 'b'.repeat(64),
    taskSnapshotDigest: 'c'.repeat(64),
    ts: 1_800_000_000_010,
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.lines[0]?.color, TUI_STAGE_COLORS.reflection);
  assert.match(rendered.lines[0]!.text, /automation occurrence.*definition 3/);
  assert.match(rendered.lines[1]!.text, /dispatched pending/);
  assert.match(rendered.lines[1]!.text, /selector b{64}/);
  assert.doesNotMatch(rendered.lines.map((line) => line.text).join(' '), /success|verified/i);
});

test('queue and exact-turn control events use distinct lifecycle colors and identifiers', () => {
  const admitted = presentTaskEvent(envelope<WsEvent>(2, 'prompt-queue', {
    type: 'prompt-queue', action: 'admitted', queueItemId: 'queue-one', ordinal: 2,
    nodeId: 'agent', turnId: 'turn-two', ts: 1,
  }));
  assert.equal(admitted.lines[0]!.color, TUI_STAGE_COLORS.model);
  assert.match(admitted.lines[0]!.text, /queue admitted · #2 · queue-one · node agent → turn turn-two/);

  const paused = presentTaskEvent(envelope<WsEvent>(3, 'queue-state', {
    type: 'queue-state', mode: 'paused', admission: 'paused', reason: 'operator pause',
    commandId: 'command-pause', ts: 2,
  }));
  assert.equal(paused.lines[0]!.color, TUI_STAGE_COLORS.comparison);
  assert.match(paused.lines[0]!.text, /queue paused · admission paused · operator pause/);

  const interrupt = presentTaskEvent(envelope<WsEvent>(4, 'turn-control', {
    type: 'turn-control', turnId: 'turn-two', action: 'interrupt-requested',
    commandId: 'command-interrupt', ts: 3,
  }));
  assert.equal(interrupt.lines[0]!.color, TUI_STAGE_COLORS.comparison);
  assert.match(interrupt.lines[0]!.text, /interrupt-requested · turn turn-two/);

  const steer = presentTaskEvent(envelope<WsEvent>(5, 'turn-control', {
    type: 'turn-control', turnId: 'turn-two', action: 'steer-injected',
    commandId: 'command-steer', nodeId: 'agent', backend: 'kimi',
    sessionId: 'session-one', effectId: 'effect-one', promptSha256: 'c'.repeat(64),
    promptBytes: 19, outcome: 'injected', delivery: 'adapter_accepted', ts: 4,
  }));
  assert.equal(steer.lines[0]!.color, TUI_STAGE_COLORS.output);
  assert.match(steer.lines[0]!.text, /steer-injected · turn turn-two · node agent · kimi/);
  assert.match(steer.lines[1]!.text, /submitted raw text · 19 UTF-8 bytes · SHA-256 c{64}/);
  assert.match(steer.lines[2]!.text, /adapter-bound payload unchanged/);
  assert.match(steer.lines[3]!.text, /adapter accepted delivery · model consumption is not proven/);
  assert.doesNotMatch(steer.lines.map((line) => line.text).join(' '), /raw prompt/);

  const modifiedSteer = presentTaskEvent(envelope<WsEvent>(6, 'turn-control', {
    type: 'turn-control', turnId: 'turn-two', action: 'steer-injected',
    commandId: 'command-steer-two', nodeId: 'agent', backend: 'kimi',
    sessionId: 'session-one', effectId: 'effect-two', promptSha256: 'd'.repeat(64),
    promptBytes: 11, hookActivationId: `hookact_${'e'.repeat(64)}`,
    effectivePromptSha256: 'f'.repeat(64), effectivePromptBytes: 47,
    outcome: 'injected', delivery: 'adapter_accepted', ts: 5,
  }));
  assert.match(modifiedSteer.lines[1]!.text, /submitted raw text · 11 UTF-8 bytes · SHA-256 d{64}/);
  assert.match(modifiedSteer.lines[2]!.text, /adapter-bound after hook hookact_e{64}/);
  assert.match(modifiedSteer.lines[2]!.text, /47 UTF-8 bytes · SHA-256 f{64}/);
  assert.match(modifiedSteer.lines[2]!.text, /added hook context is not exposed/);

  const terminal = presentTaskEvent(envelope<WsEvent>(7, 'turn-end', {
    type: 'turn-end', turnId: 'turn-two', queueItemId: 'queue-one', status: 'succeeded',
    finalOutput: 'done', totalUsage: { inputTokens: 2, outputTokens: 3 },
    recoveryState: 'none', ts: 4,
  }));
  assert.equal(terminal.lines[0]!.color, TUI_STAGE_COLORS.output);
  assert.equal(terminal.terminal, true);
  assert.match(terminal.lines[0]!.text, /turn turn-two succeeded · queue queue-one.*recovery none/);
});

test('blocked queue-state renders prominently with the reason inline', () => {
  const blocked = presentTaskEvent(envelope<WsEvent>(3, 'queue-state', {
    type: 'queue-state', mode: 'running', admission: 'blocked',
    reason: 'waiting for operator decision', commandId: 'command-block', ts: 2,
  }));
  assert.equal(blocked.lines[0]!.color, TUI_STAGE_COLORS.error);
  assert.equal(blocked.lines[0]!.bold, true);
  assert.match(
    blocked.lines[0]!.text,
    /queue BLOCKED · waiting for operator decision · mode running · command command-block/,
  );

  // A blocked state without a reason still says so, never success-green.
  const silent = presentTaskEvent(envelope<WsEvent>(4, 'queue-state', {
    type: 'queue-state', mode: 'running', admission: 'blocked', commandId: 'command-block', ts: 3,
  }));
  assert.equal(silent.lines[0]!.color, TUI_STAGE_COLORS.error);
  assert.match(silent.lines[0]!.text, /queue BLOCKED · admission blocked/);

  // Eligible admission keeps the success-green running rendering.
  const eligible = presentTaskEvent(envelope<WsEvent>(5, 'queue-state', {
    type: 'queue-state', mode: 'running', admission: 'eligible', commandId: 'command-run', ts: 4,
  }));
  assert.equal(eligible.lines[0]!.color, TUI_STAGE_COLORS.output);
  assert.match(eligible.lines[0]!.text, /queue running · admission eligible · command command-run/);
});

test('approval request renders numbered quick-select options with the explicit command fallback', () => {
  const request = presentTaskEvent(envelope<WsEvent>(7, 'approval-request', {
    type: 'approval-request',
    nodeId: 'exec-work',
    sessionId: 's',
    requestId: 'permission-9',
    toolCall: { title: 'Edit file' },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  }));
  assert.match(request.lines[1]!.text, /1\) allow-once\s+Allow once \(allow_once\)/);
  assert.match(request.lines[2]!.text, /2\) reject-once\s+Reject \(reject_once\)/);
  assert.match(request.lines[3]!.text, /press 1-2 with an empty composer/);
  assert.match(request.lines[3]!.text, /\/approve permission-9 <option-id>/);
  assert.match(request.lines[3]!.text, /\/reject permission-9/);

  // Without advertised options the hint stays the explicit command only.
  const bare = presentTaskEvent(envelope<WsEvent>(8, 'approval-request', {
    type: 'approval-request', nodeId: 'agent', sessionId: 's',
    requestId: 'permission-0', toolCall: { title: 'Run' }, options: [],
  }));
  assert.match(bare.lines[1]!.text, /^    \/approve permission-0 <option-id>  or  \/reject permission-0$/);
});

test('hook lifecycle evidence uses the hook palette, contains hostile text, and flags task-stop-only blocks', () => {
  const decision = presentTaskEvent(envelope<WsEvent>(7, 'hook-decision', {
    type: 'hook-decision',
    activationId: 'activation-one',
    event: 'UserPromptSubmit',
    subjectId: 'subject-one',
    subjectSha256: 'a'.repeat(64),
    outcome: 'allowed',
    permission: 'allow',
    contextCount: 0,
    contextBytes: 0,
    continuationConsumed: false,
    originalInputSha256: 'b'.repeat(64),
    effectiveInputSha256: 'b'.repeat(64),
    requiredFailure: false,
    reducerVersion: 'spaghedag.hook-reducer/1',
    reason: 'accepted\nwithout raw output\u001b[2J',
    ts: 7,
  }));
  const decisionText = decision.lines.map((line) => line.text).join('\n');
  assert.equal(decision.liveColor, TUI_STAGE_COLORS.hook);
  assert.ok(decision.lines.every((line) => line.color === TUI_STAGE_COLORS.hook));
  assert.equal(decision.liveNode, null);
  assert.match(decisionText, /Hook decision allowed/);
  assert.match(decisionText, /accepted\\nwithout raw output\\u001b\[2J/);
  assert.doesNotMatch(decisionText, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);

  const blocked = presentTaskEvent(envelope<WsEvent>(8, 'hook-activation', {
    type: 'hook-activation',
    phase: 'needs_operator',
    activationId: 'activation-two',
    event: 'PreToolUse',
    subjectId: 'subject-two',
    subjectSha256: 'c'.repeat(64),
    coverage: 'host_exact',
    coveragePath: 'host_fs_write',
    sourcePluginDigest: 'd'.repeat(64),
    hookPlanDigest: 'e'.repeat(64),
    cohortSize: 1,
    requiredCount: 1,
    resolution: 'task_stop_only',
    reason: 'required dispatched hook outcome is uncertain',
    ts: 8,
  }));
  const blockedText = blocked.lines.map((line) => line.text).join('\n');
  assert.equal(blocked.liveColor, TUI_STAGE_COLORS.error);
  assert.ok(blocked.lines.every((line) => line.color === TUI_STAGE_COLORS.error));
  assert.match(blockedText, /stop-task-only resolution/);
});

test('goal, fork, and context events share the lifecycle palette and retain exact identities', () => {
  const goal = presentTaskEvent(envelope<WsEvent>(6, 'goal-state', {
    type: 'goal-state', goalId: 'goal-one', state: 'blocked', previousState: 'active',
    reason: 'turn budget reached', commandId: 'command-goal', budgetBlocked: true, ts: 1,
  }));
  assert.equal(goal.lines[0]!.color, TUI_STAGE_COLORS.comparison);
  assert.match(goal.lines[0]!.text, /goal blocked · goal-one · from active · budget blocked · turn budget reached/);

  const evidence = presentTaskEvent(envelope<WsEvent>(7, 'goal-evidence', {
    type: 'goal-evidence', goalId: 'goal-one', evidenceId: 'evidence-one', kind: 'test',
    outcome: 'supports', summary: 'full CLI suite passed', commandId: 'command-evidence', ts: 2,
  }));
  assert.equal(evidence.lines[0]!.color, TUI_STAGE_COLORS.memory);
  assert.match(evidence.lines[0]!.text, /goal evidence · supports test · goal goal-one · evidence-one/);

  const verification = presentTaskEvent(envelope<WsEvent>(8, 'goal-verification', {
    type: 'goal-verification', goalId: 'goal-one', status: 'verified',
    evidenceIds: ['evidence-one'], summary: 'criteria met', commandId: 'command-verify', ts: 3,
  }));
  assert.equal(verification.lines[0]!.color, TUI_STAGE_COLORS.review);
  assert.match(verification.lines[0]!.text, /goal verification verified · goal-one · evidence 1/);

  const fork = presentTaskEvent(envelope<WsEvent>(9, 'task-fork', {
    type: 'task-fork', action: 'created', parentTaskId: 'task-one', childTaskId: 'task-two',
    baseTurnId: 'turn-one', baseEventSeq: 8, isolation: 'isolated_git_worktree',
    contextRevisionId: 'context-two', goalInheritance: 'none', commandId: 'command-fork', ts: 4,
  }));
  assert.equal(fork.lines[0]!.color, TUI_STAGE_COLORS.parallel);
  assert.match(fork.lines[0]!.text, /fork created · parent task-one → child task-two · turn turn-one@8/);

  const context = presentTaskEvent(envelope<WsEvent>(10, 'context-revision', {
    type: 'context-revision', contextRevisionId: 'context-two', parentContextRevisionId: 'context-one',
    action: 'activated', kind: 'manual_compaction', sourceFromSeq: 1, sourceToSeq: 9,
    sourceSha256: 'a'.repeat(64), commandId: 'command-context', ts: 5,
  }));
  assert.equal(context.lines[0]!.color, TUI_STAGE_COLORS.reflection);
  assert.equal(context.lines[0]!.bold, true);
  assert.match(context.lines[0]!.text, /context activated · context-two · manual_compaction · source 1-9/);
});

test('reference delivery rendering exposes model, descriptor, mode, fallback rationale, and truncation', () => {
  const item = envelope<WsEvent>(5, 'reference-delivery', {
    type: 'reference-delivery',
    nodeId: 'execute',
    referenceId: 'ref-1',
    referenceType: 'upload',
    label: 'diagram.png',
    provider: 'claude',
    model: 'fable-5',
    phase: 'prepared',
    mode: 'text_fallback',
    reason: 'backend has no native image channel',
    truncated: true,
    ts: 1,
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.liveNode, 'execute');
  assert.equal(rendered.liveColor, TUI_STAGE_COLORS.profile);
  assert.match(rendered.lines[0]!.text, /claude\/fable-5/);
  assert.match(rendered.lines[0]!.text, /diagram\.png \(upload\)/);
  assert.match(rendered.lines[0]!.text, /prepared\/text_fallback.*truncated.*\/event 5/);
  assert.match(rendered.lines[1]!.text, /backend has no native image channel/);
  assert.match(expandedEventText(item), /"referenceId": "ref-1"/);
});

test('instruction delivery uses its distinct provenance color and compact complete evidence projection', () => {
  const item = envelope<WsEvent>(6, 'instruction-delivery', {
    type: 'instruction-delivery',
    nodeId: 'execute',
    provider: 'glm',
    model: 'glm-5.3',
    instructionIds: ['global', 'project', 'subtree', 'glm-target'],
    digest: '1234567890abcdef'.repeat(4),
    sourceCount: 4,
    totalBytes: 65_537,
    truncated: true,
    phase: 'prepared',
    reason: 'Frozen applicable sources were ordered and prefixed before the operator prompt.',
    ts: 1,
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.liveNode, 'execute');
  assert.equal(rendered.liveColor, TUI_STAGE_COLORS.instruction);
  assert.equal(rendered.lines[0]!.color, '#ff8f70');
  assert.match(rendered.lines[0]!.text, /instructions · execute · glm\/glm-5\.3 · prepared/);
  assert.match(rendered.lines[0]!.text, /4 sources · ids global, project, subtree, \+1/);
  assert.match(rendered.lines[0]!.text, /65,537 bytes · digest 1234567890abcdef… · TRUNCATED · \/event 6/);
  assert.match(rendered.lines[1]!.text, /Frozen applicable sources were ordered/);
  assert.match(rendered.lines[1]!.text, /\/event preserves the full envelope/);
  assert.match(expandedEventText(item), /"glm-target"/);
  assert.match(expandedEventText(item), new RegExp(`"digest": "${'1234567890abcdef'.repeat(4)}"`));
});

test('MCP session configuration uses its shared color and renders every truth field without terminal controls', () => {
  const payload = {
    type: 'mcp-session-configuration',
    phase: 'adapter-accepted',
    nodeId: 'execute\nforged-line',
    provider: 'glm',
    sessionKey: 'task:execute\u001b[2J',
    catalogDigest: 'c'.repeat(64),
    configurationDigest: 'd'.repeat(64),
    serverIds: ['11111111-1111-4111-8111-111111111111'],
    servers: [{
      serverId: '11111111-1111-4111-8111-111111111111',
      name: 'remote\nserver',
      transport: 'http',
    }],
    credentialState: 'missing',
    missingEnvironmentVariables: ['MCP_TOKEN\nforged'],
    adapterSupport: { stdio: true, http: true, sse: false },
    healthClaim: 'configuration-only',
    resumed: true,
    reason: 'adapter accepted configuration\nno health claim\u001b[31m',
    ts: 9,
  } as unknown as WsEvent;
  const item = envelope<WsEvent>(9, 'mcp-session-configuration', payload);
  const rendered = presentTaskEvent(item);
  const text = rendered.lines.map((line) => line.text).join('\n');
  assert.equal(rendered.liveColor, TUI_STAGE_COLORS.mcp);
  assert.ok(rendered.lines.every((line) => line.color === TUI_STAGE_COLORS.mcp));
  assert.match(text, /MCP session configuration adapter-accepted/);
  assert.match(text, /configuration digest d{64}/);
  assert.match(text, /server IDs \(1\)/);
  assert.match(text, /credentials missing/);
  assert.match(text, /adapter support stdio yes · http yes · sse no/);
  assert.match(text, /health claim configuration-only · no live connectivity inferred/);
  assert.match(text, /resumed yes/);
  assert.match(text, /\\u001b/);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.match(expandedEventText(item), /"configurationDigest"/);
  assert.match(expandedEventText(item), /"healthClaim": "configuration-only"/);
});

test('plugin session configuration uses the plugin color and distinguishes frozen admission from execution', () => {
  const pluginId = '11111111-1111-4111-8111-111111111111';
  const payload: Extract<WsEvent, { type: 'plugin-session-configuration' }> = {
    type: 'plugin-session-configuration',
    phase: 'activated',
    taskId: 'task-one',
    pluginDigest: '1'.repeat(64),
    sourcePluginDigest: 'a'.repeat(64),
    hookPlanDigest: 'b'.repeat(64),
    sourceCatalogDigest: '2'.repeat(64),
    extensionCatalogDigest: '3'.repeat(64),
    mcpCatalogDigest: '4'.repeat(64),
    selectionMode: 'explicit',
    selectedPluginIds: [pluginId],
    revisions: [{
      pluginId,
      revisionId: `plugrev_${'a'.repeat(64)}`,
      bundleSha256: '5'.repeat(64),
      componentDigest: '6'.repeat(64),
      hookDigest: '7'.repeat(64),
      trustDigest: '8'.repeat(64),
      materializationDigest: '9'.repeat(64),
    }],
    materializedExtensionIds: ['skill_plugin_review_aaaa'],
    materializedMcpServerIds: ['22222222-2222-4222-8222-222222222222'],
    plannedHookIds: [],
    skippedComponents: [{
      componentId: 'hook-before-tool',
      kind: 'hook',
      reason: 'execution_unsupported',
    }],
    capabilities: {
      extensionMaterialization: 'frozen_catalog',
      mcpMaterialization: 'frozen_catalog',
      hookExecution: 'trusted_portable_v1',
      hookCoverage: 'per_activation_path',
      hookCrashRecovery: 'no_replay_after_dispatch',
      automationHookExecution: 'disabled_for_unattended',
      agentProfileExecution: 'graph_mounted_model_review_v1',
      hotReload: false,
    },
    reason: 'frozen definitions activated; hook activation remains separate',
    ts: 10,
  };
  const item = envelope<WsEvent>(10, 'plugin-session-configuration', payload);
  const rendered = presentTaskEvent(item);
  const text = rendered.lines.map((line) => line.text).join('\n');
  assert.equal(rendered.liveColor, TUI_STAGE_COLORS.plugin);
  assert.ok(rendered.lines.every((line) => line.color === TUI_STAGE_COLORS.plugin));
  assert.match(text, /plugin session configuration activated/i);
  assert.match(text, /task task-one · mode explicit/);
  assert.match(text, /selected revisions 1/);
  assert.match(text, /materialized extensions 1 · materialized MCP 1/);
  assert.match(text, /hook execution trusted_portable_v1 · per-activation coverage/);
  assert.match(text, /hook activation remains separate/);
  assert.match(expandedEventText(item), new RegExp(`"pluginDigest": "${'1'.repeat(64)}"`));
  assert.match(expandedEventText(item), /"reason": "execution_unsupported"/);
});

test('extension catalog delivery uses the shared teal evidence color and exposes routing/budget/ambient truth', () => {
  const item = envelope<WsEvent>(7, 'extension-catalog-delivery', {
    type: 'extension-catalog-delivery',
    nodeId: 'execute',
    provider: 'glm',
    model: 'glm-5.3',
    effort: 'high',
    catalogDigest: 'd'.repeat(64),
    candidateIds: ['skill-a', 'command-b', 'skill-c'],
    selectedIds: ['skill-a'],
    omittedIds: ['command-b', 'skill-c'],
    metadataBytes: 4_096,
    budgetBytes: 8_192,
    truncated: true,
    phase: 'prepared',
    reason: 'Only bounded, applicable metadata was prepared for this provider dispatch.',
    ambientRuntimeControl: 'uncontrolled',
    ambientRuntimeReason: 'The provider runtime may also discover its own ambient extensions.',
    logicalPayloadSha256: 'e'.repeat(64),
    providerEnvelopeVersion: 'glm-acp/1',
    ts: 1,
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.liveNode, 'execute');
  assert.equal(rendered.liveColor, TUI_STAGE_COLORS.extension);
  assert.equal(rendered.lines[0]!.color, '#62d6c5');
  assert.match(rendered.lines[0]!.text, /glm\/glm-5\.3 · reasoning high · prepared/);
  assert.match(rendered.lines[0]!.text, /candidates 3 · selected 1 · omitted 2/);
  assert.match(rendered.lines[0]!.text, /4096\/8192 metadata bytes · digest d{16}… · TRUNCATED/);
  assert.match(rendered.lines[0]!.text, /ambient uncontrolled · \/event 7/);
  assert.match(rendered.lines[1]!.text, /provider runtime may also discover/);
  assert.match(expandedEventText(item), /"candidateIds"/);
  assert.match(expandedEventText(item), new RegExp(`"logicalPayloadSha256": "${'e'.repeat(64)}"`));
});

test('extension invocation projection exposes activation, model/effort, support, hashes, resources and diagnostics', () => {
  const item = envelope<WsEvent>(8, 'extension-invocation', {
    type: 'extension-invocation',
    phase: 'failed',
    invocationId: 'invocation-1',
    extensionId: 'skill_project_review_aaaa',
    extensionKind: 'skill',
    name: 'review',
    activation: 'explicit',
    reason: 'Operator selected the stable ID for independent review.',
    catalogDigest: 'd'.repeat(64),
    entrySha256: 'a'.repeat(64),
    bundleSha256: 'b'.repeat(64),
    argsSha256: 'c'.repeat(64),
    argsBytes: 17,
    expandedArgsSha256: 'e'.repeat(64),
    renderedSha256: 'f'.repeat(64),
    renderedBytes: 2_048,
    selectedResourceIds: ['reference-1'],
    manifestOnlyResourceIds: ['asset-1', 'script-1'],
    support: 'degraded',
    nodeId: 'review-node',
    provider: 'claude',
    model: 'fable-5',
    effort: 'xhigh',
    logicalPayloadSha256: '1'.repeat(64),
    ambientRuntimeControl: 'controlled',
    diagnostic: {
      code: 'SCRIPT_INERT',
      severity: 'warning',
      message: 'Executable support resources remain inert in v1.',
      extensionId: 'skill_project_review_aaaa',
    },
    ts: 1,
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.liveNode, 'review-node');
  assert.equal(rendered.lines[0]!.color, '#62d6c5');
  assert.match(rendered.lines[0]!.text, /skill\/explicit · review · failed · degraded/);
  assert.match(rendered.lines[0]!.text, /claude\/fable-5 · reasoning xhigh/);
  assert.match(rendered.lines[0]!.text, /args 17 B · rendered 2048 B/);
  assert.match(rendered.lines[0]!.text, /resources 1 text \+ 2 manifest-only · hash f{16}…/);
  assert.match(rendered.lines[0]!.text, /ambient controlled · \/event 8/);
  assert.match(rendered.lines[1]!.text, /skill_project_review_aaaa · invocation invocation-1/);
  assert.match(rendered.lines[2]!.text, /WARNING SCRIPT_INERT/);
  assert.match(expandedEventText(item), /"bundleSha256"/);
});

test('Git and file-checkpoint events have compact metadata-only phase-aware projections', () => {
  const before = { headOid: 'head-before', indexTree: 'index-before', workspaceHash: 'workspace-before' };
  const prepared = envelope<WsEvent>(6, 'git-operation', {
    type: 'git-operation',
    operation: 'discard',
    phase: 'prepared',
    commandId: 'command-discard',
    effectId: 'effect-discard',
    actor: 'cli:test',
    paths: ['src/a.ts', 'src/b.ts'],
    before,
    safetyCheckpointId: 'checkpoint-safe',
    ts: 1,
  });
  const preparedView = presentTaskEvent(prepared);
  assert.equal(preparedView.lines[0]!.color, TUI_STAGE_COLORS.comparison);
  assert.equal(preparedView.lines[0]!.bold, false);
  assert.match(
    preparedView.lines[0]!.text,
    /git discard · prepared · 2 paths · receipt command-discard · effect effect-discard · safety checkpoint checkpoint-safe · \/event 6/,
  );
  assert.doesNotMatch(preparedView.lines[0]!.text, /src\/a\.ts|workspace-before/);

  const applied = envelope<WsEvent>(7, 'git-operation', {
    type: 'git-operation',
    operation: 'commit',
    phase: 'applied',
    commandId: 'command-commit',
    effectId: 'effect-commit',
    actor: 'cli:test',
    paths: ['src/a.ts'],
    before,
    after: { headOid: 'head-after', indexTree: 'index-after', workspaceHash: 'workspace-after' },
    commitOid: 'commit-oid',
    ts: 2,
  });
  const appliedView = presentTaskEvent(applied);
  assert.equal(appliedView.lines[0]!.color, TUI_STAGE_COLORS.output);
  assert.equal(appliedView.lines[0]!.bold, true);
  assert.match(appliedView.lines[0]!.text, /git commit · applied · 1 path.*commit commit-oid/);

  const checkpoint = envelope<WsEvent>(8, 'file-checkpoint', {
    type: 'file-checkpoint',
    phase: 'applied',
    commandId: 'command-checkpoint',
    checkpointId: 'checkpoint-1',
    automatic: true,
    paths: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    source: before,
    ts: 3,
  });
  const checkpointView = presentTaskEvent(checkpoint);
  assert.equal(checkpointView.lines[0]!.color, TUI_STAGE_COLORS.comparison);
  assert.match(checkpointView.lines[0]!.text, /file checkpoint · applied · 3 paths · automatic safety checkpoint checkpoint-1/);
  assert.doesNotMatch(checkpointView.lines[0]!.text, /src\/a\.ts|workspace-before/);
});

test('adaptive judge rendering explains model choice, reasoning level, and alternatives', () => {
  const item = envelope<WsEvent>(7, 'adaptive-decision', {
    type: 'adaptive-decision',
    nodeId: 'adaptive',
    stage: 'judge',
    wave: 2,
    taskKind: 'coding',
    complexity: 5,
    parallel: true,
    selected: {
      provider: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      effortReason: 'Independent verification needs deeper reasoning.',
      score: 94,
      reasons: ['strong repository reasoning', 'independent from generator'],
    },
    alternatives: [
      { provider: 'claude', model: 'fable-5', effort: 'high', score: 91 },
      { provider: 'glm', model: 'glm-5.3', effort: 'medium', score: 88 },
    ],
    reason: 'Verify a high-impact change independently.',
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.lines[0]!.color, TUI_STAGE_COLORS.review);
  assert.match(rendered.lines[0]!.text, /JUDGE · wave 2 · parallel/);
  assert.match(rendered.lines[0]!.text, /codex\/gpt-5\.6-sol · reasoning xhigh · score 94/);
  assert.match(rendered.lines[1]!.text, /why this model: strong repository reasoning/);
  assert.match(rendered.lines[2]!.text, /why this reasoning: Independent verification/);
  assert.match(rendered.lines[3]!.text, /claude\/fable-5:high \(91\).*glm\/glm-5\.3:medium \(88\)/);
});

test('purpose-specific loop events expose plans, predicates, transfers, and exits', () => {
  const planId = `loopplan_${'a'.repeat(64)}`;
  const assessmentId = `assessment_${'b'.repeat(64)}`;
  const stack = [{ loopId: 'agent-loop', iteration: 1, iterationId: `iteration_${'c'.repeat(64)}` }];
  const cases: Array<{ type: string; payload: Record<string, unknown>; pattern: RegExp; color: string }> = [
    {
      type: 'loop-plan-created',
      payload: { type: 'loop-plan-created', nodeId: 'builder', activationId: 'outer-activation', iterationId: stack[0]!.iterationId, loopStack: stack, plan: { protocol: 'spaghedag.loop-plan', version: 1, planId, purpose: 'Drain the situational queue', targetLoopId: 'agent-loop', entryId: 'task', bounds: { maxIterations: 2 }, conditions: [{ conditionId: 'queue-empty' }] }, ts: 1 },
      pattern: /loop plan · Drain the situational queue · agent-loop:task · ≤2 iterations · 1 condition · 0 work · 0 candidates · created in agent-loop 1/,
      color: TUI_STAGE_COLORS.data,
    },
    {
      type: 'loop-enter',
      payload: { type: 'loop-enter', nodeId: 'agent-loop', loopId: 'agent-loop', entryId: 'task', activationId: 'activation', iteration: 1, iterationId: stack[0]!.iterationId, loopStack: stack, maxIterations: 2, ts: 2 },
      pattern: /enter · agent-loop via task · iteration 1\/2 · agent-loop 1/,
      color: TUI_STAGE_COLORS.loop,
    },
    {
      type: 'loop-state',
      payload: { type: 'loop-state', nodeId: 'work-state', loopId: 'agent-loop', activationId: 'activation', iterationId: stack[0]!.iterationId, loopStack: stack, phase: 'committed', valueType: { kind: 'list', item: 'text' }, valueId: `state_${'d'.repeat(64)}`, valueSha256: 'd'.repeat(64), bytes: 312, fromIteration: 1, toIteration: 2, reason: 'Next/Continue committed the proposal atomically', ts: 2 },
      pattern: /loop state committed · work-state · iteration 1 → 2 · list<text> · 312 B · state_.* · Next\/Continue committed/,
      color: TUI_STAGE_COLORS.data,
    },
    {
      type: 'gate-evaluated',
      payload: { type: 'gate-evaluated', nodeId: 'gate', planId, conditionId: 'queue-empty', loopStack: stack, assessment: { protocol: 'spaghedag.assessment', version: 1, assessmentId, verdict: 'pass', reason: 'The queue reached zero.', evidence: [] }, ts: 3 },
      pattern: /gate · queue-empty → pass · agent-loop 1 · The queue reached zero/,
      color: TUI_STAGE_COLORS.output,
    },
    {
      type: 'loop-control',
      payload: { type: 'loop-control', nodeId: 'break', action: 'break', targetLoopId: 'agent-loop', activationId: 'activation', iterationId: stack[0]!.iterationId, loopStack: stack, unwindLoopIds: ['agent-loop'], assessmentId, reason: 'The queue reached zero.', ts: 4 },
      pattern: /break → agent-loop · unwind agent-loop · The queue reached zero/,
      color: TUI_STAGE_COLORS.loop,
    },
    {
      type: 'loop-exit',
      payload: { type: 'loop-exit', nodeId: 'agent-loop', loopId: 'agent-loop', activationId: 'activation', exitId: 'done', exitLabel: 'Done', outcome: 'complete', completedIterations: 1, elapsedMs: 12, loopStack: stack, reason: 'The queue reached zero.', ts: 5 },
      pattern: /loop exit · agent-loop · Done · 1 iterations · 0\.0s · The queue reached zero/,
      color: TUI_STAGE_COLORS.output,
    },
  ];
  for (const [index, item] of cases.entries()) {
    const rendered = presentTaskEvent(envelope<WsEvent>(80 + index, item.type, item.payload as WsEvent));
    assert.equal(rendered.lines[0]!.color, item.color);
    assert.match(rendered.lines[0]!.text, item.pattern);
    assert.match(rendered.lines[0]!.text, /\/event/);
  }
});

test('model-fit and examiner events expose memory, selection truth, and typed verdicts', () => {
  const assessmentId = `assessment_${'d'.repeat(64)}`;
  const snapshotId = `modelfit_${'e'.repeat(64)}`;
  const events: Array<{ type: WsEvent['type']; payload: WsEvent; pattern: RegExp; color: string }> = [
    {
      type: 'model-fit-bound',
      payload: { type: 'model-fit-bound', nodeId: 'fit', snapshot: { protocol: 'spaghedag.model-fit', version: 1, snapshotId, digest: 'e'.repeat(64), asOf: 1, projectKey: 'p', taskKind: 'text-code', taskCategory: 'bug-fix', projectArea: 'web', stage: 'verify', scope: 'both', candidates: [{ provider: 'glm', model: 'glm-5.3', effort: 'high', adjustment: 1, confidence: 0.7, effectiveSamples: 4, exactSamples: 3, judgedSamples: 1, projectSamples: 3, crossProjectSamples: 1, successRate: 0.8, successLow: 0.6, successHigh: 0.95, quality: 0.8, averageDurationMs: 1000, averageTokens: 500, known: true, reasons: ['observed'] }], preferred: { provider: 'glm', model: 'glm-5.3', effort: 'high' }, costBasis: 'time-token-proxy', warnings: ['price unknown'] }, ts: 1 },
      pattern: /FIT snapshot · bug-fix\/web · 1\/1 evidenced · verify · glm\/glm-5\.3 · time\/token proxy; price unknown/,
      color: TUI_STAGE_COLORS.memory,
    },
    {
      type: 'examiner-selected',
      payload: { type: 'examiner-selected', nodeId: 'examiner', selection: 'least-cost-qualified', stage: 'verify', provider: 'glm', model: 'glm-5.3', effort: 'high', modelFitSnapshotId: snapshotId, score: 44, reasons: ['qualified contextual fit'], alternatives: [{ provider: 'glm', model: 'glm-5.3', effort: 'high', score: 44, qualified: true, reason: 'qualified' }], costBasis: 'time-token-proxy', costComparable: true, ts: 2 },
      pattern: /examiner selected · glm\/glm-5\.3 · high · least-cost-qualified · 1\/1 qualified · comparable time\/token proxy/,
      color: TUI_STAGE_COLORS.review,
    },
    {
      type: 'examiner-evaluated',
      payload: { type: 'examiner-evaluated', nodeId: 'examiner', provider: 'glm', model: 'glm-5.3', effort: 'high', rubricSha256: 'f'.repeat(64), passThreshold: 0.8, assessment: { protocol: 'spaghedag.assessment', version: 1, assessmentId, verdict: 'pass', score: 0.88, reason: 'The exact behavior passed.', evidence: [] }, ts: 3 },
      pattern: /assessment → pass · 88% · threshold 80% · The exact behavior passed/,
      color: TUI_STAGE_COLORS.output,
    },
  ];
  for (const [index, item] of events.entries()) {
    const rendered = presentTaskEvent(envelope(90 + index, item.type, item.payload));
    assert.equal(rendered.lines[0]!.color, item.color);
    assert.match(rendered.lines[0]!.text, item.pattern);
    assert.match(rendered.lines[0]!.text, /\/event/);
  }
});

test('compact timeline renders reasoning, plans, tools, usage, approvals, routing, and comparisons', () => {
  const cases: Array<{
    type: string;
    payload: Record<string, unknown>;
    color: string;
    pattern: RegExp;
  }> = [
    {
      type: 'agent-thought',
      payload: { type: 'agent-thought', nodeId: 'agent', content: [{ text: 'consider both implementations' }] },
      color: TUI_STAGE_COLORS.reasoning,
      pattern: /reasoning.*consider both implementations.*\/event/,
    },
    {
      type: 'agent-plan',
      payload: {
        type: 'agent-plan',
        nodeId: 'planner',
        sessionId: 's',
        plan: { entries: [{ content: 'inspect', status: 'done' }, { content: 'patch', status: 'pending' }] },
      },
      color: TUI_STAGE_COLORS.plan,
      pattern: /plan.*2 steps.*inspect \[done\].*patch \[pending\].*\/event/,
    },
    {
      type: 'tool-call',
      payload: {
        type: 'tool-call',
        nodeId: 'agent',
        sessionId: 's',
        toolCall: { title: 'Run tests', rawInput: { command: 'npm test -w cli' } },
      },
      color: TUI_STAGE_COLORS.model,
      pattern: /tool.*Run tests.*npm test -w cli.*\/event/,
    },
    {
      type: 'usage-update',
      payload: {
        type: 'usage-update',
        nodeId: 'agent',
        sessionId: 's',
        used: 750,
        size: 1000,
        cost: { amount: 0.4, currency: 'USD' },
      },
      color: TUI_STAGE_COLORS.profile,
      pattern: /context.*750\/1000.*75%.*0\.4 USD/,
    },
    {
      type: 'approval-request',
      payload: {
        type: 'approval-request',
        nodeId: 'agent',
        sessionId: 's',
        requestId: 'permission-1',
        toolCall: { title: 'Edit file' },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
      },
      color: TUI_STAGE_COLORS.routing,
      pattern: /approval.*permission-1.*Edit file.*\/event/,
    },
    {
      type: 'route-decision',
      payload: {
        type: 'route-decision',
        nodeId: 'switch',
        mode: 'switch',
        value: 'coding',
        branch: 'code',
        nextNodeId: 'glm',
        ts: 1,
      },
      color: TUI_STAGE_COLORS.routing,
      pattern: /route.*code → glm.*coding.*\/event/,
    },
    {
      type: 'model-experiment',
      payload: {
        type: 'model-experiment',
        nodeId: 'compare',
        action: 'run',
        stage: 'execute',
        value: 0.82,
        reason: 'model scores were close',
        candidates: ['glm/glm-5.3', 'claude/fable-5'],
        ts: 1,
      },
      color: TUI_STAGE_COLORS.comparison,
      pattern: /COMPARE:EXECUTE.*82%.*glm\/glm-5\.3 ↔ claude\/fable-5/,
    },
  ];

  cases.forEach((candidate, index) => {
    const rendered = presentTaskEvent(envelope(index + 1, candidate.type, candidate.payload));
    assert.equal(rendered.lines[0]!.color, candidate.color, candidate.type);
    assert.match(rendered.lines[0]!.text, candidate.pattern, candidate.type);
  });
});

test('run-end presentation does not direct the TUI to close a historical v1 replay', () => {
  const item = envelope<WsEvent>(3, 'run-end', {
    type: 'run-end',
    status: 'ok',
    finalOutput: 'first turn',
    totalUsage: { inputTokens: 1, outputTokens: 1 },
  });
  const rendered = presentTaskEvent(item);
  assert.equal(rendered.terminal, true);
  assert.equal(rendered.liveNode, null);
  assert.equal(Object.prototype.hasOwnProperty.call(rendered, 'close'), false);
});

test('model-map and synthesis events expose batch, lane, attribution, and verdict identity', () => {
  const started = presentTaskEvent(envelope<WsEvent>(11, 'model-map-started', {
    type: 'model-map-started',
    nodeId: 'fanout',
    batchId: 'batch-1',
    stage: 'propose',
    candidates: [
      { sourceItemId: 'item-a', provider: 'glm', model: 'glm-5.3', effort: 'high' },
      { sourceItemId: 'item-b', provider: 'claude', model: 'fable-5' },
      { sourceItemId: 'item-c', provider: 'codex', model: 'gpt-5.6-sol' },
      { sourceItemId: 'item-d', provider: 'kimi', model: 'k2' },
    ],
    maxParallel: 2,
    ts: 1,
  }));
  assert.equal(started.lines[0]!.color, TUI_STAGE_COLORS.parallel);
  assert.match(
    started.lines[0]!.text,
    /model map · fanout · propose · batch batch-1 · 4 candidates · ≤2 parallel/,
  );
  assert.match(
    started.lines[0]!.text,
    /glm\/glm-5\.3:high, claude\/fable-5, codex\/gpt-5\.6-sol, \+1 · \/event 11/,
  );

  const resultItem = envelope<WsEvent>(12, 'model-map-result', {
    type: 'model-map-result',
    nodeId: 'fanout',
    batchId: 'batch-1',
    resultId: 'result-1',
    sourceItemId: 'item-b',
    lane: 1,
    provider: 'claude',
    model: 'fable-5',
    status: 'limit',
    outputTruncated: true,
    durationMs: 1500,
    ts: 2,
  });
  const result = presentTaskEvent(resultItem);
  assert.equal(result.lines[0]!.color, TUI_STAGE_COLORS.comparison);
  assert.match(
    result.lines[0]!.text,
    /map lane 1 · claude\/fable-5 · limit · output truncated · 1\.5s · result result-1 · batch batch-1 · item item-b · \/event 12/,
  );
  assert.doesNotMatch(result.lines[0]!.text, /in \d|out \d/);
  assert.match(expandedEventText(resultItem), /"outputTruncated": true/);

  const okResult = presentTaskEvent(envelope<WsEvent>(13, 'model-map-result', {
    type: 'model-map-result',
    nodeId: 'fanout',
    batchId: 'batch-1',
    resultId: 'result-2',
    sourceItemId: 'item-a',
    lane: 0,
    provider: 'glm',
    model: 'glm-5.3',
    effort: 'high',
    status: 'ok',
    outputTruncated: false,
    durationMs: 800,
    ts: 3,
  }));
  assert.equal(okResult.lines[0]!.color, TUI_STAGE_COLORS.output);
  assert.match(okResult.lines[0]!.text, /map lane 0 · glm\/glm-5\.3 · reasoning high · ok · 0\.8s/);

  const synthesisItem = envelope<WsEvent>(14, 'synthesis-evaluated', {
    type: 'synthesis-evaluated',
    nodeId: 'judge',
    provider: 'glm',
    model: 'glm-5.3',
    effort: 'high',
    synthesis: {
      protocol: 'spaghedag.synthesis',
      version: 1,
      synthesisId: 'synth-1',
      text: 'Combined answer spans both proposals.',
      assessment: {
        protocol: 'spaghedag.assessment',
        version: 1,
        assessmentId: 'assessment-1',
        verdict: 'pass',
        score: 0.9,
        reason: 'Both parts hold.',
        evidence: [],
      },
      sourceResultIds: ['result-1', 'result-2'],
      contributions: [
        { resultId: 'result-1', summary: 'claude lane' },
        { resultId: 'result-2', summary: 'glm lane' },
      ],
      judge: { provider: 'glm', model: 'glm-5.3', effort: 'high' },
      rubricSha256: 'f'.repeat(64),
    },
    ts: 4,
  });
  const synthesis = presentTaskEvent(synthesisItem);
  assert.equal(synthesis.lines[0]!.color, TUI_STAGE_COLORS.output);
  assert.match(
    synthesis.lines[0]!.text,
    /synthesis · synth-1 → pass · 90% · judge glm\/glm-5\.3 · reasoning high · 2 source results · rubric f{16}… · \/event 14/,
  );
  assert.match(synthesis.lines[1]!.text, /Combined answer spans both proposals\./);
  assert.match(expandedEventText(synthesisItem), /"contributions"/);
});
