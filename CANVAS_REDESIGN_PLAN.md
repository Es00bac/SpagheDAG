# Canvas redesign plan: make the wiring view read like plain English

*Written 2026-08-22 ~22:45 by Claude (planner). Four coders execute simultaneously — CLAUDE (Opus 5 Max), GLM (5.3 Max), KIMI (K3 Max), GPT (Sol 5.6 Max) — each from its own harness session in this directory. Baseline commit exists; working tree clean.*

## 0. The problem and the ruling

The operator looked at the flagship Adaptive Whiffletree on the wiring canvas and said, accurately: *"I don't understand what the hell any of it means. Way too complex, convoluted, designed poorly, not intuitive, laid out very badly."* Root cause: the canvas renders the machine's audit trail as the UI — every node shows its full OPERATIONAL CONTRACT table at once, every label is protocol jargon ("verdict-router", "fact-gate", "model-fit", "LIST-SELECT"), and there is no reading order.

**Binding rulings:** (1) The canvas is FOR humans — it stays the primary, fully-editable surface; we make IT legible, never replace or demote it (this overrides IMPLEMENTATION_PLAN.md §6d item 4). (2) Audit detail stays available one disclosure down, never ambient (the shipped right-rail rule, §6b-3). (3) Editing power is untouched: drag, connect, configure, compile errors — identical.

**Acceptance bar for the whole round:** a first-time reader looks at the default zoomed-out flagship canvas and can name its ten stages, follow the main path, and read any node title in plain words — in under a minute. Zero protocol identifiers, hashes, or type-union strings visible anywhere in the default state.

## 0.5 The FUNCTIONAL spec: Sloom Studio Flow (the operator's 37-times-stated reference)

Reference screenshots are in `.coordination/reference/` (sloom-flow-workspace.png, sloom-weights-measures-graph.jpg); the Sloom Flow source is readable at `~/work_SPaC3/flow/src/features/flow/` (READ-ONLY — never edit that repo). **This is a functionality spec, NOT a theme spec — keep SpagheDAG's existing visual theme.** What must be ported is how Sloom's canvas WORKS to read and use:

