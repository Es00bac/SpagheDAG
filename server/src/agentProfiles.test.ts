import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acpRuntime } from "./acp/runtime.js";
import {
  agentProfileDetailView,
  agentProfileRevisionView,
  applyAgentProfileRegistryCommand,
  bindingForNode,
  liveAgentProfileCatalog,
  parseAgentProfileRegistryCommand,
  resolveTaskAgentProfiles,
} from "./agentProfiles.js";
import {
  AgentProfileContractError,
  materializePluginAgentProfile,
  nativeProfileId,
} from "./agentProfileParser.js";
import { RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import { startAcpContinuation, startRun } from "./engine.js";
import { resolveTaskPlugins } from "./pluginRegistry.js";
import { providers } from "./providers/index.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import { providerScheduler } from "./scheduler.js";
import { installDurableStoreForTests } from "./store.js";
import type {
  AgentProfileDefinitionInput,
  AgentProfileReference,
  AgentProfileRegistryCommandEnvelope,
  ExtensionCatalog,
  FrozenTaskAgentProfileCatalog,
  Graph,
  McpCatalog,
  PluginComponentDescriptor,
  PluginFormat,
  ProjectRecord,
  ProviderInfo,
  RunRecord,
  RunRequest,
} from "./types.js";

const EMPTY_EXTENSION_LIMITS = {
  maxEntries: 256,
  maxDescriptionChars: 4_096,
  maxEntryBytes: 256 * 1024,
  maxFilesPerBundle: 256,
  maxResourceFileBytes: 1024 * 1024,
  maxBundleBytes: 4 * 1024 * 1024,
  maxCatalogBytes: 16 * 1024 * 1024,
  maxSelectedSupportBytes: 2 * 1024 * 1024,
  maxRenderedBytes: 2 * 1024 * 1024,
  maxArgumentBytes: 16 * 1024,
  maxImplicitInvocations: 2,
};

function definition(instructions: string, modelPolicy: AgentProfileDefinitionInput["modelPolicy"] = { mode: "inherit" }): AgentProfileDefinitionInput {
  return {
    name: "Reusable reviewer",
    description: "A portable reusable review role.",
    instructions,
    modelPolicy,
    requiredExtensionIds: [],
    requiredMcpServerIds: [],
  };
}

function command(
  expectedRevision: number,
  intent: AgentProfileRegistryCommandEnvelope["intent"],
  commandId: string = randomUUID(),
): AgentProfileRegistryCommandEnvelope {
  return parseAgentProfileRegistryCommand({
    protocol: "spaghedag.agent-profile-commands",
    version: 1,
    commandId,
    expectedRevision,
    actor: "operator:test",
    intent,
  });
}

function emptyExtensions(taskId: string): ExtensionCatalog {
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "catalog",
    frozen: true,
    taskId,
    capturedAt: 1,
    digest: "e".repeat(64),
    workspaceLabel: "test",
    entries: [],
    aliases: [],
    conflicts: [],
    warnings: [],
    limits: { ...EMPTY_EXTENSION_LIMITS },
  };
}

function emptyMcp(taskId: string): McpCatalog {
  return {
    protocol: "spaghedag.mcp-catalog",
    version: 1,
    frozen: true,
    taskId,
    revision: 0,
    capturedAt: 1,
    digest: "m".repeat(64),
    entries: [],
    selectedServerIds: [],
    conflicts: [],
    warnings: [],
    capabilities: {
      transports: ["stdio", "http", "sse"],
      oauth: "unsupported",
      credentialStorage: "environment_references",
      toolPolicyEnforcement: "provider_managed_unverified",
      liveHealthProbe: false,
    },
    limits: {
      maxServers: 128,
      maxSelectedServers: 16,
      maxNameBytes: 64,
      maxArgs: 64,
      maxArgBytes: 4_096,
      maxBindings: 64,
      maxUrlBytes: 4_096,
    },
  };
}

function providerInfo(provider = "kimi-api", model = "test-model"): ProviderInfo[] {
  return [{
    id: provider as ProviderInfo["id"],
    configured: true,
    models: [model],
    reasoningLevels: ["high"],
    modelProfiles: [],
  }];
}

