# SpagheDAG runtime contract

## Architecture

SpagheDAG is a durable orchestration client for Agent Client Protocol (ACP)
agents. It uses the official TypeScript ACP SDK over stdio NDJSON. Adapter
processes own vendor authentication and tool execution; SpagheDAG owns task
identity, event ordering, routing, policy, scheduling, and presentation.

The authoritative database is SQLite in WAL mode. `run_events` is append-only
with a unique per-run sequence. `agent_sessions` preserves native vendor
session IDs. `provider_state` preserves quota cooldowns across restarts.
`task_commands` preserves idempotency claims, revision preconditions, and
settled receipts. `task_runtime`, `execution_generations`,
`scheduler_generations`, `scheduler_work_items`, `execution_checkpoints`,
`effects`, and `effect_transitions` form the recovery foundation. Checkpoints
are restorable only for the verified deterministic-linear scheduler subset;
every other graph family remains observational and non-restorable.
`projects` stores explicitly trusted canonical workspace roots and their
operator metadata. A new task records both its immutable `projectId` and
resolved `cwd`; legacy and explicitly ad-hoc tasks may have only `cwd`.
`uploads` records client-addressed managed blobs, while `task_references`
stores immutable typed snapshots and their stable task/operator-turn
association. Binary bytes live only in `data/attachments/blobs`; command
envelopes, run JSON, generic REST responses, and prompt text contain no base64.
`knowledge_entries` stores editable project/global records, their structured
context, outcome tallies, and bounded addendum history. `model_observations`
stores context-specific execution and judged-comparison evidence keyed by task
kind/category, project area, stage, model, and reasoning level. JSON run files
and explicit task-export bundles are projections of this state, not the
event-order authority.

## Providers

Canonical provider IDs are `claude`, `codex`, `kimi`, `kimi-api`, and `glm`.

ACP is valid for `claude`, `codex`, `kimi`, and `glm`. `kimi-api` is an
explicit legacy/tool-less transport and must not be configured with
`runtime: "acp"`.

Adapter profiles:

- Codex: `npx -y @agentclientprotocol/codex-acp@1.6.2`
- Claude: `npx -y @agentclientprotocol/claude-agent-acp@0.70.0`
- Kimi: `kimi acp`
- GLM: `npx -y glm-acp-agent@1.6.0`

ACP adapters advertise their actual models, modes, configuration options, and
capabilities when a session is created. Those values are emitted in the
`agent-session` event and vendor-specific data is preserved in `agent-event`.

## Graph

```jsonc
{
  "id": "implementation-tournament",
  "name": "Implementation tournament",
  "preset": {
    "intent": "deliberation",
    "summary": "Operator-facing explanation of the executable policy.",
    "recommendedFor": "Workload guidance shown before a run.",
    "cost": "high",
    "latency": "deliberate",
    "learning": "intensive",
    "stages": ["Propose", "Judge", "Execute", "Verify"]
  },
  "nodes": [
    {
      "id": "agent",
      "type": "model",
      "label": "Codex",
      "position": { "x": 240, "y": 0 },
      "config": {
        "provider": "codex",
        "model": "gpt-5.6-sol",
        "runtime": "acp",
        "permissionPolicy": "ask",
        "sessionMode": "read-only",
        "browserMode": "headless",
        "effort": "high",
        "role": "Implement the requested change.",
        "timeoutSec": 1800
      }
    },
    {
      "id": "parallel",
      "type": "fanout",
      "label": "Parallel candidates",
      "position": { "x": 480, "y": 0 },
      "config": { "workspaceIsolation": "git-worktree" }
    }
  ],
  "edges": [
    { "id": "normal", "from": "agent", "to": "parallel", "kind": "success" },
    { "id": "quota", "from": "agent", "to": "fallback", "kind": "limit" },
    { "id": "failure", "from": "agent", "to": "repair", "kind": "fail" }
  ]
}
```

`preset` is optional operator-facing metadata. It describes usage, latency,
learning cadence, and a stage preview for selectors in the web UI and TUI; the
node/edge graph remains the only executable source of truth.

Node types: `input`, `task-profile`, `provider-state`, `literal`, `compare`,
`logic`, `branch`, `switch`, `monitor`, `memory-recall`, `model-experiment`,
`memory-write`, `reflection`, `condition`, `classify`, `adaptive`, `model`,
`review`, `fanout`, `merge`, and `output`. A graph is executed from its input node. Model-like prompts contain
the node role, original task, and upstream outputs. Review nodes add the
reviewer contract. Classify nodes choose a labeled success edge.

Every edge has an optional `channel: "control" | "data"`; omission means
`control` for saved-graph compatibility. Data edges persist their source and
target handles plus a derived `dataType` inspection hint. The compiler derives
the type again and validates endpoints, direction, compatibility, input
cardinality, required ports, data cycles, reachability, and graph entry. A
compile error prevents execution.

`task-profile` exposes the prompt, task kind, complexity, browser/vision need,
parallel benefit, and full JSON profile. `provider-state` exposes live
availability, active count, queue, capacity, cooldown, and full scheduler
state. `literal`, `compare`, `logic`, and `monitor` form deterministic typed
data flow. `branch` maps a Boolean data input to named `true`/`false` control
ports; `switch` matches a value against configured case ports and `default`.
Value graphs are evaluated lazily and live provider state is resampled at each
routing boundary.

