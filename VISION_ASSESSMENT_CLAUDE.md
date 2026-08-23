# How close is SpagheDAG to its vision?

*An evidence-based assessment, 2026-08-22 ~21:00. Snapshot caveat: the repo has no git history and an implementation batch is landing right now (`ComposerChrome.tsx` at 20:42, tests at 20:49, two error runs at 20:50–20:51), so file:line references are accurate to this hour.*

**Method.** Four parallel read-only code explorations (chat surface, engine, inter-model channels, ground-truth data) plus direct reads of `README.md`, `IMPLEMENTATION_PLAN.md`, `FLOW_EVOLUTION_PLAN.md`, `WHIFFLETREE_FLOW_EXPLAINED.md`, `docs/DOGFOOD_EVALUATION.md`, `docs/MODEL_COUNCIL.md`, and read-only queries against `data/spaghedag.sqlite`. Every load-bearing claim below carries a citation; the four most load-bearing were independently re-verified by hand.

---

## The vision, stated as two testable claims

1. **Parity** — *"To a user using the chat interface, this should feel no different than using any of the harnesses that it orchestrates."*
2. **Team** — *"Orchestrate these models as if they're a team and allow them to work together and communicate and work on a shared goal effectively."*

## Verdict

**The foundation is further along than the vision; the vision itself is not yet reached on either pillar — and both pillars are blocked by the same single defect.**

- The **evidence/safety/routing substrate** (typed values, frozen catalogs, fail-closed routers, permission layering, attribution, competence ledger, streaming) is unusually mature — production-alpha quality, arguably ahead of what the vision strictly needs.
- **Parity** is roughly *"the chrome shipped, the conversation didn't."* The composer now matches the four harnesses control-for-control, streaming is genuinely harness-grade — but a follow-up message is not a conversational turn, and the reply path can silently dead-end.
- **Team** is roughly *"a structured relay of mutually blind soloists."* Real multi-model deliberation, attributed synthesis, and cross-model verification exist and have produced at least one measured quality win — but no lane ever talks to another lane, judges never see the task they're judging against, and no session persists long enough to be a teammate.
- **Ground truth:** across the entire durable ledger — 12 runs, 148 model observations — the system has settled `delivered` **zero** times. The best run (`b3fb1a69`) actually built everything asked of it (35 mutating tool calls, Blender bootstrapped, three.js vendored) and its own ledger stamped it `advisory`.
- **The one defect under both pillars:** the whiffletree calls harness loops as one-shot functions. [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) §6c names this exactly and specifies the fix (the mission node, W6); **W6 is absent from code** — no `mission` in the `NodeType` union (`server/src/types.ts:1435-1476`), and the only goal loop that exists fires solely on provider budget ceilings (`server/src/engine.ts:5184-5190`), self-labelled *"the minimal goal-loop pending the mission node primitive"* (`engine.ts:5181`).

The encouraging part: the engine's own comments show every needed component already exists — persistent ACP sessions with native resume (`server/src/acp/runtime.ts:1866-1888, 2292-2306`), examiner verdicts, host-counted mutation evidence, bounded loops. What's missing is one composition: *drive one lane's session at its goal until the evidence says done.*

---

## Scoreboard

