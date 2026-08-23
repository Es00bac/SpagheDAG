export type OperatorSessionKind = "terminal" | "browser";
export type OperatorSessionState = "idle" | "starting" | "live" | "exited" | "stale";
export type OperatorSessionStaleReason = "unknown_session" | "server_disappeared";

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * The current server has no restart/reattach resource. Only a definitive 404
 * or loss of the local server connection is enough to end the client-side
 * session. Other request failures remain ordinary errors and must not be
 * relabelled as process loss.
 */
export function operatorSessionStaleReason(error: unknown): OperatorSessionStaleReason | undefined {
  const value = object(error);
  if (value?.status === 404) return "unknown_session";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /server unreachable/i.test(message) ? "server_disappeared" : undefined;
}

export function operatorSessionScope(input: {
  taskId?: string;
  projectId?: string;
  cwd?: string;
}): { key: string; label: string } {
  if (input.taskId?.trim()) {
    const id = input.taskId.trim();
    return { key: `task:${id}`, label: `Task ${id}` };
  }
  if (input.projectId?.trim()) {
    const id = input.projectId.trim();
    return { key: `project:${id}`, label: `Project ${id}` };
  }
  if (input.cwd?.trim()) {
    const cwd = input.cwd.trim();
    return { key: `workspace:${cwd}`, label: `Workspace ${cwd}` };
  }
  return { key: "fresh:unbound", label: "Unbound fresh workspace" };
}

export function operatorSessionStaleCopy(kind: OperatorSessionKind, reason: OperatorSessionStaleReason): string {
  const surface = kind === "terminal" ? "terminal process" : "browser page";
  if (reason === "unknown_session") {
    return `The exact server ${surface} no longer exists. Retained local evidence is read-only.`;
  }
  return `The server disappeared while this ${surface} was open. This client cannot prove that it survived; retained local evidence is read-only.`;
}
