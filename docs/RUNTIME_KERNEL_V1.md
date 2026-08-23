# SpagheDAG durable runtime kernel v1

Status: **implementation contract — not yet fully shipped**  
Date: **2026-08-20**

This document turns the parity baseline and model council into testable runtime
semantics. It deliberately distinguishes what a client displays from what the
runtime promises. Web, TUI, headless, automation, and future remote clients
must be projections over these same objects and commands.

Shipped subset: the durable v1 event envelope, transactional task-local
sequence, event/turn/parent identities, `afterSeq` WebSocket replay, web and
headless validation/reconnect, explicit raw compatibility mode, and terminal
`lastSettledSeq` are implemented. Task-command v1 now covers start, lifecycle,
stop, continuation, and approvals with durable receipts, optimistic revisions,
and web/CLI outboxes. Immutable generations, a partial ACP-host effect journal,
and a strict `deterministic-linear-v1` worklist are also implemented. The
worklist makes only a language-v2 linear success-only
`input | merge | output` graph restorable; legacy Merge is reserved for
compiler-proven Fanout convergence. Complete model/adaptive/fanout recovery,
full effect mediation, same-workspace conversation rewind, and automatic
compaction are not shipped. Exact-boundary isolated task fork and manual
fresh-replay context compaction are shipped under narrower explicit contracts.
Durable typed input references,
idempotent managed uploads, immutable snapshot metadata, and per-model
delivery-plan events are shipped as the narrower contract in
[`INPUT_CONTEXT_V1.md`](./INPUT_CONTEXT_V1.md). A conservative task-bound Git
mutation and file-checkpoint subset is also shipped: stage, unstage, immutable
discard/restore previews, commit, layered file snapshots, durable project
leases, and probeable effect receipts. It does not implement conversation
rewind.

## Canonical objects

### Project

A Project is an operator-trusted, canonical filesystem root. Its `root`,
`trust`, and `trustedAt` fields are immutable. Mutable display/default fields
may be edited without changing the security boundary. A moved, missing,
archived, or untrusted root cannot admit a new Task.

### Task

A Task is the durable user-owned unit. A task outlives server processes,
clients, graph executions, and vendor sessions. It owns:

- identity, title, project/workspace lease, parent/fork provenance, pin and
  archive state;
- objective, graph snapshot/version, permission profile, budgets, and context
  policy;
- an ordered event log, execution checkpoint, effect journal, artifacts, and
  verification state;
- zero or more replaceable vendor model sessions and child/subagent tasks.

A vendor session is never the Task identity. Continuing a vendor session and
resuming the graph scheduler are separate commands with separately visible
outcomes.

### Turn

A Turn is one operator or orchestrator prompt plus the resulting events. Every
event after v1 adoption carries a `turnId`. Attach may begin at any event
cursor; continue creates a new turn; steer appends input to a running turn only
when the active backend advertises that capability.

### Reference

A Reference is immutable context frozen for one task-start or continuation
command. Its client descriptor, command association, source provenance,
content hash, size, capture time, truncation, and delivery policy are durable.
The actual content is private runtime state: ordinary APIs, events, receipts,
and exports expose metadata and IDs, not inline bytes. The same snapshot may
be prepared differently for different model nodes, and every preparation is a
durable event. A preparation event is not a claim that the remote turn
completed.

### Effect

An Effect is any operation whose repetition could change state: file writes,
commands not proven read-only, Git mutation, browser interaction, external
MCP/API mutation, approval resolution, or artifact publication. Model text and
pure routing calculations are not effects.

## Versioned event envelope

