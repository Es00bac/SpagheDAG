import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ambientServerInputWeb } from "../src/ambientMcp";
import { ComposerMcpNudge, McpBootstrapNotice } from "../src/components/TaskOutcomeCards";
import {
  mcpBindingStale,
  mcpSelectionIssues,
  parseMcpServerInput,
  rebindMcpSelection,
} from "../src/mcp";
import { rebindStagedExtensions, stagedExtensionIssues, stagedSnapshotsStale, type StagedExtension } from "../src/extensions";
import type { AmbientMcpCandidate, McpCatalog, McpSelection } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function ambientCandidate(overrides: Partial<AmbientMcpCandidate> = {}): AmbientMcpCandidate {
  return {
    name: "blender",
    transport: "stdio",
    command: "/usr/local/bin/uvx",
    args: ["blender-mcp"],
    argsPreview: "blender-mcp",
    envReferences: [
      { name: "BLENDER_PORT", valuePreview: "8015", secretShaped: false },
      { name: "API_TOKEN", valuePreview: "<env>", secretShaped: true },
    ],
    sourcePath: "/home/operator/.claude.json",
    source: "claude-user",
    alreadyRegistered: false,
    registrable: true,
    ...overrides,
  };
}

test("the nudge inline action builds the same registry command shape as manual registration", () => {
  const projectId = "project-1";
  const input = ambientServerInputWeb(ambientCandidate(), projectId);
  // The inline action's server must pass the same client-side parse the
  // manual editor's save path uses, before dispatching mcp.put.
  const parsed = parseMcpServerInput(input);
  assert.equal(parsed.name, "blender");
  assert.equal(parsed.scope, "project");
  assert.equal(parsed.projectId, projectId);
  assert.equal(parsed.transport.type, "stdio");
  if (parsed.transport.type === "stdio") {
    assert.equal(parsed.transport.command, "/usr/local/bin/uvx");
    assert.deepEqual(parsed.transport.args, ["blender-mcp"]);
    const token = parsed.transport.env.find((binding) => binding.name === "API_TOKEN");
    assert.equal(token?.source.kind, "environment");
    assert.equal(token?.source.variable, "API_TOKEN", "secrets become environment references only");
    assert.equal(token?.required, false, "placeholder bindings never block selection");
  }
  assert.equal(parsed.provenance?.kind, "harness-config");
  assert.equal(parsed.provenance?.path, "/home/operator/.claude.json");
  assert.equal(parsed.provenance?.needsCredential, true);
  assert.ok(!JSON.stringify(parsed).includes("literal"), "no ambient value ever rides the input");

  const taskBootstrap = ambientServerInputWeb(ambientCandidate({ envReferences: [] }), undefined, { taskId: "task-9" });
  const parsedBootstrap = parseMcpServerInput(taskBootstrap);
  assert.equal(parsedBootstrap.provenance?.kind, "task-bootstrap");
  assert.equal(parsedBootstrap.provenance?.taskId, "task-9");
  assert.equal(parsedBootstrap.provenance?.needsCredential, undefined);
  assert.equal(parsedBootstrap.scope, "user");
});

function catalogFixture(entries: Array<{ serverId: string; enabled: boolean }>, revision = 7): McpCatalog {
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: false,
    revision,
    capturedAt: 1,
    digest: "d".repeat(64),
    entries: entries.map((entry) => ({
      serverId: entry.serverId,
      name: entry.serverId,
      scope: "user" as const,
      enabled: entry.enabled,
      transport: { type: "stdio" as const, command: "/usr/bin/true", args: [], env: [] },
      timeoutMs: 5_000,
      source: "configured" as const,
      serverRevision: 1,
      configDigest: entry.serverId.padEnd(64, "0"),
      readiness: { state: "ready" as const, missingEnvironmentVariables: [], evidence: "static_validation" as const, checkedAt: 1 },
      createdAt: 1,
      updatedAt: 1,
    })),
    selectedServerIds: entries.filter((entry) => entry.enabled).map((entry) => entry.serverId),
    conflicts: [],
    warnings: [],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: { maxServers: 128, maxSelectedServers: 16, maxNameBytes: 64, maxArgs: 64, maxArgBytes: 4096, maxBindings: 64, maxUrlBytes: 4096 },
  };
}