function graphWithProfiles(id: string, mounted: Array<{ nodeId: string; ref: AgentProfileReference }>): Graph {
  return {
    id,
    name: "Profile admission graph",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      ...mounted.map(({ nodeId, ref }) => ({
        id: nodeId,
        type: "model" as const,
        label: nodeId,
        config: { provider: "kimi-api" as const, model: "test-model", runtime: "legacy" as const, agentProfile: ref },
        position: { x: 100, y: 0 },
      })),
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: mounted.flatMap(({ nodeId }, index) => [
      { id: `enter-${nodeId}`, from: "input", to: nodeId, kind: index === 0 ? "success" as const : "fail" as const },
      { id: `leave-${nodeId}`, from: nodeId, to: "output", kind: "success" as const },
    ]),
  };
}

function frozenProfiles(taskId: string, graph: Graph) {
  const live = liveAgentProfileCatalog(undefined, 10);
  return resolveTaskAgentProfiles({
    taskId,
    graph,
    selection: { expectedCatalogDigest: live.digest },
    plugins: resolveTaskPlugins({ taskId, selection: { mode: "none" }, capturedAt: 10 }).catalog,
    extensions: emptyExtensions(taskId),
    mcp: emptyMcp(taskId),
    providers: providerInfo(),
    capturedAt: 10,
  })!;
}

async function waitForTerminal(store: DurableStore, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (store.getRun(taskId)?.status !== "running") return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("agent profile runtime fixture did not settle");
}

