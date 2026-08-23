# Dogfood RC evaluation

This ledger tests the product claim that SpagheDAG can preserve coding quality
while shifting appropriate work away from the scarcest provider capacity. It
is deliberately separate from the feature-parity checklist: parity says a
control exists; dogfood proves that the control works on real coding work.

## Measurement contract

Every run starts from a frozen seed in a disposable Git workspace. Acceptance
criteria are written before dispatch and the implementing model may not weaken
or edit them. A host-side verifier reruns the checks and inspects the diff.

Record for every run:

- provider, exact model, effort, and why it was selected;
- known input/output usage, wall time, tool activity, and durable event count;
- files and lines changed, deterministic checks, and repeated-check result;
- whether a reviewer or escalation was needed and which provider supplied it;
- Codex usage consumed by the task, including verification or rework; and
- any product failure uncovered while routing, running, reconnecting, or
  interpreting the result.

Unknown monetary cost, subscription marginal cost, and unknown usage remain
unknown. They are never recorded as zero. A run counts as Codex displacement
only after the acceptance checks pass without later Codex repair.

## Routing policy for this evaluation

- GLM 5.3 is the first candidate for text-heavy implementation, debugging,
  refactoring, security analysis, and sustained coding while its demand-based
  capacity is healthy.
- Kimi K3 256K is the normal Kimi choice for repository-scale work. K3 1M is
  reserved for evidence that actually exceeds the useful 256K working set.
- Claude Sonnet is a strong UI/planning implementer and an independent reviewer
  when deterministic checks leave meaningful semantic risk. Result 02 showed
  that routine review of a tiny, already-proven patch is not cost-effective.
  Opus is reserved for a genuinely difficult review or design boundary; Fable
  is not a default dogfood model.
- Result 09 supports selective cooperation rather than automatic fanout: GLM
  and Kimi supplied independently attributable proposals, and Sonnet found and
  resolved a real mutation defect before execution. Pay for that pattern when
  the task has meaningful design ambiguity and a frozen synthesis rubric, not
  as a default wrapper around routine edits.
- Codex is the controlled baseline and escalation lane. Luna/Terra precede Sol
  when their capability is sufficient; Sol is reserved for cases where the
  lower-capacity lanes fail qualification or independent verification.

The routing policy is a hypothesis, not a hard-coded stereotype. Results from
the ledger may change it, but only prospectively and with the evidence shown.

## Ten-task RC set

| # | Workload | Primary hypothesis | Frozen acceptance evidence | State |
|---:|---|---|---|---|
| 1 | Keyed asynchronous queue concurrency bug | GLM 5.3/high can diagnose and repair a compact backend race without review-driven rework | Two known failures become green; stress invariant stays green; tests untouched; API unchanged; five repeat runs pass | Passed |
| 2 | Independent concurrency-patch review | Claude Sonnet can find semantic or maintenance risks cheaply after a GLM implementation | Read-only review cites the exact diff and tests; any finding is independently reproduced before changing code | Passed, but inefficient |
| 3 | Schema and hostile-input validation defect | GLM 5.3 can make a minimal fail-closed parser repair | Frozen hostile fixtures and ordinary fixtures pass; no relaxed validation or secret/path disclosure | Passed with GLM rework |
| 4 | Durable SQLite replay/recovery defect | Kimi K3 256K can reason across store, runtime, and restart tests | Exact replay/reopen fixtures pass; no duplicate effect, event, or command identity | Passed with Kimi rework |
| 5 | CLI protocol/cursor regression | GLM or Kimi can preserve strict wire truth across human and JSON output | Parser fixtures, directional pagination, exact ownership, and full CLI suite pass | Passed with expensive GLM rework |
| 6 | Responsive web state/accessibility repair | Claude Sonnet can implement a UI change with semantic and narrow-screen constraints | Component tests, production build, keyboard semantics, and 390px browser proof pass | Passed on first dispatched Sonnet turn |
| 7 | Cross-format instruction/extension defect | GLM implements and Claude reviews vendor-dialect behavior | Codex/Claude/Kimi/ZCode fixtures pass with no unsupported compatibility claim | Passed after tandem repair |
| 8 | Browser-assisted coding task | Least-cost vision/browser-qualified model can inspect and change a real UI | Browser evidence, code diff, deterministic tests, and visual acceptance agree | Passed after Sonnet repair; adapter gap found |
| 9 | Parallel proposals plus attributed synthesis | Two inexpensive qualified models plus a separate judge outperform either unreviewed proposal | Both outputs remain attributable; judge rubric is frozen; merged result passes checks; total capacity is recorded | Passed with Kimi adapter fix |
| 10 | Repository-scale durable-stream amplification defect | Kimi K3 256K is sufficient to trace ACP notification, runtime, durability, and client-ordering seams; Codex is escalation-only | Adjacent text/thought fragments are bounded and coalesced without content loss or reordering across tool/plan/usage boundaries; pending buffers flush on success/error/abort; focused and full server gates pass | Passed after host hardening |

