import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

interface LockOwner {
  protocol: "spaghedag.automation-process-lock";
  version: 1;
  pid: number;
  platform: NodeJS.Platform;
  processStartIdentity?: string;
  token: string;
  createdAt: number;
}

function processStartIdentity(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closing = raw.lastIndexOf(")");
    if (closing < 0) return undefined;
    return raw.slice(closing + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function readOwner(file: string): LockOwner | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LockOwner>;
    return value.protocol === "spaghedag.automation-process-lock"
      && value.version === 1
      && Number.isSafeInteger(value.pid)
      && typeof value.platform === "string"
      && typeof value.token === "string"
      && Number.isSafeInteger(value.createdAt)
      ? value as LockOwner
      : undefined;
  } catch {
    return undefined;
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerIsAlive(owner: LockOwner): boolean {
  if (owner.platform === "linux" && owner.processStartIdentity) {
    return processStartIdentity(owner.pid) === owner.processStartIdentity;
  }
  // Other platforms do not expose Linux start ticks through Node. Treat any
  // live PID as the owner (including a reused PID) and fail closed; this may
  // require operator cleanup but can never permit two writers.
  return processExists(owner.pid);
}

export class AutomationProcessLock {
  private readonly file: string;
  private owner?: LockOwner;

  constructor(dataDirectory: string) {
    this.file = path.join(dataDirectory, ".automation-scheduler.lock");
  }

  acquire(at = Date.now()): LockOwner {
    if (this.owner) return this.owner;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const owner: LockOwner = {
      protocol: "spaghedag.automation-process-lock",
      version: 1,
      pid: process.pid,
      platform: process.platform,
      ...(processStartIdentity(process.pid) ? { processStartIdentity: processStartIdentity(process.pid) } : {}),
      token: crypto.randomUUID(),
      createdAt: at,
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = `${this.file}.candidate-${owner.token}-${attempt}`;
      fs.writeFileSync(candidate, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
      try {
        // Hard-link publication is atomic: contenders can only observe the
        // complete immutable owner bytes, never mkdir-without-owner state.
        fs.linkSync(candidate, this.file);
        fs.unlinkSync(candidate);
        this.owner = owner;
        return owner;
      } catch (error) {
        try { fs.unlinkSync(candidate); } catch { /* best effort */ }
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const existing = readOwner(this.file);
      // Invalid/partial ownership is never safe to steal automatically.
      if (!existing) throw new Error("automation_process_lock_invalid");
      if (ownerIsAlive(existing)) throw new Error("automation_process_lock_held");
      const quarantine = `${this.file}.stale-${owner.token}-${attempt}`;
      try {
        fs.renameSync(this.file, quarantine);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      fs.unlinkSync(quarantine);
    }
    throw new Error("automation_process_lock_contended");
  }

  release(): boolean {
    const owner = this.owner;
    if (!owner) return false;
    const durable = readOwner(this.file);
    if (!durable || durable.token !== owner.token) {
      this.owner = undefined;
      return false;
    }
    fs.unlinkSync(this.file);
    this.owner = undefined;
    return true;
  }
}