test("native registry replays exactly, reuses A after A→B→A, and retains deleted scoped history across restart", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-agent-profile-registry-"));
  const database = path.join(directory, "state.sqlite");
  let store = new DurableStore(database);
  let restore = installDurableStoreForTests(store);
  try {
    const createId = randomUUID();
    const profileId = nativeProfileId(createId);
    const create = command(0, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: definition("Revision A instructions."),
    }, createId);
    const created = applyAgentProfileRegistryCommand(create, 100);
    assert.equal(created.status, "applied");
    const revisionA = created.result!.entry!.revision;
    assert.equal(applyAgentProfileRegistryCommand(create, 9_999).replayed, true);
    assert.throws(
      () => applyAgentProfileRegistryCommand(command(0, {
        type: "agent-profile.create",
        scope: "user",
        enabled: true,
        definition: definition("Changed command identity."),
      }, create.commandId), 101),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_command_id_conflict",
    );

    const updateB = applyAgentProfileRegistryCommand(command(1, {
      type: "agent-profile.update",
      profileId,
      expectedProfileRevisionId: revisionA.revisionId,
      definition: definition("Revision B instructions."),
    }), 200);
    assert.equal(updateB.status, "applied");
    const revisionB = updateB.result!.entry!.revision;
    assert.notEqual(revisionB.revisionId, revisionA.revisionId);

    const revert = applyAgentProfileRegistryCommand(command(2, {
      type: "agent-profile.update",
      profileId,
      expectedProfileRevisionId: revisionB.revisionId,
      definition: definition("Revision A instructions."),
    }), 300);
    assert.equal(revert.status, "applied");
    assert.equal(revert.result!.entry!.revision.revisionId, revisionA.revisionId);
    assert.equal(revert.result!.entry!.revision.createdAt, revisionA.createdAt);
    assert.equal(revert.result!.entry!.revision.createdByCommandId, revisionA.createdByCommandId);
    assert.equal(agentProfileDetailView(profileId).revisions.length, 2);

    const deleted = applyAgentProfileRegistryCommand(command(3, {
      type: "agent-profile.delete",
      profileId,
      expectedProfileRevisionId: revisionA.revisionId,
    }), 400);
    assert.equal(deleted.status, "applied");
    assert.equal(liveAgentProfileCatalog().entries.some((entry) => entry.profileId === profileId), false);
    assert.equal(agentProfileDetailView(profileId).installed, false);
    assert.equal(agentProfileRevisionView(profileId, revisionA.revisionId).current, false);

    restore();
    store.close();
    store = new DurableStore(database);
    restore = installDurableStoreForTests(store);
    const reopened = agentProfileDetailView(profileId);
    assert.equal(reopened.installed, false);
    assert.deepEqual(new Set(reopened.revisions.map((item) => item.revisionId)), new Set([revisionA.revisionId, revisionB.revisionId]));

    const project: ProjectRecord = {
      id: "profile-project-a",
      name: "Profile project",
      root: directory,
      trust: "trusted",
      trustedAt: 1,
      isolation: "shared",
      color: "#123456",
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: 1,
    };
    store.saveProject(project);
    const otherProjectRoot = path.join(directory, "other-project");
    fs.mkdirSync(otherProjectRoot);
    store.saveProject({ ...project, id: "profile-project-b", name: "Other profile project", root: otherProjectRoot });
    const projectCreate = applyAgentProfileRegistryCommand(command(4, {
      type: "agent-profile.create",
      scope: "project",
      projectId: project.id,
      enabled: true,
      definition: definition("Project-only profile."),
    }), 500);
    const projectEntry = projectCreate.result!.entry!;
    assert.equal(liveAgentProfileCatalog().entries.some((entry) => entry.profileId === projectEntry.profileId), false);
    assert.equal(liveAgentProfileCatalog(project.id).entries.some((entry) => entry.profileId === projectEntry.profileId), true);
    assert.throws(
      () => agentProfileDetailView(projectEntry.profileId, "profile-project-b"),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_not_found",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("plugin profile adapters normalize portable fields and fail closed on authority-bearing vendor fields", () => {
  const pluginId = randomUUID();
  const materialize = (format: PluginFormat, displayPath: string, text: string, createdAt = 1) => {
    const bytes = Buffer.from(text, "utf8");
    const descriptor: PluginComponentDescriptor = {
      componentId: `agent_${sha256(`${format}:${displayPath}`)}`,
      kind: "agent-profile",
      displayPath,
      definitionSha256: sha256(bytes),
      bytes: bytes.byteLength,
      support: "validated",
      diagnostics: [],
    };
    return materializePluginAgentProfile({
      pluginId,
      pluginRevisionId: `plugrev_${"1".repeat(64)}`,
      format,
      descriptor,
      bytes,
      createdAt,
    });
  };

  const claude = materialize("claude", "agents/reviewer.md", [
    "---", "name: Reviewer", "description: Reviews changes", "model: sonnet", "color: violet", "---",
    "Review the delegated change.",
  ].join("\n"));
  assert.deepEqual(claude.definition.modelPolicy, { mode: "exact", provider: "claude", model: "sonnet" });
  assert.equal(claude.availability, "available");
  assert.ok(claude.diagnostics.some((item) => item.field === "color" && item.severity === "warning"));

  const codex = materialize("codex", "agents/coder.toml", [
    'name = "Coder"', 'description = "Codes"', 'model = "gpt-5.6-sol"', 'effort = "high"',
    'instructions = "Implement only the delegated change."',
  ].join("\n"));
  assert.deepEqual(codex.definition.modelPolicy, { mode: "exact", provider: "codex", model: "gpt-5.6-sol", effort: "high" });
  assert.equal(codex.availability, "available");

  const kimi = materialize("kimi", "agents/helper.md", "---\nname: Helper\ndescription: Helps\nmodel: kimi-k2\n---\nHelp.\n");
  assert.equal(kimi.availability, "unavailable");
  assert.ok(kimi.untranslatedFields.includes("model"));

  const zcodeUnqualified = materialize("zcode", "agents/z.md", "---\nname: Z\ndescription: Z\nmodel: glm-5\n---\nInspect.\n");
  assert.equal(zcodeUnqualified.availability, "unavailable");
  const zcodeQualified = materialize("zcode", "agents/z.md", "---\nname: Z\ndescription: Z\nmodel: glm/glm-5\n---\nInspect.\n", 2);
  assert.deepEqual(zcodeQualified.definition.modelPolicy, { mode: "exact", provider: "glm", model: "glm-5" });
  assert.equal(zcodeQualified.availability, "available");

  for (const [field, value] of [
    ["permissionMode", "bypassPermissions"],
    ["permission_mode", "bypassPermissions"],
    ["allowed-tools", "Bash"],
    ["futureVendorAuthority", "enabled"],
  ] as const) {
    const authority = materialize("claude", `agents/${field}.md`, [
      "---", "name: Reviewer", "description: Review", `${field}: ${value}`, "---", "Review.",
    ].join("\n"));
    assert.equal(authority.availability, "unavailable", `${field} must not be treated as cosmetic`);
    assert.ok(authority.diagnostics.some((item) => item.code === "plugin_agent_profile_authority_unsupported"));
  }

  const invalidEffort = materialize("claude", "agents/effort.md", [
    "---", "name: Reviewer", "description: Review", "model: sonnet", "effort:", "  level: high", "---", "Review.",
  ].join("\n"));
  assert.equal(invalidEffort.availability, "unavailable");
  assert.ok(invalidEffort.untranslatedFields.includes("effort"));

  const nativeAuthority = materialize("spaghedag", "agent-profiles/native.json", JSON.stringify({
    ...definition("Imported native instructions."),
    tools: ["shell"],
  }));
  assert.equal(nativeAuthority.availability, "unavailable");
  assert.deepEqual(nativeAuthority.definition, definition("Imported native instructions."));
  assert.ok(nativeAuthority.untranslatedFields.includes("tools"));

  const nativeCosmetic = materialize("spaghedag", "agent-profiles/cosmetic.json", JSON.stringify({
    ...definition("Imported native cosmetic instructions."),
    color: "violet",
  }));
  assert.equal(nativeCosmetic.availability, "available");
  assert.ok(nativeCosmetic.diagnostics.some((item) => item.field === "color" && item.severity === "warning"));

  const changed = materialize("claude", "agents/reviewer.md", "---\nname: Reviewer\ndescription: Reviews changes\nmodel: sonnet\n---\nReview a different way.\n", 3);
  assert.equal(changed.profileId, claude.profileId, "stable ID is source identity, not semantic bytes");
  assert.notEqual(changed.revisionId, claude.revisionId);
  assert.notEqual(changed.definitionDigest, claude.definitionDigest);
});

