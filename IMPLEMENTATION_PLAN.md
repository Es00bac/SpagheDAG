# Implementation plan: tool-aware competence memory, freshness, and intelligent MCP

Self-contained spec. No outside context needed. Written 2026-08-22. Supersedes the previous (completed) plan in this file.

## 0. Repo orientation

- Monorepo: `server/` (Fastify + SQLite), `web/` (Vite + React), `cli/`. Tests per workspace: `npm test` (node:test via tsx). Builds: `npm run build`.
- Baseline gate (must stay green plus new tests): server ≥340 pass / 1 skip, web ≥183, cli ≥190.
- House patterns: durable store tests via `new DurableStore(tmp)` + `installDurableStoreForTests` (see `server/src/runOutcome.test.ts`); learning fixtures in `server/src/learning.ts` tests; validation style per `server/src/routingLanguage.ts`.

## 1. Why (product context)

The product vision: models work as a structured team whose strengths and weaknesses are *known, current, and tool-specific*. Three gaps verified against the code:

1. **No tool dimension in competence memory.** `model_observations` carry taskKind/taskCategory/projectArea/stage but nothing about which MCP servers the lane worked with. "Model X is good with Blender MCP" is currently unlearnable.
2. **No freshness.** `modelCompetence` tracks `lastSeenAt` (learning.ts:555,639) but applies **no recency decay** — a 60-day-old success counts like yesterday's. `comparisonRecommendation` (learning.ts ~713) triggers on value/cooldown but never on staleness, so a leader is never re-challenged just because its evidence is old. Models change in small increments constantly; the ledger must age.
3. **MCP setup friction + capability blindness.** Harness-level ambient MCP configs don't follow into SpagheDAG (by design — the task-frozen catalog is the truth), but there's no import path, so catalogs end up silently empty (both solar-system runs froze `entries: []`). And ranking doesn't know that some adapters (Kimi today) cannot carry client MCP at all.

Existing machinery to reuse (do NOT reinvent): per-node MCP narrowing `node.config.mcpServers {mode, serverIds}` (types.ts ~1733) and `selectedMcpForNode(node, mcp)` (agentProfiles.ts:379); the frozen task MCP catalog on the run record; `recordModelObservation` / `modelCompetence` / `comparisonRecommendation` in learning.ts; model-fit node config validation in routingLanguage.ts (`case "model-fit"`, allowlist scope/stage/taskKind/taskCategory/projectArea/allowedProviders/allowedModels); memory-recall → `comparisonRecommended` dataEdge into model-experiment nodes (templates.ts).

## 2. Global constraints

1. All new fields optional; old observations/records load unchanged. No SQL schema migration — extend `record_json`.
2. Decay affects *ranking weight only*; the durable ledger is never rewritten. Evidence stays immutable.
3. Ambient-config import is an **explicit operator action** with a review step — never silent auto-registration. Credentials only as env references (existing registry convention); never copy secret values into the registry.
4. No new npm dependencies. No changes to `docs/`, `README.md`, `data/`.
5. Fail-closed posture everywhere: absent tool evidence → uninformed prior (honest), never a guessed ranking.

## 3. Workstream 1 — Tool-dimension competence memory

