# SpagheDAG model council

Council date: **2026-08-20**

This is a durable record of a deliberately broad architecture review. Every
distinct model profile configured in SpagheDAG was asked to evaluate the same
question: what must change for SpagheDAG to match the ordinary coding-harness
quality of Codex, Claude Code, Kimi Code, and ZCode while preserving its
adaptive graph-routing advantage? Kimi's CLI and API transports expose the
same four underlying models, so each underlying model was consulted once
rather than counting a transport duplicate as another opinion.

The council was advisory, not a vote that can silently modify the product.
Outputs are retained as ordinary durable SpagheDAG runs, and the synthesis
below records agreements, useful disagreements, and implementation
consequences. It is intended to be revisited as models, harnesses, and measured
outcomes change.

## Roster and durable runs

| Family | Model | Run | Distinct contribution |
|---|---|---|---|
| Claude | Claude Fable 5 · 1M | `464ab626-36cf-4de6-adea-5fee9c099e16` | Replace recursive execution with a durable program counter/frontier and explicit task, turn, checkpoint, and context lifecycles |
| Claude | Claude default | `d809f287-9a05-46bc-bca9-6b1801914701` | One writer and one truth: an append-only log with deterministic projections and at-most-once effects |
| Claude | Claude Opus 5 · 1M | `0557010e-ef8a-48d3-a69c-58ef34a8323e` | Treat checkpoints as effect boundaries; journal precommit and settlement, then reconcile uncertain effects on resume |
| Claude | Claude Sonnet 5 | `39f70b61-9ddf-42a0-8738-20b56186cefe` | Give every session an immutable workspace lease, preferably backed by an isolated worktree |
| Claude | Claude Haiku 4.5 | `83abbc0a-995a-438a-93e0-7708a610af55` | Keep routing and checkpoint state visible inline in the TUI instead of hiding it in a status pane |
| Codex | GPT-5.6 Sol | `71e0e5f2-2b8f-4353-b2e0-c4aac273fef8` | Recovery correctness and durable execution semantics must precede surface polish |
| Codex | GPT-5.6 Terra | `0b615021-4ff6-4d22-a12f-9ddc6e1cae60` | Use one typed command-intent protocol for attach, steer, interrupt, resume, checkpoint, continue, and shutdown |
| Codex | GPT-5.6 Luna | `7ced5070-ad17-46f0-b791-f815e7d521a9` | Make the durable Task the canonical unit and treat model sessions as replaceable resources beneath it |
| Codex | GPT-5.5 | `936b368d-30a6-4e20-8a83-b6e7be1dc743` | Version the event envelope and include stable IDs, sequence, parentage, schema identity, and typed payloads |
| Codex | GPT-5.4 | `3e4260c7-44e8-4c8a-8299-f6ce8d738359` | Pair project-scoped capability leases with a tamper-evident routing and permission decision ledger |
| Codex | GPT-5.4 mini | `4d70827e-a871-4104-96f7-1ba7719799d1` | Specify a strict headless API with stable exit codes, typed limits, and predictable stdout/stderr behavior |
| Codex | GPT-5.3 Codex Spark | `b8b3a2da-f95d-460f-932e-388d84d518f1` | Separate presentation traffic from execution/effect traffic and apply bounded priority/backpressure |
| Kimi | Kimi K3 · 256K | `f641fe5d-d68b-4a1c-88c8-63fd443a9320` | Session continuity, steer/queue/interrupt, checkpoint/fork/rewind, compaction, and cross-surface handoff dominate parity |
| Kimi | Kimi K3 | `c8d574fd-dd3b-45c1-a08e-e60851641036` | Represent every subagent as an isolated durable run with explicit context, workspace, budget, fork, join, and blind judging |
| Kimi | Kimi K2.7 Coding | `74f70be3-e621-4ddb-814b-20b95520a6f1` | The session daemon is the product; clients should be thin projections over it, with typed tools and two-phase diff review |
| Kimi | Kimi K2.7 Coding · high speed | `be31052a-f5e0-45e4-a329-850cdf69c24f` | Make routing a control plane with cost/latency budgets, graceful degradation, and operational telemetry |
| GLM | GLM-5.3 | `4341b572-98ac-4f2c-9509-b68d342dbe60` | Freeze an event schema, implement safe project admission, then build event-sourced recovery before expanding clients |
| GLM | GLM-5 Turbo | `9645d00d-c092-4c86-9162-72ccca75f171` | Use per-model credit buckets and admission/backpressure so cheap work cannot starve difficult work or vice versa |
| GLM | GLM-4.7 | `7472277b-dfd1-4a67-b273-ed37111b65b0` | Build session-scoped atomic Git checkpoints with a baseline, operation commits, validation, rollback, and optional squash |

