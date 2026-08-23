import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Api, isServerDown } from './api.js';
import type { ProjectRecord, TaskReference, UploadMetadata } from './types.js';

export const MAX_REFERENCES_PER_TURN = 20;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export type ReferenceDraft =
  | { kind: 'file'; path: string }
  | { kind: 'folder'; path: string }
  | { kind: 'upload'; path: string; imageOnly: boolean }
  | { kind: 'git_diff'; mode: 'working' | 'staged' | 'both'; path?: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'event'; taskId: string; eventSeq: number };

export interface ResolvedReferences {
  references: TaskReference[];
  uploads: UploadMetadata[];
}

export interface ReferenceWorkspace {
  /** Exact selected project root or explicitly/durably bound task cwd. */
  root: string;
  projectId?: string;
  label: string;
}

type PreparedReference =
  | { kind: 'file'; draft: Extract<ReferenceDraft, { kind: 'file' }>; workspace: ReferenceWorkspace; path: string }
  | { kind: 'folder'; draft: Extract<ReferenceDraft, { kind: 'folder' }>; workspace: ReferenceWorkspace; path: string }
  | { kind: 'git_diff'; draft: Extract<ReferenceDraft, { kind: 'git_diff' }>; workspace: ReferenceWorkspace; path?: string }
  | { kind: 'upload'; draft: Extract<ReferenceDraft, { kind: 'upload' }>; upload: ReturnType<typeof uploadSource> }
  | { kind: 'task'; draft: Extract<ReferenceDraft, { kind: 'task' }> }
  | { kind: 'event'; draft: Extract<ReferenceDraft, { kind: 'event' }> };

export class AmbiguousUploadError extends Error {
  readonly uploadId: string;
  readonly commandId: string;

  constructor(uploadId: string, commandId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `${detail}. Upload ${uploadId} has an ambiguous outcome; it was not sent again. `
      + `Retry the task with --command-id ${commandId} to reuse the same idempotent upload ID.`,
    );
    this.name = 'AmbiguousUploadError';
    this.uploadId = uploadId;
    this.commandId = commandId;
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
};

function extension(path: string): string {
  const name = basename(path);
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(index).toLocaleLowerCase() : '';
}

export function inferMimeType(path: string): string {
  return MIME_BY_EXTENSION[extension(path)] ?? 'application/octet-stream';
}

const NATIVE_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
]);

export function isNativeImageMimeType(mimeType: string): boolean {
  return NATIVE_IMAGE_MIME_TYPES.has(mimeType.toLocaleLowerCase());
}

