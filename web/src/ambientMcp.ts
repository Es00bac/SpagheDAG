import type { AmbientMcpCandidate, McpServerInput } from "./types";

/**
 * Client twin of the server's ambient registration builder. The nudge's
 * inline action and the workbench import drive the SAME mcp.put command shape
 * as manual registration; values never travel, only environment references.
 */
export function ambientServerInputWeb(
  candidate: AmbientMcpCandidate,
  projectId: string | undefined,
  origin: { taskId?: string } = {},
): McpServerInput {
  const needsCredential = candidate.envReferences.some((reference) => reference.secretShaped);
  const bindings = candidate.envReferences.map((reference) => ({
    name: reference.name,
    source: { kind: "environment" as const, variable: reference.name },
    required: false,
  }));
  return {
    serverId: crypto.randomUUID(),
    name: candidate.name,
    scope: projectId ? "project" : "user",
    ...(projectId ? { projectId } : {}),
    enabled: true,
    transport: candidate.transport === "stdio"
      ? { type: "stdio", command: candidate.command ?? "", args: [...candidate.args], env: bindings }
      : { type: candidate.transport, url: candidate.url ?? "", headers: bindings },
    timeoutMs: 30_000,
    provenance: {
      kind: origin.taskId ? "task-bootstrap" : "harness-config",
      ...(candidate.sourcePath ? { path: candidate.sourcePath } : {}),
      ...(origin.taskId ? { taskId: origin.taskId } : {}),
      ...(needsCredential ? { needsCredential: true } : {}),
    },
  };
}

const DISMISSAL_KEY = "spaghedag:ambient-mcp-dismissed";

export function ambientDismissedKeys(): string[] {
  try {
    const raw = window.localStorage.getItem(DISMISSAL_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function dismissAmbientCandidates(candidates: Array<{ source: string; name: string }>): void {
  try {
    const keys = new Set(ambientDismissedKeys());
    for (const candidate of candidates) keys.add(`${candidate.source}:${candidate.name}`);
    window.localStorage.setItem(DISMISSAL_KEY, JSON.stringify([...keys].slice(0, 128)));
  } catch {
    // Dismissal persistence is best-effort; the session filter still applies.
  }
}

export function filterDismissedAmbient(candidates: AmbientMcpCandidate[]): AmbientMcpCandidate[] {
  const dismissed = new Set(ambientDismissedKeys());
  return candidates.filter((candidate) => !dismissed.has(`${candidate.source}:${candidate.name}`));
}
