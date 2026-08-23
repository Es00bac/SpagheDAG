import assert from "node:assert/strict";
import test from "node:test";
import { getRunInstructions } from "../src/api";
import {
  parseRunInstructionResolution,
  projectInstructionSnapshot,
} from "../src/instructions";
import { deriveRunView } from "../src/runView";
import type { Graph, InstructionResolution, InstructionSource, WsEvent } from "../src/types";

const capturedAt = 1_787_300_000_000;
const digest = "a".repeat(64);

function source(
  id: string,
  precedence: number,
  overrides: Partial<InstructionSource> = {},
): InstructionSource {
  return {
    id,
    scope: "project",
    target: "all",
    name: `${id}.md`,
    displayPath: `${id}.md`,
    appliesTo: ".",
    precedence,
    sha256: "b".repeat(64),
    bytes: 12,
    content: `# ${id}`,
    truncated: false,
    capturedAt,
    ...overrides,
  };
}

function resolution(overrides: Partial<InstructionResolution> = {}): InstructionResolution {
  return {
    protocol: "spaghedag.instructions",
    version: 1,
    capturedAt,
    digest,
    sources: [],
    warnings: [],
    limits: { maxFiles: 24, maxFileBytes: 65_536, maxTotalBytes: 262_144 },
    ...overrides,
  };
}

test("instruction response parser preserves the exact frozen wire evidence", () => {
  const parsed = parseRunInstructionResolution({
    taskId: "task:1",
    frozen: true,
    ...resolution({
      sources: [source("project", 20, { target: "glm" })],
      warnings: ["One unsupported instruction file was ignored."],
    }),
  });
  assert.equal(parsed.taskId, "task:1");
  assert.equal(parsed.frozen, true);
  assert.equal(parsed.protocol, "spaghedag.instructions");
  assert.equal(parsed.sources[0]?.target, "glm");
  assert.deepEqual(parsed.warnings, ["One unsupported instruction file was ignored."]);
  assert.equal(parsed.limits.maxTotalBytes, 262_144);
});

test("instruction API uses the encoded task-scoped provenance route", async () => {
  const originalFetch = globalThis.fetch;
  let requested = "";
  globalThis.fetch = (async (input) => {
    requested = String(input);
    return new Response(JSON.stringify({
      taskId: "task/one",
      frozen: true,
      ...resolution(),
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const parsed = await getRunInstructions("task/one");
    assert.equal(requested, "/api/runs/task%2Fone/instructions");
    assert.equal(parsed.taskId, "task/one");
    assert.equal(parsed.frozen, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("legacy absence is explicit frozen:false but still validates the normalized protocol", () => {
  const parsed = parseRunInstructionResolution({
    taskId: "legacy:1",
    frozen: false,
    ...resolution(),
  });
  assert.equal(parsed.frozen, false);
  assert.deepEqual(parsed.sources, []);
  assert.throws(
    () => parseRunInstructionResolution({ taskId: "legacy:1", frozen: false }),
    /unsupported instruction snapshot protocol/i,
  );
});

test("instruction view projects a stable broad-to-deep precedence stack", () => {
  const snapshot = resolution({
    sources: [
      source("subtree", 30, { scope: "subtree", appliesTo: "src/server" }),
      source("global", 10, { scope: "user", appliesTo: "*" }),
      source("project-a", 20),
      source("project-b", 20),
    ],
  });
  const view = projectInstructionSnapshot(snapshot);
  assert.deepEqual(view.sources.map((item) => item.id), ["global", "project-a", "project-b", "subtree"]);
  assert.equal(view.totalBytes, 48);
  assert.equal(view.truncatedSources, 0);
  assert.equal(view.hasSources, true);
  assert.deepEqual(snapshot.sources.map((item) => item.id), ["subtree", "global", "project-a", "project-b"]);
});

test("empty snapshots and capture warnings remain honest view states", () => {
  const empty = projectInstructionSnapshot(resolution({
    warnings: ["Global instruction directory was unavailable."],
  }));
  assert.equal(empty.hasSources, false);
  assert.equal(empty.totalBytes, 0);
  assert.deepEqual(empty.warnings, ["Global instruction directory was unavailable."]);

  const bounded = projectInstructionSnapshot(resolution({
    sources: [source("large", 10, { truncated: true, bytes: 65_536 })],
  }));
  assert.equal(bounded.truncatedSources, 1);
});

test("malformed provenance cannot be presented as verified instructions", () => {
  const valid = {
    taskId: "task:1",
    frozen: true,
    ...resolution({ sources: [source("project", 10)] }),
  };
  assert.throws(
    () => parseRunInstructionResolution({ ...valid, digest: "not-a-digest" }),
    /invalid snapshot digest/i,
  );
  assert.throws(
    () => parseRunInstructionResolution({ ...valid, warnings: [""] }),
    /warnings must be non-empty strings/i,
  );
  assert.throws(
    () => parseRunInstructionResolution({ ...valid, sources: [source("same", 1), source("same", 2)] }),
    /source IDs must be unique/i,
  );
});

test("instruction delivery evidence stays chronological in the run timeline", () => {
  const graph: Graph = {
    id: "graph:1",
    name: "Direct",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "coder", type: "model", label: "Coder", config: { provider: "glm", model: "glm-5.3" }, position: { x: 100, y: 0 } },
    ],
    edges: [],
  };
  const delivery: Extract<WsEvent, { type: "instruction-delivery" }> = {
    type: "instruction-delivery",
    nodeId: "coder",
    provider: "glm",
    model: "glm-5.3",
    instructionIds: ["global", "project"],
    digest,
    sourceCount: 2,
    totalBytes: 48,
    truncated: false,
    phase: "prepared",
    reason: "Two applicable frozen sources precede the operator prompt.",
    ts: capturedAt,
  };
  const view = deriveRunView(graph, [
    { type: "node-start", nodeId: "coder", provider: "glm", model: "glm-5.3", ts: capturedAt },
    delivery,
    { type: "text", nodeId: "coder", delta: "Working" },
  ], "running");
  assert.deepEqual(view.timeline.map((item) => item.kind), ["stage", "instruction", "message"]);
  const evidence = view.timeline[1];
  assert.equal(evidence?.kind, "instruction");
  if (evidence?.kind === "instruction") {
    assert.equal(evidence.delivery.provider, "glm");
    assert.deepEqual(evidence.delivery.instructionIds, ["global", "project"]);
    assert.equal(evidence.delivery.digest, digest);
  }
});
