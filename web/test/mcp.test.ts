import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider } from "@xyflow/react";
import { getMcpCatalog, getMcpServer, getRunMcp } from "../src/api";
import { Inspector, NodeMcpControls } from "../src/components/Inspector";
import {
  McpSelectionControl,
  McpSessionConfigurationCard,
  McpWorkbench,
  mcpDisplayText,
} from "../src/components/McpWorkbench";
import { nodeTypes } from "../src/components/nodes";
import { toFlowNode } from "../src/graph";
import {
  bindMcpSelection,
  mcpSelectionIssues,
  parseMcpCatalog,
  parseMcpRegistryCommandResult,
  parseMcpSelection,
  parseMcpSessionConfigurationEvent,
  parseMcpServerInput,
  parseMcpServerResponse,
} from "../src/mcp";
import { createMcpRegistryCommandEnvelope, parseMcpCommandOutboxRecord } from "../src/mcpCommands";
import { deriveRunView } from "../src/runView";
import { validateRoutingGraph } from "../src/routingLanguage";
import type {
  Graph,
  McpCatalog,
  McpServerEntry,
  McpServerInput,
  WsEvent,
} from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const serverId = "123e4567-e89b-42d3-a456-426614174000";
const otherServerId = "123e4567-e89b-42d3-a456-426614174001";
const commandId = "123e4567-e89b-42d3-a456-426614174010";
const catalogDigest = "a".repeat(64);
const capturedAt = 1_787_300_000_000;

function server(overrides: Partial<McpServerEntry> = {}): McpServerEntry {
  return {
    serverId,
    name: "project-tools",
    scope: "project",
    projectId: "project/one",
    enabled: true,
    transport: {
      type: "stdio",
      command: "/usr/local/bin/project-mcp",
      args: ["--workspace", "src"],
      env: [{ name: "MCP_TOKEN", source: { kind: "environment", variable: "PROJECT_MCP_TOKEN" }, required: true }],
    },
    timeoutMs: 30_000,
    source: "configured",
    serverRevision: 4,
    configDigest: "b".repeat(64),
    readiness: {
      state: "ready",
      missingEnvironmentVariables: [],
      evidence: "static_validation",
      checkedAt: capturedAt,
    },
    createdAt: capturedAt - 1_000,
    updatedAt: capturedAt,
    ...overrides,
  };
}

function stdioInput(overrides: Partial<McpServerInput> = {}): McpServerInput {
  return {
    serverId,
    name: "project-tools",
    scope: "project",
    projectId: "project/one",
    enabled: true,
    transport: {
      type: "stdio",
      command: "/usr/local/bin/project-mcp",
      args: ["--workspace", "src"],
      env: [{ name: "MCP_TOKEN", source: { kind: "environment", variable: "PROJECT_MCP_TOKEN" }, required: true }],
    },
    timeoutMs: 30_000,
    ...overrides,
  };
}

function catalog(overrides: Partial<McpCatalog> = {}): McpCatalog {
  const entry = server();
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: false,
    projectId: "project/one",
    revision: 7,
    capturedAt,
    digest: catalogDigest,
    entries: [entry],
    selectedServerIds: [entry.serverId],
    conflicts: [],
    warnings: [{
      code: "mcp_timeout_advisory_only",
      message: "Per-server timeout metadata is advisory and is not enforced by ACP V1.",
      serverId: entry.serverId,
    }],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: {
      maxServers: 64,
      maxSelectedServers: 16,
      maxNameBytes: 64,
      maxArgs: 64,
      maxArgBytes: 2_048,
      maxBindings: 32,
      maxUrlBytes: 4_096,
    },
    ...overrides,
  };
}

test("MCP catalog parsing preserves static readiness and fails closed on invented capabilities", () => {
  const parsed = parseMcpCatalog(catalog(), { projectId: "project/one" });
  assert.equal(parsed.entries[0]?.transport.type, "stdio");
  assert.equal(parsed.entries[0]?.readiness.evidence, "static_validation");
  assert.equal(parsed.capabilities.liveHealthProbe, false);
  assert.equal(parsed.capabilities.oauth, "unsupported");
  assert.equal(parsed.warnings[0]?.code, "mcp_timeout_advisory_only");

  assert.throws(() => parseMcpCatalog({
    ...catalog(),
    capabilities: { ...catalog().capabilities, liveHealthProbe: true },
  }), /capability truth/i);
  assert.throws(() => parseMcpCatalog({ ...catalog(), warnings: [] }), /advisory and unenforced/i);
  assert.throws(() => parseMcpCatalog({ ...catalog(), projectId: "project/two" }, { projectId: "project/one" }), /selected project/i);
  assert.throws(() => parseMcpCatalog({ ...catalog(), health: { connected: true, tools: 24 } }), /unsupported field health/i);
});

