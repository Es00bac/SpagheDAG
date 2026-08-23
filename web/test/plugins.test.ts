import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  getPluginCatalog,
  getPluginDetail,
  getPluginInspection,
  getPluginRevision,
  getRunPlugins,
  inspectPlugin,
} from "../src/api";
import {
  PluginSelectionControl,
  PluginSessionConfigurationCard,
  PluginWorkbench,
} from "../src/components/PluginWorkbench";
import {
  createPluginRegistryCommandEnvelope,
  parsePluginCommandOutboxRecord,
} from "../src/pluginCommands";
import {
  bindPluginSelection,
  parsePluginCatalog,
  parsePluginInspection,
  parsePluginRegistryCommandResult,
  parsePluginSessionConfigurationEvent,
  parseTaskPluginCatalog,
  pluginDisplayText,
  pluginSelectionIssues,
} from "../src/plugins";
import { deriveRunView } from "../src/runView";
import type {
  Graph,
  PluginCatalog,
  PluginCatalogEntry,
  PluginInspection,
  PluginLimits,
  TaskPluginCatalogView,
  WsEvent,
} from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const pluginId = "123e4567-e89b-42d3-a456-426614174000";
const otherPluginId = "123e4567-e89b-42d3-a456-426614174001";
const commandId = "123e4567-e89b-42d3-a456-426614174010";
const inspectionId = "123e4567-e89b-42d3-a456-426614174020";
const revisionId = `plugrev_${"b".repeat(64)}`;
const extensionId = `ext_${"1".repeat(64)}`;
const capturedAt = 1_787_300_000_000;
const catalogDigest = "a".repeat(64);
const owner = { type: "plugin" as const, pluginId, revisionId };

const limits: PluginLimits = {
  maxRegistryPlugins: 128,
  maxSelectedPlugins: 32,
  maxFiles: 256,
  maxDirectories: 128,
  maxDepth: 12,
  maxFileBytes: 262_144,
  maxBundleBytes: 4_194_304,
  maxManifestBytes: 65_536,
  maxDiagnostics: 256,
  maxComponents: 256,
  maxHooks: 128,
  maxTrustBindingsPerCommand: 128,
  inspectionTtlMs: 300_000,
};

const capabilities = {
  inspection: "local_directory_only" as const,
  componentValidation: "install_time_extension_mcp" as const,
  componentIntegrity: "task_admission_digest_reverified" as const,
  taskSelection: "frozen_at_task_admission" as const,
  componentMaterialization: "extensions_mcp_agent_profiles" as const,
  hookExecution: "trusted_task_frozen_v1" as const,
  agentProfileExecution: "graph_mounted_model_review_v1" as const,
  remoteInspection: false as const,
};

const taskCapabilities = {
  extensionMaterialization: "frozen_catalog" as const,
  mcpMaterialization: "frozen_catalog" as const,
  hookExecution: "trusted_portable_v1" as const,
  hookCoverage: "per_activation_path" as const,
  hookCrashRecovery: "no_replay_after_dispatch" as const,
  automationHookExecution: "disabled_for_unattended" as const,
  agentProfileExecution: "graph_mounted_model_review_v1" as const,
  hotReload: false as const,
};

