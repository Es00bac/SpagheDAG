# Research basis for multi-model orchestration

SpagheDAG's router is not meant to answer a single universal question such as
"which model is best?" The useful question is contextual: which eligible
model, team, reasoning level, and stopping rule offers the best defensible
quality for this exact project area and workflow stage, under the operator's
current capacity, latency, uncertainty, and cost constraints?

Several complementary research lines inform that design:

- [FrugalGPT](https://arxiv.org/abs/2305.05176) studies learned cascades: try a
  suitable lower-cost model and escalate when its result is not adequate.
- [RouteLLM](https://arxiv.org/abs/2406.18665) learns strong-versus-weak routing
  from preference data and demonstrates that routing can transfer when the
  candidate models change.
- [AutoMix](https://arxiv.org/abs/2310.12963) combines self-verification with a
  sequential decision policy, treating confidence as noisy evidence rather
  than a reliable Boolean.
- [Mixture-of-Agents](https://arxiv.org/abs/2406.04692) demonstrates layered
  collaboration in which later agents receive the outputs of several earlier
  agents.
- [LLM-Blender](https://arxiv.org/abs/2306.02561) separates pairwise ranking
  from generative fusion, supporting the distinction between choosing a winner
  and synthesizing a new result from attributed candidates.
- Multi-agent debate research also cautions that iterative disagreement can
  help while the judge itself can be biased and extra rounds need a stopping
  rule; see [Encouraging Divergent Thinking through Multi-Agent Debate](https://arxiv.org/abs/2305.19118).

These are inspirations, not parity claims or proof that one policy is optimal
for coding work. SpagheDAG applies them as separately inspectable visual
primitives:

| Research idea | Visible SpagheDAG construction |
|---|---|
| Learned contextual routing | `model-fit` snapshot -> candidate transforms -> explicit model-bearing node |
| Cheap-first cascade | ordered candidate list -> attempt -> typed fact/rubric gate -> bounded escalation loop |
| Noisy self-verification | rubric examiner emits pass/fail/unknown plus evidence; uncertainty has its own route |
| Parallel perspectives | typed work list x candidate list -> bounded `model-map` lanes |
| Pairwise ranking | attributed model results -> explicit comparison/examination stage |
| Fusion | attributed model results -> `synthesis-judge` -> cited synthesis record |
| Adaptive debate/revision | bounded nested loop with visible stop, escalation, exhaustion, and operator exits |

## Router policy requirements

The runtime policy must therefore preserve these distinctions:

1. **Eligibility precedes scoring.** Modality, context capacity, tool/runtime
   support, permission policy, live availability, frozen task configuration,
   and operator allowlists can reject a candidate. Memory cannot override a
   hard incompatibility.
2. **Quality, reliability, capacity, latency, and cost stay separate.** A
   quota or harness failure is not a model-quality failure. Unknown token use,
   subscription marginal cost, or capacity is not silently converted to zero.
3. **Uncertainty is first-class.** Sparse or mismatched evidence yields a wide
   interval/unknown route, not false precision. A route can intentionally buy
   an independent comparison when the expected information value justifies it.
4. **Choice and synthesis are different operations.** A judge may select one
   result, cite complementary parts, or construct a third result. The graph and
   event ledger must say which happened and retain every contributor ID.
5. **Every adaptation boundary is frozen and replayable.** The exact memory
   snapshot, candidates, scores, known flags, capacity observations, policy,
   and selected model/reasoning level are bound to the activation. Evidence
   learned during that activation may influence the next iteration, never
   retroactively rewrite the current decision.
6. **Operators author the policy in the node-flow workspace.** The host may
   execute and validate the policy, but it must not hide an uneditable
   hard-coded team, cascade, debate, or fallback tree behind an "adaptive"
   toggle.

## Evaluation direction

Offline benchmark reputation is only a prior. The durable project ledger must
eventually support replay-safe, operator-correctable observations with exact
task/turn/node/workflow provenance. Evaluation should report, at minimum:

- verified task outcome separately from process completion;
- independently judged quality separately from mechanical reliability;
- latency and input/output usage with known/unknown flags;
- provider capacity and failure cause;
- project, area, task category, stage, model, reasoning level, and workflow
  revision;
- effective sample size, decay, uncertainty interval, and contributing record
  IDs; and
- counterfactual routing previews before a policy is changed.

This makes the whiffletree genuinely learn how to distribute cognitive load
without pretending that one model has one fixed role or that a single noisy
judge establishes ground truth.
