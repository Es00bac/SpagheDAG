import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ProjectRecord, RunInfo } from './types.js';

export type TaskArchiveFilter = false | true | 'all';

/** Parse TUI task-list filters while retaining every non-filter word as search text. */
export function parseTaskListArgs(parts: readonly string[]): {
  query: string;
  archived: TaskArchiveFilter;
} {
  let includeAll = false;
  let archivedOnly = false;
  let literal = false;
  const query: string[] = [];
  for (const part of parts) {
    if (!literal && part === '--') {
      literal = true;
    } else if (!literal && part === '--all') {
      includeAll = true;
    } else if (!literal && part === '--archived') {
      archivedOnly = true;
    } else {
      query.push(part);
    }
  }
  if (includeAll && archivedOnly) {
    throw new Error('--all and --archived are mutually exclusive');
  }
  return {
    query: query.join(' ').trim(),
    archived: includeAll ? 'all' : archivedOnly,
  };
}

function compact(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, Math.max(0, max - 1))}…` : normalized;
}

export function taskTitle(run: RunInfo): string {
  if (typeof run.title === 'string' && run.title.trim()) return compact(run.title, 64);
  if (typeof run.prompt === 'string' && run.prompt.trim()) return compact(run.prompt, 64);
  return 'Untitled task';
}

export function formatTaskLine(
  run: RunInfo,
  projects: readonly ProjectRecord[] = [],
): string {
  const flags = `${run.pinned ? '★' : '·'}${run.archived ? 'A' : ' '}`;
  const status = String(run.status ?? 'unknown').slice(0, 11).padEnd(11);
  const project = run.projectId
    ? (projects.find((item) => item.id === run.projectId)?.name ?? run.projectId)
    : run.cwd
      ? compact(run.cwd, 28)
      : 'no project';
  return `${flags} ${status} ${taskTitle(run)} · ${project} · ${run.id}`;
}

export function defaultTaskExportPath(runId: string): string {
  const safe = runId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'task';
  return resolve(`${safe}.spaghedag-task.json`);
}

/** Write a complete task export bundle without silently destroying an existing file. */
export function writeTaskExport(
  file: string,
  bundle: unknown,
  options: { force?: boolean } = {},
): string {
  const target = resolve(file);
  try {
    writeFileSync(target, `${JSON.stringify(bundle, null, 2)}\n`, {
      encoding: 'utf8',
      flag: options.force ? 'w' : 'wx',
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new Error(`refusing to overwrite ${target}; pass --force to replace it`);
    }
    throw error;
  }
  return target;
}