test("an empty effective MCP selection never blocks on catalog digest drift", () => {
  const emptyCatalog = catalogFixture([]);
  const enabledOverEmpty: McpSelection = { mode: "enabled", expectedCatalogDigest: "old".repeat(10) };
  assert.deepEqual(
    mcpSelectionIssues(emptyCatalog, enabledOverEmpty),
    [],
    "two versions of an empty set are equivalent",
  );
  assert.equal(mcpBindingStale(emptyCatalog, enabledOverEmpty), false);

  const populated = catalogFixture([{ serverId: "a".repeat(8), enabled: true }]);
  const enabledOverServers: McpSelection = { mode: "enabled", expectedCatalogDigest: "old".repeat(10) };
  const issues = mcpSelectionIssues(populated, enabledOverServers);
  assert.ok(issues.length === 1 && /bind this selection/.test(issues[0]!), "non-empty stale selections still flag");
  assert.equal(mcpBindingStale(populated, enabledOverServers), true);

  const rebound = rebindMcpSelection(enabledOverServers, populated.digest);
  assert.deepEqual(mcpSelectionIssues(populated, rebound), [], "rebinding clears the stale issue");
  assert.deepEqual(rebound.serverIds, undefined, "rebind preserves the enabled shape without inventing ids");

  const explicit: McpSelection = { mode: "explicit", serverIds: ["a".repeat(8)], expectedCatalogDigest: "old".repeat(10) };
  const explicitRebound = rebindMcpSelection(explicit, populated.digest);
  assert.deepEqual(explicitRebound.serverIds, ["a".repeat(8)], "explicit ids survive a rebind");
  assert.deepEqual(mcpSelectionIssues(populated, explicitRebound), []);
});

test("staged skills rebind to the current catalog only when their entry still exists", () => {
  const staged: StagedExtension[] = [
    { extensionId: "known-skill", name: "Known", catalogDigest: "old".repeat(8), argsRaw: "" },
    { extensionId: "gone-skill", name: "Gone", catalogDigest: "old".repeat(8), argsRaw: "" },
  ];
  const entry = {
    id: "known-skill",
    kind: "skill",
    name: "Known",
    aliases: [],
    scope: "user",
    sourceFormat: "plugin",
    sourceId: "plugin-1",
    displayPath: "plugins/plugin-1/skills/known",
    appliesTo: "*",
    description: "",
    enabled: true,
    valid: true,
    trust: "trusted",
    support: "supported",
    userInvocable: true,
    modelInvocable: false,
    argumentDialect: "none",
    metadata: {},
    extensions: {},
    entrySha256: "0".repeat(64),
    bodySha256: "0".repeat(64),
    bundleSha256: "0".repeat(64),
    entryBytes: 1,
    bodyBytes: 1,
    bundleFiles: 1,
    capturedAt: 1,
  };
  const catalog = {
    protocol: "spaghedag.extensions",
    version: 1,
    frozen: false,
    digest: "new".repeat(8),
    entries: [entry],
    limits: { maxEntries: 256, maxDescriptionChars: 4096, maxEntryBytes: 262144, maxFilesPerBundle: 256, maxStaged: 16, maxArgumentBytes: 8192 },
    capturedAt: 1,
  } as unknown as Parameters<typeof stagedExtensionIssues>[0];
  assert.equal(stagedSnapshotsStale(catalog, staged), true);
  const rebound = rebindStagedExtensions(staged, catalog);
  assert.equal(rebound[0]?.catalogDigest, catalog.digest, "known entries rebind");
  assert.equal(rebound[1]?.catalogDigest, "old".repeat(8), "unknown entries stay untouched");
  const issues = stagedExtensionIssues(catalog, rebound);
  assert.ok(issues.some((issue) => /Gone is not present/.test(issue)), "the unknown entry stays flagged");
  assert.ok(!issues.some((issue) => /Known/.test(issue)), "the rebound entry raises no issue at all");
  assert.equal(stagedSnapshotsStale(catalog, rebindStagedExtensions([staged[0]!], catalog)), false);
});

test("the composer nudge leads with the inline add action and keeps the workbench secondary", () => {
  const markup = renderToStaticMarkup(React.createElement(ComposerMcpNudge, {
    count: 3,
    onAdd: () => undefined,
    onOpenWorkbench: () => undefined,
    onDismiss: () => undefined,
  }));
  assert.match(markup, /3 servers found in your harness configs/);
  assert.match(markup, /Add for this task/);
  assert.match(markup, /Review in MCP workbench/);
  assert.match(markup, /Dismiss MCP setup hint/);
  assert.ok(markup.indexOf("Add for this task") < markup.indexOf("Review in MCP workbench"), "the inline action is primary");
  assert.equal(renderToStaticMarkup(React.createElement(ComposerMcpNudge, {
    count: 0,
    onAdd: () => undefined,
    onOpenWorkbench: () => undefined,
    onDismiss: () => undefined,
  })), "");
});

test("the bootstrap notice offers registration only when the server did not already register", () => {
  const unregistered = renderToStaticMarkup(React.createElement(McpBootstrapNotice, {
    serverNames: ["blender", "fetch"],
    registered: false,
    onAdd: () => undefined,
  }));
  assert.match(unregistered, /This run added MCP server definitions/);
  assert.match(unregistered, /register for this project\?/);
  assert.match(unregistered, /Add for this project/);
  const registered = renderToStaticMarkup(React.createElement(McpBootstrapNotice, {
    serverNames: ["blender"],
    registered: true,
    onAdd: () => undefined,
  }));
  assert.match(registered, /were registered for this project/);
  assert.doesNotMatch(registered, /Add for this project/);
});