`memory-recall` is a data node exposing `preferredModel: text`, `confidence:
number`, `comparisonRecommended: boolean`, and the underlying `memory: json`.
`model-experiment` is a control node with an optional Boolean recommendation
input and a `plan`, `execute`, or `verify` skill context; in automatic mode it
compares two to four provider-diverse, read-only solutions only when estimated
information value reaches its configured threshold and cooldown. A graph hint
may decline an experiment but cannot bypass that cost gate; `always` is the
explicit override. A separately routed judge writes structured scores and the
comparison record. `memory-write` persists upstream text as a configurable
knowledge kind. Generated memory writes, comparisons, and reflections use a
conservative structured-context plus lexical similarity check. A match updates
the existing record, increments occurrence and success/failure/neutral tallies,
and attaches a dated source-run addendum when the evidence text is materially
new; an exact duplicate only increments the tally. Manual notes never merge
implicitly. `reflection` runs at a configurable observation cadence and writes
a bounded number of editable, confidence-labelled insights through the same
consolidation path.

Condition nodes are deterministic If/Else routers modeled after Flow's
explicit conditional ports. A success edge may persist `sourceHandle: "true"`
or `sourceHandle: "false"` (the legacy edge label remains accepted). Supported
signals include task complexity/kind, browser or vision need, parallel benefit,
and live provider availability. The evaluated value and chosen branch are
durably emitted as a `condition` event.

Adaptive nodes re-score models before every stage from per-model capability
metadata, the scheduler's current active/queued/cooldown state, and durable
context evidence. Every observation records a coarse task kind, a stable
specific category, additional category tags, a project-relative area, the area
inference source, workflow stage, reasoning level, and routing provenance.
Concrete tool/file paths take precedence over task-text area inference.
Execution completion/failure, latency, and token counts are mechanical
observations; only structured judge results change learned quality. Routing
uses exact project/category/area/effort evidence first, then discounted related
area and cross-project evidence as a hierarchical backoff. A Jeffreys prior and
visible reliability interval resist tiny samples, cross-project mechanical
evidence is weighted at 0.18 before other context discounts, evidence decays
with a 90-day half-life, and the learned capability adjustment is capped at ±8
points. Negative evidence never filters a model, preserving future
exploration and recovery from stale beliefs. A
complex run can contain planning, independent proposals, synthesis, execution,
verification, and revision waves. A valid planner `<adaptive-plan>` manifest
becomes a bounded dependency graph (24 subtasks maximum): lower-complexity
ready work runs first, shared-workspace mutations are serialized, and only
explicitly read-only peers can run concurrently. Provider-family diversity
treats Kimi ACP and Kimi API as one family for candidate/judge separation.

Fanout success children run concurrently. With `git-worktree`, each child gets
a detached clean worktree. Worktree paths are included in branch output passed
to a merge/reviewer and are retained for inspection. A dirty or non-git source
emits a shared-workspace fallback event.

Provider concurrency is acquired before either ACP or legacy execution. A
detected usage/rate limit records a durable cooldown and produces node status
`limit`, so the graph follows a normal limit edge.

## Permission policy

ACP permission requests are escalation requests: an agent may not request
permission for actions its current mode already permits. SpagheDAG therefore
selects a conservative advertised mode before applying its broker policy.

- `ask`: select a manual/read-only mode when advertised and pause on requests.
- `allow`: select the normal agent/default mode and auto-select an advertised
  allow-once option for escalation requests.
- `deny`: select `dontAsk`, read-only, or plan mode when advertised and reject
  remaining escalation requests.

The host also enforces this policy for ACP client filesystem/terminal methods,
because provider modes do not consistently escalate workspace writes. Text-file
writes and terminal calls that are not provably read-only are brokered even when
the agent itself omits a permission request.

An explicit `sessionMode` overrides the automatic mode choice.

## Browser

`browserMode: "headless" | "headed"` adds Microsoft Playwright MCP as an
isolated stdio MCP server in the ACP `session/new`, `session/resume`, or
`session/load` request. Artifacts are stored under `data/browser`. `off` is the
default. Headed mode opens a separate local browser window.

This agent-side browser is distinct from the operator browser in the task UI.
The operator browser owns isolated, tabbed Chromium contexts and exposes a
resizable rendered viewport plus navigation, direct click/keyboard/paste/
scroll control, DOM element inspection, safe element context, page text, and
console capture.
Operator browser and PTY sessions are process-local and are not durable task
events.

## Managed MCP registry

SpagheDAG also owns a provider-neutral MCP registry separate from the optional
built-in browser. `GET /api/mcp` and `GET /api/mcp/:serverId` expose the live
user/project catalog. `POST /api/mcp/commands` accepts durable
`spaghedag.mcp-commands` v1 `mcp.put`, `mcp.set-enabled`, and `mcp.delete`
envelopes with stable command IDs and an exact global expected revision.
STDIO commands are absolute argv arrays with no shell or PATH lookup; HTTP/SSE
URLs cannot contain embedded credentials, query strings, or fragments;
environment and header credentials are references to host environment variable
names, never stored secret values.

New task commands may omit MCP selection (capture the enabled admission-time
default), request `{mode: "none"}`, request all enabled entries with the exact
live catalog digest, or name explicit stable server IDs with that digest. The
resolved catalog is frozen on the task. `GET /api/runs/:id/mcp` returns that
snapshot, and later live registry mutation cannot alter it. Model-like graph
nodes may inherit, remove, or explicitly narrow the frozen set; they cannot add
an unbound live entry. Fork and fresh-context replay retain the exact digest and
catalog provenance.

Every ACP dispatch emits `mcp-session-configuration` phases for host
preparation, adapter acceptance, or failure, including the frozen catalog and
configuration digests, selected safe server identities/transports, credential
availability, adapter transport support, and session/resume truth. A non-ACP
runtime with a nonempty selection fails before provider dispatch instead of
silently dropping tools. The public event deliberately excludes STDIO paths,
arguments, URLs, headers, and secret values.