1. **Cards show the work, not the paperwork.** In Sloom, a node's body IS its live content: the prompt text sits readable in the card, the generated image is the card, a verify node shows a big ✓ TRUE / ✗ FALSE. Port that behavior: a proposal lane card shows which model holds the seat and a snippet of its current/latest output; a judge card shows the verdict, score, and one-line reason; the work-queue card shows the actual queue items; an execute card shows the files being touched; a router card shows which way it sent the run. Configuration and contracts appear when you expand — content is what renders by default.
2. **Connectors explain themselves.** Ports are compact typed dots, colored consistently by WHAT FLOWS (work list, plans, verdict, control...), inputs and outputs in consistent positions; hovering a port names its cargo in plain words; selecting a node lights up everything it feeds and is fed by, so "what connects to what and why" is answerable by pointing. A first-time reader must be able to say what a connector carries without documentation.
3. **Layout that reads.** Related nodes cluster with breathing room; the main path is spatially obvious; side paths subordinate. (KIMI's tidyLayout + CLAUDE's stage regions serve this.)
4. **Direct-manipulation affordances** (port what fits without new server work): node library organized by plain-word categories; rename in place; a "Tidy layout" action; zoom/fit controls that are obvious; live per-node state visible on the card during a run (active pulse, retry banner, done check).
5. **Small cards, one idea each (operator-stated, repeatedly — this is THE core ask).** Sloom Flow has many node types and EACH DOES ONE SPECIFIC THING (Prompt Input, Image Generation, Vision Verify, Value Monitor, Color Swatch...); complex work is composed from small understandable pieces. SpagheDAG inverts this twice: its workhorse nodes (model-map, adaptive, synthesis-judge) are kitchen-sink mega-nodes hiding five ideas each, and its genuinely small nodes (list-select, fact-gate, verdict-router) are named in protocol-speak nobody can read. This round's rendering fix: a card's default face is AT MOST title + one content element + one state chip; the expanded view breaks a complex node into small labeled sections (what it does / who's in the seat / its knobs / engineering details) — never one flat contract table. The structural fix is §6 and is a COMMITTED next round, not a deferral.

## 1. Ground rules (all four coders)

Same regime that went 825-for-825 last round:

1. Manifests (§2) are absolute. Edit only your owned files. Everything else read-only — note observations in your status file instead of fixing them.
2. First action: create `.coordination/canvas-status-<claude|glm|kimi|gpt>.md` (claim: model, start time, manifest copied in). If another canvas-status file already lists any of your files, STOP and report.
3. Tests only: `cd web && npm test`. No builds, no git, no server restarts (a live server and a live run are in progress), nothing under `data/`, no new dependencies.
4. Web baseline is **226 passing** — keep every existing test green plus yours. If an existing test pins the OLD jargon markup, update it to the new contract honestly and list it in your status file.
5. Finish with a `## DONE` section: files touched, tests added, deviations, notes for the integrator.

## 2. Ownership matrix

| Coder | Owns (write) | Scope in one line |
|---|---|---|
| **CLAUDE (Opus)** | `web/src/components/GraphEditor.tsx`, `web/src/styles.css`, new components under `web/src/components/canvas/`, new tests `web/test/canvasCards*.test.ts`, `.coordination/mocks/` | Card collapse/expand, stage regions, edge calm, wiring the two modules, Tidy layout button |
| **GLM** | NEW `web/src/nodeVocabulary.ts` + `web/test/nodeVocabulary.test.ts` only | The complete jargon→plain-English mapping |
| **KIMI** | NEW `web/src/flowLayout.ts` + `web/test/flowLayout.test.ts` only | The pure tidy-layout algorithm |
| **GPT (Sol)** | NEW `web/test/canvasLegibility*.test.ts`; integration phase: everything | Acceptance suite now; integrator after |

No two coders share a file. GLM and KIMI ship standalone modules against the exact contracts in §3; CLAUDE wires them; GPT proves the result.

## 3. Interface contracts (build to these — no live coordination)

**3.1 `web/src/nodeVocabulary.ts` (GLM builds, CLAUDE consumes):**

```ts
export type NodeFacts = { type: string; name?: string; config?: unknown };
export type NodeWords = { title: string; badge: string; summary?: string };
export function nodeVocabulary(node: NodeFacts): NodeWords;
export function portLabel(nodeType: string, portId: string): string | undefined;
export const JARGON_DENYLIST: readonly string[];
```

Deterministic, pure, no DOM, no imports beyond types. If the module is absent when CLAUDE wires, CLAUDE ships a stub with the same signatures (authored name + type as badge) and notes it; integrator swaps in the real one.

**3.2 `web/src/flowLayout.ts` (KIMI builds, CLAUDE consumes):**

```ts
export type LayoutNode = { id: string; x: number; y: number; stageId?: string };
export type LayoutEdge = { from: string; to: string; kind: "control" | "data" };
export type LayoutStage = { id: string; title: string; nodeIds: string[]; order: number };
export function tidyLayout(input: { nodes: LayoutNode[]; edges: LayoutEdge[]; stages: LayoutStage[] }): Map<string, { x: number; y: number }>;
```

Pure, deterministic (no Date/random), no DOM. Stub fallback: identity positions.

**3.3 Acceptance contract (GPT tests against it; CLAUDE/GLM implement it):** in the default (collapsed, nothing selected) state, the rendered markup of every builtin node contains no string from `JARGON_DENYLIST`; the operational-contract table renders only inside an expanded node's "Engineering details" disclosure; stage regions render for graphs that declare preset stages; hovering/selecting a node visually de-emphasizes unrelated edges.

## 4. Integration (GPT, after all four DONE)

Manifests lift for GPT alone: flip on any pending acceptance cases, swap stubs for real modules if needed, run the full web gate plus `cd server && npm test` and `cd cli && npm test` untouched-but-verified, review diffs against §2, write `.coordination/CANVAS_INTEGRATION_REPORT.md` (gate numbers, wirings reconciled, excursions, ready/not-ready), and confirm the acceptance bar of §0 against the flagship flow — including a FUNCTIONAL side-by-side against the two reference screenshots in `.coordination/reference/`: cards show their work, connectors answer "what flows here" by hover, selection lights a node's chain. Functional parity with Sloom Flow, not pixel parity. The operator then does the one-minute human test: open Flows, load Adaptive Whiffletree, cold-read it, and point at any connector and know what it carries.

## 6. Round 2 — COMMITTED next plan: small single-purpose nodes (the Sloom granularity, in the language itself)

The operator has stated this as the core reference repeatedly; it is server work that cannot ride in this web-only round, and it is NOT deferred-indefinitely — it is the next parallel round after this one lands. Scope sketch so nobody forgets: decompose the mega-nodes (`model-map`, `adaptive`, `synthesis-judge`, the exec cluster) into small single-purpose primitives with plain names (Pick the team · Run the lanes · Merge the best · Quality gate · Build · Check the work · Grow the list), each one card, one idea, one clear set of typed ports — in the routing language itself (server + web mirrors + validators), with the flagship re-expressed as a composition of them and postures/digests migrated. When this canvas round is integrated and accepted, say "plan round 2" and the four-coder plan for it gets written.

## 5. Per-coder task details

**CLAUDE (Opus) —** implement §0.5, the Sloom Flow functional model, in SpagheDAG's existing theme. (a) Small content-first cards: default face = plain title + at most ONE content element (the node's actual work: output snippet, verdict + reason, queue items, seat occupant, route taken) + one state chip; live run state on the card (active pulse, retry banner, done check) from the runtime projection. (a2) PRESENTATION-LEVEL DECOMPOSITION: composite nodes (adaptive, model-map, synthesis-judge, rubric-examiner and any node whose config carries several concerns) render as a compact CLUSTER of small single-purpose sub-cards — one per internal phase ("Rank the team", "Run 3 planners", "Merge the best", "Check the work") — grouped in a light container, so no card face on screen ever carries more than one idea, matching Sloom's many-small-nodes reading even before the server language splits (§6). (b) Expansion: selecting a node expands it into small labeled sections (what it does / who's in the seat / its knobs / "Engineering details" holding the old contract table) — never one flat table; density persisted (localStorage). (c) Self-explaining connectors: compact typed port dots colored by cargo, consistent input/output positions, hover names the cargo in plain words (`portLabel`), selection lights the node's full upstream/downstream chain while dimming the rest; control spine heavier than data edges. (d) Stage chapter regions as labeled background containers. (e) Wire `nodeVocabulary` and `tidyLayout` per §3 (stubs if absent, noted); "Tidy layout" as a non-destructive/undoable action. (f) Optional first 30 minutes: one static mock in `.coordination/mocks/canvas-mock.html`; nothing blocks on approval. STUDY THE REFERENCE before starting: the two screenshots in `.coordination/reference/` and the Sloom Flow source at `~/work_SPaC3/flow/src/features/flow/` (read-only) — port the functionality, not the theme. Editing behavior is untouchable — every existing interaction keeps working; build on `web/test/nodeLegibility.test.ts` if it covers parts of this.

