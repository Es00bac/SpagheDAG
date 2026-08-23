import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AcpClientResources,
  isReadOnlyTerminalRequest,
  workspacePath,
} from "./clientResources.js";

test("ACP client file resources stay inside the workspace and support line ranges", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-files-"));
  const outside = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-outside-"));
  const resources = new AcpClientResources();
  try {
    fs.writeFileSync(path.join(workspace, "source.txt"), "one\ntwo\nthree\n", "utf8");
    assert.deepEqual(
      resources.readTextFile(workspace, {
        sessionId: "session",
        path: path.join(workspace, "source.txt"),
        line: 2,
        limit: 1,
      }),
      { content: "two" },
    );
    resources.writeTextFile(workspace, {
      sessionId: "session",
      path: path.join(workspace, "nested", "result.txt"),
      content: "written",
    });
    assert.equal(fs.readFileSync(path.join(workspace, "nested", "result.txt"), "utf8"), "written");
    const probe = resources.probeTextWrite(workspace, {
      sessionId: "session",
      path: path.join(workspace, "nested", "result.txt"),
      content: "replacement",
    });
    assert.equal(probe.path, path.join("nested", "result.txt"));
    assert.equal(probe.beforeExists, true);
    assert.match(probe.beforeSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.match(probe.desiredSha256, /^[0-9a-f]{64}$/);
    assert.notEqual(probe.beforeSha256, probe.desiredSha256);
    assert.throws(() => workspacePath(workspace, path.join(outside, "escape.txt")), /outside/);
    fs.symlinkSync(outside, path.join(workspace, "escape"));
    assert.throws(() => workspacePath(workspace, path.join(workspace, "escape", "file.txt")), /symlink/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("ACP client terminal captures output, reports exit, and truncates at UTF-8 boundaries", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "spaghedag-acp-terminal-"));
  const resources = new AcpClientResources();
  try {
    const { terminalId } = resources.createTerminal(workspace, {
      sessionId: "session",
      command: process.execPath,
      args: ["-e", "process.stdout.write('prefix-🙂🙂🙂')"],
      cwd: workspace,
      outputByteLimit: 9,
    });
    assert.deepEqual(await resources.waitForTerminalExit({ sessionId: "session", terminalId }), {
      exitCode: 0,
      signal: null,
    });
    const output = resources.terminalOutput({ sessionId: "session", terminalId });
    assert.equal(output.truncated, true);
    assert.equal(output.output, "🙂🙂");
    assert.deepEqual(output.exitStatus, { exitCode: 0, signal: null });
    assert.deepEqual(resources.releaseTerminal({ sessionId: "session", terminalId }), {});
    assert.throws(
      () => resources.terminalOutput({ sessionId: "session", terminalId }),
      /Unknown ACP terminal/,
    );
  } finally {
    resources.releaseSession("session");
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("ACP client distinguishes read-only terminal calls from possible mutations", () => {
  const request = (command: string) => ({
    sessionId: "session",
    command: "bash",
    args: ["-lc", command],
    cwd: "/workspace",
  });
  assert.equal(isReadOnlyTerminalRequest(request("pwd && test -f package.json && echo OK")), true);
  assert.equal(isReadOnlyTerminalRequest(request("cd '/workspace' && pwd")), true);
  assert.equal(isReadOnlyTerminalRequest(request("cd /tmp && pwd")), false);
  assert.equal(isReadOnlyTerminalRequest(request("git status --short")), true);
  assert.equal(isReadOnlyTerminalRequest(request("find . -maxdepth 2 -type f")), true);
  assert.equal(isReadOnlyTerminalRequest(request("printf test > proof.txt")), false);
  assert.equal(isReadOnlyTerminalRequest(request("rm -f proof.txt")), false);
  assert.equal(isReadOnlyTerminalRequest(request("node -e 'require(\"fs\").writeFileSync(\"x\",\"y\")'")), false);
  assert.equal(isReadOnlyTerminalRequest(request("git commit -am test")), false);
  assert.equal(isReadOnlyTerminalRequest(request("find . -delete")), false);
});
