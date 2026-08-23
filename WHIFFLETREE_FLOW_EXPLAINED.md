# How the Adaptive Whiffletree Flow Actually Works

*A plain-language explainer for SpagheDAG's flagship orchestration flow, as it runs today. SpagheDAG is a local orchestrator that coordinates four AI coding harnesses — Claude Code, Codex, Kimi Code, and GLM's ZCode — as lanes in one program. A "whiffletree" is the crossbar that lets horses of unequal strength pull one load together; the flow is named for it because the point is not one model doing everything, but each model pulling where it is strongest.*

---

## The short answer

Yes — at its core, each unit of work follows the shape: **many models plan in parallel → one judge merges the plans → one write-enabled model executes → an independent verifier checks delivery → retry with a possibly different model until done or out of attempts.** Planning is genuinely multi-model and parallel. Execution is deliberately single-writer. Model switching happens at specific, evidence-driven moments described below — it is never hardcoded to any one provider.

## The pipeline, stage by stage

**1. Seed the work queue.** The task prompt becomes the first item in a typed work queue. The outer loop drains this queue, one item per iteration, bounded (12–24 iterations depending on the selected reasoning posture, with a hard six-hour ceiling).

**2. Deliberation — three models in parallel.** For each work item, the system consults its memory ledger ("model fit") and picks up to three models to work the problem *simultaneously and independently* — read-only, no file access, no knowledge of each other. In recent runs this trio was Codex's fast model, GLM 5.3, and Claude's Sonnet. These lanes are full coding-agent sessions: they read the repository, fetch documentation, verify assumptions with real commands. Cheap models earn their seat here — in one recorded run, the "weakest" lane supplied the gravitational-acceleration math and idempotent-regeneration constraints that the final build used, while another lane did the evidence legwork (verifying the repo was empty, fetching live tool configs).

**3. Synthesis — one judge merges the plans.** A judge model (selected by fit from a different ranking — judging skill, not building skill) compares the three proposals, keeps the strongest spine, folds in the best pieces of the others, and records exact attribution: which lane contributed what. It scores the result against a threshold set by the reasoning posture (0.76 standard, 0.82 deep). It also classifies the work: does the task want *artifacts* (files, code) or an *informational* answer? And it flags any decisions only the human operator can make (spending money, credentials, irreversible actions) — only those *blocking* decisions can pause a run; style preferences get resolved with recorded default assumptions.

**4. Review — a second opinion, on demand.** If the synthesis scores below the bar, an independent examiner (again fit-selected, verify-stage ranking) audits it against a rubric. Uncertain verdicts retry with a *fresh* examiner while the review budget lasts. This is the flow's built-in second opinion — it costs nothing when the first judgment is clean and escalates automatically when it isn't.

**5. Execution — one writer, retried, replaceable.** If the accepted plan describes artifact work that doesn't exist yet, the execution loop starts. One model — exactly one, because two agents writing the same workspace simultaneously destroy each other's work — gets a write-enabled session with implementation orders: create the files, install missing tools yourself, the mission is not complete until artifacts exist on disk. It gets an hour per turn; if a turn dies at a provider budget ceiling mid-work, the *same session* is told to continue, up to three times. If the whole attempt fails — the model returns advice instead of files, the verifier rejects it, or the session errors out — the execution loop retries, up to three attempts, and **each retry re-runs model selection.** A failed GLM attempt can hand the mission to Sonnet or a Codex model; a provider that just hit its usage quota is automatically excluded from the ranking until its cooldown ends.

**6. Verification — the honest gate.** After each execution attempt, an examiner checks *delivery*: does the lane's evidence show artifacts were actually produced? Advice does not pass. The host also counts file-modifying operations independently, so a run that wrote nothing can never be labeled delivered no matter how confident the prose. Every completed run is stamped `delivered`, `advisory`, or `needs_operator` — and that stamp flows back into the memory ledger, so eloquent failure stops making models look good.

**7. Advance, repeat, reflect.** A delivered item leaves the queue; the loop takes the next one. When the queue is empty, the run completes, and periodically a reflection step writes journal notes about what the evidence showed.

## What causes a model switch or a second opinion — the complete list

- **Execution retry:** every attempt re-ranks candidates; failure hands the seat to the next-best model.
- **Provider exhaustion:** a quota-limited provider (a `limit`, never counted as incompetence) enters cooldown and drops out of rankings until it recovers.
- **Capability gates:** a mission requiring a specific tool server excludes models whose harness can't carry it (Kimi's currently can't carry client-configured MCP tools).
- **Review escalation:** weak synthesis triggers an independent examiner; uncertain examiners are replaced and retried.
- **Memory-recommended bake-offs:** when the ledger's confidence about "who's best at this" is thin, or two candidates are close, the flow can run a head-to-head comparison and record judged quality scores.
- **Staleness challenges:** a leader whose evidence is older than two weeks gets re-challenged by close runners-up — because the labs ship model changes constantly, last month's ranking is a hypothesis, not a fact.

## Why GLM keeps winning the execute seat

It isn't loyalty — it's ledger arithmetic. Model selection reads a per-project, per-stage competence table with confidence intervals and 21-day evidence decay. GLM 5.3 has, by far, the deepest execute-stage success history in this ledger (the operator's own months of ZCode use, mirrored in recorded runs). The system independently learned the same division of labor the operator discovered manually: strong plans from deliberation, GLM builds them. The seat moves the moment the evidence does — a string of failed attempts, a quota wall, or a rival's delivered runs will shift the ranking with no configuration change.

## What runs in parallel today, and what doesn't yet

**Parallel now:** the three deliberation lanes (simultaneous, independent); judge and examiner selection pools; and across-provider concurrency generally (each provider has its own scheduling lane).

**Serial by design:** execution within one work item — the single-writer law. This is a correctness rule, not a limitation to fix: shared-workspace parallel writers corrupt each other.

**Parallel soon, not yet wired:** independent *work items* could each run their own execution loop — the graph language already supports fan-out with git-worktree isolation (each parallel writer gets its own isolated copy, merged afterward), and the roadmap's next milestone has deliberation decompose big tasks into multiple queue items. When that lands, a task like "build the solar system" can split into asteroids, dragons, and islands as separate missions running concurrently in isolated worktrees — multi-model *and* multi-lane execution.

## Is this "fully utilizing" all four providers?

Honestly: it uses all four *by role*, not yet at full depth. Tonight's picture: Codex and Claude deliberate and judge, GLM executes, Kimi sits mostly benched (thin evidence in this ledger, near its weekly quota, and gated out of tool-requiring work). Full utilization deepens three ways: put the strongest models (e.g., Codex's largest) into the execute rotation so the ledger can price them; let work-item decomposition create parallel missions; and let the flow-tuning layer — which reads per-flow delivered-rates and proposes evidence-cited revisions — adjust lane counts and thresholds per project automatically. All three are running or specified; none require abandoning the architecture.

## The one-sentence version

Many minds argue about the plan, one pair of hands builds it, an independent skeptic checks the work against the disk, failure changes hands instead of ending the mission, and every step — who was chosen, why, what they contributed, and whether it actually shipped — is written into a memory that makes the next choice smarter.