| Capability | Status | Key evidence |
|---|---|---|
| Token streaming, reconnect, cursors | **Met** | `acp/runtime.ts:404-544`; WS `index.ts:3665`; strongest parity component |
| Harness-parity composer (W5.5) | **Met** (landed 20:42 today) | `web/src/components/ComposerChrome.tsx`; wired in `RunConsole.tsx:3883-4107` |
| Web permission-approval card | **Met** | `RunConsole.tsx:322-368` |
| Session resume across server restart | **Met** | `runtime.ts:2292-2306`; exercised per README alpha boundary |
| Conversational turn model | **Missing** | one "You" bubble ever (`RunConsole.tsx:3823-3828`); follow-up = one isolated lane turn (`engine.ts:1707-1838`) |
| Follow-up reaches the right seat | **Missing** | targets newest session, usually a read-only lane (`RunConsole.tsx:2572`; `durableStore.ts:7742-7745`; deny-forced at `engine.ts:820,830`) |
| No-silent-dead-ends on reply | **Missing** | three fail-closed exits, no fresh-mission fallback (`engine.ts:1079-1104`); transcript mislabels blocked queue as "Queue admissions resumed" (`web/src/runView.ts:1162-1172`) |
| Mid-turn steering | **Partial** | Claude lanes only (`acp/runtime.ts:1802`); other backends `unsupported`; UI can trap composer on an unsupported target (`RunConsole.tsx:3917-3922`) |
| Multi-model deliberation + attributed synthesis | **Met** | `engine.ts:5477-5660` (map), `6522-6666` (judge, per-source contributions), proven in dogfood Result 09 |
| Cross-model verification waves | **Met (within one node)** | verifier excludes implementer's provider (`engine.ts:6172-6178`); feedback into next wave (`engine.ts:6183`) |
| Goal loop over one persistent session (W6) | **Missing** | gate is `status === "limit"` only (`engine.ts:5186`); a clean research-only turn returns `ok` and never re-enters |
| Growing work queue / decomposition into missions | **Missing** | only append is `seed-work` outside the loop (`templates.ts:196`); synthesis envelope has no `workItems` (`engine.ts:6628`) |
| Lane-to-lane communication | **Missing (partly by design)** | lanes are instructed not to coordinate (`engine.ts:5572`); no peer channel of any kind |
| Shared goal visible to lanes | **Missing** | `goalBoundPrompt` has exactly one call site — the direct-chat continuation path (`engine.ts:1348`); graph lanes, judges, examiners never see host goals |
| Judges see the actual task | **Missing** | examiner/synthesis prompts never include `record.prompt` or the work item (`engine.ts:6295-6325, 6522-6554`) |
| Roles / org / supervision / Dispute (W7) | **Missing** | zero code hits for Engineer/Reviewer/Observer/LET-COOK/Dispute/org view |
| Formation memory (which *combinations* deliver) | **Missing** | observations are per-model-per-stage only (`types.ts:4518-4561`) |
| Mechanical delivery verification (`verify.check`) | **Missing** | no host-run check command exists anywhere; every gate is a model judging prose |
| Evidence-driven flow tuning + steward (Flow Evolution plan) | **Built, never executed** | complete in `flowSteward.ts`, `flowFit.ts`, templates; `flow_revisions` = 0 rows, `automations` = 0 rows |
| Competence ledger with decay/staleness (W1/W2) | **Met** | `learning.ts:32-34, 463, 788`; 20/148 observations carry `mcpServerIds` |
| Honest outcome axis | **Met in design, unverified at the top** | zero-mutation override well tested; but the rule that ever produces `delivered` (`engine.ts:1676`) has **no test and no run behind it** |

---

## Pillar 1 — "Feels no different than a single harness"

### What genuinely meets the bar

Streaming is real and harness-grade: 40 ms/4 KiB coalescing, sequence-cursor WebSocket with gap replay (`acp/runtime.ts:444-544`, `index.ts:3665`). The W5.5 composer shipped today and matches the four harnesses' shape — status chip row, `+`/permission chip bottom-left, `[Flow ▾][Posture ▾]` bottom-right, send-arrow relabeling (Start/Continue/Queue/Steer), blocked-queue amber alert (`ComposerChrome.tsx`). Web approvals are a real card. Tasks are durable, searchable, resumable across restarts, with a working queue/interrupt/steer control plane. Nothing is silently simulated, and the README's alpha-boundary section says so honestly.

### Where the illusion breaks (ranked by user pain)

