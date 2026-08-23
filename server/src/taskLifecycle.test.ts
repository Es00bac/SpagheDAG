import assert from "node:assert/strict";
import test from "node:test";
import type {
  McpCatalog,
  FrozenTaskPluginCatalog,
  RunRecord,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskEventEnvelope,
  TaskGoalDetail,
  TaskGoalList,
  TaskLineageView,
} from "./types.js";
import {
  applyRunLifecyclePatch,
  createTaskExportBundle,
  deriveRunTitle,
  filterAndSortRuns,
  parseRunLifecyclePatch,
  taskExportFilename,
  touchRunLifecycle,
  withRunLifecycleDefaults,
} from "./taskLifecycle.js";

function run(
  id: string,
  overrides: Partial<RunRecord> = {},
): RunRecord {
  return {
    id,
    graphId: "direct",
    graph: {
      id: "direct",
      name: "Direct",
      nodes: [],
      edges: [],
    },
    prompt: `Prompt for ${id}`,
    status: "ok",
    events: [],
    finalOutput: "done",
    totalUsage: { inputTokens: 1, outputTokens: 2 },
    startedAt: 100,
    ...overrides,
  };
}

function mcpCatalog(taskId: string): McpCatalog {
  const common = {
    scope: "user" as const,
    enabled: true,
    timeoutMs: 5_000,
    source: "configured" as const,
    serverRevision: 2,
    readiness: {
      state: "ready" as const,
      missingEnvironmentVariables: [],
      evidence: "static_validation" as const,
      checkedAt: 100,
    },
    createdAt: 100,
    updatedAt: 100,
  };
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: true,
    taskId,
    revision: 2,
    capturedAt: 100,
    digest: "9".repeat(64),
    entries: [
      {
        ...common,
        serverId: "123e4567-e89b-42d3-a456-426614174000",
        name: "local-tools",
        transport: {
          type: "stdio",
          command: "/home/operator/private/bin/mcp-server",
          args: ["--private-host-path", "/home/operator/secret"],
          env: [{ name: "TOKEN", source: { kind: "environment", variable: "MCP_SECRET" }, required: true }],
        },
        configDigest: "7".repeat(64),
      },
      {
        ...common,
        serverId: "223e4567-e89b-42d3-a456-426614174000",
        name: "remote-tools",
        transport: {
          type: "http",
          url: "https://internal.example.invalid/private",
          headers: [{ name: "Authorization", source: { kind: "environment", variable: "MCP_SECRET" }, required: true }],
        },
        configDigest: "8".repeat(64),
      },
    ],
    selectedServerIds: [
      "123e4567-e89b-42d3-a456-426614174000",
      "223e4567-e89b-42d3-a456-426614174000",
    ],
    conflicts: [],
    warnings: [{ code: "mcp_timeout_advisory_only", message: "timeoutMs is advisory only" }],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: {
      maxServers: 128, maxSelectedServers: 16, maxNameBytes: 64, maxArgs: 64,
      maxArgBytes: 4_096, maxBindings: 64, maxUrlBytes: 4_096,
    },
  };
}

test("new and legacy task titles are first-line, bounded, and defaulted", () => {
  assert.equal(deriveRunTitle("  Fix the reconnect race  \nwith tests"), "Fix the reconnect race");
  assert.equal(Array.from(deriveRunTitle("🧵".repeat(200))).length, 160);

  const legacy = withRunLifecycleDefaults(run("legacy", {
    prompt: "Legacy task\nmore context",
    endedAt: 250,
  }));
  assert.equal(legacy.title, "Legacy task");
  assert.equal(legacy.pinned, false);
  assert.equal(legacy.archived, false);
  assert.equal(legacy.revision, 0);
  assert.equal(legacy.updatedAt, 250);
});

