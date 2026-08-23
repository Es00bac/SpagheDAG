# Flow Evolution: steward, library fit, and flow genesis

Self-contained spec for GPT 5.6 Sol (max). No outside context needed. Written 2026-08-22.

**Coordination note:** a separate implementation batch (GLM, `IMPLEMENTATION_PLAN.md`) is concurrently landing: the mission node (goal-loop execution over one persistent lane session), flow tuning reports (`buildFlowTuningReport`), interactive mission cards, and MCP inheritance. REBASE ON WHATEVER HAS LANDED before starting; this plan **consumes** those pieces where they exist and must not duplicate them. New code goes in NEW modules (`flowSteward.ts`, `flowFit.ts`, `flowLanguageReference.ts`) plus additive durable-store/table changes, minimizing file overlap with that batch (it owns `engine.ts` mission dispatch, `graphPostures.ts`, `McpWorkbench.tsx`).

## 0. Repo orientation

- Monorepo: `server/` (Fastify + SQLite, source of truth), `web/` (Vite + React), `cli/`. Tests: `npm test` per workspace (node:test via tsx). All suites and builds must stay green; baseline at writing: server ≥347 pass/1 skip, web ≥187, cli ≥190.
- Key existing machinery to REUSE, never reinvent:
  - Graphs/flows: typed routing-language documents; validation `validateRoutingGraph` (server + web mirrors of `routingLanguage.ts`); saved via POST `/api/graphs` (CAS revisioned in the durable store); builtins in `templates.ts` are immutable and carry `preset` metadata (`stages`, `stageNodeIds`, `recommendedFor`, `intent`) and `postures` (bounded knob patches, allowlist in `graphPostures.ts`).
  - Memory: `model_observations` (per-lane execution ledger: stage, task category, project area, outcome-stamped `runOutcome`, `mcpServerIds`, 21-day decay in ranking) and `knowledge_entries` (reflection journal) in `learning.ts` / durable store. Run records carry `outcome` (`delivered|advisory|needs_operator`), `deliverableEvidence`, `postureId`, `permissionMode`, `graphId`.
  - Task classification: `task-profile` node / `classifyRunTask` (kind, category, complexity, risk).
  - Scheduling: local automation system (deny-only/effect-free execution, occurrence inbox) — the steward's cadence rides this.
  - Judged evaluation: synthesis-judge / rubric-examiner nodes with fail-closed envelope parsers; blocking-decision semantics (`OperatorDecision.blocking`).

## 1. Product goal (read this as the acceptance bar)

The operator must never need an external coding assistant to keep flows healthy. SpagheDAG itself — using its own lanes (Claude/Codex/GLM/Kimi, fit-selected) — periodically examines each active flow against the evidence that accumulated since that flow's last revision, and tunes, repairs, or redesigns it as a recorded operation. Projects can carry custom flows (a writing project gets a multi-model writing flow), created manually or **prompted into existence**. At task time the composer recommends the best-evidenced flow from the library; when nothing fits, a special flow designs a new flow for the task.

## 2. Global constraints

1. **Flows never mutate silently.** Every change is a recorded revision with provenance (who: operator | steward-run id; why: cited evidence; what: diff). Builtins are immutable — steward/designer output always lands on project/global CUSTOM flows (copy-on-write from builtins, mirroring the existing `· Custom` load path in GraphEditor).
2. **Host-verified admission for machine-authored flows:** any model-produced graph or patch must pass `validateRoutingGraph` with zero errors, respect graph limits, and — for auto-apply — stay within the posture patch-key allowlist. Structural changes (nodes/edges) compile-gate the same way but their auto-apply is policy-gated (below). Machine authorship can NEVER touch `permissionPolicy`, `provider`/`model` pins, or `runtime` fields (same prohibition as postures).
3. **Autonomy is a per-project policy**, not a default: `flowEvolution: "manual" | "tuned" | "autonomous"`.
   - `manual`: steward only proposes; operator applies.
   - `tuned` (default): knob patches (posture allowlist) auto-apply as recorded revisions; structural changes are proposals.
   - `autonomous`: structural changes auto-apply too — to custom flows only, instantly rollback-able via the revision ledger.
4. All new record fields optional; old data loads unchanged. No new npm dependencies. Steward/designer lanes run `permissionPolicy: "deny"` — they author JSON through the flow, not files through tools.
5. Full gate green + new behavioral tests for every mechanism below.

