# Cooperative review: contextual model routing

Date: **2026-08-21**

This is the reconciled result of one research pass and three overlapping,
independent model reviews of [`MODEL_ROUTING_RESEARCH.md`](./MODEL_ROUTING_RESEARCH.md)
against the live SpagheDAG source tree. It is a design decision record, not a
claim that every recommendation below is already shipped.

## Review method and capacity use

Every reviewer received the same evidence packet and the same repository paths.
They were asked to disagree with the packet, cite source lines, propose a typed
contract and flagship graph, and return adversarial tests. Assignments
overlapped deliberately so differences could be compared rather than hidden
behind model-specific job labels.

| Reviewer | Configuration | Measured usage | Distinct contribution |
|---|---|---:|---|
| Kimi K3 · 256K | Kimi Code, main reviewer plus four read-only exploration agents | 44 requests; 324,656 uncached input; 1,991,168 cache-read; 50,202 output | Audited all named files, caught dual-interpreter drift, loop-plan non-consumption, confidence fabrication, and unvalidated legacy decisions |
| GLM-5.3 | Coding Plan credential through the configured Claude-compatible transport, high effort | 163,279 input; 24,261 output | Focused on implementation feasibility; identified comparison-ledger identity injection, missing same-family comparison, capacity-data limits, and a minimal selector contract |
| Claude Opus 5 | Claude Code, max effort, read-only plan mode | 232 uncached input; 26,950,962 cache-read; 800,609 cache-create; 138,490 output | Cross-checked the live observation ledger; proved the flagship cold-start failure arithmetically; found over-partitioned evidence, an untyped candidate value, and activation-freeze violations |

The Opus CLI completed its report but hung after trying to call an unavailable
plan-exit control. The completed report was recovered and the idle process was
stopped. Fable was not used: Opus was the better use of Claude capacity for this
high-risk cross-system synthesis, while Fable remains reserved for bounded
reviews where its lower marginal cost is actually useful.

These token totals measure work, not billing. Subscription headroom and
rolling-window remaining percentages are provider-owned state and were not
silently inferred from them.

## Consensus

All three reviewers independently converged on these conclusions.

1. **The composable v2 language is substantially real.** Typed lists,
   model-fit snapshots, bounded model-map fanout, fact gates, host-validated
   rubric examiners, attributed synthesis, verdict routing, and structured
   loops already exist. The main product problem is that hidden `adaptive`
   execution still dominates ordinary templates and defaults.
2. **The learning ledger is currently unsafe to use as selector authority.**
   Only provider-limit outcomes are excluded from competence. Transport,
   timeout, tool, operator, configuration, and harness failures are recorded as
   model failures. A model can be down-ranked for a bug in SpagheDAG itself.
3. **Comparison evidence is not closed-world.** A judge can return arbitrary
   provider/model identities and `recordComparison` persists them even if they
   were not candidates. The ballot is unbounded and exposes identities/order to
   the judge, allowing bias and phantom competence rows.
4. **Real model-bearing loop graphs are not durably resumable.** The durable
   structured scheduler accepts a pure-host subset and rejects model, model-map,
   examiner, synthesis, memory, provider-state, and related nodes. The useful
   visual language therefore falls back to recursive in-memory execution.
5. **There is no typed selection decision.** `selectedModel` variously means an
   examiner's own identity, a synthesis judge, or an executing worker. A model
   cannot yet visibly choose a different worker through a closed-world typed
   output.
6. **Model-fit is not frozen for an activation.** Router/loop cache clears can
   cause the same data node to re-read newly written evidence within one logical
   activation. That violates the no-retroactive-learning rule.
7. **Two old model-decision paths remain unsafe.** `classify` silently follows
   the first edge when free text matches nothing; adaptive verification treats
   any response lacking a regex marker as revise rather than explicit unknown.
8. **The editor and server language implementations have drifted.** Concrete
   differences include `list-slice` inference and structured-loop diagnostics.
   A graph can appear compiled in the editor and be rejected by the server.
9. **`needs-operator` is only a label.** It renders differently but does not
   block and request operator input.
10. **Dynamic work plans are only partly executable.** Loop-plan bounds are
    real, but no durable cursor iterates `workItems`; typed values cannot yet be
    intentionally carried to the next iteration through a collector.

## Important independent additions

The overlapping reviews were useful because each added something the others
did not emphasize.

- Opus inspected the read-only live ledger and found that all eleven current
  `error` observations were harness, transport, operator, or configuration
  failures rather than demonstrated model incompetence. It also proved that the
  current Parallel Deliberation thresholds reject every judge candidate on a
  cold install and still reject the small current sample.
- GLM observed that subscription headroom, reset windows, and demand pressure
  are not represented in the scheduler, so a full "capacity snapshot" node
  would be fictional today. Static inventory and live capacity must be separate
  typed resources. It also warned that a contextual bandit is premature at the
  current evidence density; uncertainty-aware exploration can start with the
  posterior intervals already present.
- Kimi highlighted that the same graph has different Boolean/provider-state
  semantics in the durable and in-memory interpreters, and that a loop abort
  leaks its frame and terminal event. It also showed how judge-only confidence
  can exceed the threshold that suppresses future exploration.
- GLM and Opus both identified provider-family deduplication as too coarse:
  comparisons rarely teach the system how Sonnet versus Opus, K3-256K versus
  K3, or GLM variants differ. Diversity policy should be configurable and based
  on measured output diversity, not a blanket one-per-provider rule.

## Locked architecture decisions

### 1. Selection is a pipeline, not a magical adaptive node

The node language will expose these independent operations:

