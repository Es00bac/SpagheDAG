import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TerminalManager } from "./terminalManager.js";

test("operator terminal keeps a live PTY session and streams cursor-based output", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-terminal-"));
  const manager = new TerminalManager();
  try {
    const created = manager.create(workspace, 80, 24);
    manager.write(created.id, "pwd\n");
    const deadline = Date.now() + 4_000;
    let cursor = created.cursor;
    let output = created.data;
    while (!output.includes(workspace) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const next = manager.snapshot(created.id, cursor);
      cursor = next.cursor;
      output += next.data;
    }
    assert.match(output, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    manager.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