test("admission freezes only reachable pins, retains historical native revisions, and never widens requirements", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-agent-profile-admission-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const create = applyAgentProfileRegistryCommand(command(0, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: definition("Historical A."),
    }), 1);
    const entryA = create.result!.entry!;
    const update = applyAgentProfileRegistryCommand(command(1, {
      type: "agent-profile.update",
      profileId: entryA.profileId,
      expectedProfileRevisionId: entryA.currentRevisionId,
      definition: definition("Current B."),
    }), 2);
    const entryB = update.result!.entry!;
    const refA: AgentProfileReference = {
      profileId: entryA.profileId,
      revisionId: entryA.revision.revisionId,
      definitionDigest: entryA.revision.definitionDigest,
    };
    const refB: AgentProfileReference = {
      profileId: entryB.profileId,
      revisionId: entryB.revision.revisionId,
      definitionDigest: entryB.revision.definitionDigest,
    };
    const graph = graphWithProfiles("two-retained-revisions", [
      { nodeId: "old", ref: refA },
      { nodeId: "current", ref: refB },
    ]);
    graph.nodes.push({
      id: "draft",
      type: "model",
      label: "Disconnected draft",
      config: {
        provider: "kimi-api",
        model: "test-model",
        agentProfile: {
          profileId: `agent_${"f".repeat(64)}`,
          revisionId: `apr_${"f".repeat(64)}`,
          definitionDigest: "f".repeat(64),
        },
      },
      position: { x: 50, y: 200 },
    });
    const taskId = randomUUID();
    const snapshot = frozenProfiles(taskId, graph);
    assert.equal(snapshot.profiles.length, 2);
    assert.equal(snapshot.bindings.length, 2);
    assert.deepEqual(new Set(snapshot.profiles.map((item) => item.revisionId)), new Set([refA.revisionId, refB.revisionId]));
    assert.equal(snapshot.bindings.some((item) => item.nodeId === "draft"), false);

    const unrelated = applyAgentProfileRegistryCommand(command(2, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: definition("Unrelated profile bytes."),
    }), 3);
    assert.equal(unrelated.status, "applied");
    const second = frozenProfiles(randomUUID(), graph);
    assert.equal(second.digest, snapshot.digest, "task/capture identity is excluded from immutable profile bytes");
    assert.deepEqual(second.bindings.map((item) => item.bindingDigest), snapshot.bindings.map((item) => item.bindingDigest));

    const disabled = applyAgentProfileRegistryCommand(command(3, {
      type: "agent-profile.set-enabled",
      profileId: entryB.profileId,
      expectedProfileRevisionId: entryB.revision.revisionId,
      enabled: false,
    }), 4);
    assert.equal(disabled.status, "applied");
    assert.throws(
      () => frozenProfiles(randomUUID(), graph),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_unavailable",
    );

    const enabled = applyAgentProfileRegistryCommand(command(4, {
      type: "agent-profile.set-enabled",
      profileId: entryB.profileId,
      expectedProfileRevisionId: entryB.revision.revisionId,
      enabled: true,
    }), 5);
    assert.equal(enabled.status, "applied");
    const required = definition("Needs an extension.");
    required.requiredExtensionIds = [`ext_${"a".repeat(64)}`];
    const requirementUpdate = applyAgentProfileRegistryCommand(command(5, {
      type: "agent-profile.update",
      profileId: entryB.profileId,
      expectedProfileRevisionId: entryB.revision.revisionId,
      definition: required,
    }), 6);
    const requiredEntry = requirementUpdate.result!.entry!;
    const requirementGraph = graphWithProfiles("missing-requirement", [{
      nodeId: "required",
      ref: {
        profileId: requiredEntry.profileId,
        revisionId: requiredEntry.revision.revisionId,
        definitionDigest: requiredEntry.revision.definitionDigest,
      },
    }]);
    assert.throws(
      () => frozenProfiles(randomUUID(), requirementGraph),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_extension_requirement_missing",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("exact model routing and extension/MCP requirements remain adapter-confirmed node-owned constraints", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-agent-profile-constraints-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    assert.throws(
      () => command(0, {
        type: "agent-profile.create",
        scope: "user",
        enabled: true,
        definition: { ...definition("Unsafe native definition."), tools: ["Write"] } as unknown as AgentProfileDefinitionInput,
      }),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_definition_unknown_field",
    );
    const extensionId = `ext_${"a".repeat(64)}`;
    const mcpId = "123e4567-e89b-42d3-a456-426614174000";
    const constrained = definition("Use only already-mounted capabilities.", {
      mode: "exact",
      provider: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
    });
    constrained.requiredExtensionIds = [extensionId];
    constrained.requiredMcpServerIds = [mcpId];
    const created = applyAgentProfileRegistryCommand(command(0, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: constrained,
    }), 1);
    const profile = created.result!.entry!.revision;
    const ref = { profileId: profile.profileId, revisionId: profile.revisionId, definitionDigest: profile.definitionDigest };
    const graph = graphWithProfiles("profile-constraints", [{ nodeId: "lane", ref }]);
    const lane = graph.nodes.find((node) => node.id === "lane")!;
    lane.config = {
      ...lane.config,
      provider: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
      extensionIds: [extensionId],
      mcpServers: { mode: "explicit", serverIds: [mcpId] },
    };
    const taskId = randomUUID();
    const extensions = emptyExtensions(taskId);
    extensions.entries = [{
      id: extensionId,
      kind: "skill",
      name: "required-skill",
      aliases: [],
      scope: "user",
      sourceFormat: "spaghedag-skill-v1",
      sourceId: "required-skill",
      displayPath: "user:required-skill",
      appliesTo: "*",
      description: "Required skill",
      enabled: true,
      valid: true,
      trust: "trusted",
      support: "fully-supported",
      userInvocable: true,
      modelInvocable: true,
      argumentDialect: "spaghedag-v1",
      metadata: {},
      extensions: {},
      entrySha256: "1".repeat(64),
      bodySha256: "2".repeat(64),
      bundleSha256: "3".repeat(64),
      entryBytes: 1,
      bodyBytes: 1,
      resources: [],
      warnings: [],
    }];
    const mcp = emptyMcp(taskId);
    mcp.entries = [{
      serverId: mcpId,
      name: "required-mcp",
      scope: "user",
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: [], env: [] },
      timeoutMs: 5_000,
      source: "configured",
      serverRevision: 1,
      configDigest: "4".repeat(64),
      readiness: { state: "ready", missingEnvironmentVariables: [], evidence: "static_validation", checkedAt: 1 },
      createdAt: 1,
      updatedAt: 1,
    }];
    mcp.selectedServerIds = [mcpId];
    const plugins = resolveTaskPlugins({ taskId, selection: { mode: "none" }, capturedAt: 1 }).catalog;
    const catalog = liveAgentProfileCatalog(undefined, 1);
    const resolve = (candidateGraph: Graph, providersValue = providerInfo("codex", "gpt-5.6-sol")) => resolveTaskAgentProfiles({
      taskId,
      graph: candidateGraph,
      selection: { expectedCatalogDigest: catalog.digest },
      plugins,
      extensions,
      mcp,
      providers: providersValue,
      capturedAt: 1,
    });
    const snapshot = resolve(graph)!;
    assert.deepEqual(snapshot.bindings[0]!.requiredExtensionIds, [extensionId]);
    assert.deepEqual(snapshot.bindings[0]!.requiredMcpServerIds, [mcpId]);

    const mismatched = structuredClone(graph);
    mismatched.nodes.find((node) => node.id === "lane")!.config.provider = "glm";
    assert.throws(
      () => resolve(mismatched),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_model_conflict",
    );
    const candidateConflict = structuredClone(graph);
    candidateConflict.edges.push({
      id: "candidate",
      from: "input",
      sourceHandle: "candidate",
      to: "lane",
      targetHandle: "candidate",
      channel: "data",
      kind: "success",
    });
    assert.throws(
      () => resolve(candidateConflict),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_model_conflict",
    );
    assert.throws(
      () => resolve(graph, providerInfo("codex", "different-model")),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_model_unconfirmed",
    );
    const missingMount = structuredClone(graph);
    missingMount.nodes.find((node) => node.id === "lane")!.config.extensionIds = [];
    assert.throws(
      () => resolve(missingMount),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_extension_requirement_missing",
    );
    const stale = structuredClone(graph);
    stale.nodes.find((node) => node.id === "lane")!.config.agentProfile!.definitionDigest = "f".repeat(64);
    assert.throws(
      () => resolve(stale),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_reference_stale",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("lane result hashes the exact success and empty-error failover payload routed downstream", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-agent-profile-runtime-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const original = providers["kimi-api"];
  const taskIds: string[] = [];
  try {
    const created = applyAgentProfileRegistryCommand(command(0, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: definition("PROFILE PREFIX SENTINEL"),
    }), 1);
    const profile = created.result!.entry!.revision;
    const ref = { profileId: profile.profileId, revisionId: profile.revisionId, definitionDigest: profile.definitionDigest };
    const prompts: string[] = [];
    let responses: Array<{ status: "ok" | "error"; text: string }> = [];
    providers["kimi-api"] = {
      id: "agent-profile-test",
      models: ["test-model"],
      async run(request: RunRequest) {
        prompts.push(request.prompt);
        const response = responses.shift()!;
        return { ...response, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    providerScheduler.clear("kimi-api");

    const successGraph = graphWithProfiles("profile-success", [{ nodeId: "lane", ref }]);
    const successTask = randomUUID();
    taskIds.push(successTask);
    responses = [{ status: "ok", text: "SUCCESS HANDOFF" }];
    startRun({
      taskId: successTask,
      graph: successGraph,
      graphId: successGraph.id,
      prompt: "Success task",
      cwd: directory,
      agentProfiles: frozenProfiles(successTask, successGraph),
    });
    await waitForTerminal(store, successTask);
    const successEvents = store.listRunEvents(successTask);
    const successLane = successEvents.find((event) => event.type === "agent-lane-result");
    const successOutput = successEvents.find((event) => event.type === "text" && event.nodeId === "output");
    assert.ok(successLane?.type === "agent-lane-result");
    assert.ok(successOutput?.type === "text");
    assert.equal(successOutput.delta, "SUCCESS HANDOFF");
    assert.equal(successLane.handoffSha256, sha256(successOutput.delta));
    assert.equal(successLane.handoffBytes, Buffer.byteLength(successOutput.delta));
    assert.deepEqual(successLane.edgeIds, ["leave-lane"]);

    const failureGraph: Graph = {
      id: "profile-failure",
      name: "Profile failure handoff",
      nodes: [
        { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
        { id: "seed", type: "model", label: "Seed", config: { provider: "kimi-api", model: "test-model", runtime: "legacy" }, position: { x: 50, y: 0 } },
        { id: "lane", type: "model", label: "Lane", config: { provider: "kimi-api", model: "test-model", runtime: "legacy", agentProfile: ref }, position: { x: 100, y: 0 } },
        { id: "output", type: "output", label: "Output", config: {}, position: { x: 150, y: 0 } },
      ],
      edges: [
        { id: "start", from: "input", to: "seed", kind: "success" },
        { id: "delegate", from: "seed", to: "lane", kind: "success" },
        { id: "lane-fail", from: "lane", to: "output", kind: "fail" },
      ],
    };
    const failureTask = randomUUID();
    taskIds.push(failureTask);
    responses = [{ status: "ok", text: "DELEGATED SEED" }, { status: "error", text: "" }];
    startRun({
      taskId: failureTask,
      graph: failureGraph,
      graphId: failureGraph.id,
      prompt: "Failure task",
      cwd: directory,
      agentProfiles: frozenProfiles(failureTask, failureGraph),
    });
    await waitForTerminal(store, failureTask);
    const failureEvents = store.listRunEvents(failureTask);
    const failureLane = failureEvents.find((event) => event.type === "agent-lane-result");
    const failureOutput = failureEvents.find((event) => event.type === "text" && event.nodeId === "output");
    assert.ok(failureLane?.type === "agent-lane-result");
    assert.ok(failureOutput?.type === "text");
    assert.equal(failureOutput.delta, "DELEGATED SEED");
    assert.equal(failureLane.outputBytes, 0);
    assert.equal(failureLane.handoffSha256, sha256(failureOutput.delta));
    assert.equal(failureLane.handoffBytes, Buffer.byteLength(failureOutput.delta));
    assert.deepEqual(failureLane.edgeIds, ["lane-fail"]);
    assert.ok(prompts.filter((prompt) => prompt.includes("PROFILE PREFIX SENTINEL")).length === 2);
    assert.equal(failureEvents.filter((event) => event.type === "agent-profile-bound").length, 1);
    assert.equal(failureEvents.filter((event) => event.type === "agent-lane-result").length, 1);
  } finally {
    providers["kimi-api"] = original;
    providerScheduler.clear("kimi-api");
    restore();
    store.close();
    for (const taskId of taskIds) fs.rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("ACP profile continuation reuses the exact effective lane session and emits one binding per dispatch", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-agent-profile-continuation-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const originalRunTurn = acpRuntime.runTurn;
  const taskId = randomUUID();
  try {
    const created = applyAgentProfileRegistryCommand(command(0, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: definition("ACP PROFILE CONTINUATION SENTINEL"),
    }), 1);
    const profile = created.result!.entry!.revision;
    const ref = { profileId: profile.profileId, revisionId: profile.revisionId, definitionDigest: profile.definitionDigest };
    const graph: Graph = {
      id: "profile-acp-continuation",
      name: "Profile ACP continuation",
      nodes: [
        { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
        {
          id: "lane",
          type: "model",
          label: "Lane",
          config: { provider: "codex", model: "test-model", runtime: "acp", agentProfile: ref },
          position: { x: 100, y: 0 },
        },
        { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
      ],
      edges: [
        { id: "start", from: "input", to: "lane", kind: "success" },
        { id: "finish", from: "lane", to: "output", kind: "success" },
      ],
    };
    const live = liveAgentProfileCatalog(undefined, 10);
    const snapshot = resolveTaskAgentProfiles({
      taskId,
      graph,
      selection: { expectedCatalogDigest: live.digest },
      plugins: resolveTaskPlugins({ taskId, selection: { mode: "none" }, capturedAt: 10 }).catalog,
      extensions: emptyExtensions(taskId),
      mcp: emptyMcp(taskId),
      providers: providerInfo("codex", "test-model"),
      capturedAt: 10,
    })!;
    const keys: string[] = [];
    const prompts: string[] = [];
    acpRuntime.runTurn = async (options) => {
      keys.push(options.key);
      prompts.push(options.prompt);
      if (options.agentProfile) {
        options.emit({
          type: "agent-profile-bound",
          ...options.agentProfile,
          contextMode: keys.length === 1 ? "fresh" : "continued",
          session: {
            kind: "acp",
            logicalSessionId: options.key,
            nativeSessionId: "native-profile-session",
            generation: 1,
          },
          phase: "prepared",
          ts: Date.now(),
        });
      }
      return {
        status: "ok",
        text: keys.length === 1 ? "initial profile result" : "continued profile result",
        usage: { inputTokens: 1, outputTokens: 1 },
        usageKnown: { inputTokens: true, outputTokens: true },
      };
    };
    providerScheduler.clear("codex");
    startRun({
      taskId,
      graph,
      graphId: graph.id,
      prompt: "Initial delegated task",
      cwd: directory,
      agentProfiles: snapshot,
    });
    await waitForTerminal(store, taskId);
    assert.equal(keys.length, 1);
    store.upsertAgentSession({
      key: keys[0]!,
      runId: taskId,
      nodeId: "lane",
      backend: "codex",
      agentSessionId: "native-profile-session",
      cwd: directory,
      status: "idle",
      protocolVersion: 1,
      capabilities: {},
      createdAt: 20,
      updatedAt: 20,
    });
    startAcpContinuation({
      runId: taskId,
      nodeId: "lane",
      prompt: "Continue the delegated task",
    });
    await waitForTerminal(store, taskId);
    assert.deepEqual(keys, [keys[0], keys[0]]);
    assert.ok(keys[0]!.startsWith(`${taskId}:lane:profile:`));
    assert.ok(prompts.every((prompt) => prompt.includes("ACP PROFILE CONTINUATION SENTINEL")));
    assert.match(prompts[1]!, /Continue the delegated task/);
    const events = store.listRunEvents(taskId);
    const bindings = events.filter((event) => event.type === "agent-profile-bound");
    const results = events.filter((event) => event.type === "agent-lane-result");
    assert.equal(bindings.length, 2);
    assert.deepEqual(bindings.map((event) => event.contextMode), ["fresh", "continued"]);
    assert.equal(new Set(bindings.map((event) => event.laneActivationId)).size, 2);
    assert.equal(results.length, 2);
    assert.equal(results[1]!.type === "agent-lane-result" && results[1]!.route, "terminal");
  } finally {
    acpRuntime.runTurn = originalRunTurn;
    providerScheduler.clear("codex");
    restore();
    store.close();
    fs.rmSync(path.join(RUNS_DIR, `${taskId}.json`), { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("dispatch recomputes the complete frozen digest tree and rejects coherently rewritten records", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-agent-profile-integrity-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const created = applyAgentProfileRegistryCommand(command(0, {
      type: "agent-profile.create",
      scope: "user",
      enabled: true,
      definition: definition("Integrity revalidation sentinel."),
    }), 1);
    const profile = created.result!.entry!.revision;
    const ref = { profileId: profile.profileId, revisionId: profile.revisionId, definitionDigest: profile.definitionDigest };
    const taskId = randomUUID();
    const snapshot = frozenProfiles(taskId, graphWithProfiles("profile-integrity", [{ nodeId: "lane", ref }]));
    const runFor = (candidate: FrozenTaskAgentProfileCatalog): RunRecord =>
      ({ agentProfiles: candidate, agentProfileDigest: candidate.digest }) as RunRecord;
    // Reforge the snapshot digest exactly the way admission computes it, so a
    // tampered record stays self-consistent at the level the old check compared.
    const reforgedDigest = (candidate: FrozenTaskAgentProfileCatalog): string => {
      const {
        taskId: _taskId,
        capturedAt: _capturedAt,
        sourceCatalogDigest: _sourceCatalogDigest,
        digest: _digest,
        ...evidence
      } = candidate;
      return sha256(canonicalJson({ domain: "spaghedag.task-agent-profiles/1", ...evidence }));
    };
    assert.equal(reforgedDigest(snapshot), snapshot.digest);
    assert.ok(bindingForNode(runFor(snapshot), "lane"));
    assert.equal(bindingForNode(runFor(snapshot), "unbound"), undefined);

    const staleDigest = structuredClone(snapshot);
    staleDigest.digest = sha256("stale");
    assert.equal(bindingForNode({ agentProfiles: staleDigest, agentProfileDigest: snapshot.digest } as RunRecord, "lane"), undefined);

    const forgedPolicy = structuredClone(snapshot);
    forgedPolicy.bindings[0]!.modelPolicy = { mode: "exact", provider: "codex", model: "forged-model" };
    forgedPolicy.digest = reforgedDigest(forgedPolicy);
    assert.throws(
      () => bindingForNode(runFor(forgedPolicy), "lane"),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_snapshot_corrupt",
    );

    const forgedDefinition = structuredClone(snapshot);
    forgedDefinition.profiles[0]!.definition.description = "Forged description that never passed admission.";
    forgedDefinition.digest = reforgedDigest(forgedDefinition);
    assert.throws(
      () => bindingForNode(runFor(forgedDefinition), "lane"),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_snapshot_corrupt",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
