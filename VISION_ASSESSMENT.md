# Vision Assessment: How close is SpagheDAG to the wiffle-tree vision?

*Assessment date: 2026-08-22. Based on reading the source (server, CLI, web), the
design docs, and the dogfood ledger. Read-only review; this file is the only
addition.*

## The vision, restated as three testable claims

1. **Harness-parity chat:** "To a user using the chat interface, this should
   feel no different than using any of the harnesses that it orchestrates."
2. **An orchestrator of harnesses, not a harness:** a "wiffle tree" that drives
   real coding-agent harnesses — not raw model APIs wearing a costume.
3. **A team, not a queue:** the orchestrated models "work together and
   communicate and work on a shared goal effectively."

## Verdict at a glance

| Vision claim | Distance | One-line judgment |
|---|---|---|
| Feels like a harness in chat | **~80% (web), ~55% (TUI/CLI)** | The chat surface is real and deliberately harness-shaped; what's left is audit-density, the trust gate, and — decisively — the one-turn-per-lane problem below. |
| Orchestrates harnesses | **~90%** | Four real harness integrations over ACP with sessions, streaming, approvals, and resume, exercised against installed harnesses and dogfooded. This is the strongest claim. |
| Models as a communicating team | **~50%** | Division of labor with judged synthesis and shared memory is real and evidence-backed; agent-to-agent communication is absent (partly by design), and the goal-driven session loop that would make a lane *finish* like a harness does is specified but not built. |

**Overall: this is a credible, unusually honest alpha that has already built the
hardest infrastructure layer of the vision and correctly diagnosed its own
missing keystone. The remaining distance is concentrated in one architectural
gap plus one UX convergence pass, not spread across the product.**

---

## Claim 1: "Feels no different than using a harness"

### What's genuinely there

The web app defaults to the chat surface (`web/src/App.tsx:27,77-80`) with the
flagship orchestration flow preselected — **zero graph assembly is required to
start**. `RunConsole.tsx` is explicitly engineered against the harness
convention; its own comment says so:

> "Chat-first: the composer's setup panels collapse behind one row so the
> transcript owns the screen, matching the harness interface convention."
> (`web/src/components/RunConsole.tsx:548-550`)

The full harness-chat vocabulary is present: single composer with
Enter/Shift+Enter, streaming markdown with syntax highlighting, collapsible
reasoning blocks, live tool cards with terminal output and inline diff hunks,
in-transcript "Permission required" approval panels, jump-to-latest with new-
message count, windowed history, permission chips
(`Plan · read-only / Ask before changes / Auto / Full access`), queue-vs-steer
delivery for follow-ups, and a side rail with Files, Git changes, Terminal,
Browser, and Diff. The harness-parity composer chrome (thin chip row, `+`
bottom-left, flow/posture bottom-right) is spec'd in the implementation plan
(W5.5) and the interim version shipped the same day this assessment was
requested.

The experience is also *durable* in ways most harness chats are not: restart
the server, resume the native vendor session, replay the exact event stream
from SQLite, fork the conversation at a turn boundary.

### The deltas