## Result 01 — keyed asynchronous queue

- Implementer: GLM 5.3, high effort, native ACP through SpagheDAG.
- Codex used: none.
- Frozen baseline: 1/3 tests passed; failures proved head-of-line blocking and
  leaked capacity/key ownership after a synchronous throw.
- Result: one production file changed, 8 insertions and 7 deletions; tests were
  untouched; 3/3 tests passed plus five complete repeated runs.
- Usage: 5,541 known input tokens and 281 known output tokens.
- Model-node wall time: 94,369 ms.
- Diff digest: `0f81b4555dabe72e4f1bf09ee5638ff97042cc714297ea1ae09a57bdda344921`.
- Quality disposition: accepted without repair. This is one successful Codex
  displacement datapoint, not yet evidence for a portfolio-wide percentage.
- Product finding: the durable task stream contained 3,256 events, mostly tiny
  thought/text fragments. The result was correct, but this amplification must
  be investigated before long-horizon dogfood because it inflates storage,
  replay, JSONL, and UI work independently of model quality.

## Result 02 — independent Claude review

- Reviewer: Claude Sonnet, high effort, deny permission mode.
- Codex used: none.
- Disposition: PASS. Claude reran the suite and added temporary fuzz,
  synchronous-throw-storm, per-key FIFO, and nested-reentrancy probes; it found
  no counterexample and made no tracked source change.
- Usage: 22 reported input tokens and 19,931 reported output tokens, with the
  provider context meter peaking at 73,748/200,000. The asymmetric counters are
  retained as provider-reported truth rather than reinterpreted.
- Model-node wall time: 223,954 ms; durable event count: 107.
- Routing lesson: this review cost substantially more capacity and time than
  the implementation while adding no repair. For low-risk diffs with strong
  deterministic checks, host verification is sufficient; use Claude review
  when semantic uncertainty or impact warrants it.
- Product defect found: despite deny mode and a read-only prompt, ambient Claude
  customization wrote untracked `.omc` auto-memory state into the workspace.
  The first RC fix used `CLAUDE_CODE_SAFE_MODE=1`; later browser dogfood proved
  that safe mode also disables task-frozen MCP. The final fix removes that flag
  and supplies `_meta.claudeCode.options.settingSources: []` on every Claude
  session boundary, excluding ambient filesystem customization while retaining
  client-provided MCP.
- Real post-fix smoke: the same native Claude path returned the exact requested
  result in 5,113 ms with 28 durable events and 4/91 reported tokens, while
  creating no `.omc` or other new workspace file. The full server suite remained
  green at 275/275.

## Result 10 — provider-neutral ACP stream coalescing

- Implementer: Kimi K3 256K, high effort, native Kimi Code ACP through
  SpagheDAG. K3 1M was not needed.
- Kimi result: the correct common-runtime design, three localized files, a
  deterministic fragment-storm fixture, and green focused/typecheck/full
  gates. It also found and fixed an error-path notification-drain race that
  otherwise dropped already-read fragments before turn detach.
- Kimi model-node wall time: 683,292 ms; durable event count: 19,944. That run
  necessarily used the pre-fix server and is itself strong evidence of the
  amplification defect. Kimi ACP reported no usable token provenance, so
  input/output usage is recorded as unknown rather than zero.
