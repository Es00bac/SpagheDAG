import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ContentBlock, PromptCapabilities } from "@agentclientprotocol/sdk";
import { ATTACHMENTS_DIR, ensureDataDirs } from "./config.js";
import { workspacePath } from "./acp/clientResources.js";
import {
  getProject,
  getRun,
  getTaskEvent,
  getUpload,
  listTaskEvents,
  saveTaskReferences,
  saveUpload,
} from "./store.js";
import type {
  TaskReferenceAssociation,
  TaskReferenceInput,
  TaskReferenceRecord,
  TaskReferenceType,
  TaskReferenceView,
  UploadRecord,
  WsEvent,
  ProjectRecord,
} from "./types.js";
import { assertNoConfiguredGitFilters, safeGitText } from "./safeGit.js";

export const MAX_REFERENCES_PER_TURN = 20;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_PROJECT_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_SNAPSHOT_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_SNAPSHOT_TEXT_AGGREGATE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_DELIVERY_TEXT_BYTES = 512 * 1024;
export const MAX_FOLDER_ENTRIES = 200;
export const MAX_DIFF_BYTES = 3 * 1024 * 1024;
export const MAX_GIT_PATHS = 20;

const OMITTED_FOLDER_NAMES = new Set([
  ".git", ".hg", ".svn", ".cache", ".next", ".nuxt", ".turbo",
  ".venv", "venv", "__pycache__", "node_modules", "vendor", "dist",
  "build", "coverage", "target",
]);
const SENSITIVE_MANIFEST_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks))$/i;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TEXT_MIME = /^(text\/|application\/(?:json|xml|javascript|x-javascript|yaml|x-yaml|toml|sql|graphql))/;

export interface ReferenceResolutionOwner {
  taskId: string;
  cwd: string;
  projectId?: string;
  /** Prepared immutable project boundary committed with task admission. */
  projectRecord?: ProjectRecord;
  association: TaskReferenceAssociation;
}

export interface ReferenceDeliveryPlan {
  referenceId: string;
  referenceType: TaskReferenceType;
  label?: string;
  mode:
    | "native_image"
    | "native_audio"
    | "embedded_context"
    | "resource_link"
    | "text_fallback"
    | "metadata_only";
  reason: string;
  truncated: boolean;
}