const sourcePluginDigest = "f".repeat(64);
const hookPlanDigest = "0".repeat(64);
const coveragePaths = [
  "provider_session", "provider_prompt", "provider_stop", "host_fs_read", "host_fs_write", "host_terminal_create",
  "host_terminal_output", "host_terminal_wait", "host_terminal_kill", "host_terminal_release", "provider_permission_request",
  "host_permission_request", "managed_mcp", "provider_native_tool", "host_compaction", "host_subagent",
] as const;
const hookCoverage = coveragePaths.map((path) => ({
  path,
  coverage: path === "managed_mcp" || path === "provider_native_tool" ? "observed_only" as const : "host_exact" as const,
  controls: ["observe" as const],
  contextDelivery: path === "managed_mcp" || path === "provider_native_tool" ? "evidence_only" as const : "none" as const,
  reason: `${path} test coverage`,
}));
const hookLimits = {
  maxEntries: 128,
  maxActivationsPerTurn: 32,
  maxConcurrentRuns: 8,
  maxInputBytes: 262_144,
  maxOutputBytes: 262_144,
  maxContextBytes: 65_536,
  maxStopContinuationsPerActivation: 1 as const,
  maxListItems: 100,
};
const hookCapabilities = {
  execution: "trusted_portable_v1" as const,
  coverage: "per_activation_path" as const,
  crashRecovery: "no_replay_after_dispatch" as const,
  automation: "disabled_for_unattended" as const,
  agentProfiles: "unsupported" as const,
  hotReload: false as const,
  requiredObservationHooks: "invalid" as const,
  operatorResolution: "task_stop_only" as const,
};

function entry(overrides: Partial<PluginCatalogEntry> = {}): PluginCatalogEntry {
  const definitionSha256 = "2".repeat(64);
  return {
    pluginId,
    revisionId,
    bundleSha256: "3".repeat(64),
    format: "codex",
    scope: "user",
    manifest: {
      name: "Audit kit <safe text>",
      version: "1.0.0",
      description: "Immutable review helpers; nothing executes merely because it is installed.",
    },
    files: [{ path: "skills/review/SKILL.md", sha256: "4".repeat(64), bytes: 120, executable: false, mediaType: "text/markdown" }],
    components: [{
      componentId: extensionId,
      kind: "skill",
      displayPath: "skills/review/SKILL.md",
      definitionSha256,
      bytes: 120,
      support: "validated",
      owner,
      diagnostics: [],
    }],
    hookDefinitions: [],
    hookDigest: "5".repeat(64),
    materialization: {
      protocol: "spaghedag.plugin-materialization",
      version: 1,
      parserVersion: "spaghedag.plugin-components/1",
      extensionDefinitions: [{
        componentId: extensionId,
        definitionSha256,
        owner,
        entry: {
          id: extensionId,
          kind: "skill",
          name: "review",
          aliases: [],
          scope: "user",
          sourceFormat: "spaghedag-skill-v1",
          sourceId: `plugin:${pluginId}:review`,
          displayPath: "skills/review/SKILL.md",
          appliesTo: ".",
          description: "Review the selected code.",
          enabled: true,
          valid: true,
          trust: "trusted",
          support: "fully-supported",
          userInvocable: true,
          modelInvocable: true,
          argumentDialect: "spaghedag-v1",
          metadata: {},
          extensions: {},
          entrySha256: definitionSha256,
          bodySha256: "6".repeat(64),
          bundleSha256: "3".repeat(64),
          entryBytes: 120,
          bodyBytes: 80,
          resources: [],
          warnings: [],
          owner,
        },
      }],
      mcpDefinitions: [],
      agentProfileComponentIds: [],
      componentDigest: "7".repeat(64),
      materializationDigest: "8".repeat(64),
    },
    createdByCommandId: commandId,
    createdAt: capturedAt,
    enabled: true,
    hookTrust: { state: "not_applicable", trustedHookIds: [], bindings: [] },
    installedAt: capturedAt,
    updatedAt: capturedAt + 1,
    ...overrides,
  };
}

function catalog(overrides: Partial<PluginCatalog> = {}): PluginCatalog {
  const installed = entry();
  return {
    protocol: "spaghedag.plugins",
    version: 1,
    frozen: false,
    projectId: "project/one",
    revision: 5,
    capturedAt,
    digest: catalogDigest,
    entries: [installed],
    enabledPluginIds: [installed.pluginId],
    warnings: [{
      code: "plugin_future_task_eligibility",
      severity: "warning",
      message: "Enablement affects future task eligibility; supported components freeze at task start, with no hot reload.",
    }],
    capabilities,
    limits,
    ...overrides,
  };
}

