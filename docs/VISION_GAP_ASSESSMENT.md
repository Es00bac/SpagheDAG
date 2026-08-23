# Vision gap assessment: how close is SpagheDAG to the whiffletree vision?

Date: 2026-08-23. Read-only audit of the repo (docs, server/web/cli source, tests, recorded runs) against the stated vision:

> 1. To a user of the chat interface, it should feel no different than using any of the harnesses it orchestrates.
> 2. It orchestrates those harnesses/models **as a team** — they work together and **communicate**.
> 3. They work on a **shared goal, effectively**.

**Short answer: roughly halfway, with the skeleton proven and the heart still missing.** The orchestration chassis — routing language, multi-model deliberation, attributed judging, verification, learning ledger, flow evolution — is real, tested, and dogfooded. But the three most vision-critical mechanisms are designed-not-built: the mission/goal loop that drives one lane's session until the goal closes (the docs themselves call this "THE fundamental fix"), work-queue decomposition (the queue currently holds exactly one item), and any actual inter-model communication (lanes are explicitly forbidden to coordinate). The chat UI covers the harness contract functionally but deliberately exposes orchestration machinery, so it does not yet "feel no different."

---

## Pillar 1 — "Feels no different than a harness": ~80% there functionally, with one structural hole

### What is real today

The web task chat (`web/src/components/RunConsole.tsx`, ~4,400 lines) delivers the core harness loop:

- Streaming deltas, coalesced collapsible reasoning, tool cards with status/diffs/terminal output, plan cards, token/context/cost meters, inline approval panel, markdown rendering.
- Follow-up composer with `@` file/skill/task references, drag-drop/paste, staged skill chips, permission chip, flow/posture pickers, durable drafts.
- Queue / pause / interrupt-exact-turn / steer controls; task history with server-side search, pin, archive, fork-at-boundary, versioned export; resume of native vendor sessions across server restarts.
- Operator workbenches beyond chat: Files, Git (stage/discard-with-checkpoint/commit), full PTY terminal, embedded Chromium browser.
- The Ink TUI mirrors the control plane (same durable tasks, queue/interrupt/steer/goal/fork/compact commands) with admittedly thinner rendering (no markdown, no diff cards, no browser/Git UI).

### The structural hole: the orchestrator talks *at* loops, once each

`IMPLEMENTATION_PLAN.md` §6c documents, with four benchmark runs as proof, the single largest divergence from "feels like a harness": **every lane invocation is one prompt→response against a fresh session.** A standalone harness keeps its loop turning until the task is done; SpagheDAG's lanes rationally orient, research, end their turn, and the run settles as honest `advisory` — but nothing tells the same session "the files do not exist yet; continue." The mission node that would fix this **does not exist**: no `mission` node type in `server/src/routingLanguage.ts:19-27`, no goal loop in the engine. What shipped instead is an explicitly labeled stopgap — same-session continuation only when a turn dies at a provider budget ceiling, max 3 (`server/src/engine.ts:5178-5228`, comment: *"the minimal goal-loop pending the mission node primitive"*). Operator "make it so" follow-ups also misfired in observed runs (continuation targeted a read-only deliberation lane, then blocked fail-closed).

Related self-admitted parity gaps (from `docs/FEATURE_PARITY.md`, confirmed in code): same-turn steer works only on the pinned Claude adapter (`server/src/acp/profiles.ts:48,89,105`); no automatic compaction; no durable child-agent tasks/subagents; PTY and browser sessions are not restored across a server restart; goal auto-drive is explicitly unsupported; crash recovery covers only the pure-host graph subset.

### A deliberate philosophical tension

The UI does not hide the orchestration — it *features* it: per-node stage markers, adaptive-decision notices with scores and rubric hashes, a route list, a live flow-canvas projection. The project's own credo ("the node canvas is the program… no invisible host logic") is in direct tension with "feel no different than a harness," and the repo knows it: `IMPLEMENTATION_PLAN.md` W5.5/W5.6 concede the composer and right rail read as "developer tools hidden in a browser's dev console" and prescribe a harness-parity composer and evidence-on-demand redesign. Those workstreams are planned, not landed. So even where function exists, the *feel* is currently "harness plus instrument panel," pending the promised Narrate/Work/Debug verbosity levels and the Org view.

