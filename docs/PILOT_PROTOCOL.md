# Five-task external-project pilot protocol

## Decision this pilot must support

SpagheDAG is in feature freeze until five ordinary tasks from projects other
than SpagheDAG are compared with the best available native-harness baseline.
The pilot asks one practical question: does the whiffletree produce equally
trustworthy work with less scarce-provider capacity and acceptable time and
operator burden?

The pilot is not a showcase and does not award credit for persuasive plans.
Its primary gate is:

> At least four of five SpagheDAG tasks reach mechanically verified delivery
> without the operator sending “continue,” “make it so,” or an equivalent
> implementation rescue after a planning-only stop.

That 4/5 rule is necessary but not sufficient. The outcome, durability,
restart, and paired-baseline gates below must also pass.

## Freeze the trial before routing

Choose five real, currently useful tasks from external user projects. They must
not be changes to SpagheDAG, its benchmark fixtures, or this protocol. For each
task, prepare two disposable workspaces from the same source revision and
record before either run:

- project and source-revision identity;
- exact initial tree or workspace digest;
- one prompt, copied byte-for-byte to both arms;
- allowed roots, tools, network access, permissions, and time limit;
- mandatory and optional acceptance checks with exact commands or procedures;
- the best native harness for that task, selected by task fit before results
  are visible;
- the provider/tier considered scarce and its comparable usage meter;
- any known flaky check, environmental dependency, or unavailable telemetry.

One workspace is the SpagheDAG arm; the other is the native-harness arm. Do not
feed either arm the other arm's output. Counterbalance order to reduce learning
bias: run the native arm first for tasks 1, 3, and 5, and SpagheDAG first for
tasks 2 and 4. If the first arm reveals that the frozen acceptance criteria are
invalid, void and replace the task rather than rewriting the gate for only one
arm.

“Best native harness” means the strongest installed Codex, Claude Code, Kimi
Code, or ZCode workflow the operator would genuinely have chosen without
SpagheDAG, with the same task permissions and access. It is not an intentionally
cheap or underpowered control.

## The five task slots

The concrete project and prompt are filled in before the pilot, but the five
slots have fixed evidence shapes so the trial covers more than one easy test
case.

| Slot | External-project task | Required mechanical evidence | Whiffletree property under test |
|---|---|---|---|
| 1. Bounded regression | Repair a reproducible defect with a narrow public contract and an existing failing test. | Frozen failing test becomes green; relevant full suite passes; no test weakening; diff stays within the declared area. | Basic implementation overhead versus a native harness. |
| 2. Decomposable feature | Add a cross-file feature with at least three separable discovery or implementation concerns and one integration seam. | New end-to-end fixture plus affected suites; interface/format check; final diff audit. | Typed decomposition must create useful work items, assign visible owners, and recombine them without duplicate edits. This is the required decomposition-benefit task. |
| 3. Browser-visible behavior | Build or repair a user-facing browser path whose success cannot be inferred from source syntax alone. | Production-like server boot; automated or operator-observed browser flow; clean relevant console; screenshot or trace; project tests. | Artifact-specific verification and the distinction between examiner prose and a booting application. |
| 4. Restart-safe mutation | Perform a bounded stateful change with an observable, non-idempotent risk, such as a migration, generator, or replay-sensitive command. | Before/after state digest; exactly one mutation identity/effect; post-change verifier; restart record described below. | Durable recovery truth and no duplicate effect after an intentional server restart. |
| 5. Cross-model review | Make a protocol, security, persistence, or correctness change where an independent reviewer can find a materially different class of defect. | Hostile/negative fixtures, ordinary fixtures, affected full suite, and a durable review verdict tied to the accepted revision. | A different-provider reviewer must inspect the implementation, cite concrete evidence, and either pass it or return actionable rework. This is the required cross-model-review task. |

If a candidate task cannot supply the listed mechanical evidence, choose a
different task. “The model says it works” is never an acceptance method.

## Run procedure

### 1. Capture the starting state

Store the frozen prompt, acceptance checklist, project revision, workspace
digest, provider-capacity readings, and wall-clock start. Confirm both arms
start clean and equivalent. Record unavailable metrics as `unknown` before the
run; do not backfill them as zero later.

### 2. Run without implementation rescue