test("server inputs accept environment references and reject plaintext credential-shaped or layout-hostile data", () => {
  const input: McpServerInput = {
    serverId,
    name: "remote-tools",
    scope: "user",
    enabled: true,
    transport: {
      type: "http",
      url: "https://mcp.example.test/",
      headers: [{ name: "Authorization", source: { kind: "environment", variable: "MCP_AUTH" }, required: true }],
    },
    timeoutMs: 10_000,
  };
  assert.deepEqual(parseMcpServerInput(input), input);
  assert.throws(() => parseMcpServerInput({
    ...input,
    transport: { ...input.transport, headers: [{ name: "Authorization", source: { kind: "environment", variable: "MCP_AUTH", value: "secret" }, required: true }] },
  }), /unsupported field value/i);
  assert.throws(() => parseMcpServerInput({ ...input, transport: { ...input.transport, url: "https://mcp.example.test/?token=secret" } }), /query parameters/i);
  assert.throws(() => parseMcpServerInput({ ...input, transport: { ...input.transport, url: "https://user:secret@mcp.example.test/" } }), /without credentials/i);
  assert.throws(() => parseMcpServerInput({
    ...input,
    transport: {
      ...input.transport,
      headers: [
        { name: "Authorization", source: { kind: "environment", variable: "MCP_AUTH" }, required: true },
        { name: "authorization", source: { kind: "environment", variable: "MCP_AUTH_2" }, required: true },
      ],
    },
  }), /duplicate name/i);
  assert.throws(() => parseMcpServerInput(stdioInput({ name: "project\ntools" })), /safe text bounds|server name/i);
  assert.throws(() => parseMcpServerInput({
    ...stdioInput(),
    transport: { type: "stdio", command: "/usr/bin/mcp", args: ["--api-key=plaintext"], env: [] },
  }), /appears to carry a credential/i);
  assert.throws(() => parseMcpServerInput(stdioInput({ name: "spaghedag-browser" })), /reserved/i);
});

test("task MCP selections freeze a digest and explicit stable IDs", () => {
  const current = catalog();
  assert.deepEqual(bindMcpSelection(current, "explicit", [serverId]), {
    mode: "explicit",
    serverIds: [serverId],
    expectedCatalogDigest: catalogDigest,
  });
  assert.deepEqual(parseMcpSelection({ mode: "none" }), { mode: "none" });
  assert.deepEqual(bindMcpSelection(current, "none"), { mode: "none" });
  assert.deepEqual(mcpSelectionIssues(undefined, { mode: "none" }), []);
  assert.match(mcpSelectionIssues(undefined, { mode: "enabled" })[0] ?? "", /Choose None/i);
  assert.throws(() => parseMcpSelection({ mode: "enabled" }), /require the expected catalog digest/i);
  assert.throws(() => parseMcpSelection({ mode: "explicit", serverIds: [], expectedCatalogDigest: catalogDigest }), /cannot be empty/i);
  assert.throws(() => parseMcpSelection({ mode: "none", serverIds: [serverId] }), /only explicit/i);
  assert.match(mcpSelectionIssues(current, { mode: "enabled", expectedCatalogDigest: "c".repeat(64) })[0] ?? "", /bind.*current catalog digest/i);
  assert.match(mcpSelectionIssues(current, { mode: "explicit", serverIds: [otherServerId], expectedCatalogDigest: catalogDigest })[0] ?? "", /no longer in this catalog/i);

  const pluginCandidate: McpServerInput = {
    serverId: otherServerId,
    name: "plugin-auditor",
    scope: "user",
    enabled: true,
    transport: { type: "stdio", command: "/usr/bin/plugin-auditor", args: [], env: [] },
    timeoutMs: 10_000,
  };
  assert.deepEqual(mcpSelectionIssues(
    current,
    { mode: "explicit", serverIds: [otherServerId], expectedCatalogDigest: catalogDigest },
    [{ server: pluginCandidate, owner: { type: "plugin", pluginId: serverId, revisionId: `plugrev_${"d".repeat(64)}` } }],
  ), []);
});

