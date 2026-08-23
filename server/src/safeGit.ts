import { spawnSync } from "node:child_process";

const DEFAULT_OUTPUT_LIMIT = 24 * 1024 * 1024;
const FILTER_SCAN_LIMIT = 8 * 1024 * 1024;
const MAX_FILTER_SCAN_PATHS = 100_000;
export const SAFE_GIT_TIMEOUT_MS = 30_000;

export interface SafeGitResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

export class SafeGitPolicyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/**
 * Run Git without prompts, pagers, editors, optional locks, or configured
 * fsmonitor/external-diff programs. Callers of worktree-content commands must
 * additionally use assertNoConfiguredGitFilters because filter driver names
 * are attribute-dependent and cannot be disabled with one static config key.
 */
export function runGitSafely(
  cwd: string,
  args: string[],
  options: {
    input?: Buffer;
    accept?: readonly number[];
    maxBuffer?: number;
    timeoutMs?: number;
  } = {},
): SafeGitResult {
  const result = spawnSync(
    "git",
    [
      "--literal-pathspecs",
      "--no-optional-locks",
      "-c", "core.quotepath=false",
      "-c", "core.fsmonitor=false",
      "-c", "diff.external=",
      "-C", cwd,
      ...args,
    ],
    {
      input: options.input,
      encoding: "buffer",
      maxBuffer: options.maxBuffer ?? DEFAULT_OUTPUT_LIMIT,
      timeout: options.timeoutMs ?? SAFE_GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "/bin/false",
        SSH_ASKPASS: "/bin/false",
        GIT_PAGER: "cat",
        PAGER: "cat",
        GIT_EDITOR: ":",
        GIT_SEQUENCE_EDITOR: ":",
        LC_ALL: "C",
      },
    },
  );
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new SafeGitPolicyError(
        "git_timeout",
        `Git subprocess exceeded the fail-closed ${options.timeoutMs ?? SAFE_GIT_TIMEOUT_MS}ms timeout`,
      );
    }
    throw result.error;
  }
  const status = result.status ?? -1;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? "");
  if (!(options.accept ?? [0]).includes(status)) {
    const error = new Error(stderr.toString("utf8").trim() || `git exited with status ${status}`) as Error & {
      gitStatus?: number;
      gitStderr?: Buffer;
    };
    error.gitStatus = status;
    error.gitStderr = stderr;
    throw error;
  }
  return { status, stdout, stderr };
}

export function safeGitText(
  cwd: string,
  args: string[],
  options: { accept?: readonly number[]; maxBuffer?: number } = {},
): string {
  return runGitSafely(cwd, args, options).stdout.toString("utf8");
}

/**
 * Enumerate the literal tracked/untracked files selected by pathspecs without
 * inspecting their contents, then resolve the `filter` attribute in one
 * NUL-delimited stdin call. Any configured filter is rejected, including
 * `set`/`unset`, so later status/diff/add/restore cannot launch its driver.
 */
export function assertNoConfiguredGitFilters(cwd: string, pathspecs: string[]): void {
  if (pathspecs.length === 0 || pathspecs.some((item) => !item || item.includes("\0"))) {
    throw new SafeGitPolicyError("invalid_paths", "Git filter inspection requires literal non-empty paths");
  }
  let candidates: Buffer;
  try {
    candidates = runGitSafely(
      cwd,
      ["ls-files", "-co", "--exclude-standard", "-z", "--", ...pathspecs],
      { maxBuffer: FILTER_SCAN_LIMIT },
    ).stdout;
  } catch (error) {
    throw new SafeGitPolicyError(
      "git_filter_scan_failed",
      `unable to prove that Git filters are disabled: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const paths = candidates.toString("utf8").split("\0").filter(Boolean);
  if (paths.length > MAX_FILTER_SCAN_PATHS) {
    throw new SafeGitPolicyError(
      "git_filter_scan_limit",
      `Git filter inspection exceeds the fail-closed ${MAX_FILTER_SCAN_PATHS}-path limit`,
    );
  }
  if (paths.length === 0) return;
  let attributes: Buffer;
  try {
    attributes = runGitSafely(
      cwd,
      ["check-attr", "-z", "--stdin", "filter"],
      { input: candidates, maxBuffer: FILTER_SCAN_LIMIT },
    ).stdout;
  } catch (error) {
    throw new SafeGitPolicyError(
      "git_filter_scan_failed",
      `unable to prove that Git filters are disabled: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const fields = attributes.toString("utf8").split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length !== paths.length * 3) {
    throw new SafeGitPolicyError("git_filter_scan_failed", "Git returned an invalid filter-attribute scan");
  }
  for (let index = 0; index < fields.length; index += 3) {
    const file = fields[index] as string;
    const attribute = fields[index + 1];
    const value = fields[index + 2];
    if (attribute !== "filter" || value === undefined) {
      throw new SafeGitPolicyError("git_filter_scan_failed", "Git returned an invalid filter-attribute record");
    }
    if (value !== "unspecified") {
      throw new SafeGitPolicyError(
        "git_filter_unsupported",
        `Git filter attributes are disabled for operator Git operations: ${file}`,
      );
    }
  }
}