## 3. Workstream A — Flow revision ledger & staleness (the foundation)

1. New durable table `flow_revisions`: `{revisionId, graphId, scope: "global"|"project", projectId?, authoredBy: {kind: "operator"|"steward"|"designer", taskId?}, reason, evidenceDigest, patchSummary, graphSha256, createdAt}`. Every save through POST `/api/graphs` appends one (operator saves get `authoredBy: operator`, reason optional).
2. Staleness computation (in `flowSteward.ts`): `flowEvidenceDelta(graphId, projectKey)` — counts outcome-bearing runs, competence-relevant observations, and journal entries newer than the flow's latest revision; returns `{runsSince, deliveredRate, advisoryRate, needsOperatorRate, observationsSince, lastRevisedAt, evidenceChangedAt}`. This is the user's literal trigger: *evidence changed after the flow last did*.
3. Trigger policy per project config: steward considers a flow due when `runsSince >= dueRuns` (default 5) OR `deliveredRate` dropped ≥0.2 versus the window before the last revision OR `now - lastRevisedAt > maxAgeDays` (default 30) with any new evidence. Also manual: "Tune now" button.

## 4. Workstream B — The Flow Steward (the model operation)

A builtin meta-flow (`flow-steward`, immutable) whose work item is A FLOW, not a coding task. Author it mission-style if the mission node has landed; otherwise the whiffletree deliberate/execute shape with `deny` lanes.

1. **Inputs** (assembled host-side into the work item): the target flow JSON + its posture set; `buildFlowTuningReport` output if that module landed (else compute the A.2 stats inline); the flow's revision history; relevant journal entries (`recallForTask` scoped to the project); the routing-language reference (Workstream E); time-since-revision framing.
2. **Propose lanes (1–3, fit-selected, stage `plan`)**: each returns a structured envelope — fail-closed parsed like existing judges:
   `{"verdict":"healthy|tune|repair|redesign","knobPatches":[{nodeId,config}],"structuralGraph":<full graph JSON or null>,"rationale":"...","evidenceCited":["..."]}`.
3. **Judge**: synthesis-judge compares proposals with a rubric demanding evidence-cited, minimal-intervention changes ("prefer the smallest change the evidence justifies; redesign only when repair cannot").
4. **Host admission (the teeth)**: knobPatches validated against the posture allowlist; structuralGraph compiled through `validateRoutingGraph` + limits; anything failing is rejected with the diagnostic recorded. Verified changes become: auto-applied revision or pending proposal, per the project policy — through the SAME `/api/graphs` save path + `flow_revisions` append, plus a notification in the automation inbox either way.
5. **Cadence**: an automation definition per project (or global) — `flowStewardAutomation` — runs A.3 due-detection and enqueues one steward task per due flow. Also invokable manually per flow ("Tune now" in the flow detail / mission-card Tuning panel).
6. **Outcome accounting**: steward runs are ordinary tasks — outcome axis, observations, ledger — so the system also learns WHICH MODELS are good at flow-tuning (stage `plan`, task category `flow-steward`; seed the category via the work-item text and task-profile).

## 5. Workstream C — Per-project flows

1. Saved graphs gain optional `projectId` (additive; absent = global). POST/GET `/api/graphs` filter accordingly; the composer flow dropdown groups: **This project / Global / Builtin**, project first.
2. `flow-fit` recommendation and the steward both operate per scope: project flows tune against that project's evidence only; global flows against all.
3. Copy-on-write affordance: "Customize for this project" on any builtin/global flow → project copy with provenance.

## 6. Workstream D — Flow library fit (pick the best flow for the task)

1. `flowFit.ts`: `rankFlowsForTask({promptProfile, projectKey})` — score each library flow by decayed, outcome-weighted evidence: delivered-rate on runs whose task category/complexity match the profile (reuse `classifyRunTask` on the draft prompt client-side via a lightweight endpoint `POST /api/flow-fit` that classifies + ranks server-side). Confidence-aware: thin evidence → wide interval → falls back to preset metadata match (`recommendedFor`/`intent` text similarity is out of scope — use intent/category tags only). Return ranked `{graphId, score, evidence: "delivered 8/9 writing tasks here", confidence}`.
2. Composer surfacing: when the operator hasn't manually picked a flow for the draft, show "Recommended: <flow> — <evidence>" above the flow select with one-click accept; never auto-switch a manual choice.
3. Low-confidence path: when no flow clears a floor (`score < 0.4` or zero evidence and no metadata match), the recommendation slot offers **"Design a flow for this task"** → Workstream F.