- Independent Codex host review found and repaired remaining boundary defects:
  an oversized single fragment could exceed the aggregate bound; unchecked
  environment overrides could disable finite bounds; stale timer callbacks
  could flush a later buffer; adapter exceptions discarded partial
  `RunResult.text`; and explicit empty thought updates lost their prior wire
  projection. Codex usage for this in-app review is not exposed and remains
  unknown, so this result is not counted as complete Codex displacement.
- Final behavior: a 4,096 UTF-16-code-unit/40 ms production bound, Unicode-safe
  splitting, exact ordered flushes before tool/plan/usage/unknown events, and
  final drain/flush/clear before detach on success, protocol error, abort,
  exception, or disposal. Tool lifecycle reduction is unchanged.
- Deterministic evidence: 9,501 incoming content updates become five durable
  content events while their concatenation and semantic-boundary order remain
  exact (a 99.95% content-event reduction in the frozen fixture). Error-path
  partial text is exact in both the durable stream and returned result.
- Live post-fix GLM smoke: 19,600 ms, 2,584/279 known tokens, 106 total durable
  events. Its model-node text used 85 progressive events for 1,205 exact
  characters and concatenated byte-for-byte to the final output; thought was
  two events. This is a runtime smoke, not a same-workload performance ratio.
- Final verification: focused 5/5, server 280/280, typecheck and production
  build green. Final patch: 464 insertions, 13 deletions across the common ACP
  runtime, its tests, and one fake adapter fixture; unified-diff digest
  `7e08464db55a9043e1b27f72bf7de3acbcbe0e92dce9410abc9cdeb53670698c`.

## Result 03 — hostile command-envelope parser

- Implementer: GLM 5.3 through native ZCode ACP. Codex made no production
  edit; it supplied the frozen contract, independent execution, and hostile
  counterexamples.
- Frozen seed: 2/9 tests passed. Seven failures covered exact unknown-field
  rejection, inherited/array records, anchored lowercase v4 identity,
  noncoercing safe-integer revisions, trimmed control-free titles, UTF-8 byte
  limits, and accessor rejection without secret/path disclosure.
- First routing attempt: GLM 5.3 high exhausted its 8,192-output-token ceiling
  after 206,130 ms of analysis, made no edit, and ended `max_tokens`. It used
  3,667/8,192 reported tokens and 2,486 durable events. High effort is
  disqualified for this bounded parser class.
- Second routing attempt: GLM 5.3 medium changed only
  `src/parseTaskCommand.js`; the initial turn passed 9/9. Independent probes
  then found acceptance of non-enumerable/symbol unknown fields and raw error
  disclosure from Proxy traps. Two exact continuation turns repaired both
  counterexamples without changing tests or the contract.
- Final GLM-medium evidence: three model turns totaling approximately 130,050
  active ms (212,843 ms including operator verification gaps), 20,935/510
  aggregate reported tokens, and 684 durable events. Five complete repeated
  suites passed, plus 16 host-side probes covering root/nested unknown keys,
  Symbols, revoked and throwing Proxies, inherited/array/function/date inputs,
  static error normalization, and null-prototype success.
- Final patch: one production file, 59 insertions and 11 deletions; tests and
  specification untouched; unified-diff digest
  `70c93f061f5174316fdc39fbe75df7c96c9a6a1ed6a49b0fb487b5b33f86086d`.
- Quality disposition: accepted after GLM self-repair. This is a successful
  gross Codex-displacement datapoint because Codex supplied no repair, but the
  unknown in-app Codex verification cost remains part of the eventual net
  savings calculation.

## Result 04 — durable SQLite replay and recovery

- Implementer: Kimi K3 256K, high effort, through native Kimi Code ACP. K3 1M
  was not needed. Codex supplied the frozen contract and independent probes but
  made no production edit.
- Frozen seed: 1/6 tests passed. Failures proved object-key-order-sensitive
  command identity, random event identity, and separately autocommitted
  effect/event/receipt writes that survived process crashes inconsistently.
- Initial Kimi result changed only `src/durableCounter.js` and passed 6/6. It
  canonicalized nested object keys, committed the pending identity before the
  effect, used a deterministic `evt:<commandId>` identity, and placed the
  counter mutation, event, and settled receipt in one `BEGIN IMMEDIATE`
  transaction.