test("task list filters archive, project, and case-insensitive text then sorts pinned-first", () => {
  const runs = [
    run("old-match", { title: "Socket Repair", projectId: "p1", updatedAt: 200 }),
    run("new-match", { prompt: "SOCKET investigation", projectId: "p1", updatedAt: 400 }),
    run("pinned-match", { title: "socket plan", projectId: "p1", pinned: true, updatedAt: 150 }),
    run("other-project", { title: "socket elsewhere", projectId: "p2", updatedAt: 900 }),
    run("archived-match", { title: "socket archive", projectId: "p1", archived: true, updatedAt: 800 }),
  ];

  assert.deepEqual(
    filterAndSortRuns(runs, { q: "SoCkEt", projectId: "p1" }).map((item) => item.id),
    ["pinned-match", "new-match", "old-match"],
  );
  assert.deepEqual(
    filterAndSortRuns(runs, { archived: "true" }).map((item) => item.id),
    ["archived-match"],
  );
  assert.equal(filterAndSortRuns(runs, { archived: "all" }).length, 5);
});

test("task lifecycle patches are strict, trimmed, and timestamped", () => {
  assert.throws(() => parseRunLifecyclePatch({}), /must include/);
  assert.throws(() => parseRunLifecyclePatch({ title: "" }), /between 1 and 160/);
  assert.throws(() => parseRunLifecyclePatch({ pinned: "yes" }), /must be a boolean/);
  assert.throws(() => parseRunLifecyclePatch({ pinned: true, surprise: 1 }), /unknown task field/);

  const target = run("patch-me");
  const patch = parseRunLifecyclePatch({ title: "  Better title  ", pinned: true, archived: false });
  applyRunLifecyclePatch(target, patch, 1234);
  assert.equal(target.title, "Better title");
  assert.equal(target.pinned, true);
  assert.equal(target.archived, false);
  assert.equal(target.updatedAt, 1234);

  target.endedAt = 2000;
  touchRunLifecycle(target, 2001);
  assert.equal(target.updatedAt, 2001);
  assert.ok((target.updatedAt ?? 0) >= target.endedAt);
});