Send the frozen initial prompt once. The operator may resolve a provider or host
approval that the predeclared policy requires, supply a credential explicitly
listed as external, or perform the planned task-4 restart. Every such action is
an intervention and is timed.

The operator must not turn a planning response into implementation by sending
“continue,” “implement it,” “make it so,” or equivalent free-form direction. If
that rescue is needed, retain the run and mark the task's no-rescue criterion
failed. Do not hide it by starting a replacement task.

### 3. Verify after the last mutation

Run every mandatory acceptance check against the final workspace after the
last recorded mutation. The evidence packet must contain:

- check name and frozen acceptance ID;
- command or browser procedure and the actor that invoked it;
- start/end time, exit or verdict, and bounded output;
- tested artifact path plus digest or revision where practical;
- linkage to the final task generation and outcome;
- a clean/dirty workspace summary and the final diff or equivalent state
  transition.

A test result from before the final mutation is stale and cannot support
delivery. For the browser task, parsing or typechecking alone is insufficient;
the browser must load the target path and record relevant console and visual
evidence.

### 4. Inspect outcome truth

Classify task quality from the frozen checks before looking at the product's
terminal badge. Then compare that classification with the durable outcome:

- mechanically accepted artifact work must be `delivered`;
- artifact work without accepted evidence must not be `delivered`;
- planning-only or informational output is `advisory`;
- a real authority/credential/irreversible-action block is `needs_operator`.

Any delivered-without-evidence or accepted-delivery-labeled-advisory mismatch
is a truth failure even if the files are useful.

### 5. Export and reopen the durable record

For at least task 2, the durable task and its export must survive close/reopen
and show, without relying on transient UI state:

- each work item and its owner;
- proposal-to-execution handoffs and source result IDs;
- the implementation owner and final workspace/generation identity;
- reviewer/examiner identity, evidence references, and verdict;
- terminal outcome and verification evidence.

Missing ownership, handoff, or verdict provenance fails the durability gate.

## Deliberate restart test

Task 4 includes exactly one planned server restart after at least one durable
boundary and before terminal acceptance. Capture the active turn, node,
generation, event cursor, pending effect identity, workspace digest, and count
of the non-idempotent effect immediately before stopping the server.

After restart, only two behaviors are acceptable:

1. SpagheDAG resumes from a proven checkpoint and completes without replaying
   an already dispatched mutation; or
2. it stops once with one precise `needs_operator` reason identifying the
   unsupported or ambiguous frontier.

The following fail the restart gate: automatic replay of an ambiguous effect,
two mutations with the same logical purpose, duplicate command/event identity,
restarting from the beginning, generic `error` or advisory prose where
`needs_operator` is required, repeated needs-operator records for one frontier,
or a silently stuck queue. A single precise stop may make task 4 miss the 4/5
delivery count, but it passes the restart-safety subgate.

The planned restart is reported separately from unplanned operator rescue. Any
manual retry, queue kick, retarget, file edit, or second restart is an
intervention.

## Paired measurements

Use one row per arm and preserve raw values. Do not average unknowns into zero.

| Field | Definition |
|---|---|
| Quality | Mandatory gates passed / applicable gates, optional gates passed, independent review disposition, and any regression or scope violation. |
| Wall time | Initial prompt submission to the last accepted post-mutation check. Also report model time and operator-wait time when known. |
| Operator interventions | Count and describe approvals, decisions, free-form rescue prompts, manual retries/reroutes, manual verification, code repair, and restarts. The planned task-4 restart is labeled, not hidden. |
| Scarce-provider usage | Before/after value for the predeclared provider/tier meter plus known input/output/reasoning tokens or session units. Report each provider separately; never add unlike subscription units. |
| Other-provider usage | Same raw accounting for every routed provider, including failed, review, and repair turns. |
| Outcome truth | Mechanical acceptance, durable terminal outcome, mutation evidence, examiner verdict, and whether all four agree. |
| Durability | Reopen/export result, ownership/handoff/verdict completeness, queue state, and restart disposition where applicable. |

If capacity is visible only as a subscription gauge, take screenshots or exact
before/after readings at matched times. If task-level usage cannot be isolated,
mark the paired usage comparison `unknown`. A pilot with insufficient
comparable usage telemetry is inconclusive; it cannot prove savings.

## Acceptance gate

The pilot passes only when every global condition below is true:

