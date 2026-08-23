import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { parseAutomationDefinitionInput } from "./automationCommands.js";
import {
  automationExistingTaskSafetyProof,
  automationSafetyProof,
  automationWorkspaceIdentityMatches,
  captureAutomationWorkspaceIdentity,
  prepareAutomationDefinition,
} from "./automationPreparation.js";
import { DurableStore } from "./durableStore.js";
import { installDurableStoreForTests } from "./store.js";
import type { Graph, GraphNodeConfig, ProjectRecord } from "./types.js";

function graphWithAgent(config: GraphNodeConfig): Graph {
  return {
    id: "automation-safety",
    name: "Automation safety fixture",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "agent", type: "adaptive", label: "Agent", config, position: { x: 0, y: 100 } },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "input-agent", from: "input", to: "agent", kind: "success" },
      { id: "agent-output", from: "agent", to: "output", kind: "success" },
    ],
  };
}

const denyOnly = {
  runtime: "acp" as const,
  permissionPolicy: "deny" as const,
  browserMode: "off" as const,
};

test("automation proof requires an explicit browser-off and forbids session-mode overrides", () => {
  const implicitBrowser = automationSafetyProof(graphWithAgent({
    runtime: "acp",
    permissionPolicy: "deny",
  }));
  assert.deepEqual(implicitBrowser.forbiddenCapabilities, ["browser"]);
  assert.ok(implicitBrowser.reasons.includes("agent:browser_not_forced_off"));

  const yolo = automationSafetyProof(graphWithAgent({
    ...denyOnly,
    sessionMode: "yolo",
  }));
  assert.deepEqual(yolo.forbiddenCapabilities, ["unknown_runtime"]);
  assert.ok(yolo.reasons.includes("agent:explicit_session_mode"));

  assert.deepEqual(automationSafetyProof(graphWithAgent(denyOnly)).forbiddenCapabilities, []);
});

test("automation proof rejects graph-owned worktrees and durable memory writes", () => {
  const graph = graphWithAgent(denyOnly);
  graph.nodes.splice(2, 0,
    {
      id: "fanout",
      type: "fanout",
      label: "Fan out",
      config: { workspaceIsolation: "git-worktree", maxParallel: 2, fanoutFailurePolicy: "collect_all" },
      position: { x: 0, y: 150 },
    },
    {
      id: "remember",
      type: "memory-write",
      label: "Remember",
      config: {},
      position: { x: 0, y: 175 },
    },
  );
  const proof = automationSafetyProof(graph);
  assert.deepEqual(proof.forbiddenCapabilities, ["write"]);
  assert.ok(proof.reasons.includes("fanout:fanout_git_worktree"));
  assert.ok(proof.reasons.includes("remember:memory_write"));
});

test("existing-task proof applies the deny, browser, mode, and effective MCP ceiling", () => {
  const safe = graphWithAgent({ ...denyOnly, mcpServers: { mode: "none", serverIds: [] } });
  assert.deepEqual(automationExistingTaskSafetyProof({
    graph: safe,
    nodeId: "agent",
    selectedMcpServerIds: ["server-one"],
  }).forbiddenCapabilities, []);

  const unsafe = graphWithAgent({
    runtime: "acp",
    permissionPolicy: "allow",
    sessionMode: "yolo",
    browserMode: "headless",
  });
  const proof = automationExistingTaskSafetyProof({
    graph: unsafe,
    nodeId: "agent",
    selectedMcpServerIds: ["server-one"],
  });
  assert.deepEqual(proof.forbiddenCapabilities, ["browser", "mcp", "unknown_runtime", "write"]);
  assert.ok(proof.reasons.includes("agent:effective_mcp"));
});

test("automation workspace identity rejects same-path replacement and symlink substitution", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-root-"));
  const root = path.join(parent, "project");
  const original = path.join(parent, "original");
  fs.mkdirSync(root);
  const identity = captureAutomationWorkspaceIdentity(root);
  try {
    assert.equal(automationWorkspaceIdentityMatches(root, identity), true);
    fs.renameSync(root, original);
    fs.mkdirSync(root);
    assert.equal(automationWorkspaceIdentityMatches(root, identity), false);
    fs.rmSync(root, { recursive: true });
    fs.symlinkSync(original, root, "dir");
    assert.equal(automationWorkspaceIdentityMatches(root, identity), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("fresh automation rejects a reachable reusable agent profile before unattended capture", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-profile-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const project: ProjectRecord = {
      id: "automation-profile-project",
      name: "Automation profile project",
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
    const graph: Graph = {
      id: "automation-profile-graph",
      name: "Automation profile graph",
      nodes: [
        { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
        {
          id: "agent",
          type: "model",
          label: "Agent",
          config: {
            runtime: "acp",
            provider: "codex",
            model: "gpt-5.6-sol",
            permissionPolicy: "deny",
            browserMode: "off",
            agentProfile: {
              profileId: `agent_${"a".repeat(64)}`,
              revisionId: `apr_${"b".repeat(64)}`,
              definitionDigest: "c".repeat(64),
            },
          },
          position: { x: 100, y: 0 },
        },
        { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
      ],
      edges: [
        { id: "start", from: "input", to: "agent", kind: "success" },
        { id: "finish", from: "agent", to: "output", kind: "success" },
      ],
    };
    const parsed = parseAutomationDefinitionInput({
      name: "Profile-bound unattended run",
      schedule: { kind: "cron", expression: "0 * * * *", timezone: "UTC" },
      target: {
        kind: "fresh_task",
        projectId: project.id,
        prompt: "Run the profile",
        graph,
        workspace: { mode: "shared_read_only" },
      },
    });
    assert.throws(
      () => prepareAutomationDefinition({
        automationId: randomUUID(),
        commandId: randomUUID(),
        parsed,
      }),
      /automation_agent_profile_unsupported/,
    );
  } finally {
    restore();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
