# Whiffletree vision readiness assessment

**Audit snapshot:** 2026-08-22 21:01 MDT  
**Scope:** repository documentation, server/web/CLI source, automated tests, saved UI screenshots, and the retained SQLite run ledger. No external model run was started for this audit.

## Executive verdict

SpagheDAG is a credible orchestration alpha, but it is not yet the product described in the vision.

If one directional number is useful, it is **about 5.5/10, or 55–60% of the way there**. That is not a code-completion estimate. It reflects a split product:

- The harness-like chat shell and orchestration substrate are roughly **70–80% present**.
- The defining outcome—multiple harnesses behaving like a persistent, communicating team that owns a shared goal until it is complete—is roughly **35–45% present**.

The shortest accurate description of the current product is:

> A strong, typed panel → judge → executor → verifier pipeline inside a harness-like workbench, not yet a durable autonomous team.

That distinction matters. The project has already solved a large amount of difficult plumbing: provider-neutral routing, bounded concurrency, attribution, one-writer authority, verification, durable audit evidence, provider failover, and a polished task interface. The missing pieces are not cosmetic, however. The repository's own implementation plan calls the persistent mission/goal loop “THE fundamental fix,” and the current source does not contain that primitive.

## Scorecard

| Dimension | Readiness | Assessment |
|---|---:|---|
| First-impression chat experience | **8/10** | The task-first transcript, single composer, status chips, permissions, queue/steer control, approvals, and Files/Diff/Terminal/Browser tools feel recognizably like a modern coding harness. |
| Operational harness parity | **6/10** | Core work is possible, but continuation, steering, restart behavior, context management, TUI richness, browser control, and subagent semantics still differ by adapter or surface. |
| Multi-harness orchestration | **7.5/10** | Parallel model maps, immutable attributed results, synthesis judging, adaptive selection, single-writer execution, verification, retry, and failover are real code and appear in retained runs. |
| Team communication | **4/10** | Information moves through host-owned typed values and judges. There is no reciprocal peer channel, shared team blackboard, durable ask/respond protocol, or live supervisor feedback into a working session. |
| Shared-goal ownership | **4.5/10** | Goals, budgets, evidence, and verification are durable, and the flagship flow has bounded loops. Automatic goal drive and the general persistent mission loop are explicitly unsupported. |
| Effectful durability and recovery | **4/10** | The transcript and narrow pure-host scheduler are durable. General model/adaptive/fan-out execution frontiers and many effects cannot resume after a crash. |
| Evidence of daily-driver effectiveness | **4/10** | Tests are broad and the retained pilot proves real orchestration, but the live corpus is small, highly skewed toward one repeated task, and does not yet prove net time/capacity or usability benefit. |

## What is genuinely working

### 1. The chat interface is already close in shape

The current web source deliberately implements a chat-first presentation:

- `ComposerChrome.tsx` provides a thin status row, one input, a compact queue/steer toggle, permission mode, flow/posture controls, and the send action.
- `RunConsole.tsx` lets the transcript own the screen and collapses task setup behind a compact row.
- Reasoning and plans are collapsible; recent MCP/plugin evidence was reduced to compact summaries with deeper evidence behind disclosure.
- Durable tasks support history, queueing, pause, exact-turn interrupt, approvals, follow-ups, pin/archive/rename/export/fork, and reconnectable event streams.
- Files, Git diff/mutations, a PTY terminal, and an embedded browser are first-class web surfaces.

The saved screenshots support the code-level impression: the new-task and task-console views look like a credible native harness, not merely a graph debugger.

This recent UI work materially closes part of the vision gap. The remaining UX gap appears during long or complex runs: the transcript still projects stage markers, model-map activity, synthesis, routing, loop, hook, extension, and other orchestration events. The raw retained run described below contains 14,884 durable events. Coalescing and disclosures help, but there is still no persisted **Narrate / Work / Debug** verbosity choice and no live team/roster view. The interface can therefore feel like “a harness with an orchestration console attached” rather than simply a harness.

### 2. The orchestration is real, not decorative

The server implements the essential control-plane mechanics:

- `executeModelMap` runs bounded candidate workers concurrently and emits one immutable, attributed result per lane.
- Read-only proposal lanes are intentionally independent; the prompt says not to coordinate or assume other lane output.
- The synthesis judge receives those immutable results, must cite valid result IDs, records each selected contribution, and fails closed on an invalid envelope.
- Execute-stage maps admit one write-enabled implementation lane rather than several agents racing in a shared workspace.
- Adaptive execution can rerank and replace a failed or exhausted provider.
- A verifier/examiner gates delivery, while host-side tool evidence prevents a plan alone from being represented as an artifact delivery.
- General fan-out has explicit parallel bounds and can request fail-closed Git-worktree isolation.
- Provider observations, cooldowns, and model-fit logic create a real basis for evidence-informed routing.
- Flow steward/designer/fit machinery gives the system a credible self-improvement control plane, although its empirical learning base is still thin.

