import type {
  ExtensionExportSnapshot,
  McpCatalog,
  RunRecord,
  TaskEventEnvelope,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskGoalDetail,
  TaskGoalList,
  TaskLineageView,
  TaskReferenceView,
  FrozenTaskPluginCatalog,
  UploadRecord,
} from "./types.js";

export const TASK_TITLE_MAX_LENGTH = 160;
export const TASK_EXPORT_SCHEMA = "spaghedag.task-export";
export const TASK_EXPORT_VERSION = 2 as const;

export type ArchivedRunFilter = "false" | "true" | "all";

export interface RunListFilter {
  q?: string;
  projectId?: string;
  archived?: ArchivedRunFilter;
}

/** The durable subset of ACP metadata needed to re-identify a native session. */
export interface TaskExportAcpSession {
  key: string;
  runId: string;
  nodeId: string;
  backend: string;
  agentSessionId: string;
  cwd: string;
  status: string;
  protocolVersion: number;
  capabilities: unknown;
  mcpConfigurationDigest?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskExportBundle {
  schema: typeof TASK_EXPORT_SCHEMA;
  version: typeof TASK_EXPORT_VERSION;
  exportedAt: string;
  /** Complete ordered durable v1 ledger, including events appended after run-end. */
  taskEvents: TaskEventEnvelope[];
  /** Legacy raw run transcript is retained at run.events for existing consumers. */
  run: RunRecord;
  acpSessions: TaskExportAcpSession[];
  /** Metadata-only immutable context ledger; managed bytes are intentionally excluded. */
  references: TaskReferenceView[];
  uploads: UploadRecord[];
  /** Hash-verified frozen extension CAS bytes plus catalog and invocation evidence. */
  extensions?: ExtensionExportSnapshot;
  /** Selected immutable plugin revision/materialization evidence; contains no host paths or secrets. */
  plugins?: FrozenTaskPluginCatalog;
  goals?: { view: TaskGoalList; details: TaskGoalDetail[] };
  context?: { view: TaskContextView; revisions: TaskContextRevisionDetail[] };
  lineage?: TaskLineageView;
}

export interface TaskExportControlSnapshot {
  goals?: { view: TaskGoalList; details: TaskGoalDetail[] };
  context?: { view: TaskContextView; revisions: TaskContextRevisionDetail[] };
  lineage?: TaskLineageView;
}

function sanitizeManagedPath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const marker = "/data/worktrees/";
  const index = normalized.indexOf(marker);
  return index >= 0 ? `<managed-worktree>/${normalized.slice(index + marker.length)}` : value;
}

/**
 * Preserve immutable MCP identity in portable exports without copying host
 * executable paths or potentially sensitive process arguments. Registry and
 * task APIs remain the authoritative local configuration resources.
 */
function portableMcpCatalog(catalog: McpCatalog): McpCatalog {
  const projected = structuredClone(catalog);
  projected.entries = projected.entries.map((entry) => entry.transport.type === "stdio"
    ? {
        ...entry,
        transport: {
          ...entry.transport,
          command: "<host-executable>",
          args: entry.transport.args.map(() => "<redacted>"),
        },
      }
    : {
        ...entry,
        transport: {
          ...entry.transport,
          url: "<configured-http-endpoint>",
        },
      });
  projected.warnings = [
    ...projected.warnings,
    {
      code: "mcp_export_transport_redacted",
      message: "Host executable paths, stdio arguments, and remote endpoint URLs are redacted; stable configuration digests are retained as provenance.",
    },
  ];
  return projected;
}

function bounded(value: string, maxLength: number): string {
  return Array.from(value).slice(0, maxLength).join("").trim();
}

/** Derive a useful title without allowing an arbitrarily large prompt into task chrome. */
export function deriveRunTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return bounded(firstLine || "Untitled task", TASK_TITLE_MAX_LENGTH);
}

/**
 * Project legacy run JSON into the current lifecycle shape. This intentionally
 * does not mutate or rewrite old records merely because they were read.
 */
export function withRunLifecycleDefaults(run: RunRecord): RunRecord {
  const title = typeof run.title === "string" && run.title.trim()
    ? bounded(run.title.trim(), TASK_TITLE_MAX_LENGTH)
    : deriveRunTitle(run.prompt);
  const updatedAt = typeof run.updatedAt === "number" && Number.isFinite(run.updatedAt)
    ? run.updatedAt
    : (run.endedAt ?? run.startedAt);
  return {
    ...run,
    title,
    pinned: run.pinned === true,
    archived: run.archived === true,
    revision: Number.isSafeInteger(run.revision) && (run.revision ?? -1) >= 0
      ? run.revision
      : 0,
    updatedAt,
  };
}

/** Apply current defaults to a live record and advance its durable modification time. */
export function touchRunLifecycle(run: RunRecord, at = Date.now()): RunRecord {
  Object.assign(run, withRunLifecycleDefaults(run), { updatedAt: at });
  return run;
}

