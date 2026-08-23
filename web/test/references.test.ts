import assert from "node:assert/strict";
import test from "node:test";
import { parseRunReferencesResponse } from "../src/api";
import {
  filterReferenceSuggestions,
  findReferenceTrigger,
  mergeComposerReference,
  readableReferenceSize,
  readyReferenceDescriptors,
  removeReferenceTrigger,
  taskSuggestion,
  workspaceEntrySuggestion,
  type ComposerReference,
} from "../src/references";
import type { TaskReferenceInput } from "../src/types";

const referenceId = "123e4567-e89b-42d3-a456-426614174010";

test("at-sign reference triggers track the caret without treating email text as context", () => {
  assert.deepEqual(findReferenceTrigger("Review @src/rou", 15), {
    start: 7,
    end: 15,
    query: "src/rou",
  });
  assert.deepEqual(findReferenceTrigger("(@diff", 6), {
    start: 1,
    end: 6,
    query: "diff",
  });
  assert.equal(findReferenceTrigger("person@example.com", 18), undefined);
  assert.equal(removeReferenceTrigger("Review @src/rou carefully", { start: 7, end: 15, query: "src/rou" }), "Review  carefully");
});

test("reference suggestions are typed, searchable, and describe bounded folders", () => {
  const file = workspaceEntrySuggestion({ name: "router.ts", path: "src/router.ts", type: "file", size: 2048 }, "project:1", "Bound project");
  const folder = workspaceEntrySuggestion({ name: "src", path: "src", type: "directory" }, "project:1", "Bound project");
  const task = taskSuggestion({ id: "task:1", title: "Repair scheduler", status: "ok" });
  assert.equal(file.descriptor?.type, "project_file");
  assert.equal(folder.descriptor?.type, "project_folder");
  assert.match(folder.provenance, /bounded manifest/i);
  assert.equal(filterReferenceSuggestions([task, folder, file], "router")[0]?.label, "src/router.ts");
  assert.equal(readableReferenceSize(2048), "2.0 KB");
});

test("wire descriptors omit failed uploads and deduplicate semantic context", () => {
  const first: TaskReferenceInput = {
    id: referenceId,
    type: "git_diff",
    projectId: "project:1",
    mode: "both",
    paths: ["b.ts", "a.ts"],
  };
  const duplicate: TaskReferenceInput = {
    ...first,
    id: "123e4567-e89b-42d3-a456-426614174011",
    paths: ["a.ts", "b.ts"],
  };
  const ready: ComposerReference = {
    id: first.id,
    kind: first.type,
    label: "Current Git diff",
    provenance: "Bound project",
    state: "ready",
    descriptor: first,
  };
  const failed: ComposerReference = {
    id: "123e4567-e89b-42d3-a456-426614174012",
    kind: "upload",
    label: "screen.png",
    provenance: "Local image",
    state: "error",
    error: "server lacks upload route",
  };
  assert.equal(mergeComposerReference([ready], { ...ready, id: duplicate.id, descriptor: duplicate }).length, 1);
  assert.deepEqual(readyReferenceDescriptors([ready, failed]), [first]);
  assert.doesNotMatch(JSON.stringify(readyReferenceDescriptors([ready, failed])), /data:|base64|screen\.png/);
});

test("resolved context ledger validation fails closed on malformed server responses", () => {
  const record = {
    id: referenceId,
    type: "project_folder",
    label: "src",
    taskId: "task:1",
    association: { associationId: "association:1", kind: "task_start" },
    provenance: { type: "project_folder", scope: "project", projectId: "project:1", path: "src" },
    snapshot: {
      sha256: "a".repeat(64),
      size: 1024,
      binary: false,
      truncated: false,
      storage: "manifest",
      capturedAt: 100,
      itemCount: 4,
    },
    deliveryPolicy: { textFallback: "manifest", acpEligible: "embedded_context" },
  };
  assert.deepEqual(parseRunReferencesResponse({ references: [record] }), [record]);
  assert.throws(() => parseRunReferencesResponse({}), /invalid task context ledger/);
  assert.throws(() => parseRunReferencesResponse({ references: [{ ...record, snapshot: {} }] }), /invalid task context ledger entry/);
});
