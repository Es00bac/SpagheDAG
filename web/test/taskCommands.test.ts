import assert from "node:assert/strict";
import test from "node:test";
import {
  createTaskCommandEnvelope,
  isExpensiveTaskCommand,
  parseTaskCommandResult,
  routeForTaskCommand,
  taskCommandReconciliationRequest,
} from "../src/taskCommands";

const commandId = "123e4567-e89b-42d3-a456-426614174000";
const taskId = "123e4567-e89b-42d3-a456-426614174001";

test("command envelopes preserve one stable identity and revision precondition", () => {
  assert.deepEqual(createTaskCommandEnvelope({
    commandId,
    taskId,
    expectedRevision: 7,
    actor: "operator:web:test",
    intent: { type: "task.rename", title: "Durable title" },
  }), {
    protocol: "spaghedag.task-commands",
    version: 1,
    commandId,
    taskId,
    expectedRevision: 7,
    actor: "operator:web:test",
    intent: { type: "task.rename", title: "Durable title" },
  });
  assert.throws(() => createTaskCommandEnvelope({
    commandId,
    taskId,
    expectedRevision: -1,
    actor: "operator:web:test",
    intent: { type: "task.stop" },
  }), /expectedRevision/);
});

test("every v1 mutation intent resolves to its server route", () => {
  assert.equal(routeForTaskCommand({ type: "task.start", prompt: "go" }, taskId), "/api/runs");
  assert.equal(routeForTaskCommand({ type: "task.pin", pinned: true }, taskId), `/api/runs/${taskId}`);
  assert.equal(routeForTaskCommand({ type: "task.stop" }, taskId), `/api/runs/${taskId}/stop`);
  assert.equal(routeForTaskCommand({ type: "task.recover" }, taskId), `/api/runs/${taskId}/recover`);
  assert.equal(
    routeForTaskCommand({ type: "goal.set", goalId: "goal/a", objective: "Finish", budget: {}, verification: { required: false, criteria: [] } }, taskId),
    `/api/runs/${taskId}/goals`,
  );
  assert.equal(
    routeForTaskCommand({ type: "goal.update", goalId: "goal/a", state: "paused" }, taskId),
    `/api/runs/${taskId}/goals/goal%2Fa`,
  );
  assert.equal(
    routeForTaskCommand({ type: "task.fork", childTaskId: "child", baseTurnId: "turn/a", expectedHeadSeq: 9, goalInheritance: "none", isolation: "isolated_git_worktree" }, taskId),
    `/api/runs/${taskId}/forks`,
  );
  assert.equal(
    routeForTaskCommand({ type: "context.compact", contextRevisionId: "context/new", baseContextRevisionId: "context/base", expectedHeadSeq: 9, summary: "Summary" }, taskId),
    `/api/runs/${taskId}/context/compact`,
  );
  assert.equal(
    routeForTaskCommand({ type: "prompt.enqueue", nodeId: "coder/a", prompt: "next" }, taskId),
    `/api/runs/${taskId}/prompts`,
  );
  assert.equal(
    routeForTaskCommand({ type: "prompt.cancel", queueItemId: "queue/a" }, taskId),
    `/api/runs/${taskId}/prompts/queue%2Fa/cancel`,
  );
  assert.equal(routeForTaskCommand({ type: "queue.pause" }, taskId), `/api/runs/${taskId}/queue/pause`);
  assert.equal(routeForTaskCommand({ type: "queue.resume" }, taskId), `/api/runs/${taskId}/queue/resume`);
  assert.equal(
    routeForTaskCommand({ type: "turn.interrupt", turnId: "turn/a" }, taskId),
    `/api/runs/${taskId}/turns/turn%2Fa/interrupt`,
  );
  assert.equal(
    routeForTaskCommand({ type: "turn.steer", turnId: "turn/a", nodeId: "coder/a", prompt: "raw text" }, taskId),
    `/api/runs/${taskId}/turns/turn%2Fa/steer`,
  );
  assert.equal(
    routeForTaskCommand({ type: "turn.continue", nodeId: "coder/a", prompt: "next" }, taskId),
    `/api/runs/${taskId}/nodes/coder%2Fa/turns`,
  );
  assert.equal(
    routeForTaskCommand({ type: "approval.resolve", requestId: "approval/a", optionId: "yes" }, taskId),
    "/api/approvals/approval%2Fa/resolve",
  );
  assert.equal(
    routeForTaskCommand({ type: "approval.cancel", requestId: "approval/a" }, taskId),
    "/api/approvals/approval%2Fa/cancel",
  );
  assert.equal(
    routeForTaskCommand({ type: "git.stage", paths: ["src/a.ts"], expectedWorkspaceHash: "hash" }, taskId),
    `/api/runs/${taskId}/git/stage`,
  );
  assert.equal(
    routeForTaskCommand({ type: "git.unstage", paths: ["src/a.ts"], expectedWorkspaceHash: "hash" }, taskId),
    `/api/runs/${taskId}/git/unstage`,
  );
  assert.equal(
    routeForTaskCommand({ type: "git.discard", paths: ["src/a.ts"], scope: "working", previewToken: commandId, confirmation: "DISCARD 1 FILES" }, taskId),
    `/api/runs/${taskId}/git/discard`,
  );
  assert.equal(
    routeForTaskCommand({ type: "git.commit", message: "Commit", expectedIndexTree: "tree" }, taskId),
    `/api/runs/${taskId}/git/commit`,
  );
  assert.equal(routeForTaskCommand({ type: "checkpoint.create" }, taskId), `/api/runs/${taskId}/file-checkpoints`);
  assert.equal(
    routeForTaskCommand({ type: "checkpoint.restore-files", checkpointId: "checkpoint/a", previewToken: commandId, confirmation: "RESTORE 1 FILES" }, taskId),
    `/api/runs/${taskId}/file-checkpoints/checkpoint%2Fa/restore`,
  );
});