MCP v1 proves configuration capture and adapter admission, not end-server
health, tool enumeration, or provider obedience. `timeoutMs` is advisory,
OAuth is unsupported, provider tool policy is managed/unverified, and
redirect, DNS, and outbound-network controls remain adapter-owned. These
limitations are carried in the catalog capabilities and warnings rather than
being presented as successful health checks.

## Persistent instructions

Every newly admitted task freezes a provider-neutral instruction resolution
before model execution begins. The snapshot is stored on the run and reused by
every fixed, adaptive, and continued model turn; continuations never silently
re-read changed files. The server discovers, in increasing precedence order:

1. `AGENTS.md` and `INSTRUCTIONS.md` under
   `$SPAGHEDAG_CONFIG_HOME/spaghedag`, `$XDG_CONFIG_HOME/spaghedag`, or
   `~/.config/spaghedag`;
2. project-root `.spaghedag/INSTRUCTIONS.md`, `AGENTS.md`, and
   `AGENTS.override.md`;
3. nested `AGENTS.md` and `AGENTS.override.md`, ordered by directory depth and
   path, with an override after the normal file at the same scope.

Nested sources apply only beneath their project-relative `appliesTo` path.
Symlink files and directories are never followed, `.git`, `node_modules`, and
nested `.spaghedag` directories are not scanned, and all public paths are safe
labels rather than host absolute paths. Discovery is bounded to 128 retained
sources, 64 KiB per source, 256 KiB total, and 20,000 scanned directory
entries. Binary/invalid UTF-8, unreadable, truncated, and limit-omitted sources
produce durable warnings. A containment violation rejects task admission.

The stored shape is `spaghedag.instructions` version 1:

```jsonc
{
  "protocol": "spaghedag.instructions",
  "version": 1,
  "capturedAt": 1787300000000,
  "digest": "sha256",
  "sources": [{
    "id": "instruction_sha256",
    "scope": "user|project|subtree",
    "target": "all|claude|codex|kimi|kimi-api|glm",
    "name": "AGENTS.md",
    "displayPath": "project:src/AGENTS.md",
    "appliesTo": "src",
    "precedence": 4,
    "sha256": "sha256",
    "bytes": 1234,
    "content": "frozen UTF-8 text",
    "truncated": false,
    "capturedAt": 1787300000000
  }],
  "warnings": [],
  "limits": { "maxFiles": 128, "maxFileBytes": 65536, "maxTotalBytes": 262144 }
}
```

Discovery v1 emits `target: "all"`; the provider-specific target and filter
are reserved for explicit future configuration. Immediately before every
actual model dispatch SpagheDAG prefixes the applicable ordered stack exactly
once and appends `instruction-delivery`, recording node, provider, model,
source IDs/count, snapshot digest, bytes, truncation, and rationale. This is
the SpagheDAG-owned delivery contract; a vendor ACP process may also apply its
own ambient configuration, but SpagheDAG never relies on that behavior.

`GET /api/runs/:id/instructions` returns
`{ taskId, frozen, ...InstructionResolution }`. A pre-feature task returns a
normalized empty resolution with `frozen: false`, so clients never present
unprovable historical ambient behavior as a verified snapshot.

## Skills and saved commands

SpagheDAG owns a provider-neutral extension catalog for reusable Skills and
saved commands. Vendor layouts are compatibility inputs; adapters do not
independently rediscover or silently invoke ambient entries on behalf of the
runtime contract. Each entry has a canonical stable ID derived from its source
scope, format, and relative identity. Duplicate names remain separate and an
ambiguous alias requires a canonical ID.

The public catalog protocol is `spaghedag.extensions` version 1. Its catalog
view records whether it is live or task-frozen, task/workspace identity, capture
time, digest, entries, alias resolutions, conflicts, diagnostics, and explicit
limits. Every entry records:

- `kind`, canonical `id`, name/aliases, scope, source format and display-safe
  provenance;
- applicability, description/usage hints, enabled/valid/trust/support state,
  and user/model invocation policy;
- the source-specific argument dialect and hint plus preserved metadata;
- full SHA-256 hashes and byte counts for the entry, body, bundle, and bounded
  resource manifest; and
- typed diagnostics. Public paths never disclose an absolute host root.

Live discovery is inspection only. Task admission revalidates containment and
file identity, copies every retained byte into content-addressed managed
storage, hashes the final catalog, and stores it on the task before provider
dispatch. A source mutation, deletion, or symlink swap during capture fails
closed; policy metadata and resource manifests are parsed from the same
captured bytes. Later turns and restart/resume use the frozen catalog rather
than silently reading newer source state. Pre-feature tasks return
`frozen: false` with a durable legacy warning.

`task.start`, compatibility `turn.continue`, and `prompt.enqueue` accept:

```jsonc
{
  "extensions": {
    "explicit": [
      { "extensionId": "ext_<sha256>", "argsRaw": "optional raw arguments" }
    ],
    "implicit": "allow", // or "deny"
    "expectedCatalogDigest": "optional live-preview digest"
  }
}
```

Explicit selection requires a valid, enabled, invocable entry in a trusted or
managed scope. Untrusted project catalogs remain inspectable but cannot be
invoked. A supplied preview digest is an optimistic admission precondition;
source drift is visible rather than silently changing the requested entry.
Raw arguments are bounded and rendered by the versioned
`spaghedag.arguments/1` compatibility engine. Each source format receives only
its documented substitutions; unsupported or ambiguous vendor semantics are
preserved or degraded with diagnostics rather than guessed.