- Independent verification found one counterexample: an in-process
  `after_settle` response-loss exception was inside the transaction catch, so
  the already committed operation tried to roll back and masked the primary
  error with `cannot rollback - no transaction is active`. The exact finding
  was returned to the same Kimi session; Kimi moved the post-commit hook beyond
  the rollback boundary and reran the suite.
- Final evidence: five complete repeated suites passed plus 18 host assertions.
  The additional probes cover changed intent after both transactional crash
  points, recursively reordered nested objects, eight concurrent exact retries
  with exactly one non-replay settlement, and preservation of the original
  post-commit exception followed by an exact receipt replay.
- Final patch: one production file, 39 insertions and 20 deletions; tests,
  worker, specification, and dependencies untouched; unified-diff digest
  `c69064c9a22dacb69951c06fd01035e99a9ce0d29a1a0fe5b4ff10870784ae8d`.
- Kimi model time was approximately 158,577 ms across the initial and repair
  turns (251,968 ms task elapsed including the host verification gap). Kimi ACP
  reported zero token counters, which is retained as **unknown usage**, not
  zero. The task emitted 1,821 durable events.
- Quality disposition: accepted after Kimi self-repair, with no Codex code
  repair. This is a successful gross Codex-displacement datapoint and evidence
  that K3 256K is sufficient for a compact cross-process SQLite transaction
  boundary when deterministic crash fixtures and host counterexamples are
  available.
- Product finding: 1,514 of the 1,821 events were `tool-call-update` patches.
  Text/thought coalescing substantially reduced content amplification, but
  long tool executions still need a bounded patch-coalescing or projection
  strategy that preserves exact terminal tool state and semantic boundaries.

## Result 05 — strict CLI cursor, replay, and ownership protocol

- Implementer: GLM 5.3, medium effort, through native ZCode ACP. Codex supplied
  the frozen contract and independent probes but made no production edit.
- Frozen seed: 2/10 tests passed. Eight failures covered newest/backward versus
  catch-up cursor order, local sorting that hid malformed server order, numeric
  coercion and duplicate identities, occurrence-to-task/queue/turn drift,
  terminal-before-dispatch, replay identity and sequence gaps, lossy JSONL, and
  control-bearing human output.
- GLM's first turn eventually passed 10/10 but overfit replay equality to a
  recursive object comparator and left several inputs outside the trust
  boundary. Four exact continuation rounds repaired, in order: opaque
  array-bearing replay plus mandatory task coordinates and complete envelope
  validation; own-data descriptor validation and static reflection-error
  normalization; validate-then-re-read Proxy leaks through page, event,
  payload, and JSON serialization; and hostile cursor-request plus wait-target
  constructor inputs.
- Final evidence: five additional complete 10/10 suites plus 89 host
  assertions. The host matrix covers normal and null-prototype records,
  getters, non-enumerable and Symbol fields, first- and second-read Proxy traps,
  nested `toJSON` traps, cursor direction/types, constructor types, opaque
  unknown-payload replay, changed replay identity, sequence gaps, exact
  optional-coordinate presence, repeated dispatch, terminal ownership,
  lossless unknown JSONL, safe Unicode, and C0/C1/ESC projection. Every hostile
  reflection failure is a static path-free `ProtocolError`.
- Final patch: one production file, 271 insertions and 31 deletions; tests,
  specification, and dependencies untouched; unified-diff digest
  `14f94697b651c47db2b7e7981851e0a16d33b540ebfaa4075ef9eeec5c8d57f1`.
- Known usage was 117,976 input and 1,582 output tokens. Model-turn time was
  approximately 1,014,822 ms across five turns; task elapsed time was 1,369,077
  ms including host verification gaps. The task emitted 8,559 durable events.
- Quality disposition: accepted after GLM self-repair with no Codex code
  repair, so it is a gross Codex-displacement success. It was nevertheless an
  inefficient route: the first edit took over seven minutes and four
  adversarial continuations were required. For specification-dense durable
  protocols, GLM should receive the hostile matrix up front or rank below a
  model with stronger first-pass invariant closure; medium effort remains the
  ceiling, not evidence to retry high effort.
