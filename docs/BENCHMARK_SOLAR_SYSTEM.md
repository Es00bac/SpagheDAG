# Solar-system benchmark — 2026-08-22

## Result in one paragraph

Eight runs actually targeted `~/work_SPaC3/AdamOnline`. Their
durable terminal labels were **zero delivered, five advisory, two
needs-operator, and one interrupted with no recorded delivery outcome**. The
last run, `b3fb1a69`, unquestionably changed the workspace: its ledger contains
35 mutating tool calls and 50 terminal commands, its execution examiner returned
`pass / 0.82 / artifact / delivered`, and its execution loop exited through
`delivered`. The run was nevertheless stamped `advisory` because the older
synthesis assessment won the terminal-outcome precedence calculation. That was
an accounting defect, but correcting the stamp alone would still overstate the
result: the retained web app cannot boot in a standards-conforming browser
because its vendored Three.js add-ons import the bare specifier `three` while
`index.html` supplies neither an import map nor a bundler. The benchmark proved
substantial artifact production and exposed three separate product failures;
it did not prove a mechanically verified delivery.

This record is a read-only reconstruction at **2026-08-22 21:48 MDT**. Unknown
means the field or proof was absent. It never means zero.

## Evidence and definitions

The evidence order used here is:

1. `data/spaghedag.sqlite`, opened with `sqlite3 -readonly`, for durable run,
   event, queue, and turn truth.
2. The corresponding `data/runs/<full-run-id>.json` export for the terminal
   record and output.
3. The retained AdamOnline workspace for artifacts and statically checkable
   runtime behavior.

The SQLite ledger and JSON export agree on the terminal fields reported below.
The workspace is cumulative: the interrupted `e33f3ce4` run created much of the
initial Blender/toolchain baseline and `b3fb1a69` then modified and completed
more of it. Without a per-run source-control baseline, the final tree proves
what existed after the round, not that every retained byte originated in the
last run. File timestamps support the sequence but are not treated as perfect
authorship evidence.

The abbreviated table keys resolve to these immutable run identities:

| Key | Full run ID |
|---|---|
| `6d93c182` | `6d93c182-d77f-4ce9-b5cb-8658c4763326` |
| `78bd8e5a` | `78bd8e5a-b748-47a7-8c1b-0372ce9f5b5f` |
| `896714c0` | `896714c0-d00b-42eb-b6ff-57fed070f747` |
| `9f10bfa3` | `9f10bfa3-b76b-4ff7-9fef-855569bccb4e` |
| `cdc9d33d` | `cdc9d33d-1f47-4197-85aa-7edc1df3f8ab` |
| `6e990815` | `6e990815-cf41-4671-b518-f8b66e90c7b0` |
| `51829e2d` | `51829e2d-da06-4182-a5be-f3eae3032692` |
| `e33f3ce4` | `e33f3ce4-d03b-4540-bd5c-e74ac194c89f` |
| `b3fb1a69` | `b3fb1a69-8828-42b0-be85-458219fc35e7` |

Terms in this record are deliberately narrow:

- **Terminal stamp** is `runs.record_json.outcome`, not an interpretation of
  the prose response.
- **Host evidence** is the recorded count of mutating tool calls, terminal
  commands, and all tool calls. A missing count is unknown, even when older
  events allow a weaker reconstruction.
- **Mechanically verified delivery** means an independent acceptance check on
  the produced artifact, such as tests, a browser boot with console capture, or
  a format-aware validator. A model repeating an executor's claims is not that
  check.
- Times below are America/Denver (MDT). Durations are elapsed wall time rounded
  to one decimal minute.

## Per-run record

The operator supplied nine IDs. Durable evidence shows that `6d93c182` was a
same-day SpagheDAG documentation run in the `multi-moodle` workspace, not a
solar-system run. It remains in the table so the discrepancy is visible. The
other eight records share the solar-system prompt and AdamOnline working
directory.

