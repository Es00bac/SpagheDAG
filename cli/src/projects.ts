import type { ProjectRecord } from './types.js';

/** Resolve a user-facing project id or case-insensitive name without guessing. */
export function resolveProjectSpec(projects: ProjectRecord[], spec: string): ProjectRecord {
  const needle = spec.trim();
  const byId = projects.find((project) => project.id === needle);
  if (byId) return byId;
  const byName = projects.filter((project) => project.name.toLowerCase() === needle.toLowerCase());
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new Error(
      `project name "${needle}" is ambiguous; use one of: ${byName.map((project) => project.id).join(', ')}`,
    );
  }
  throw new Error(`project not found: ${needle}`);
}
