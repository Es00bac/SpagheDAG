import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getWorkspaceChanges,
  getWorkspaceDiff,
  listWorkspace,
  readWorkspaceFile,
} from "./workspaceTools.js";

test("workspace browser lists and reads files without leaving its root", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-workspace-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-outside-"));
  try {
    fs.mkdirSync(path.join(workspace, "src"));
    fs.writeFileSync(path.join(workspace, "src", "index.ts"), "export const ready = true;\n");
    fs.symlinkSync(outside, path.join(workspace, "escape"));
    const tree = listWorkspace(workspace, "");
    assert.equal(tree.root, workspace);
    assert.deepEqual(tree.entries.map((entry) => entry.name), ["src", "escape"]);
    const file = readWorkspaceFile(workspace, "src/index.ts");
    assert.equal(file.content, "export const ready = true;\n");
    assert.throws(() => readWorkspaceFile(workspace, "escape/private.txt"), /symlink/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("Git changes and per-file diff include tracked and untracked work", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: workspace });
    execFileSync("git", ["config", "user.name", "SpagheDAG Test"], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "before\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workspace });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "after\n");
    fs.writeFileSync(path.join(workspace, "new.txt"), "new file\n");

    const changes = await getWorkspaceChanges(workspace);
    assert.deepEqual(changes.files.map((change) => change.path).sort(), ["new.txt", "tracked.txt"]);
    const tracked = await getWorkspaceDiff(workspace, "tracked.txt");
    assert.match(tracked.patch, /-before/);
    assert.match(tracked.patch, /\+after/);
    const untracked = await getWorkspaceDiff(workspace, "new.txt");
    assert.match(untracked.patch, /new file mode/);
    assert.match(untracked.patch, /\+new file/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("legacy workspace Git reads reject configured filters without executing them", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-workspace-filter-"));
  const marker = path.join(workspace, "filter-ran");
  const driver = path.join(workspace, "filter-driver.sh");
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

    const changes = await getWorkspaceChanges(workspace);
    assert.match(changes.error ?? "", /Git filter attributes are disabled/);
    await assert.rejects(() => getWorkspaceDiff(workspace, "tracked.txt"), /Git filter attributes are disabled/);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