These are meaningful differentiators over calling several CLIs from a shell script.

### 3. A retained run proves the pipeline can do useful work

The strongest retained run, `b3fb1a69`, demonstrates the intended sequence on a complex external artifact task:

1. Claude, GLM, and Codex proposal lanes ran concurrently.
2. An attributed Claude synthesis judge passed an integrated plan.
3. GLM received the write-enabled execution seat and stopped at a provider limit.
4. The adaptive path reranked and handed execution to Codex.
5. A separate verifier passed the work.
6. The execution loop emitted the explicit `delivered` exit and the outer work loop completed.

The run lasted 47.2 minutes and recorded 204 tool calls, including 35 mutating calls and 50 terminal commands. This is concrete proof of parallel deliberation, synthesis, failover, actual workspace mutation, and verification—not just a diagram or unit test.

It also exposes a product-level truth bug: the saved record was stamped `advisory` because its earlier pre-execution synthesis assessment described a plan, even though later host evidence showed delivery. Current source now gives a delivered execution-loop exit with mutations precedence over that stale advisory judgment. That correction is sensible and the current test suite is green, but the retained corpus contains no comparable post-fix external run. The fix is implemented; the experience is not yet re-proven.

## Where the vision still breaks

### 1. Harness loops are still treated mostly as bounded calls

The core diagnosis in [`IMPLEMENTATION_PLAN.md`](../IMPLEMENTATION_PLAN.md) is accurate: a native coding harness normally keeps one session alive across turns until the files exist and checks pass. The whiffletree mostly invokes a lane for one turn and then routes its result.

There are important stopgaps in current code:

- execute lanes receive explicit implementation framing;
- adaptive retry can choose another provider;
- a provider-limit result can continue the same session up to three times;
- the flagship graph has visible execution and work loops.

But there is no general `mission` node that repeatedly performs:

1. one persistent executor turn;
2. host/mechanical evidence checks;
3. independent verification;
4. verifier feedback into that same session;
5. bounded continuation until delivered or genuinely blocked.

The current same-session continuation is triggered by a provider budget ceiling, not by the more important condition “the goal is not yet complete.” The durable goal resource therefore records intent, budget, evidence, and status, but it does not drive work. `goalAutoDrive` is explicitly `unsupported` across server, web, and CLI contracts.

This is the largest gap because it affects both promises at once: the system does not yet behave like the harness it wraps, and the team does not yet own the goal without the operator supplying “continue” turns.

### 2. Communication is structured but one-directional

The current communication topology is:

```mermaid
flowchart LR
    U["User + durable task"] --> P["Independent proposal lanes"]
    P --> J["Attributed synthesis judge"]
    J --> E["One write-enabled executor"]
    E --> V["Verifier / delivery gate"]
    V --> R["Result"]
    V -. "planned mission feedback loop" .-> E
```

The solid path is implemented. The dashed feedback path is the missing mission primitive.

This architecture does provide useful indirect communication: the judge reads every proposal, the executor receives the synthesis, dependent nodes can receive upstream values, and the verifier assesses the result. It deliberately preserves independent proposals, which is often better than early group consensus.

What it does not provide is a working team in the stronger sense:

- no agent can ask another agent a question and receive an attributed reply;
- no live shared work-item/blackboard state is available to all roles;
- no durable child-task `spawn` / `join` topology exists;
- no agent owns a subgoal across multiple turns;
- no supervisor can tell a slow worker to continue, supplement it, correct it, or replace it with an evidence-bearing handoff;
- model learning scores individual lanes, not successful formations of planner/executor/reviewer roles.

Unconstrained agent group chat is not required to satisfy the vision. A structured, typed, auditable exchange would be better. But some reciprocal feedback and durable ownership is required; panel outputs flowing into one judge are not enough by themselves.

### 3. The shared work queue does not yet represent divided team work

The flagship presents a typed work queue, but it currently begins with the whole user prompt as one item. Deliberation does not append a decomposition, and independent work items are not yet dispatched as durable missions with explicit ownership and join semantics.

As a result, current parallelism is strongest during proposal generation. Actual effectful implementation remains mostly serial through one writer. The single-writer rule is a good safety default, but without decomposed isolated work items it also means “team” often reduces to several advisers plus one implementer.