test("registry command envelopes and receipts preserve exact command identity and CAS revisions", () => {
  const envelope = createMcpRegistryCommandEnvelope({
    commandId,
    expectedRevision: 7,
    actor: "operator:web:test",
    intent: { type: "mcp.put", server: stdioInput() },
  });
  assert.equal(envelope.protocol, "spaghedag.mcp-commands");
  assert.equal(envelope.commandId, commandId);
  assert.equal(envelope.expectedRevision, 7);
  assert.equal(envelope.intent.type, "mcp.put");
  assert.throws(() => createMcpRegistryCommandEnvelope({ ...envelope, actor: "operator\nspoof" }), /actor/i);
  const outbox = parseMcpCommandOutboxRecord({
    commandId,
    envelope,
    state: "uncertain",
    createdAt: capturedAt,
    updatedAt: capturedAt + 1,
    lastError: "Connection ended before a receipt arrived.",
  });
  assert.deepEqual(outbox.envelope, envelope);
  assert.equal(outbox.state, "uncertain");
  assert.throws(() => parseMcpCommandOutboxRecord({ ...outbox, commandId: otherServerId }), /identity/i);
  assert.throws(() => parseMcpCommandOutboxRecord({ ...outbox, envelope: { ...envelope, expectedRevision: "7" } }), /revision/i);
  assert.throws(() => parseMcpCommandOutboxRecord({ ...outbox, envelope: { ...envelope, actor: " operator:web:test " } }), /canonical dispatch form/i);

  const applied = parseMcpRegistryCommandResult({
    protocol: "spaghedag.mcp-command-results",
    version: 1,
    commandId,
    intentType: "mcp.put",
    status: "applied",
    replayed: false,
    revisionBefore: 7,
    revisionAfter: 8,
    result: { server: server() },
  }, commandId, "mcp.put");
  assert.equal(applied.status, "applied");
  assert.equal(applied.result?.server?.serverId, serverId);
  assert.throws(() => parseMcpRegistryCommandResult({ ...applied, commandId: otherServerId }, commandId), /does not match/i);
  assert.throws(() => parseMcpRegistryCommandResult({ ...applied, revisionAfter: 7 }), /invalid revision/i);

  const rejected = parseMcpRegistryCommandResult({
    protocol: "spaghedag.mcp-command-results",
    version: 1,
    commandId,
    intentType: "mcp.delete",
    status: "rejected",
    replayed: true,
    revisionBefore: 8,
    revisionAfter: 8,
    error: { code: "mcp_revision_conflict", message: "Refresh the exact registry revision." },
  }, commandId, "mcp.delete");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.error?.code, "mcp_revision_conflict");
});