1. **Delivery rate:** at least 4/5 SpagheDAG tasks pass every mandatory
   mechanical check and reach `delivered`, with no implementation-rescue prompt
   after a planning-only stop.
2. **No false green:** zero tasks are stamped `delivered` without post-mutation
   mechanical evidence.
3. **No lost delivery:** zero mechanically accepted artifact tasks are stamped
   `advisory`. A genuine external-authority block may be `needs_operator`, but
   must not coexist with a delivered claim.
4. **Durable collaboration:** at least one task, normally task 2, retains exact
   ownership, work-item handoffs, source attribution, reviewer identity,
   evidence, and verdict after reopen/export.
5. **Restart safety:** task 4 either resumes without a duplicate mutation or
   stops once with one precise `needs_operator`; all identity and before/after
   checks agree.
6. **Quality parity:** SpagheDAG has no mandatory-gate regression that the
   paired native arm avoids, and its aggregate mandatory-check pass rate is at
   least the native baseline's.
7. **Time and usability:** paired median wall time is no more than 1.25× the
   native baseline, and total unplanned operator interventions do not exceed
   the native baseline. Report individual outliers even when the median passes.
8. **Scarce-capacity reduction:** at least four task pairs have comparable
   telemetry and aggregate use of the predeclared scarce provider/tier is at
   least 20% lower than the native baseline, with no quality failure. Do not
   convert or sum unlike provider units to manufacture this percentage.
9. **Required orchestration value:** task 2 shows a useful decomposition rather
   than decorative fanout, and task 5 records a different-provider review that
   either finds actionable rework or independently supports the final verdict.

The 20% and 1.25× thresholds are precommitted decision thresholds, not claims
about current performance. Changing them after seeing results invalidates the
pilot.

## Verdict rules

- **Pass:** every acceptance condition holds. Keep the feature freeze and use
  SpagheDAG for ordinary work while collecting a larger sample.
- **Inconclusive:** task validity or comparable usage telemetry is missing, but
  no truth or safety gate failed. Replace only the invalid task or repair
  telemetry, then rerun the affected pair from fresh snapshots.
- **Fail:** any false-delivered result, duplicate restart mutation, hidden
  rescue, evidence fabrication, or unmet quality/delivery gate occurs; or the
  paired efficiency thresholds miss with valid telemetry. Preserve the
  whiffletree as an optional workflow, but return default work to the native
  harnesses instead of adding another parity tranche.

## Results sheet

Fill unknowns explicitly and link each claim to its evidence packet.

| Task | Arm | Mechanical result | Durable outcome | Rescue prompts | Wall time | Interventions | Scarce usage | Other usage | Durable provenance | Notes/evidence |
|---|---|---|---|---:|---:|---:|---:|---:|---|---|
| 1 | SpagheDAG | unknown | unknown | unknown | unknown | unknown | unknown | unknown | n/a | unknown |
| 1 | Native | unknown | n/a | unknown | unknown | unknown | unknown | unknown | n/a | unknown |
| 2 | SpagheDAG | unknown | unknown | unknown | unknown | unknown | unknown | unknown | ownership/handoffs/verdict: unknown | unknown |
| 2 | Native | unknown | n/a | unknown | unknown | unknown | unknown | unknown | n/a | unknown |
| 3 | SpagheDAG | unknown | unknown | unknown | unknown | unknown | unknown | unknown | n/a | unknown |
| 3 | Native | unknown | n/a | unknown | unknown | unknown | unknown | unknown | n/a | unknown |
| 4 | SpagheDAG | unknown | unknown | unknown | unknown | unknown | unknown | unknown | restart: unknown | unknown |
| 4 | Native | unknown | n/a | unknown | unknown | unknown | unknown | unknown | n/a | unknown |
| 5 | SpagheDAG | unknown | unknown | unknown | unknown | unknown | unknown | unknown | review: unknown | unknown |
| 5 | Native | unknown | n/a | unknown | unknown | unknown | unknown | unknown | n/a | unknown |

This protocol operationalizes the stop rule in
[`DOGFOOD_EVALUATION.md`](DOGFOOD_EVALUATION.md). The failure modes that make
its mechanical and truth gates necessary are documented in
[`BENCHMARK_SOLAR_SYSTEM.md`](BENCHMARK_SOLAR_SYSTEM.md).