| Run | Start / duration | Durable terminal truth | Host delivery evidence | What the evidence says |
|---|---:|---|---:|---|
| `6d93c182` | 08:22 / 99.1 min | status `ok`; outcome **unknown** | mutations **unknown**; terminal commands **unknown**; total calls **unknown** | Control/context record, not part of the solar benchmark. Its prompt begins “Create full release-scale documentation for this project” and its cwd is `multi-moodle`. |
| `78bd8e5a` | 12:46 / 2.4 min | `needs_operator` | 0 mutations; terminal commands **unknown**; 3 total calls | Three proposal lanes and a synthesis produced a strong plan, not files. The synthesis said `pass / 0.83 / artifact / advisory` and emitted four operator decisions. The work queue drained, but the task correctly did not claim delivery. |
| `896714c0` | 13:17 / 2.7 min | `needs_operator` | 0 mutations; terminal commands **unknown**; 4 total calls | Another proposal/synthesis pass (`0.79`) emitted four operator decisions and reached `needs_operator`. The later “Finish building this.” follow-up stayed queued against a proposal lane. |
| `9f10bfa3` | 14:46 / 4.5 min | `advisory` | 0 mutations; terminal commands **unknown**; 14 total calls | The newly wired execution branch ran, then failed at runtime: `Verify the execution delivered: synthesis requires between two and 32 typed model results`. This was the runtime-shaped-fixture failure that became a house rule. No artifact delivery was proved. |
| `cdc9d33d` | 15:05 / 3.1 min | `advisory` | 0 mutations; 1 terminal command; 4 total calls | Synthesis failed at `0.54`. Review then exited unresolved because the examiner cited an evidence ID not supplied to its activation; the work loop reached `needs-operator`, but the terminal stamp remained advisory. No files were produced. |
| `6e990815` | 15:18 / 5.3 min | `advisory` | 0 mutations; 4 terminal commands; 15 total calls | The execution lane returned research and implementation prose. Its examiner returned fail (`0.10`, artifact/advisory) because the lane itself said it had not created files, and the work loop exited `needs-operator`. “Make it so” was queued to the read-only execution judge and never became a turn. |
| `51829e2d` | 17:31 / 4.7 min | `advisory` | 0 mutations; 1 terminal command; 3 total calls | This run did perform attributed multi-provider deliberation. The write lane then stopped at `max_tokens` after 6,442 input and 8,192 output tokens, before any mutation; the work loop exited `needs-operator`. Its queued “Make it so” also never became a turn. |
| `e33f3ce4` | 17:52 / 53.3 min | status `interrupted`; outcome **unknown** | mutations **unknown**; terminal commands **unknown**; total calls **unknown** | The event stream contains 118 tool calls—16 edit, 71 execute, 20 read, 9 fetch, and 2 other—and the retained timestamps associate this interval with the initial Blender generators, exports, vendored modules, and render baseline. After restart, recovery stopped at `structured_effect_frontier_not_captured:task-profile`; no terminal delivery assessment exists. Event-kind counts prove activity, not the missing outcome fields. |
| `b3fb1a69` | 18:52 / 47.2 min | `advisory` | 35 mutations; 50 terminal commands; 204 total calls | A long execute lane and its continuation modified the project, ran format/parity checks, and reported artifacts. The execution examiner passed at `0.82`; `exec-loop` exited `delivered`; `work-loop` completed. The older synthesis assessment (`pass / 0.87 / artifact / advisory`) nevertheless supplied the final stamp. Independent inspection also finds a browser-boot defect, described below. |

Among the eight actual AdamOnline runs, the stamped distribution is therefore
5 advisory, 2 needs-operator, 1 interrupted/unknown, and 0 delivered. This is a
statement about the recorded axis, not a claim that no useful work happened.

## What `b3fb1a69` produced, and what it was stamped

By the end of `b3fb1a69`, the retained workspace contained:

- `solar_system.blend` at 8,542,972 bytes, plus its Blender backup;
- seven exported GLBs totaling 3,407,120 bytes: star, planets, moons,
  asteroids, islands, dragons, and wizards;
- 54 baked PNG textures under `assets/tex/`;
- a 957,976-byte hero render and 45 sampled animation frames from
  `frame_0001.png` through `frame_1057.png`;
- procedural Blender generators, a combined build script, GLB export scripts,
  a Three.js web runtime split across `index.html` and `js/*.js`, a parity
  checker, generated parameters, and project MCP configuration.

The run's own tool ledger proves mutation independently of its prose. It also
records successful `node --check` invocations, `node js/verify.js` reporting
`verify ok: 7 planets × 5 samples`, and a GLB material audit whose only missing
base-color textures were the two intentionally emissive star materials. These
are useful mechanical checks of syntax, orbital-parameter parity, and exported
material structure.

The executor's final report said the frame range ended at `frame_1085`; the
retained directory has 45 files and ends at `frame_1057`. The examiner noticed
the inconsistency, but still returned:

- verdict `pass`;
- score `0.82`;
- objective `artifact`;
- completion `delivered`;
- evidence list `[]`.

Its reason relied on named paths and verification output quoted by the same
executor, and explicitly acknowledged that no independent evidence artifacts
were supplied. The graph then took the `exec-delivered` break and the host
recorded 35 mutating calls. Despite all of that, terminal outcome calculation
selected the earlier deliberation-time `advisory` assessment. The recorded
stamp was therefore wrong relative to the graph's own later control-flow and
mutation evidence.

The opposite correction—blindly changing that stamp to delivered—would also
have been wrong as a benchmark verdict. `index.html` loads `js/main.js` as a
native module and contains no import map. `js/main.js` reaches vendored Three.js
add-ons such as `EffectComposer.js`, `GLTFLoader.js`, and `OrbitControls.js`;
those files import the bare module specifier `three`. A browser cannot resolve
that specifier without an import map, bundler, or server-side rewrite. The
workspace contains none of those mechanisms. No browser boot or console check
appears in the run evidence. Thus the retained app is non-booting even though
its individual JavaScript files parse and its non-browser parity script passes.