### 4. Durable history is broader than durable execution

The product has unusually careful event and command durability, but a durable transcript is not the same thing as a resumable workflow.

Current recovery truth is conservative:

- the narrow deterministic pure-host scheduler can restore a verified frontier;
- native provider sessions can be continued in supported circumstances;
- effect ambiguity is surfaced instead of blindly replayed;
- general model, adaptive, model-map, synthesis, fan-out, approval, and other effect-bearing graph frontiers are not recoverable as a whole;
- browser and PTY processes are not restored after server restart.

The retained database reflects that boundary: all ten recorded scheduler generations are classified with mode `unsupported`; nine completed while the server stayed alive and one interrupted. The corresponding runtime record marks the interrupted execution recovery as `unavailable`.

For a long-running team, this is load-bearing. A 47-minute successful run cannot yet be assumed to survive a process restart at an arbitrary effect boundary without operator recovery.

### 5. Cross-harness parity is still uneven

The project correctly avoids pretending adapters have capabilities they do not have. The consequence is that the chat does not yet feel the same across every orchestrated harness:

- fail-closed immediate same-turn steering is verified only for the pinned stock Claude ACP adapter;
- Kimi's current adapter does not support client-supplied browser MCP in the same way as Claude;
- automatic context compaction is absent;
- TUI/headless surfaces trail the web for rich transcript, inline references, Git review, browser, and some operator tooling;
- reusable agent profiles are one visible invocation lane, not native-equivalent nested/background subagents;
- browser/PTY continuity ends with the server process.

Honest capability gating is the correct behavior. It is still a gap against “no different from using any harness it orchestrates.”

## Strength of the evidence

### Automated validation: strong for contracts

The current full test command completed with no failures:

| Workspace | Passed | Skipped | Failed |
|---|---:|---:|---:|
| Server | 360 | 1 | 0 |
| Web | 203 | 0 | 0 |
| CLI | 190 | 0 | 0 |
| **Total** | **753** | **1** | **0** |

An isolated build of server, web, and CLI also passed. Vite reported a roughly 2.0 MB minified main JavaScript chunk, which is a performance-hardening concern rather than a correctness failure.

The tests strongly support protocol precision, fail-closed parsing, graph validation, lifecycle behavior, UI contract rendering, and client parity at the API level. They do not establish that ordinary users reliably receive finished work from a multi-harness team.

### Retained runtime evidence: real but not representative

At the audit snapshot, the live store contained:

- 12 runs: 8 `ok`, 3 `error`, and 1 `interrupted`;
- 53,917 durable events;
- 33 model-map results;
- 148 model observations, but only 4 with a quality score and 2 comparison groups;
- current-run observations from Claude, Codex, and GLM, with no Kimi participation in the retained recent set.

Most substantive recent runs repeat the same complex artifact task, and two very short error runs ended with `task has no runtime generation`. An `ok` run means the engine settled normally; it is not itself proof of objective delivery. This corpus is enough to prove that the machinery executes, but not enough to prove general reliability, learned team selection, lower operator effort, or economic benefit.

The project's own [`DOGFOOD_EVALUATION.md`](./DOGFOOD_EVALUATION.md) reaches the right conclusion: the next evidence should be ordinary external-project tasks with acceptance criteria fixed before routing, not another feature tranche.

## What can honestly be claimed today

### Supported by the evidence

- SpagheDAG is a real multi-provider orchestration workbench.
- It can run independent model lanes concurrently and synthesize them with closed attribution.
- It can separate deliberation, write authority, and verification.
- It can rerank and fail over an executor and has completed an effectful external task this way.
- Its web experience is already recognizable as a coding-agent chat and is substantially less developer-console-like than earlier plans describe.
- Its durability and capability claims are unusually explicit and fail closed where support is missing.

### Not yet supported by the evidence

- That it is a drop-in behavioral replacement for every harness it controls.
- That the harnesses communicate as a durable, reciprocal team.
- That the system autonomously owns a shared goal until completion.
- That a general effectful graph survives restart without duplicated or lost work.
- That learned routing reliably selects better teams; the quality-scored sample is too small.
- That the approach saves scarce model capacity, wall time, or operator effort compared with using one native harness.

## Recommended critical path

The project should keep its documented feature freeze and close the vision in this order.

### P0 — Make the mission loop the unit of work

Implement the planned bounded mission primitive over one persistent executor session. After each turn, collect mechanical workspace/test evidence, obtain a verifier verdict, and feed precise failure evidence back into the same session. Stop only on delivery, a real operator-only decision, or an explicit budget limit.

