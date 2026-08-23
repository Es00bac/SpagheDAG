import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import { projectForRun, projects, registerProject, updateProject } from "./projects.js";
import { installDurableStoreForTests } from "./store.js";

test("trusted projects use immutable canonical roots and durable lifecycle metadata", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-project-"));
  const root = path.join(temp, "workspace");
  fs.mkdirSync(root);
  const durable = new DurableStore(path.join(temp, "state.sqlite"));
  const restore = installDurableStoreForTests(durable);
  try {
    assert.throws(
      () => registerProject({ root, trusted: false }),
      /explicitly trusted/,
    );
    assert.throws(
      () => registerProject({ root: "workspace", trusted: true }),
      /absolute path/,
    );

    const created = registerProject({
      root,
      name: "Example workspace",
      trusted: true,
      isolation: "git-worktree",
      defaultGraphId: "adaptive-long-horizon",
    });
    assert.equal(created.root, fs.realpathSync(root));
    assert.equal(created.trust, "trusted");
    assert.equal(created.isolation, "git-worktree");
    assert.equal(projectForRun(created.id).root, created.root);

    const reopened = registerProject({ root, trusted: true });
    assert.equal(reopened.id, created.id, "registering the same canonical root must not duplicate it");
    assert.equal(projects().length, 1);

    const archived = updateProject(created.id, { archived: true, pinned: true });
    assert.equal(archived?.root, created.root);
    assert.equal(projects().length, 0);
    assert.equal(projects(true)[0]?.pinned, true);
    assert.throws(() => projectForRun(created.id), /archived/);
  } finally {
    restore();
    durable.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