The honest statement is: **the run materially delivered a large asset and code
set, the outcome engine mislabeled its delivered execution branch as advisory,
and the artifact still failed an acceptance-critical browser integration
check.**

## Blocked continuation record

Four post-run prompts remained `queued` in `prompt_queue` at the evidence
snapshot. Every corresponding blocked `queue-state` event carried the reason
`context_replay_unsupported`.

| Run | Operator prompt | Durable target | Result |
|---|---|---|---|
| `896714c0` | “Finish building this.” | proposal-map lane | Queued; no follow-up turn |
| `6e990815` | “Make it so” | `exec-judge` | Queued to a read-only judge; no follow-up turn |
| `51829e2d` | “Make it so” | execution-map synthetic lane | Queued; no follow-up turn |
| `b3fb1a69` | “How do I run this?” | proposal-map lane | Queued; no follow-up turn |

The queue did preserve the operator's text and expose a reason, which is better
than losing the prompt. It did not provide harness-like continuation: terminal
follow-ups chose non-actionable seats and blockage was permanent until product
code changed.

## Lessons carried into implementation

### 1. Terminal outcome needs explicit precedence

A deliberation assessment describes the state before execution. It cannot
outvote later host facts forever. The precedence contract extracted from this
benchmark is:

1. A truly blocking operator decision wins and yields `needs_operator`.
2. A graph-recorded `delivered` loop exit plus at least one mutating tool call
   outranks stale advisory synthesis and yields `delivered`.
3. Artifact-shaped prose with zero mutation cannot be upgraded to delivered.
4. An absent outcome or evidence field stays unknown.

That rule fixes the `b3fb1a69` accounting error. It does not replace artifact-
specific verification.

### 2. A model examiner is not a boot test

The `b3fb1a69` examiner passed a non-booting browser app by evaluating the
executor's report rather than opening the app. It had an empty evidence list,
and its prompt did not force a browser or host verifier. Delivery gates for an
interactive app must include at least a real server/browser load, a clean
console, and an artifact or screenshot tied to that attempt. Equivalent
mechanical gates are required for other artifact classes. Model review remains
valuable for quality and scope; it cannot substitute for those gates.

### 3. One-shot harness calls turn plans into terminal answers

The early runs were eloquent but stopped after analysis. Later runs reached an
execution lane once, then a token limit, read-only verdict, or runtime error
ended the mission. An artifact objective needs a bounded same-session goal loop:
if the host sees no artifact evidence or the execution examiner rejects
delivery, the write-capable lane receives the verdict and continues. Exhaustion
must become one precise `needs_operator`, not successful prose.

### 4. Follow-ups must land on a seat that can act

All four retained follow-ups targeted proposal, judge, or synthetic sessions
that could not safely resume. An implicit reply should prefer the active
write-capable execution seat. If no resumable seat exists, it should start a
fresh execution generation over the same workspace and make that turn visible.
Any remaining admission block must retain its exact queue-state reason.

### 5. Flow changes need runtime-shaped fixtures

`9f10bfa3` compiled but failed when the new branch encountered a one-result
shape that synthesis rejects. Every new route now needs a fixture that drives
the real runtime branch with the same typed envelope and loop shape used in
production. Structural validation alone is not enough.

### 6. Interrupted mutation is neither zero nor delivery

`e33f3ce4` left valuable assets while lacking a terminal outcome and the newer
delivery-evidence fields. Calling it zero work would be false; calling it
delivered would also be false. Recovery correctly refused to replay an
uncaptured effect-bearing frontier. The durable record needs to keep these
three states distinct.

## What remains unknown

- Exact per-file attribution between `e33f3ce4` and `b3fb1a69` is unknown
  because the workspace was cumulative and this reconstruction did not use a
  frozen source-control baseline.
- Older runs without `terminalCommands` or `deliverableEvidence` fields have
  unknown values for those fields, even when their event streams show some tool
  activity.
- Provider billing cost and comparable subscription-capacity consumption are
  unknown; token/event counts are not a currency conversion.
- The app was not launched during this reconstruction. Its unresolved bare
  imports are a static, standards-based boot blocker; runtime behavior after
  repairing module resolution remains unknown.
- Visual quality, animation correctness, Blender scene semantics, and fidelity
  to every original prompt detail were not independently accepted.

## Next honest rerun

Run the same frozen prompt in a clean AdamOnline snapshot only after the
cross-lane integration gate is green. Preserve the native-harness baseline and
record, in one task: workspace mutation evidence, the execution verdict, the
terminal outcome, a real browser boot with console capture, an accepted visual
artifact, a deliberate server restart, and one terminal follow-up. A successful
rerun requires all of those facts to agree; a green `delivered` badge alone is
not the benchmark.