Host implicit selection is conservative: only valid, trusted, model-invocable
Skills are candidates, at most two high-confidence matches are admitted per
operator turn, `deny` suppresses both selection and catalog summaries, and
vendor compatibility entries whose native policy cannot be proven stay
explicit-only. This is host orchestration, not an uncontrolled provider model
choosing arbitrary local files. A continuation re-evaluates permitted implicit
matches against the new prompt while remaining on the frozen catalog.

Model-like graph nodes may set `config.extensionIds` to at most 16 canonical
IDs, `config.extensionArgs` to bounded inert raw argument strings keyed only by
those mounted IDs, and `config.implicitExtensions` to `inherit`, `allow`, or
`deny`. Graph activation is resolved against the task-frozen catalog and
journaled with reason `graph`. A graph-explicit mount takes precedence over a
turn-global selection of the same ID for that node; one extension body is
delivered at most once to a node.

Selected entries are rendered whole or rejected—never silently truncated.
Text support resources fit within a bounded shared delivery budget; assets,
binary files, scripts, and unavailable resources remain manifest-only with an
explicit reason. Selection never auto-executes a script, grants a tool,
preapproves an operation, or expands the provider's sandbox. Script bytes are
not placed in the frozen logical prompt. This does not prevent a coding harness
with ordinary workspace tools from accessing a live project script under its
normal permission policy, so imported tool lists and script policy are
audit-only in v1, not an enforcement claim.

Immediately before a provider dispatch the engine emits
`extension-catalog-delivery` with the budgeted candidate/selected/omitted IDs,
catalog and logical-payload digests, provider/model/effort, byte budget,
adapter-envelope version, and whether ambient vendor behavior is controlled.
Every selected entry also emits phased `extension-invocation` records
(`prepared`, `delivered`, `completed`, or `failed`) with activation reason,
arguments/render hashes, bundle/resource provenance, support state, and typed
diagnostics. These events prove what SpagheDAG prepared and delivered through
its adapter; they do not claim that a remote model obeyed the content or that a
vendor harness skipped its own ambient configuration.

REST views:

- `GET /api/extensions?projectId=<id>|cwd=<absolute>` — live catalog preview;
- `GET /api/extensions/:extensionId?projectId=<id>|cwd=<absolute>` — live,
  containment-revalidated detail;
- `GET /api/runs/:id/extensions` — exact frozen catalog or explicit legacy
  state;
- `GET /api/runs/:id/extensions/:extensionId` — frozen entry and support
  resource detail; and
- `GET /api/runs/:id/extension-invocations` — durable invocation ledger.

Task export version 2 may include an `extensions` member using
`spaghedag.extension-export` version 1. It includes the frozen catalog,
invocations, and each referenced CAS blob whole as base64 with its SHA-256, or
lists the blob as explicitly omitted. `coverage: "complete"` and
`portable: true` are emitted only when every referenced byte fits the bounded
export and verifies. Extension export content is sensitive operator data, not
a sanitized sharing format.

V1 deliberately does not provide mid-turn model-driven Skill loading,
catalog refresh/rebinding for an existing task, MCP OAuth/live tool discovery,
enforced imported tool allowlists, hook/plugin execution, or a marketplace.
Descriptor-backed capture currently requires `/proc/self/fd` or a usable
`/dev/fd`. A host without either returns an empty catalog and the explicit
`EXTENSION_SECURE_CAPTURE_UNAVAILABLE` error diagnostic; it never falls back to
a race-prone path-only read. Native Windows handle-path verification remains
unimplemented.

## Events

`ws://127.0.0.1:4173/ws/tasks/:taskId/events?afterSeq=N` is the stable v1 task
stream. It replays every durable envelope with `seq > N`, then crosses into
live delivery without a backlog/live race or duplicate at the snapshot
boundary. `seq` is a positive, task-local, transactionally assigned integer;
`afterSeq=0` requests the complete stream. The default stream stays open while
the task is idle and across every legacy `run-end`, so later queue, turn, and
lifecycle events remain visible on the same socket. `follow=false` requests a
finite durable replay that closes after the snapshot.

Every message on this endpoint has this shape:

```jsonc
{
  "protocol": "spaghedag.task-events",
  "version": 1,
  "eventId": "uuid",
  "taskId": "uuid",
  "turnId": "uuid",
  "seq": 42,
  "parentEventId": "uuid-or-null",
  "timestamp": "2026-08-20T12:34:56.789Z",
  "type": "tool-call",
  "payload": { "type": "tool-call", "nodeId": "execute", "...": "..." },
  "schema": "spaghedag.task-events/tool-call@1"
}
```

`payload` deliberately contains the complete pre-v1 event, including its
legacy `type`, so clients can project one append-only transcript without lossy
translation. The envelope `type` matches `payload.type`, and `schema` is
`spaghedag.task-events/<type>@1`. Event and turn IDs are durable UUIDs;
`parentEventId` links to the preceding event in the same task. A continued ACP
turn begins a new `turnId`. The `run-end` projection additionally includes
`lastSettledSeq`, equal to its own durable sequence, while its stored legacy
payload remains unchanged. Clients reconnect from the last accepted `seq`,
discard an already accepted sequence, reject a forward gap, and preserve or
ignore unknown event types and payload fields.

`ws://127.0.0.1:4173/ws/runs/:runId?after=N` remains the explicit compatibility
stream. It replays raw pre-v1 events after a zero-based event-count cursor and
then streams live raw events until `run-end`. It remains available through
headless `--json-legacy`; the web, TUI, and headless `--json` clients use v1.

Core graph events:

- `node-start`, `text`, `node-end`
- `routing-value`, `route-decision`, `condition`, `classify`,
  `adaptive-decision`, `memory-recall`, `model-experiment`,
  `knowledge-written`, `reflection`, `failover`, `workspace`, `recovery`
- `run-end`