- Product finding: 7,717 events were `agent-thought` and 686 were `text`, or
  8,403 of 8,559 total events. Fixed 40 ms coalescing cannot materially reduce
  a provider that emits small fragments more slowly than that latency bound.
  Durable/live projections need a second bounded strategy for slow progressive
  content without losing prompt feedback or semantic ordering.

## Result 06 — responsive flow-workspace semantics

- Implementer: Claude Sonnet 5, medium effort, through Claude Agent ACP and the
  existing Claude Max login. Claude safe mode remained enabled. Codex froze the
  fixture and independently verified it but made no production edit.
- Frozen seed: 2/10 component checks passed and the production build was green.
  At 390 px the document was 1,080 px wide, exposed zero operable buttons, and
  removed both the node palette and Inspector. The immutable contract required
  named landmarks, native selected-state node buttons, visible status text,
  compact sheets, Escape/focus restoration, retained node selection, no page
  overflow, 44 px controls, and reduced-motion behavior.
- Dispatch truth: the first ACP attempt failed before file I/O with an expired
  Claude OAuth access token even though `claude auth status` still reported a
  logged-in Max account. One exact native `claude -p` health call refreshed the
  existing session; the repeated frozen SpagheDAG task then completed in one
  coding turn. The pre-dispatch 401 is an adapter-readiness failure, not a
  Sonnet implementation failure.
- Final evidence: the frozen suite passed 10/10 and then passed five more full
  repetitions; `vite build` passed. Only `src/App.jsx` and `src/styles.css`
  changed, with 141 insertions and 20 deletions. README, package, test, state,
  entrypoint, and dependency surfaces remained unchanged. Unified-diff digest:
  `3b232d8bbcf6aac6da171ec489c964d28c392287beaf4c9994ed7ee3fd342b91`.
- Browser evidence: at 390 px the measured document width was 375 within a
  390 px viewport; five meaningful buttons were visible; the selected Review
  gate survived sheet and viewport transitions; palette and Inspector exposed
  labelled dialog projections; the Inspector close control measured 44 x 44;
  Escape closed each sheet and restored focus to its exact opener. At 1,280 px
  the palette and Inspector were both visible, width matched the viewport, and
  the same Review selection remained projected. The retained 390 px proof is
  [`artifacts/dogfood-task6-390.jpg`](artifacts/dogfood-task6-390.jpg).
- ACP accounting: 18 reported input tokens, 15,329 output/reasoning tokens,
  context meter 51,989 / 1,000,000, and reported cost USD 0.4985055. Model-node
  duration was 157,459 ms; task elapsed time was 157,464 ms. The successful task
  emitted 109 durable events.
- Quality disposition: accepted on Sonnet's first dispatched coding turn with
  no Codex code repair. This is strong gross Codex-displacement evidence for
  medium-effort Sonnet on bounded React/CSS accessibility work with explicit
  semantic and visual acceptance. The result was materially faster, cheaper,
  and less event-heavy than the strict GLM protocol task.
- Product findings: configured/logged-in status is not sufficient provider
  readiness when a refreshable OAuth token has expired; a cheap non-mutating
  adapter probe would avoid a failed task admission. Claude's final-output
  projection also concatenated one progress fragment with the final summary
  (`Now build.Only`) without a separator, so progress-versus-final framing still
  merits a narrow normalization test.

## Result 07 — cross-format prompt and Skill dialect fidelity

- Routing: GLM 5.3 was the write-capable implementer; Claude Sonnet/medium was
  the deny-mode independent reviewer. The disposable fixture covered Codex,
  Claude command and Skill, Kimi command and Skill, and ZCode command and Skill
  through one provider-neutral renderer. The seed passed 1/18 tests. README,
  tests, package, graph, ignore file, and Git baseline were frozen before the
  first provider dispatch; only `src/renderExtension.js` could change.
- Reasoning-level evidence: GLM/medium performed eight read-only tool calls but
  exhausted the exact 8,192-output-token ceiling twice without an edit. Those
  two turns used 13,497/16,384 known tokens, took 417,860 ms, and emitted 4,902
  events. A fresh, otherwise identical GLM/low graph began using tools promptly
  and produced the working implementation. For this compact specification,
  lower reasoning was materially more effective than medium; retrying medium
  again would have been poor capacity routing.
