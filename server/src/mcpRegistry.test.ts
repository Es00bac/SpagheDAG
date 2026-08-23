import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import {
  BUILTIN_BROWSER_MCP_NAME,
  McpContractError,
  applyMcpRegistryCommand,
  liveMcpCatalog,
  mcpConfigurationDigest,
  parseMcpRegistryCommand,
  parseMcpSelection,
  resolveMcpConfiguration,
  resolveTaskMcpCatalog,
} from "./mcpRegistry.js";
import { installDurableStoreForTests } from "./store.js";
import type {
  Graph,
  McpRegistryCommandEnvelope,
  McpServerInput,
  ProjectRecord,
} from "./types.js";

function projectRecord(id: string, root: string): ProjectRecord {
  return {
    id,
    name: "MCP test project",
    color: "#22d3ee",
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

function graph(serverId?: string): Graph {
  return {
    id: randomUUID(),
    name: "MCP graph",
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
          ...(serverId ? { mcpServers: { mode: "explicit", serverIds: [serverId] } as const } : {}),
        },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-agent", from: "input", to: "agent", kind: "success" },
      { id: "agent-output", from: "agent", to: "output", kind: "success" },
    ],
  };
}

function command(
  expectedRevision: number,
  intent: McpRegistryCommandEnvelope["intent"],
  commandId: string = randomUUID(),
): McpRegistryCommandEnvelope {
  return parseMcpRegistryCommand({
    protocol: "spaghedag.mcp-commands",
    version: 1,
    commandId,
    expectedRevision,
    actor: "operator:test",
    intent,
  });
}

function stdioServer(serverId: string, commandPath: string): McpServerInput {
  return {
    serverId,
    name: "filesystem",
    scope: "user",
    enabled: true,
    transport: {
      type: "stdio",
      command: commandPath,
      args: ["--safe-mode"],
      env: [{
        name: "ACCESS_TOKEN",
        source: { kind: "environment", variable: "SPAGHEDAG_MCP_TEST_SECRET" },
        required: true,
      }],
    },
    timeoutMs: 5_000,
  };
}