test("receipt validation rejects mismatched command identities and preserves revision results", () => {
  const receipt = parseTaskCommandResult({
    protocol: "spaghedag.task-command-results",
    version: 1,
    commandId,
    taskId,
    intentType: "task.stop",
    status: "applied",
    replayed: false,
    revisionBefore: 7,
    revisionAfter: 8,
    result: { ok: true },
  }, commandId);
  assert.equal(receipt.status, "applied");
  assert.equal(receipt.revisionAfter, 8);
  assert.deepEqual(receipt.result, { ok: true });
  assert.throws(() => parseTaskCommandResult({ ...receipt, commandId: taskId }, commandId), /does not match/);
  assert.throws(() => parseTaskCommandResult({ ...receipt, version: 2 }, commandId), /not a SpagheDAG/);
});

test("commands that can initiate model or tool work are marked expensive", () => {
  assert.equal(isExpensiveTaskCommand({ type: "task.start", prompt: "go" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "turn.continue", nodeId: "coder", prompt: "next" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "prompt.enqueue", nodeId: "coder", prompt: "next" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "turn.steer", turnId: "turn", nodeId: "coder", prompt: "same turn" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "prompt.cancel", queueItemId: "queue" }), false);
  assert.equal(isExpensiveTaskCommand({ type: "turn.interrupt", turnId: "turn" }), false);
  assert.equal(isExpensiveTaskCommand({ type: "approval.resolve", requestId: "a", optionId: "yes" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "task.rename", title: "safe" }), false);
  assert.equal(isExpensiveTaskCommand({ type: "task.stop" }), false);
  assert.equal(isExpensiveTaskCommand({ type: "task.recover" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "task.fork", childTaskId: "child", baseTurnId: "turn", expectedHeadSeq: 1, goalInheritance: "none" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "context.compact", contextRevisionId: "next", baseContextRevisionId: "base", expectedHeadSeq: 1, summary: "Summary" }), true);
  assert.equal(isExpensiveTaskCommand({ type: "goal.set", goalId: "goal", objective: "Finish", budget: {}, verification: { required: false, criteria: [] } }), false);
  assert.equal(isExpensiveTaskCommand({ type: "git.commit", message: "Commit", expectedIndexTree: "tree" }), false);
  assert.equal(isExpensiveTaskCommand({ type: "checkpoint.create" }), false);
});

test("uncertain steer reconciliation is GET-only and never constructs a replacement POST", () => {
  const lookup = taskCommandReconciliationRequest(commandId);
  assert.equal(lookup.url, `/api/commands/${commandId}`);
  assert.equal(lookup.init.method, "GET");
  assert.equal(lookup.init.body, undefined);
});