- Low-reasoning implementation: the initial GLM turn passed the frozen 18/18
  suite. Two exact continuation turns received host counterexamples and
  repaired missing-position, declared-name, support-scope, and append-state
  behavior. Across those three low-reasoning turns GLM used 47,583/768 known
  tokens and 400,318 model ms. The task, including its first Claude review,
  emitted 3,250 durable events.
- Claude review truth: Sonnet twice inspected the real diff, reran 18/18, and
  returned a substantive score-1.0 pass with exact one-file/no-dependency
  evidence. Both typed examiner attempts nevertheless routed `unknown` because
  Sonnet prefixed the required `<assessment>` envelope with progress prose.
  The strict parser correctly refused to strip or reinterpret that prose.
  Claude used 16/3,196 known tokens and 44,059 model ms across the two reviews.
  This is useful semantic evidence plus a formatting-compliance failure, not a
  typed-gate pass.
- Verification caught what model agreement missed. The first eight host probes
  found Claude raw-append state, absent positional values, empty tool-policy
  arrays, non-Claude metadata, and invalid declared-name bugs. GLM's first
  repair report claimed all eight passed while three still failed; an external
  immutable probe made the remaining failures undeniable. A later 144-case
  differential matrix found indexed `$ARGUMENTS[n]` omissions and exposed a
  real SpagheDAG production defect: the shared Codex/Kimi-Skill/ZCode regex
  expanded the `$ARGUMENTS` prefix inside `$ARGUMENTS_FILE`. Codex supplied the
  final compact semantic repair and the server boundary fix, so this result is
  assisted work rather than complete Codex displacement.
- Final evidence: 18/18 frozen tests, 14/14 additional hostile/boundary probes,
  and 144/144 production-oracle cases passed in five complete repetitions.
  Immutable acceptance hashes remained exact; only `src/renderExtension.js`
  changed (362 insertions, 9 deletions); `git diff --check` passed. Unified-diff
  digest: `b54b2e3d564dac145d7892cb7dac9038fc62ee02af83182a8a0e8862e86e0d37`.
  The production regression, server typecheck, full 280/280 server suite, and
  production build are green.
- Product findings: reviewer prose before an otherwise valid typed envelope
  must remain a visible `unknown`; model self-reported probe results cannot be
  treated as evidence; and an ordinary follow-up queued to an examiner node
  can become durably blocked as `context_replay_unsupported`. Cancelling that
  item from another client did not terminate the attached CLI wait, whose
  subsequent Ctrl-C attempted a redundant cancel and received a revision
  conflict. The release audit fixed that edge: an exact matching
  `prompt-queue cancelled` event now terminates the observer as recoverably
  interrupted without issuing another cancel, interrupt, or stop; the full CLI
  suite passes 159/159.

## Result 08 — browser-assisted compact node workspace

- Routing: Kimi K3 256K/high was selected first because the repository and UI
  task fit the normal 256K lane and Kimi capacity was healthy; K3 1M was not
  justified. Its frozen task failed before the prompt with
  `mcp_adapter_admission_failed` while preparing the built-in browser MCP. The
  failure took 1,066 ms, used no reported model tokens, emitted 14 events, and
  changed no file. It is an adapter/browser-admission defect, not evidence
  against Kimi's coding quality.
- Escalation: Claude Sonnet/medium passed a cheap native readiness probe and
  implemented the same frozen task through Claude Agent ACP. The browser MCP
  was adapter-accepted as configuration, but Claude could not discover a
  browser or Playwright tool through it and used local Chromium via Playwright
  from its native harness instead. This still exercised real browser-assisted
  coding, but it does not prove provider-neutral browser-tool parity.
- Frozen defect: at 390 x 844 the Node library toggle reported pressed while
  the palette began below the viewport, so the control appeared inert. The
  acceptance test required mutually exclusive labelled compact sheets,
  independent desktop panels, 44 px dismissal controls, no horizontal
  overflow, initial focus, a contained Tab cycle, Escape dismissal, and exact
  opener-focus restoration. Existing tests, package/configuration, and the
  acceptance file were frozen before dispatch.
