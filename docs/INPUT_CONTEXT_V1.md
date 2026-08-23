# SpagheDAG input and context contract v1

Status: **shipped foundation**  
Date: **2026-08-21**

SpagheDAG treats prompt context as durable typed evidence, not as invisible
text pasted into a prompt. A reference is requested by a client, resolved and
frozen by the server, associated with one task command, and then prepared for
each model according to that agent's advertised capabilities. The web context
ledger and `reference-delivery` task events expose those stages separately.

## Descriptor wire

`task.start` and `turn.continue` accept at most 20 `references`. Every
descriptor has a client-created UUID `id`, a `type`, and an optional `label`:

```ts
type TaskReferenceInput =
  | { id: string; type: "project_file"; projectId?: string; path: string; label?: string }
  | { id: string; type: "project_folder"; projectId?: string; path: string; label?: string }
  | { id: string; type: "upload"; uploadId: string; label?: string }
  | { id: string; type: "git_diff"; projectId?: string; mode: "working" | "staged" | "both"; paths?: string[]; label?: string }
  | { id: string; type: "task_event"; taskId: string; eventSeq?: number; label?: string };
```

An omitted `eventSeq` means a bounded, sanitized snapshot of the referenced
task through the command's resolution point. An exact sequence freezes one
durable event. A continuation may reference an earlier event from its own task;
the snapshot cannot grow after it has been resolved.

Managed upload bytes use a separate idempotent boundary:

- `PUT /api/uploads/:uploadId` with a UUID, raw body,
  `x-spaghedag-upload-id`, percent-encoded `x-spaghedag-filename`, and the
  actual `Content-Type`;
- `GET /api/uploads/:uploadId` to reconcile a lost response;
- the same ID and identical bytes/metadata replay safely; rebinding an ID is a
  conflict;
- upload bytes never enter the task-command outbox or JSON event stream.

## Resolution and safety

Project file, folder, and diff paths are relative to the task's immutable
trusted project, or to an explicitly bound ad-hoc task root. An explicit
`projectId` must match the task. Canonical-path and existing-ancestor checks
reject `..`, absolute descriptor paths, and symlink escapes. References cannot
silently fall back to SpagheDAG's launch directory.

Resolution creates an immutable record with association/command provenance,
SHA-256, byte size, MIME, capture time, truncation state, storage class, and
estimated text tokens. Public APIs and exports omit snapshot content and host
roots. Folder references are deterministic manifests capped at 200 entries;
they do not ingest a whole tree, follow symlinks, descend into VCS/dependency/
build caches, or list common secret-file names. Prior-task snapshots omit raw
tools, approvals, terminals, and backend payloads and redact roots and common
credential forms.

Current limits are 10 MiB per managed upload, 2 MiB of retained text per
reference, 4 MiB aggregate retained text per turn, 3 MiB per Git diff, and 20
Git paths. Model delivery has a separate 512 KiB aggregate text budget shared
fairly across references. The durable snapshot may therefore be larger than
what one model receives; both truncation decisions remain visible.

## Model delivery

For ACP agents, SpagheDAG reads `promptCapabilities` from initialization:

- text becomes embedded context when supported, otherwise bounded text;
- PNG, JPEG, GIF, WebP, AVIF, WAV, MP3, Ogg, and FLAC become native blocks only
  when byte signatures match the claimed MIME and the agent advertises the
  matching image/audio capability;
- unsupported or opaque binary data becomes explicit metadata plus a
  descriptive resource link; it is never smuggled into a generic text prompt
  as base64;
- legacy/text-only transports receive bounded text or metadata-only fallback.

Every attempted node delivery emits a durable
`spaghedag.task-events/reference-delivery@1` envelope. Its payload identifies
the reference, node, provider, model, mode, rationale, and truncation. The
event's `phase: "prepared"` proves the dispatch plan, not that a remote model
consumed it; node/turn completion is the outcome evidence. Verified image
references also set the routing task's vision requirement so text-only model
transports are not selected accidentally.

## Client workflows

- **Web:** type `@` for project files/folders, diff, prior task, or current
  event; use Files/Diff **+ Context**; or upload/drop/paste media. Chips retain
  state across rejected/conflicting commands. The context ledger shows the
  frozen snapshot and chronological per-model delivery plans.
- **TUI:** stage with `/attach file|folder|upload|image|diff|task|event`, inspect
  with `/attachments` or `/refs`, remove with `/detach`, and use `Tab` for
  root-confined path completion.
- **Headless:** use repeatable `--file`, `--folder`, `--upload`, `--image`,
  `--git-diff`, `--task-ref`, and `--event-ref`; `--git-diff-mode` chooses the
  diff source. These flags require a new prompt or prompted continuation.
- **Audit:** `GET /api/runs/:taskId/references` returns the metadata-only
  ledger. Task export v2 includes the same metadata, not managed bytes or
  inline content.

## Deliberate remaining gaps

This foundation does not yet implement selected line/range references,
browser-element snapshots, URL ingestion, PDF/video extraction, cross-project
leases, or attachment retention/garbage collection. Binary resource links are
descriptive local references when native ACP delivery is unavailable. A
pre-run validation failure can leave an unclaimed upload or snapshot for later
garbage collection; an applied task cannot be missing the reference IDs
acknowledged by its durable command receipt.