export function filterAndSortRuns(
  runs: RunRecord[],
  filter: RunListFilter = {},
): RunRecord[] {
  const archived = filter.archived ?? "false";
  const query = filter.q?.trim().toLocaleLowerCase();
  return runs
    .map(withRunLifecycleDefaults)
    .filter((run) => {
      if (archived !== "all" && run.archived !== (archived === "true")) return false;
      if (filter.projectId !== undefined && run.projectId !== filter.projectId) return false;
      if (!query) return true;
      return [run.title ?? "", run.prompt, run.id].some((value) =>
        value.toLocaleLowerCase().includes(query),
      );
    })
    .sort((a, b) => {
      const pinned = Number(b.pinned === true) - Number(a.pinned === true);
      if (pinned !== 0) return pinned;
      return (b.updatedAt ?? b.startedAt) - (a.updatedAt ?? a.startedAt)
        || b.startedAt - a.startedAt
        || a.id.localeCompare(b.id);
    });
}

export interface RunLifecyclePatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export function parseRunLifecyclePatch(body: unknown): RunLifecyclePatch {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("patch body must be an object");
  }
  const source = body as Record<string, unknown>;
  const keys = Object.keys(source);
  if (keys.length === 0) throw new Error("patch must include title, pinned, or archived");
  const unknown = keys.filter((key) => !["title", "pinned", "archived"].includes(key));
  if (unknown.length > 0) throw new Error(`unknown task field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);

  const patch: RunLifecyclePatch = {};
  if (Object.hasOwn(source, "title")) {
    if (typeof source.title !== "string") throw new Error("title must be a string");
    const title = source.title.trim();
    const length = Array.from(title).length;
    if (length < 1 || length > TASK_TITLE_MAX_LENGTH) {
      throw new Error(`title must be between 1 and ${TASK_TITLE_MAX_LENGTH} characters`);
    }
    patch.title = title;
  }
  if (Object.hasOwn(source, "pinned")) {
    if (typeof source.pinned !== "boolean") throw new Error("pinned must be a boolean");
    patch.pinned = source.pinned;
  }
  if (Object.hasOwn(source, "archived")) {
    if (typeof source.archived !== "boolean") throw new Error("archived must be a boolean");
    patch.archived = source.archived;
  }
  return patch;
}

export function applyRunLifecyclePatch(
  run: RunRecord,
  patch: RunLifecyclePatch,
  at = Date.now(),
): RunRecord {
  const current = withRunLifecycleDefaults(run);
  Object.assign(run, current, patch, { updatedAt: at });
  return run;
}

export function createTaskExportBundle(
  run: RunRecord,
  acpSessions: TaskExportAcpSession[],
  exportedAt = new Date(),
  references: TaskReferenceView[] = [],
  uploads: UploadRecord[] = [],
  taskEvents: TaskEventEnvelope[] = [],
  extensions?: ExtensionExportSnapshot,
  control?: TaskExportControlSnapshot,
): TaskExportBundle {
  const portableRun = withRunLifecycleDefaults(structuredClone(run));
  if (portableRun.cwd) portableRun.cwd = sanitizeManagedPath(portableRun.cwd);
  if (portableRun.learningProjectKey) {
    portableRun.learningProjectKey = sanitizeManagedPath(portableRun.learningProjectKey);
  }
  if (portableRun.mcp) portableRun.mcp = portableMcpCatalog(portableRun.mcp);
  const portableSessions = acpSessions.map((session) => ({
    ...session,
    cwd: sanitizeManagedPath(session.cwd),
  }));
  const portableLineage = control?.lineage ? structuredClone(control.lineage) : undefined;
  if (portableLineage?.workspace) portableLineage.workspace.path = sanitizeManagedPath(portableLineage.workspace.path);
  if (portableLineage?.parent) portableLineage.parent.worktree.path = sanitizeManagedPath(portableLineage.parent.worktree.path);
  if (portableLineage) {
    for (const child of portableLineage.children) child.worktree.path = sanitizeManagedPath(child.worktree.path);
  }
  return {
    schema: TASK_EXPORT_SCHEMA,
    version: TASK_EXPORT_VERSION,
    exportedAt: exportedAt.toISOString(),
    taskEvents: taskEvents.map((event) => ({ ...event })),
    run: portableRun,
    acpSessions: portableSessions,
    references: references.map((reference) => ({ ...reference })),
    uploads: uploads.map((upload) => ({ ...upload })),
    ...(extensions ? { extensions: structuredClone(extensions) } : {}),
    ...(portableRun.plugins ? { plugins: structuredClone(portableRun.plugins) } : {}),
    ...(control?.goals ? { goals: structuredClone(control.goals) } : {}),
    ...(control?.context ? { context: structuredClone(control.context) } : {}),
    ...(portableLineage ? { lineage: portableLineage } : {}),
  };
}

export function taskExportFilename(run: RunRecord): string {
  const title = withRunLifecycleDefaults(run).title ?? "task";
  const slug = title
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .toLocaleLowerCase() || "task";
  const safeId = run.id.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80) || "task";
  return `spaghedag-${slug}-${safeId}.json`;
}
