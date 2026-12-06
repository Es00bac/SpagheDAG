# SpagheDAG

SpagheDAG is a local visual programming environment for coding-agent
orchestration. It unifies existing paid Codex, Claude, Kimi, and GLM access
without turning those subscriptions into a new metered API bill.

The official [`@agentclientprotocol/sdk`](https://github.com/agentclientprotocol/typescript-sdk)
is the protocol chassis. Vendor ACP adapters remain responsible for vendor
authentication and agent behavior. SpagheDAG owns the durable layer the
vendor harnesses do not share: graph routing, failover, approvals, event
history, native-session resumption, concurrency/quota control, browser tools,
and isolated fanout workspaces.

`acpx` is an architectural reference and interoperability target, not the
state owner. SpagheDAG talks ACP directly so its event log, task identity,
and routing graph remain stable if a pre-1.0 convenience runtime changes.

## A programmable cognitive whiffletree

A [whiffletree (or whippletree)](https://en.wikipedia.org/wiki/Whippletree_%28mechanism%29)
is a nested linkage that distributes one applied load across several branches
and equalizes their contribution. That is a useful physical metaphor for what
SpagheDAG does with cognitive work: one task can be divided among different
models, providers, reasoning levels, and purpose-specific subloops, then
examined and recombined into a stronger result.

SpagheDAG is not merely a passive load balancer, though. It is a
**programmable cognitive whiffletree**. Typed values and work lists travel
through visible nodes; predicates decide which branches run; contextual memory
changes the leverage given to each model; bounded loops may create and drain
smaller situational work plans through visible authored loop regions; and
judges can select, rank, or synthesize the outputs. Capacity, learned fit,
uncertainty, cost proxies, and operator policy
can rebalance the linkage at each explicit routing boundary. The node canvas is
the program: orchestration behavior should not depend on invisible host logic
that an operator cannot inspect, edit, or replay.

The metaphor deliberately rejects a permanent hierarchy in which one
"smartest" model directs a set of interchangeable cheaper helpers. Different
models can carry more of the load for different project areas, modalities, or
kinds of reasoning—for example implementation, visual analysis, long-context
synthesis, or adversarial security review—and those strengths can overlap.
SpagheDAG should combine those perspectives when doing so improves the result,
learn from attributed outcomes, and spend scarce high-capacity usage where it
adds the most value. The goal is the best defensible result in the least time
and at the lowest practical cost, with every routing and synthesis decision
visible in the flow.

## What works

- Native, subscription-preserving ACP sessions for:
  - Codex through ChatGPT login
  - Claude through the local Claude Max login (Anthropic API variables are removed)
  - Kimi through `kimi acp` and the Kimi Code membership
  - GLM through `glm-acp-agent` and a Z.AI Coding Plan key
- A compiled visual routing language, not only a pipeline editor. Control
  travels through top/bottom ports while typed `text`, `number`, `boolean`,
  lists, envelopes, assessments, model-fit snapshots, model results, and
  syntheses travel through left/right ports. Structured loop regions have
  named entries and exits, finite guards, nested break/continue targets, and
  purpose-specific loop plans. Task profiles, live provider state,
  deterministic fact gates, model-backed rubric examiners, contextual model
  ranking, bounded model-map fanout, attributed synthesis judges, durable
  memory, reflection, failover, and merge are composable on the same canvas.
  Admission rejects ordinary back-edge cycles, multiple routes on one
  single-route output, and Merge shapes that cannot prove convergence of at
  least two branches owned by one Fanout; the saved diagram cannot quietly
  mean “take the first edge” at runtime.
- An `Adaptive Whiffletree` default flow that makes the orchestration legible
  as a program: it seeds and drains a typed work queue, tests explicit loop
  conditions, ranks models from contextual memory, maps work over as many as
  three visible model lanes, synthesizes attributed results, and runs a nested
  review-and-escape loop before committing the next queue version. Clickable
  stage summaries focus the canvas on the real nodes responsible for each
  decision. `Adaptive Long Horizon` remains available as a simpler alternative.
- Structured dependency plans for complex tasks. Ready low-complexity work is
  executed before deeper work; planner-declared read-only peers may run in
  parallel, while shared-workspace writes remain serialized. Ambiguous tasks
  can also get independent, read-only solutions from different provider
  families followed by a different-provider synthesis judge.
- Continuous, conservative routing learning. Every model execution records
  mechanical outcome, latency, token use, reasoning level, selection rationale,
  task category, project area, and workflow stage; occasional independently
  judged side-by-side runs add quality evidence only when uncertainty, a close
  model fit, task stakes, and comparison cooldown make the extra cost useful.
  Learned score changes are capped at ±8, cross-project and neighboring-area
  evidence are discounted hierarchical backoffs, old evidence decays, and no
  model is ever removed from the eligible exploration set. Reliability and
  judged quality remain separate signals, with uncertainty and sample size
  exposed to the operator. A task freezes a stable learning-project identity:
  fanout worktrees and exact-boundary task forks keep learning under the parent
  project while their physical worktree paths still classify the correct code
  area. Moving unrelated work into a different checkout therefore cannot
  silently merge its competence evidence.
- An Obsidian-like **Memory** workspace for project/global notes, model
  insights, comparisons, decisions, lessons, and periodic reflections. Records
  are editable, confidence-labelled, tagged, linkable, pinnable, archivable,
  searchable, and backed by SQLite. Generated records consolidate by a
  conservative structured/lexical match: repeated evidence increments outcome
  tallies and adds dated, run-linked addenda instead of generating duplicate
  notes. Its Model fit view exposes exactly what the router observed, why a
  model and reasoning level were selected, and how much that evidence can
  affect a route.
- Bounded independent verification/revision waves. Verification feedback can
  trigger a newly scored implementation pass instead of returning a static
  one-shot answer.
- Structured ACP streaming: messages, reasoning, plans, tool calls, terminal
  output, diffs, usage, vendor metadata, and backend logs.
- Human approval pauses in the web UI and TUI. `ask`, `allow`, and `deny` are
  mapped onto each adapter's advertised modes before a turn begins. Host-side
  file writes and non-read-only terminal calls are also brokered so a permissive
  vendor mode cannot silently bypass the selected policy.
- A task-first coding-agent UI with durable, searchable project-grouped task
  history; operator titles; pin, archive/restore, and versioned export actions;
  a chronological transcript; coalesced reasoning; live tool cards; inline
  approvals; route and context status; Markdown output; a follow-up composer;
  and a separate visual workflow editor.
- Harness-parity composer chrome around one primary input. Compact chips keep
  task state, active work, elapsed time, queued prompts, pause, and blocked
  admission visible beside exact pause/interrupt controls. Queue and same-turn
  steer remain distinct operations; flow, reasoning posture, and
  Plan/Ask/Auto/Full permission choices sit with the send action; persistent
  drafts, `@` context, skills/commands, uploads, and frozen extension choices
  remain part of the same submission. This is interaction parity, not a claim
  that every provider exposes identical native control.
- A synchronized **Live Task** canvas projection: the exact durable event path
  lights authored nodes/edges; nested loop breadcrumbs retain activation and
  iteration IDs; committed Loop State shows identity/hash and only exposes a
  value when matching evidence exists; named break/continue/unwind decisions
  remain selectable; and recovery is labelled conservatively without
  fabricating an unavailable checkpoint guarantee.
- Shared typed prompt context across web, TUI, and headless clients. Project
  files, bounded folder manifests, Git diffs, managed uploads, and prior or
  current task events are frozen as immutable, hashed snapshots. Web provides
  `@` search, drag/drop, clipboard media, and a context ledger; TUI and CLI
  provide root-safe attachment commands/flags. Each model node records whether
  it received embedded text, verified native media, a resource link, or a
  bounded fallback.
- First-class provider-neutral persistent instructions. User, project-root,
  and nested `AGENTS.md`/SpagheDAG instruction files are discovered with
  deterministic precedence, symlink-safe project containment, UTF-8 and size
  limits, durable warnings, and full SHA-256 provenance. The ordered stack is
  frozen at task start, explicitly prefixed once for every Codex, Claude,
  Kimi, GLM, or Kimi API dispatch, and reused unchanged by continuations.
  Web, TUI, and headless clients can inspect the exact content and every
  color-coded `instruction-delivery` record rather than relying on opaque
  vendor ambient behavior.
- A provider-neutral **Skills & Commands** compatibility layer for reusable
  workflows. SpagheDAG discovers its native format plus Codex, Claude Code,
  Kimi Code, and ZCode Skill/command layouts; keeps duplicate short names
  distinct behind stable IDs; validates trust, containment, UTF-8, arguments,
  and bounded resource manifests; and freezes the exact selected bytes before
  dispatch. Explicit selections and a conservative, bounded implicit policy
  work across web, TUI, headless, fixed/adaptive nodes, and continuations.
  Teal catalog/invocation events expose the source, hashes, activation reason,
  provider/model/effort, budget omissions, support level, and whether
  vendor-ambient behavior is controlled instead of pretending every adapter is
  identical. Claude ACP receives an explicit empty filesystem-setting source
  list on every new, loaded, or resumed session, excluding ambient Claude
  instructions/plugins/hooks while preserving the task-frozen session MCP;
  other ACP harnesses stay visibly uncontrolled until an equally strong
  isolation boundary is proven.
- A durable provider-neutral **MCP registry** for user- and project-scoped
  STDIO, HTTP, and SSE servers. Credentials are stored only as host-environment
  references; enabled or explicitly selected servers bind the exact catalog
  digest at task admission; the resulting catalog is frozen with the task and
  can be narrowed per model-like graph node. Web, TUI, and headless clients
  share the same stable IDs, revision-checked mutations, task snapshot, and
  cyan `mcp-session-configuration` evidence. The evidence distinguishes static
  readiness and adapter acceptance from live server health or tool-policy
  enforcement, which v1 does not claim.
- A provider-neutral **plugin and lifecycle-hook plane**. Bounded
  local Codex, Claude, Kimi, ZCode, and native plugin directories can be
  inspected without running them, copied into immutable content-addressed
  revisions, enabled or deleted with exact replay-safe commands, and reviewed
  for exact hook-definition trust. Capture rejects links, hardlinks, special
  files, root/directory replacement races, secrets, unsafe paths, and resource
  limit violations. Supported Skill, saved-command, and MCP components are
  normalized at install time, reverified at task admission, and materialized
  as owned entries in the existing frozen extension and MCP catalogs. Fresh
  tasks select no plugins, all enabled plugins, or explicit stable plugin IDs
  with an exact catalog digest; continuations, forks, context replay, and
  exports retain that snapshot without hot reload. Web, TUI, and headless
  clients distinguish installed, enabled, trusted, materialized, admitted,
  session-configured, planned, and activated state. Inspection, installation,
  enablement, selection, and trust remain inert. A supported lifecycle boundary
  can execute only a trusted hook from the fresh task's immutable plan, through
  a durable no-replay-after-dispatch journal. Exact host prompt, permission,
  file/terminal, stop, and subagent boundaries are distinguished from
  provider-native observation and unsupported managed-MCP/compaction paths.
  Required uncertainty visibly blocks for task-stop-only resolution;
  automation-origin hooks and hot reload remain unsupported.
- **Reusable Agent Profiles** with immutable user/project revisions and
  read-only normalized plugin imports. An exact profile revision mounts on one
  visible Model or Review lane; task admission freezes only control-reachable
  mounts, requirements may narrow but never expand frozen extension/MCP
  authority, and durable binding/result evidence identifies the actual route
  and handoff. Parallelism remains an authored Fan-out—profiles never create
  hidden child tasks, branches, or background workers. See
  [`docs/AGENT_PROFILES_V1.md`](docs/AGENT_PROFILES_V1.md).
- Durable trusted projects with canonical, immutable roots. The web workbench
  can register and select a project; the CLI provides `project list`, `project
  add`, `project use`, and `--project`; and the TUI provides `/projects` and
  `/project`. New web tasks, its Files/Git/Terminal tools, and resumed turns do
  not silently fall back to SpagheDAG's own source directory.
- First-class development tools in the web workbench: a workspace-confined
  file tree and source/image viewer, Git status with staged/working/untracked
  per-file patches, process-local full PTY terminal sessions, and an isolated embedded Chromium
  browser with persistent tabs, a viewport that follows the workbench size,
  direct click/keyboard/paste/scroll control, an element picker, selector and
  accessibility context, page text, and captured console output. Selected DOM
  context can be inserted directly into the task composer.
  These are operator surfaces in addition to the filesystem, terminal, diff,
  and capability-gated browser tools available to ACP agents. Browser MCP
  support is adapter-specific: Claude's isolated session path is verified with
  the task-frozen Playwright tools, while current Kimi ACP v2 does not
  materialize client-supplied MCP servers and is rejected before session
  admission. A configured browser is never presented as proof that every
  vendor session can control it.
- Durable SQLite/WAL task events and native ACP session identities, plus a
  versioned `spaghedag.task-events` v1 envelope with stable event, task, turn,
  parent, and sequence identities. Versioned full-transcript task bundles and
  legacy JSON run exports remain available for backup and compatibility.
- A terminal delivery axis separate from process status: `delivered`,
  `advisory`, or `needs_operator`, with the host's mutation/terminal/tool-call
  evidence retained on the run. A blocking operator decision has highest
  precedence; a graph-recorded delivered loop exit with mutation evidence
  outranks an older planning-time advisory assessment; and artifact-shaped
  prose with no mutation cannot become delivered. Unit fixtures and a
  real-engine, temporary-workspace end-to-end suite pin that precedence. The
  live acceptance gate remains pending, so an outcome badge is still evidence
  classification rather than a claim that an artifact-specific test or browser
  check ran.
- Code-owned builtin flows register their structural digest in the durable
  revision ledger at startup under a distinct deploy author. An unchanged
  release appends nothing; a changed builtin appends one release boundary, so
  staleness and delivered-rate evidence do not silently cross code revisions.
- Durable `spaghedag.task-commands` v1 receipts for start, continue, stop,
  verified scheduler recovery, approval decisions, rename, pin, archive, and
  restore. The same command boundary now owns immutable FIFO follow-ups,
  exact-turn interruption, host-bound goals, isolated latest-boundary task
  forks, and manual context revisions. Every mutation carries
  a stable command ID, actor, and expected task revision. The web and CLI/TUI
  write a local outbox before dispatch, reconcile ambiguous delivery by the
  original ID, and never silently retry model or tool work.
- Host-owned durable **Automations** for one-time and recurring coding work.
  Definitions use immutable revisions, explicit IANA time zones and DST
  semantics, deterministic occurrence IDs, bounded misfire handling, and
  visible non-overlap/coalescing policy. Each occurrence links to an ordinary
  task or exact queued turn; history, execution-versus-verification outcome,
  needs-attention state, and an in-app notification inbox survive restart.
  Web, TUI, and headless clients share replay-safe create/update/pause/resume,
  Run now, cancel, history, wait, and notification controls. V1 deliberately
  requires the local server to remain running, defaults fresh work to a shared
  read-only workspace, denies unattended approvals, and does not claim cloud
  scheduling, external notification delivery, or safe unattended writes.
- Conservative task-bound Git mutation and file checkpoints. The server/web
  workbench support stage, unstage, immutable discard previews with exact
  effects and typed confirmation, noninteractive plumbing commits that invoke
  no Git hooks, signing, or editor,
  and layered index/worktree/untracked snapshots with restore-files previews.
  A durable project lease serializes tasks sharing one workspace; successful
  effects, task revision, audit event, receipt, and lease release settle
  atomically. Detected Git filter attributes fail closed instead of executing
  repository clean/smudge/process programs.
- Sequence-cursor WebSocket streams with reconnect/backoff and duplicate
  suppression in the web, TUI, and headless clients. `--json` emits validated v1
  envelopes; `--json-legacy` retains the prior raw stream explicitly. Follow-up
  turns can resume the same fixed or adaptively selected native model session
  after a server restart. A sequence-addressed event endpoint supports bounded
  client caches and exact on-demand transcript drill-down.
- Conservative crash recovery for the provable pure-host scheduler subset.
  Linear transforms and structured language-v2 loops persist their worklist,
  cursor, lexical loop stack, activation/iteration identities, typed
  loop-carried state, outputs, event cursor, and node boundaries atomically.
  After interruption the Runtime Audit exposes the verified frontier, and
  `task.recover` resumes the same generation without repeating completed
  nodes or resetting bounds. Model, adaptive, model-map, synthesis, fanout,
  approval, continuation, or other effect-bearing frontiers remain explicitly
  unavailable or `needs_operator`; this is not whole-graph recovery.
- A durable session control plane shared by web, TUI, and headless clients.
  Prompts enqueue into an immutable FIFO with exact item/turn ownership;
  admission can pause without stopping the current turn; interrupt targets one
  active turn and preserves the queue. Host-owned goals retain budgets,
  evidence, and verification. Conversation checkpoints create an isolated
  child task/worktree at the exact latest completed boundary. Manual context
  compaction preserves the transcript, structurally verifies its source and
  summary hashes, and starts a fresh controlled replay. Exact same-turn steer
  is a separate durable control: web, TUI, and headless clients target one
  authoritative live turn and node, and never translate a rejected or
  uncertain steer into a queued prompt. Immediate injection is currently
  enabled only for the pinned stock Claude ACP adapter whose `promptRequired`
  contract has been audited fail-closed; other adapters report unsupported.
  Artifact goals can issue a bounded same-session continuation to an execute
  lane that stopped without mutation; exhaustion becomes `needs_operator`.
  Default follow-ups prefer write-capable seats, and a stale non-resumable
  session becomes an explicitly framed fresh mission rather than a silent dead
  queue. General background goal auto-drive, automatic compaction,
  shared-writable fork, and combined conversation/file rewind remain
  deliberately unsupported.
- Immutable execution generations, hashed observational checkpoints, and
  deterministic effect transitions for brokered ACP file writes and mutating
  terminal starts. Unsupported scheduler checkpoints remain
  `restorable: false`; dispatched ambiguity survives as `needs_operator` and
  is never presented as safe to replay.
- Per-provider concurrency queues and durable quota cooldowns that feed normal
  graph limit/failover edges.
- Optional isolated Playwright MCP browsing for capability-qualified ACP nodes
  (`headless` or a separate headed window).
- Bounded Fan-out with an explicit `maxParallel` and `fail_fast` or
  `collect_all` settlement policy. Optional detached Git worktrees isolate
  branches; requested isolation fails closed if a clean worktree cannot be
  created and never silently runs in the shared workspace.
- One production process serving REST, WebSocket, and the built web UI.
- Ink TUI and pipe-friendly headless CLI.

## Usable alpha boundary

This is the recommended point to stop expanding features and begin using
SpagheDAG as a local alpha. You can register multiple trusted projects, switch
between them without mixing drafts or context, start tasks, inspect durable
output and the synchronized live flow, enqueue follow-ups, pause future queue
admission while the current turn continues, interrupt one exact turn, close
the server, and later resume the native Codex, Claude, Kimi, or GLM session.
Those four provider paths and restart continuations are exercised against the
installed harnesses, not only mocks.

This boundary is also a feature freeze for the original conservation goal.
The next evidence should come from five ordinary external-project tasks, not
another parity tranche. The binding five-task procedure and acceptance gate are
in [`docs/PILOT_PROTOCOL.md`](docs/PILOT_PROTOCOL.md); the evidence behind the
stop rule remains in
[`docs/DOGFOOD_EVALUATION.md`](docs/DOGFOOD_EVALUATION.md).

The 2026-08-22 AdamOnline benchmark is recorded in
[`docs/BENCHMARK_SOLAR_SYSTEM.md`](docs/BENCHMARK_SOLAR_SYSTEM.md). It produced
substantial artifacts but no honest end-to-end delivery: the strongest run
mutated the workspace and exited its execution loop through `delivered`, was
mis-stamped `advisory`, and still retained a browser module-resolution defect
that its model examiner did not catch. The delivery-precedence contract above
addresses the accounting error, not the missing browser verification.

The embedded Chromium browser is fully usable by the operator while the server
is running, including tabs, navigation, page text, DOM selection, and captured
console output. Browser-compatible ACP adapters can also receive isolated
Playwright MCP tools and produce screenshots/artifacts. Claude is verified
through an ambient-isolated session configuration; Kimi ACP v2 is explicitly
capability-gated because its current engine does not expose client-supplied MCP
tools to the model. Cross-adapter agent control is therefore still partial
rather than assumed from configuration. The browser process and live tabs are
intentionally not restored after a server restart. Durable task history and browser artifacts
remain, but a new browser session must be opened.

The alpha boundary is intentionally honest: queue pause is not provider pause;
same-turn steer is narrower than universal provider parity; effect-bearing
model/fanout graphs are not blindly replayed after a crash; durable child-agent
Tasks/transcripts, managed-MCP and compaction hook dispatch, plugin hot reload,
browser/PTY process restoration, cross-adapter browser parity,
automatic goal drive, and automatic compaction remain later work. None of
those are silently simulated. See
[`docs/FEATURE_PARITY.md`](docs/FEATURE_PARITY.md) for the continuing parity
backlog.

The goal-continuation, executor-targeted reply fallback, blocked-queue
rendering, builtin-revision registration, and delivery-precedence round has
cleared its local integration gate: 398 server tests, 226 web tests, and 201 CLI
tests, plus all three production builds. One server test remains intentionally
skipped because it requires a live stock-Claude harness. This establishes the
tested contract, not live acceptance: one real artifact task plus a mid-run
follow-up must still produce aligned workspace, examiner, evidence, and outcome
truth before the round is called live-proven.

## Start it

```bash
npm install
npm run build
npm start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173), or run:

```bash
npm run spaghedag
```

For development, `npm run dev` starts the Fastify server and Vite dev server.

## Build and use a routing program

For a field-by-field account of the canvas, handles, compiler, execution
semantics, every node type, adaptive routing, learning, and current caveats,
see [`docs/NODE_LOGIC_SYSTEM.md`](docs/NODE_LOGIC_SYSTEM.md).

1. Open **Flows**. The preset gallery explains the usage, pace, learning mode,
   best-fit workload, and actual stage sequence for each policy before you load
   it. The initial `Adaptive Long Horizon` canvas recalls contextual evidence,
   compares models only when the value estimator recommends it, branches on
   task complexity without privileging a provider, and converges on durable
   reflection.
2. Drag nodes from the categorized library. Connect square control ports
   vertically and colored typed-value ports horizontally. Incompatible types,
   occupied inputs, missing required inputs, data cycles, and unreachable
   stages appear in the compiler panel; a graph with errors cannot run.
3. Select a node to configure its provider/model/reasoning level or its value,
   comparison, Boolean operation, switch cases, memory scope, experiment value
   threshold/cooldown, reflection cadence, concurrency, permissions, and browser
   policy. Select an edge to configure success/limit/fail behavior.
4. Save the graph, return to **Tasks**, choose it beside the composer, select or
   register a trusted project, and send a task. The run transcript shows resolved values
   and every branch decision alongside agent reasoning, tools, diffs, and
   approvals.

`Task Profile` derives stable task facts. `Provider State` samples active work,
queue depth, capacity, and cooldown status again whenever execution reaches a
`Branch` or `Switch`; long-running workflows therefore react to availability
at the moment a decision is made. The `Adaptive` node is the higher-level
capability scheduler for stages that should be selected dynamically rather
than assigned to a fixed model. `Memory Recall` exposes preferred model,
confidence, comparison value, and supporting evidence as typed graph data.
`Model Experiment` can measure planning, implementation, or verification with
read-only independent candidates, and runs automatically only when configured
information value warrants it. `Memory Write` persists an upstream result, and
`Reflection` periodically turns accumulated evidence into a small set of
editable, confidence-labelled records.

Open **Memory** to inspect or correct what the system learned. The Library is
the durable project knowledge base; consolidated records show occurrences,
success/failure/neutral tallies, a smoothed outcome estimate, and the complete
addendum history. Model fit is a contextual capability ledger keyed by model,
task category, project area, stage, and reasoning level. It shows exact versus
backoff samples, a reliability interval, judged quality, confidence, latency,
token use, the bounded routing adjustment, and recent selection provenance.
Human edits remain first-class records rather than hidden prompt state.

### Persistent instructions

Put user-wide instructions in either of these files (under
`$SPAGHEDAG_CONFIG_HOME/spaghedag`, `$XDG_CONFIG_HOME/spaghedag`, or
`~/.config/spaghedag`):

```text
AGENTS.md
INSTRUCTIONS.md
```

For a trusted project, SpagheDAG then applies these sources from broadest to
most specific:

```text
.spaghedag/INSTRUCTIONS.md
AGENTS.md
AGENTS.override.md
path/to/AGENTS.md
path/to/AGENTS.override.md
```

Nested files apply only beneath their directory. New tasks capture the stack
once; editing a source later does not retroactively change a running task or
its continuations. Open the task's **Instructions** tab to inspect precedence,
scope, hashes, limits, warnings, content, and per-model delivery evidence. In
the TUI use `/instructions` and `/instruction <index|id>`; in the CLI use
`spaghedag task instructions RUN_ID` or add `--json` for the exact v1 wire.
Legacy tasks explicitly show that no frozen snapshot can be proven.

### Skills and saved commands

Open **Skills & Commands** in a task's Context workspace to search the live or
task-frozen catalog, disambiguate duplicate names, inspect safe provenance and
support resources, stage explicit invocations, and choose whether host-side
implicit selection is allowed for that turn. Type `@name` or a leading
whitespace-free `/name` to open the picker, select the exact entry, then edit
its staged chip's raw arguments; the durable command stores the canonical
extension ID and raw arguments, not an ambiguous short name.

Native project entries live under `.spaghedag/skills/<name>/SKILL.md` and
`.spaghedag/commands/*.md`. Compatibility discovery also understands the
documented Codex `.agents/skills` and legacy prompts, Claude, Kimi Code, and
ZCode Skill/command locations. User and administrator locations are supported
as well. A live catalog is only a preview: task admission captures a bounded,
content-addressed catalog, and every later continuation resolves against that
same snapshot. Editing or deleting a source cannot silently change the active
task. Duplicate aliases are never merged or resolved by precedence; select the
displayed stable ID.

The flow inspector can mount up to 16 canonical extension IDs on a model-like
node, bind an inert raw argument string to each mounted ID, and set its implicit
policy to inherit, allow, or deny. Turn-level and node-level choices are
combined once per dispatch, with a node's explicit arguments overriding the
same turn-global selection only for that node and duplicate bodies removed.
The timeline records catalog preparation and every
prepared/delivered/completed/failed invocation.

Selecting an entry never runs a bundled script and script bytes are not placed
in the frozen model payload. This is not a filesystem sandbox: an ACP or legacy
coding harness operating in the project may still reach a live script as an
ordinary file through its normal tools and permission mode. Tool restrictions
declared by imported formats are therefore audit metadata in v1, never grants,
preapprovals, or an enforcement claim. Vendor harnesses can also apply their
own ambient configuration. Claude ACP removes any inherited safe-mode flag and
sends `_meta.claudeCode.options.settingSources: []` on every session boundary,
so filesystem settings and their user/project instructions, plugins, hooks,
Skills, and MCP do not widen the task, while the exact client-provided session
MCP remains available. Delivery events label that boundary as
controlled for Claude and uncontrolled for adapters without a proven
equivalent. Plugin-owned Skills, commands, and MCP entries can join a new
task's frozen catalogs through exact plugin selection. Trusted hooks can also
join the immutable task plan and execute at the explicitly supported host
lifecycle boundaries, with durable activation/run/decision evidence and no
automatic replay after subprocess dispatch. Provider-native tools remain
observation-only; managed MCP and compaction hooks, durable child-agent
Tasks/transcripts, MCP OAuth, live health/tool enumeration, host-enforced MCP tool policy,
mid-turn model-driven Skill loading, and explicit catalog refresh remain
future extension-plane work.

Secure capture currently requires a host descriptor-link filesystem such as
Linux `/proc/self/fd` or a working `/dev/fd`. On hosts without either, the
catalog fails closed as empty with `EXTENSION_SECURE_CAPTURE_UNAVAILABLE`
instead of weakening symlink-race containment; native Windows handle support is
not yet implemented.

### Built-in workflow policies

| Preset | What it does | Use it for |
|---|---|---|
| **Adaptive Long Horizon** | Selective comparison, a complexity branch, dependency-aware planning, adaptive execution, verification, and reflection | Mixed or evolving work whose difficulty is not known up front |
| **Balanced Delivery** | Selective evidence gathering plus a two-wave adaptive team and risk-based independent review | Everyday features, bugs, refactors, tests, and docs |
| **Parallel Deliberation** | Three provider-diverse read-only proposals, a different-provider judge, then one executor | Ambiguous designs, migrations, and difficult investigations |
| **Maximum Confidence** | Forced planning and final-audit comparisons around three deep revision waves; reflects every run | High-stakes architecture, security, and expensive-to-reverse changes |
| **Efficient Throughput** | Complexity-gated single-lane execution, no side-by-side comparisons, sparse reflection | Queues of routine or mechanical work |
| **Provider Resilience** | Provider-neutral live replanning, serial-safe fallback, and extra recovery waves | Quota pressure and intermittent provider availability |
| **Direct Model** | Exactly one explicitly selected model; no routing, comparison, verification, or reflection | Manual experiments and known-model tasks |

All multi-model policies re-score the complete configured model set for every
stage. The presets change orchestration behavior, not a permanent provider
hierarchy. The legacy template id `claude-down` is retained for script
compatibility, but its policy is now the provider-neutral **Provider
Resilience** workflow.

## Authentication

SpagheDAG intentionally delegates login to the installed vendor harnesses.

| Backend | ACP engine | Paid access used |
|---|---|---|
| Codex | `@agentclientprotocol/codex-acp@1.6.2` | existing ChatGPT/Codex login |
| Claude | `@agentclientprotocol/claude-agent-acp@0.70.0` | existing Claude Max login |
| Kimi | `kimi acp` | existing Kimi Code login |
| GLM | `glm-acp-agent@1.6.0` | `glm.apiKey` in `data/config.json` |

The model and reasoning menus come from the installed harness capability
catalog rather than a global effort list: Claude exposes
`low/medium/high/xhigh/max`, Codex adds `ultra`, Kimi exposes
`low/high/max`, and GLM exposes `minimal/low/medium/high/xhigh/max`.

Codex and Claude adapter processes are launched without ambient vendor API
keys. Kimi is launched without Moonshot/Kimi API-key overrides. This prevents
an existing subscription login from silently becoming metered API traffic.
Claude additionally receives an empty `settingSources` list at every ACP
session boundary so frozen SpagheDAG instructions and catalogs are not silently
widened by local Claude configuration, while task-frozen MCP remains usable.

`kimi-api` remains available as an explicitly selected legacy model transport;
it is not an ACP agent and is never substituted for `kimi acp` automatically.

Example `data/config.json`:

```json
{
  "glm": { "apiKey": "..." },
  "kimi": {},
  "defaults": { "timeoutSec": 1800 }
}
```

## CLI

```text
spaghedag
spaghedag project add /repo "My project"
spaghedag project use "My project"
spaghedag -p "fix the failing test" --model codex:gpt-5.6-sol --effort high --project "My project"
spaghedag -p "review this change" --model glm:glm-5.3 --project "My project" --file src/router.ts --git-diff .
spaghedag -p "implement the mockup" --model codex:gpt-5.6-sol --project "My project" --image ./mockup.png
spaghedag -p "inspect example.com" --model claude:sonnet --browser headless --project "My project"
printf '%s\n' "implement this" | spaghedag --prompt-stdin --graph balanced-production --approval allow --project "My project" --output final
spaghedag --resume RUN_ID
spaghedag --resume RUN_ID -p "continue from the last result"
spaghedag --resume RUN_ID -p "do this after the active turn" --queue
spaghedag --resume RUN_ID -p "queue this and wait for its exact result" --queue --wait
spaghedag task queue list RUN_ID
spaghedag task queue RUN_ID -p "run this next" --node NODE_ID
spaghedag task queue cancel RUN_ID QUEUE_ITEM_ID
spaghedag task queue pause RUN_ID
spaghedag task queue resume RUN_ID
spaghedag task interrupt RUN_ID TURN_ID
spaghedag task goal show RUN_ID
spaghedag task goal set RUN_ID "Ship the verified change" --max-turns 12 --verification required --criterion "tests pass"
spaghedag task lineage RUN_ID
spaghedag task fork RUN_ID --at-turn TURN_ID --workspace git-worktree --goals active
spaghedag task context RUN_ID
spaghedag task compact RUN_ID "Verified summary for the next fresh replay"
spaghedag task list "reconnect" --project "My project"
spaghedag task rename RUN_ID "Reconnect investigation"
spaghedag task pin RUN_ID
spaghedag task archive RUN_ID
spaghedag task restore RUN_ID
spaghedag task recover RUN_ID
spaghedag task instructions RUN_ID
spaghedag task instructions RUN_ID --json
spaghedag skills list --project "My project"
spaghedag skills detail EXTENSION_ID --project "My project"
spaghedag commands list --project "My project"
spaghedag task skills RUN_ID
spaghedag task extension RUN_ID EXTENSION_ID
spaghedag task invocations RUN_ID
spaghedag -p "review this" --project "My project" --skill EXTENSION_ID
spaghedag --resume RUN_ID -p "apply the plan" --command EXTENSION_ID --command-arg "EXTENSION_ID=target=src"
spaghedag task export RUN_ID ./reconnect-task.json
spaghedag command status COMMAND_UUID
# Explicitly retry an ambiguous operation with its original durable identity:
spaghedag --command-id COMMAND_UUID --resume RUN_ID -p "continue from the last result"
```

Headless flags:

- `--model provider:model` or `--graph id-or-name`
- `--effort level` with `--model`; the level is validated against that exact
  model profile before a task is created
- `--project id-or-name`, or explicit ad-hoc `--cwd directory`
- `-p text` or explicit `--prompt-stdin`; stdin is never consumed implicitly
- `--resume run-id` to attach without mutation, or
  `--resume run-id -p text [--node node-id]` to enqueue and wait when the task
  is idle. An already-active task requires explicit `--queue`; add `--wait` to
  wait only for that queue item's admitted `turnId` and matching `turn-end`
- `--queue` makes the durable enqueue receipt the operation; without `--wait`
  it returns immediately, and with `--wait` it follows only that item
- `--approval allow|ask|deny` (default `allow` for non-interactive compatibility)
- `--browser off|headless|headed`
- `--output human|jsonl|final` (default `human`); `--json` is the versioned
  `spaghedag.task-events` v1 JSONL alias
- `--json-legacy` for the pre-v1 raw ACP/graph event stream
- `--timeout seconds` for a hard wall-clock deadline beginning at invocation
  entry; attach-only timeouts never stop the observed task
- `--command-id UUID` to explicitly replay/reconcile one ambiguous mutation;
  commands are never retried automatically
- repeatable `--file`, `--folder`, `--upload`, `--image`, `--git-diff`,
  `--task-ref`, and `--event-ref` context inputs; `--git-diff-mode` selects
  working, staged, or both
- repeatable `--skill` and `--command` canonical IDs, selector-bound raw
  `--skill-arg`/`--command-arg`, and `--implicit-skills allow|deny`; aliases
  that map to more than one entry fail before task admission

Headless stdout contains only the requested output format; status and
diagnostics go to stderr. Stable exit codes are `0` success, `2` invalid or
unsupported input, `3` task-revision conflict, `4` approval pending, `5`
interrupted/recoverable, `6` timeout, `7` provider limit, `8` task failure,
and `9` server/transport/protocol failure. Signals use `130` for `SIGINT` and
`143` for `SIGTERM`. A timeout or signal never blindly repeats an ambiguous
command. If the client cannot prove that its start/enqueue command was
accepted, it preserves the exact command ID for reconciliation and does not
issue a speculative stop.

Queue ownership is equally explicit. `--queue --wait` observes its exact
queue item but a timeout only detaches; it does not cancel durable work. For an
ordinary idle `--resume … -p`, the invocation owns the newly enqueued item: a
pre-admission timeout cancels only that item, while a post-admission timeout
requests interruption only for its proven `turnId`. Attach-only invocations
never mutate the task.

After a server restart, an item proven admitted but not yet dispatched returns
to the same FIFO identity and receipt; exact waiters follow its next admitted
turn. Once provider dispatch was recorded, automatic replay is disabled and
the task reports interruption/recovery state instead.

The TUI provides searchable project, task, workflow, model, effort, and
permission pickers through `/pick` and `Ctrl-P`, alongside task lifecycle,
recovery, export, approval, reference, instruction, extension, and event
commands. `/skills` and `/commands` open the same catalog, `/skill` and
`/command` stage canonical selections, `/extensions` shows staged choices,
and `/invocations` shows durable evidence.
`/instructions [task-id]` shows the bounded frozen stack, and
`/instruction <index|id>` refetches and expands one source without retaining an
unbounded content cache. `/resume` selects a
durable task independently of an active stream. After replay or turn
completion, a plain prompt uses durable `prompt.enqueue`: it auto-admits when
idle and becomes the next immutable FIFO item while a turn is active. `/queue`
lists or stages work, `/unqueue` cancels an unadmitted item, `/queue
pause|resume` gates future admissions, and `/interrupt` targets the exact
active turn. `/steer <turn-id> <node-id> <text>` targets one exact live
provider dispatch, reports adapter acceptance rather than model consumption,
and never disguises a queued follow-up as same-turn steering. `/run <prompt>`
always starts fresh,
while `/new [prompt]` explicitly clears context or starts a fresh task.
`/goal` manages durable objective, budget, evidence, verification, and state;
`/lineage` and `/fork` inspect or create the isolated latest-boundary child;
`/context` and `/compact` inspect immutable revisions and activate a manual
fresh replay whose semantic summary remains explicitly unverified.

A selected task retains its immutable recorded cwd for continuation
references, attachment completion, shell sessions, and editor handoff.
`/project` and `/cwd` configure only the next fresh task; `/workspace` and the
status bar show selected-task and next-task roots separately.

`!command` starts a foreground server PTY and `!& command` a detached one;
`/shell` manages CLI-known sessions. Input is serialized per PTY with
five-second deadlines. Ambiguous input is never retried and blocks further
writes until that PTY is killed and replaced. Each PTY has one cursor-bound
poll in flight, rejects stale responses, and uses an isolated xterm-compatible
screen projector that normalizes cell colors and blocks unsafe OSC controls.
Live output and the event cache are bounded; `/event` retrieves an evicted
event by exact durable sequence. In foreground PTY mode, `Ctrl-C` sends ETX
and `Ctrl-]` detaches; otherwise modal state is handled before an active turn
is stopped or an idle TUI exits.

Task exports use `spaghedag.task-export` version 2. `run.events` retains the
legacy raw transcript, while `taskEvents` contains the complete ordered durable
v1 event ledger, including lifecycle, Git, and checkpoint events appended after
`run-end`. Exports also contain durable ACP session metadata and metadata-only
reference/upload provenance.
Managed attachment bytes and inline reference snapshot content are excluded.
Frozen extension bytes are exported separately under the bounded
`spaghedag.extension-export` v1 member: each content-addressed blob is included
whole with its SHA-256 or explicitly omitted, and `portable` is true only for
complete coverage. Exports remain operator backups, not sanitized sharing
bundles: review absolute paths, prompts, tool output, native session IDs, and
extension contents before sharing one.

Tasks and continued turns accept a shared typed `references` array for
project-relative files, bounded folder manifests, managed uploads, staged or
working Git diffs, and frozen prior/current-task event context. Raw uploads use
a client UUID (`PUT /api/uploads/:id`) so a lost response is reconciled with
`GET /api/uploads/:id` instead of duplicating bytes. The server snapshots hash,
size, MIME, truncation, and provenance before dispatch; generic APIs expose
metadata only. ACP agents receive capability-negotiated embedded text or
verified native image/audio blocks, while text-only providers receive an
explicit bounded text/metadata fallback. Every node emits a colorable
`reference-delivery` preparation event explaining the selected mode and why.

Task-bound Git writes use `spaghedag.task-commands` v1 at the routes documented
in [CONTRACT.md](./CONTRACT.md). Only tasks whose durable status is `ok`,
`error`, or `stopped` and whose immutable workspace matches their exact trusted
project may write. Discard and restore-files require a fresh server preview and
its exact `DISCARD N FILES` or `RESTORE N FILES` phrase; both create an automatic
restorable safety checkpoint before dispatch. Manual checkpoints cover the
whole current project delta, while automatic checkpoints advertise selected-
path coverage. A file restore does not rewind the conversation, graph, model
actions, or an arbitrary command run in a terminal. An ambiguous Git dispatch
is not retried and keeps the project mutation lease until a future explicit
reconciliation facility is implemented. Git mutation adapters are currently a
web/API feature; CLI/TUI can render the audit events but do not expose mutation
commands yet.

## Runtime data

- `data/spaghedag.sqlite` — authoritative task/event/session, command receipt,
  scheduler/file-checkpoint/effect/project-lease, provider-state,
  knowledge-record, and model-observation database (WAL mode)
- `data/runs/*.json` — compatibility exports
- `data/graphs/*.json` — user graphs
- `data/browser/*` — Playwright MCP artifacts
- `data/attachments/blobs/*` — content-addressed managed attachment bytes
- `data/attachments/extensions/*` — frozen content-addressed Skill/command and
  rendered-invocation bytes
- `data/worktrees/*` — retained isolated fanout branches

The browser command outbox lives in same-origin IndexedDB; the CLI/TUI outbox
lives under the SpagheDAG config directory in mode-`0600` files. Both preserve
the exact command envelope—including prompts, graphs, and paths—and do not yet
have retention/prune controls.

Operator terminal and embedded-browser sessions are intentionally ephemeral;
they survive tool-tab switches but close with the server (and idle sessions are
reaped after eight hours).
The TUI stores mode-`0600`, identity-only bookmarks for its known PTYs. These
bookmarks preserve neither the process, command, output, nor cursor and become
stale when the server session disappears.
The web workbench likewise treats an exact missing-session or server-loss
result as a terminal state: input and browser actions are disabled, retained
output or captures remain read-only task/project-scoped evidence, browser
captures show their capture time and a not-restored warning, and **Start
replacement** creates a new session identity rather than pretending to resume
the old one.
This is not presented as a harness-parity failure: none of Codex, Claude Code,
Kimi Code, or ZCode documents resurrection of the same live PTY or controlled
browser tab after a full host restart. Durable task/session continuation is a
separate contract. A future supervised-process adapter may add proven
reattachment, but opening a replacement shell or browser page must use a new
generation and disclose that it was recreated rather than resumed.

See [CONTRACT.md](./CONTRACT.md) for the current graph, REST, and event
contracts, [the feature-parity baseline](./docs/FEATURE_PARITY.md) for the
strict competitor-derived backlog, [the runtime kernel v1 design](./docs/RUNTIME_KERNEL_V1.md)
for the crash-safe command/event/effect target,
[the input/context v1 contract](./docs/INPUT_CONTEXT_V1.md) for attachment
snapshot and delivery semantics, and [the model council](./docs/MODEL_COUNCIL.md)
for the attributed Claude, Codex, Kimi, and GLM architecture review. The
[dogfood RC evaluation](./docs/DOGFOOD_EVALUATION.md) records the ten-task
quality, capacity, and Codex-displacement evidence instead of extrapolating
savings from feature completeness.

## License

SPDX-License-Identifier: GPL-3.0-or-later. Licensed under the GNU General Public License, version 3 or later; see [COPYING](COPYING).
