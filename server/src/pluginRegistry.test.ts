import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { DatabaseSync } from "node:sqlite";
import { installDurableStoreForTests } from "./store.js";
import { liveAgentProfileCatalog, resolveTaskAgentProfiles } from "./agentProfiles.js";
import { AgentProfileContractError } from "./agentProfileParser.js";
import {
  PLUGIN_LIMITS,
  PluginContractError,
  applyPluginRegistryCommand,
  inspectPluginBundle,
  livePluginCatalog,
  parsePluginInspectionRequest,
  parsePluginRegistryCommand,
  parsePluginSelection,
  pluginDetailView,
  pluginInspectionView,
  pluginRevisionView,
  resolvePluginSelection,
  resolveTaskPlugins,
  pluginSessionConfigurationEvent,
  taskPluginCatalogView,
} from "./pluginRegistry.js";
import {
  applyMcpRegistryCommand,
  liveMcpCatalog,
  parseMcpRegistryCommand,
  resolveTaskMcpCatalog,
} from "./mcpRegistry.js";
import {
  composeExtensionCatalog,
  resolveExtensionCatalog,
  resolveExtensionInvocations,
} from "./extensions.js";
import type {
  Graph,
  PluginInspection,
  PluginRegistryCommandEnvelope,
  ProjectRecord,
  RunRecord,
} from "./types.js";

const ORIGINAL_PLUGIN_BLOB_DIRECTORY = process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
test.after(() => {
  if (ORIGINAL_PLUGIN_BLOB_DIRECTORY === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
  else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = ORIGINAL_PLUGIN_BLOB_DIRECTORY;
});

interface Fixture {
  root: string;
  plugin: string;
  project: string;
  blobs: string;
  database: string;
  env: NodeJS.ProcessEnv;
}

function fixture(prefix: string): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const plugin = path.join(root, "plugin");
  const project = path.join(root, "project");
  const blobs = path.join(root, "blobs");
  fs.mkdirSync(plugin, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = blobs;
  return {
    root,
    plugin,
    project,
    blobs,
    database: path.join(root, "state.sqlite"),
    env: { SPAGHEDAG_EXTENSION_BLOB_DIR: blobs },
  };
}

function write(root: string, relative: string, content: string, mode?: number): string {
  const target = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, mode === undefined ? undefined : { mode });
  return target;
}

function writeClaudePlugin(root: string, hookSuffix = "v1"): void {
  write(root, ".claude-plugin/plugin.json", JSON.stringify({
    name: "audit-kit",
    version: "1.0.0",
    description: "Audit a project without executing during installation.",
  }));
  // Deliberately minimal native components: registry discovery must not claim
  // their schemas have been validated before extension/MCP materialization.
  write(root, "skills/review/SKILL.md", "---\nname: review\ndescription: Review code.\n---\nReview it.\n");
  write(root, "commands/check.md", "Check the selected project.\n");
  write(root, "agents/reviewer.md", "---\nname: reviewer\n---\nReview carefully.\n");
  write(root, ".mcp.json", JSON.stringify({
    mcpServers: { auditor: { command: process.execPath, args: ["server.mjs"] } },
  }));
  write(root, "hooks/hooks.json", JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{ type: "command", command: `node \"\${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs\" --${hookSuffix}` }],
      }],
      PreToolUse: [{
        matcher: "Write|Edit",
        hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs\"" }],
      }],
    },
  }));
  write(root, "hooks/check.mjs", "throw new Error('inspection must never execute this file');\n", 0o755);
}

function command(
  expectedRevision: number,
  intent: PluginRegistryCommandEnvelope["intent"],
  commandId: string = randomUUID(),
): PluginRegistryCommandEnvelope {
  return parsePluginRegistryCommand({
    protocol: "spaghedag.plugin-commands",
    version: 1,
    commandId,
    expectedRevision,
    actor: "operator:test",
    intent,
  });
}

function inspectUser(source: string, env: NodeJS.ProcessEnv, now = 100): PluginInspection {
  return inspectPluginBundle(parsePluginInspectionRequest({
    source: { type: "local_directory", path: source },
    scope: "user",
  }), { env, now });
}

function projectRecord(id: string, root: string): ProjectRecord {
  return {
    id,
    name: "Plugin project",
    color: "#a855f7",
    root,
    trust: "trusted",
    trustedAt: 1,
    isolation: "shared",
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
}

function acpGraph(mcpServerId?: string): Graph {
  return {
    id: randomUUID(),
    name: "Plugin admission",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "agent",
        type: "model",
        label: "Agent",
        config: {
          provider: "codex",
          model: "gpt-5.6-sol",
          runtime: "acp",
          ...(mcpServerId
            ? { mcpServers: { mode: "explicit", serverIds: [mcpServerId] } as const }
            : {}),
        },
        position: { x: 100, y: 0 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "input-agent", from: "input", to: "agent", kind: "success" },
      { id: "agent-output", from: "agent", to: "output", kind: "success" },
    ],
  };
}