1. activation profiler;
2. static model inventory;
3. live capacity snapshot when truthful data is available;
4. hard eligibility filter with rejected reasons;
5. contextual fit snapshot;
6. deterministic selection policy;
7. optional model-backed selector;
8. typed map/fanout;
9. deterministic fact gate or semantic examiner;
10. escalation policy;
11. blind ranker and attributed synthesizer;
12. settlement-time learning recorder;
13. failure-cause classifier;
14. typed list/loop-plan/iteration collector operations.

The editor may offer an expandable compound for convenience, but every stage
must remain constructible and inspectable as ordinary nodes and typed edges.

### 2. Models retain overlapping capability distributions

No model receives a permanent global role. Capability priors, contextual
outcome evidence, judged quality, capacity, latency, context fit, and effective
cost remain separate. A node may deliberately compare two models from one
provider or reuse one model in different roles and efforts when the frozen
evidence supports it.

### 3. Deterministic and model-backed selectors share one contract

The selector's output must distinguish who chose from who will work:

```ts
interface RoutingModelSelectionValue {
  protocol: "spaghedag.model-selection";
  version: 1;
  selectionId: string;
  method: "policy-deterministic" | "model-backed" | "explore" | "operator";
  selector?: {
    provider: ProviderId;
    model: string;
    effort?: string;
    role: "selector";
  };
  selected: {
    candidateId: string;
    provider: ProviderId;
    model: string;
    effort?: string;
    role: "worker";
  };
  policyRevision: string;
  fitSnapshotId: string;
  consideredCandidateIds: string[];
  rejected: Array<{
    candidateId: string;
    stage: "hard-constraint" | "threshold" | "policy";
    reason: string;
  }>;
  reason: string;
  costBasis: "unavailable" | "time-token-proxy";
  confidenceKnown: boolean;
}
```

The host re-derives provider/model/effort from the selected candidate ID,
rejects IDs absent from the frozen candidate set, prevents resurrection of a
hard-rejected candidate, and records the selector and worker independently.

`model-candidate` will also become a real protocol value with a stable
`candidateId`, required `fitSnapshotId`, known/unknown flags, and strict runtime
validation rather than accepting any object.

### 4. Failure cause is first-class evidence

```ts
type OutcomeCause =
  | "model-answered"
  | "capacity"
  | "transport"
  | "harness-config"
  | "operator"
  | "timeout"
  | "tool"
  | "not-dispatched"
  | "unknown";
```

Only `model-answered` may update competence. Unknown is stored and inspectable
but excluded from competence. Mechanical reliability, verified outcome, judged
quality, latency, tokens, and effective cost remain separate dimensions.

### 5. Comparison ballots are blinded and closed-world

Judges receive opaque entrant IDs in randomized order. The host stores the
identity map, validates a bounded unique score set against actual candidates,
and rejects the whole malformed ballot instead of accepting a plausible subset.
Judge identity, rubric digest, presentation order, and every contributor remain
durable evidence.

### 6. Learning is frozen and uncertainty-aware

- One activation consumes one memory/fit/capacity snapshot.
- Evidence settled during that activation becomes eligible only at the next
  declared freeze boundary.
- Unknown evidence routes to explicit exploration/unknown policy; it is not
  silently treated as zero quality or zero cost.
- Context transfer uses similarity weights and uncertainty rather than hard
  partitioning every task/stage cell into permanent data starvation.
- Hysteresis and minimum dwell prevent model flapping during long tasks.
- Exploration is budgeted and can include same-provider comparisons.

## Implementation order

1. **Stop corrupting evidence.** Quarantine all non-success outcomes from
   competence until `OutcomeCause` lands; close and bound comparison identities;
   preserve provider-limit truth through timeout handling.
2. **Close unsafe control paths.** Make classify/verifier mismatch explicit
   unknown; terminate loop state/events correctly on abort.
3. **Repair cold-start truth.** Remove evidence thresholds that make the
   flagship impossible on an empty ledger; exclude unconfigured/unavailable
   candidates before slicing; route no-qualified cases instead of throwing.
4. **Single-source the language contract.** Share or generate server/web routing
   and structured-control validation; add parity/property tests.
5. **Freeze activation evidence.** Give cached values activation/iteration
   identity and distinct liveness policy; live capacity may resample, frozen fit
   may not.
6. **Add typed candidate and selection values.** Ship deterministic selection
   first, then the optional model-backed selector on the identical envelope.
7. **Journal model dispatch frontiers.** Persist model and model-map prepare/
   settlement so effectful nested loops can recover without duplicate work.
8. **Make operator escape and iteration state real.** `needs-operator` blocks;
   add a typed collector/cursor for deliberate cross-iteration state.
9. **Build the flagship graph and visual runtime.** Only after the semantics it
   demonstrates are real: conditional route, variable-cardinality fanout,
   blind rank/fuse, nested revise/verify, named exhaustion, operator escape, and
   exact selector/worker attribution.

## Cooperation policy learned from this review

- Use multiple models on the same high-value question when expected information
  gain exceeds capacity cost; do not create fake diversity by giving each model
  a permanently different job.
- Prefer K3-256K over K3-1M unless the supplied context truly exceeds 256K or
  cross-file synthesis benefits from the larger window.
- Use GLM-5.3 freely for substantial implementation and architecture work when
  Coding Plan capacity is healthy; it was not weaker in this review.
- Use Sonnet or Opus for high-risk cross-cutting review when the marginal
  judgment benefit warrants scarce Claude capacity. Reserve Fable for bounded
  work where it is the better cost/capacity trade rather than invoking it to
  satisfy a quota of provider use.
- Record the assignment, context, usage, result quality, disagreement, and
  downstream corrections. A model's useful contribution on one audit becomes
  evidence, not a permanent typecast.