function sha256(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function blobPath(hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("invalid managed blob hash");
  return path.join(ATTACHMENTS_DIR, "blobs", hash);
}

function ensureBlob(bytes: Buffer, hash = sha256(bytes)): string {
  ensureDataDirs();
  const destination = blobPath(hash);
  if (fs.existsSync(destination)) return hash;
  const temporary = `${destination}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(temporary, destination);
  } catch (error) {
    if (!fs.existsSync(destination)) throw error;
    fs.unlinkSync(temporary);
  }
  return hash;
}

export function readManagedBlob(hash: string): Buffer {
  const bytes = fs.readFileSync(blobPath(hash));
  if (sha256(bytes) !== hash) throw new Error("managed attachment failed integrity verification");
  return bytes;
}

function normalizeMimeType(value: string | undefined): string {
  const mime = (value ?? "application/octet-stream").split(";", 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)
    ? mime.slice(0, 200)
    : "application/octet-stream";
}

export function normalizeUploadName(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new Error("x-spaghedag-filename must be valid percent-encoded UTF-8");
  }
  const normalized = path.basename(decoded.normalize("NFC")).trim();
  if (!normalized || Array.from(normalized).length > 255 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error("upload filename must be a non-empty basename without control characters");
  }
  return normalized;
}

export function ingestUpload(input: {
  uploadId: string;
  name: string;
  mimeType?: string;
  bytes: Buffer;
  at?: number;
}): { record: UploadRecord; replayed: boolean } {
  if (!UUID_PATTERN.test(input.uploadId)) throw new Error("uploadId must be a UUID");
  if (input.bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`upload exceeds the ${MAX_UPLOAD_BYTES}-byte limit`);
  }
  const uploadId = input.uploadId.toLowerCase();
  const name = normalizeUploadName(input.name);
  const mimeType = normalizeMimeType(input.mimeType);
  const hash = sha256(input.bytes);
  const proposed: UploadRecord = {
    uploadId,
    name,
    mimeType,
    size: input.bytes.byteLength,
    sha256: hash,
    createdAt: input.at ?? Date.now(),
  };
  const existing = getUpload(uploadId);
  if (existing) {
    if (
      existing.sha256 !== proposed.sha256
      || existing.size !== proposed.size
      || existing.name !== proposed.name
      || existing.mimeType !== proposed.mimeType
    ) {
      throw new Error("uploadId is already bound to different bytes or metadata");
    }
    ensureBlob(input.bytes, hash);
    return { record: existing, replayed: true };
  }
  ensureBlob(input.bytes, hash);
  const claim = saveUpload(proposed);
  if (!claim.created) {
    const record = claim.record;
    if (
      record.sha256 !== proposed.sha256
      || record.size !== proposed.size
      || record.name !== proposed.name
      || record.mimeType !== proposed.mimeType
    ) {
      throw new Error("uploadId is already bound to different bytes or metadata");
    }
    return { record, replayed: true };
  }
  return { record: claim.record, replayed: false };
}

function posixRelative(value: string, label = "reference path"): string {
  const normalized = value.replaceAll("\\", "/").trim();
  if (!normalized || normalized.includes("\0")) throw new Error(`${label} is invalid`);
  if (normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized)) {
    throw new Error(`${label} must be relative to the task workspace`);
  }
  return normalized;
}

function canonicalOwnerRoot(owner: ReferenceResolutionOwner, explicitProjectId?: string): {
  root: string;
  scope: "project" | "task_workspace";
  projectId?: string;
} {
  if (explicitProjectId && explicitProjectId !== owner.projectId) {
    throw new Error("reference projectId must match the task's project");
  }
  const canonicalCwd = fs.realpathSync(owner.cwd);
  if (!fs.statSync(canonicalCwd).isDirectory()) throw new Error("task workspace is unavailable");
  if (!owner.projectId) {
    return { root: canonicalCwd, scope: "task_workspace" };
  }
  const project = owner.projectRecord ?? getProject(owner.projectId);
  if (project && project.id !== owner.projectId) throw new Error("prepared task project identity mismatch");
  if (!project || project.trust !== "trusted") throw new Error("task project is unavailable or untrusted");
  const canonicalProject = fs.realpathSync(project.root);
  if (canonicalProject !== project.root || canonicalProject !== canonicalCwd) {
    throw new Error("task workspace no longer matches its immutable project root");
  }
  return { root: canonicalProject, scope: "project", projectId: project.id };
}

function targetInOwner(owner: ReferenceResolutionOwner, explicitProjectId: string | undefined, requested: string): {
  root: string;
  target: string;
  relative: string;
  scope: "project" | "task_workspace";
  projectId?: string;
} {
  const scope = canonicalOwnerRoot(owner, explicitProjectId);
  const requestedRelative = posixRelative(requested);
  const target = workspacePath(scope.root, requestedRelative);
  const relative = path.relative(scope.root, target).split(path.sep).join("/") || ".";
  return { ...scope, target, relative };
}

function extensionMime(name: string): string {
  const extension = path.extname(name).toLowerCase();
  return ({
    ".avif": "image/avif",
    ".gif": "image/gif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".json": "application/json",
    ".md": "text/markdown",
    ".css": "text/css",
    ".html": "text/html",
    ".js": "text/javascript",
    ".jsx": "text/javascript",
    ".ts": "text/typescript",
    ".tsx": "text/typescript",
    ".py": "text/x-python",
    ".rs": "text/x-rust",
    ".go": "text/x-go",
    ".sh": "text/x-shellscript",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
  } as Record<string, string>)[extension] ?? "application/octet-stream";
}

function sniffNativeMedia(bytes: Buffer, claimedMime: string): string | undefined {
  const hex = bytes.subarray(0, 16).toString("hex");
  const ascii = bytes.subarray(0, 16).toString("ascii");
  const detected =
    hex.startsWith("89504e470d0a1a0a") ? "image/png"
      : hex.startsWith("ffd8ff") ? "image/jpeg"
        : ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a") ? "image/gif"
          : ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP" ? "image/webp"
            : bytes.subarray(4, 12).toString("ascii").startsWith("ftypavif") ? "image/avif"
              : ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE" ? "audio/wav"
                : ascii.startsWith("OggS") ? "audio/ogg"
                  : ascii.startsWith("fLaC") ? "audio/flac"
                    : ascii.startsWith("ID3") || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) ? "audio/mpeg"
                      : undefined;
  return detected === normalizeMimeType(claimedMime) ? detected : undefined;
}

function validUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function utf8Prefix(value: string, limit: number): { text: string; truncated: boolean; bytes: number } {
  const source = Buffer.from(value, "utf8");
  if (source.byteLength <= limit) return { text: value, truncated: false, bytes: source.byteLength };
  let end = limit;
  while (end > 0 && (source[end]! & 0xc0) === 0x80) end -= 1;
  const text = source.subarray(0, end).toString("utf8") + "\n… context truncated by SpagheDAG …\n";
  return { text, truncated: true, bytes: end };
}

function safeText(value: string, sourceRoot?: string): string {
  let redacted = value
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+\/-]{12,}/gi, "$1 <redacted>")
    .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\b\s*[:=]\s*["']?[^\s,"'}]{6,}/gi, "$1=<redacted>");
  if (sourceRoot) redacted = redacted.split(sourceRoot).join("<source-workspace>");
  return redacted.replace(/\/home\/[^/\s]+/g, "<home>");
}

function referenceBase(
  owner: ReferenceResolutionOwner,
  input: TaskReferenceInput,
): Pick<TaskReferenceRecord, "id" | "type" | "label" | "taskId" | "association"> {
  return {
    id: input.id,
    type: input.type,
    ...(input.label ? { label: input.label } : {}),
    taskId: owner.taskId,
    association: owner.association,
  };
}

function estimatedTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

function projectFileReference(owner: ReferenceResolutionOwner, input: Extract<TaskReferenceInput, { type: "project_file" }>): TaskReferenceRecord {
  const located = targetInOwner(owner, input.projectId, input.path);
  const stat = fs.statSync(located.target);
  if (!stat.isFile()) throw new Error(`project_file is not a file: ${input.path}`);
  if (stat.size > MAX_PROJECT_FILE_BYTES) throw new Error(`project_file exceeds the ${MAX_PROJECT_FILE_BYTES}-byte limit`);
  const bytes = fs.readFileSync(located.target);
  const hash = sha256(bytes);
  const declaredMime = extensionMime(located.relative);
  const nativeMime = sniffNativeMedia(bytes, declaredMime);
  const text = !nativeMime && !bytes.includes(0) && validUtf8(bytes);
  const capturedAt = Date.now();
  if (text) {
    const retained = utf8Prefix(safeText(bytes.toString("utf8"), located.root), MAX_SNAPSHOT_TEXT_BYTES);
    return {
      ...referenceBase(owner, input),
      provenance: { type: input.type, scope: located.scope, ...(located.projectId ? { projectId: located.projectId } : {}), path: located.relative },
      snapshot: {
        sha256: hash,
        size: bytes.byteLength,
        mimeType: TEXT_MIME.test(declaredMime) ? declaredMime : "text/plain",
        binary: false,
        truncated: retained.truncated,
        storage: "inline_text",
        capturedAt,
        includedTextBytes: retained.bytes,
        estimatedInputTokens: estimatedTokens(retained.bytes),
      },
      deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
      content: { kind: "text", text: retained.text },
    };
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`binary project_file exceeds the ${MAX_UPLOAD_BYTES}-byte managed-attachment limit`);
  }
  ensureBlob(bytes, hash);
  const mimeType = nativeMime ?? declaredMime;
  return {
    ...referenceBase(owner, input),
    provenance: { type: input.type, scope: located.scope, ...(located.projectId ? { projectId: located.projectId } : {}), path: located.relative },
    snapshot: {
      sha256: hash,
      size: bytes.byteLength,
      mimeType,
      binary: true,
      truncated: false,
      storage: "managed_blob",
      capturedAt,
      estimatedInputTokens: 0,
    },
    deliveryPolicy: {
      textFallback: "metadata_only",
      acpEligible: nativeMime?.startsWith("image/") ? "image" : nativeMime?.startsWith("audio/") ? "audio" : "resource_link",
    },
    content: { kind: "managed_blob", sha256: hash },
  };
}

interface FolderManifestEntry {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number;
}

function folderReference(owner: ReferenceResolutionOwner, input: Extract<TaskReferenceInput, { type: "project_folder" }>): TaskReferenceRecord {
  const located = targetInOwner(owner, input.projectId, input.path);
  if (located.relative.split("/").some((segment) => OMITTED_FOLDER_NAMES.has(segment))) {
    throw new Error("project_folder points at an excluded VCS, dependency, build, or cache directory");
  }
  if (!fs.statSync(located.target).isDirectory()) throw new Error(`project_folder is not a directory: ${input.path}`);
  const entries: FolderManifestEntry[] = [];
  let truncated = false;
  let excludedDirectories = 0;
  let redactedEntries = 0;
  const visit = (directory: string): void => {
    const children = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      if (child.isDirectory() && OMITTED_FOLDER_NAMES.has(child.name)) {
        excludedDirectories += 1;
        continue;
      }
      if (SENSITIVE_MANIFEST_NAME.test(child.name)) {
        redactedEntries += 1;
        continue;
      }
      if (entries.length >= MAX_FOLDER_ENTRIES) {
        truncated = true;
        return;
      }
      const absolute = path.join(directory, child.name);
      const relative = path.relative(located.root, absolute).split(path.sep).join("/");
      const stat = fs.lstatSync(absolute);
      const type = child.isFile() ? "file" : child.isDirectory() ? "directory" : child.isSymbolicLink() ? "symlink" : "other";
      entries.push({ path: relative, type, ...(child.isFile() ? { size: stat.size } : {}) });
      // Symlinks are listed but never followed.
      if (child.isDirectory()) visit(absolute);
      if (truncated) return;
    }
  };
  visit(located.target);
  const manifest = JSON.stringify({
    version: 1,
    root: located.relative,
    entries,
    truncated,
    excludedDirectories,
    redactedEntries,
  }, null, 2);
  const bytes = Buffer.byteLength(manifest);
  return {
    ...referenceBase(owner, input),
    provenance: { type: input.type, scope: located.scope, ...(located.projectId ? { projectId: located.projectId } : {}), path: located.relative },
    snapshot: {
      sha256: sha256(manifest),
      size: bytes,
      mimeType: "application/vnd.spaghedag.folder-manifest+json",
      binary: false,
      truncated,
      storage: "manifest",
      capturedAt: Date.now(),
      itemCount: entries.length,
      includedTextBytes: bytes,
      estimatedInputTokens: estimatedTokens(bytes),
    },
    deliveryPolicy: { textFallback: "manifest", acpEligible: "embedded_context" },
    content: { kind: "text", text: manifest },
  };
}

function uploadReference(owner: ReferenceResolutionOwner, input: Extract<TaskReferenceInput, { type: "upload" }>): TaskReferenceRecord {
  const upload = getUpload(input.uploadId);
  if (!upload) throw new Error(`upload not found: ${input.uploadId}`);
  const bytes = readManagedBlob(upload.sha256);
  if (bytes.byteLength !== upload.size) throw new Error("managed upload size verification failed");
  const nativeMime = sniffNativeMedia(bytes, upload.mimeType);
  const text = !nativeMime && (TEXT_MIME.test(upload.mimeType) || (!bytes.includes(0) && validUtf8(bytes)));
  const capturedAt = Date.now();
  if (text) {
    const retained = utf8Prefix(safeText(bytes.toString("utf8")), MAX_SNAPSHOT_TEXT_BYTES);
    return {
      ...referenceBase(owner, input),
      provenance: { type: input.type, uploadId: upload.uploadId, name: upload.name },
      snapshot: {
        sha256: upload.sha256,
        size: upload.size,
        mimeType: TEXT_MIME.test(upload.mimeType) ? upload.mimeType : "text/plain",
        binary: false,
        truncated: retained.truncated,
        storage: "inline_text",
        capturedAt,
        includedTextBytes: retained.bytes,
        estimatedInputTokens: estimatedTokens(retained.bytes),
      },
      deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
      content: { kind: "text", text: retained.text },
    };
  }
  return {
    ...referenceBase(owner, input),
    provenance: { type: input.type, uploadId: upload.uploadId, name: upload.name },
    snapshot: {
      sha256: upload.sha256,
      size: upload.size,
      mimeType: nativeMime ?? upload.mimeType,
      binary: true,
      truncated: false,
      storage: "managed_blob",
      capturedAt,
      estimatedInputTokens: 0,
    },
    deliveryPolicy: {
      textFallback: "metadata_only",
      acpEligible: nativeMime?.startsWith("image/") ? "image" : nativeMime?.startsWith("audio/") ? "audio" : "resource_link",
    },
    content: { kind: "managed_blob", sha256: upload.sha256 },
  };
}

function gitOutput(root: string, args: string[]): string {
  try {
    return safeGitText(root, args, { maxBuffer: MAX_DIFF_BYTES * 4 });
  } catch {
    throw new Error("unable to snapshot Git diff for this task workspace");
  }
}

function diffReference(owner: ReferenceResolutionOwner, input: Extract<TaskReferenceInput, { type: "git_diff" }>): TaskReferenceRecord {
  if ((input.paths?.length ?? 0) > MAX_GIT_PATHS) throw new Error(`git_diff accepts at most ${MAX_GIT_PATHS} paths`);
  const scope = canonicalOwnerRoot(owner, input.projectId);
  const repositoryRoot = gitOutput(scope.root, ["rev-parse", "--show-toplevel"]).trim();
  const canonicalRepository = fs.realpathSync(repositoryRoot);
  const projectPrefix = path.relative(canonicalRepository, scope.root).split(path.sep).join("/");
  if (projectPrefix === ".." || projectPrefix.startsWith("../") || path.isAbsolute(projectPrefix)) {
    throw new Error("task workspace is not contained by its Git repository");
  }
  const requestedPaths = input.paths?.length ? input.paths.map((item) => posixRelative(item, "git diff path")) : ["."];
  for (const requested of requestedPaths) workspacePath(scope.root, requested);
  const pathspecs = requestedPaths.map((item) => {
    const normalized = item === "." ? projectPrefix || "." : [projectPrefix, item].filter(Boolean).join("/");
    return normalized;
  });
  try {
    assertNoConfiguredGitFilters(canonicalRepository, pathspecs);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "Git filter inspection failed");
  }
  const sections: string[] = [];
  if (input.mode === "staged" || input.mode === "both") {
    const staged = gitOutput(canonicalRepository, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--", ...pathspecs]);
    if (staged) sections.push(`# Staged changes\n${staged}`);
  }
  if (input.mode === "working" || input.mode === "both") {
    const working = gitOutput(canonicalRepository, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--", ...pathspecs]);
    if (working) sections.push(`# Working tree changes\n${working}`);
    const allUntracked = gitOutput(canonicalRepository, ["ls-files", "--others", "--exclude-standard", "--", ...pathspecs])
      .split(/\r?\n/).filter(Boolean).slice(0, 400);
    const untracked = allUntracked.filter((item) => {
      const segments = item.split("/");
      return !segments.some((segment) => OMITTED_FOLDER_NAMES.has(segment))
        && !SENSITIVE_MANIFEST_NAME.test(segments.at(-1) ?? "");
    }).slice(0, 200);
    if (untracked.length) sections.push(`# Untracked files (names only; content not embedded)\n${untracked.map((item) => `- ${item}`).join("\n")}`);
    const omittedUntracked = allUntracked.length - untracked.length;
    if (omittedUntracked > 0) sections.push(`# Omitted untracked entries\n${omittedUntracked} sensitive, generated, dependency, or cache path(s) omitted.`);
  }
  const full = safeText(sections.join("\n\n") || "No matching diff at snapshot time.", scope.root);
  const retained = utf8Prefix(full, MAX_DIFF_BYTES);
  return {
    ...referenceBase(owner, input),
    provenance: {
      type: input.type,
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      mode: input.mode,
      paths: requestedPaths,
    },
    snapshot: {
      sha256: sha256(full),
      size: Buffer.byteLength(full),
      mimeType: "text/x-diff",
      binary: false,
      truncated: retained.truncated,
      storage: "inline_text",
      capturedAt: Date.now(),
      includedTextBytes: retained.bytes,
      estimatedInputTokens: estimatedTokens(retained.bytes),
    },
    deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
    content: { kind: "text", text: retained.text },
  };
}

function eventNode(event: WsEvent): string | undefined {
  return "nodeId" in event && typeof event.nodeId === "string" ? event.nodeId : undefined;
}

function safeEventText(event: WsEvent, sourceRoot?: string): string {
  const node = eventNode(event);
  switch (event.type) {
    case "node-start":
      return `Model execution (${event.nodeId}): ${event.provider ?? "unknown"}/${event.model ?? "unknown"}${event.effort ? ` · ${event.effort}` : ""}.`;
    case "agent-turn-start":
      return `User continuation${node ? ` (${node})` : ""}:\n${safeText(event.prompt, sourceRoot)}`;
    case "agent-turn-end":
      return `Assistant turn${node ? ` (${node})` : ""} [${event.status}]:\n${safeText(event.output, sourceRoot)}`;
    case "run-end":
      return `Final output [${event.status}]:\n${safeText(event.finalOutput, sourceRoot)}`;
    case "adaptive-decision":
      return `Model routing${node ? ` (${node})` : ""}: ${event.selected ? `${event.selected.provider}/${event.selected.model}${event.selected.effort ? ` · ${event.selected.effort}` : ""}` : "no selection"}. ${safeText(event.reason, sourceRoot)}`;
    case "reference-delivery":
      return `Reference ${event.referenceId} planned for ${event.provider}/${event.model} as ${event.mode}: ${event.reason}`;
    case "text":
      return `Assistant stream${node ? ` (${node})` : ""}:\n${safeText(event.delta, sourceRoot)}`;
    case "node-end":
      return `Node ${event.nodeId} ended ${event.status}${event.error ? `: ${safeText(event.error, sourceRoot)}` : ""}.`;
    default:
      return `Event ${event.type}${node ? ` for ${node}` : ""}; raw tool, approval, terminal, and backend payloads are omitted by cross-task context policy.`;
  }
}

function taskEventReference(owner: ReferenceResolutionOwner, input: Extract<TaskReferenceInput, { type: "task_event" }>): TaskReferenceRecord {
  const sourceRun = getRun(input.taskId);
  if (!sourceRun) throw new Error(`referenced task not found: ${input.taskId}`);
  let fromSeq: number;
  let toSeq: number;
  let full: string;
  if (input.eventSeq !== undefined) {
    const event = getTaskEvent(input.taskId, input.eventSeq);
    if (!event) throw new Error(`referenced task event not found: ${input.taskId}:${input.eventSeq}`);
    fromSeq = input.eventSeq;
    toSeq = input.eventSeq;
    full = safeEventText(event.payload as WsEvent, sourceRun.cwd);
  } else {
    const events = listTaskEvents(input.taskId);
    fromSeq = events.length > 0 ? events[0]!.seq : 0;
    toSeq = events.at(-1)?.seq ?? 0;
    const selected = events.flatMap((event) => {
      const type = event.payload.type;
      return ["node-start", "agent-turn-start", "agent-turn-end", "run-end", "adaptive-decision"].includes(type)
        ? [`## Event ${event.seq}\n${safeEventText(event.payload as WsEvent, sourceRun.cwd)}`]
        : [];
    });
    full = [
      `# Prior task ${sourceRun.id}`,
      `## Original user prompt\n${safeText(sourceRun.prompt, sourceRun.cwd)}`,
      ...selected,
      ...(sourceRun.finalOutput && !selected.some((item) => item.includes("Final output"))
        ? [`## Final output\n${safeText(sourceRun.finalOutput, sourceRun.cwd)}`]
        : []),
    ].join("\n\n");
  }
  const retained = utf8Prefix(full, MAX_SNAPSHOT_TEXT_BYTES);
  return {
    ...referenceBase(owner, input),
    provenance: {
      type: input.type,
      taskId: input.taskId,
      ...(input.eventSeq !== undefined ? { requestedEventSeq: input.eventSeq } : {}),
      fromSeq,
      toSeq,
    },
    snapshot: {
      sha256: sha256(full),
      size: Buffer.byteLength(full),
      mimeType: "text/markdown",
      binary: false,
      truncated: retained.truncated,
      storage: "inline_text",
      capturedAt: Date.now(),
      includedTextBytes: retained.bytes,
      estimatedInputTokens: estimatedTokens(retained.bytes),
    },
    deliveryPolicy: { textFallback: "embedded_text", acpEligible: "embedded_context" },
    content: { kind: "text", text: retained.text },
  };
}

export function resolveTaskReferences(
  owner: ReferenceResolutionOwner,
  inputs: TaskReferenceInput[] | undefined,
  options: { persist?: boolean } = {},
): TaskReferenceRecord[] {
  const requested = inputs ?? [];
  if (requested.length > MAX_REFERENCES_PER_TURN) throw new Error(`a turn accepts at most ${MAX_REFERENCES_PER_TURN} references`);
  const ids = new Set<string>();
  const records = requested.map((input): TaskReferenceRecord => {
    if (ids.has(input.id)) throw new Error(`duplicate reference id: ${input.id}`);
    ids.add(input.id);
    switch (input.type) {
      case "project_file": return projectFileReference(owner, input);
      case "project_folder": return folderReference(owner, input);
      case "upload": return uploadReference(owner, input);
      case "git_diff": return diffReference(owner, input);
      case "task_event": return taskEventReference(owner, input);
    }
  });
  const aggregate = records.reduce((sum, record) => sum + (record.snapshot.includedTextBytes ?? 0), 0);
  if (aggregate > MAX_SNAPSHOT_TEXT_AGGREGATE_BYTES) {
    throw new Error(`resolved text exceeds the ${MAX_SNAPSHOT_TEXT_AGGREGATE_BYTES}-byte snapshot limit`);
  }
  if (options.persist !== false) saveTaskReferences(records);
  return records;
}

export function taskReferenceView(record: TaskReferenceRecord): TaskReferenceView {
  const { content: _content, ...view } = record;
  return view;
}

function referenceName(record: TaskReferenceRecord): string {
  if (record.label) return record.label;
  if (record.provenance.type === "upload") return record.provenance.name;
  if (record.provenance.type === "project_file" || record.provenance.type === "project_folder") return record.provenance.path;
  if (record.provenance.type === "git_diff") return `Git diff (${record.provenance.mode})`;
  return record.provenance.requestedEventSeq
    ? `Task ${record.provenance.taskId} event ${record.provenance.requestedEventSeq}`
    : `Task ${record.provenance.taskId} through event ${record.provenance.toSeq}`;
}

function metadataText(record: TaskReferenceRecord): string {
  return `[Reference ${record.id}: ${referenceName(record)}; ${record.snapshot.mimeType ?? "unknown type"}; ${record.snapshot.size} bytes; sha256 ${record.snapshot.sha256}; binary content not embedded in text.]`;
}

function fairText(record: TaskReferenceRecord, quota: number): { text: string; truncated: boolean } | undefined {
  if (record.content?.kind !== "text") return undefined;
  const retained = utf8Prefix(record.content.text, quota);
  const header = `## Reference: ${referenceName(record)}\nID: ${record.id}\nType: ${record.type}\nSHA-256: ${record.snapshot.sha256}\n`;
  return { text: `${header}\n${retained.text}`, truncated: record.snapshot.truncated || retained.truncated };
}

function deliveryQuota(records: TaskReferenceRecord[], budget = DEFAULT_DELIVERY_TEXT_BYTES): number {
  const textCount = Math.max(1, records.filter((record) => record.content?.kind === "text").length);
  return Math.max(4 * 1024, Math.floor(budget / textCount));
}

export function buildTextReferenceContext(
  records: TaskReferenceRecord[],
  budget = DEFAULT_DELIVERY_TEXT_BYTES,
): { text: string; plans: ReferenceDeliveryPlan[] } {
  if (records.length === 0) return { text: "", plans: [] };
  const quota = deliveryQuota(records, budget);
  const sections: string[] = [];
  const plans: ReferenceDeliveryPlan[] = [];
  for (const record of records) {
    const rendered = fairText(record, quota);
    if (rendered) {
      sections.push(rendered.text);
      plans.push({
        referenceId: record.id,
        referenceType: record.type,
        ...(record.label ? { label: record.label } : {}),
        mode: "text_fallback",
        reason: rendered.truncated
          ? `text fallback prepared within a fair ${quota}-byte per-reference delivery budget`
          : "text fallback prepared for a provider without typed prompt blocks",
        truncated: rendered.truncated,
      });
    } else {
      sections.push(metadataText(record));
      plans.push({
        referenceId: record.id,
        referenceType: record.type,
        ...(record.label ? { label: record.label } : {}),
        mode: "metadata_only",
        reason: "binary bytes are never embedded in a legacy text prompt",
        truncated: record.snapshot.truncated,
      });
    }
  }
  return { text: `# Resolved task references\n\n${sections.join("\n\n---\n\n")}`, plans };
}

export function buildAcpReferenceBlocks(
  records: TaskReferenceRecord[],
  capabilities: PromptCapabilities | undefined,
  budget = DEFAULT_DELIVERY_TEXT_BYTES,
): { blocks: ContentBlock[]; plans: ReferenceDeliveryPlan[] } {
  const blocks: ContentBlock[] = [];
  const plans: ReferenceDeliveryPlan[] = [];
  const quota = deliveryQuota(records, budget);
  for (const record of records) {
    const rendered = fairText(record, quota);
    const uri = `spaghedag://tasks/${encodeURIComponent(record.taskId)}/references/${record.id}`;
    if (rendered) {
      if (capabilities?.embeddedContext) {
        blocks.push({
          type: "resource",
          resource: { uri, mimeType: record.snapshot.mimeType ?? "text/plain", text: rendered.text },
        });
        plans.push({
          referenceId: record.id,
          referenceType: record.type,
          ...(record.label ? { label: record.label } : {}),
          mode: "embedded_context",
          reason: rendered.truncated
            ? `agent accepts embedded context; content bounded to a fair ${quota}-byte share`
            : "agent advertised embedded-context support",
          truncated: rendered.truncated,
        });
      } else {
        blocks.push({ type: "text", text: rendered.text });
        plans.push({
          referenceId: record.id,
          referenceType: record.type,
          ...(record.label ? { label: record.label } : {}),
          mode: "text_fallback",
          reason: rendered.truncated
            ? `agent did not advertise embedded context; text bounded to a fair ${quota}-byte share`
            : "agent did not advertise embedded-context support",
          truncated: rendered.truncated,
        });
      }
      continue;
    }
    const mime = record.snapshot.mimeType ?? "application/octet-stream";
    const bytes = record.content?.kind === "managed_blob" ? readManagedBlob(record.content.sha256) : undefined;
    if (bytes && record.deliveryPolicy.acpEligible === "image" && capabilities?.image) {
      blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: mime, uri });
      plans.push({
        referenceId: record.id,
        referenceType: record.type,
        ...(record.label ? { label: record.label } : {}),
        mode: "native_image",
        reason: "verified media signature and agent-advertised image support",
        truncated: false,
      });
      continue;
    }
    if (bytes && record.deliveryPolicy.acpEligible === "audio" && capabilities?.audio) {
      blocks.push({ type: "audio", data: bytes.toString("base64"), mimeType: mime });
      plans.push({
        referenceId: record.id,
        referenceType: record.type,
        ...(record.label ? { label: record.label } : {}),
        mode: "native_audio",
        reason: "verified media signature and agent-advertised audio support",
        truncated: false,
      });
      continue;
    }
    blocks.push({ type: "text", text: metadataText(record) });
    blocks.push({
      type: "resource_link",
      uri,
      name: referenceName(record),
      mimeType: mime,
      size: record.snapshot.size,
      description: "Immutable SpagheDAG-managed reference; binary bytes were not embedded because the agent did not advertise the required media capability.",
    });
    plans.push({
      referenceId: record.id,
      referenceType: record.type,
      ...(record.label ? { label: record.label } : {}),
      mode: "resource_link",
      reason: (mime.startsWith("image/") || mime.startsWith("audio/"))
        && record.deliveryPolicy.acpEligible === "resource_link"
        ? "untrusted media metadata did not match an allowlisted byte signature"
        : mime.startsWith("image/") || mime.startsWith("audio/")
          ? "agent did not advertise the required native media capability"
        : "opaque binary references use ACP's baseline resource-link representation",
      truncated: record.snapshot.truncated,
    });
  }
  return { blocks, plans };
}

export function referenceNeedsVision(records: TaskReferenceRecord[]): boolean {
  return records.some((record) => record.deliveryPolicy.acpEligible === "image");
}

/** Bounded, root-free descriptors used by routing/category heuristics. */
export function referenceClassificationText(records: TaskReferenceRecord[]): string {
  if (records.length === 0) return "";
  const labels = records.slice(0, MAX_REFERENCES_PER_TURN).map((record) => {
    const provenance = record.provenance;
    const source = provenance.type === "project_file" || provenance.type === "project_folder"
      ? provenance.path
      : provenance.type === "upload"
        ? provenance.name
        : provenance.type === "git_diff"
          ? `git diff ${provenance.paths.join(" ")}`
          : `prior task event ${provenance.fromSeq}-${provenance.toSeq}`;
    return `${record.type}: ${source} (${record.snapshot.mimeType ?? "unknown"})`;
  });
  return `\n\nReferenced context descriptors:\n${labels.join("\n")}`;
}
