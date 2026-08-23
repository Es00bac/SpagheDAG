# Parallel implementation plan: four harnesses, one tree, zero collisions

*Written 2026-08-22 ~21:20 by Claude (Fable). Execution model: the operator manually runs four harness sessions — suggested seating: Claude Code / Opus 5 Max, ZCode / GLM 5.3 Max, Kimi Code / K3 Max, Codex / GPT 5.6 Sol Max — all started at roughly the same time, all working this directory simultaneously. This file is the shared contract. Line references are anchors as of tonight; re-locate by symbol name if they have drifted.*

**This plan supersedes the remaining unfinished scope of the batch-3 handoff in `IMPLEMENTATION_PLAN.md` (W6 items). Do not run both assignments concurrently.**

---

## 0. What this round delivers (and defers)

Four independent audits (GLM, Claude, Kimi, Codex — see `VISION_ASSESSMENT.md`, `VISION_ASSESSMENT_CLAUDE.md`, `docs/VISION_GAP_ASSESSMENT.md`, `docs/WHIFFLETREE_VISION_READINESS.md`) converged on the same critical path. This round implements it:

1. **The goal loop** — an execute lane's session is continued with verdict feedback until artifacts exist or attempts exhaust, instead of one-shot dispatch (the proven root cause of every advisory-shaped failure; `IMPLEMENTATION_PLAN.md` §6c).
2. **Reply routing that never dead-ends** — operator follow-ups prefer executor seats, never read-only lanes, and fall back to a fresh execution over the same workspace instead of silent blockage.
3. **Outcome truth, proven** — the untested `delivered` precedence rule gets unit + end-to-end regression coverage.
4. **Referee visibility** — judges/examiners receive the work item they are judging; graph lanes receive the host goal.
5. **A queue that grows** — synthesis can decompose work into appended items.
6. **Honest surfaces** — blocked queues render as blocked (web+TUI), follow-ups render as your messages, verbosity levels, right-rail evidence-on-demand, TUI/headless approval parity.
7. **Ledger honesty at deploy** — builtin flow revisions registered at startup; the benchmark record written down.

**Explicitly deferred (do not build this round):** the `mission` node *type* (mission *semantics* land inside existing structures — a new node type would force simultaneous edits across server types, both routingLanguage mirrors, templates, and web node rendering, which crosses lane boundaries); effectful-frontier crash recovery; W7 org view/supervision/formations; quota banks; costClass.

---

## 1. Concurrency ground rules (every lane, non-negotiable)

1. **File ownership is absolute.** Each lane edits ONLY files in its manifest (§3). Everything else is read-only — including "quick fixes" you notice in another lane's territory. Note the observation in your status file instead.
2. **Claim first.** Your first action is creating `.coordination/status-<lane>.md` (§4). If a status file from another lane already lists any file in YOUR manifest, STOP and report the collision in your status file.
3. **Tests, not builds.** Run only your own workspace's tests (`cd server|web|cli && npm test`). Never `npm run build`, never `npm start`, never restart or kill the running SpagheDAG server (`data/server.pid`), never write anywhere under `data/`.
4. **No git commands.** The operator owns version control.
5. **No new dependencies. No changes to files outside your manifest. No renames of shared files.**
6. **House rule (from the run-9f10bfa3 lesson): never ship a flow branch without a runtime-shaped fixture through it.** Compile-time validation passing is not evidence a branch works.
7. Baseline gates that must stay green (current live numbers): **server 360 pass / 1 skip · web 203 · cli 190** — plus your new tests.

## 2. Operator runbook

**Before launching (2 minutes, strongly recommended):**

```bash
cd ~/work_SPaC3/multi-moodle && printf 'data/spaghedag.sqlite*\ndata/backups/\ndata/attachments/\ndata/browser/\ndata/worktrees/\ndata/logs/\ndata/server.pid\n.omc/\n.playwright-cli/\n.playwright-mcp/\n.dogfood-tmp/\n.coordination/\n' >> .gitignore && git init -b main && git add -A && git commit -m "baseline before four-lane parallel round"
```