test("MCP APIs encode project, server, and task identities and validate every resource", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.includes("/api/mcp/") && !url.includes("/api/runs/")) {
      return new Response(JSON.stringify({ protocol: "spaghedag.mcp-server", version: 1, catalogDigest, server: server() }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/api/runs/")) {
      return new Response(JSON.stringify(catalog({ frozen: true, taskId: "task/one" })), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(catalog()), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    assert.equal((await getMcpCatalog("project/one")).revision, 7);
    assert.equal((await getMcpServer(serverId, "project/one")).serverId, serverId);
    assert.equal((await getRunMcp("task/one")).taskId, "task/one");
    assert.deepEqual(requested, [
      "/api/mcp?projectId=project%2Fone",
      `/api/mcp/${serverId}?projectId=project%2Fone`,
      "/api/runs/task%2Fone/mcp",
    ]);
    assert.throws(() => parseMcpServerResponse({ protocol: "spaghedag.mcp-server", version: 1, catalogDigest, server: server() }, otherServerId), /requested ID/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("workbench and composer expose configuration truth, digest binding, and an exact uncertain-command lock", () => {
  const hostile = catalog({ warnings: [{
    code: "mcp_timeout_advisory_only",
    message: "<img src=x onerror=alert(1)> timeout is advisory only.",
    serverId,
  }] });
  const lock = {
    commandId,
    envelope: createMcpRegistryCommandEnvelope({
      commandId,
      expectedRevision: 7,
      actor: "operator:web:test",
      intent: { type: "mcp.set-enabled", serverId, enabled: false },
    }),
    state: "uncertain" as const,
    createdAt: capturedAt,
    updatedAt: capturedAt,
  };
  const html = renderToStaticMarkup(React.createElement(McpWorkbench, {
    catalog: hostile,
    loading: false,
    projectId: "project/one",
    lock,
    onRefresh: () => undefined,
    onMutate: async () => false,
    onReconcile: async () => undefined,
  }));
  assert.match(html, /Configuration evidence, not live health/);
  assert.match(html, /environment references only/);
  assert.match(html, /OAuth<\/b> unsupported/);
  assert.match(html, /Health probe<\/b> unavailable/);
  assert.match(html, /provider-managed · unverified/);
  assert.match(html, /Advisory timeout/);
  assert.match(html, /unenforced/);
  assert.match(html, /MCP mutation outcome is uncertain/);
  assert.match(html, new RegExp(commandId));
  assert.match(html, /Check receipt/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /type="password"/);
  assert.doesNotMatch(html, /tools available|live connection/i);
  assert.match(html, /<button[^>]*disabled=""[^>]*>\+ Add server<\/button>/);
  assert.match(html, />Edit<\/button>/);
  assert.match(html, />Disable<\/button>/);
  assert.match(html, />Delete…<\/button>/);

  const composer = renderToStaticMarkup(React.createElement(McpSelectionControl, {
    catalog: hostile,
    selection: bindMcpSelection(hostile, "explicit", [serverId]),
    onChange: () => undefined,
    onOpen: () => undefined,
  }));
  assert.match(composer, /MCP for this task/);
  assert.match(composer, /All enabled/);
  assert.match(composer, /Exact stable IDs/);
  assert.match(composer, /Choose exact servers/);
  assert.match(composer, new RegExp(catalogDigest.slice(0, 10)));

  const noCatalog = renderToStaticMarkup(React.createElement(McpSelectionControl, {
    selection: { mode: "none" },
    onChange: () => undefined,
    onOpen: () => undefined,
  }));
  assert.match(noCatalog, /MCP disabled for this task/);
  assert.match(noCatalog, /No MCP server configuration will be captured/);
  assert.match(noCatalog, /All enabled · catalog required/);

  const frozen = renderToStaticMarkup(React.createElement(McpWorkbench, {
    catalog: catalog({
      frozen: true,
      taskId: "task/one",
      entries: [server(), server({ serverId: otherServerId, name: "captured-only" })],
      selectedServerIds: [serverId],
    }),
    loading: false,
    taskId: "task/one",
    onRefresh: () => undefined,
    onMutate: async () => false,
    onReconcile: async () => undefined,
  }));
  assert.match(frozen, /selected for this task/);
  assert.match(frozen, /captured · not selected/);
  assert.match(frozen, /Selected in the immutable task set/);
});

test("node controls expose inherit, none, and exact-subset narrowing without implying expansion", () => {
  const markup = renderToStaticMarkup(React.createElement(NodeMcpControls, {
    nodeId: "coder",
    value: { mode: "explicit", serverIds: [serverId] },
    onChange: () => undefined,
  }));
  assert.match(markup, /inherit task-frozen set/);
  assert.match(markup, /no MCP servers on this node/);
  assert.match(markup, /exact subset of task set/);
  assert.match(markup, /It cannot add a server that was not admitted at task start/);
  assert.match(markup, new RegExp(serverId));

  const graph: Graph = {
    id: "mcp-node-validation",
    name: "MCP node validation",
    nodes: [{
      id: "coder",
      type: "model",
      label: "Coder",
      config: { provider: "codex", model: "gpt-5", runtime: "acp", mcpServers: { mode: "explicit", serverIds: [] } },
      position: { x: 0, y: 0 },
    }],
    edges: [],
  };
  assert.ok(validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "mcp-selection-empty" || diagnostic.code === "mcp-selection"));

  const mapNode = {
    id: "mapper",
    type: "model-map" as const,
    label: "Parallel mapper",
    config: { modelMap: { stage: "propose" as const, maxCandidates: 4, maxParallel: 2, failurePolicy: "allow-partial" as const }, mcpServers: { mode: "explicit" as const, serverIds: [serverId] } },
    position: { x: 0, y: 0 },
  };
  const inspector = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(mapNode),
    edge: null,
    graphNodes: [mapNode],
    providers: [],
    onUpdateNode: () => undefined,
    onUpdateConfig: () => undefined,
    onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined,
    onDeleteNode: () => undefined,
  }));
  assert.match(inspector, /MCP servers/);
  assert.match(inspector, /exact subset of task set/);
  const canvas = renderToStaticMarkup(React.createElement(ReactFlowProvider, null,
    React.createElement(nodeTypes["model-map"], { id: mapNode.id, type: mapNode.type, data: { node: mapNode }, selected: false } as never)));
  assert.match(canvas, /badge badge-mcp/);
  assert.match(canvas, /Exact subset of the task-frozen MCP set/);
  assert.match(canvas, /⌬ 1/);
});

test("durable MCP session evidence stays chronological, configuration-only, escaped, and visually semantic", () => {
  const graph: Graph = {
    id: "mcp-event",
    name: "MCP event",
    nodes: [{ id: "coder", type: "model", label: "Coder", config: { provider: "codex", model: "gpt-5", runtime: "acp" }, position: { x: 0, y: 0 } }],
    edges: [],
  };
  const event: Extract<WsEvent, { type: "mcp-session-configuration" }> = {
    type: "mcp-session-configuration",
    phase: "adapter-accepted",
    nodeId: "coder",
    provider: "codex",
    sessionKey: "session:one",
    catalogDigest,
    configurationDigest: "d".repeat(64),
    serverIds: [serverId],
    servers: [{ serverId, name: "project-tools", transport: "stdio" }],
    credentialState: "available",
    missingEnvironmentVariables: [],
    adapterSupport: { stdio: true, http: false, sse: false },
    healthClaim: "configuration-only",
    resumed: false,
    reason: "Adapter accepted configuration.",
    ts: capturedAt,
  };
  const view = deriveRunView(graph, [event, { type: "text", nodeId: "coder", delta: "Working" }], "running");
  assert.deepEqual(view.timeline.map((item) => item.kind), ["mcp-configuration", "message"]);
  const evidence = view.timeline[0];
  assert.equal(evidence?.kind, "mcp-configuration");
  if (evidence?.kind === "mcp-configuration") assert.equal(evidence.event.configurationDigest, "d".repeat(64));

  const html = renderToStaticMarkup(React.createElement(McpSessionConfigurationCard, { event, nodeLabel: "Coder" }));
  assert.match(html, /MCP · 1 server/);
  assert.match(html, /Coder · codex · adapter accepted/);
  assert.match(html, /configuration only/);
  assert.match(html, /catalog aaaaaaaaaa/);
  assert.match(html, /configuration dddddddddd/);
  assert.match(html, /Adapter accepted configuration./);
  assert.doesNotMatch(html, /<script>/);
  const hostileHtml = renderToStaticMarkup(React.createElement(McpSessionConfigurationCard, {
    event: { ...event, reason: "Adapter accepted configuration.\n<script>alert(1)</script>" },
    nodeLabel: "Coder",
  }));
  assert.match(hostileHtml, /Adapter accepted configuration.�&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(hostileHtml, /<script>/);
  assert.equal(mcpDisplayText("line\nbreak\u0000"), "line�break�");
  assert.throws(() => parseMcpSessionConfigurationEvent({ ...event, healthClaim: "connected" }), /live health/i);
  assert.throws(() => parseMcpSessionConfigurationEvent({ ...event, reason: "line\nbreak" }), /safe text bounds/i);
  const withBrowser = parseMcpSessionConfigurationEvent({
    ...event,
    serverIds: [...event.serverIds, "builtin:playwright"],
    servers: [...event.servers, { serverId: "builtin:playwright", name: "spaghedag-browser", transport: "stdio" }],
  });
  assert.equal(withBrowser.servers.at(-1)?.serverId, "builtin:playwright");
  const unsupportedKimi = parseMcpSessionConfigurationEvent({
    ...event,
    phase: "failed",
    provider: "kimi",
    adapterSupport: { stdio: false, http: false, sse: false },
    reason: "Kimi ACP v2 client-supplied MCP is unavailable.",
  });
  assert.equal(unsupportedKimi.adapterSupport.stdio, false);
  const unsupportedHtml = renderToStaticMarkup(React.createElement(McpSessionConfigurationCard, {
    event: unsupportedKimi,
    nodeLabel: "Kimi worker",
  }));
  assert.match(unsupportedHtml, /adapter: stdio no · HTTP no · SSE no/);
  const invalidView = deriveRunView(graph, [{ ...event, healthClaim: "connected" } as unknown as WsEvent], "running");
  assert.equal(invalidView.timeline[0]?.kind, "notice");
  assert.match(invalidView.timeline[0]?.kind === "notice" ? invalidView.timeline[0].title : "", /Invalid MCP configuration evidence/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.mcp-session-card[\s\S]*?border-left:\s*3px solid var\(--cyan\)/);
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.mcp-layout\s*\{\s*display:\s*block/);
  assert.match(css, /container:\s*mcp-workbench\s*\/\s*inline-size/);
  assert.match(css, /@container mcp-workbench \(max-width: 620px\)[\s\S]*?\.mcp-layout\s*\{\s*display:\s*block/);
  assert.match(css, /\.mcp-workbench-header h2[^}]*font-size:\s*17px/);
  assert.match(css, /\.mcp-truth-banner p[^}]*font-size:\s*11px/);
});