## 7. Workstream E — Routing-language reference (make flows promptable)

Machine authorship needs a canonical, prompt-sized description of the language. New `flowLanguageReference.ts`: `describeRoutingLanguage()` generates (from the actual port catalog `getRoutingPorts`, node config validators, and limits — never hand-maintained) a bounded markdown reference: every node type, its ports/types, config schema with bounds, edge rules (single-writer inputs, control multi-in), loop regions, posture patch allowlist. Snapshot-test it so it can't drift from the validators (test regenerates and compares structure, not exact prose). This document is injected into steward/designer lane prompts and doubles as operator docs.

## 8. Workstream F — Flow genesis (a flow that designs flows)

Builtin meta-flow `flow-designer` (immutable):
1. Input: task description + project context + the E reference + 2–3 exemplar flows (the best-fit near-misses from D, as JSON) + available providers/capabilities (MCP-capable adapters, etc.).
2. Propose lanes (2–3, fit stage `plan`) each author a complete graph JSON with preset metadata (`stages`, `stageNodeIds` for the card view) and 2–4 postures.
3. Judge picks/merges the strongest; host compiles ALL candidates (`validateRoutingGraph`, limits) — non-compiling candidates are recorded rejections, and if none compile the run ends `needs_operator` with diagnostics (never save a broken flow).
4. Delivery: save as project flow (draft under `manual`/`tuned`; active under `autonomous`), `flow_revisions` provenance `designer`, notification with a mission-card preview. Optionally chain: "run the original task with the new flow now" (queue a task, policy-gated).
5. Entry points: composer low-confidence slot (D.3) and an explicit "New flow from prompt…" in the Flows surface.

## 9. Web surfacing (minimal, reuse existing panels)

- Flow detail/Tuning panel: revision timeline (authoredBy, reason, evidence citation, before→after outcome rates once ≥3 subsequent runs exist), pending steward proposals with Apply/Dismiss, "Tune now", policy selector (per project).
- Composer: recommendation slot (D.2) + design-a-flow entry (D.3).
- Mission cards: knob-diff chips for pending proposals (the in-flight batch's W5.3 pattern — reuse, don't fork).

## 10. Verification

Server tests (new `flowSteward.test.ts`, `flowFit.test.ts`, `flowLanguageReference.test.ts`):
- Revision ledger: operator and steward saves append provenance; builtin immutability enforced (steward output lands on copies).
- Staleness: due-detection on each trigger (runsSince, delivered-rate drop, maxAge); not due when evidence predates revision.
- Steward admission: knob patch outside allowlist rejected; non-compiling structuralGraph rejected with diagnostics recorded; `tuned` policy auto-applies knobs but holds structural as proposal; `autonomous` applies structural to a custom copy, never a builtin; forbidden fields (permissionPolicy/provider/model/runtime) rejected even under `autonomous`.
- Envelope parsers fail-closed (malformed steward/designer responses → recorded rejection, run continues to needs_operator honestly).
- flow-fit: outcome-weighted ranking with decay; thin evidence falls back to metadata; floor triggers designer offer.
- Reference generator: contains every node type in the port catalog; snapshot-structure test fails if a validator gains a config key the reference lacks.
- Designer: compiling candidate saved with preset metadata + postures; zero-compiling case ends needs_operator with zero saves.
Web tests: recommendation slot render + never-override-manual-choice; revision timeline; proposal apply produces the same save command as manual.
Full gate + builds, all three workspaces.

Manual acceptance (the operator's bar): (1) run several tasks on a project, click "Tune now," and watch a steward task produce an evidence-cited revision without any external assistant; (2) on a fresh writing project with no fitting flow, accept "Design a flow for this task" and get a compiled, card-rendered, posture-bearing custom flow; (3) set a project to `tuned`, schedule the steward, and verify inbox notifications with recorded revisions appear over days of use.

## 11. Explicitly out of scope

- Editing builtins in place; steward self-tuning its own meta-flows (`flow-steward`/`flow-designer` are steward-exempt in V1).
- Cross-project flow recommendation (global evidence only informs global flows).
- Any bypass of compile-gating for machine-authored graphs, under any policy.