1. **Record** (`server/src/learning.ts` `recordModelObservation` ~408, and its engine call sites at engine.ts ~1664/4897/6762): add optional `mcpServerIds?: string[]` to the stored observation. At each call site, compute the lane's effective server set from the frozen task catalog + node narrowing (reuse `selectedMcpForNode`; move/export it from agentProfiles.ts to a shared location if needed). Empty set → omit the field.
2. **Recall** (`modelCompetence` ~462): accept optional `options.mcpServerId`. When set, observations carrying that server id in `mcpServerIds` count as exact-dimension evidence (mirror how `projectArea` exactness works, including its contribution to `exactSamples`); observations without it remain general evidence at reduced relevance. When NO observation carries the server id, the result must surface as uninformed prior (existing successLow/confidence machinery does this — verify with a test, don't fake precision).
3. **Rank** (`routingLanguage.ts` model-fit validation + the model-fit execution in engine.ts): `modelFit` config gains optional `mcpServerId?: string` (validate: non-empty string ≤128 bytes; at task admission also verify it names a server in the frozen catalog — reject otherwise). The fit node passes it through to competence ranking. A flow can then declare an exec-fit like `{ scope: "both", stage: "execute", mcpServerId: "blender" }` — the Blender-specialist selector.
4. **Capability gate**: when `mcpServerId` is set on a fit node, exclude candidates whose adapter cannot carry client MCP (today: Kimi — derive from the adapter profile/capability that already drives the "rejects client-supplied MCP" behavior in `server/src/acp/`; find the authoritative flag rather than hardcoding the provider name, and record the exclusion reason in the fit snapshot's alternatives list like existing disqualification reasons).

## 4. Workstream 2 — Freshness

1. **Recency decay** (`modelCompetence`): weight each observation's mechanical contribution by `Math.pow(0.5, ageDays / COMPETENCE_HALF_LIFE_DAYS)` with `COMPETENCE_HALF_LIFE_DAYS = 21` as an exported constant. Age from `observation.createdAt` against an `at` timestamp passed by callers (default Date.now() at the call boundary — keep the pure function deterministic for tests by accepting `at`). Decay applies to success/failure weights, not to sample *presence* counts used for "have we ever seen this" displays.
2. **Staleness-triggered second opinions** (`comparisonRecommendation`): add a trigger — if the top candidate's newest relevant observation is older than `STALE_LEADER_DAYS = 14` AND at least one challenger's competence is within `0.12` of the leader, recommend comparison with reason "leader evidence is N days old; a close challenger deserves a fresh comparison". Existing `cooldownHours` still bounds frequency; do not bypass it. This is the "occasionally test another model if it gets close" behavior — the flow wiring (memory-recall → model-experiment) already consumes the recommendation, so no template changes are needed.
3. **Visibility** (`web/src/components/KnowledgeBase.tsx` or wherever model-fit competence renders): show evidence age ("last seen 16d ago") and a stale marker past `STALE_LEADER_DAYS`. Keep it one line; no redesign.

## 5. Workstream 3 — Intelligent MCP setup

1. **Ambient import (server)**: new read-only discovery endpoint `GET /api/mcp/ambient-candidates`. It parses, best-effort and fail-soft per file, the local harness configs for MCP server definitions: Claude (`~/.claude.json` and `.mcp.json` in trusted project roots), Codex (`~/.codex/config.toml`), and any other formats found in the adapters' documented config paths (check `server/src/acp/profiles.ts` for per-harness config knowledge before guessing paths). Response: normalized candidates `{name, transport, command/url, argsPreview, sourcePath, alreadyRegistered: boolean}` — with any env values that look secret-shaped replaced by `<env>` placeholders (reuse `configSecretValues`/`redactSecrets` from `server/src/secretRedaction.ts` plus a conservative key-name heuristic for this read path only). Never return raw secret values.
2. **Import UI** (`web/src/components/McpWorkbench.tsx`): a "Found in your harness configs" section listing candidates with a one-click "Register" per row that drives the EXISTING registry command flow (search the workbench for the current create-server command usage). Secrets must be entered as env references by the operator, exactly like manual registration — the import prefills everything else.
3. **Composer nudge**: when a task starts with an empty selected-MCP set AND ambient candidates exist, show a one-line dismissible hint in the composer MCP row ("3 servers found in your harness configs — review in MCP workbench"). No auto-selection.
4. **AMENDMENT (post-W3 dogfood) — inherit policy.** The nudge undershoots the daily-driver bar: the same prompt in a standalone harness "just works" because its ambient config already has the server. Close the regression without giving up evidence:
   - Per-project setting `mcpInheritance: "off" | "inherit"` (default off; edited in the MCP workbench and surfaced in the project picker). Under `inherit`, ambient candidates discovered for that project's harnesses are auto-registered through the EXISTING registry command path with provenance (`source: { kind: "harness-config", path }`) and auto-selected on new tasks for that project. Every registration and selection is a recorded command — automatically present *with a paper trail*, never silently ambient.
   - Secrets: identical rules to manual registration — env references only; if an ambient definition embeds a literal secret value, register with a placeholder env reference and surface a per-server "needs credential" marker instead of importing the value.
   - Upgrade the nudge's action: primary button registers AND selects for the current draft task inline ("Add for this task"); the workbench link stays as the secondary action. Re-discovery honors dismissals.
   - Tests: inherit-mode auto-registration records provenance; literal-secret ambient definitions never import values; nudge inline action produces the same registry commands as manual flow.
5. **AMENDMENT 2 — toolchain bootstrap pickup.** Standalone harnesses install missing tools AND their MCP servers mid-task (observed: Blender downloaded, installed, MCP registered, per-project, all agent-driven). In SpagheDAG the equivalent loop is cross-task: an execute lane bootstraps the tool and writes `.mcp.json` into the trusted project root (ambient discovery already scans these); the NEXT task carries the server in its frozen catalog. Close the seam:
   - At terminal settlement, if the run's workspace gained or modified `.mcp.json` in the task cwd (compare mtime/content against task start), surface a task-level notice ("this run added MCP server definitions — register for this project?") wired to the same register-and-select action as the nudge. Under the inherit policy, register automatically with provenance `{ kind: "task-bootstrap", taskId }`.
   - Never mutate the running task's frozen catalog — the bootstrap pays off from the next task, which is the recorded, evidence-clean version of what standalone harnesses do ad hoc.
6. **AMENDMENT 3 — composer digest-binding UX (observed blocking a live benchmark).** After a server restart advanced catalog revisions, a draft whose MCP mode was "All enabled" over an EMPTY registry demanded digest re-binding and disabled Start with only a quiet banner; the operator had to discover "None" bypasses it. Fixes: (a) an empty effective selection must auto-bind — never block on drift between two versions of an empty set; (b) when re-binding IS required, the disabled Start button itself must state the reason and offer the one-click rebind ("Catalogs changed — bind and start"); (c) same treatment for the Skills selection binding. Tests: empty-catalog drafts submit across revision bumps without interaction; non-empty stale drafts show the reason on the Start control and bind-and-start works in one action.

## 6. Workstream 4 — Evidence-driven flow tuning (refresh flows from real run data)

The operating loop the product wants: projects run through flows → the ledger accumulates outcomes, competence, cost → the system reviews that data and proposes flow revisions → revisions are applied as recorded graph updates. Model *selection* already adapts per task via fit; this workstream makes the flow's own knobs adapt on evidence. V1 principle: **the system proposes, a recorded action applies** — flows are the audited contract, so they never mutate silently; an automation may generate proposals on cadence, and applying stays a one-click recorded step.

1. **Tuning report (server)**: new module `server/src/flowTuning.ts` with `buildFlowTuningReport({ graphId, projectKey, at })`. From `model_observations` + run records for that (project, flow): per-stage metrics — advisory/delivered ratio, judge pass rates vs thresholds, propose-lane disagreement rate (from synthesis contributions), comparison outcomes, per-provider deltas incl. tool-specific (W1) evidence and freshness (W2 decay). Output: `{ metrics, proposals: Array<{ id, rationale, evidence: string[], patch: { nodeId, config } }> }` where every `patch` obeys the SAME allowlist as `GraphPosture` patches (`server/src/graphPostures.ts` `POSTURE_PATCH_KEYS`) — tuning can adjust candidates, thresholds, budgets, effort, experiment sensitivity, and (from W1) a fit node's `mcpServerId`, but can never rewire structure, providers, or permissions. Each proposal cites the metric values that justify it (evidence strings with numbers, e.g. "12 of 14 synthesis rounds passed on first judge at 0.76; raising to 0.80 rejected 0 retroactively").
2. **Endpoint**: `GET /api/graphs/:id/tuning?projectKey=...` returns the report (404 unknown graph; empty proposals when evidence is below floors — minimum 6 relevant runs per proposal dimension; state floors in the response so "no proposals" is explainable, never silent).
3. **Apply flow**: applying a proposal uses the EXISTING graph save path (POST /api/graphs) from the client with the patch merged via the same nested-merge semantics as `applyGraphPosture` — a new recorded revision of the operator's graph (builtins: apply creates/updates the operator's custom copy, mirroring how preset customization already works in GraphEditor `loadGraph`). No new mutation machinery.
4. **Review UI** (`web/src/components/GraphEditor.tsx` + mission view): a "Tuning" panel available when a preset/custom flow with run history is loaded — lists proposals with rationale + evidence, and a **side-by-side of current vs proposed values per card** (mission-view stage cards annotated with "candidates 3 → 2", "threshold 0.76 → 0.80") — this is the flow-comparison review, scoped to bounded knob diffs. Buttons: Apply (saves revision), Dismiss (recorded in report state so the same proposal doesn't nag — persist dismissals keyed by proposal id + evidence digest in the existing knowledge/notes store or a small durable table).
5. **Per-project tuning configuration** (stored with the project record or a small durable table, edited from the Tuning panel):
   ```ts
   {
     mode: "manual" | "scheduled" | "disabled";   // disabled = never generate for this project
     cadenceHours?: number;                        // scheduled mode, via the existing automation scheduler (deny-only/effect-free)
     reviewerModel?: { provider: ProviderId; model: string; effort?: string };  // optional LLM review pass
     backupReviewerModel?: { provider: ProviderId; model: string };             // used when the primary is unavailable or errors
     evidenceFloorRuns?: number;                   // override the default minimum-6-runs proposal floor
   }
   ```
   The reviewer pass, when configured, runs the statistical report through the chosen model (deny permissions, bounded prompt, recorded like other judge calls) and attaches a per-proposal annotation: agree / disagree-with-reason / flag-for-operator. Statistical proposals render regardless — the reviewer annotates, never gates. Backup reviewer engages only on primary failure, recorded as such.
6. **Cadence**: scheduled mode regenerates the report via the existing automation scheduler and surfaces new-proposal notifications in the automation inbox. No unattended apply, ever.
7. **Nice-to-haves** (build if cheap after the core, skip if not): proposals expressed as a suggested posture ("this project runs best on `swift`") when patch sets match an existing posture; a per-flow tuning history line ("threshold raised 2026-08-22, advisory rate 31%→9%") derived from graph revisions + subsequent outcomes; report export as Markdown into the knowledge base.

## 6b. Workstream 5 — Interactive mission cards (V2 of the Cards view)

The shipped Cards view is a static projection — correct but inert. Bring it to the Flow standard:

1. **Per-card expansion**: clicking a stage card expands it in place to show its member nodes as real rows (icons, node types, key config values — candidates, thresholds, stage); a "Show in wiring" action per card switches to the wiring view with that stage's nodes selected and fitted (`GraphEditor` already tracks selection; reuse `selectLiveNode`/selection APIs).
2. **Live status in cards**: in Live task mode, render the mission rail (not just the wiring canvas) with per-card runtime state from `runtimeProjection`: active card pulses its family accent; lane retries/errors render as Sloom-style banners inside the card (amber retry, red error, emerald progress); the loop footer shows actual iteration ("iteration 2 · 3 items left") from loop events rather than static budget.
3. **Tuning annotations on cards** (ties to W4): when the Tuning panel has proposals, affected cards show the knob diff chips ("candidates 3 → 2") with apply/dismiss inline.
4. **Interaction parity**: keyboard navigation across cards, and posture selection reflected in card badges (selected posture's patched values shown, not the base values).
Tests: expansion renders member rows and config values; live projection maps to card states; tuning chips render diffs; posture-adjusted values displayed.

## 6b-2. Workstream 5.5 — Harness-parity composer (the four applications shipped the SAME composer; converge on it)

All four managed harnesses present one identical pattern: **a single bordered input box**; bottom-left `+` (attach/context) and a colored permission chip; bottom-right the model/effort selectors and a send arrow; at most a thin chip row ABOVE the box (progress, active tool). SpagheDAG must present exactly this, with its own semantics substituted: bottom-right = `[Flow ▾][Posture ▾]` (never models), bottom-left = `+` and the permission chip (Full access in warning orange, matching harness convention). Interim disclosure rows for "Turn controls" and "Task setup" (shipped 2026-08-22) get replaced by: a thin status chip row above the box (`● running · wave 2 · glm building · 0 queued`, pause/interrupt as small icons, expandable), steer-vs-queue as a small toggle rendered ONLY when a live steer target exists (never giant disabled radio cards), and everything else behind the `+` menu or the workbench rails. Acceptance: with a task running, the composer region including chips is under ~200px tall; every control in the four screenshots' pattern has a one-to-one SpagheDAG equivalent in the same position.

## 6b-3. Workstream 5.6 — Right-rail redesign: user tools first, evidence on demand

Operator verdict on the right-side tool panels (Context / Instructions / Skills / MCP / Plugins / Agents / etc.): they read as developer tools hidden in a browser's dev console — intimidating, and they waste space badly. Root cause: these surfaces were built as audit proofs (digests, frozen hashes, protocol fields) and promoted to primary UI. The redesign rule set:
1. **Every panel leads with what the user can DO, in human words** — the top of each panel is actions and a one-line state summary ("4 skills staged · 2 available", "MCP: none for this task · 2 discovered"), never protocol metadata.
2. **Evidence is one disclosure down, always available, never ambient.** Digests, hashes, revision ids, protocol/version fields render only inside an expandable "Evidence" section per panel — the audit trail keeps its integrity and loses its squatting rights.
3. **Space discipline (the acceptance criteria):** no visible hex digest or UUID above the fold in any panel's default state; no panel section whose default height exceeds the information it displays (no quarter-screen boxes holding two lines); summary rows are single-line; empty states are one line, not an explanatory card. Reference tone: Sloom Studio's Source Bin / Bookmarks panels — labeled, purposeful, friendly.
4. Apply the same treatment to in-transcript evidence cards (instruction-delivery, catalog-delivery events): collapsed one-liners with disclosure, not full-width recitals.

## 6c. Workstream 6 — The mission node (THE fundamental fix — read this diagnosis first)

**Root cause, proven across four benchmark runs (6d93c182, 78bd8e5a, cdc9d33d, 6e990815): the whiffletree calls harness loops as if they were functions.** Every lane invocation — propose or execute — is ONE prompt→response against a FRESH harness session. Standalone harnesses deliver the same task because their loop keeps turning: the operator's presence produces turn after turn against one session until done. Here, a model handed a large creative mission in turn one of a brand-new session rationally orients — reads, researches, plans — and ends its turn (observed identically in every round: ~15 tool calls of research, zero writes, wrap-up prose, even under Full access with explicit artifact orders in AGENTS.md). The outcome axis then honestly says `advisory` — truth-telling works — but NOTHING ever tells the SAME session "the files do not exist yet; continue until they do." The engine owns every needed piece (agent session continuity, startAcpContinuation, bounded loops, examiner verdicts) — they are simply never composed into *driving one lane's session to its goal*. Operator "continue"/"make it so" on the finished task also did nothing, because continuation resumes a lane for one more single turn instead of re-entering a goal loop. The system talks AT loops, once each. It must talk WITH one loop until the goal closes.

**Therefore the mission node's execute phase is NOT one lane turn. It is a bounded goal loop over ONE persistent lane session:**
1. Turn 1: implementation-framed prompt (you are the implementation agent; workspace X; this mission ends only when the artifacts exist; report paths).
2. After each turn: host evidence check (mutating calls / workspace diff) + examiner verdict on the turn's output.
3. Not delivered → CONTINUE THE SAME SESSION (same sessionKey, native session resume — the machinery profile lanes already use) with the verdict as feedback: "No artifacts yet. Examiner: <reason>. Workspace state: <facts>. Continue and finish."
4. Repeat until delivered, or maxAttempts (default 3, posture-patchable) exhausts → needs_operator with the full attempt trail.
5. Operator continuation on a mission-bearing task re-enters THIS loop with the operator's message as additional feedback — that is what "make it so" must mean. Observed failure (round 7 post-run): a queued operator reply targeted the NEWEST session — a read-only spark deliberation lane — then blocked fail-closed on `context_replay_unsupported` after a server restart, silently. Rules: continuation targeting must prefer executor-role seats and never read-only deliberation lanes; when no session is resumable, fall back to STARTING A FRESH MISSION over the same workspace with the operator message as the goal (never silent blockage); blocked queue admission must always render as a visible banner regardless of panel fold state (interim toggle-row flag shipped 2026-08-22). **The operator is the final examiner:** a finished task's outcome badge gets a "Dispute" affordance — one action that (a) annotates the run's outcome with the operator's verdict and reason (existing annotate endpoint; operator ruling outranks the examiner in the ledger), and (b) offers to reopen the mission with the disagreement as the goal-loop's new feedback. Disagreement is verification data, not a conversation to have with a single stale lane.
6. **The work queue must populate while it drains** (Sloom list-loop philosophy): when deliberation decomposes the task into subtasks, those become appended work items (typed-list append from the synthesis's structured decomposition — extend the synthesis envelope with an optional `workItems: string[]`), so the outer loop iterates a growing, visible list instead of one monolithic item. Bounded by the existing loop guards.
7. **The memory must learn FORMATIONS, not just soloists.** The ledger's organizational dimension: which model *combinations and role assignments* deliver (planner trio X + executor Y + reviewer Z on task-shape T), recorded per run from the actual lane roster and outcome, recallable by flow-fit and the steward so team composition itself becomes evidence-driven. Execution is never one unreviewed lane: the execute phase runs as a team (waves with independent review between them) — this is now wired in the whiffletree via the adaptive execution node and must be preserved by the mission node.
8. **Quota banks are per inference architecture, not per provider.** Operator-verified: codex-spark draws from a separate usage bank than the gpt-5.6 family (different inference architecture). Provider-level cooldowns therefore over-bench: a spark rate limit must not exclude mainline Codex models from ranking, and vice versa. Fix: provider state gains an optional bank key (default: provider id; model profiles may declare `quotaBank`), cooldowns and scheduler availability keyed by bank. Same pattern generalizes to any provider that ships architecturally distinct model pools.
9. **Builtin flow changes must register revision boundaries.** Confirmed false-belief vector (2026-08-22): the whiffletree's tuning report shows `lastRevisedAt: 0` for the builtin — code-deploy changes to templates never create flow_revisions rows, so staleness math counts failure evidence from OBSOLETE flow versions as current (six pre-fix advisory rounds pollute the rebuilt flow's deliveredRate, and the steward would tune against corpses). Fix: at server startup, if a builtin's structural digest differs from the last registered revision, append a flow_revisions row `{authoredBy: {kind: "deploy"}, reason: "builtin updated in release", graphSha256}` so evidence windows reset honestly. Flow-fit recommendations should likewise prefer post-revision evidence.
10. **Journal hygiene — prose memories must age, conflict, and earn their recall like ledger evidence does.** Three mechanisms: (a) *entry aging*: model-insight and lesson entries carry an evidence date and decay in recall priority on the same half-life philosophy as observations (operator-pinned entries exempt); a stale model-insight surfaces with its age, never as fresh truth. (b) *contradiction surfacing*: a periodic consolidation pass (reuse `consolidateKnowledgeEntry`/`knowledgeSimilarity`) flags entry pairs that conflict and entries whose claims the outcome ledger has since contradicted (e.g., an insight predicting failure for a model that has five delivered runs since the entry date) — flagged, surfaced for operator or steward review, never silently deleted. (c) *recall usefulness feedback*: when an entry was recalled into a run's guidance, record the run's outcome against the entry; entries whose recalls precede delivered outcomes gain recall standing, those preceding failures lose it — bounded, inspectable, and never below operator-pinned floors. Evidence stays immutable; only influence is earned.
11. **Cost-tiered orchestration is an explicit objective, three separate axes: quality, wall-time, tokens.** (a) Model capability profiles gain a `costClass` ("mini" | "standard" | "premium") so selection and the tuning steward can reason about spend, not just the observed time/token proxy; (b) decomposed work items carry a complexity hint so mini-class models get drafted for small pieces (least-cost-qualified already does this for judges — extend the same policy to execution once decomposition lands); (c) the tiered-build pattern becomes a builtin flow: decompose → parallel cheap-model missions in isolated worktrees → premium-model stitch + review; (d) tuning reports surface tokens-per-delivered-item per flow so the steward can propose cost optimizations with evidence, not just quality ones.
Also fold in: execute-stage model-map lanes (interim, until missions replace them) get the same implementation framing and session-continuation retry — currently their prompt framing and one-shot dispatch are the proximate cause of research-shaped turns.

## (superseded original W6 text follows — the node config and ports below remain valid, with execute.maxAttempts semantics as defined above)

Context, stated plainly: the current whiffletree fix (delivery routers + exec-fit/exec-map/exec-judge wired into the graph) works and is evidence-verified, but it is plumbing added to a flow whose problem is plumbing — 44 nodes where five ideas live. The durable fix is a coarse engine primitive, like `adaptive` already is:

1. **New node type `mission`** (server engine + both routing-language mirrors): config
   ```ts
   mission?: {
     deliberate?: { maxCandidates: number; maxParallel: number };   // omit = single lane, no panel
     execute: { mcpServerId?: string; timeoutSec?: number };         // one writing lane, fit-selected (stage "execute")
     verify: { rubric: string; passThreshold: number; modality?: "text" | "image"; check?: { command: string; timeoutSec?: number } };
     // verify.check: a MECHANICAL gate the host runs (exit code 0 = pass)
     // before any model verdict counts — e.g. a headless boot/smoke command.
     // Round 7 evidence: the examiner passed a web app that does not boot
     // (three.js addons need an import map); models judge reports, machines
     // must run the artifact. For web deliverables the designer/steward should
     // emit a check like a headless page-load asserting no console errors.
     // modality "image": the verifier fit REQUIRES image-capable models
     // (capability profiles carry modalities) and the examiner receives the
     // mission's rendered artifacts as evidence, not just the lane's prose —
     // an aesthetic bar ("beautiful") must be judged by something with eyes.
     maxAttempts?: number;                                           // execute→verify retry budget, default 2
   }
   ```
   Ports: control in; data in `subject` (text); control outs `delivered`, `needs-operator`, `failed`; data outs `result` (text), `assessment`.
   Internally the engine reuses the EXACT code paths that exist today — model-fit ranking, model-map propose (read-only), synthesis judge with the v3 blocking-decision rubric, single execute lane, exec verification with the host mutating-call override, observation recording with runOutcome and (W1) mcpServerIds. No new model-calling machinery: the mission node is orchestration of existing stages inside one node's execution, emitting the same evidence events (model-map-started, synthesis-evaluated, etc.) so transcripts and learning stay identical in shape.
2. **Whiffletree V2**: re-express the flagship as seed queue → loop(mission per item) → reflect — roughly 10 nodes total. Ship as a NEW builtin (`adaptive-whiffletree-v2` or bump in place if graph digests allow) with the same postures (patch keys now target mission config: `mission.deliberate.maxCandidates`, `mission.verify.passThreshold` — extend the posture allowlist accordingly). The old exec-branch template remains valid; V2 becomes the default preset once its tests match V1's behavioral coverage (all runOutcome precedence tests re-expressed against a mission-node fixture).
3. **Cards alignment**: a mission node renders as ONE card natively (family from its phase state) — the fold and the primitive finally agree.
Ordering: W1/W2 first (mission consumes tool-aware fit), then W6 may proceed in parallel with W3-5. If splitting across implementer runs, W6 is its own run.

## 6d. Workstream 7 — The engineering org: vocabulary, supervision, observability, and the org view

Operator's governing metaphor, to be taken literally: a chief of staff and a staff — engineers, reviewers, testers — working one collective goal, keeping an eye on one another. Four sub-items:

1. **Vocabulary decree (UI, docs, prompts, events).** The working unit is never "a model" — it is a **harness driving a model** (and a harness may drive its own subagent swarm internally). Seats have role names: Engineer (execute), Reviewer (verify waves), Examiner (delivery gate), Judge/Chief-of-staff (synthesis, steward). UI labels, transcript cards, and monitor copy adopt this language everywhere ("ZCode → glm-5.3, Engineer, wave 2" not "exec-work/execute-1").
2. **Supervision, not termination (the HR loop — mission-node semantics, NOT graph mutation).** When an Engineer lane exceeds its expected duration or stalls (no tool activity / no workspace change over a threshold), the mission spawns a cheap Observer with one question: *is this the right work going slowly, or the wrong worker?* Recorded outcomes: LET-COOK (work is sound; extend budget, note it), SUPPLEMENT (spawn a helper on a carved-out piece), CORRECT (inject specific feedback into the same session), REPLACE (re-seat the Engineer with a workspace-state handoff). Replacement is last resort; the current behavior (silent wait then retry-from-scratch) is the worst of all options and must die. Expected-duration priors come from the ledger (median durations per task shape). This is real-time adaptation done through ROLES within the frozen flow — topology never mutates mid-run (evidence integrity); the mission's internal loop is the adaptive layer.
3. **Observability minimums.** (a) *Elapsed time everywhere*: running tasks show live elapsed in the header and sidebar rows ("running · 14m"); completed tasks show total duration; per-phase durations in the mission cards. (b) *Verbosity levels* for the transcript — Narrate (milestones and role changes only, human-followable), Work (+ tool calls and outputs, default), Debug (everything, current behavior); selector persisted per operator. (c) *Active roster chip row* (part of W5.5's status chips): exactly who is working RIGHT NOW, in decree vocabulary — "2 harnesses active: ZCode→glm-5.3 Engineer (wave 2, 6m) · Codex→spark Engineer (subtask, 2m)" — with concurrent-harness count always visible.
4. **The Org view.** The raw wiring graph is NOT a human interface and never will be; even the stage cards describe a pipeline, not a team. Add a third rendering of the same frozen graph + live projection: an **org chart** — Chief of staff at top, seats below with live occupants and states ("Reviewer: idle · last verdict pass 0.84"), the operator's mental model made literal. Three views total: Org (default for watching), Cards (default for understanding the flow), Wiring (debug only, one click away, never default).

## 7. Explicitly parked (do not build)

- Automatic *unattended* structural flow rewriting (tuning proposals + recorded apply is the V1 contract).
- Any MCP proxying/interception — harnesses keep executing MCP themselves.

## 7. Verification

Server tests:
- Observation stamping: fixture run with node-narrowed MCP → observation `record_json` carries exactly the narrowed ids; no narrowing → field absent.
- `modelCompetence` tool filter: exact tool evidence outranks general; zero tool evidence → uninformed prior (confidence/successLow floors, no fabricated precision).
- Decay: two identical successes, ages 0d and 42d with 21d half-life → weights 1.0 and 0.25 (pass `at` for determinism); presence counts unaffected.
- Staleness trigger: stale leader + close challenger → recommended with staleness reason; fresh leader → not recommended; cooldown still suppresses.
- Capability gate: fit with `mcpServerId` excludes non-MCP-capable adapters with a recorded reason.
- Admission validation: `modelFit.mcpServerId` naming an unknown server rejected.
- Ambient parsing: fixture config files (valid, malformed, secret-bearing) → normalized candidates, secrets placeholder-ed, malformed files skipped without failing the endpoint.

Web tests (markup/helper conventions): import section renders candidates and register action; stale marker renders past threshold; composer hint logic.

Full gate: `npm test` + `npm run build` in all three workspaces.

Manual: register Blender MCP via import; author an exec-fit with `mcpServerId`; run a Blender-flavored task twice and confirm the second run's fit snapshot cites tool-specific evidence; verify a Kimi candidate shows the capability-exclusion reason.

## 8. Acceptance checklist

- [ ] Observations carry lane MCP context; competence filterable by server id; uninformed prior stays honest.
- [ ] Recency decay (21d half-life, exported constant) in ranking weights only; ledger untouched.
- [ ] Staleness-triggered comparison recommendation with recorded reason, still cooldown-bounded.
- [ ] `modelFit.mcpServerId` validated against the frozen catalog; capability gate excludes non-MCP adapters with reasons.
- [ ] Ambient import: read-only discovery, secret-safe, explicit operator registration, composer hint.
- [ ] All parked items untouched; full gate green with new tests for every bullet.