This gives you per-lane diff review (`git diff -- server/src/engine.ts` etc.), rollback, and proof nobody left their manifest. Without it, four simultaneous writers have no safety net.

**Launch:** paste each lane prompt (§5–§8) into its harness, all at roughly the same time. Order does not matter — the first action of every lane is claiming its status file, and manifests are disjoint by construction.

**While running:** watch `.coordination/status-*.md`. Lanes have no channel to each other; anything cross-cutting lands in status files for you or the integrator.

**When all four report DONE:** optionally commit each lane's diff separately (`git add <that lane's files> && git commit`), then paste the integration prompt (§9) into the Codex session (Lane D doubles as integrator). The integration run is the ONLY phase where manifests lift.

**The acceptance moment:** after integration is green, start the server and run one real task (the AdamOnline solar-system prompt is the natural candidate) and reply "continue" once mid-way. This will be the first run ever able to stamp `delivered` — outcome badge, goal evidence, and examiner must agree.

## 3. Ownership matrix (the whole tree, partitioned)

| Lane | Owns (write) | Never touches |
|---|---|---|
| **A — Server engine** (suggested: Claude Opus 5 Max) | `server/src/engine.ts`, `server/src/templates.ts`, `server/src/types.ts`, `server/src/routingLanguage.ts`, `web/src/routingLanguage.ts` (mirror lockstep), `server/src/graphPostures.ts`, `server/src/durableStore.ts`, `server/src/runOutcome.test.ts`, new server tests named `goalLoop*.test.ts` / `continuationTarget*.test.ts` | `server/src/index.ts`, `server/src/flowSteward.ts`, all other `web/src`, all `cli/`, `docs/`, `README.md` |
| **B — Web surface** (suggested: GLM 5.3 Max) | `web/src/**` EXCEPT `web/src/routingLanguage.ts`; `web/test/**` | all `server/`, all `cli/`, `web/src/routingLanguage.ts`, `docs/`, `README.md` |
| **C — CLI/TUI/headless** (suggested: Kimi K3 Max) | `cli/src/**`, `cli/**/*.test.ts` | all `server/`, all `web/`, `docs/`, `README.md` |
| **D — Verification + registration + docs** (suggested: Codex GPT 5.6 Sol Max) | `server/src/flowSteward.ts`, `server/src/index.ts`, new server tests named `e2eDelivery*.test.ts` / `flowRevisionStartup*.test.ts`, `docs/**` (new + edits), `README.md` | `server/src/engine.ts`, `templates.ts`, `types.ts`, `durableStore.ts`, both `routingLanguage.ts`, `web/src/**`, `cli/src/**` |

Everyone may **read** everything. `data/` is read-only for all lanes (SQL queries via `sqlite3 -readonly` are fine).

## 4. Status-file protocol

Create `.coordination/status-<a|b|c|d>.md` immediately, with: lane name, model, start time, and your manifest copied in. Update it at each milestone. Finish with a `## DONE` section listing: every file touched, tests added (names + counts), anything deferred, and notes for the integrator. If you must stop early, say why in the file — silence is the one unacceptable outcome.

## 5. Interface contracts (the seams between lanes — build to these, do not coordinate live)

1. **Executor-preference is layered, not coupled.** Lane A makes the *server* prefer write-capable execute-stage sessions when no explicit node is given, and never resolve a continuation onto a read-only deliberation lane. Lanes B and C independently add the same preference as a *client-side default* (prefer session nodeIds matching execute-stage naming, e.g. containing `execute` / `exec-work`; an explicit user selection always wins). Each side works alone; together they are robust.
2. **Blocked-queue truth needs no new fields.** `queue-state` events already carry `admission` and a blocked reason. Lanes B and C fix *rendering* only.
3. **`workItems` decomposition is Lane A internal this round.** Envelope shape: optional `workItems: string[]`, ≤16 items per synthesis, each ≤2,000 chars, appended to the typed work queue under existing loop guards. No client changes required (queue length already renders).
4. **Fresh-mission fallback emits only existing event kinds** (new turn/generation on the same task). No client changes required.
5. **Lane D's E2E suite tests the TARGET contract** (post-Lane-A behavior as specified in §6). Cases that cannot pass until Lane A lands are marked and skipped with reason `pending-lane-a`; the integrator flips them on.

---

## 6. LANE A PROMPT — paste into the server-engine harness session

```text
You are Lane A (server engine) of a four-lane simultaneous implementation round in ~/work_SPaC3/multi-moodle. Three other AI harness sessions are editing OTHER files in this same tree right now. Read PARALLEL_IMPLEMENTATION_PLAN.md §1–§5 first — the ground rules and your exact file manifest are there and they are absolute: edit only your owned files; everything else is read-only; no builds, no git, no server restarts, nothing under data/.

First action: create .coordination/status-a.md per §4 (claim), and check no other status file lists your files.

Context: four independent audits agreed the root defect is that harness loops are invoked as one-shot functions (IMPLEMENTATION_PLAN.md §6c is the authoritative diagnosis — read it). Your job is mission SEMANTICS inside existing structures. Do NOT add a `mission` node type this round.

Tasks, in order:

1. REGRESSION FIRST: in server/src/runOutcome.test.ts, add the missing test for the delivered-precedence rule at engine.ts:1671-1676 (loop-exit exitId "delivered" + mutatingToolCalls > 0 → outcome "delivered", outranking a stale advisory synthesis assessment). Also cover: delivered exit with ZERO mutations does NOT stamp delivered. This rule currently has no test and has never run live — it must be pinned before you change anything around it.

2. THE GOAL LOOP: today the same-session execute continuation fires only on result.status === "limit" (engine.ts:5178-5227, self-described as "the minimal goal-loop pending the mission node primitive"). Widen it: after an execute-stage turn ends "ok", run the host evidence check (deliverableEvidenceFor, engine.ts:1633-1645); when the accepted objective is artifact-shaped and evidence shows zero mutating calls — or the graph's exec examiner returned a not-delivered verdict — CONTINUE THE SAME SESSION (same sessionKey, native resume, exactly like the limit path) with corrective feedback: examiner reason + workspace facts + "the mission is not complete until the artifacts exist; continue and finish." Bound it (default 3 goal continuations, separate from limit continuations; posture-patchable via the existing allowlist mechanism in graphPostures.ts). Never continue read-only stages. Preserve the limit path unchanged. Make session-key stability across these continuations INTENTIONAL and documented — note the accidental key reuse across exec-loop retries (synthetic ids omit iterationId, engine.ts:5051) and resolve it deliberately: continuation-of-goal reuses the key; a fresh retry attempt gets a fresh key.

3. REFEREE VISIBILITY: synthesisPrompt (engine.ts:6522-6554) and examinerPrompt (engine.ts:6295-6325) never include the task or work item — judges evaluate "responsiveness to the selected work item" blind. Inject the current work item and the original run prompt (bounded, reuse existing truncation helpers) into both. Also: goalBoundPrompt currently has exactly one call site (engine.ts:1348, chat continuations only) — apply the active host goal preamble to graph-lane dispatch prompts too (model-map lanes, adaptive stages, execute lanes), keeping the existing "admitted turns are never retroactively changed" rule.

4. QUEUE GROWTH: add optional workItems to the synthesis envelope (allow-list at engine.ts:6628; typed shape per plan §5.3 — ≤16 items, ≤2000 chars each, validated fail-closed) and mirror the type in server/src/types.ts (RoutingAssessmentValue, :1558-1572) AND web/src/routingLanguage.ts (you own the mirror — keep both routingLanguage.ts files in lockstep). Wire the whiffletree (server/src/templates.ts) so accepted-synthesis workItems append to the work queue (existing typed-list machinery; seed at templates.ts:196; loop guards unchanged). The queue must be able to grow while it drains, bounded by the existing iteration/elapsed guards.

5. REPLY ROUTING: fix continuation targeting so "make it so" reaches a worker: (a) resolveAcpContinuationTarget (engine.ts:734-812) and the newest-session default (durableStore.ts:7742-7745 — you own durableStore.ts) must prefer write-capable execute-stage sessions when the client names no node, and must NEVER resolve onto plan/propose/judge/verify lanes (whose policy is hard-forced deny at engine.ts:820,830); an explicit client-chosen node is still honored if it is resumable. (b) In servicePromptQueue (engine.ts:1066-1104), replace all three silent fail-closed exits (session_unavailable / session_not_resumable / context_replay_unsupported) with a fallback: START A FRESH EXECUTION over the same workspace with the operator's queued message as the goal — a new generation on the same task, emitting ordinary events, never silent blockage. Blocked admission that still occurs must always emit its queue-state event with the reason.

6. Fixtures through every branch you touched (house rule §1.6): goal-continuation fires on ok-but-no-artifacts; does not fire on delivered; exhausts to needs_operator with the attempt trail; fresh-mission fallback produces a real turn; executor-preference picks the execute seat over a newer judge session; blocking-decision precedence (engine.ts:1652-1688) is unchanged. Keep server tests ≥360 green plus yours. Run only `cd server && npm test` (plus web's suite once at the end because you touched the web mirror: `cd web && npm test`).

Definition of done: all tasks with tests green, status-a.md DONE section filled in with files touched, test names, and notes for the integrator. If a needed change falls outside your manifest (e.g. server/src/index.ts), write the exact required snippet into status-a.md instead of editing the file.
```

## 7. LANE B PROMPT — paste into the web harness session

```text
You are Lane B (web surface) of a four-lane simultaneous implementation round in ~/work_SPaC3/multi-moodle. Three other AI harness sessions are editing OTHER files in this tree right now. Read PARALLEL_IMPLEMENTATION_PLAN.md §1–§5 first; your manifest: web/src/** and web/test/** EXCEPT web/src/routingLanguage.ts (owned by Lane A — never touch it). No server/, no cli/, no docs/, no builds, no git, no server restarts, nothing under data/.

First action: create .coordination/status-b.md per §4 (claim), and check no other status file lists your files.

Context: the audits found the web chat is close in chrome but betrays the user on follow-ups and evidence density. IMPLEMENTATION_PLAN.md §6b-3 (W5.6) has the binding acceptance criteria for the rail work.

Tasks, in order:

1. QUEUE TRUTH: web/src/runView.ts:1162-1172 titles queue-state cards on `mode`, so a BLOCKED queue renders as "Queue admissions resumed". Key the card on `admission` (blocked → prominent, reason shown; paused/resumed as today). The composer amber chip (ComposerChrome.tsx:44) is already correct — the transcript must stop contradicting it.

2. YOUR MESSAGES ARE MESSAGES: queued follow-ups render as "Queued follow-up #N" with the prompt text omitted (runView.ts:1146-1161), and dispatched follow-ups render as an info notice (runView.ts:435-448) containing the host-rewritten prompt including the goal preamble. Make every operator follow-up render as a user-role bubble with the operator's own text (label queued state until admitted); strip or collapse the [Admission-bound host goal …] preamble into a small disclosure, never dumped inline.

3. VERBOSITY LEVELS: add a persisted three-way transcript filter — Narrate (milestones, stage/role changes, outcomes, approvals, operator decisions only), Work (default: + tool cards and text), Debug (everything, current behavior). Pure client-side filtering in runView/Timeline; persist per operator (localStorage is fine); selector lives in the transcript header, not the composer.

4. REPLY TARGETING (client default): RunConsole.tsx:2572 defaults continuation to the NEWEST session (usually a read-only judge). Change the default preference order to: active turn if any → newest session whose nodeId indicates an execute-stage lane (e.g. contains "execute" or "exec-work") → newest session. An explicit selection in the node <select> (RunConsole.tsx:4043-4054) always wins; also humanize that select's labels (stage-role words, not raw node ids, keeping ids in the option title/tooltip).

5. STEER TOGGLE TRAP: the steer/queue toggle renders whenever steerTargets is non-empty (RunConsole.tsx:3917-3922) even when every target is mode "unsupported", which wedges the composer ("Steer target unavailable · nothing queues", :4069). Only offer Steer when a supported target exists; otherwise render queue-only with a quiet hint.

6. W5.6 ROLLOUT: apply the EvidenceDisclosure pattern (ComposerChrome.tsx:121-129, already proven in McpWorkbench.tsx:429) across the remaining right-rail panels (Context / Instructions / Skills / Plugins / Agents / Run) and convert in-transcript evidence cards (instruction-delivery, catalog/extension/mcp events) to collapsed one-liners with disclosure. Binding acceptance (IMPLEMENTATION_PLAN.md:96-99): every panel leads with actions + a one-line human state summary; no hex digest or UUID above the fold in any default state; empty states are one line; evidence always available one disclosure down, never ambient.

7. Optional stretch if all above is green: Esc interrupts the active turn when no menu/modal/search is open (existing Escape handlers at RunConsole.tsx:1277-1281, :3551, :3642 keep precedence).

Add web/test coverage for every change (queue-state rendering, follow-up bubbles, verbosity filtering, steer gating, disclosure defaults). Keep `cd web && npm test` at ≥203 plus yours. Definition of done: status-b.md DONE section with files touched, test names, notes for the integrator.
```

## 8. LANE C PROMPT — paste into the CLI harness session

```text
You are Lane C (CLI/TUI/headless) of a four-lane simultaneous implementation round in ~/work_SPaC3/multi-moodle. Three other AI harness sessions are editing OTHER files in this tree right now. Read PARALLEL_IMPLEMENTATION_PLAN.md §1–§5 first; your manifest: cli/src/** and cli tests, nothing else. No server/, no web/, no docs/, no builds, no git, no server restarts, nothing under data/.

First action: create .coordination/status-c.md per §4 (claim), and check no other status file lists your files.

Context: the audits scored the terminal surfaces well behind the web on the "feels like a harness" bar. README.md documents the CLI contracts you must preserve: stdout purity in headless mode, the stable exit-code table, and the durable command-ID semantics.

Tasks, in order:

1. QUEUE TRUTH (TUI): cli/src/tui/eventView.ts:378-391 renders a blocked queue-state in success green with the reason buried. Render admission: blocked prominently (attention color) with the reason inline; paused/resumed as today. Mirror of the web fix, same event fields.

2. APPROVALS WITHOUT UUIDS: today the TUI prints `/approve <request-id> <option-id>` and requires typing both (eventView.ts:879-900; handler cli/src/tui/App.tsx:3829-3866). Add a numbered quick-select: when approvals are pending, keys 1..9 (with a visible legend) resolve the oldest pending request's options; keep /approve for scripts and multiple simultaneous requests. No UUID typing on the happy path.

3. FIRST-PROMPT PARITY: the TUI requires /model or /graph before the first prompt (App.tsx:1629-1635) while the web starts on the default adaptive-whiffletree flow. Make a plain first prompt with a selected project start on the same default flow the web uses, with a one-line status note of what was chosen; explicit /model and /graph still override.

4. REPLY TARGETING (client default): newestUsableSession (cli/src/tui/state.ts:47-54, used at App.tsx:1830 in continueSelectedTask) targets the newest session — on the flagship flow that is usually a read-only judge lane. Prefer, in order: active turn's node → newest session whose nodeId indicates an execute-stage lane (contains "execute"/"exec-work") → newest usable. An explicit --node / selected node always wins.

5. HEADLESS APPROVAL DEAD-END: headless detects a pending approval, prints that the task remains pending, and closes the stream (cli/src/headless.ts:1095-1108, :1293-1300). Keep exit code 4 and stdout purity, but print to stderr ONE actionable line containing the exact resume command (spaghedag --resume RUN_ID plus the /approve or web URL guidance) before exiting, and with --approval ask document/verify that behavior in --json mode emits the approval-pending envelope before close.

6. LANE ATTRIBUTION (headless): all lanes' text deltas interleave on stdout with attribution only in stderr banners (headless.ts:1266-1276). Add an explicit opt-in flag --lane-tags that prefixes each stdout text chunk with a compact [nodeId] tag at lane switches; default behavior byte-identical to today (stdout purity contract).

Add cli tests for every change (event rendering, quick-select routing, default-flow start, targeting order, headless exit paths). Keep `cd cli && npm test` at ≥190 plus yours. Definition of done: status-c.md DONE section with files touched, test names, notes for the integrator.
```

## 9. LANE D PROMPT — paste into the verification harness session

```text
You are Lane D (verification, deploy-truth, docs) of a four-lane simultaneous implementation round in ~/work_SPaC3/multi-moodle. Three other AI harness sessions are editing OTHER files in this tree right now. Read PARALLEL_IMPLEMENTATION_PLAN.md §1–§5 first; your manifest: server/src/flowSteward.ts, server/src/index.ts, NEW server test files named e2eDelivery*.test.ts and flowRevisionStartup*.test.ts, docs/**, README.md. You must NOT touch engine.ts, templates.ts, types.ts, durableStore.ts, either routingLanguage.ts, web/src, or cli/src — Lane A owns the engine and is changing it while you work.

First action: create .coordination/status-d.md per §4 (claim), and check no other status file lists your files.

Tasks, in order:

1. E2E DELIVERY SUITE (new files only): the server has 360 fixture tests and zero end-to-end outcome tests. Using the existing fake/scripted ACP adapter machinery from server/src/acp tests and the DurableStore-on-tmp house pattern (see server/src/runOutcome.test.ts for conventions), build e2eDelivery.test.ts driving a minimal whiffletree-shaped graph through the real engine to terminal outcomes: (a) artifact objective, execute lane mutates → run stamps delivered; (b) zero mutations, eloquent prose → advisory override holds; (c) synthesis emits a blocking operator decision → needs_operator; (d) a queued follow-up on a terminal run produces a turn (never a silent blocked queue), and any blocked admission emits its queue-state reason event. IMPORTANT: cases (a) and (d) test the TARGET contract that Lane A is implementing concurrently (plan §6 tasks 2 and 5). Write them against the contract, mark them skipped with reason "pending-lane-a", and list them in your status file — the integrator flips them on. Cases (b) and (c) must pass against current code.

2. BUILTIN REVISION REGISTRATION: code-deployed changes to builtin flows never create flow_revisions rows (the table has 0 rows), so staleness and delivered-rate math silently counts evidence from obsolete flow versions as current (IMPLEMENTATION_PLAN.md §6c item 9). At server startup, compare each builtin TEMPLATE's structural digest against its last registered revision and append a revision row {authoredBy: {kind: "deploy"}, reason: "builtin updated in release"} when they differ. Implement in flowSteward.ts (reuse saveGraphRevision/appendFlowRevision conventions, :134-181) with the single wiring call in server/src/index.ts startup. Import TEMPLATES read-only — do not edit templates.ts. Test: flowRevisionStartup.test.ts (first boot registers; unchanged second boot registers nothing; a digest change registers exactly one row).

3. THE BENCHMARK RECORD: the 2026-08-22 solar-system benchmark (8+ runs against ~/work_SPaC3/AdamOnline, run IDs 6d93c182, 78bd8e5a, 896714c0, 9f10bfa3, cdc9d33d, 6e990815, 51829e2d, e33f3ce4, b3fb1a69) is entirely undocumented. Write docs/BENCHMARK_SOLAR_SYSTEM.md from read-only evidence (sqlite3 -readonly data/spaghedag.sqlite, data/runs/*.json, the AdamOnline workspace): per-run outcome/evidence table, what b3fb1a69 actually produced versus what it was stamped, the lessons already extracted (outcome precedence, examiner-passed-non-booting-app, blocked continuation), in the same honesty style as docs/DOGFOOD_EVALUATION.md — unknowns recorded as unknown, never zero.

4. THE PILOT PROTOCOL: write docs/PILOT_PROTOCOL.md — the five-task external-project pilot the dogfood stop rule calls for, with a concrete acceptance gate: ≥4/5 tasks reach mechanically verified delivery without the operator saying "continue" after a planning-only stop; no delivered without evidence and no delivered work labeled advisory; ownership/handoffs/verdicts durable in one task; a deliberate mid-task server restart resumes or stops with one precise needs_operator (never duplicate mutation); results compared against the best native-harness baseline on quality, wall time, interventions, and scarce-provider usage; at least one task benefiting from decomposition and one from cross-model review.

5. README TRUTH PASS: update README.md's "What works" / alpha-boundary sections for what landed since 06:23 (harness-parity composer, outcome axis with delivered-precedence, and — at integration time — this round's goal loop and reply routing; keep claims conservative until the integration gate is green).

Run only `cd server && npm test` during development. Definition of done: status-d.md DONE with files touched, test names, the list of pending-lane-a cases, and notes for integration — you are the integrator in phase 2 and will receive a separate prompt.
```

## 10. INTEGRATION PROMPT — paste into the Lane D session only after all four status files say DONE

```text
Integration phase. All four lanes report DONE in .coordination/status-*.md. Manifests are lifted for you alone; every other session has stopped. 

1. Read all four status files. 2. Flip on your pending-lane-a E2E cases and run the full gate: cd server && npm test; cd web && npm test; cd cli && npm test; then npm run build in all three workspaces. 3. Fix integration-level breakage yourself where the intent of both lanes is clear (keep each lane's tests as the contract; note every cross-lane fix); anything ambiguous becomes a precise question in the report, not a guess. 4. Wire any snippets lanes left in their status files for files they could not touch. 5. Verify the ownership matrix was respected (git status / git diff per path if a baseline commit exists) and report any excursions. 6. Write .coordination/INTEGRATION_REPORT.md: gate numbers per workspace, builds, cross-lane fixes made, excursions found, and the ready/not-ready verdict for the live acceptance run (a real task through the whiffletree expected to stamp delivered, with one mid-run "continue").
```

## 11. Global acceptance gate (operator judgment after integration)

1. Full suites green (server ≥360+new, web ≥203+new, cli ≥190+new) and all three production builds pass.
2. The E2E delivery suite passes including the formerly-pending cases.
3. Live run: a real artifact task reaches `delivered` with the badge, goal evidence, examiner verdict, and workspace diff agreeing — the first honest `delivered` in the ledger.
4. Live reply: "continue" / a queued follow-up mid-run and post-run reaches a write-capable seat and produces a visible turn; a blocked queue renders blocked everywhere it renders at all.
5. No file outside any lane's manifest changed (per-path git diff against the baseline).

## 12. Risks and mitigations

| Risk | Mitigation |
|---|---|
| A lane edits outside its manifest | Baseline git commit before launch; per-path diff review; manifests embedded verbatim in every prompt; status-file claims |
| routingLanguage server/web mirrors drift | Single owner (Lane A) for both copies |
| Lane D's contract tests vs Lane A's in-flight behavior | Contract-first cases explicitly skipped `pending-lane-a`; flipped only at integration |
| Concurrent test runs interfere | Workspace-scoped runs only; house pattern uses per-test tmp DurableStores; no builds until integration |
| The live SpagheDAG server / SQLite WAL | No lane starts, stops, or restarts anything; `data/` read-only everywhere |
| Stale batch-3 instructions to GLM | This plan explicitly supersedes the unfinished W6 scope of `IMPLEMENTATION_PLAN.md`; say so when launching the GLM session |
| Line-number drift between plan and edited files | All prompts anchor by symbol name + line; lanes re-locate by symbol |
