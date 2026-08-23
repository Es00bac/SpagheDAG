import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { RunRequest, RunResult, Usage } from "../types.js";

export interface Provider {
  id: string;
  models: string[];
  run(req: RunRequest): Promise<RunResult>;
}

// Provider-wide quota/rate signatures. These are intentionally narrower than
// generic execution limits: an unrelated warning such as "query time exceeded
// threshold" must never put an otherwise healthy provider on cooldown.
const PROVIDER_USAGE_LIMIT_PATTERNS = [
  /rate.?limit/i,
  /usage.?limit/i,
  /5-?hour/i,
  /weekly limit/i,
  /\bquota\b/i,
  /\b429\b/,
  /(?:insufficient|exhausted|out of)\s+(?:credits?|quota)/i,
  /(?:credits?|quota|usage|spending|billing).{0,48}(?:exceeded|exhausted|reached)/i,
  /(?:exceeded|exhausted|reached).{0,48}(?:credits?|quota|usage|spending|billing)/i,
];

// A turn can also stop because its own output/context budget was reached. It
// is still a limit result for graph routing, but it says nothing about the
// provider's availability and must not trigger a scheduler-wide cooldown.
const TURN_LIMIT_PATTERNS = [
  /\bmax[_ -]?tokens\b/i,
  /\bcontext[_ -]?(?:length|window)(?:\b|_)/i,
  /\btoken (?:budget|limit)\b/i,
  /\btoo many tokens\b/i,
];

export function detectProviderUsageLimit(text: string): boolean {
  return PROVIDER_USAGE_LIMIT_PATTERNS.some((re) => re.test(text));
}

export function detectLimit(text: string): boolean {
  return detectProviderUsageLimit(text) || TURN_LIMIT_PATTERNS.some((re) => re.test(text));
}

export interface SpawnSpec {
  cmd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  // Prompt transport: argv appends to args; stdin writes and closes stdin.
  promptVia: "argv" | "stdin";
  prompt: string;
  signal: AbortSignal;
}

export interface Spawned {
  proc: ChildProcess;
  lines: AsyncIterableIterator<{ stream: "stdout" | "stderr"; line: string }>;
  done: Promise<{ code: number | null; stderrTail: string; killed: boolean }>;
}

/**
 * Spawn a CLI headless, kill the whole process tree on AbortSignal.
 * NOTE: all these CLIs are single processes for `exec`/`-p` mode, but we kill
 * the process group (detached) to be safe so orphaned helpers die too.
 */
export function spawnCli(spec: SpawnSpec): Spawned {
  const proc = spawn(spec.cmd, [...spec.args], {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });

  let killed = false;
  const killTree = (): void => {
    if (proc.pid == null || proc.killed) return;
    killed = true;
    try {
      // Negative pid => whole group.
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {
        /* already dead */
      }
    }
    // Escalate if SIGTERM is ignored (e.g. CLI mid-tool-call).
    const timer = setTimeout(() => {
      if (proc.pid != null) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* already dead */
          }
        }
      }
    }, 3000);
    timer.unref();
  };

  if (spec.signal.aborted) killTree();
  else spec.signal.addEventListener("abort", killTree, { once: true });

  if (spec.promptVia === "stdin") {
    proc.stdin.write(spec.prompt);
  }
  proc.stdin.end();

  // Merge stdout/stderr into one ordered line stream.
  const queue: Array<{ stream: "stdout" | "stderr"; line: string }> = [];
  let waiter: (() => void) | undefined;
  let closed = 0;
  const push = (stream: "stdout" | "stderr", line: string): void => {
    queue.push({ stream, line });
    waiter?.();
  };

  for (const [stream, fd] of [
    ["stdout", proc.stdout],
    ["stderr", proc.stderr],
  ] as const) {
    const rl = readline.createInterface({ input: fd, crlfDelay: Infinity });
    rl.on("line", (line) => push(stream, line));
    rl.on("close", () => {
      closed += 1;
      waiter?.();
    });
  }

  const lines: AsyncIterableIterator<{ stream: "stdout" | "stderr"; line: string }> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next(): Promise<IteratorResult<{ stream: "stdout" | "stderr"; line: string }>> {
      if (queue.length > 0) {
        return Promise.resolve({ value: queue.shift()!, done: false });
      }
      if (closed >= 2) {
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve) => {
        waiter = () => {
          waiter = undefined;
          if (queue.length > 0) resolve({ value: queue.shift()!, done: false });
          else if (closed >= 2) resolve({ value: undefined, done: true });
          else resolve(this.next());
        };
      });
    },
  };

  let stderrTail = "";
  const tailPush = (line: string): void => {
    stderrTail = (stderrTail + line + "\n").slice(-4096);
  };

  const done = new Promise<{ code: number | null; stderrTail: string; killed: boolean }>(
    (resolve) => {
      // Capture stderr separately for error reporting.
      proc.stderr.on("data", (chunk: Buffer) => {
        tailPush(chunk.toString("utf8"));
      });
      proc.on("error", () => resolve({ code: null, stderrTail, killed }));
      proc.on("close", (code) => resolve({ code, stderrTail, killed }));
    },
  );

  return { proc, lines, done };
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0 };
}

/** Parse one JSONL line into an object, or undefined when it is plain text. */
export function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(trimmed);
    if (typeof v === "object" && v !== null) return v as Record<string, unknown>;
  } catch {
    /* plain-text line */
  }
  return undefined;
}

/** Safely read a nested number, e.g. get(obj, "usage", "input_tokens"). */
export function numField(obj: Record<string, unknown>, ...path: string[]): number | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : undefined;
}

/** Safely read a nested string. */
export function strField(obj: Record<string, unknown>, ...path: string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" ? cur : undefined;
}
