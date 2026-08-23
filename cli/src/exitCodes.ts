/** Stable process contract for scriptable SpagheDAG CLI invocations. */
export const CLI_EXIT_CODE = {
  SUCCESS: 0,
  INVALID_INPUT: 2,
  REVISION_CONFLICT: 3,
  APPROVAL_REQUIRED: 4,
  INTERRUPTED_RECOVERABLE: 5,
  TIMEOUT: 6,
  PROVIDER_LIMIT: 7,
  RUN_FAILURE: 8,
  SERVER_TRANSPORT_FAILURE: 9,
  SIGINT: 130,
  SIGTERM: 143,
} as const;

export type CliExitCode = typeof CLI_EXIT_CODE[keyof typeof CLI_EXIT_CODE];

export const CLI_EXIT_CODE_HELP: ReadonlyArray<readonly [CliExitCode, string]> = [
  [CLI_EXIT_CODE.SUCCESS, 'success'],
  [CLI_EXIT_CODE.INVALID_INPUT, 'invalid or explicitly unsupported input'],
  [CLI_EXIT_CODE.REVISION_CONFLICT, 'durable command revision conflict'],
  [CLI_EXIT_CODE.APPROVAL_REQUIRED, 'operator approval required; task remains pending'],
  [CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE, 'interrupted, stopped, or explicitly recoverable'],
  [CLI_EXIT_CODE.TIMEOUT, 'client wall-time or reported model timeout'],
  [CLI_EXIT_CODE.PROVIDER_LIMIT, 'provider usage/rate limit exhausted'],
  [CLI_EXIT_CODE.RUN_FAILURE, 'task completed unsuccessfully'],
  [CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE, 'server, transport, or event-protocol failure'],
  [CLI_EXIT_CODE.SIGINT, 'interrupted by SIGINT (conventional 128 + 2)'],
  [CLI_EXIT_CODE.SIGTERM, 'terminated by SIGTERM (conventional 128 + 15)'],
];

function errorRecord(error: unknown): Record<string, unknown> {
  return typeof error === 'object' && error !== null && !Array.isArray(error)
    ? error as Record<string, unknown>
    : {};
}

export function commandRejectionExitCode(code: string): CliExitCode {
  if (code === 'revision_conflict' || code === 'mcp_revision_conflict' || code === 'plugin_revision_conflict') {
    return CLI_EXIT_CODE.REVISION_CONFLICT;
  }
  if (/approval.*required|permission.*required/.test(code)) return CLI_EXIT_CODE.APPROVAL_REQUIRED;
  if (/recover|interrupted|task_not_running/.test(code)) {
    return CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE;
  }
  if (/invalid|unsupported|required|mismatch|not_found/.test(code)) {
    return CLI_EXIT_CODE.INVALID_INPUT;
  }
  return CLI_EXIT_CODE.RUN_FAILURE;
}

export function exitCodeForSignalReason(reason: unknown): CliExitCode {
  return reason === 'SIGTERM' ? CLI_EXIT_CODE.SIGTERM : CLI_EXIT_CODE.SIGINT;
}

/** Classify exceptions that escape a command path without importing their modules. */
export function exitCodeForError(error: unknown): CliExitCode {
  const record = errorRecord(error);
  if (
    typeof record.exitCode === 'number'
    && Object.values(CLI_EXIT_CODE).includes(record.exitCode as CliExitCode)
  ) {
    return record.exitCode as CliExitCode;
  }
  const name = error instanceof Error ? error.name : '';
  if (
    name === 'AmbiguousCommandError'
    || name === 'AmbiguousMcpCommandError'
    || name === 'AmbiguousPluginCommandError'
    || name === 'AmbiguousAgentProfileCommandError'
    || name === 'AmbiguousAutomationCommandError'
    || name === 'AmbiguousAutomationNotificationCommandError'
    || name === 'TaskEventProtocolError'
    || name === 'ExtensionProtocolError'
    || name === 'McpProtocolError'
    || name === 'PluginProtocolError'
    || name === 'AgentProfileProtocolError'
    || name === 'AutomationProtocolError'
  ) {
    return CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
  }
  if (name === 'ExtensionSelectionError') return CLI_EXIT_CODE.INVALID_INPUT;
  if (name === 'ServerError') {
    if (record.serverDown === true || (typeof record.status === 'number' && record.status >= 500)) {
      return CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
    }
    return CLI_EXIT_CODE.INVALID_INPUT;
  }
  if (
    error instanceof Error
    && /refusing to overwrite|invalid (?:argument|input|path)|must be|required|unsupported|usage:/i.test(error.message)
  ) {
    return CLI_EXIT_CODE.INVALID_INPUT;
  }
  return CLI_EXIT_CODE.RUN_FAILURE;
}
