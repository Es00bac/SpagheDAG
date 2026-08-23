import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { graphSha256, registerBuiltinFlowRevisions } from "./flowSteward.js";
import { installDurableStoreForTests } from "./store.js";
import { TEMPLATES } from "./templates.js";
import type { FlowRevision, Graph } from "./types.js";

function builtin(id: string): Graph {
  const graph = TEMPLATES.find((candidate) => candidate.id === id);
  assert.ok(graph?.builtin, `${id} must remain a builtin fixture`);
  return structuredClone(graph);
}

function withStore(run: (store: DurableStore) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-revision-startup-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    run(store);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function authorKind(revision: FlowRevision): string {
  return revision.authoredBy.kind;
}

test("first startup registers a deploy revision for every builtin template", () => {
  withStore((store) => {
    const templates = TEMPLATES.filter((graph) => graph.builtin).map((graph) => structuredClone(graph));
    const registered = registerBuiltinFlowRevisions({ at: 1_000 });

    assert.equal(registered.length, templates.length);
    assert.deepEqual(registered.map((revision) => revision.graphId), templates.map((graph) => graph.id));
    for (const graph of templates) {
      const revisions = store.listFlowRevisions(graph.id, 10);
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0]?.graphSha256, graphSha256(graph));
      assert.equal(authorKind(revisions[0]!), "deploy");
      assert.equal(revisions[0]?.reason, "builtin updated in release");
      assert.deepEqual(revisions[0]?.graph, graph);
    }
  });
});

test("an unchanged second startup appends no builtin revision", () => {
  withStore((store) => {
    const templateIds = TEMPLATES.filter((graph) => graph.builtin).map((graph) => graph.id);
    assert.equal(registerBuiltinFlowRevisions({ at: 1_000 }).length, templateIds.length);
    assert.deepEqual(registerBuiltinFlowRevisions({ at: 2_000 }), []);
    for (const graphId of templateIds) assert.equal(store.listFlowRevisions(graphId, 10).length, 1);
  });
});

test("a builtin structural digest change appends exactly one deploy revision", () => {
  withStore((store) => {
    const direct = builtin("direct");
    const balanced = builtin("balanced-production");
    registerBuiltinFlowRevisions({ templates: [direct, balanced], at: 1_000 });

    const changed = structuredClone(balanced);
    changed.nodes[0]!.label = `${changed.nodes[0]!.label} · release revision`;
    const registered = registerBuiltinFlowRevisions({ templates: [direct, changed], at: 2_000 });

    assert.equal(registered.length, 1);
    assert.equal(registered[0]?.graphId, balanced.id);
    assert.equal(registered[0]?.graphSha256, graphSha256(changed));
    assert.equal(authorKind(registered[0]!), "deploy");
    assert.equal(store.listFlowRevisions(direct.id, 10).length, 1);
    assert.equal(store.listFlowRevisions(balanced.id, 10).length, 2);
  });
});

test("the deploy-author migration preserves legacy revisions and admits a builtin update", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-flow-revision-migration-"));
  const database = path.join(directory, "state.sqlite");
  const direct = builtin("direct");
  const legacyRevision: FlowRevision = {
    revisionId: "flowrev_legacy_operator",
    graphId: direct.id,
    scope: "global",
    authoredBy: { kind: "operator" },
    patchSummary: "legacy baseline",
    graphSha256: graphSha256(direct),
    graph: direct,
    createdAt: 100,
  };
  const legacy = new DatabaseSync(database);
  legacy.exec(`
    CREATE TABLE flow_revisions (
      revision_id TEXT PRIMARY KEY,
      graph_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('global','project')),
      project_id TEXT,
      authored_kind TEXT NOT NULL CHECK (authored_kind IN ('operator','steward','designer')),
      task_id TEXT,
      graph_sha256 TEXT NOT NULL,
      record_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  legacy.prepare(`
    INSERT INTO flow_revisions(
      revision_id, graph_id, scope, project_id, authored_kind, task_id,
      graph_sha256, record_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    legacyRevision.revisionId,
    legacyRevision.graphId,
    legacyRevision.scope,
    null,
    legacyRevision.authoredBy.kind,
    null,
    legacyRevision.graphSha256,
    JSON.stringify(legacyRevision),
    legacyRevision.createdAt,
  );
  legacy.close();

  const store = new DurableStore(database);
  const restore = installDurableStoreForTests(store);
  try {
    assert.deepEqual(store.listFlowRevisions(direct.id, 10), [legacyRevision]);
    const changed = structuredClone(direct);
    changed.name = `${changed.name} release revision`;
    const registered = registerBuiltinFlowRevisions({ templates: [changed], at: 200 });
    assert.equal(registered.length, 1);
    assert.equal(registered[0]?.authoredBy.kind, "deploy");
    assert.equal(store.listFlowRevisions(direct.id, 10).length, 2);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