Task-control events:

- `prompt-queue` — exact FIFO item identity and `enqueued`, `cancelled`, or
  `admitted` transition;
- `queue-state` — the future-admission gate and its eligible, paused, or blocked
  reason;
- `turn-state` — exact top-level operator turn identity and admitted,
  dispatching, running, waiting-approval, or cancelling state;
- `turn-control` — accepted and provider-sent interrupt evidence; and
- `turn-end` — the authoritative terminal event for one exact `turnId` and
  optional `queueItemId`. New clients wait for that identity, never an
  unscoped or historical `run-end`.

ACP events:

- `agent-session` — native session ID, protocol version, capabilities, modes,
  and configuration options
- `agent-turn-start`, `agent-turn-end`
- `agent-thought`, `agent-plan`
- `tool-call`, `tool-call-update`, `terminal-output`
- `approval-request`, `approval-resolved`
- `usage-update`, `backend-log`, `agent-event`
- `reference-delivery` — a pre-dispatch `phase: "prepared"` plan naming the
  reference, provider/model, negotiated native/embedded/link/text/metadata
  mode, fallback reason, and truncation state. It proves what the harness
  prepared, not that the remote model accepted it; the later turn outcome is
  the completion evidence.
- `instruction-delivery` — a pre-dispatch `phase: "prepared"` record naming
  the frozen resolution digest, ordered applicable source IDs, provider/model,
  byte count, truncation, and precedence rationale. It is emitted for an empty
  applicable set as well as a populated stack.
- `git-operation` — metadata-only `prepared`/`applied` audit records with the
  command/effect IDs, actor, exact project-relative paths, before/after
  HEAD/index/workspace hashes, and optional commit/safety-checkpoint IDs.
- `file-checkpoint` — metadata-only creation record with command/checkpoint ID,
  automatic/manual provenance, selected paths, and source Git identity. It is
  a file-state snapshot, never a conversation rewind.

Events preserve the ACP payload where a stable normalized UI type is not
available. Clients must ignore unknown event types for forward compatibility.

## Commands and task revisions

The stable mutation envelope is:

```jsonc
{
  "protocol": "spaghedag.task-commands",
  "version": 1,
  "commandId": "uuid",
  "taskId": "uuid",
  "expectedRevision": 3,
  "actor": "web:stable-client-id",
  "intent": { "type": "task.rename", "title": "Investigate reconnect" }
}
```

The result protocol is `spaghedag.task-command-results` version 1 and returns
the same command/task/intent identity, `status: pending | applied | rejected`,
`replayed`, the before/after task revisions when known, and a typed result or
error. Supported v1 intents are `task.start`, `task.rename`, `task.pin`,
`task.archive`, `task.restore`, `task.stop`, `task.recover`, `turn.continue`,
`prompt.enqueue`, `prompt.cancel`, `queue.pause`, `queue.resume`,
`turn.interrupt`, `approval.resolve`, `approval.cancel`, `git.stage`,
`git.unstage`, `git.discard`, `git.commit`, `checkpoint.create`, and
`checkpoint.restore-files`.

`task.start`, compatibility `turn.continue`, and `prompt.enqueue` may include
`references`. Every requested
descriptor has a client UUID `id`, a `type`, and optional `label`:

```jsonc
[
  { "id": "uuid", "type": "project_file", "path": "src/index.ts", "projectId": "optional-matching-project" },
  { "id": "uuid", "type": "project_folder", "path": "src" },
  { "id": "uuid", "type": "upload", "uploadId": "uuid" },
  { "id": "uuid", "type": "git_diff", "mode": "working|staged|both", "paths": ["src/index.ts"] },
  { "id": "uuid", "type": "task_event", "taskId": "uuid", "eventSeq": 42 }
]
```

Omitting `task_event.eventSeq` freezes a bounded safe transcript through the
current durable sequence before the new turn begins. Command receipts return
IDs under `result.referenceIds`; legacy start/continue responses return
`referenceIds` beside `runId`. Requested descriptors participate in the
canonical command intent comparison, so an exact command retry cannot silently
change context. Resolved snapshots are durable before a task begins and the
run stores their metadata IDs before execution; crash reconciliation therefore
cannot report an applied `task.start` whose intended context is missing.

The server durably claims a command ID before applying its intent. Repeating
the exact same envelope returns the stored outcome; rebinding an ID to another
task, actor, revision, or intent is rejected. A stale `expectedRevision`
becomes a durable `revision_conflict`. A crash-left `pending` claim is reported
as uncertain and is never automatically applied again. `task.start` is the one
reconcilable special case: its client-assigned task UUID and
`createdByCommandId` can prove that exactly one task was created. For
`task.recover`, scheduler transition, resumed event/checkpoint, task-revision
advance, and the 202 receipt commit in one SQLite transaction, so a crash after
commit replays the applied receipt rather than leaving an ambiguous claim.

Task revision is an operator-mutation cursor, separate from event `seq` and
`updatedAt`. Background model events and persistence do not advance it. Legacy
mutation bodies remain accepted during migration and also advance revision.
Web uses an IndexedDB outbox/receipt store; CLI/TUI uses atomic mode-`0600`
files. Neither client auto-resends after an ambiguous dispatch.
Outboxes intentionally retain the exact command envelope, which can include
prompts, graph snapshots, project IDs, and absolute paths. They currently have
no retention/prune UI; treat the browser profile and CLI config directory as
sensitive local state.

### Git/checkpoint mutation v1