test("MCP registry commands have exact durable replay and global CAS", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-registry-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const executableLink = path.join(directory, "mcp-executable");
  fs.symlinkSync(process.execPath, executableLink);
  const previousSecret = process.env.SPAGHEDAG_MCP_TEST_SECRET;
  process.env.SPAGHEDAG_MCP_TEST_SECRET = "super-secret-value-never-persisted";
  try {
    const serverId = randomUUID();
    const envelope = command(0, { type: "mcp.put", server: stdioServer(serverId, executableLink) });
    const applied = applyMcpRegistryCommand(envelope);
    assert.equal(applied.status, "applied");
    assert.equal(applied.revisionBefore, 0);
    assert.equal(applied.revisionAfter, 1);
    assert.equal(applied.result?.server?.transport.type, "stdio");
    if (applied.result?.server?.transport.type === "stdio") {
      assert.equal(applied.result.server.transport.command, fs.realpathSync(process.execPath));
    }
    assert.equal(JSON.stringify(applied).includes("super-secret-value-never-persisted"), false);

    // Replay is receipt-first: the original executable may disappear after
    // settlement without invalidating or changing the recorded result.
    fs.unlinkSync(executableLink);
    const replayed = applyMcpRegistryCommand(envelope);
    assert.equal(replayed.replayed, true);
    assert.deepEqual({ ...replayed, replayed: false }, applied);

    const conflicting = command(0, {
      type: "mcp.put",
      server: { ...stdioServer(serverId, executableLink), name: "different" },
    }, envelope.commandId);
    assert.throws(() => applyMcpRegistryCommand(conflicting), /mcp_command_id_conflict/);

    const staleEnvelope = command(0, {
      type: "mcp.put",
      server: stdioServer(randomUUID(), process.execPath),
    });
    const stale = applyMcpRegistryCommand(staleEnvelope);
    assert.equal(stale.status, "rejected");
    assert.equal(stale.error?.code, "mcp_revision_conflict");
    assert.equal(stale.revisionAfter, 1);
    const staleReplay = applyMcpRegistryCommand(staleEnvelope);
    assert.equal(staleReplay.replayed, true);
    assert.deepEqual({ ...staleReplay, replayed: false }, stale);
    const rejectedEnvelope = command(0, {
      type: "mcp.delete",
      serverId: randomUUID(),
    });
    const rejected = applyMcpRegistryCommand(rejectedEnvelope);
    const rejectedAgain = applyMcpRegistryCommand(rejectedEnvelope);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejectedAgain.replayed, true);
    assert.deepEqual({ ...rejectedAgain, replayed: false }, rejected);
  } finally {
    if (previousSecret === undefined) delete process.env.SPAGHEDAG_MCP_TEST_SECRET;
    else process.env.SPAGHEDAG_MCP_TEST_SECRET = previousSecret;
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("MCP registry name collisions reject durably for new servers and renames", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-names-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const firstId = randomUUID();
    const secondId = randomUUID();
    assert.equal(applyMcpRegistryCommand(command(0, {
      type: "mcp.put",
      server: { ...stdioServer(firstId, process.execPath), name: "Search" },
    })).status, "applied");

    const newCollisionEnvelope = command(1, {
      type: "mcp.put",
      server: { ...stdioServer(randomUUID(), process.execPath), name: "search" },
    });
    const newCollision = applyMcpRegistryCommand(newCollisionEnvelope);
    assert.equal(newCollision.status, "rejected");
    assert.equal(newCollision.error?.code, "mcp_name_conflict");
    assert.equal(newCollision.revisionAfter, 1);
    const replayedCollision = applyMcpRegistryCommand(newCollisionEnvelope);
    assert.equal(replayedCollision.replayed, true);
    assert.deepEqual({ ...replayedCollision, replayed: false }, newCollision);

    assert.equal(applyMcpRegistryCommand(command(1, {
      type: "mcp.put",
      server: { ...stdioServer(secondId, process.execPath), name: "Other" },
    })).status, "applied");
    const renameEnvelope = command(2, {
      type: "mcp.put",
      server: { ...stdioServer(secondId, process.execPath), name: "SEARCH" },
    });
    const renameCollision = applyMcpRegistryCommand(renameEnvelope);
    assert.equal(renameCollision.status, "rejected");
    assert.equal(renameCollision.error?.code, "mcp_name_conflict");
    assert.equal(renameCollision.revisionAfter, 2);
    const replayedRename = applyMcpRegistryCommand(renameEnvelope);
    assert.equal(replayedRename.replayed, true);
    assert.deepEqual({ ...replayedRename, replayed: false }, renameCollision);
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("MCP credential readiness uses the same nonempty rule for mutations, catalogs, and dispatch", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-readiness-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const variable = "SPAGHEDAG_MCP_READINESS_SECRET";
  const previous = process.env[variable];
  const serverId = randomUUID();
  process.env[variable] = "present";
  try {
    const input = stdioServer(serverId, process.execPath);
    if (input.transport.type === "stdio") {
      input.transport.env = [{ name: "TOKEN", source: { kind: "environment", variable }, required: true }];
    }
    const created = applyMcpRegistryCommand(command(0, { type: "mcp.put", server: input }));
    assert.equal(created.result?.server?.readiness.state, "ready");

    process.env[variable] = "";
    const missing = applyMcpRegistryCommand(command(1, {
      type: "mcp.set-enabled",
      serverId,
      enabled: false,
    }));
    assert.equal(missing.result?.server?.readiness.state, "missing_credentials");
    assert.deepEqual(missing.result?.server?.readiness.missingEnvironmentVariables, [variable]);
    assert.equal(liveMcpCatalog().entries[0]?.readiness.state, "missing_credentials");
    assert.throws(
      () => resolveMcpConfiguration([liveMcpCatalog().entries[0]!]),
      (error) => error instanceof McpContractError && error.code === "mcp_credentials_missing",
    );

    process.env[variable] = "restored";
    const restored = applyMcpRegistryCommand(command(2, {
      type: "mcp.set-enabled",
      serverId,
      enabled: true,
    }));
    assert.equal(restored.result?.server?.readiness.state, "ready");
    assert.equal(resolveMcpConfiguration([liveMcpCatalog().entries[0]!]).missingEnvironmentVariables.length, 0);
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("project visibility, frozen selection, and credential resolution preserve only references", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-mcp-project-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  const projectId = randomUUID();
  const userId = randomUUID();
  const projectServerId = randomUUID();
  const previousSecret = process.env.SPAGHEDAG_MCP_HTTP_SECRET;
  process.env.SPAGHEDAG_MCP_HTTP_SECRET = "header-secret-never-durable";
  try {
    store.saveProject(projectRecord(projectId, directory));
    assert.equal(applyMcpRegistryCommand(command(0, {
      type: "mcp.put",
      server: {
        ...stdioServer(userId, process.execPath),
        name: "user-server",
        transport: { type: "stdio", command: process.execPath, args: [], env: [] },
      },
    })).status, "applied");
    const projectPut = applyMcpRegistryCommand(command(1, {
      type: "mcp.put",
      server: {
        serverId: projectServerId,
        name: "project-http",
        scope: "project",
        projectId,
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.example.invalid/service",
          headers: [{
            name: "Authorization",
            source: { kind: "environment", variable: "SPAGHEDAG_MCP_HTTP_SECRET" },
            required: true,
          }],
        },
        timeoutMs: 7_000,
      },
    }));
    assert.equal(projectPut.status, "applied");
    assert.deepEqual(liveMcpCatalog().entries.map((entry) => entry.serverId), [userId]);
    const live = liveMcpCatalog(projectId);
    assert.deepEqual(new Set(live.entries.map((entry) => entry.serverId)), new Set([userId, projectServerId]));
    assert.ok(live.warnings.some((warning) => warning.code === "mcp_timeout_advisory_only"));
    assert.ok(live.warnings.some((warning) => warning.code === "mcp_network_policy_adapter_owned"));
    assert.throws(
      () => parseMcpSelection({ mode: "explicit", serverIds: [projectServerId] }),
      (error) => error instanceof McpContractError && error.code === "mcp_catalog_digest_required",
    );
    assert.throws(
      () => resolveTaskMcpCatalog({
        taskId: randomUUID(),
        projectId,
        graph: graph(projectServerId),
        selection: {
          mode: "explicit",
          serverIds: [projectServerId],
          expectedCatalogDigest: "0".repeat(64),
        },
      }),
      (error) => error instanceof McpContractError && error.code === "mcp_catalog_changed",
    );
    const legacyWithTools = graph(projectServerId);
    legacyWithTools.nodes.find((node) => node.id === "agent")!.config.runtime = "legacy";
    assert.throws(
      () => resolveTaskMcpCatalog({
        taskId: randomUUID(),
        projectId,
        graph: legacyWithTools,
        selection: {
          mode: "explicit",
          serverIds: [projectServerId],
          expectedCatalogDigest: live.digest,
        },
      }),
      (error) => error instanceof McpContractError && error.code === "mcp_runtime_unsupported",
    );
    const legacyWithoutTools = graph();
    const legacyNode = legacyWithoutTools.nodes.find((node) => node.id === "agent")!;
    legacyNode.config.runtime = "legacy";
    legacyNode.config.mcpServers = { mode: "inherit", serverIds: [] };
    assert.deepEqual(resolveTaskMcpCatalog({
      taskId: randomUUID(),
      projectId,
      graph: legacyWithoutTools,
      selection: { mode: "none" },
    }).selectedServerIds, []);

    const frozen = resolveTaskMcpCatalog({
      taskId: randomUUID(),
      projectId,
      graph: graph(projectServerId),
      selection: {
        mode: "explicit",
        serverIds: [projectServerId],
        expectedCatalogDigest: live.digest,
      },
    });
    assert.equal(frozen.frozen, true);
    assert.deepEqual(frozen.selectedServerIds, [projectServerId]);
    assert.equal(JSON.stringify(frozen).includes("header-secret-never-durable"), false);
    const selected = frozen.entries.find((entry) => entry.serverId === projectServerId)!;
    const firstDigest = mcpConfigurationDigest([selected]);
    const resolved = resolveMcpConfiguration([selected]);
    assert.equal(JSON.stringify(resolved.servers).includes("header-secret-never-durable"), true);
    assert.equal(JSON.stringify(resolved.serverEvidence).includes("header-secret-never-durable"), false);
    process.env.SPAGHEDAG_MCP_HTTP_SECRET = "changed-secret";
    assert.equal(mcpConfigurationDigest([selected]), firstDigest);
    delete process.env.SPAGHEDAG_MCP_HTTP_SECRET;
    assert.throws(
      () => resolveMcpConfiguration([selected]),
      (error) => error instanceof McpContractError && error.code === "mcp_credentials_missing",
    );
    process.env.SPAGHEDAG_MCP_HTTP_SECRET = "";
    assert.throws(
      () => resolveMcpConfiguration([selected]),
      (error) => error instanceof McpContractError && error.code === "mcp_credentials_missing",
    );

    assert.equal(applyMcpRegistryCommand(command(2, { type: "mcp.delete", serverId: projectServerId })).status, "applied");
    assert.equal(liveMcpCatalog(projectId).entries.some((entry) => entry.serverId === projectServerId), false);
    assert.equal(frozen.entries.some((entry) => entry.serverId === projectServerId), true);
  } finally {
    if (previousSecret === undefined) delete process.env.SPAGHEDAG_MCP_HTTP_SECRET;
    else process.env.SPAGHEDAG_MCP_HTTP_SECRET = previousSecret;
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("unsafe credential surfaces and the built-in namespace fail before persistence", () => {
  const base = stdioServer(randomUUID(), process.execPath);
  assert.throws(
    () => command(0, {
      type: "mcp.put",
      server: { ...base, transport: { type: "stdio", command: process.execPath, args: ["--token=plaintext"], env: [] } },
    }),
    (error) => error instanceof McpContractError && error.code === "mcp_inline_credentials_unsupported",
  );
  assert.throws(
    () => command(0, {
      type: "mcp.put",
      server: {
        ...base,
        transport: { type: "http", url: "https://mcp.invalid/path?token=plaintext", headers: [] },
      },
    }),
    (error) => error instanceof McpContractError && error.code === "mcp_url_query_unsupported",
  );
  assert.throws(
    () => command(0, { type: "mcp.put", server: { ...base, name: BUILTIN_BROWSER_MCP_NAME } }),
    (error) => error instanceof McpContractError && error.code === "mcp_reserved_name",
  );
  for (const unsafe of ["line\nbreak", "escape\u001b[31m", "delete\u007fchar", "c1\u0085char"]) {
    assert.throws(
      () => command(0, {
        type: "mcp.put",
        server: {
          ...base,
          transport: { type: "stdio", command: process.execPath, args: [unsafe], env: [] },
        },
      }),
      (error) => error instanceof McpContractError && error.code === "mcp_invalid_args",
    );
  }
  assert.throws(
    () => command(0, {
      type: "mcp.put",
      server: {
        ...base,
        transport: {
          type: "stdio",
          command: process.execPath,
          args: [],
          env: [{ name: "TOKEN", source: { kind: "environment", variable: `A${"B".repeat(300)}` }, required: true }],
        },
      },
    }),
    (error) => error instanceof McpContractError && error.code === "mcp_invalid_binding",
  );
  assert.throws(
    () => command(0, {
      type: "mcp.put",
      server: {
        ...base,
        transport: {
          type: "http",
          url: "https://mcp.invalid/",
          headers: [{ name: `X${"A".repeat(300)}`, source: { kind: "environment", variable: "MCP_TOKEN" }, required: true }],
        },
      },
    }),
    (error) => error instanceof McpContractError && error.code === "mcp_invalid_binding",
  );
});