## Pillar 2 — "Orchestrate models as a team that communicates": structure real, communication absent

### The team skeleton is genuinely implemented

Verified in code and in recorded runs (`data/runs/`, 9 whiffletree runs; server suite 360 pass / 0 fail / 1 skip):

- **Parallel multi-model deliberation** — real worker-pool fan-out (`executeModelMap`, `server/src/engine.ts:5477,5636`); recorded run `51829e2d` shows Codex Spark, GLM 5.3, and Sonnet lanes running concurrently.
- **Attributed synthesis judge** — strict fail-closed envelope parsing with per-source contributions, cited result IDs validated against the batch, verdict/threshold agreement enforced (`engine.ts:6522-6749`); run `51829e2d` shows a 0.87 pass with 3 cited sources.
- **Single-writer execution with retries and re-ranking** — compiler-enforced one-lane execute maps (`routingLanguage.ts:1128-1132`); 3-attempt loop that re-ranks and excludes failed providers each retry (`engine.ts:5333-5380`); provider quota cooldowns feed ranking exclusion (`scheduler.ts`, `capabilities.ts:410-413`).
- **Honest verification gate** — the host independently counts mutating tool calls (`engine.ts:1627-1691`); zero mutations on an artifact task stamps `advisory` *whatever the judge claims*. Every run settles as `delivered` / `advisory` / `needs_operator`.
- **Learning ledger** — per-lane observations stamped with run outcome feed `modelCompetence` with 21-day half-life decay, confidence intervals, ±8 capped routing adjustment, and 14-day stale-leader re-challenge (`learning.ts:498-805`). Model selection is evidence-driven, not hard-coded — the "GLM keeps winning the execute seat" claim is ledger arithmetic, and the seat moves when evidence does.
- **Flow evolution (the meta-level)** — the FLOW_EVOLUTION_PLAN workstreams landed: `flow-steward` and `flow-designer` builtin meta-flows run the same propose→judge→host-admission shape to *tune and author flows themselves*, with fail-closed admission, per-project manual/tuned/autonomous policy, copy-on-write for builtins, a revision ledger, cadence automation, and composer flow-fit recommendations (`flowSteward.ts`, `flowFit.ts`, `flowLanguageReference.ts`). This is the system using its own team to improve its own orchestration — a genuinely vision-aligned capability, wired end-to-end with tests.
- **Dogfood proof** — all ten RC workloads accepted (`docs/DOGFOOD_EVALUATION.md`), including run 09: GLM and Kimi proposals with a Claude judge resolving a real contradiction between them — concrete evidence the attributed whole beat either unreviewed proposal.

### But the models do not communicate — by design, today

There is **no peer channel, debate, blackboard, or shared memory between lanes anywhere in the codebase**. Deliberation lanes are isolated and the lane prompt instructs: *"Do not coordinate with or assume the output of other lanes"* (`engine.ts:5573`). All cross-model information flow is host-mediated: the judge sees all lane outputs; dependent subtasks receive upstream outputs (`engine.ts:6011-6023`). That is a panel-and-judge pipeline, not a team that communicates. It is defensible (independence avoids groupthink; single-writer avoids corruption), and the research docs cite Mixture-of-Agents / LLM-Blender as the model — but measured against the literal vision of models that "work together and communicate," this pillar is the furthest from realization.

The team-level machinery that would make the metaphor literal is specified in `IMPLEMENTATION_PLAN.md` W6–W7 and entirely absent from code (verified by search — zero hits for the relevant identifiers):

- **Work-queue decomposition** — the typed queue is real and durable, but the flagship seeds it with exactly one item (the whole prompt) and nothing ever appends (`templates.ts:196-198`); recorded runs show one queue iteration. "The queue must populate while it drains" (synthesis envelope emitting `workItems`) is unbuilt, as is parallel multi-item execution with worktree isolation ("parallel soon, not yet wired").
- **Formation learning** — the ledger learns soloists, not teams; no lane-roster/team-composition evidence exists in `learning.ts`.
- **Supervision (the HR loop)** — no Observer seat, no LET-COOK/SUPPLEMENT/CORRECT/REPLACE decisions; a stalled lane is silently waited out, then retried from scratch — the behavior W7 says "must die."
- **Quota banks per inference architecture, cost-tiered orchestration (`costClass`), per-bank cooldowns** — absent.
- **Org-chart view, role vocabulary (Engineer/Reviewer/Examiner/Chief of staff), Narrate verbosity** — absent; mission cards exist but are a static projection with tuning chips, rendered only when not live.