Git writes are task-bound command-v1 operations. They require an unarchived
trusted project whose immutable canonical root exactly matches the task
workspace, and a terminal task status of `ok`, `error`, or `stopped`.
`running` and `interrupted` tasks are rejected. Ad-hoc `cwd` tasks, cross-
project roots, unborn repositories, sparse checkouts, submodules, merge/
rebase/cherry-pick/revert/bisect/sequencer state, index locks, unmerged entries,
and staged paths outside a nested project root are unsupported. A task with a
pending Git/checkpoint command or `prepared`, `in_flight`, `uncertain`, or
`needs_operator` Git effect rejects every new mutation. Exact settled command
replay remains available. A durable project mutation lease also serializes
all tasks sharing the same project: previews, checkpoints, and mutations are
rejected while another non-archived task on that project is running,
interrupted, or has unresolved Git state. The lease is acquired in the same
SQLite transaction as effect preparation, released only by an authoritative
success or verified-unchanged failure, and remains held for uncertain effects.

Intent payloads are:

```jsonc
{ "type": "git.stage", "paths": ["src/a.ts"], "expectedWorkspaceHash": "sha256" }
{ "type": "git.unstage", "paths": ["src/a.ts"], "expectedWorkspaceHash": "sha256" }
{ "type": "git.discard", "paths": ["src/a.ts"], "scope": "working|all", "previewToken": "uuid", "confirmation": "DISCARD 1 FILES" }
{ "type": "git.commit", "message": "message", "expectedIndexTree": "git-object-id" }
{ "type": "checkpoint.create", "label": "optional" }
{ "type": "checkpoint.restore-files", "checkpointId": "uuid", "previewToken": "uuid", "confirmation": "RESTORE 1 FILES" }
```

Selections are 1–100 exact current status entries: no directories, globs, or
path expansion. Stage/unstage use an inspected workspace hash; commit uses the
exact index tree and rejects an empty index or any staged path outside the
project. Commit uses no worktree-facing porcelain: it freezes the inspected
index tree with `commit-tree`, then atomically compare-and-swaps `HEAD` through
`update-ref` against the inspected parent. These noninteractive plumbing
commands run no commit hooks, filters, editor, or signer; the receipt therefore
states `hooksRun: false`. Before status/diff/stage/unstage/discard paths can
inspect worktree content, the server performs a NUL-safe attribute scan and
rejects any selected tracked or untracked path with a configured `filter`
attribute. Git subprocesses also disable fsmonitor, external diff/textconv,
prompts, pagers, and editors. Concurrent `.git/config`, `.gitattributes`, or
`.git/info/attributes` changes made by arbitrary external processes are not
covered by the server lease; SpagheDAG does not claim that terminal/shell edits
or external programs are mediated or reversible.

Discard and restore require a durable, single-use, ten-minute preview. The
preview binds task revision, complete workspace identity, action/scope,
selection, effects, and full non-truncated patch/manifest to its token. Public
effects are `{path, operation: modify|delete|create, tracked}`; `paths` contains
exactly the affected paths, while `selection` preserves the requested/full-
coverage set. The exact server phrase (`DISCARD N FILES` or `RESTORE N FILES`)
must be echoed. Before dispatch the server atomically consumes the token,
creates a restorable selected-path safety checkpoint, prepares the effect, and
appends metadata audit events. Untracked deletion is limited to bounded regular
files and is explicit in effects; directories and every symlink (including
broken links) are rejected.

Manual checkpoints have `coverage: "project_delta"`: they freeze every changed
project file's distinct index and worktree layers plus bounded untracked bytes.
A full restore also resets/deletes changes created after capture to the same
unchanged HEAD baseline. Automatic safety checkpoints have
`coverage: "selected_paths"` and never imply whole-project coverage. Restore
requires the same HEAD and regular-file modes `100644`/`100755`, preflights all
parents/targets, updates the index explicitly, and atomically replaces
worktree files. It never changes the task transcript, model actions, or graph
checkpoint.

Limits are 2,000 changed status entries, 100 selected paths, 4 MiB per stored
file, 16 MiB unique checkpoint blobs, and 3 MiB for a complete destructive
preview/display patch. Git filter inspection also fails closed above 100,000
candidate paths or 8 MiB of candidate/attribute output, and every Git
subprocess has a 30-second fail-closed timeout. Mid-capture and final
pre-prepare workspace changes fail closed. Effect success, task revision,
applied receipt, project-lease release, and `git-operation` applied event
commit in one SQLite transaction. Process loss after dispatch leaves the
command pending, effect uncertain, and project lease held; it is never retried
automatically. Compatibility run JSON is best-effort outside that authoritative
SQLite transaction. There is not yet a Git-specific operator reconciliation
command for releasing an uncertain lease.

## REST

Discovery and state:

- `GET /api/providers`
- `GET /api/acp/backends`
- `GET /api/acp/sessions?runId=`
- `GET /api/extensions?projectId=|cwd=` (live catalog preview)
- `GET /api/extensions/:extensionId?projectId=|cwd=` (live detail)
- `GET /api/scheduler`
- `POST /api/scheduler/:provider/clear`

Trusted projects:

- `GET /api/projects?archived=true|false`
- `POST /api/projects` with `{ root, name?, trusted: true, defaultGraphId?, isolation? }`
- `PATCH /api/projects/:id` with mutable display/default/isolation/pin/archive fields

Registration requires an existing absolute directory and stores its canonical
real path. The root and trust timestamp are immutable. A missing, moved, or
archived project cannot start a new task.

Knowledge and learned routing evidence:

- `GET /api/knowledge/overview?project=&q=`
- `GET /api/knowledge/:id`
- `POST /api/knowledge`
- `PATCH /api/knowledge/:id`

Graphs and tasks:

- `GET /api/templates`
- `GET /api/graphs`
- `POST /api/graphs`
- `DELETE /api/graphs/:id`
- `POST /api/runs` with
  `{ graphId? | graph?, prompt, projectId | cwd, references?, extensions? }`