function inspection(): PluginInspection {
  const installed = entry();
  return {
    protocol: "spaghedag.plugin-inspection",
    version: 1,
    inspectionId,
    status: "ready",
    source: { type: "local_directory", displayPath: "user:audit-kit" },
    scope: "user",
    createdAt: capturedAt,
    expiresAt: capturedAt + 300_000,
    valid: true,
    bundleSha256: installed.bundleSha256,
    format: installed.format,
    manifest: installed.manifest,
    files: installed.files,
    components: installed.components.map(({ owner: _owner, ...component }) => component),
    hookDefinitions: [],
    hookDigest: installed.hookDigest,
    diagnostics: [],
    validation: { bundle: "descriptor_captured", manifest: "validated", hooks: "validated", extensions: "deferred", mcp: "deferred", agentProfiles: "deferred" },
    capabilities,
    limits,
  };
}

function frozenTaskCatalog(): TaskPluginCatalogView {
  return {
    protocol: "spaghedag.task-plugins",
    version: 1,
    frozen: true,
    coverage: "selected_only",
    taskId: "task/one",
    projectId: "project/one",
    capturedAt,
    sourceCatalogRevision: 5,
    sourceCatalogDigest: catalogDigest,
    sourcePluginDigest,
    digest: "9".repeat(64),
    selectionMode: "explicit",
    selectedPluginIds: [pluginId],
    revisions: [{
      pluginId,
      revisionId,
      bundleSha256: "3".repeat(64),
      format: "codex",
      scope: "user",
      enabledAtCapture: true,
      componentDigest: "7".repeat(64),
      hookDigest: "5".repeat(64),
      trustDigest: "c".repeat(64),
      materializationDigest: "8".repeat(64),
      trustedHookIds: [],
      components: [{ componentId: extensionId, kind: "skill", definitionSha256: "2".repeat(64), status: "materialized", extensionId }],
    }],
    materializedExtensionIds: [extensionId],
    materializedMcpServerIds: [],
    hooks: {
      protocol: "spaghedag.task-hooks",
      version: 1,
      frozen: true,
      taskId: "task/one",
      sourcePluginDigest,
      hookPlanDigest,
      reducerVersion: "spaghedag.hook-reducer/1",
      entries: [],
      coverage: hookCoverage,
      limits: hookLimits,
      capabilities: hookCapabilities,
    },
    warnings: [],
    capabilities: taskCapabilities,
  };
}

function sessionEvent(): Extract<WsEvent, { type: "plugin-session-configuration" }> {
  return {
    type: "plugin-session-configuration",
    phase: "activated",
    taskId: "task/one",
    pluginDigest: "9".repeat(64),
    sourcePluginDigest,
    hookPlanDigest,
    sourceCatalogDigest: catalogDigest,
    extensionCatalogDigest: "d".repeat(64),
    mcpCatalogDigest: "e".repeat(64),
    selectionMode: "explicit",
    selectedPluginIds: [pluginId],
    revisions: [{
      pluginId,
      revisionId,
      bundleSha256: "3".repeat(64),
      componentDigest: "7".repeat(64),
      hookDigest: "5".repeat(64),
      trustDigest: "c".repeat(64),
      materializationDigest: "8".repeat(64),
    }],
    materializedExtensionIds: [extensionId],
    materializedMcpServerIds: [],
    plannedHookIds: [],
    skippedComponents: [],
    capabilities: taskCapabilities,
    reason: "Frozen plugin configuration activated; <script>alert(1)</script> remained text.",
    ts: capturedAt,
  };
}