## Pillar 3 — "Work on a shared goal effectively": the honest verdict requires nuance

### Evidence it already works — with a human in the loop

The ten-task dogfood set passed with frozen acceptance criteria, host-side verification, and independent review; the outcome axis truthfully reports `advisory` when nothing was delivered; provider failover and retry re-ranking demonstrably rescue missions. As an operator-supervised orchestrator, it is effective and unusually honest about its own limits.

### Where "shared goal" breaks down autonomously

- **Goals are stored, not driven.** Host-owned goals exist with budgets, evidence, and verification state (`/goal`, `task goal set`), but *automatic goal-driven continuation is explicitly unsupported* (protocol-enforced). The goal is a label the system reports against, not an objective the system pursues.
- **The goal loop is the missing primitive.** Per §6c's own root-cause analysis: nothing re-enters a lane's session with examiner feedback until the artifacts exist. Until the mission node lands, "work on a shared goal effectively" holds only when the operator supplies the persistence — which is precisely how a standalone harness differs.
- **Verification is evidence-based, not mechanical.** The host counts mutating tool calls but never stats claimed artifact paths; the planned `verify.check` mechanical gate ("models judge reports, machines must run the artifact") from the mission spec is unbuilt. One recorded-run anomaly (`b3fb1a69`: delivered loop-exit with 35 mutating calls yet stamped `advisory`) is most plausibly version drift but is worth a look.
- **Effectiveness evidence is operator-intensive.** The dogfood wins came with operator-written acceptance criteria, host probes, and counterexample feedback rounds — that is the product working *as a tool for a skilled operator*, not yet the team autonomously closing a shared goal.

## Distance summary

| Vision element | Status | Gap to close |
|---|---|---|
| Chat feels like a harness | Mostly real; engineering-flavored chrome | Mission-node continuation semantics; W5.5 composer / W5.6 rails; Narrate verbosity; cross-adapter steer; auto-compaction |
| Multi-model orchestration | Real and dogfooded (deliberate → judge → execute → verify → learn) | Wire decomposition so missions fan out; formation learning |
| Models communicate | **Absent by current design** | Any peer/successor channel beyond judge-mediated synthesis (W7 supervision, observer feedback into live sessions) |
| Shared goal, effectively | Real with operator persistence; autonomous pursuit missing | Mission node (goal loop over one persistent session); mechanical `verify.check`; goal auto-drive; growing work queue |
| Self-improving orchestration | Landed (steward, designer, flow-fit, revision ledger) | Live-run validation of steward/designer; render the tuning report in UI (`getFlowTuning` is dead client surface) |

## What would close the gap, in the repo's own terms

The project has already written itself the correct prescription — the assessment agrees with its priority:

1. **The mission node (`IMPLEMENTATION_PLAN.md` §6c)** — the bounded goal loop over one persistent lane session, with examiner feedback as continuation prompts, mechanical verification gates, and operator "Dispute" re-entry. This single primitive addresses pillars 1 and 3 simultaneously, and its absence is the proven root cause of the advisory-shaped failures.
2. **Queue decomposition** (synthesis-emitted `workItems`, parallel missions in isolated worktrees) — turns one monolithic prompt into a visible, draining, growing shared worklist; the difference between "a panel discussed my task" and "a team divided my goal."
3. **W7's supervision and org layer** — role vocabulary, observer-based LET-COOK/SUPPLEMENT/CORRECT/REPLACE, formations in the ledger, the Org view — is what would finally make "a team that communicates" true rather than metaphorical.

**Bottom line:** SpagheDAG today is a real, tested, evidence-hardened *orchestrator of harnesses* with an honest UX and a learning router — call it 50–60% of the stated vision. What exists is the load-distributing crossbar and its memory. What is missing is the part where the horses pull as a team toward the goal without the operator holding the reins: the goal loop, the growing shared worklist, and any genuine inter-model communication. The encouraging part is that the repo diagnoses exactly these gaps in its own words, with implementable plans; the sobering part is that its own benchmark evidence shows the gaps are load-bearing, not cosmetic.