test("inspection captures immutable bytes without execution and labels deferred native validation truthfully", () => {
  const value = fixture("spaghedag-plugin-inspect-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    writeClaudePlugin(value.plugin);
    write(value.plugin, "docs/agents/not-a-component.md", "---\nname: decoy\n---\nNot a component.\n");
    const inspection = inspectUser(value.plugin, value.env);
    assert.equal(inspection.valid, true);
    assert.equal(inspection.format, "claude");
    assert.equal(inspection.source.displayPath, "user:plugin");
    assert.equal(JSON.stringify(inspection).includes(value.root), false);
    assert.equal(inspection.capabilities.taskSelection, "frozen_at_task_admission");
    assert.equal(inspection.capabilities.hookExecution, "trusted_task_frozen_v1");
    assert.equal(inspection.capabilities.componentValidation, "install_time_extension_mcp");
    assert.equal(inspection.capabilities.componentIntegrity, "task_admission_digest_reverified");
    assert.equal(inspection.validation.extensions, "deferred");
    assert.ok(inspection.diagnostics.some((item) => item.code === "plugin_component_schema_deferred"));
    assert.ok(inspection.components.some((item) => item.kind === "skill" && item.support === "discovered_unvalidated"));
    assert.ok(inspection.components.some((item) => item.kind === "mcp" && item.support === "discovered_unvalidated"));
    assert.equal(inspection.components.some((item) => item.displayPath === "docs/agents/not-a-component.md"), false);
    assert.equal(inspection.components.filter((item) => item.kind === "agent-profile").length, 1);
    assert.ok(inspection.components.some((item) => item.kind === "hook" && item.support === "validated"));
    assert.equal(inspection.hookDefinitions.length, 2);
    assert.ok(inspection.hookDefinitions.every((hook) => hook.valid && hook.executor.type === "shell"));
    assert.equal(fs.existsSync(path.join(value.plugin, "inspection-ran")), false);
    for (const file of inspection.files) {
      assert.equal(fs.existsSync(path.join(value.blobs, file.sha256)), true);
      assert.equal(fs.readFileSync(path.join(value.blobs, file.sha256)).byteLength, file.bytes);
    }
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("all five declared source formats inspect through one inert provider-neutral component model", () => {
  const value = fixture("spaghedag-plugin-formats-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const formats = [
      ["spaghedag", ".spaghedag-plugin/plugin.json"],
      ["codex", ".codex-plugin/plugin.json"],
      ["claude", ".claude-plugin/plugin.json"],
      ["kimi", ".kimi-plugin/plugin.json"],
      ["zcode", ".zcode-plugin/plugin.json"],
    ] as const;
    for (const [format, marker] of formats) {
      const root = path.join(value.root, `plugin-${format}`);
      write(root, marker, JSON.stringify({ name: `${format}-plugin`, version: "1.0.0" }));
      write(root, "skills/a/SKILL.md", "---\nname: a\ndescription: A skill.\n---\nA\n");
      const inspection = inspectUser(root, value.env, 100);
      assert.equal(inspection.format, format);
      assert.equal(inspection.components[0]?.kind, "skill");
      assert.equal(inspection.components[0]?.support, "discovered_unvalidated");
      assert.equal(inspection.capabilities.hookExecution, "trusted_task_frozen_v1");
    }
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("registry CAS, replay, reviewed hook trust, immutable updates, delete, and restart remain exact", () => {
  const value = fixture("spaghedag-plugin-registry-");
  let store = new DurableStore(value.database);
  let restore = installDurableStoreForTests(store);
  try {
    writeClaudePlugin(value.plugin, "v1");
    const inspection = inspectUser(value.plugin, value.env, 100);
    const pluginId = randomUUID();
    const put = command(0, {
      type: "plugin.put",
      pluginId,
      inspectionId: inspection.inspectionId,
      expectedBundleSha256: inspection.bundleSha256,
      enabled: true,
    });
    const installed = applyPluginRegistryCommand(put, 200);
    assert.equal(installed.status, "applied");
    assert.equal(installed.result?.entry?.enabled, true);
    assert.equal(installed.result?.entry?.hookTrust.state, "none");
    assert.ok(installed.result?.entry?.components.every((item) => item.owner?.pluginId === pluginId));
    const revisionOne = installed.result!.entry!.revisionId;
    assert.equal(pluginInspectionView(inspection.inspectionId, 201)?.status, "consumed");

    // Receipt-first replay remains valid after the inspection's expiry.
    const replay = applyPluginRegistryCommand(put, inspection.expiresAt + 1);
    assert.equal(replay.replayed, true);
    assert.deepEqual({ ...replay, replayed: false }, installed);
    assert.throws(
      () => applyPluginRegistryCommand(command(0, {
        type: "plugin.put",
        pluginId,
        inspectionId: inspection.inspectionId,
        expectedBundleSha256: inspection.bundleSha256,
        enabled: false,
      }, put.commandId), 202),
      (error) => error instanceof PluginContractError && error.code === "plugin_command_id_conflict",
    );
    const staleCommand = command(0, {
      type: "plugin.set-enabled",
      pluginId,
      enabled: false,
    });
    const stale = applyPluginRegistryCommand(staleCommand, 210);
    assert.equal(stale.status, "rejected");
    assert.equal(stale.error?.code, "plugin_revision_conflict");
    const staleReplay = applyPluginRegistryCommand(staleCommand, 211);
    assert.equal(staleReplay.replayed, true);
    assert.deepEqual({ ...staleReplay, replayed: false }, stale);

    const catalogBeforeTrust = livePluginCatalog();
    assert.deepEqual(catalogBeforeTrust.enabledPluginIds, [pluginId]);
    assert.equal(catalogBeforeTrust.capabilities.taskSelection, "frozen_at_task_admission");
    assert.ok(catalogBeforeTrust.warnings.some((warning) =>
      warning.code === "plugin_future_task_eligibility"
      && warning.message.includes("trusted hook, and Agent Profile definitions are frozen")
      && !warning.message.includes("unsupported")));
    const hookSet = inspection.hookDefinitions.map((hook) => ({
      hookId: hook.hookId,
      hookDefinitionDigest: hook.definitionDigest,
    }));
    const trusted = applyPluginRegistryCommand(command(1, {
      type: "plugin.set-hook-trust",
      pluginId,
      revisionId: revisionOne,
      trusted: true,
      hooks: hookSet,
    }), 300);
    assert.equal(trusted.status, "applied");
    assert.equal(trusted.result?.entry?.hookTrust.state, "complete");
    assert.notEqual(livePluginCatalog().digest, catalogBeforeTrust.digest);

    const disabled = applyPluginRegistryCommand(command(2, {
      type: "plugin.set-enabled",
      pluginId,
      enabled: false,
    }), 350);
    assert.equal(disabled.result?.entry?.hookTrust.state, "complete");
    assert.deepEqual(livePluginCatalog().enabledPluginIds, []);

    // A one-byte normalized definition change creates a new revision and no
    // trust is inherited from the reviewed old bundle.
    writeClaudePlugin(value.plugin, "v2");
    const updatedInspection = inspectUser(value.plugin, value.env, 400);
    assert.notEqual(updatedInspection.bundleSha256, inspection.bundleSha256);
    const updated = applyPluginRegistryCommand(command(3, {
      type: "plugin.put",
      pluginId,
      inspectionId: updatedInspection.inspectionId,
      expectedBundleSha256: updatedInspection.bundleSha256,
      enabled: true,
    }), 450);
    assert.equal(updated.status, "applied");
    assert.notEqual(updated.result?.entry?.revisionId, revisionOne);
    assert.equal(updated.result?.entry?.hookTrust.state, "none");
    assert.equal(pluginRevisionView(pluginId, revisionOne).hookTrust.state, "complete");

    const deleted = applyPluginRegistryCommand(command(4, { type: "plugin.delete", pluginId }), 500);
    assert.equal(deleted.status, "applied");
    assert.deepEqual(livePluginCatalog().entries, []);
    const detail = pluginDetailView(pluginId);
    assert.equal(detail.installed, false);
    assert.equal(detail.revisions.length, 2);
    assert.equal(pluginRevisionView(pluginId, revisionOne).installed, false);

    const reinstallInspection = inspectUser(value.plugin, value.env, 550);
    const reinstalled = applyPluginRegistryCommand(command(5, {
      type: "plugin.put",
      pluginId,
      inspectionId: reinstallInspection.inspectionId,
      expectedBundleSha256: reinstallInspection.bundleSha256,
      enabled: true,
    }), 600);
    assert.equal(reinstalled.status, "applied");
    assert.equal(reinstalled.result?.entry?.revisionId, updated.result?.entry?.revisionId);
    assert.equal(pluginDetailView(pluginId).revisions.length, 2);
    assert.equal(reinstalled.result?.entry?.hookTrust.state, "none");
    assert.equal(applyPluginRegistryCommand(command(6, { type: "plugin.delete", pluginId }), 650).status, "applied");

    restore();
    store.close();
    store = new DurableStore(value.database);
    restore = installDurableStoreForTests(store);
    assert.equal(pluginDetailView(pluginId).revisions.length, 2);
    assert.equal(pluginRevisionView(pluginId, revisionOne).hookTrust.state, "complete");
    assert.ok(inspection.files.every((file) => fs.existsSync(path.join(value.blobs, file.sha256))));
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("hook trust rejects duplicate, foreign, stale, and changed definition identities atomically", () => {
  const value = fixture("spaghedag-plugin-trust-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    writeClaudePlugin(value.plugin);
    const inspection = inspectUser(value.plugin, value.env);
    const pluginId = randomUUID();
    const installed = applyPluginRegistryCommand(command(0, {
      type: "plugin.put",
      pluginId,
      inspectionId: inspection.inspectionId,
      expectedBundleSha256: inspection.bundleSha256,
      enabled: true,
    }), 200);
    const revisionId = installed.result!.entry!.revisionId;
    const hook = inspection.hookDefinitions[0]!;
    assert.throws(() => parsePluginRegistryCommand({
      protocol: "spaghedag.plugin-commands",
      version: 1,
      commandId: randomUUID(),
      expectedRevision: 1,
      actor: "operator:test",
      intent: {
        type: "plugin.set-hook-trust",
        pluginId,
        revisionId,
        trusted: true,
        hooks: [
          { hookId: hook.hookId, hookDefinitionDigest: hook.definitionDigest },
          { hookId: hook.hookId, hookDefinitionDigest: hook.definitionDigest },
        ],
      },
    }), (error) => error instanceof PluginContractError && error.code === "plugin_hook_trust_duplicate");

    const changed = applyPluginRegistryCommand(command(1, {
      type: "plugin.set-hook-trust",
      pluginId,
      revisionId,
      trusted: true,
      hooks: [{ hookId: hook.hookId, hookDefinitionDigest: "f".repeat(64) }],
    }), 300);
    assert.equal(changed.status, "rejected");
    assert.equal(changed.error?.code, "plugin_hook_digest_stale");
    assert.equal(pluginRevisionView(pluginId, revisionId).hookTrust.state, "none");

    const foreign = applyPluginRegistryCommand(command(1, {
      type: "plugin.set-hook-trust",
      pluginId,
      revisionId,
      trusted: true,
      hooks: [{ hookId: `hook_${"e".repeat(64)}`, hookDefinitionDigest: "e".repeat(64) }],
    }), 301);
    assert.equal(foreign.error?.code, "plugin_hook_foreign");
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("hook identities are stable per immutable bundle and distinct bundles do not collide", () => {
  const value = fixture("spaghedag-plugin-hook-identity-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const firstRoot = path.join(value.root, "first");
    const secondRoot = path.join(value.root, "second");
    writeClaudePlugin(firstRoot);
    writeClaudePlugin(secondRoot);
    write(secondRoot, "commands/check.md", "A distinct immutable bundle with the same hooks.\n");

    const first = inspectUser(firstRoot, value.env, 100);
    const firstAgain = inspectUser(firstRoot, value.env, 101);
    const second = inspectUser(secondRoot, value.env, 102);
    assert.equal(first.bundleSha256, firstAgain.bundleSha256);
    assert.deepEqual(
      first.hookDefinitions.map((hook) => hook.hookId),
      firstAgain.hookDefinitions.map((hook) => hook.hookId),
    );
    assert.deepEqual(
      first.hookDefinitions.map((hook) => hook.definitionDigest).sort(),
      second.hookDefinitions.map((hook) => hook.definitionDigest).sort(),
    );
    assert.notDeepEqual(
      first.hookDefinitions.map((hook) => hook.hookId),
      second.hookDefinitions.map((hook) => hook.hookId),
    );

    const firstPluginId = randomUUID();
    const secondPluginId = randomUUID();
    assert.equal(applyPluginRegistryCommand(command(0, {
      type: "plugin.put",
      pluginId: firstPluginId,
      inspectionId: first.inspectionId,
      expectedBundleSha256: first.bundleSha256,
      enabled: true,
    }), 200).status, "applied");
    assert.equal(applyPluginRegistryCommand(command(1, {
      type: "plugin.put",
      pluginId: secondPluginId,
      inspectionId: second.inspectionId,
      expectedBundleSha256: second.bundleSha256,
      enabled: true,
    }), 201).status, "applied");
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("inspection fails closed on secrets, symlinks, project escapes, and root replacement races", () => {
  const value = fixture("spaghedag-plugin-adversarial-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    write(value.plugin, ".claude-plugin/plugin.json", JSON.stringify({ name: "unsafe" }));
    write(value.plugin, ".env", "API_KEY=supersecretvalue\n");
    assert.throws(
      () => inspectUser(value.plugin, value.env),
      (error) => error instanceof PluginContractError && error.code === "plugin_plaintext_secret_rejected",
    );
    fs.unlinkSync(path.join(value.plugin, ".env"));
    write(value.plugin, "mcp.json", JSON.stringify({
      mcpServers: { unsafe: { url: "https://example.invalid/mcp?token=plaintexttokenvalue" } },
    }));
    assert.throws(
      () => inspectUser(value.plugin, value.env),
      (error) => error instanceof PluginContractError && error.code === "plugin_plaintext_secret_rejected",
    );
    fs.unlinkSync(path.join(value.plugin, "mcp.json"));
    const outside = write(value.root, "outside.txt", "outside");
    fs.symlinkSync(outside, path.join(value.plugin, "escape.txt"));
    assert.throws(
      () => inspectUser(value.plugin, value.env),
      (error) => error instanceof PluginContractError && error.code === "plugin_symlink_rejected",
    );
    fs.unlinkSync(path.join(value.plugin, "escape.txt"));

    const projectId = randomUUID();
    store.saveProject(projectRecord(projectId, value.project));
    assert.throws(() => inspectPluginBundle(parsePluginInspectionRequest({
      source: { type: "local_directory", path: value.plugin },
      scope: "project",
      projectId,
    }), { env: value.env }), (error) => error instanceof PluginContractError && error.code === "plugin_project_escape");

    const contained = path.join(value.project, "tools", "plugin");
    write(contained, ".codex-plugin/plugin.json", JSON.stringify({ name: "contained" }));
    const projectInspection = inspectPluginBundle(parsePluginInspectionRequest({
      source: { type: "local_directory", path: contained },
      scope: "project",
      projectId,
    }), { env: value.env, now: 50 });
    assert.equal(projectInspection.projectId, projectId);
    assert.equal(projectInspection.source.displayPath, "project:tools/plugin");
    assert.equal(JSON.stringify(projectInspection).includes(value.project), false);

    // A user-scoped parent swap between lstat and realpath must not redirect
    // capture to an arbitrary host directory.
    const requestedBackup = `${value.plugin}-requested`;
    const swappedTarget = path.join(value.root, "swapped-host-target");
    write(swappedTarget, ".claude-plugin/plugin.json", JSON.stringify({ name: "must-not-capture" }));
    const originalRealpath = fs.realpathSync;
    let sourceSwapped = false;
    fs.realpathSync = ((target: fs.PathLike, options?: unknown) => {
      if (!sourceSwapped && path.resolve(String(target)) === path.resolve(value.plugin)) {
        sourceSwapped = true;
        fs.renameSync(value.plugin, requestedBackup);
        fs.symlinkSync(swappedTarget, value.plugin, "dir");
      }
      return (originalRealpath as (...args: unknown[]) => unknown)(target, options) as never;
    }) as unknown as typeof fs.realpathSync;
    try {
      assert.throws(
        () => inspectUser(value.plugin, value.env),
        (error) => error instanceof PluginContractError && error.code === "plugin_source_changed",
      );
    } finally {
      fs.realpathSync = originalRealpath;
      if (fs.lstatSync(value.plugin).isSymbolicLink()) fs.unlinkSync(value.plugin);
      fs.renameSync(requestedBackup, value.plugin);
    }

    const hardlinkSource = write(value.plugin, "hardlink-source.txt", "public plugin data\n");
    const hardlinkAlias = path.join(value.plugin, "hardlink-alias.txt");
    fs.linkSync(hardlinkSource, hardlinkAlias);
    assert.throws(
      () => inspectUser(value.plugin, value.env),
      (error) => error instanceof PluginContractError && error.code === "plugin_hardlink_rejected",
    );
    fs.unlinkSync(hardlinkAlias);
    fs.unlinkSync(hardlinkSource);

    const excessiveHooks = path.join(value.root, "excessive-hooks");
    write(excessiveHooks, ".claude-plugin/plugin.json", JSON.stringify({ name: "excessive-hooks" }));
    write(excessiveHooks, "hooks/hooks.json", JSON.stringify({
      hooks: Array.from({ length: PLUGIN_LIMITS.maxHooks + 1 }, () => ({
        event: "SessionStart",
        command: "node hooks/check.mjs",
      })),
    }));
    assert.throws(
      () => inspectUser(excessiveHooks, value.env),
      (error) => error instanceof PluginContractError && error.code === "plugin_hook_limit",
    );

    const originalReaddir = fs.readdirSync;
    const replacement = `${value.plugin}-old`;
    let replaced = false;
    fs.readdirSync = ((directory: fs.PathLike, options?: unknown) => {
      if (!replaced && path.resolve(String(directory)) === path.resolve(value.plugin)) {
        replaced = true;
        fs.renameSync(value.plugin, replacement);
        fs.mkdirSync(value.plugin, { recursive: true });
        write(value.plugin, ".claude-plugin/plugin.json", JSON.stringify({ name: "replacement" }));
      }
      return (originalReaddir as (...args: unknown[]) => unknown)(directory, options) as never;
    }) as typeof fs.readdirSync;
    try {
      assert.throws(
        () => inspectUser(value.plugin, value.env),
        (error) => error instanceof PluginContractError && error.code === "plugin_source_changed",
      );
    } finally {
      fs.readdirSync = originalReaddir;
    }
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("component ownership blocks duplicate plugins and ordinary MCP mutation before task composition", () => {
  const value = fixture("spaghedag-plugin-ownership-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    writeClaudePlugin(value.plugin);
    const firstInspection = inspectUser(value.plugin, value.env, 100);
    const firstPlugin = randomUUID();
    const installCommand = command(0, {
      type: "plugin.put",
      pluginId: firstPlugin,
      inspectionId: firstInspection.inspectionId,
      expectedBundleSha256: firstInspection.bundleSha256,
      enabled: true,
    });
    const first = applyPluginRegistryCommand(installCommand, 150);
    assert.equal(first.status, "applied");
    assert.throws(() => store.claimCommand({
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: installCommand.commandId,
      taskId: randomUUID(),
      actor: "operator:test",
      expectedRevision: 0,
      intent: { type: "task.stop" },
    }), /command_id_domain_conflict/);

    const taskOwnedCommandId = randomUUID();
    store.claimCommand({
      protocol: "spaghedag.task-commands",
      version: 1,
      commandId: taskOwnedCommandId,
      taskId: randomUUID(),
      actor: "operator:test",
      expectedRevision: 0,
      intent: { type: "task.stop" },
    });
    assert.throws(
      () => applyPluginRegistryCommand(command(1, {
        type: "plugin.set-enabled",
        pluginId: firstPlugin,
        enabled: false,
      }, taskOwnedCommandId), 175),
      (error) => error instanceof PluginContractError && error.code === "plugin_command_domain_conflict",
    );

    const secondInspection = inspectUser(value.plugin, value.env, 200);
    const second = applyPluginRegistryCommand(command(1, {
      type: "plugin.put",
      pluginId: randomUUID(),
      inspectionId: secondInspection.inspectionId,
      expectedBundleSha256: secondInspection.bundleSha256,
      enabled: true,
    }), 250);
    assert.equal(second.status, "rejected");
    assert.equal(second.error?.code, "plugin_component_owned");

    const mcpId = first.result!.entry!.components.find((item) => item.kind === "mcp")!.componentId;
    const mcp = applyMcpRegistryCommand(parseMcpRegistryCommand({
      protocol: "spaghedag.mcp-commands",
      version: 1,
      commandId: randomUUID(),
      expectedRevision: 0,
      actor: "operator:test",
      intent: {
        type: "mcp.put",
        server: {
          serverId: mcpId,
          name: "owned",
          scope: "user",
          enabled: true,
          transport: { type: "stdio", command: process.execPath, args: [], env: [] },
          timeoutMs: 5_000,
        },
      },
    }));
    assert.equal(mcp.status, "rejected");
    assert.equal(mcp.error?.code, "mcp_plugin_owned");

    const catalog = livePluginCatalog();
    assert.deepEqual(parsePluginSelection({ mode: "enabled", expectedCatalogDigest: catalog.digest }), {
      mode: "enabled",
      expectedCatalogDigest: catalog.digest,
    });
    assert.deepEqual(resolvePluginSelection({
      selection: { mode: "enabled", expectedCatalogDigest: catalog.digest },
    }).pluginIds, [firstPlugin]);
    assert.deepEqual(resolvePluginSelection({}).pluginIds, []);
    assert.throws(
      () => resolvePluginSelection({
        selection: { mode: "enabled", expectedCatalogDigest: "0".repeat(64) },
      }),
      (error) => error instanceof PluginContractError && error.code === "plugin_catalog_changed",
    );
    assert.throws(
      () => parsePluginSelection({ mode: "enabled" }),
      (error) => error instanceof PluginContractError && error.code === "plugin_catalog_digest_required",
    );
    assert.throws(
      () => parsePluginInspectionRequest({ source: { type: "remote_archive", url: "https://example.invalid/p.tgz" }, scope: "user" }),
      (error) => error instanceof PluginContractError && error.code === "plugin_remote_inspection_unsupported",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("task admission composes exact plugin identities and keeps equal-content digests stable across capture time", () => {
  const value = fixture("spaghedag-plugin-admission-");
  let store = new DurableStore(value.database);
  let restore = installDurableStoreForTests(store);
  const marker = path.join(value.root, "plugin-mcp-ran");
  const previousToken = process.env.PLUGIN_TEST_TOKEN;
  try {
    writeClaudePlugin(value.plugin);
    const inertExecutable = write(
      value.plugin,
      "server.sh",
      `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\n`,
      0o700,
    );
    write(value.plugin, ".mcp.json", JSON.stringify({
      mcpServers: { auditor: { command: inertExecutable, args: [], env: { ACCESS_TOKEN: "\${PLUGIN_TEST_TOKEN}" } } },
    }));
    process.env.PLUGIN_TEST_TOKEN = "not-persisted";
    const inspection = inspectUser(value.plugin, value.env, 100);
    const pluginId = randomUUID();
    const installed = applyPluginRegistryCommand(command(0, {
      type: "plugin.put",
      pluginId,
      inspectionId: inspection.inspectionId,
      expectedBundleSha256: inspection.bundleSha256,
      enabled: true,
    }), 101);
    assert.equal(installed.status, "applied");
    const entry = installed.result!.entry!;
    assert.equal(entry.materialization.parserVersion, "spaghedag.plugin-components/2");
    assert.equal(entry.materialization.agentProfileDefinitions.length, 1);
    assert.match(entry.materialization.materializationDigest, /^[0-9a-f]{64}$/);
    assert.ok(entry.revisionId.includes(entry.materialization.materializationDigest) === false);
    const live = livePluginCatalog();
    const taskId = randomUUID();
    const resolved = resolveTaskPlugins({
      taskId,
      selection: { mode: "explicit", pluginIds: [pluginId], expectedCatalogDigest: live.digest },
      capturedAt: 200,
    });
    const recaptured = resolveTaskPlugins({
      taskId: randomUUID(),
      selection: { mode: "explicit", pluginIds: [pluginId], expectedCatalogDigest: live.digest },
      capturedAt: 201,
    });
    assert.notEqual(resolved.catalog.taskId, recaptured.catalog.taskId);
    assert.notEqual(resolved.catalog.capturedAt, recaptured.catalog.capturedAt);
    assert.equal(resolved.catalog.digest, recaptured.catalog.digest);
    const skillId = resolved.catalog.materializedExtensionIds.find((id) =>
      entry.components.some((component) => component.componentId === id && component.kind === "skill"))!;
    const mcpId = resolved.catalog.materializedMcpServerIds[0]!;
    const baseExtensions = resolveExtensionCatalog({
      cwd: value.project,
      taskId,
      frozen: true,
      projectTrusted: true,
      homeDir: path.join(value.root, "empty-home"),
      adminRoot: path.join(value.root, "empty-admin"),
      env: value.env,
    });
    const extensions = composeExtensionCatalog(baseExtensions, resolved.extensionDefinitions, taskId, 200);
    const invocations = resolveExtensionInvocations({
      catalog: extensions,
      prompt: "review this project",
      associationId: randomUUID(),
      selection: { explicit: [{ extensionId: skillId }], implicit: "deny" },
      env: value.env,
    });
    assert.deepEqual(invocations.map((invocation) => invocation.extensionId), [skillId]);
    assert.equal(extensions.entries.find((item) => item.id === skillId)?.owner?.revisionId, entry.revisionId);
    const baseMcpDigest = liveMcpCatalog().digest;
    const graph = acpGraph(mcpId);
    const mcp = resolveTaskMcpCatalog({
      taskId,
      selection: { mode: "explicit", serverIds: [mcpId], expectedCatalogDigest: baseMcpDigest },
      graph,
      pluginEntries: resolved.mcpEntries,
    });
    assert.deepEqual(mcp.selectedServerIds, [mcpId]);
    assert.equal(mcp.entries.find((item) => item.serverId === mcpId)?.source, "plugin");
    const materializedProfile = entry.materialization.agentProfileDefinitions[0]!.profile;
    graph.nodes.find((node) => node.id === "agent")!.config.agentProfile = {
      profileId: materializedProfile.profileId,
      revisionId: materializedProfile.revisionId,
      definitionDigest: materializedProfile.definitionDigest,
    };
    const profileCatalog = liveAgentProfileCatalog(undefined, 200);
    const agentProfiles = resolveTaskAgentProfiles({
      taskId,
      graph,
      selection: { expectedCatalogDigest: profileCatalog.digest },
      plugins: resolved.catalog,
      extensions,
      mcp,
      providers: [{
        id: "codex",
        configured: true,
        models: ["gpt-5.6-sol"],
        reasoningLevels: ["high"],
        modelProfiles: [],
      }],
      capturedAt: 200,
    });
    assert.equal(agentProfiles?.profiles[0]?.source.type, "plugin");
    const noPlugins = resolveTaskPlugins({ taskId: randomUUID(), selection: { mode: "none" }, capturedAt: 200 }).catalog;
    assert.throws(
      () => resolveTaskAgentProfiles({
        taskId: randomUUID(),
        graph,
        selection: { expectedCatalogDigest: profileCatalog.digest },
        plugins: noPlugins,
        extensions,
        mcp,
        providers: [{ id: "codex", configured: true, models: ["gpt-5.6-sol"], reasoningLevels: [], modelProfiles: [] }],
      }),
      (error) => error instanceof AgentProfileContractError && error.code === "agent_profile_plugin_not_selected",
    );
    assert.equal(fs.existsSync(marker), false);
    const event = pluginSessionConfigurationEvent(resolved.catalog, extensions.digest, mcp.digest);
    assert.equal(event.phase, "activated");
    assert.equal(JSON.stringify(event).includes(value.root), false);
    assert.equal(JSON.stringify(event).includes("not-persisted"), false);
    const run: RunRecord = {
      id: taskId,
      graphId: graph.id,
      graph,
      prompt: "review this project",
      cwd: value.project,
      extensions,
      mcp,
      plugins: resolved.catalog,
      agentProfiles,
      agentProfileDigest: agentProfiles?.digest,
      status: "stopped",
      events: [event],
      finalOutput: "",
      totalUsage: { inputTokens: 0, outputTokens: 0 },
      startedAt: 200,
    };
    store.saveRun(run);
    const frozenBeforeMutation = taskPluginCatalogView(run);
    const frozenAgentProfiles = structuredClone(agentProfiles);
    const disabled = applyPluginRegistryCommand(command(1, {
      type: "plugin.set-enabled",
      pluginId,
      enabled: false,
    }), 201);
    assert.equal(disabled.status, "applied");
    assert.deepEqual(taskPluginCatalogView(store.getRun(taskId)!), frozenBeforeMutation);
    assert.deepEqual(store.getRun(taskId)?.agentProfiles, frozenAgentProfiles);
    restore();
    store.close();
    store = new DurableStore(value.database);
    restore = installDurableStoreForTests(store);
    assert.deepEqual(taskPluginCatalogView(store.getRun(taskId)!), frozenBeforeMutation);
    assert.deepEqual(store.getRun(taskId)?.agentProfiles, frozenAgentProfiles);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    if (previousToken === undefined) delete process.env.PLUGIN_TEST_TOKEN;
    else process.env.PLUGIN_TEST_TOKEN = previousToken;
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("invalid plugin MCP materialization settles one durable rejected receipt", () => {
  const value = fixture("spaghedag-plugin-invalid-mcp-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    write(value.plugin, ".claude-plugin/plugin.json", JSON.stringify({ name: "invalid-mcp" }));
    write(value.plugin, ".mcp.json", JSON.stringify({
      mcpServers: { unsafe: { command: "node", args: [], env: { TOKEN: "plaintext" } } },
    }));
    const inspection = inspectUser(value.plugin, value.env, 100);
    const put = command(0, {
      type: "plugin.put",
      pluginId: randomUUID(),
      inspectionId: inspection.inspectionId,
      expectedBundleSha256: inspection.bundleSha256,
      enabled: true,
    });
    const rejected = applyPluginRegistryCommand(put, 101);
    assert.equal(rejected.status, "rejected");
    assert.ok(["mcp_command_not_absolute", "plugin_mcp_literal_secret_rejected"].includes(rejected.error?.code ?? ""));
    const replay = applyPluginRegistryCommand(put, 102);
    assert.equal(replay.replayed, true);
    assert.deepEqual({ ...replay, replayed: false }, rejected);
    assert.equal(pluginInspectionView(inspection.inspectionId, 103)?.status, "ready");
    assert.equal(livePluginCatalog().entries.length, 0);
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("task selection rejects a revision whose parser-version-bound materialization changed", () => {
  const value = fixture("spaghedag-plugin-materialization-tamper-");
  let store = new DurableStore(value.database);
  let restore = installDurableStoreForTests(store);
  try {
    write(value.plugin, ".claude-plugin/plugin.json", JSON.stringify({ name: "versioned" }));
    write(value.plugin, "skills/a/SKILL.md", "---\nname: a\ndescription: A.\n---\nA\n");
    const inspection = inspectUser(value.plugin, value.env, 100);
    const pluginId = randomUUID();
    const installed = applyPluginRegistryCommand(command(0, {
      type: "plugin.put", pluginId, inspectionId: inspection.inspectionId,
      expectedBundleSha256: inspection.bundleSha256, enabled: true,
    }), 101);
    assert.equal(installed.status, "applied");
    const revisionId = installed.result!.entry!.revisionId;
    restore();
    store.close();
    const db = new DatabaseSync(value.database);
    const row = db.prepare("SELECT record_json FROM plugin_revisions WHERE revision_id = ?")
      .get(revisionId) as { record_json: string };
    const record = JSON.parse(row.record_json) as Record<string, unknown>;
    (record.materialization as Record<string, unknown>).parserVersion = "spaghedag.plugin-components/1";
    db.prepare("UPDATE plugin_revisions SET record_json = ? WHERE revision_id = ?")
      .run(JSON.stringify(record), revisionId);
    db.close();
    store = new DurableStore(value.database);
    restore = installDurableStoreForTests(store);
    const catalog = livePluginCatalog();
    assert.throws(
      () => resolveTaskPlugins({
        taskId: randomUUID(),
        selection: { mode: "explicit", pluginIds: [pluginId], expectedCatalogDigest: catalog.digest },
      }),
      (error) => error instanceof PluginContractError && error.code === "plugin_materialization_digest_mismatch",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("enabled plugin selection rejects rather than truncating an oversized exact set", () => {
  const value = fixture("spaghedag-plugin-selection-limit-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    for (let index = 0; index <= PLUGIN_LIMITS.maxSelectedPlugins; index += 1) {
      const root = path.join(value.root, `plugin-${index}`);
      write(root, ".spaghedag-plugin/plugin.json", JSON.stringify({ name: `plugin-${index}` }));
      const inspection = inspectUser(root, value.env, 100 + index);
      const result = applyPluginRegistryCommand(command(index, {
        type: "plugin.put",
        pluginId: randomUUID(),
        inspectionId: inspection.inspectionId,
        expectedBundleSha256: inspection.bundleSha256,
        enabled: true,
      }), 200 + index);
      assert.equal(result.status, "applied");
    }
    const catalog = livePluginCatalog();
    assert.equal(catalog.enabledPluginIds.length, PLUGIN_LIMITS.maxSelectedPlugins + 1);
    assert.throws(
      () => resolveTaskPlugins({
        taskId: randomUUID(),
        selection: { mode: "enabled", expectedCatalogDigest: catalog.digest },
      }),
      (error) => error instanceof PluginContractError && error.code === "plugin_selection_limit",
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("Node argv hooks cannot load mutable task files or preload modules outside immutable bundle identity", () => {
  const value = fixture("spaghedag-plugin-node-authority-");
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    write(value.plugin, ".spaghedag-plugin/plugin.json", JSON.stringify({ name: "node-authority" }));
    write(value.plugin, "hooks/check.mjs", "process.stdout.write('{\"action\":\"abstain\"}')\n");
    write(value.plugin, "hooks/hooks.json", JSON.stringify({
      hooks: [
        {
          event: "UserPromptSubmit",
          executor: { type: "argv", executable: "node", argv: ["hooks/check.mjs"] },
        },
        {
          event: "UserPromptSubmit",
          executor: { type: "argv", executable: "node", argv: ["--import", "hooks/check.mjs"] },
        },
      ],
    }));
    const inspection = inspectUser(value.plugin, value.env, 100);
    assert.equal(inspection.valid, true);
    const pluginId = randomUUID();
    const installed = applyPluginRegistryCommand(command(0, {
      type: "plugin.put",
      pluginId,
      inspectionId: inspection.inspectionId,
      expectedBundleSha256: inspection.bundleSha256,
      enabled: true,
    }), 101);
    assert.equal(installed.status, "applied");
    const trusted = applyPluginRegistryCommand(command(1, {
      type: "plugin.set-hook-trust",
      pluginId,
      revisionId: installed.result!.entry!.revisionId,
      trusted: true,
      hooks: inspection.hookDefinitions.map((hook) => ({
        hookId: hook.hookId,
        hookDefinitionDigest: hook.definitionDigest,
      })),
    }), 102);
    assert.equal(trusted.status, "applied");
    const resolved = resolveTaskPlugins({
      taskId: randomUUID(),
      selection: {
        mode: "explicit",
        pluginIds: [pluginId],
        expectedCatalogDigest: livePluginCatalog().digest,
      },
      capturedAt: 103,
    });
    assert.deepEqual(resolved.catalog.hooks.entries.map((entry) => entry.support), [
      "unsupported_executor",
      "unsupported_executor",
    ]);
    assert.ok(resolved.catalog.hooks.entries.every((entry) => !entry.executor));
  } finally {
    restore();
    store.close();
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});
