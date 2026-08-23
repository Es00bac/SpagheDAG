import assert from "node:assert/strict";
import test from "node:test";
import {
  createComposerDraftRecord,
  emptyComposerDraftState,
  freshDraftKey,
  prepareComposerDraftState,
  settleComposerSteerDraftState,
  taskDraftKey,
} from "../src/taskDrafts";
import type { ComposerReference } from "../src/references";

test("composer draft keys isolate every task and fresh workspace", () => {
  assert.equal(taskDraftKey("task/a"), "task:task/a");
  assert.equal(freshDraftKey("project:a", "/ignored"), "fresh:project:project:a");
  assert.equal(freshDraftKey(undefined, "/work/a"), "fresh:workspace:/work/a");
  assert.notEqual(taskDraftKey("task/a"), taskDraftKey("task/b"));
  assert.notEqual(freshDraftKey("project:a"), freshDraftKey("project:b"));
});

test("durable draft snapshots preserve staged policy and lock but never unfinished local bytes", () => {
  const uploading: ComposerReference = {
    id: "reference-1",
    kind: "upload",
    label: "screen.png",
    provenance: "Local file",
    state: "uploading",
    retryFile: {} as File,
    uploadId: "upload-1",
  };
  const prepared = prepareComposerDraftState({
    text: "Queue this exact prompt",
    references: [uploading],
    extensions: [{
      extensionId: `ext_${"a".repeat(64)}`,
      kind: "skill",
      name: "review",
      argsRaw: "--strict",
      catalogDigest: "b".repeat(64),
    }],
    implicitPolicy: "deny",
    mcpSelection: { mode: "explicit", serverIds: ["123e4567-e89b-42d3-a456-426614174099"], expectedCatalogDigest: "c".repeat(64) },
    pluginSelection: { mode: "explicit", pluginIds: ["123e4567-e89b-42d3-a456-426614174098"], expectedCatalogDigest: "d".repeat(64) },
    delivery: { mode: "queue" },
    lock: {
      commandId: "123e4567-e89b-42d3-a456-426614174000",
      taskId: "task/a",
      intentType: "task.start",
      createdAt: 123,
    },
  });
  assert.equal(prepared.references[0]?.state, "error");
  assert.equal(prepared.references[0]?.retryFile, undefined);
  assert.match(prepared.references[0]?.error ?? "", /attach/i);
  assert.equal(prepared.implicitPolicy, "deny");
  assert.deepEqual(prepared.mcpSelection, { mode: "explicit", serverIds: ["123e4567-e89b-42d3-a456-426614174099"], expectedCatalogDigest: "c".repeat(64) });
  assert.deepEqual(prepared.pluginSelection, { mode: "explicit", pluginIds: ["123e4567-e89b-42d3-a456-426614174098"], expectedCatalogDigest: "d".repeat(64) });
  assert.equal(prepared.lock?.intentType, "task.start");
  assert.deepEqual(prepared.delivery, { mode: "queue" });
});

test("draft records are versioned and empty state is safe for a confirmed receipt", () => {
  const record = createComposerDraftRecord("task:task/a", {
    ...emptyComposerDraftState(),
    text: "kept",
  }, 456);
  assert.deepEqual(record, {
    key: "task:task/a",
    version: 1,
    updatedAt: 456,
    text: "kept",
    references: [],
    extensions: [],
    implicitPolicy: "allow",
    mcpSelection: { mode: "enabled" },
    pluginSelection: { mode: "none" },
    delivery: { mode: "queue" },
  });
});

test("an exact steer receipt consumes only text and never queued-turn payload", () => {
  const commandId = "123e4567-e89b-42d3-a456-426614174000";
  const state = prepareComposerDraftState({
    ...emptyComposerDraftState(),
    text: "Exact raw text",
    implicitPolicy: "allow",
    delivery: {
      mode: "steer",
      turnId: "123e4567-e89b-42d3-a456-426614174001",
      nodeId: "coder/main",
    },
    lock: {
      commandId,
      taskId: "task/a",
      intentType: "turn.steer",
      turnId: "123e4567-e89b-42d3-a456-426614174001",
      nodeId: "coder/main",
      createdAt: 123,
    },
  });
  const applied = settleComposerSteerDraftState(state, commandId, "applied");
  assert.equal(applied.text, "");
  assert.equal(applied.lock, undefined);
  assert.equal(applied.implicitPolicy, "allow");
  assert.deepEqual(applied.delivery, state.delivery);

  const rejected = settleComposerSteerDraftState(state, commandId, "rejected");
  assert.equal(rejected.text, "Exact raw text");
  assert.equal(rejected.lock, undefined);
  assert.deepEqual(rejected.delivery, state.delivery);

  const unrelated = settleComposerSteerDraftState(state, "123e4567-e89b-42d3-a456-426614174099", "applied");
  assert.equal(unrelated.text, "Exact raw text");
  assert.equal(unrelated.lock?.commandId, commandId);
});
