import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AutomationProcessLock } from "./automationProcessLock.js";

test("automation lifetime lock excludes a second owner and releases by token", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-lock-"));
  const first = new AutomationProcessLock(directory);
  const second = new AutomationProcessLock(directory);
  try {
    first.acquire(100);
    assert.throws(() => second.acquire(101), /automation_process_lock_held/);
    assert.equal(first.release(), true);
    second.acquire(102);
    assert.equal(second.release(), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("automation lifetime lock fails closed on invalid or partial owner bytes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-automation-lock-invalid-"));
  const lockPath = path.join(directory, ".automation-scheduler.lock");
  fs.writeFileSync(lockPath, "{partial", { mode: 0o600 });
  try {
    assert.throws(
      () => new AutomationProcessLock(directory).acquire(100),
      /automation_process_lock_invalid/,
    );
    assert.equal(fs.readFileSync(lockPath, "utf8"), "{partial");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