test("same-turn steer intent contains exact text and target only", () => {
  const prompt = "  keep\tthis exact text\n";
  const envelope = createTaskCommandEnvelope({
    commandId,
    taskId,
    expectedRevision: 14,
    actor: "operator:web:test",
    intent: {
      type: "turn.steer",
      turnId: "123e4567-e89b-42d3-a456-426614174010",
      nodeId: "coder/main",
      prompt,
    },
  });
  assert.deepEqual(envelope.intent, {
    type: "turn.steer",
    turnId: "123e4567-e89b-42d3-a456-426614174010",
    nodeId: "coder/main",
    prompt,
  });
  assert.equal("references" in envelope.intent, false);
  assert.equal("extensions" in envelope.intent, false);
});

test("typed references remain inside the durable command intent", () => {
  const referenceId = "123e4567-e89b-42d3-a456-426614174010";
  const envelope = createTaskCommandEnvelope({
    commandId,
    taskId,
    expectedRevision: 4,
    actor: "operator:web:test",
    intent: {
      type: "turn.continue",
      nodeId: "coder",
      prompt: "Use the staged context",
      references: [{
        id: referenceId,
        type: "project_folder",
        projectId: "project:1",
        path: "src",
        label: "src",
      }],
    },
  });
  assert.deepEqual(envelope.intent, {
    type: "turn.continue",
    nodeId: "coder",
    prompt: "Use the staged context",
    references: [{
      id: referenceId,
      type: "project_folder",
      projectId: "project:1",
      path: "src",
      label: "src",
    }],
  });
});

test("new tasks freeze exact MCP and plugin selections with independent catalog digests", () => {
  const mcpServerId = "123e4567-e89b-42d3-a456-426614174030";
  const pluginId = "123e4567-e89b-42d3-a456-426614174031";
  const envelope = createTaskCommandEnvelope({
    commandId,
    taskId,
    expectedRevision: 0,
    actor: "operator:web:test",
    intent: {
      type: "task.start",
      graphId: "graph/mcp",
      prompt: "Use the exact admitted MCP set",
      mcp: {
        mode: "explicit",
        serverIds: [mcpServerId],
        expectedCatalogDigest: "d".repeat(64),
      },
      plugins: {
        mode: "explicit",
        pluginIds: [pluginId],
        expectedCatalogDigest: "e".repeat(64),
      },
    },
  });
  assert.deepEqual(envelope.intent, {
    type: "task.start",
    graphId: "graph/mcp",
    prompt: "Use the exact admitted MCP set",
    mcp: {
      mode: "explicit",
      serverIds: [mcpServerId],
      expectedCatalogDigest: "d".repeat(64),
    },
    plugins: {
      mode: "explicit",
      pluginIds: [pluginId],
      expectedCatalogDigest: "e".repeat(64),
    },
  });
});

test("queued prompts freeze node, references, and extension policy in one durable intent", () => {
  const envelope = createTaskCommandEnvelope({
    commandId,
    taskId,
    expectedRevision: 12,
    actor: "operator:web:test",
    intent: {
      type: "prompt.enqueue",
      nodeId: "coder/primary",
      prompt: "Review the exact staged context",
      references: [{
        id: "123e4567-e89b-42d3-a456-426614174020",
        type: "project_file",
        projectId: "project:1",
        path: "src/router.ts",
      }],
      extensions: {
        explicit: [{ extensionId: `ext_${"a".repeat(64)}`, argsRaw: "--strict" }],
        implicit: "deny",
        expectedCatalogDigest: "b".repeat(64),
      },
    },
  });
  assert.equal(envelope.intent.type, "prompt.enqueue");
  assert.deepEqual(envelope.intent, {
    type: "prompt.enqueue",
    nodeId: "coder/primary",
    prompt: "Review the exact staged context",
    references: [{
      id: "123e4567-e89b-42d3-a456-426614174020",
      type: "project_file",
      projectId: "project:1",
      path: "src/router.ts",
    }],
    extensions: {
      explicit: [{ extensionId: `ext_${"a".repeat(64)}`, argsRaw: "--strict" }],
      implicit: "deny",
      expectedCatalogDigest: "b".repeat(64),
    },
  });
});