**GLM —** the vocabulary is the product here; take it seriously as writing, not as a lookup table. Every builtin node type gets a human badge ("decision", "loop", "team pick", "quality gate", "memory", "hand-off"…). Flagship-known nodes get verb-phrase titles: "Pick up to 3 planners", "Judge the plans and merge the best", "Build it — one writer", "Check the work actually exists", "Remove the finished item", "All work done — finish". Ports labeled by what flows ("the plans", "the verdict", "the work list"). Unknown/custom nodes fall back to authored names, never raw type strings. `JARGON_DENYLIST` must include at least: "verdict-router", "fact-gate", "loop-state", "model-fit", "model-map", "LIST-SELECT", "LIST-UPDATE", "rubric-examiner", "synthesis-judge", "OPERATIONAL CONTRACT". Tests: every builtin `NodeType` maps to words containing no denylist string; determinism; fallbacks.

**KIMI —** `tidyLayout`: stage-ordered left-to-right columns (stage `order` ascending), topological order within a stage by control edges (cycles broken deterministically), no overlapping nodes (respect a card-size constant), stable output for identical input, unstaged nodes placed after staged ones by topology. Tests: determinism, stage ordering, cycle tolerance, overlap-freedom, identity behavior on empty stages.

**GPT (Sol) —** `canvasLegibility.test.ts` now, written to §3.3 with cases that need CLAUDE's work marked skip `pending-claude`; plus a regression sweep listing every existing web test that touches GraphEditor markup so integration knows the blast radius. Then the §4 integration phase on request. Integration additionally verifies §0.5 functionally: composite nodes render as sub-card clusters; a connector's cargo is nameable from hover; no default card face carries more than one content element.

## 6. Round 2 (committed, server): split the node language into small single-purpose nodes

The operator's standing architecture ruling, stated repeatedly with Sloom Flow as the example: **many node types, each doing one specific thing** — not a few mega-nodes carrying a dozen concerns. This round is web-only presentation; the next round splits the routing language itself. Committed scope sketch (full four-coder plan + prompts to be issued when triggered):

| Today's mega-node | Splits into small nodes (one job each) |
|---|---|
| `adaptive` | Rank the team · Plan the work · Build (one writer) · Check the work · Decide: revise or done |
| `model-map` (+fit +slice) | Pick candidates · Run N lanes · Collect results |
| `synthesis-judge` | Merge the plans · Score it · List operator decisions |
| `verdict-router` facets | One decider per question ("Delivered?" · "Needs the operator?" · "Info or artifact?") |
| execute goal-loop internals | Keep going check · Continue same seat · Fresh seat |

Constraints: compiler-proved equivalence for the flagship (same behavior, small nodes), builtins re-expressed and deploy-revision-registered, posture allowlist + learning stages remapped, both routingLanguage mirrors in lockstep, single-writer engine lane. **Gate: starts after one green live acceptance run of tonight's goal-loop work** — the language must not be rebuilt under machinery that has never run once.