- First implementation passed the visual layout and deterministic suite, but
  the independent host audit found that modal focus remained outside the
  opened sheet and Tab was not trapped. The exact counterexample was returned
  to the same Sonnet session; its second turn added initial focus plus
  forward/reverse focus containment and retained exact Escape focus return.
  Codex supplied the counterexample and verification but made no production
  code edit.
- Final implementation: `GraphEditor.tsx`, `styles.css`, and the new pure
  `workspacePanels.ts` changed by 204 insertions and 25 deletions. Generated
  build state and ambient model artifacts were excluded. The frozen aggregate
  remained unchanged; the source unified-diff digest is
  `3845be6fca494ce100fd94f0da4af3425da8884885fc6f7d7e40487b81537028`.
- Deterministic evidence: the production web suite passes 138/138 and the
  production build passes, with only the existing bundle-size advisory. At
  390 x 844 the live application renders a 390 px-wide bottom sheet ending
  exactly at y=844, with a 44 x 44 close control, one dialog, one scrim, no
  horizontal overflow, and initial focus on `Close node library`. At
  1,440 x 900 the library (224 px), canvas (834 px), and Inspector (318 px)
  remain simultaneously visible with no modal or scrim. The retained mobile
  proof is [`artifacts/dogfood-task8-390.png`](artifacts/dogfood-task8-390.png).
- Capacity: the two successful Sonnet turns used 122 reported input tokens and
  44,313 reported output/reasoning tokens, approximately 540,927 ms of model
  time, 636,814 ms total elapsed including the host audit gap, and 525 durable
  events. Marginal subscription cost and in-app Codex verification usage are
  unknown rather than zero.
- Quality disposition: accepted after one exact Sonnet self-repair, with no
  Codex code repair. This is useful gross code-displacement evidence for
  Sonnet on browser-visible React/CSS work, but not a clean first-pass win.
  Product follow-up is narrower than the UI fix: built-in browser admission
  and discovery must be verified per ACP adapter before the router treats a
  provider as browser-qualified.
- Post-evaluation adapter disposition: a controlled Sonnet/low probe with
  session-scoped `settingSources: []` discovered and used the exact
  `mcp__spaghedag-browser__browser_navigate` and `browser_snapshot` tools to
  read the local fixture title and `ALPHA_BROWSER_OK` text. Kimi 0.37.2's ACP
  v2 path rejects stdio conversion and, even when HTTP configuration is
  accepted, does not register the client-supplied tools with its model engine.
  Production now fails that Kimi configuration before `session/new` with
  `mcp_adapter_configuration_unsupported` and truthful all-false adapter
  support instead of treating configuration acceptance as tool availability.
- Adjacent product finding: the development-browser console exposed an
  unrelated React maximum-update-depth loop in the new automation notification
  center. Its unread callback identity retriggered an effect that updated the
  parent and created another callback. The host fixed that release blocker by
  retaining the latest callback in a ref and notifying only when the unread
  count or overflow value changes. After the adapter-parity regressions, the
  final repository-wide gate is 579/579 tests (server 282, web 138, CLI 159)
  plus all three production builds.

## Result 09 — attributed GLM/Kimi proposals with Claude synthesis

- Routing: one visible Model Map ran `proposal-glm` on GLM 5.3/medium and
  `proposal-kimi` on Kimi K3 256K/high concurrently. Both lanes were
  read-only. A fixed Claude Sonnet/medium Synthesis Judge received the exact
  typed result list; only a typed `pass` could reach the GLM 5.3/medium
  executor. No Codex model participated in the graph.
- Frozen seed: 1/12 tests passed. The naive implementation sorted caller input
  in place, treated unknown cost as zero, returned no rejection evidence, and
  ignored qualification, latency, deterministic ties, and provider diversity.
  README, test, package, and graph hashes were frozen before provider dispatch.
- Admission finding and repair: the first preflight caught five host-authored
  data edges encoded as `kind:data` rather than `channel:data`; the compiler
  rejected the graph before model use. The first live attempt also showed that
  Model Map needed an explicit node-level `browserMode:off`, rather than relying
  on the task flag, to prevent heuristic browser MCP attachment.