The stable headless and remote representation is one JSON object per line:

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
  "payload": { "type": "tool-call", "nodeId": "execute" },
  "schema": "spaghedag.task-events/tool-call@1"
}
```

Invariants:

1. `(taskId, seq)` and `eventId` are unique and durable.
2. `seq` is assigned transactionally by the sole event writer and never reused.
3. Reconnect with `afterSeq=N` returns every event with `seq > N` exactly once
   per connection, then atomically crosses into live delivery.
4. Unknown event types and unknown payload fields must be preserved or ignored,
   never treated as terminal transport errors.
5. The shipped terminal projection contains final output, task status, usage,
   and `lastSettledSeq`. Recovery state remains part of the checkpoint phase of
   this contract. Human formatting never changes the wire representation.
6. `--json` is the versioned envelope. `--json-legacy` and the legacy run
   WebSocket retain raw events explicitly during migration.

## Command intent protocol

Every mutating client request carries `commandId`, `taskId`, expected task
revision, actor, and a typed intent. Repeating the same `commandId` returns the
recorded result without applying the command twice.

The shipped task-scoped wire is:

```jsonc
{
  "protocol": "spaghedag.task-commands",
  "version": 1,
  "commandId": "uuid",
  "taskId": "uuid",
  "expectedRevision": 7,
  "actor": "stable-client-identity",
  "intent": { "type": "task.stop" }
}
```

Settled or pending outcomes use `spaghedag.task-command-results` version 1.
The server rejects command-ID rebinding and stale revisions, durably replays a
settled result, and leaves a crash-ambiguous claim visibly `pending`. Clients
may reconcile it with `GET /api/commands/:commandId`; they must not silently
send it again. A future generic command protocol for non-task resources should
add an explicit typed target rather than inventing a fake task ID.

`task.recover` is stronger than the generic mutation boundary: recovery-start,
its resumed event/checkpoint, task revision, and applied command receipt commit
atomically. An exact-ID retry after response loss therefore receives the
settled 202 receipt without starting recovery twice.

Shipped intents are `task.start`, `task.rename`, `task.pin`, `task.archive`,
`task.restore`, `task.stop`, `task.recover`, `turn.continue`,
`prompt.enqueue`, `prompt.cancel`, `queue.pause`, `queue.resume`,
`turn.interrupt`, `turn.steer`,
`approval.resolve`, `approval.cancel`, `git.stage`, `git.unstage`,
`git.discard`, `git.commit`, `checkpoint.create`, and
`checkpoint.restore-files`. Remaining required intents are:

- `task.export`;
- `task.attach`, `task.pause`, `task.resume`;
- `checkpoint.restore-conversation`, `checkpoint.restore-both`, `task.fork`,
  `context.compact`.

REST, WebSocket control messages, TUI commands, and headless arguments are
adapters into this protocol; none may invent different lifecycle semantics.

## Durable prompt and turn control

The session-control plane uses five separate primitives. They are not
aliases for one another:

- `prompt.enqueue` freezes one exact node target, prompt, references, extension
  invocations, and implicit-extension policy as a durable FIFO item for a later
  turn;
- `prompt.cancel` cancels only an item that has not been admitted;
- `queue.pause` and `queue.resume` gate future admissions without pausing or
  resuming the provider that owns the current turn;
- `turn.interrupt` targets one exact active `turnId`. Its receipt proves that
  cancellation was requested, not that the provider has already stopped;
- `turn.steer` targets one exact active turn and live provider node with raw
  text only. It never creates or queues a later turn.

Queue and turn state are orthogonal to the legacy run projection. A task can
have one active turn and several queued prompts. `run-end` remains the terminal
event for one legacy execution projection; the authoritative task stream stays
open across those boundaries and appends a matching `turn-end` for each admitted
queue item. New clients wait for their own `queueItemId`/`turnId`, never for an
unscoped “latest” run end.

The normalized read model is `spaghedag.task-control` version 1. It exposes the
task revision; queue mode and derived admission state/reason; bounded ordered
queue items; at most one active turn; adapter capabilities; and an update time.
Capabilities distinguish `steerMode: immediate | safe_boundary | unsupported`,
provider interruption mode, and native versus replayed session continuation.
The initial queue tranche deliberately reports `queueItemEdit: false`; clients
must cancel and enqueue a new item rather than pretending an admitted prompt can
be edited safely.

`turn.steer` is an exact live-dispatch mutation, not another queue operation.
Its envelope binds one active `turnId`, one live `nodeId`, and the prompt's
exact UTF-8 bytes. The server durably reserves the command and task revision,
records the prompt hash and byte count, and marks the adapter request in flight
before any request bytes are written. An adapter response of `injected` proves
adapter acceptance only, not model consumption. A proved `promptRequired`
response is a definitive rejection with no new turn. Any malformed response,
transport ambiguity, or crash after dispatch becomes `needs_operator` and is
never retried or translated into `prompt.enqueue`; a crash before dispatch is
safely abandoned. Current immediate support is intentionally limited to the
pinned stock Claude ACP adapter with an advertised, audited fail-closed
steering contract. Other adapters remain explicitly unsupported.

Admission and dispatch have different crash semantics. The admission transaction
moves the oldest eligible item to admitted, creates its turn and runtime
generation, sets the active turn, and appends the admission boundary together.
Before calling a provider, a second durable transition marks the turn in flight.
A crash before that transition returns an admitted queue item to the same FIFO
identity and preserves its original command receipt and ordinal. The abandoned
turn closes with the explicit `crash_before_dispatch_requeued` reason; an exact
waiter follows that one proven boundary to the same queue item's next admitted
`turnId`. A crash at or
after dispatch marks the turn interrupted and blocks automatic replay until the effect,
approval, and recovery state has been reconciled. Remaining queued prompts are
preserved. No client may translate unsupported same-turn steering into an
enqueue without saying so explicitly.

## Checkpoints and effect journal

Graph execution uses an explicit durable worklist rather than a recursive call
stack. A checkpoint transaction records:

- graph version and execution generation;
- ready/running/completed node attempts;
- selected control edges, branch/join counters, and input artifact references;
- active vendor session bindings, approvals, budgets, and context revisions;
- the last committed event sequence and all unsettled effect IDs.

Effects pass through one gate:

1. derive a deterministic `effectId` from task, generation, node attempt, tool
   call, and operation;
2. append `effect.prepared` with classification and redacted intent;
3. execute once;
4. append `effect.settled` with outcome and evidence;
5. commit the next execution checkpoint.

Effect recovery classes:

- **replayable** — pure/idempotent computation may run again automatically;
- **probeable** — inspect external/local state, then settle or replay;
- **manual** — require an operator choice because safe reconciliation cannot be
  proven.
- **opaque** — the operation bypasses a mediated host boundary and cannot yet
  be safely inspected or replayed.

Timeout or process death between preparation and settlement creates an
`uncertain` effect. The scheduler may not silently repeat it.

### Shipped recovery and audit foundation

The general engine still uses its recursive in-memory scheduler, but the strict
`deterministic-linear-v1` subset has durable scheduler generations and work
items. It accepts exactly one language-v2 acyclic success-only path containing
only `input`, `merge`, and `output`. Node start/completion events, inputs, outputs,
the next frontier, and checkpoint are committed atomically. Its verified
checkpoints set `restorable: true`; completed node boundaries are never replayed.

Every other graph family receives immutable observational checkpoints at node,
approval, terminal, and interruption boundaries. Those checkpoints are hashed,
carry their last event sequence and unsettled effect IDs, set
`restorable: false`, and explicitly mark missing recovery coverage.

Host-brokered ACP `fs.writeTextFile` and mutating `terminal.create` calls now
prepare a deterministic effect before dispatch and record transition evidence.
File contents and terminal arguments are represented by hashes/redacted
metadata in the durable audit record. A process loss or exception after the
dispatch boundary becomes `uncertain`/`needs_operator`, never a silent retry.
The runtime audit is available at `GET /api/runs/:taskId/runtime`, with an
individual effect history at `GET /api/effects/:effectId/transitions`.

`task.recover` is accepted only when the interrupted linear scheduler's graph
hash, event cursor, checkpoint hash/coverage, worklist, approvals, and absence
of effects all verify. Approvals are still live-only, and browser MCP,
vendor-side tools, legacy agents, and other mutation channels are not all
routed through the host effect gate, so those executions fail closed.

Task-bound Git writes use the same command/effect discipline with a narrower
file-state contract. Only terminal `ok`, `error`, or `stopped` tasks bound to
an exact trusted project may mutate. A durable per-project lease rejects
concurrent previews, checkpoints, or writes from every other running,
interrupted, prepared, in-flight, or uncertain task sharing that project.
Immediately before preparation, the server rechecks both project ownership and
the full HEAD/index/worktree identity. Preparation consumes any destructive
preview, stores its automatic safety checkpoint, acquires the lease, appends a
`git-operation` prepared event, and creates the probeable effect transactionally.
Success then settles the effect, advances the task revision, appends the
applied event, records the receipt, and releases the lease in one transaction.
A verified unchanged failure rejects and releases; any ambiguous outcome stays
pending/uncertain and keeps the project locked against further server writes.

File checkpoints persist distinct index and worktree layers plus bounded
untracked blobs. `project_delta` coverage restores the complete changed-file
state relative to the same HEAD, including removing post-checkpoint additions;
`selected_paths` is an automatic safety snapshot and makes no whole-project
claim. Restore never rewinds transcript, model actions, context, or graph state.
Configured Git clean/smudge/process filter attributes are rejected before
affected status/diff/stage/discard paths, and every Git subprocess is
noninteractive with fsmonitor, external diff/textconv, pagers, and editors
disabled; commit also disables signing and hooks. External shell/PTY mutations
remain outside this lease and reversibility guarantee.

## Recovery state machine

Task execution status and recovery status are orthogonal.

```text
running ── clean stop ──> stopped
   │
   └─ process loss ──> interrupted
                         ├─ no unsettled/manual effect ──> recoverable
                         ├─ probe succeeds ──────────────> recoverable
                         └─ unsafe/unknown ──────────────> needs_operator