function uuidFromSeed(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function referenceLabel(value: string): string {
  return Array.from(value).slice(0, 200).join('');
}

function assertReferencePathLength(path: string): string {
  if (Array.from(path).length > 4_096) throw new Error('reference path exceeds 4096 characters');
  return path;
}

function descriptorId(commandId: string, draft: ReferenceDraft, index: number): string {
  return uuidFromSeed(`${commandId}\nreference\n${index}\n${JSON.stringify(draft)}`);
}

function uploadId(commandId: string, draft: ReferenceDraft, index: number): string {
  return uuidFromSeed(`${commandId}\nupload\n${index}\n${JSON.stringify(draft)}`);
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function workspaceForProject(project: ProjectRecord): ReferenceWorkspace {
  return { root: project.root, projectId: project.id, label: project.name };
}

function workspaceRoot(workspace: ReferenceWorkspace): string {
  try {
    return realpathSync(workspace.root);
  } catch (error) {
    throw new Error(
      `reference workspace root is unavailable locally: ${workspace.root} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

function relativeProjectPath(
  workspace: ReferenceWorkspace,
  spec: string,
  expected: 'file' | 'folder',
): string {
  const root = workspaceRoot(workspace);
  const requested = isAbsolute(spec) ? resolve(spec) : resolve(root, spec);
  let target: string;
  try {
    target = realpathSync(requested);
  } catch (error) {
    throw new Error(
      `${expected} reference does not exist: ${spec} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!inside(root, target)) {
    throw new Error(`${expected} reference escapes workspace ${workspace.label}: ${spec}`);
  }
  const stats = statSync(target);
  if (expected === 'file' && !stats.isFile()) throw new Error(`file reference is not a regular file: ${spec}`);
  if (expected === 'folder' && !stats.isDirectory()) throw new Error(`folder reference is not a directory: ${spec}`);
  const path = relative(root, target) || '.';
  return assertReferencePathLength(path.split(sep).join('/'));
}

/** Resolve a possibly deleted Git path while checking every existing symlink ancestor. */
function relativeGitPath(workspace: ReferenceWorkspace, spec: string): string | undefined {
  if (spec.trim() === '.' || spec.trim() === '') return undefined;
  const root = workspaceRoot(workspace);
  const requested = isAbsolute(spec) ? resolve(spec) : resolve(root, spec);
  if (!inside(root, requested)) throw new Error(`Git diff path escapes workspace ${workspace.label}: ${spec}`);

  let ancestor = requested;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  let canonical: string;
  try {
    const canonicalAncestor = realpathSync(ancestor);
    canonical = resolve(canonicalAncestor, relative(ancestor, requested));
  } catch (error) {
    throw new Error(`cannot resolve Git diff path ${spec}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!inside(root, canonical)) throw new Error(`Git diff path escapes workspace ${workspace.label}: ${spec}`);
  const path = relative(root, canonical).split(sep).join('/');
  if (path === '.git' || path.startsWith('.git/')) throw new Error('Git metadata cannot be attached as a diff path');
  return path ? assertReferencePathLength(path) : undefined;
}

function assertGitWorkspace(workspace: ReferenceWorkspace): void {
  const result = spawnSync('git', ['-C', workspaceRoot(workspace), 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0 || result.stdout.trim() !== 'true') {
    const detail = result.error?.message || result.stderr.trim();
    throw new Error(`reference workspace is not inside a readable Git worktree${detail ? `: ${detail}` : ''}`);
  }
}

function uploadSource(path: string, imageOnly: boolean, localBase?: string): {
  path: string;
  name: string;
  mimeType: string;
  size: number;
} {
  let requested = path;
  let relativeRoot: string | undefined;
  if (!isAbsolute(path)) {
    if (!localBase) {
      throw new Error(
        `relative uploads require a selected project or explicit --cwd; use an absolute path: ${path}`,
      );
    }
    try {
      relativeRoot = realpathSync(localBase);
    } catch (error) {
      throw new Error(
        `local upload root is unavailable: ${localBase} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    requested = resolve(relativeRoot, path);
    if (!inside(relativeRoot, requested)) {
      throw new Error(`relative upload escapes its bound workspace: ${path}`);
    }
  }
  let canonical: string;
  try {
    canonical = realpathSync(requested);
  } catch (error) {
    throw new Error(`upload does not exist: ${path} (${error instanceof Error ? error.message : String(error)})`);
  }
  if (relativeRoot && !inside(relativeRoot, canonical)) {
    throw new Error(`relative upload escapes its bound workspace through a symlink: ${path}`);
  }
  const stats = statSync(canonical);
  if (!stats.isFile()) throw new Error(`upload is not a regular file: ${path}`);
  if (stats.size > MAX_UPLOAD_BYTES) {
    throw new Error(`upload exceeds the 10 MiB limit: ${path} (${stats.size} bytes)`);
  }
  const mimeType = inferMimeType(canonical);
  if (imageOnly && !isNativeImageMimeType(mimeType)) {
    throw new Error(`--image supports PNG, JPEG, GIF, WebP, or AVIF native image inputs: ${path}`);
  }
  return { path: canonical, name: basename(canonical), mimeType, size: stats.size };
}

function sameUpload(
  metadata: UploadMetadata,
  expected: { uploadId: string; name: string; mimeType: string; size: number; sha256: string },
): boolean {
  return metadata.uploadId === expected.uploadId
    && metadata.name === expected.name
    && metadata.mimeType === expected.mimeType
    && metadata.size === expected.size
    && metadata.sha256.toLocaleLowerCase() === expected.sha256;
}

async function putUpload(
  api: Api,
  commandId: string,
  id: string,
  source: ReturnType<typeof uploadSource>,
): Promise<UploadMetadata> {
  // The stable ID exists before bytes are read. An ambiguous PUT can therefore
  // be reconciled by GET and explicitly retried without creating another blob.
  const bytes = readFileSync(source.path);
  if (bytes.byteLength !== source.size) {
    throw new Error(`upload changed after preflight and no bytes were sent: ${source.path}`);
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const expected = { uploadId: id, ...source, sha256 };
  try {
    const metadata = await api.putUpload(id, source.name, source.mimeType, bytes);
    if (!sameUpload(metadata, expected)) {
      throw new Error(`server returned mismatched immutable metadata for upload ${id}`);
    }
    return metadata;
  } catch (error) {
    let metadata: UploadMetadata | undefined;
    try {
      metadata = await api.uploadMetadata(id);
    } catch (lookupError) {
      throw new AmbiguousUploadError(id, commandId, lookupError);
    }
    if (metadata) {
      if (!sameUpload(metadata, expected)) {
        throw new Error(`upload ID ${id} already belongs to different immutable content`);
      }
      return metadata;
    }
    if (isServerDown(error)) throw new AmbiguousUploadError(id, commandId, error);
    throw error;
  }
}

function requireWorkspace(workspace: ReferenceWorkspace | undefined, kind: string): ReferenceWorkspace {
  if (!workspace) {
    throw new Error(
      `${kind} references require a selected project, explicit --cwd, or a resumed task with a durable cwd`,
    );
  }
  return workspace;
}

export function parseEventReference(spec: string): { taskId: string; eventSeq: number } {
  const separator = spec.lastIndexOf(':');
  const taskId = separator > 0 ? spec.slice(0, separator).trim() : '';
  const rawSeq = separator > 0 ? spec.slice(separator + 1).trim() : '';
  const eventSeq = Number(rawSeq);
  if (!taskId || !Number.isSafeInteger(eventSeq) || eventSeq < 1) {
    throw new Error(`invalid event reference "${spec}"; expected <task-id>:<positive-seq>`);
  }
  if (Array.from(taskId).length > 300) throw new Error('event reference task ID exceeds 300 characters');
  return { taskId, eventSeq };
}

export function formatReferenceDraft(draft: ReferenceDraft): string {
  switch (draft.kind) {
    case 'file': return `project file · ${draft.path}`;
    case 'folder': return `project folder · ${draft.path}`;
    case 'upload': return `${draft.imageOnly ? 'image' : 'upload'} · ${draft.path}`;
    case 'git_diff': return `Git ${draft.mode} diff${draft.path ? ` · ${draft.path}` : ' · whole project'}`;
    case 'task': return `task snapshot · ${draft.taskId}`;
    case 'event': return `task event · ${draft.taskId}:${draft.eventSeq}`;
  }
}

export function formatTaskReference(reference: TaskReference): string {
  const label = reference.label ? ` · ${reference.label}` : '';
  switch (reference.type) {
    case 'project_file': return `${reference.type} · ${reference.path}${label}`;
    case 'project_folder': return `${reference.type} · ${reference.path}${label}`;
    case 'upload': return `${reference.type} · ${reference.uploadId}${label}`;
    case 'git_diff': return `${reference.type} · ${reference.mode}${reference.paths?.length ? ` · ${reference.paths.join(', ')}` : ' · whole project'}${label}`;
    case 'task_event': return `${reference.type} · ${reference.taskId}${reference.eventSeq ? `:${reference.eventSeq}` : ' · bounded task snapshot'}${label}`;
  }
}

export async function resolveTaskReferences(
  api: Api,
  drafts: ReferenceDraft[],
  options: {
    commandId: string;
    project?: ProjectRecord;
    workspace?: ReferenceWorkspace;
    /** Base for relative upload/image source paths; absolute paths remain explicit and valid. */
    localBase?: string;
  },
): Promise<ResolvedReferences> {
  if (drafts.length > MAX_REFERENCES_PER_TURN) {
    throw new Error(`at most ${MAX_REFERENCES_PER_TURN} references may be attached to one turn`);
  }
  if (drafts.length === 0) return { references: [], uploads: [] };
  const inheritedWorkspace = options.project
    ? workspaceForProject(options.project)
    : options.workspace;

  // Complete every cheap/local validation before transferring any bytes.
  const prepared: PreparedReference[] = drafts.map((draft): PreparedReference => {
    switch (draft.kind) {
      case 'file': {
        const workspace = requireWorkspace(inheritedWorkspace, 'project file');
        return { kind: draft.kind, draft, workspace, path: relativeProjectPath(workspace, draft.path, 'file') };
      }
      case 'folder': {
        const workspace = requireWorkspace(inheritedWorkspace, 'project folder');
        return { kind: draft.kind, draft, workspace, path: relativeProjectPath(workspace, draft.path, 'folder') };
      }
      case 'git_diff': {
        const workspace = requireWorkspace(inheritedWorkspace, 'Git diff');
        assertGitWorkspace(workspace);
        return { kind: draft.kind, draft, workspace, path: draft.path ? relativeGitPath(workspace, draft.path) : undefined };
      }
      case 'upload':
        return {
          kind: draft.kind,
          draft,
          upload: uploadSource(draft.path, draft.imageOnly, options.localBase),
        };
      case 'task':
        if (!draft.taskId.trim()) throw new Error('task reference ID cannot be empty');
        if (Array.from(draft.taskId).length > 300) {
          throw new Error('task reference ID exceeds 300 characters');
        }
        return { kind: draft.kind, draft };
      case 'event':
        if (!draft.taskId.trim()) throw new Error('event reference task ID cannot be empty');
        if (Array.from(draft.taskId).length > 300) {
          throw new Error('event reference task ID exceeds 300 characters');
        }
        if (!Number.isSafeInteger(draft.eventSeq) || draft.eventSeq < 1) {
          throw new Error('event reference sequence must be a positive safe integer');
        }
        return { kind: draft.kind, draft };
    }
  });

  const priorTasks = new Map<string, Awaited<ReturnType<Api['run']>>>();
  for (const item of prepared) {
    if (item.draft.kind !== 'task' && item.draft.kind !== 'event') continue;
    const taskId = item.draft.taskId;
    let task = priorTasks.get(taskId);
    if (!task) {
      task = await api.run(taskId);
      priorTasks.set(taskId, task);
    }
    if (item.draft.kind === 'event') {
      const events = Array.isArray(task.events)
        ? task.events
        : Array.isArray(task.transcript)
          ? task.transcript
          : [];
      if (item.draft.eventSeq > events.length) {
        throw new Error(
          `task ${taskId} has ${events.length} durable event${events.length === 1 ? '' : 's'}; event ${item.draft.eventSeq} does not exist`,
        );
      }
    }
  }

  const references: TaskReference[] = [];
  const uploads: UploadMetadata[] = [];
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index]!;
    const id = descriptorId(options.commandId, item.draft, index);
    switch (item.kind) {
      case 'file':
        references.push({
          id,
          type: 'project_file',
          ...(item.workspace.projectId ? { projectId: item.workspace.projectId } : {}),
          path: item.path,
          label: referenceLabel(item.path),
        });
        break;
      case 'folder':
        references.push({
          id,
          type: 'project_folder',
          ...(item.workspace.projectId ? { projectId: item.workspace.projectId } : {}),
          path: item.path,
          label: referenceLabel(item.path === '.' ? item.workspace.label : item.path),
        });
        break;
      case 'git_diff':
        references.push({
          id,
          type: 'git_diff',
          ...(item.workspace.projectId ? { projectId: item.workspace.projectId } : {}),
          mode: item.draft.mode,
          ...(item.path ? { paths: [item.path] } : {}),
          label: referenceLabel(item.path ? `${item.draft.mode} diff · ${item.path}` : `${item.draft.mode} diff`),
        });
        break;
      case 'upload': {
        const stableUploadId = uploadId(options.commandId, item.draft, index);
        const metadata = await putUpload(api, options.commandId, stableUploadId, item.upload);
        uploads.push(metadata);
        references.push({
          id,
          type: 'upload',
          uploadId: metadata.uploadId,
          label: referenceLabel(metadata.name),
        });
        break;
      }
      case 'task':
        references.push({
          id,
          type: 'task_event',
          taskId: item.draft.taskId,
          label: referenceLabel(`bounded task snapshot · ${item.draft.taskId}`),
        });
        break;
      case 'event':
        references.push({
          id,
          type: 'task_event',
          taskId: item.draft.taskId,
          eventSeq: item.draft.eventSeq,
          label: referenceLabel(`event ${item.draft.eventSeq} · ${item.draft.taskId}`),
        });
        break;
    }
  }
  return { references, uploads };
}