- Kimi adapter finding and repair: Kimi 0.37.2 `plan` mode streamed
  intention-only Read calls, executed none, and produced no proposal. The ACP
  policy adapter had mapped SpagheDAG `deny` to `plan`. It now maps the
  distinctive Kimi mode set to `auto`, which permits safe reads while the host
  broker still rejects every escalation. A real deny-mode Kimi smoke read the
  exact README heading, emitted a terminal `completed` tool update, changed no
  file, and retained the same mode across restart. The focused tests, full
  server suite (280/280), typecheck, and build are green.
- Attributed proposals: GLM produced result
  `modelresult_1fcebbd6eb767f4797dc7aa0f86c9d6f56c4998a4c593b872772e7dd988c47a7`
  in 171,530 ms; Kimi produced
  `modelresult_764bfb080d252b0f917430fb4b903c9b7d394d6774a6a7c7f904acfde4965be9`
  in 202,988 ms. Both were `ok`, retained their exact source item, provider,
  model, effort, output, and duration, and entered the judge as immutable typed
  values.
- Cooperation evidence: GLM supplied the scoring/qualification implementation
  details but its proposed sample wrote a derived `score` onto caller-owned
  candidate objects. Kimi independently specified fresh wrapper/output
  allocation. Sonnet cited both exact result IDs, materially compared them,
  resolved the contradiction in favor of Kimi's non-mutating design, retained
  GLM's supported scoring details, and emitted a 0.95 `pass` with complete
  contribution records. This is concrete evidence that the attributed whole
  was stronger than the unreviewed GLM proposal; it is not a general claim that
  three-model routing always wins.
- Execution ordering: the judge completed before the verdict route, the
  verdict selected `pass`, and only then did the executor emit the run's sole
  edit call. Proposal tools were reads plus two denied Kimi attempts to run the
  baseline suite; Claude used no tool; no proposal or judge write occurred.
- Final evidence: only `src/selectModels.js` changed, with 197 insertions and
  11 deletions. The frozen suite passed 12/12 and five additional complete
  repetitions; `git diff --check` passed and every immutable hash remained
  exact. Unified-diff digest:
  `10544b58a7cdc64e4b7b1b063c7d5e2581a19ebf57467de2e7dad8e560061c3b`.
- Capacity and time: known usage was 14,641 input and 12,475 output/reasoning
  tokens across GLM and Claude. Kimi did not expose input/output usage, so its
  usage and marginal subscription cost remain unknown rather than zero. The
  complete task took 311,176 ms and emitted 3,207 durable events. GLM proposal,
  Kimi proposal, Claude judge, and GLM executor durations were 171,527,
  202,986, 49,268, and 58,898 ms respectively; the proposal durations overlap.
- Quality disposition: accepted without Codex code repair. This is a gross
  Codex-displacement success and the first direct proof of useful
  multi-provider synthesis in the RC set. It is more expensive than a single
  lane, so the routing policy should require ambiguity, independent value, and
  an attribution-closed judge rubric before selecting it.
- Remaining product truth gaps: Kimi ACP usage is unavailable; its denied Bash
  attempts surfaced only `Internal error` instead of a clear policy reason;
  and task-level browser-off does not visibly override a Model Map node's
  heuristic browser decision. These must not be misclassified as model-quality
  failures or zero usage.

## Stop rule

Do not claim a Codex-savings percentage until all ten tasks have passed or have
an explicit failed/escalated disposition. Report both gross displacement and
the Codex capacity spent on baselines, verification, and repair. A cheaper run
that needs expensive repair is not a saving.

All ten RC workloads now have an explicit accepted or escalated disposition,
and the ledger proves useful gross displacement by GLM, Kimi, and Claude plus
one stronger attributed multi-provider synthesis. It still does **not** prove
a net savings percentage: in-app Codex coordination/verification usage was not
available as task-level telemetry, and the capacity spent constructing
SpagheDAG is product-development cost rather than displaced coding work.

The next decision is therefore a feature freeze and a forward-use pilot, not
another parity tranche. Run five ordinary tasks from external user projects
with acceptance criteria written before routing. Record provider capacity
before/after, known usage, wall time, operator intervention, Codex repair, and
verified outcome. Continue investing only if the pilot shows a clear reduction
in scarce Codex usage without a material quality or usability regression. If
it does not, keep the existing Wiffletree available but return to the native
harnesses instead of spending more capacity trying to justify sunk cost.