This should also define continuation targeting: operator follow-ups must prefer the executor mission, never silently resume a read-only proposal lane.

### P0 — Prove outcome truth after execution

Preserve the current `delivered`-exit precedence fix as an explicit end-to-end regression and run one comparable external task on the current build. The UI, run record, goal evidence, verifier, and final badge must all agree on one outcome.

### P0 — Turn decomposition into durable team work

Let deliberation emit bounded typed work items. Give each item a durable owner, status, evidence, and `spawn` / `join` relationship. Run independent write tasks only in isolated worktrees or another explicit isolation boundary, then merge through review.

### P0 — Recover effectful orchestration state

Persist the runnable frontier for mission/model/adaptive/fan-out/approval states and reconcile prepared effects before replay. Until that exists, restart must remain an explicit operator boundary rather than an invisible reset.

### P1 — Add structured team communication and supervision

Keep independent proposals, but add auditable later-phase interaction:

- executor questions addressed to a planner/reviewer;
- reviewer corrections delivered into the same executor session;
- a shared work-item evidence board;
- supervisor decisions such as continue, supplement, correct, or replace;
- formation-level outcome learning keyed to the actual role roster.

### P1 — Finish the quiet harness experience

Add persisted Narrate / Work / Debug transcript modes, with Work or Narrate as the normal default; add a live role roster/org view; and keep raw graph, hashes, route IDs, and protocol evidence available one disclosure deeper. Continue closing the most-used adapter and TUI parity gaps rather than flattening all adapters to fictional capability equality.

## Suggested acceptance gate

The vision is ready to claim when a user can submit the same task they would give a native harness and remain in one conversation without understanding the graph. A practical next gate is the five-task external pilot already proposed by the repository, with these additional checks:

1. At least four of five tasks reach mechanically verified delivery without the operator having to say “continue” merely because an agent stopped after planning.
2. No task reports `delivered` without evidence, and no delivered task is labeled `advisory`.
3. Each task records work ownership, inter-role handoffs, verifier feedback, and final evidence in one durable task.
4. A deliberate server restart during one effectful task either resumes from a verified frontier or stops with one precise `needs_operator` decision—never duplicate mutation or silent restart.
5. Results are compared with the best native harness baseline on acceptance quality, wall time, operator interventions, and scarce-provider/token usage.
6. At least one task benefits from decomposition and at least one from cross-model review; otherwise the extra orchestration is overhead rather than value.

## Bottom line

SpagheDAG is closer to the vision than a prototype: the orchestration engine, safety contracts, durable task shell, and visible multi-provider run are substantial. It is not yet close enough to market as “a team of harnesses that owns your goal.” Today the user still benefits from understanding the machinery and supplying persistence when the team stops short.

The encouraging part is that the repository has correctly identified its own load-bearing gap. Shipping the mission loop, growing work queue, durable role handoffs, and effectful recovery would convert the existing orchestration chassis into the product the vision describes. Adding more peripheral parity before those four pieces would make the system broader without making it much closer.

## Audit references and limitations

Primary repository references:

- [`README.md`](../README.md), especially “Usable alpha boundary”
- [`docs/FEATURE_PARITY.md`](./FEATURE_PARITY.md), especially “Current verdict”
- [`IMPLEMENTATION_PLAN.md`](../IMPLEMENTATION_PLAN.md), especially Workstreams 6 and 7
- [`WHIFFLETREE_FLOW_EXPLAINED.md`](../WHIFFLETREE_FLOW_EXPLAINED.md)
- [`docs/RUNTIME_KERNEL_V1.md`](./RUNTIME_KERNEL_V1.md)
- [`docs/AGENT_PROFILES_V1.md`](./AGENT_PROFILES_V1.md)
- [`docs/DOGFOOD_EVALUATION.md`](./DOGFOOD_EVALUATION.md)
- `server/src/engine.ts`: `terminalOutcomeFor`, `executeModelMap`, and `synthesisPrompt`
- `web/src/components/RunConsole.tsx`, `ComposerChrome.tsx`, and `GoalPanel.tsx`
- `data/spaghedag.sqlite`, queried read-only and reported only in aggregate or by shortened run ID

Limitations:

- This source directory is not a Git checkout, so history, authorship, and a clean/dirty baseline could not be established.
- The workspace was live and several files changed concurrently during the audit. Findings were reconciled to the source state at the timestamp above; those concurrent edits were not made or overwritten by this audit.
- No new provider task was launched because the requested audit was read-only. Retained runs may reflect earlier source revisions.
- Code and contract tests provide strong implementation evidence but do not substitute for the external-project acceptance pilot.