- `GET /api/runs?q=&projectId=&archived=false|true|all`
- `GET /api/runs/:id`
- `GET /api/runs/:id/instructions` (full frozen stack and provenance)
- `GET /api/runs/:id/extensions` (frozen catalog or explicit legacy state)
- `GET /api/runs/:id/extensions/:extensionId` (frozen detail)
- `GET /api/runs/:id/extension-invocations` (durable render/delivery evidence)
- `GET /api/runs/:id/references` (metadata-only immutable snapshot ledger)
- `GET /api/runs/:id/runtime`
- `GET /api/runs/:id/control` (bounded FIFO, exact active turn, admission
  reason, task revision, and adapter capabilities)
- `PATCH /api/runs/:id` with one or more of `{ title, pinned, archived }`
- `GET /api/runs/:id/export`
- `POST /api/runs/:id/stop`
- `POST /api/runs/:id/recover` (command-v1 `task.recover` only)
- `GET /api/commands/:commandId`
- `GET /api/effects/:effectId/transitions`

The listed mutation routes also accept the v1 command envelope with the
route-appropriate intent. `GET /api/commands/:commandId` is the read-only
delivery-reconciliation endpoint. `GET /api/runs/:id/runtime` exposes execution
generations, scheduler generations/work items, checkpoints, effects, and a
computed recovery assessment. A recover action is exposed only for an
interrupted task whose exact checkpoint, graph hash, event cursor, worklist,
approval state, and effect boundary all verify; effect transition history is
separately addressable for audit.

The task list defaults to active tasks, filters title and prompt
case-insensitively, and sorts pinned tasks first and then by `updatedAt`.
Legacy runs derive a bounded title from the first prompt line and default to
unpinned/unarchived without requiring a rewrite. A running task cannot be
archived. Rename, pin, archive, and restore update `updatedAt`; ordinary turns,
continuations, stop/completion, and restart recovery also advance it.

`GET /api/runs/:id/export` returns `spaghedag.task-export` version 2 with the
full run record, durable ACP session metadata, metadata-only reference ledger,
metadata for referenced uploads, and a bounded optional
`spaghedag.extension-export` content section. The legacy raw transcript remains at
`run.events`; the sibling `taskEvents` array is the complete ordered
`spaghedag.task-events` v1 ledger, including lifecycle, Git, and checkpoint
events appended after `run-end`. This field is additive and version 2 remains
valid for consumers that ignore unknown JSON members. Managed attachment bytes
and inline snapshot content are excluded. The filename is safe for a download
attachment.
The remaining bundle is intentionally complete rather than sanitized and can
contain prompts, tool output, absolute paths, and native session identifiers;
operators must review it before sharing.

Managed uploads and task context:

- `PUT /api/uploads/:uploadId` with raw bytes, percent-encoded UTF-8 basename
  in `x-spaghedag-filename`, and the real `Content-Type`
- `POST /api/uploads` is a compatibility alias requiring
  `x-spaghedag-upload-id`
- `GET /api/uploads/:uploadId` returns metadata only

Upload IDs are client UUIDs. Same ID plus identical bytes/name/MIME replays;
same ID with different content or metadata is `409`. The server computes size
and SHA-256. Limits are 10 MiB per upload, 20 references per turn, 20 Git paths,
200 folder-manifest entries, 2 MiB stored text per reference, 4 MiB aggregate
stored text, and 3 MiB per diff. Provider delivery uses a separate fair 512 KiB
aggregate text budget, so the hard snapshot ceiling is not an automatic prompt
budget. Snapshot and delivery truncation are explicit.

Project paths are relative and confined to the task's exact canonical project
or explicit ad-hoc workspace, including realpath/symlink checks. An explicit
reference `projectId` must match the task; cross-project context is unsupported.
Folders freeze a recursive metadata manifest and never silently inline their
files; VCS/dependency/build/cache directories and credential-like filenames
are omitted with only redacted/excluded counts. Git working snapshots include tracked patches and untracked names, not
untracked file contents. Prior-task snapshots include bounded user prompts,
assistant/final outputs, and model-routing provenance; raw tool, terminal,
approval, and backend payloads are omitted and common credential/path patterns
are redacted.

ACP text snapshots use embedded resources only when advertised and otherwise
fall back to bounded text. Image/audio bytes become transient native ACP blocks
only when both an allowlisted byte signature matches the untrusted MIME and the
agent advertises the capability. Other binaries use metadata plus a resource
link; legacy providers including `kimi-api` receive explicit metadata-only
fallback. Video decoding, PDF extraction/OCR, selected line ranges, browser
element references, remote URLs, cross-project leases, and orphan-upload
garbage collection are not implemented in v1.

Native ACP continuation:

- `POST /api/runs/:id/nodes/:nodeId/turns` with `{ prompt, references? }`
- `POST /api/runs/:id/nodes/:nodeId/session/close`

The node-turn route remains a compatibility adapter. New existing-task input
uses the durable control plane:

- `POST /api/runs/:id/prompts` with a command-v1 `prompt.enqueue` intent;
- `POST /api/runs/:id/prompts/:queueItemId/cancel` with `prompt.cancel`;
- `POST /api/runs/:id/queue/pause|resume` with the matching queue intent; and
- `POST /api/runs/:id/turns/:turnId/interrupt` with `turn.interrupt`.

Enqueue freezes the exact node, prompt hash, reference snapshots, extension
invocations, and implicit-extension policy in the same transaction as its FIFO
ordinal, event, task-revision advance, and receipt. Pause gates only future
admissions. Interrupt targets one exact active turn; its 202 receipt proves the
request was accepted, while `turn-end` proves the provider actually stopped.
Queued work survives an interrupt. V1 does not edit admitted items or emulate
an unsupported same-turn steer by silently enqueueing it.