test("plugin registry parser preserves install-time normalization and admission-time integrity truth", () => {
  const parsed = parsePluginCatalog(catalog(), "project/one");
  assert.equal(parsed.capabilities.componentValidation, "install_time_extension_mcp");
  assert.equal(parsed.capabilities.componentIntegrity, "task_admission_digest_reverified");
  assert.equal(parsed.entries[0]?.materialization.extensionDefinitions[0]?.entry.owner?.pluginId, pluginId);
  assert.equal(parsed.limits.maxSelectedPlugins, 32);
  assert.throws(() => parsePluginCatalog({
    ...catalog(),
    capabilities: { ...capabilities, componentValidation: "task_admission_extension_mcp" },
  }, "project/one"), /capability truth/i);
  assert.throws(() => parsePluginCatalog({
    ...catalog(),
    capabilities: { ...capabilities, componentIntegrity: "trusted_forever" },
  }, "project/one"), /capability truth/i);
  assert.throws(() => parsePluginCatalog({ ...catalog(), liveHealth: { active: true } }, "project/one"), /unsupported field liveHealth/i);
  const corrupt = entry();
  corrupt.materialization.extensionDefinitions[0] = {
    ...corrupt.materialization.extensionDefinitions[0]!,
    definitionSha256: "f".repeat(64),
  };
  assert.throws(() => parsePluginCatalog(catalog({ entries: [corrupt] }), "project/one"), /definition identity/i);
});

test("inspection, frozen task, and session parsers fail closed on ownership and aggregate contradictions", () => {
  assert.equal(parsePluginInspection(inspection(), inspectionId).validation.extensions, "deferred");
  assert.throws(() => parsePluginInspection({
    ...inspection(),
    components: [{ ...inspection().components[0], owner }],
  }), /must not claim installed ownership/i);

  const frozen = frozenTaskCatalog();
  const parsed = parseTaskPluginCatalog(frozen, "task/one");
  assert.equal(parsed.frozen, true);
  assert.deepEqual(parsed.materializedExtensionIds, [extensionId]);
  assert.equal(parseTaskPluginCatalog({
    ...frozen,
    capabilities: { ...taskCapabilities, hookExecution: "unsupported" },
  }, "task/one").capabilities.hookExecution, "unsupported");
  assert.throws(() => parseTaskPluginCatalog({ ...frozen, materializedExtensionIds: [] }, "task/one"), /do not exactly match/i);
  assert.throws(() => parseTaskPluginCatalog({ ...frozen, taskId: "task/two" }, "task/one"), /selected task/i);
  assert.throws(() => parsePluginSessionConfigurationEvent({ ...sessionEvent(), revisions: [] }), /do not match selected/i);
  assert.throws(() => parsePluginSessionConfigurationEvent({ ...sessionEvent(), reason: "line\nbreak" }), /safe text bounds/i);
  assert.equal(pluginDisplayText("line\nbreak\u0000tail"), "line�break�tail");
});

test("plugin selections and command journal records retain stable IDs, digest binding, and exact replay identity", () => {
  const live = catalog();
  const selection = bindPluginSelection(live, "explicit", [pluginId]);
  assert.deepEqual(selection, { mode: "explicit", pluginIds: [pluginId], expectedCatalogDigest: catalogDigest });
  assert.deepEqual(pluginSelectionIssues(live, selection), []);
  assert.match(pluginSelectionIssues(live, { mode: "explicit", pluginIds: [otherPluginId], expectedCatalogDigest: catalogDigest })[0] ?? "", /no longer in this catalog/i);

  const envelope = createPluginRegistryCommandEnvelope({
    commandId,
    expectedRevision: 5,
    actor: "operator:web:test",
    intent: { type: "plugin.set-enabled", pluginId, enabled: false },
  });
  const locked = parsePluginCommandOutboxRecord({
    commandId,
    envelope,
    state: "uncertain",
    createdAt: capturedAt,
    updatedAt: capturedAt + 1,
    lastError: "Connection ended after dispatch.",
  });
  assert.equal(locked.envelope.commandId, commandId);
  assert.equal(locked.envelope.expectedRevision, 5);
  assert.throws(() => parsePluginCommandOutboxRecord({ ...locked, commandId: otherPluginId }), /identity/i);
  assert.throws(() => parsePluginCommandOutboxRecord({ ...locked, envelope: { ...envelope, actor: " operator:web:test " } }), /canonical dispatch form/i);

  const applied = parsePluginRegistryCommandResult({
    protocol: "spaghedag.plugin-command-results",
    version: 1,
    commandId,
    intentType: "plugin.set-enabled",
    status: "applied",
    replayed: true,
    revisionBefore: 5,
    revisionAfter: 6,
    result: { entry: entry({ enabled: false }) },
  }, commandId, "plugin.set-enabled");
  assert.equal(applied.replayed, true);
  assert.throws(() => parsePluginRegistryCommandResult({ ...applied, commandId: otherPluginId }, commandId), /does not match/i);
});