1. **It is submit-a-job-and-watch, not message→reply.** A prompt triggers the full 44-node whiffletree: three parallel read-only research monologues interleaved as alternating bubbles, plus fit/map/synthesis telemetry cards, before any answer exists (`runView.ts:405-633`). Nothing short-circuits small prompts. Time-to-first-*token* is good; time-to-first-*useful-reply* is a full deliberation round.
2. **Your second message is never a conversation turn.** It doesn't render as a "You" bubble (queued follow-ups show a UUID, with the prompt text omitted — `runView.ts:1146-1161`), and it executes as exactly one prompt→response against one lane session (`executeAcpContinuation`, `engine.ts:1707-1838`) — no graph re-entry, no judge, no verify, no goal loop. "Make it so" on an advisory run does nothing, exactly as the plan diagnoses (`IMPLEMENTATION_PLAN.md:103`).
3. **The reply can land on the wrong worker, powerless.** Continuation targets the *newest* session (web `RunConsole.tsx:2572`; server `ORDER BY updated_at DESC` `durableStore.ts:7742-7745`) — on the whiffletree, typically a read-only judge/examiner lane whose permissions are hard-forced to deny (`engine.ts:820,830`). "Now go build it" is delivered to a lane that is forbidden to build.
4. **Or it can vanish.** Three fail-closed queue exits (`session_unavailable` / `session_not_resumable` / `context_replay_unsupported`, `engine.ts:1079-1104`) have no fresh-mission fallback, and `context_replay_unsupported` is *guaranteed* for whiffletree lanes (synthetic lane ids aren't graph nodes — `engine.ts:605-608`). The transcript then renders the blocked queue as **"Queue admissions resumed"** (`runView.ts:1162-1172` keys on `mode`, not `admission`). This is precisely the recorded "How do I run this?" → silence failure.
5. **Steering is Claude-only** (`acp/runtime.ts:1802`), and the steer toggle renders even when the only target is unsupported, wedging the composer until toggled back (`RunConsole.tsx:3917-3922, 4069`).
6. **TUI/headless approval parity is far off.** TUI approvals require typing `/approve <uuid> <option>` (`cli/src/tui/eventView.ts:879-900`); headless detects a pending approval and closes the stream (`cli/src/headless.ts:1095-1108`). Headless also interleaves all lanes' text into one undifferentiated stdout (`headless.ts:1272-1276`).
7. **The machinery is always on stage.** Node ids in continuation pickers (`RunConsole.tsx:4043-4054`), an 11-tab dev-console right rail with digests above the fold (W5.6 barely started — `EvidenceDisclosure` adopted in exactly one panel), no Narrate/Work/Debug verbosity anywhere, mission cards only in the flow editor and only when *not* live (`GraphEditor.tsx:928-934`).

**Pillar 1 distance:** the plumbing and now the chrome are done; the *turn model* — the actual feel of chatting — is missing, and items 2–4 make the follow-up experience worse than any single harness, because none of the four would ever eat a reply silently.

---

## Pillar 2 — "A team that communicates and works a shared goal"

### What exists and genuinely works

Information moves through ten real channels, all host-mediated: stage sequencing (typed outputs → next prompt), the model-map → synthesis-judge aggregation (each lane's full output, 32 KiB-bounded, judged with per-source attribution — `engine.ts:6542-6552`, validated `6693-6714`), verifier→next-wave feedback inside the adaptive node (cross-provider by construction — `engine.ts:6172-6183`), planner→subtask dependency handoffs (`engine.ts:6011-6013`), the shared working directory (single writer, host-counted evidence), frozen shared instructions, and the cross-run competence ledger. Dogfood Result 09 is real measured evidence the pattern can outperform a soloist: GLM and Kimi proposed independently, Sonnet resolved a genuine mutation defect between them, GLM executed the merged design ([docs/DOGFOOD_EVALUATION.md](docs/DOGFOOD_EVALUATION.md)).

Lane *independence* during deliberation is deliberate, not an accident — it protects the judged-comparison evidence the routing ledger learns from (`engine.ts:5572, 5752`; the explainer says it plainly). Criticizing SpagheDAG for lacking freeform lane chatter would miss its design: communication is supposed to happen through structured, attributed artifacts.

### Why it still isn't a team

Judged against the vision's own words — *work together, communicate, shared goal, effectively*:

1. **No one keeps working.** Every lane invocation is one prompt→response against a fresh session; session keys encode stage/wave/attempt (`engine.ts:5051, 5115`), so even the "revise using feedback" wave is delivered to an amnesiac — a *different* model in a *new* session, prompted to "reinspect current workspace state" (`engine.ts:6146`). The persistent-session machinery exists and is defeated by the key scheme. There is no teammate, only a sequence of contractors.
2. **The shared goal is structurally invisible.** Host goals exist (GoalPanel, budgets, evidence — operator-authored only, never auto-decomposed), but `goalBoundPrompt` is injected on exactly one path: direct-chat continuations (`engine.ts:1348`). Every graph lane, judge, and examiner works from `record.prompt` at best. Worse: **synthesis judges and examiners never receive the task or work item at all** — their rubrics say "responsive to the selected work item" while the prompt builders (`engine.ts:6295-6325, 6522-6554`) never include it. The team's referees are blindfolded to the game.
3. **Communication has no reply path.** Reviews aren't addressed to an author (the author's session is already gone); there is no dispute, rebuttal, mailbox, or shared scratchpad; grep confirms zero implementation (`peer|mailbox|rebuttal|negotiat` — nothing). Mid-run, the operator can't reach the team either: queue admission waits for the whole graph (`durableStore.ts:9368`), steer is Claude-only.
4. **The queue can't grow, so there is no shared plan.** Deliberation cannot decompose work into missions the loop drains — the flagship's "adaptive queue-draining outer loop" is, in practice, a one-iteration wrapper (`templates.ts:196` + no append node + no `workItems` in the synthesis envelope `engine.ts:6628`).
5. **The org layer is prose.** Roles, roster, Observer supervision (LET-COOK/SUPPLEMENT/CORRECT/REPLACE), formation memory, the org view, Dispute — all specified in detail in §6c/§6d of the plan, all at zero lines of code. The ledger learns soloists, never formations.

**Pillar 2 distance:** what exists is a well-officiated *tournament* feeding a *relay race*. That is a legitimate and evidence-protecting structure — but a team, in the vision's sense, needs at least one persistent worker on the goal, referees who can see the goal, and a way for anyone to say something to anyone. None of those three exists yet.

---

## Ground truth — what the machine has actually done

- **As a router/dispatcher, it has receipts.** The ten-task dogfood RC set passed with honest dispositions: GLM/Kimi/Sonnet each displaced Codex on real infra work, with host verification catching what model agreement missed, and one measured multi-provider synthesis win (Result 09). This layer is real.
- **As an autonomous team, it has never finished.** 12 runs in the ledger: 5 advisory, 2 needs_operator, 3 error, 1 interrupted, 1 pre-outcome-axis. **`delivered`: 0.** All 8 solar-system benchmark rounds against `AdamOnline` ended advisory or stalled.
- **The near-miss is instructive.** `b3fb1a69` (18:52–19:39) did the work: 35 mutating tool calls, 50 terminal commands, Blender 4.2.9 bootstrapped, an 8.5 MB `.blend` produced, three.js vendored locally (solving the deliberately-preserved importmap trap), even a `js/verify.js` cross-checking JS orbits against the Blender model. The exec-loop exited `delivered`; the exec examiner passed at 0.82. The stamp still read `advisory` because outcome precedence read only the *deliberation* judge's honest "no artifacts yet (read-only lanes)". The role-scoped `AGENTS.md` worked; the models worked; the *accounting* lost the game.
- **The fix for exactly that is two hours old and unverified.** `engine.ts:1676` (`deliveredExit && mutatingToolCalls > 0 → delivered`) was written at 19:41 — two minutes after the run ended. No test references it (grep across `server/src/*.test.ts`: zero hits) and no successful run has executed since (only two ~3-second error runs at 20:50–20:51). **The single most important behavior in the product — being able to say "delivered" — is currently a hypothesis.**
- **727 green tests, one live-gated, zero end-to-end.** The suite proves internal consistency, not delivery. The gap between "727 green" and "0 delivered" is the whole story.
- **Two silent false-belief vectors are live:** builtin flow revisions are never registered at deploy (`flow_revisions` = 0 rows), so staleness/delivered-rate math counts evidence from obsolete flow versions as current; and the entire (impressively complete) Flow Evolution plane has never executed once.
- **The benchmark that matters is undocumented.** Eight real runs against a held-out task, real artifacts on disk, a working toolchain-bootstrap loop — none of it recorded in `docs/`. The dogfood ledger's own stop rule ("five ordinary external tasks, then decide") is effectively being run without being written down.

---

## The shortest path to the vision (smallest first)

1. **Test the `delivered` branch.** A fixture in `runOutcome.test.ts` with a `loop-exit`/`exitId: "delivered"` event plus non-zero `mutatingToolCalls`. Hours of work; converts yesterday's central fix from hypothesis to behavior.
2. **Widen the execute goal-loop gate.** `engine.ts:5186` currently continues the same session only on `status === "limit"`. Add: examiner-not-delivered (or zero mutations on an artifact objective) → continue the *same* session with the verdict as feedback, bounded by attempts. This is the beating heart of W6 without waiting for the node type — and the code around it already does everything else.
3. **Fix reply routing.** Prefer executor-seat sessions for continuation (never deny-forced deliberation lanes), and fall back to *starting a fresh mission over the same workspace with the operator's message as the goal* instead of the three silent exits (`engine.ts:1079-1104`). Plus the one-line transcript fix: key the queue card on `admission`, not `mode` (`runView.ts:1162-1172`). These three kill the "silence" failure class entirely.
4. **Un-blindfold the referees.** Include the work item / original task in synthesis-judge and examiner prompts, and call `goalBoundPrompt` on graph-lane dispatch, not just chat continuations. Cheap, and it makes "shared goal" true instead of aspirational.
5. **Then the mission node proper** (W6: `verify.check` mechanical gates, `workItems` queue growth, operator-continue re-entry, Dispute), **then the org layer** (W7: roles, roster, supervision, formations). These are correctly specified already; nothing in the code contradicts their design.
6. **Register builtin flow revisions at startup** and run the Flow Evolution plane once for real — it's built, tested, and idle.

Items 1–4 are days, not weeks, and they close most of the *felt* distance on both pillars: after them, a user who types a follow-up gets a worker with write access who remembers the mission and keeps going until the disk agrees — which is most of what "feels like a harness" and "works like a team" mean.

---

## Plainly, then

**How close is it?** The hard, unusual parts — subscription-preserving four-harness ACP unification, a compiled visual routing language, an honest evidence axis that refuses to be flattered, a learning ledger with decay, worktree isolation, crash-safe durability, and now a parity composer — are built and largely hardened. Those are the parts most projects never achieve. What remains is thinner than it looks but sits exactly on the vision's critical path: **one loop** (talk *with* a session until the goal closes, instead of *at* it once), **one routing rule** (replies go to a worker, never a referee, never into silence), and **one visibility fix** (everyone who judges or builds can see the goal). The project's own plan diagnoses all three precisely; none is implemented as of tonight. Until the first of them lands, SpagheDAG is an excellent multi-model *dispatcher with receipts* that has never once been able to tell its operator "delivered" — and the day that word first appears honestly in the ledger is the day the distance to the vision collapses from architectural to incremental.
