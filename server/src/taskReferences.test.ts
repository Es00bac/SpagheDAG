import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ATTACHMENTS_DIR, RUNS_DIR } from "./config.js";
import { DurableStore } from "./durableStore.js";
import {
  appendTaskEvent,
  installDurableStoreForTests,
  listRuns,
  listTaskReferences,
  saveProject,
  saveRun,
} from "./store.js";
import {
  buildAcpReferenceBlocks,
  buildTextReferenceContext,
  ingestUpload,
  referenceNeedsVision,
  resolveTaskReferences,
  taskReferenceView,
} from "./taskReferences.js";
import type { Graph, ProjectRecord, RunRecord, TaskReferenceAssociation } from "./types.js";

const GRAPH: Graph = {
  id: "test",
  name: "Test",
  nodes: [],
  edges: [],
};

function project(id: string, root: string): ProjectRecord {
  return {
    id,
    name: id,
    root,
    trust: "trusted",
    trustedAt: 1,
    isolation: "shared",
    color: "#000000",
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
}

function run(id: string, cwd: string): RunRecord {
  return {
    id,
    graphId: GRAPH.id,
    graph: GRAPH,
    prompt: "Prior task prompt with api_key=super-secret-value",
    cwd,
    status: "ok",
    events: [],
    finalOutput: "Safe final output",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
    endedAt: 2,
  };
}

test("typed references are immutable, root-contained, redacted, and metadata-only over APIs", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-references-"));
  const workspace = path.join(temporary, "workspace");
  const outside = path.join(temporary, "outside");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "node_modules", "package"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(workspace, "src", "index.ts"), "export const ready = true;\n");
  fs.writeFileSync(path.join(workspace, "node_modules", "package", "index.js"), "ignored\n");
  fs.writeFileSync(path.join(workspace, ".env"), "TOKEN=never-list-this-name\n");
  fs.writeFileSync(path.join(outside, "private.txt"), "private\n");
  fs.symlinkSync(outside, path.join(workspace, "escape"));
  const durable = new DurableStore(path.join(temporary, "state.sqlite"));
  const restore = installDurableStoreForTests(durable);
  try {
    const projectId = "project-one";
    saveProject(project(projectId, workspace));
    const priorTaskId = randomUUID();
    saveRun(run(priorTaskId, workspace));
    assert.equal(
      fs.existsSync(path.join(RUNS_DIR, `${priorTaskId}.json`)),
      false,
      "a temporary durable store must not mirror test runs into production data/runs",
    );
    assert.deepEqual(
      listRuns().map((candidate) => candidate.id),
      [priorTaskId],
      "a temporary durable store must not merge production legacy runs into the test view",
    );
    appendTaskEvent(priorTaskId, {
      type: "tool-call",
      nodeId: "agent",
      sessionId: "session",
      toolCall: { rawInput: { password: "do-not-cross" } },
    });
    appendTaskEvent(priorTaskId, {
      type: "run-end",
      status: "ok",
      finalOutput: "Finished without secrets",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
    });

    const taskId = randomUUID();
    const association: TaskReferenceAssociation = {
      associationId: randomUUID(),
      kind: "task_start",
    };
    const records = resolveTaskReferences({ taskId, cwd: workspace, projectId, association }, [
      { id: randomUUID(), type: "project_file", path: "src/index.ts" },
      { id: randomUUID(), type: "project_folder", path: "src" },
      { id: randomUUID(), type: "task_event", taskId: priorTaskId },
    ]);
    assert.equal(records.length, 3);
    assert.equal(listTaskReferences(taskId).length, 3);
    const file = records.find((record) => record.type === "project_file")!;
    assert.equal(file.snapshot.sha256.length, 64);
    assert.equal(file.provenance.type, "project_file");
    assert.equal(file.provenance.type === "project_file" ? file.provenance.path : "", "src/index.ts");
    const folder = records.find((record) => record.type === "project_folder")!;
    assert.equal(folder.snapshot.storage, "manifest");
    assert.equal(folder.snapshot.itemCount, 1);
    const prior = records.find((record) => record.type === "task_event")!;
    assert.doesNotMatch(prior.content?.kind === "text" ? prior.content.text : "", /super-secret-value|do-not-cross/);
    assert.match(prior.content?.kind === "text" ? prior.content.text : "", /Finished without secrets/);

    const views = records.map(taskReferenceView);
    const publicJson = JSON.stringify(views);
    assert.ok(views.every((view) => !Object.hasOwn(view, "content")));
    assert.doesNotMatch(publicJson, /export const ready|private|super-secret-value/);
    assert.doesNotMatch(publicJson, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.throws(
      () => resolveTaskReferences({ taskId: randomUUID(), cwd: workspace, projectId, association }, [
        { id: randomUUID(), type: "project_file", path: "escape/private.txt" },
      ]),
      /symlink/,
    );
    assert.throws(
      () => resolveTaskReferences({ taskId: randomUUID(), cwd: workspace, projectId, association }, [
        { id: randomUUID(), type: "project_file", projectId: "another-project", path: "src/index.ts" },
      ]),
      /must match/,
    );
    const fallback = buildTextReferenceContext(records, 256);
    assert.equal(fallback.plans.length, 3);
    assert.match(fallback.text, /Resolved task references/);

    const rootManifest = resolveTaskReferences({ taskId: randomUUID(), cwd: workspace, projectId, association }, [
      { id: randomUUID(), type: "project_folder", path: "." },
    ])[0]!;
    const rootManifestText = rootManifest.content?.kind === "text" ? rootManifest.content.text : "";
    assert.match(rootManifestText, /"excludedDirectories": 1/);
    assert.match(rootManifestText, /"redactedEntries": 1/);
    assert.match(rootManifestText, /src\/index\.ts/);
    assert.doesNotMatch(rootManifestText, /node_modules|\.env|never-list/);

    const continuingTaskId = randomUUID();
    saveRun(run(continuingTaskId, workspace));
    assert.equal(fs.existsSync(path.join(RUNS_DIR, `${continuingTaskId}.json`)), false);
    assert.deepEqual(
      new Set(listRuns().map((candidate) => candidate.id)),
      new Set([priorTaskId, continuingTaskId]),
    );
    appendTaskEvent(continuingTaskId, {
      type: "agent-turn-end",
      nodeId: "agent",
      status: "ok",
      output: "Durable output before continuation",
      usage: { inputTokens: 1, outputTokens: 1 },
      durationMs: 1,
    });
    const selfSnapshot = resolveTaskReferences({
      taskId: continuingTaskId,
      cwd: workspace,
      association: { associationId: randomUUID(), kind: "turn_continue", nodeId: "agent" },
    }, [{ id: randomUUID(), type: "task_event", taskId: continuingTaskId }])[0]!;
    assert.equal(selfSnapshot.provenance.type === "task_event" ? selfSnapshot.provenance.toSeq : -1, 1);
    appendTaskEvent(continuingTaskId, { type: "text", nodeId: "agent", delta: "later" });
    assert.equal(selfSnapshot.provenance.type === "task_event" ? selfSnapshot.provenance.toSeq : -1, 1);
    assert.match(selfSnapshot.content?.kind === "text" ? selfSnapshot.content.text : "", /Durable output before continuation/);
  } finally {
    restore();
    durable.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("uploads replay by client UUID and only verified media becomes a native ACP block", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-upload-"));
  const durable = new DurableStore(path.join(temporary, "state.sqlite"));
  const restore = installDurableStoreForTests(durable);
  const taskId = randomUUID();
  const uploadId = randomUUID();
  const spoofId = randomUUID();
  const textId = randomUUID();
  // Complete 1x1 PNG, not merely an extension/header assertion.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1cAAAAASUVORK5CYII=", "base64");
  const createdHashes: string[] = [];
  try {
    const first = ingestUpload({ uploadId, name: "pixel%20one.png", mimeType: "image/png", bytes: png, at: 10 });
    createdHashes.push(first.record.sha256);
    assert.equal(first.replayed, false);
    assert.equal(first.record.name, "pixel one.png");
    const replay = ingestUpload({ uploadId, name: "pixel%20one.png", mimeType: "image/png", bytes: png, at: 20 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.record.createdAt, 10);
    assert.throws(
      () => ingestUpload({ uploadId, name: "pixel%20one.png", mimeType: "image/png", bytes: Buffer.from("different") }),
      /already bound/,
    );
    const spoof = Buffer.from("not a png\0");
    const spoofed = ingestUpload({ uploadId: spoofId, name: "spoof.png", mimeType: "image/png", bytes: spoof });
    createdHashes.push(spoofed.record.sha256);
    const textUpload = ingestUpload({
      uploadId: textId,
      name: "notes.txt",
      mimeType: "text/plain; charset=utf-8",
      bytes: Buffer.from("typed upload context\n"),
    });
    createdHashes.push(textUpload.record.sha256);
    assert.equal(textUpload.record.mimeType, "text/plain");

    const association: TaskReferenceAssociation = { associationId: randomUUID(), kind: "task_start" };
    const records = resolveTaskReferences({ taskId, cwd: temporary, association }, [
      { id: randomUUID(), type: "upload", uploadId },
      { id: randomUUID(), type: "upload", uploadId: spoofId },
      { id: randomUUID(), type: "upload", uploadId: textId },
    ]);
    assert.equal(referenceNeedsVision(records), true);
    const prepared = buildAcpReferenceBlocks(records, { image: true });
    assert.equal(prepared.blocks.filter((block) => block.type === "image").length, 1);
    assert.equal(prepared.plans.filter((plan) => plan.mode === "native_image").length, 1);
    assert.equal(prepared.plans.filter((plan) => plan.mode === "resource_link").length, 1);
    const embedded = buildAcpReferenceBlocks(records, { image: true, embeddedContext: true });
    assert.equal(embedded.blocks.filter((block) => block.type === "resource").length, 1);
    assert.doesNotMatch(JSON.stringify(records.map(taskReferenceView)), /iVBOR|base64|data:/);
  } finally {
    restore();
    durable.close();
    for (const hash of createdHashes) {
      const target = path.join(ATTACHMENTS_DIR, "blobs", hash);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("Git diff references reject configured filters without executing them", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-reference-filter-"));
  const workspace = path.join(temporary, "workspace");
  const marker = path.join(workspace, "filter-ran");
  const driver = path.join(workspace, "filter-driver.sh");
  fs.mkdirSync(workspace);
  const durable = new DurableStore(path.join(temporary, "state.sqlite"));
  const restore = installDurableStoreForTests(durable);
  try {
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: workspace });
    execFileSync("git", ["config", "user.name", "SpagheDAG Test"], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "before\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workspace });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: workspace });
    fs.writeFileSync(driver, "#!/bin/sh\nprintf ran > \"$1\"\ncat\n");
    fs.chmodSync(driver, 0o755);
    fs.writeFileSync(path.join(workspace, ".gitattributes"), "tracked.txt filter=adversarial\n");
    execFileSync("git", ["config", "filter.adversarial.clean", `${driver} ${marker}`], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "after\n");
    const projectId = "filter-project";
    saveProject(project(projectId, workspace));
    assert.throws(
      () => resolveTaskReferences({
        taskId: randomUUID(),
        cwd: workspace,
        projectId,
        association: { associationId: randomUUID(), kind: "task_start" },
      }, [{ id: randomUUID(), type: "git_diff", mode: "working", paths: ["tracked.txt"] }]),
      /Git filter attributes are disabled/,
    );
    assert.equal(fs.existsSync(marker), false);
  } finally {
    restore();
    durable.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