test("plugin APIs use plural inspections and exact encoded live, revision, and task routes", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const live = catalog();
  const inspected = inspection();
  const detail = {
    protocol: "spaghedag.plugin" as const,
    version: 1 as const,
    catalogDigest,
    installed: true,
    entry: entry(),
    revisions: [{ revisionId, bundleSha256: "3".repeat(64), format: "codex" as const, createdAt: capturedAt, current: true }],
  };
  const installedEntry = entry();
  const { enabled: _enabled, hookTrust, installedAt: _installedAt, updatedAt: _updatedAt, ...revisionRecord } = installedEntry;
  const revision = { protocol: "spaghedag.plugin-revision" as const, version: 1 as const, catalogDigest, installed: true, current: true, revision: revisionRecord, hookTrust };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const body = url.includes("/api/runs/") ? frozenTaskCatalog()
      : url.includes("/revisions/") ? revision
        : url.includes("/api/plugins/inspections/") ? inspected
          : url === "/api/plugins/inspections" ? inspected
            : url.startsWith(`/api/plugins/${pluginId}`) ? detail
              : live;
    return new Response(JSON.stringify(body), { status: url === "/api/plugins/inspections" ? 201 : 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    assert.equal((await getPluginCatalog("project/one")).revision, 5);
    assert.equal((await inspectPlugin({ source: { type: "local_directory", path: "/trusted/audit-kit" }, scope: "user" })).inspectionId, inspectionId);
    assert.equal((await getPluginInspection(inspectionId)).inspectionId, inspectionId);
    assert.equal((await getPluginDetail(pluginId, limits, "project/one")).entry?.pluginId, pluginId);
    assert.equal((await getPluginRevision(pluginId, revisionId, limits, "project/one")).revision.revisionId, revisionId);
    assert.equal((await getRunPlugins("task/one")).taskId, "task/one");
    assert.deepEqual(requests.map((request) => request.url), [
      "/api/plugins?projectId=project%2Fone",
      "/api/plugins/inspections",
      `/api/plugins/inspections/${inspectionId}`,
      `/api/plugins/${pluginId}?projectId=project%2Fone`,
      `/api/plugins/${pluginId}/revisions/${revisionId}?projectId=project%2Fone`,
      "/api/runs/task%2Fone/plugins",
    ]);
    assert.equal(requests[1]?.method, "POST");
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { source: { type: "local_directory", path: "/trusted/audit-kit" }, scope: "user" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("plugin workbench keeps registry, authorization, materialization, admission, and session facets distinct", () => {
  const live = catalog({ warnings: [{ code: "plugin_future_task_eligibility", severity: "warning", message: "<img src=x onerror=alert(1)> Future tasks only; no hot reload." }] });
  const envelope = createPluginRegistryCommandEnvelope({ commandId, expectedRevision: 5, actor: "operator:web:test", intent: { type: "plugin.set-enabled", pluginId, enabled: false } });
  const lock = parsePluginCommandOutboxRecord({ commandId, envelope, state: "uncertain", createdAt: capturedAt, updatedAt: capturedAt });
  const html = renderToStaticMarkup(React.createElement(PluginWorkbench, {
    catalog: live,
    loading: false,
    projectId: "project/one",
    lock,
    onRefresh: () => undefined,
    onMutate: async () => false,
    onReconcile: async () => undefined,
    onStageExtension: () => undefined,
  }));
  for (const label of ["Installed", "Enabled", "Trusted", "Materialized", "Admitted", "Session configured"]) assert.match(html, new RegExp(label));
  assert.match(html, /Normalize<\/b> extensions \+ MCP \+ profiles at install/);
  assert.match(html, /Admission<\/b> digest \+ set reverified/);
  assert.match(html, /Trust is not activation/);
  assert.match(html, /Plugin mutation outcome is uncertain/);
  assert.match(html, new RegExp(commandId));
  assert.match(html, new RegExp(extensionId));
  assert.match(html, /Stage skill/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /hooks? available|agent profile active|hot reload enabled/i);

  const composer = renderToStaticMarkup(React.createElement(PluginSelectionControl, {
    catalog: live,
    selection: bindPluginSelection(live, "explicit", [pluginId]),
    onChange: () => undefined,
    onOpen: () => undefined,
  }));
  assert.match(composer, /aria-label="Plugin task admission"/);
  assert.match(composer, /Exact enabled IDs/);
  assert.match(composer, /Choose immutable plugin IDs/);
  assert.match(composer, new RegExp(pluginId.slice(0, 8)));

  const frozen = renderToStaticMarkup(React.createElement(PluginWorkbench, {
    taskCatalog: frozenTaskCatalog(),
    loading: false,
    taskId: "task/one",
    sessionEvents: [sessionEvent()],
    onRefresh: () => undefined,
    onMutate: async () => false,
    onReconcile: async () => undefined,
  }));
  assert.match(frozen, /Immutable selected-only admission snapshot/);
  assert.match(frozen, /Admission is not activation/);
  assert.match(frozen, /Five truths stay separate/);
  assert.match(frozen, /Session configured/);
  assert.match(frozen, /activated/);
  assert.match(frozen, /Hot reload<\/b> no/);
});

test("plugin session evidence is chronological, escaped, semantically colored, and narrow-safe", () => {
  const graph: Graph = {
    id: "plugin-event",
    name: "Plugin event",
    nodes: [{ id: "coder", type: "model", label: "Coder", config: { provider: "codex", model: "gpt-5", runtime: "acp" }, position: { x: 0, y: 0 } }],
    edges: [],
  };
  const event = parsePluginSessionConfigurationEvent(sessionEvent());
  const view = deriveRunView(graph, [event, { type: "text", nodeId: "coder", delta: "Working" }], "running");
  assert.deepEqual(view.timeline.map((item) => item.kind), ["plugin-configuration", "message"]);
  const invalid = deriveRunView(graph, [{ ...event, capabilities: { ...event.capabilities, hotReload: true } } as unknown as WsEvent], "running");
  assert.equal(invalid.timeline[0]?.kind, "notice");
  assert.match(invalid.timeline[0]?.kind === "notice" ? invalid.timeline[0].title : "", /Invalid plugin configuration evidence/);

  const html = renderToStaticMarkup(React.createElement(PluginSessionConfigurationCard, { event }));
  assert.match(html, /Plugins · \d+ selected/);
  assert.match(html, /configuration evidence/);
  assert.match(html, /not a hook match or subprocess dispatch/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.plugin-session-card[^}]*border-left:\s*3px solid #54d4ca/);
  assert.match(css, /container:\s*plugin-workbench\s*\/\s*inline-size/);
  assert.match(css, /@container plugin-workbench \(max-width: 620px\)[\s\S]*?\.plugin-layout\s*\{\s*display:\s*block/);
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.plugin-composer-control\s*\{\s*grid-template-columns:\s*1fr auto/);
  assert.match(css, /\.plugin-workbench-header h2[^}]*font-size:\s*18px/);
  assert.match(css, /\.plugin-truth-banner p[^}]*font-size:\s*12px/);
});