- **The trusted-project gate.** Before the first prompt you must register a
  project root and check "I trust agents to work inside this folder"
  (`RunConsole.tsx:3091-3099,3533`). Deliberate policy ("the launch directory
  is never guessed"), but it is one extra step no orchestrated harness asks
  for.
- **Audit density.** The composer hint line surfaces digest-locking, catalog
  staleness, queue-admission states, and steer-target readiness
  (`RunConsole.tsx:4127-4143`). Correctness-first, but a Claude Code user never
  sees a SHA-256 before pressing Enter. The project knows: W5.6 ("user tools
  first, evidence on demand — no visible hex digest above the fold") targets
  exactly this.
- **The terminal clients lag the web.** The Ink TUI is capable but renders
  structured events as `[seq]` log lines — closer to an ops console than a
  chat — and demands an explicit `/model` or `/graph` before the first prompt
  (`cli/src/tui/App.tsx:1629-1635`); headless requires the equivalent flags.
  There is no default flow in CLI/TUI, unlike the web.
- **The decisive gap is behavioral, not cosmetic** — see Claim 3.

---

## Claim 2: "Orchestrates harnesses" (the wiffle tree itself)

### This is the strongest, best-evidenced part of the project

All four advertised harnesses are integrated for real, over the Agent Client
Protocol, using the vendor subscriptions rather than metered APIs
(`server/src/acp/profiles.ts:36-109`):

| Harness | Mechanism | Depth |
|---|---|---|
| Claude Code | `@agentclientprotocol/claude-agent-acp@0.70.0` | Deepest: sessions/resume, streaming, approvals, ambient isolation (`settingSources: []`), audited same-turn steering |
| Codex | `@agentclientprotocol/codex-acp@1.6.2` | Full ACP: sessions, streaming, mode mapping, continuation |
| Kimi | native `kimi acp` | Full ACP; honestly capability-gated (client MCP rejected pre-admission) |
| GLM/ZCode | `glm-acp-agent@1.6.0` | Full ACP via Z.AI key; a native `zcode app-server` protocol adapter also exists complete-but-unwired (`server/src/zcodeProtocol.ts`) |

The 2,369-line `AcpRuntimeManager` (`server/src/acp/runtime.ts`) implements the
true client role of ACP — permission brokering with operator-in-the-loop
approvals, host-mediated file writes and terminals with journaling, session
resume/load, model/effort mode setting, cancellation, MCP injection
(Playwright browser) — with observed-behavior corrections in the comments
(e.g., real Kimi 0.37.2 permission-mode behavior, and the dogfood Result 02
discovery that ambient Claude customization was writing files into the
workspace, fixed with per-session `settingSources: []`).

The "whiffletree as load equalizer" mechanics are real: per-provider
concurrency semaphores with durable cooldowns, quota failover edges,
worktree-isolated fan-out with fail-closed creation, and a competence ledger
that learns which model pulls hardest for which project area, stage, and task
shape — with 21-day evidence decay, ±8 caps on learned changes, and
staleness-triggered bake-offs. This is the metaphor's core (distribute one
load, equalize contribution, no permanent hierarchy) and it is implemented,
not slideware.

Most importantly, it is **dogfooded with receipts**: the ten-task RC ledger
(`docs/DOGFOOD_EVALUATION.md`) records frozen acceptance criteria, real wall
times, token counts, and honest "unknown, not zero" usage accounting across
all four providers — including Result 09, a genuine three-provider cooperative
run with attributed synthesis.

### Remaining gaps (the project's own list, verified)

- Same-turn steering works only through the pinned Claude adapter; others
  report unsupported rather than pretending.
- Browser-tool parity is adapter-specific (Claude verified; Kimi gated out).
- Crash recovery covers the provable pure-host scheduler subset only;
  effect-bearing frontiers fail closed as `needs_operator` rather than
  replaying.
- The native ZCode protocol adapter is finished but not wired into production
  dispatch.

---

## Claim 3: "Models as a team that communicates and works a shared goal"

This is where the vision and the implementation are furthest apart — and where
the project's own diagnosis is more incisive than an outsider's would be.

### What teamwork exists today (real, evidence-backed)

- **Parallel deliberation → attributed synthesis.** Up to three provider lanes
  work the same problem concurrently, read-only; a different-provider judge
  merges with per-lane attribution (`sourceResultIds`, `contributions`,
  `engine.ts:6509-6700`). Dogfood Result 09 proves this produces a stronger
  result than the best single unreviewed proposal — the judge resolved a real
  mutation defect between the GLM and Kimi designs.
- **Independent examination.** A rubric examiner grades other agents' outputs
  with evidence-cited verdicts; delivery is judged against the disk
  ("advice does not pass"), and run outcomes stamp `delivered / advisory /
  needs_operator` back into the shared memory.
- **Shared ground rules and shared memory.** Every dispatch is prefixed with
  the same frozen instruction stack; every execution writes competence and
  knowledge observations that a reflection step consolidates. The memory is
  the closest thing to a team identity that persists between runs.
- **Sequential dataflow.** Downstream agents automatically receive upstream
  outputs ("## Upstream output", `engine.ts:2501-2509`); typed data edges and
  merge nodes carry values between stages; adaptive subtask dependencies feed
  dependents' prompts.
- **Shared goal, operator-owned.** A durable goal (objective, budgets,
  evidence, verification) is bound to every admitted turn
  (`goalBoundPrompt`, `engine.ts:674-680`), with one-active-goal enforcement
  and fork inheritance.

### What teamwork does not exist

- **Agents never talk to each other.** There is no message bus, mailbox, or
  live blackboard. Parallel lanes are *deliberately blind*
  ("Do not coordinate with or assume the output of other lanes",
  `engine.ts:5570-5573`) — correct for judged comparison, but it means the
  "team" communicates only through the graph, the judge, and the memory. The
  sole mid-run injection is the operator's steer command, which is
  single-flight and Claude-only today.
- **Goals converge by gating, not by negotiation.** Thresholds, verdict
  routers, bounded retries, and re-ranking move work toward the goal; the
  agents never deliberate about the goal itself.
- **Team composition isn't learned.** The ledger ranks soloists; "FORMATIONS"
  (which planner-trio + executor + reviewer combos deliver for a task shape)
  is named in the plan as an unbuilt gap.

### The keystone gap — the project's own words

`IMPLEMENTATION_PLAN.md` Workstream 6c, written 2026-08-22, after four
benchmark runs failed to produce artifacts:

> "Root cause, proven across four benchmark runs: **the whiffletree calls
> harness loops as if they were functions.** Every lane invocation — propose or
> execute — is ONE prompt→response against a FRESH harness session. Standalone
> harnesses deliver the same task because their loop keeps turning: the
> operator's presence produces turn after turn against one session until
> done... The system talks AT loops, once each. It must talk WITH one loop
> until the goal closes."

Observed failure shape: hand a lane a large creative mission in turn one of a
brand-new session, and the model rationally orients — ~15 tool calls of
research, zero writes, wrap-up prose — even under Full access with explicit
artifact orders. The outcome axis honestly stamps `advisory`, but nothing ever
tells the same session "the files do not exist yet; continue until they do."

This was verified against the code: the designed remedy — a **mission node**,
a bounded goal loop over ONE persistent lane session with
examiner-feedback continuations, operator re-entry, dispute/reopen, a
populate-while-draining work queue, and mechanical (command) verification
gates — **does not exist yet**. The engine implements 47 node types;
`mission` is not among them.

This matters double because it is also the real blocker for Claim 1: the
"feel" of a harness is precisely that persistent, goal-seeking loop. Until a
lane can be driven to completion the way a human drives Claude Code, the chat
can look like a harness but won't act like one on exactly the class of
open-ended tasks where people use harnesses.

---

## Why this project's distance is smaller than its gap list suggests

1. **The hard substrate is done and proven.** Protocol plumbing, durable
   event/command/effect accounting, approvals, session resume, worktree
   isolation, learning ledger — the parts that take the longest to get right —
   are built, tested (579 tests across three workspaces at last recorded
   gate), and dogfooded on real work.
2. **The missing pieces are specified, not mysterious.** The mission node
   (W6c), the org view and supervision loop (W7), formations memory, and the
   composer/right-rail convergence (W5.5/5.6) all have concrete designs that
   reuse existing machinery ("orchestration of existing stages inside one
   node's execution"). The project knows exactly where it stands.
3. **The honesty discipline compounds.** Fail-closed behavior, unknown-not-
   zero accounting, "unsupported" labels instead of simulation, staleness
   decay on evidence — these mean the ~50% that exists is *trustworthy* 50%,
   which is worth more than a demo that fakes 90%.

## What would most close the distance, in order

1. **Build the mission node and Whiffletree V2** (W6c): the goal loop over a
   persistent session is the single change that converts "orchestrates
   harness functions" into "orchestrates harnesses," and simultaneously makes
   the chat feel like a harness on real tasks. Include the
   populate-while-draining work queue and the mechanical verification gate —
   the Round-7 lesson (an examiner passed a web app that does not boot) makes
   `verify.check` non-negotiable.
2. **Ship W5.5/W5.6** (harness-parity composer, evidence-on-demand right
   rail): removes the audit-density delta for Claim 1.
3. **Wire the ZCode native protocol** and extend steering beyond the pinned
   Claude adapter: broadens Claim 2's breadth to match its depth.
4. **Formations memory + org view (W7):** turns "a relay race with judges"
   into a legible team whose composition itself learns — the last stretch of
   Claim 3, only worth attempting after the mission node exists.

## Bottom line

Against the three-part vision: the **wiffle-tree substrate is essentially
achieved** (four real harnesses orchestrated under one durable, learning,
fail-closed host — ~90%); the **chat experience is structurally there on the
web** and one convergence pass from indistinguishable on routine tasks
(~80%); and the **"team" semantics are halfway** — real parallel
deliberation, judged synthesis, independent verification, and shared memory
exist and have delivered a proven better-than-solo result, but agents do not
communicate with each other, goals are gated rather than pursued, and the
goal-driven loop that defines the harness "feel" is designed but unbuilt
(~50%). The project's own diagnosis is accurate and its remaining roadmap is
credible; the distance to the vision is now measured in one architectural
keystone and two UX passes, not in foundational unknowns.
