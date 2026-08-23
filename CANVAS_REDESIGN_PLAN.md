# Canvas redesign plan: make the wiring view read like plain English

*Written 2026-08-22 ~22:45 by Claude (planner). Four coders execute simultaneously — CLAUDE (Opus 5 Max), GLM (5.3 Max), KIMI (K3 Max), GPT (Sol 5.6 Max) — each from its own harness session in this directory. Baseline commit exists; working tree clean.*

## 0. The problem and the ruling

The operator looked at the flagship Adaptive Whiffletree on the wiring canvas and said, accurately: *"I don't understand what the hell any of it means. Way too complex, convoluted, designed poorly, not intuitive, laid out very badly."* Root cause: the canvas renders the machine's audit trail as the UI — every node shows its full OPERATIONAL CONTRACT table at once, every label is protocol jargon ("verdict-router", "fact-gate", "model-fit", "LIST-SELECT"), and there is no reading order.

**Binding rulings:** (1) The canvas is FOR humans — it stays the primary, fully-editable surface; we make IT legible, never replace or demote it (this overrides IMPLEMENTATION_PLAN.md §6d item 4). (2) Audit detail stays available one disclosure down, never ambient (the shipped right-rail rule, §6b-3). (3) Editing power is untouched: drag, connect, configure, compile errors — identical.

**Acceptance bar for the whole round:** a first-time reader looks at the default zoomed-out flagship canvas and can name its ten stages, follow the main path, and read any node title in plain words — in under a minute. Zero protocol identifiers, hashes, or type-union strings visible anywhere in the default state.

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

Manifests lift for GPT alone: flip on any pending acceptance cases, swap stubs for real modules if needed, run the full web gate plus `cd server && npm test` and `cd cli && npm test` untouched-but-verified, review diffs against §2, write `.coordination/CANVAS_INTEGRATION_REPORT.md` (gate numbers, wirings reconciled, excursions, ready/not-ready), and confirm the acceptance bar of §0 against the flagship flow. The operator then does the one-minute human test: open Flows, load Adaptive Whiffletree, cold-read it.

## 5. Per-coder task details

**CLAUDE (Opus) —** (a) Collapsed-by-default node cards: title + human badge + at most one summary line (all three from `nodeVocabulary`); click/selection expands ONE node to its configuration; the full operational-contract/audit table moves behind an explicit "Engineering details" disclosure inside the expanded state; density preference persisted (localStorage). (b) Stage chapter regions: render preset stage groupings (the same data MissionView groups by) as labeled background containers; nodes visually belong to their stage. (c) Edge calm: dim edges unconnected to hover/selection; control spine visibly heavier than typed data edges. (d) Wire `nodeVocabulary` and `tidyLayout` per §3 (stubs if absent, noted). (e) "Tidy layout" as a non-destructive preview/undoable action — never continuous auto-layout. (f) Optional first 30 minutes: one static mock in `.coordination/mocks/canvas-mock.html` to settle the card design before surgery; nothing blocks on approval. Editing behavior is untouchable — every existing interaction keeps working; `web/test/nodeLegibility.test.ts` may already cover parts of this surface — build on it.

**GLM —** the vocabulary is the product here; take it seriously as writing, not as a lookup table. Every builtin node type gets a human badge ("decision", "loop", "team pick", "quality gate", "memory", "hand-off"…). Flagship-known nodes get verb-phrase titles: "Pick up to 3 planners", "Judge the plans and merge the best", "Build it — one writer", "Check the work actually exists", "Remove the finished item", "All work done — finish". Ports labeled by what flows ("the plans", "the verdict", "the work list"). Unknown/custom nodes fall back to authored names, never raw type strings. `JARGON_DENYLIST` must include at least: "verdict-router", "fact-gate", "loop-state", "model-fit", "model-map", "LIST-SELECT", "LIST-UPDATE", "rubric-examiner", "synthesis-judge", "OPERATIONAL CONTRACT". Tests: every builtin `NodeType` maps to words containing no denylist string; determinism; fallbacks.

**KIMI —** `tidyLayout`: stage-ordered left-to-right columns (stage `order` ascending), topological order within a stage by control edges (cycles broken deterministically), no overlapping nodes (respect a card-size constant), stable output for identical input, unstaged nodes placed after staged ones by topology. Tests: determinism, stage ordering, cycle tolerance, overlap-freedom, identity behavior on empty stages.

**GPT (Sol) —** `canvasLegibility.test.ts` now, written to §3.3 with cases that need CLAUDE's work marked skip `pending-claude`; plus a regression sweep listing every existing web test that touches GraphEditor markup so integration knows the blast radius. Then the §4 integration phase on request.