recoverable ── task.recover(commandId) ──> running
needs_operator ── reconcile decision ────> recoverable | abandoned
```

Recovery never means “start the original prompt again.” It restores the exact
committed worklist generation. A native-session continuation may help settle
or finish an interrupted node, but it does not advance the graph until the
checkpoint/effect gate records that transition.

Today only an interrupted `deterministic-linear-v1` task with a verified exact
frontier is reported `recoverable`. Unsupported graphs are `unavailable`;
pending approvals or ambiguous effects are `needs_operator`. Recovery resumes
the same generation. It never means rerunning the original prompt.

## Fork, rewind, and compact

- **Fork** creates a new Task with a new workspace lease/worktree, event-log
  prefix reference, context snapshot, and fresh vendor sessions unless a
  backend proves native fork semantics. It never points two writable tasks at
  the same native session invisibly.
- **Rewind conversation** changes the active context revision but not files.
- **Restore files** applies an explicit filesystem/Git checkpoint but not
  conversation context.
- **Restore both** performs the two operations under one command record.
- **Compact** appends the source range, generated summary, retained references,
  model/provenance, and verification result. Source events remain auditable.

## Minimum conformance tests

The kernel is not v1-complete until automated tests prove:

1. attach and reconnect across dropped sockets return monotonic envelopes with
   no gap or duplicate;
2. repeating every command ID is idempotent;
3. kill/restart during a fixed node, adaptive lane, fanout, join, approval, and
   each effect class restores the exact checkpoint or visibly requires an
   operator;
4. no completed or uncertain side effect is silently duplicated;
5. a task started headlessly can be attached in TUI and Web, continued in each,
   renamed/pinned/archived/exported, and found after a new process starts;
6. project root, permissions, model/effort rationale, context revision, and
   usage remain identical in every projection;
7. fork/rewind/restore/compact obey the separation rules above;
8. old raw-event tasks remain readable through a declared migration path.

Implementation status is tracked in
[`FEATURE_PARITY.md`](./FEATURE_PARITY.md). This contract must be updated when
semantics change; passing a narrower test must not be used to claim a broader
kernel guarantee.
