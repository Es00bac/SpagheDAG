import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  emptyInstructionResolution,
  instructionResolutionView,
  prepareInstructionDispatch,
  resolveInstructionResolution,
} from "./instructions.js";
import type { Graph, InstructionResolution, RunRecord } from "./types.js";

function temporaryDirectory(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root: string, relative: string, content: string | Buffer): void {
  const target = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function testEnvironment(configBase: string): NodeJS.ProcessEnv {
  return { SPAGHEDAG_CONFIG_HOME: configBase };
}

test("instruction discovery freezes deterministic precedence and a stable digest", () => {
  const directory = temporaryDirectory("spaghedag-instructions-order-");
  const project = path.join(directory, "project");
  const config = path.join(directory, "config");
  fs.mkdirSync(project, { recursive: true });
  try {
    write(config, "spaghedag/AGENTS.md", "user agents");
    write(config, "spaghedag/INSTRUCTIONS.md", "user product");
    write(project, ".spaghedag/INSTRUCTIONS.md", "project product");
    write(project, "AGENTS.md", "root normal");
    write(project, "AGENTS.override.md", "root override");
    write(project, "a/AGENTS.md", "a normal");
    write(project, "a/AGENTS.override.md", "a override");
    write(project, "b/AGENTS.md", "b normal");
    write(project, "a/deep/AGENTS.md", "deep normal");
    // These trees are explicitly outside recursive discovery.
    write(project, "node_modules/dep/AGENTS.md", "dependency");
    write(project, ".git/AGENTS.md", "git metadata");
    write(project, ".spaghedag/nested/AGENTS.md", "private product data");

    const first = resolveInstructionResolution({
      cwd: project,
      env: testEnvironment(config),
      capturedAt: 100,
    });
    const second = resolveInstructionResolution({
      cwd: project,
      env: testEnvironment(config),
      capturedAt: 200,
    });

    assert.deepEqual(first.sources.map((source) => source.displayPath), [
      "user:AGENTS.md",
      "user:INSTRUCTIONS.md",
      "project:.spaghedag/INSTRUCTIONS.md",
      "project:AGENTS.md",
      "project:AGENTS.override.md",
      "project:a/AGENTS.md",
      "project:a/AGENTS.override.md",
      "project:b/AGENTS.md",
      "project:a/deep/AGENTS.md",
    ]);
    assert.deepEqual(first.sources.map((source) => source.precedence), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(first.sources.map((source) => source.appliesTo), [
      "*", "*", ".", ".", ".", "a", "a", "b", "a/deep",
    ]);
    assert.deepEqual(first.sources.map((source) => source.scope), [
      "user", "user", "project", "project", "project", "subtree", "subtree", "subtree", "subtree",
    ]);
    assert.equal(first.digest, second.digest);
    assert.deepEqual(first.sources.map((source) => source.id), second.sources.map((source) => source.id));
    assert.ok(first.sources.every((source) => source.capturedAt === 100));
    assert.ok(second.sources.every((source) => source.capturedAt === 200));
    assert.equal(JSON.stringify(first).includes(project), false);
    assert.equal(JSON.stringify(first).includes(config), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("instruction discovery never follows project symlink escapes", () => {
  const directory = temporaryDirectory("spaghedag-instructions-symlink-");
  const project = path.join(directory, "project");
  const outside = path.join(directory, "outside");
  const config = path.join(directory, "config");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  try {
    write(outside, "AGENTS.md", "must not escape");
    fs.symlinkSync(path.join(outside, "AGENTS.md"), path.join(project, "AGENTS.md"));
    fs.symlinkSync(outside, path.join(project, ".spaghedag"), "dir");
    fs.symlinkSync(outside, path.join(project, "linked-tree"), "dir");

    const resolution = resolveInstructionResolution({
      cwd: project,
      env: testEnvironment(config),
      capturedAt: 123,
    });
    assert.deepEqual(resolution.sources, []);
    assert.ok(resolution.warnings.some((warning) => /symlink instruction path/.test(warning)));
    assert.ok(resolution.warnings.some((warning) => /linked-tree/.test(warning)));
    assert.equal(JSON.stringify(resolution).includes(outside), false);
    assert.equal(JSON.stringify(resolution).includes(project), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("instruction discovery skips binary text and truncates safely at file and aggregate limits", () => {
  const directory = temporaryDirectory("spaghedag-instructions-limits-");
  const project = path.join(directory, "project");
  const config = path.join(directory, "config");
  fs.mkdirSync(project, { recursive: true });
  try {
    write(project, ".spaghedag/INSTRUCTIONS.md", "1234567€");
    write(project, "AGENTS.md", Buffer.from([0x61, 0x00, 0x62]));
    write(project, "AGENTS.override.md", "abcd");
    write(project, "nested/AGENTS.md", "not retained");
    const resolution = resolveInstructionResolution({
      cwd: project,
      env: testEnvironment(config),
      capturedAt: 456,
      limits: { maxFiles: 10, maxFileBytes: 8, maxTotalBytes: 10 },
    });

    assert.deepEqual(resolution.sources.map((source) => source.content), ["1234567", "abc"]);
    assert.deepEqual(resolution.sources.map((source) => source.bytes), [7, 3]);
    assert.ok(resolution.sources.every((source) => source.truncated));
    assert.equal(resolution.sources.reduce((total, source) => total + source.bytes, 0), 10);
    assert.ok(resolution.warnings.some((warning) => /binary or invalid UTF-8/.test(warning)));
    assert.ok(resolution.warnings.some((warning) => /per-file byte limit/.test(warning)));
    assert.ok(resolution.warnings.some((warning) => /aggregate byte limit/.test(warning)));
    for (const source of resolution.sources) {
      assert.equal(Buffer.byteLength(source.content, "utf8"), source.bytes);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("instruction discovery exposes scan and source-limit omissions", () => {
  const directory = temporaryDirectory("spaghedag-instructions-scan-");
  const project = path.join(directory, "project");
  const config = path.join(directory, "config");
  fs.mkdirSync(project, { recursive: true });
  try {
    write(project, "AGENTS.md", "root");
    write(project, "a/AGENTS.md", "a");
    write(project, "b/AGENTS.md", "b");
    const scanLimited = resolveInstructionResolution({
      cwd: project,
      env: testEnvironment(config),
      maxScanEntries: 1,
    });
    assert.ok(scanLimited.warnings.some((warning) => /stopped after scanning 1 project entries/.test(warning)));

    const sourceLimited = resolveInstructionResolution({
      cwd: project,
      env: testEnvironment(config),
      limits: { maxFiles: 1 },
    });
    assert.equal(sourceLimited.sources.length, 1);
    assert.ok(sourceLimited.warnings.some((warning) => /1-file limit/.test(warning)));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("dispatch preparation filters targets, prefixes once, and emits matching provenance", () => {
  const capturedAt = 789;
  const resolution: InstructionResolution = {
    ...emptyInstructionResolution(capturedAt),
    digest: "frozen-digest",
    sources: [
      {
        id: "claude-only",
        scope: "user",
        target: "claude",
        name: "Claude",
        displayPath: "user:CLAUDE.md",
        appliesTo: "*",
        precedence: 1,
        sha256: "a",
        bytes: 6,
        content: "secret",
        truncated: false,
        capturedAt,
      },
      {
        id: "all-models",
        scope: "project",
        target: "all",
        name: "AGENTS.md",
        displayPath: "project:AGENTS.md",
        appliesTo: ".",
        precedence: 2,
        sha256: "b",
        bytes: 6,
        content: "shared",
        truncated: true,
        capturedAt,
      },
    ],
  };
  const prepared = prepareInstructionDispatch({
    resolution,
    taskPrompt: "Do the work",
    nodeId: "model",
    provider: "codex",
    model: "gpt-test",
    ts: 999,
  });

  assert.equal(prepared.prompt.includes("secret"), false);
  assert.equal(prepared.prompt.includes("shared"), true);
  assert.equal(prepared.prompt.match(/BEGIN SPAGHEDAG FROZEN INSTRUCTION STACK/g)?.length, 1);
  assert.equal(prepared.prompt.match(/BEGIN TASK PROMPT/g)?.length, 1);
  assert.deepEqual(prepared.event, {
    type: "instruction-delivery",
    nodeId: "model",
    provider: "codex",
    model: "gpt-test",
    instructionIds: ["all-models"],
    digest: "frozen-digest",
    sourceCount: 1,
    totalBytes: 6,
    truncated: true,
    phase: "prepared",
    reason: "Delivered the task-start frozen instruction stack in deterministic precedence order; deeper appliesTo scopes override broader scopes, with durable source IDs and digest as provenance.",
    ts: 999,
  });
});

const emptyGraph: Graph = { id: "legacy", name: "Legacy", nodes: [], edges: [] };

function runRecord(id: string, instructions?: InstructionResolution): RunRecord {
  return {
    id,
    graphId: emptyGraph.id,
    graph: emptyGraph,
    prompt: "test",
    ...(instructions ? { instructions } : {}),
    status: "ok",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 111,
  };
}

test("instruction API view distinguishes a frozen empty stack from a legacy task", () => {
  const frozen = emptyInstructionResolution(222);
  assert.deepEqual(instructionResolutionView(runRecord("legacy")), {
    taskId: "legacy",
    frozen: false,
    ...emptyInstructionResolution(111),
  });
  assert.deepEqual(instructionResolutionView(runRecord("frozen", frozen)), {
    taskId: "frozen",
    frozen: true,
    ...frozen,
  });
});