The Fable, Claude-default, and original Sol runs preserved complete, useful
responses but were recorded as errors by the then-current adapter. Their own
discussion of limits or a slow unrelated plugin shutdown was incorrectly
classified as a provider quota failure. The adapter was corrected and the
later runs validated the fix; these records are retained because false error
classification is itself an important harness lesson.

## Strong consensus

The models converged on the following architecture despite differing in
terminology and emphasis:

1. **A task is the durable product object.** A task owns its objective,
   project lease, graph version, event log, execution frontier, model sessions,
   checkpoints, permissions, budgets, artifacts, and verification state.
   Vendor sessions are resources used by a task, not the task itself.
2. **One append-only event log is the source of truth.** Web, TUI, headless,
   automation, and remote clients attach with stable cursors and derive views
   through deterministic reducers. A versioned envelope must support replay,
   deduplication, evolution, and attribution.
3. **Side effects cross a journaled gate.** File edits, commands, browser
   actions, Git operations, and external writes need deterministic effect IDs,
   precommit records, settlements, and recovery policies such as replayable,
   probeable, or manual reconciliation.
4. **Project binding is immutable and explicit.** A trusted, canonical project
   root and capability policy are selected before execution. Every process,
   tool, terminal, browser download, and subagent resolves through that lease;
   no surface independently guesses a working directory.
5. **All clients speak one protocol.** Starting, attaching, following,
   continuing, steering, interrupting, approving, checkpointing, forking,
   compacting, exporting, and stopping must have the same semantics regardless
   of whether the operator uses the web workbench, TUI, or headless CLI.
6. **Routing is observable control, not hidden magic.** Every selection records
   task features, eligible models, chosen model and effort, predicted
   cost/latency/quality, constraints, memory evidence, alternatives, and the
   eventual measured outcome.
7. **Concurrency is isolated and budgeted.** Subagents and comparisons receive
   explicit context, workspace, permissions, model credit, and join semantics.
   Expensive parallelism is used when uncertainty and expected information
   gain justify it.
8. **Git and context recovery are separate but coordinated.** Conversation
   checkpoints, graph checkpoints, effect settlements, filesystem snapshots,
   and Git commits solve different problems and should be independently
   restorable.

## Product tensions to preserve

The council did not recommend flattening every model or workflow into one
policy. Several productive tensions should remain explicit:

- A worktree is the safest default for parallel coding, but read-only and
  deliberately shared-workspace tasks should be permitted through narrower
  capability leases.
- At-most-once external effects maximize safety, while replayable local
  computation maximizes automatic recovery. The effect type—not a global
  retry toggle—must decide.
- Rich event detail is essential for audit and headless automation, but the
  human transcript should remain readable. Store the full typed stream and let
  each client progressively disclose it.
- Model comparisons improve routing knowledge but cost time and quota. Trigger
  them on uncertainty, disagreement, novel task classes, or periodic
  calibration rather than on every task.
- No provider is a fallback class. Admission should reserve scarce specialist
  capacity while still exploiting fast models for decomposition, routine
  implementation, and verification where measurements show they excel.

## Agreed implementation sequence

1. Freeze the versioned task/event/command/effect protocol and deterministic
   reducer tests.
2. Complete trusted project registration and immutable task-to-workspace
   leases across Web, TUI, and headless clients.
3. Replace recursive graph execution with a checkpointable worklist and
   journal all side effects at semantic boundaries.
4. Complete attach, replay, steer, interrupt, resume, fork, compact, rewind,
   export, and task-management semantics through the shared protocol.
5. Add atomic Git checkpoints and reversible review/apply workflows.
6. Add explicit context budgets, summaries, artifacts, and compaction policy.
7. Turn adaptive memory into calibrated routing evidence, including
   uncertainty-aware comparisons and per-model budget admission.
8. Only then widen scheduling, remote execution, plugins, and UI refinements
   on top of the stable kernel.

This sequence complements the externally researched parity baseline in
[`FEATURE_PARITY.md`](./FEATURE_PARITY.md). The baseline says what users must
be able to do; the council says what internal architecture can make those
promises reliable across models and clients.