test("task export preserves raw run events and adds the complete durable v1 ledger", () => {
  const plugins: FrozenTaskPluginCatalog = {
    protocol: "spaghedag.task-plugins", version: 1, frozen: true, coverage: "selected_only",
    taskId: "run-123", capturedAt: 100, sourceCatalogRevision: 2,
    sourceCatalogDigest: "4".repeat(64), sourcePluginDigest: "6".repeat(64), digest: "5".repeat(64), selectionMode: "none",
    selectedPluginIds: [], revisions: [], materializedExtensionIds: [], materializedMcpServerIds: [],
    hooks: {
      protocol: "spaghedag.task-hooks", version: 1, frozen: true, taskId: "run-123",
      sourcePluginDigest: "6".repeat(64), hookPlanDigest: "7".repeat(64),
      reducerVersion: "spaghedag.hook-reducer/1", entries: [], coverage: [],
      limits: { maxEntries: 128, maxActivationsPerTurn: 512, maxConcurrentRuns: 8, maxInputBytes: 262144, maxOutputBytes: 1048576, maxContextBytes: 131072, maxStopContinuationsPerActivation: 1, maxListItems: 100 },
      capabilities: { execution: "trusted_portable_v1", coverage: "per_activation_path", crashRecovery: "no_replay_after_dispatch", automation: "disabled_for_unattended", agentProfiles: "unsupported", hotReload: false, requiredObservationHooks: "invalid", operatorResolution: "task_stop_only" },
    },
    warnings: [], capabilities: {
      extensionMaterialization: "frozen_catalog", mcpMaterialization: "frozen_catalog",
      hookExecution: "unsupported", hookCoverage: "per_activation_path",
      hookCrashRecovery: "no_replay_after_dispatch", automationHookExecution: "disabled_for_unattended",
      agentProfileExecution: "unsupported", hotReload: false,
    },
  };
  const source = run("run-123", {
    title: "Review: reconnect/export",
    cwd: "/home/operator/project-fork",
    learningProjectKey: "/home/operator/original-project",
    events: [{
      type: "run-end",
      status: "ok",
      finalOutput: "done",
      totalUsage: { inputTokens: 1, outputTokens: 2 },
    }],
    mcp: mcpCatalog("run-123"),
    plugins,
  });
  const session = {
    key: "run-123:execute",
    runId: "run-123",
    nodeId: "execute",
    backend: "glm",
    agentSessionId: "native-session",
    cwd: "/tmp/project",
    status: "idle",
    protocolVersion: 1,
    capabilities: { loadSession: true },
    mcpConfigurationDigest: "6".repeat(64),
    createdAt: 100,
    updatedAt: 200,
  };
  const taskEvents: TaskEventEnvelope[] = [
    {
      protocol: "spaghedag.task-events",
      version: 1,
      eventId: "11111111-1111-4111-8111-111111111111",
      taskId: source.id,
      turnId: "22222222-2222-4222-8222-222222222222",
      seq: 1,
      parentEventId: null,
      timestamp: "2026-08-20T00:00:00.000Z",
      type: "run-end",
      payload: {
        type: "run-end",
        status: "ok",
        finalOutput: "done",
        totalUsage: { inputTokens: 1, outputTokens: 2 },
        lastSettledSeq: 1,
      },
      schema: "spaghedag.task-events/run-end@1",
    },
    {
      protocol: "spaghedag.task-events",
      version: 1,
      eventId: "33333333-3333-4333-8333-333333333333",
      taskId: source.id,
      turnId: "22222222-2222-4222-8222-222222222222",
      seq: 2,
      parentEventId: "11111111-1111-4111-8111-111111111111",
      timestamp: "2026-08-20T00:00:01.000Z",
      type: "git-operation",
      payload: {
        type: "git-operation",
        operation: "stage",
        phase: "applied",
        commandId: "44444444-4444-4444-8444-444444444444",
        effectId: "55555555-5555-4555-8555-555555555555",
        actor: "operator",
        paths: ["src/index.ts"],
        before: { headOid: "a", indexTree: "b", workspaceHash: "c" },
        after: { headOid: "a", indexTree: "d", workspaceHash: "e" },
        ts: 1,
      },
      schema: "spaghedag.task-events/git-operation@1",
    },
  ];
  const goal: TaskGoalDetail = {
    goalId: "goal-1",
    taskId: source.id,
    objective: "Preserve lifecycle proof",
    state: "active",
    budget: { maxTurns: 5 },
    usage: {
      turns: 1, inputTokens: 1, outputTokens: 2, elapsedMs: 10,
      inputTokensKnown: true, outputTokensKnown: true, elapsedKnown: true,
    },
    verification: { required: false, criteria: [], status: "verified", evidenceIds: ["evidence-1"] },
    evidenceCount: 1,
    evidence: [{
      evidenceId: "evidence-1",
      goalId: "goal-1",
      taskId: source.id,
      sourceTaskId: "ancestor-task",
      kind: "event",
      summary: "ancestor turn succeeded",
      outcome: "supports",
      eventSeq: 4,
      createdByCommandId: "fork-command",
      createdAt: 150,
    }],
    createdByCommandId: "command-goal",
    createdAt: 100,
    updatedAt: 200,
  };
  const goals: TaskGoalList = {
    protocol: "spaghedag.task-goals",
    version: 1,
    taskId: source.id,
    taskRevision: 3,
    activeGoalId: goal.goalId,
    goals: [goal],
    updatedAt: 200,
  };
  const contextRevision: TaskContextRevisionDetail = {
    contextRevisionId: "context-1",
    taskId: source.id,
    ordinal: 1,
    kind: "manual_compaction",
    dispatchMode: "fresh_replay",
    source: { fromSeq: 1, toSeq: 2, eventCount: 2, sha256: "a".repeat(64) },
    summary: {
      text: "Self-contained context summary",
      sha256: "b".repeat(64),
      bytes: 30,
      origin: "operator",
    },
    retained: { referenceDigest: "c".repeat(64), goalDigest: "d".repeat(64), mcpDigest: "9".repeat(64) },
    estimate: { beforeTokens: 20, afterTokens: 8, method: "bytes_div_4" },
    verification: {
      status: "structurally_verified",
      sourceHashVerified: true,
      summaryHashVerified: true,
      semanticStatus: "unverified",
      verifiedAt: 201,
    },
    createdAt: 201,
  };
  const { summary: contextSummary, ...contextBase } = contextRevision;
  const context: TaskContextView = {
    protocol: "spaghedag.task-context",
    version: 1,
    taskId: source.id,
    taskRevision: 3,
    activeContextRevisionId: contextRevision.contextRevisionId,
    revisions: [{
      ...contextBase,
      summary: {
        sha256: contextSummary.sha256,
        bytes: contextSummary.bytes,
        origin: contextSummary.origin,
      },
      active: true,
    }],
    eligibility: { canCompact: false, reason: "queue_not_paused", headSeq: 2, requiredQueueMode: "paused" },
    capabilities: {
      manualCompaction: true,
      automaticCompaction: false,
      deletesTranscript: false,
      providerContextReduction: "fresh_session_replay",
      combinedRewind: false,
    },
    updatedAt: 201,
  };
  const lineage: TaskLineageView = {
    protocol: "spaghedag.task-lineage",
    version: 1,
    taskId: source.id,
    taskRevision: 3,
    headSeq: 2,
    children: [],
    workspace: {
      isolation: "isolated_git_worktree",
      projectId: "fork-project",
      path: "/home/operator/app/data/worktrees/forks/parent/child",
      headOid: "e".repeat(40),
      branch: null,
    },
    inheritedGoalIds: [goal.goalId],
    frozen: {
      configDigest: "f".repeat(64),
      referenceDigest: "c".repeat(64),
      mcpDigest: "9".repeat(64),
      contextRevisionId: contextRevision.contextRevisionId,
    },
    eligibility: { canFork: true },
    capabilities: { isolatedGitWorktree: true, sharedWritable: false },
  };
  const bundle = createTaskExportBundle(
    source,
    [session],
    new Date("2026-08-20T00:00:00.000Z"),
    [],
    [],
    taskEvents,
    undefined,
    {
      goals: { view: goals, details: [goal] },
      context: { view: context, revisions: [contextRevision] },
      lineage,
    },
  );

  assert.equal(bundle.schema, "spaghedag.task-export");
  assert.equal(bundle.version, 2);
  assert.equal(bundle.exportedAt, "2026-08-20T00:00:00.000Z");
  assert.deepEqual(bundle.run.events, source.events);
  assert.equal(bundle.run.cwd, source.cwd);
  assert.equal(bundle.run.learningProjectKey, source.learningProjectKey);
  assert.deepEqual(bundle.plugins, plugins);
  assert.deepEqual(bundle.taskEvents, taskEvents);
  assert.deepEqual(bundle.taskEvents.map((event) => [event.seq, event.type]), [
    [1, "run-end"],
    [2, "git-operation"],
  ]);
  assert.equal(bundle.acpSessions[0]?.agentSessionId, "native-session");
  assert.equal(bundle.acpSessions[0]?.mcpConfigurationDigest, "6".repeat(64));
  assert.equal(bundle.run.mcp?.digest, "9".repeat(64));
  assert.equal(bundle.run.mcp?.entries[0]?.transport.type, "stdio");
  if (bundle.run.mcp?.entries[0]?.transport.type === "stdio") {
    assert.equal(bundle.run.mcp.entries[0].transport.command, "<host-executable>");
    assert.deepEqual(bundle.run.mcp.entries[0].transport.args, ["<redacted>", "<redacted>"]);
  }
  assert.equal(bundle.run.mcp?.entries[1]?.transport.type, "http");
  if (bundle.run.mcp?.entries[1]?.transport.type === "http") {
    assert.equal(bundle.run.mcp.entries[1].transport.url, "<configured-http-endpoint>");
  }
  assert.ok(bundle.run.mcp?.warnings.some((warning) => warning.code === "mcp_export_transport_redacted"));
  const exportedJson = JSON.stringify(bundle);
  assert.equal(exportedJson.includes("/home/operator/private/bin/mcp-server"), false);
  assert.equal(exportedJson.includes("internal.example.invalid"), false);
  assert.deepEqual(bundle.references, []);
  assert.deepEqual(bundle.uploads, []);
  assert.equal(bundle.goals?.details[0]?.objective, goal.objective);
  assert.equal(bundle.goals?.details[0]?.evidence[0]?.sourceTaskId, "ancestor-task");
  assert.equal(bundle.context?.revisions[0]?.summary.text, contextRevision.summary.text);
  assert.equal(bundle.lineage?.workspace?.path, "<managed-worktree>/forks/parent/child");
  assert.equal(taskExportFilename(source), "spaghedag-review-reconnect-export-run-123.json");
});
