import type {
  AgentSessionInfo,
  Graph,
  ProjectRecord,
  RunInfo,
  TaskEventEnvelope,
} from '../types.js';

export interface SelectedTask {
  id: string;
  title?: string;
  status?: string;
  projectId?: string;
  /** Immutable workspace recorded by the task, never the mutable next-task chooser. */
  cwd: string;
  projectName?: string;
  projectAvailable: boolean;
}

export function selectedTaskFromRun(
  run: RunInfo,
  projects: ProjectRecord[],
): SelectedTask {
  const projectId = typeof run.projectId === 'string' && run.projectId.trim()
    ? run.projectId
    : undefined;
  const project = projectId ? projects.find((item) => item.id === projectId) : undefined;
  const recordedCwd = typeof run.cwd === 'string' && run.cwd.trim() ? run.cwd : undefined;
  const cwd = recordedCwd ?? project?.root;
  if (!cwd) {
    throw new Error(`task ${run.id} has no recorded workspace and cannot be selected safely`);
  }
  return {
    id: run.id,
    ...(typeof run.title === 'string' && run.title ? { title: run.title } : {}),
    ...(typeof run.status === 'string' && run.status ? { status: run.status } : {}),
    ...(projectId ? { projectId } : {}),
    cwd,
    ...(project?.name ? { projectName: project.name } : {}),
    projectAvailable: projectId === undefined || project !== undefined,
  };
}

export function taskStatusIsActive(status: unknown): boolean {
  return status === 'running';
}

/** Newest durable ACP session that is not currently busy or failed. */
export function newestUsableSession(
  sessions: AgentSessionInfo[],
): AgentSessionInfo | undefined {
  return sessions
    .filter((item) => item.status === 'idle' || item.status === 'closed')
    .sort((left, right) => right.updatedAt - left.updatedAt || right.createdAt - left.createdAt)[0];
}

/** Node ids that mark a write-capable execute-stage lane (never a read-only judge). */
const EXECUTE_STAGE_NODE_PATTERN = /execute|exec-work/i;

/**
 * Client-side continuation default. Read-only deliberation lanes (plan/judge/verify)
 * are usually the NEWEST sessions on graph flows, so recency alone dead-ends
 * follow-ups on lanes that cannot act. Prefer the newest usable execute-stage
 * session, falling back to plain recency. An explicit user-chosen node is
 * resolved before this helper is ever consulted.
 */
export function preferredContinuationSession(
  sessions: AgentSessionInfo[],
): AgentSessionInfo | undefined {
  const usable = sessions.filter((item) => item.status === 'idle' || item.status === 'closed');
  const byRecency = (left: AgentSessionInfo, right: AgentSessionInfo): number =>
    right.updatedAt - left.updatedAt || right.createdAt - left.createdAt;
  const execute = usable.filter((item) => EXECUTE_STAGE_NODE_PATTERN.test(item.nodeId)).sort(byRecency)[0];
  return execute ?? [...usable].sort(byRecency)[0];
}

/**
 * The same default flow the web console seeds (web App.tsx): adaptive-whiffletree
 * first, then adaptive-long-horizon, then the first advertised builtin template.
 */
export function defaultFlowTemplate(templates: Graph[]): Graph | undefined {
  return templates.find((item) => item.id === 'adaptive-whiffletree')
    ?? templates.find((item) => item.id === 'adaptive-long-horizon')
    ?? templates[0];
}

interface CachedEvent {
  envelope: TaskEventEnvelope;
  bytes: number;
}

/** Count- and byte-bounded LRU. The durable server log remains authoritative. */
export class TaskEventLru {
  private readonly entries = new Map<number, CachedEvent>();
  private totalBytes = 0;

  constructor(
    readonly maxEntries = 256,
    readonly maxBytes = 2 * 1024 * 1024,
  ) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('event cache maxEntries must be a positive safe integer');
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error('event cache maxBytes must be a positive safe integer');
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  set(envelope: TaskEventEnvelope): void {
    const bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    const prior = this.entries.get(envelope.seq);
    if (prior) {
      this.totalBytes -= prior.bytes;
      this.entries.delete(envelope.seq);
    }
    if (bytes > this.maxBytes) return;
    this.entries.set(envelope.seq, { envelope, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value as [number, CachedEvent] | undefined;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.totalBytes -= oldest[1].bytes;
    }
  }

  get(seq: number): TaskEventEnvelope | undefined {
    const cached = this.entries.get(seq);
    if (!cached) return undefined;
    this.entries.delete(seq);
    this.entries.set(seq, cached);
    return cached.envelope;
  }

  keys(): number[] {
    return [...this.entries.keys()].sort((left, right) => left - right);
  }
}

/** Keep the live React region bounded while moving complete chunks to history. */
export function appendBoundedLiveText(
  current: string,
  delta: string,
  maxChars = 16 * 1024,
): { flushed: string[]; tail: string } {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new Error('live text maxChars must be a positive safe integer');
  }
  let value = current + delta;
  const flushed: string[] = [];
  while (value.length > maxChars) {
    const newline = value.lastIndexOf('\n', maxChars);
    const boundary = newline > 0 ? newline + 1 : maxChars;
    flushed.push(value.slice(0, boundary).replace(/\n$/, ''));
    value = value.slice(boundary);
  }
  return { flushed, tail: value };
}