If the process exits after FIFO admission but before the durable in-flight
transition, startup closes only that orphan turn with
`crash_before_dispatch_requeued` and returns the unchanged queue item to FIFO.
Clients may follow the same item to a later, different `turnId` only across
that exact reason and identity match. At or after in-flight dispatch, startup
never replays the turn automatically.

Approvals:

- `GET /api/approvals?runId=`
- `POST /api/approvals/:id/resolve` with `{ optionId }`
- `POST /api/approvals/:id/cancel`

Operator workspace:

- `GET /api/workspace/tree?cwd=&path=`
- `GET /api/workspace/file?cwd=&path=`
- `GET /api/workspace/changes?cwd=`
- `GET /api/workspace/diff?cwd=&path=`

Task-bound Git/checkpoint API:

- `GET /api/runs/:id/git/status`
- `GET /api/runs/:id/git/diff?path=&scope=working|staged|both`
- `POST /api/runs/:id/git/discard-preview` with `{ paths, scope }`
- `POST /api/runs/:id/git/stage|unstage|discard|commit` with the matching
  command-v1 envelope
- `GET|POST /api/runs/:id/file-checkpoints` (POST is `checkpoint.create`)
- `GET /api/runs/:id/file-checkpoints/:checkpointId`
- `POST /api/runs/:id/file-checkpoints/:checkpointId/restore-preview` with
  `{ paths? }`
- `POST /api/runs/:id/file-checkpoints/:checkpointId/restore` with a
  `checkpoint.restore-files` command-v1 envelope

Durable event drill-down:

- `GET /api/runs/:id/events/:seq` returns one complete v1 task-event envelope;
  `seq` must be a positive safe integer and missing task/event identities are
  `404`. Clients can evict old rendered events and fetch exact entries on
  demand without loading a full long-run transcript.

`cwd` is required for operator workspace routes; omission is rejected instead
of inheriting the SpagheDAG server directory. Every child file path is resolved inside the selected workspace (or Git root
for a repository-relative diff), including realpath checks that reject symlink
escapes. Text previews are bounded; common image formats are returned as data
URLs. Git changes include staged, working-tree, and untracked files. These
legacy read routes use the same noninteractive Git settings and reject detected
filter attributes; all Git writes require the task-bound API above.

Operator terminal:

- `POST /api/terminal/sessions` with `{ cwd, cols?, rows? }`
- `GET /api/terminal/sessions/:id/output?cursor=`
- `POST /api/terminal/sessions/:id/input` with `{ data }`
- `POST /api/terminal/sessions/:id/resize` with `{ cols, rows }`
- `DELETE /api/terminal/sessions/:id`

The terminal is a persistent `xterm-256color` PTY. Output uses a monotonically
increasing cursor so clients can poll deltas and recover if the bounded retained
buffer has wrapped.

Operator browser:

- `POST /api/browser/sessions` with `{ url? }`
- `GET /api/browser/sessions/:id/state`
- `POST /api/browser/sessions/:id/navigate` with `{ url }`
- `POST /api/browser/sessions/:id/action` with a click, double-click, type, key,
  scroll, back, forward, reload, viewport resize, or element-inspection action
- `DELETE /api/browser/sessions/:id`

## Recovery

On startup, tasks left in `running` state become `interrupted` and receive a
durable `recovery` event. Running ACP session rows become `closed`, but their
native session IDs remain resumable. A client can load the transcript and post
a follow-up turn to the affected node; the runtime uses ACP `session/resume` or
`session/load` when the adapter advertises it. For adaptive synthetic node IDs,
continuation resolves the recorded parent graph node, provider, concrete model,
reasoning level when durably available, stage, permission policy, browser mode,
workspace, and timeout. This resumes one native model session; it is distinct
from restoring the graph scheduler.

Each new execution or native continuation opens an immutable generation with a
graph hash and writes hashed checkpoints at task start, node and approval
boundaries, task terminal state, and process interruption.
Brokered ACP text-file writes and terminal starts that are not provably
read-only pass through a deterministic effect journal with `prepared`,
`in_flight`, and settled/uncertain transitions. File content and command
arguments are hashed/redacted in the audit view. Once dispatch has begun, an
exception for a mutating or probeable effect remains `uncertain`; a terminal
task event cannot clear the resulting `needs_operator` state.

The `deterministic-linear-v1` scheduler is the deliberately narrow exact
restart slice: one language-v2 acyclic success-only path made solely of
`input`, `merge`, and `output` nodes. Legacy Merge is reserved for compiler-
proven Fanout convergence. The scheduler atomically commits node-start/node-end events, inputs,
outputs, the next work item, and a hashed checkpoint. On startup a verified
unfinished frontier becomes `recoverable`; the explicit revision-checked
`task.recover` command resumes the same generation and never emits a second
boundary for a completed node.

All model, adaptive, fanout, branch, native-continuation, approval-bearing, or
effect-bearing executions fail closed as `unavailable` or `needs_operator`.
Their checkpoints advertise `restorable: false`. Browser/MCP mutations and
vendor-side effects are not yet fully mediated, so SpagheDAG does not claim
whole-graph restart recovery.

The event-envelope, sequence-cursor, task-command/idempotency, observational
checkpoint, and partial ACP-host effect-journal foundations from
[`docs/RUNTIME_KERNEL_V1.md`](./docs/RUNTIME_KERNEL_V1.md) are implemented.
Broader graph worklists, complete effect mediation, fork, rewind, and
compaction remain implementation targets.
