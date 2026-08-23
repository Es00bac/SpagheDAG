# Evidence packet: contextual multi-model routing and cooperation

Date: **2026-08-21**

This packet is the common input for independent architecture reviews of
SpagheDAG's model-routing and model-cooperation system. It intentionally does
not assign permanent jobs to model families. The product goal is to choose one
or more models for each concrete activation using hard capability constraints,
contextual evidence, uncertainty, capacity, latency, and cost, while keeping
the decision and its consequences visible in the node-flow workspace.

## Product constraints

- SpagheDAG is a visual programming language for coding-harness orchestration,
  not a hidden automatic router with a graph-shaped status page.
- A workflow author must be able to construct candidate creation, filtering,
  selection, fanout, evaluation, escalation, synthesis, feedback, and looping
  from visible typed nodes and edges.
- Models have overlapping strengths. A profile is a set of contextual,
  uncertain estimates—not a global label such as "planner" or "coder".
- Selection is activation-specific. Relevant context includes project identity,
  project area, task category, workflow/node/stage, modality, required tools,
  context size, reasoning effort, session continuity, recent capacity, and
  evidence from prior comparable work.
- Cost is not just list price. Subscription headroom, rolling-window resets,
  demand-based availability, quota risk, latency, context reload, and model
  switching are part of effective cost.
- Unknown cost or quality is never treated as zero. Sparse evidence must remain
  visibly uncertain and may justify exploration, comparison, or escalation.
- The selected worker and the model (if any) that made the selection are two
  different identities. Both must be visible and durably attributed.
- Deterministic tests and typed facts outrank model opinion when they directly
  answer a condition. A model-backed examiner is appropriate for semantic or
  underspecified judgments and must return a host-validated typed envelope.
- Evidence learned during an activation cannot retroactively change that
  activation. It becomes eligible at the next frozen routing boundary.

## What existing systems teach us

### Query routing and learned utility

- [RouteLLM](https://arxiv.org/abs/2406.18665) learns a conditional preference
  for a stronger versus weaker model and exposes a threshold controlling the
  cost/quality trade-off. Its matrix-factorization and similarity-weighted
  variants demonstrate that routing can be learned from preference evidence.
  Its common two-model framing is useful but too narrow for SpagheDAG's
  multi-provider, multi-effort, multi-turn setting.
- [RouterBench](https://arxiv.org/abs/2403.12031) provides more than 405,000
  model outcomes and evaluates routing as a cost/performance problem. The key
  product lesson is that a router needs an explicit evaluation harness and
  comparable logged outcomes; intuition alone cannot calibrate routing.
- [Arch-Router](https://arxiv.org/abs/2506.16655) maps requests to interpretable
  domain/action preferences and supports adding models without retraining the
  whole routing system. This supports explicit task/area/stage features and
  human-authored preference policy instead of opaque global model rankings.
- [MTRouter](https://arxiv.org/abs/2604.23530) jointly represents conversation
  history and candidate models for multi-turn routing. Its reported reduction
  in unnecessary model switching is especially relevant to coding harnesses,
  where session continuity and context rehydration have real cost.

### Cascades, self-verification, and escalation

- [FrugalGPT](https://arxiv.org/abs/2305.05176) learns cascades rather than a
  single permanent assignment: try a suitable model, estimate whether the
  result is adequate, then escalate when needed. This separates initial
  selection from post-result quality control.
- [AutoMix](https://arxiv.org/abs/2310.12963) combines few-shot
  self-verification with a POMDP router because confidence estimates are noisy.
  The important distinction is between predicted fit before execution and
  evidence about an actual result after execution.
- [Cluster, Route, Escalate](https://arxiv.org/abs/2606.27457) clusters request
  types, selects a cost-effective model, and uses a second quality-estimation
  stage to escalate low-quality outcomes. It reinforces the need for separate
  visible classify, route, examine, and escalate operations.

### Online learning under partial feedback

- [Online Multi-LLM Selection via Contextual Bandits](https://arxiv.org/abs/2506.17670)
  treats sequential selection as online learning when prompts and context
  evolve and no full offline outcome table is available.
- [Learning to Route LLMs from Bandit Feedback](https://arxiv.org/abs/2510.07429)
  addresses the real deployment condition that normally only the chosen
  model's outcome is observed. A routing memory therefore needs uncertainty,
  deliberate exploration, and occasional comparisons; treating missing
  counterfactual outcomes as failures or successes would corrupt it.

### Parallel proposals, ranking, and fusion

- [Mixture-of-Agents](https://arxiv.org/abs/2406.04692) uses layered parallel
  proposer agents whose outputs become context for agents in the next layer.
  This is not ordinary routing: it intentionally spends more to obtain diverse
  candidate work and then transforms the set.
- [LLM-Blender](https://arxiv.org/abs/2306.02561) separates pairwise ranking
  from generative fusion. It supports the user's desired pattern where a judge
  may select one result or synthesize a third result from complementary aspects
  of several attributed candidates.
- [On scalable oversight with weak LLMs judging strong LLMs](https://arxiv.org/abs/2407.04622)
  finds that debate's advantage is task-dependent rather than universal. A
  graph should therefore make fanout/debate conditional and bounded, not a
  mandatory "quality" pattern.

### Agent orchestration frameworks

- The [OpenAI Agents SDK orchestration guide](https://openai.github.io/openai-agents-python/multi_agent/)
  explicitly combines LLM-chosen orchestration with code-defined workflows.
  It distinguishes a manager retaining control, a handoff transferring control,
  structured classifier routing, evaluator loops, and parallel execution.
- [AutoGen SelectorGroupChat](https://microsoft.github.io/autogen/dev/user-guide/agentchat-user-guide/selector-group-chat.html)
  uses a model to select the next agent from conversation context and agent
  descriptions. SpagheDAG should expose this as a visible model-backed selector
  with an allowlist and typed decision, not bury it inside a group-chat object.
- [LangGraph conditional edges and Send](https://langchain-ai.github.io/langgraph/how-tos/configuration/)
  distinguish static edges, conditional routing, and dynamic fanout. This maps
  well to explicit verdict routers plus typed list-to-map expansion.

## Proposed decomposition for the node language

The research argues against one overloaded `adaptive` node. These are separate
composable operations:

1. **Task/activation profiler** — emits a typed, frozen feature envelope.
2. **Model inventory and capacity snapshot** — emits every configured model and
   effort with modality/tool/context support, live availability, quota/headroom,
   latency, and cost-known flags.
3. **Eligibility filter** — applies hard constraints and emits eligible and
   rejected candidate lists with reasons.
4. **Contextual fit estimator** — joins frozen memory evidence to each candidate
   and emits intervals, effective sample sizes, known flags, and contributors.
5. **Selection policy** — deterministic utility/Pareto/threshold/bandit policy,
   configurable per node. It may return one candidate, a ranked shortlist, or
   an explicit explore/compare decision.
6. **Model-backed selector** — optional semantic selector. A separately selected
   examiner receives the same bounded candidates and evidence, then returns a
   host-validated selection referencing only supplied candidate IDs. It cannot
   invent a provider or silently bypass hard constraints.
7. **Map/fanout** — expands a typed list into bounded, attributed parallel model
   calls. Cardinality is data, not a hard-coded two-model pattern.
8. **Fact gate / result examiner** — evaluates deterministic evidence or a
   rubric after execution and emits pass/fail/unknown plus immutable evidence.
9. **Escalation policy** — decides retry, increase effort, switch model, widen
   fanout, ask the operator, or exit. Switching cost and session continuity are
   explicit inputs.
10. **Ranker and synthesizer** — ranks attributed outputs, selects a winner, or
    produces an attributed fusion with contribution/evidence records.
11. **Learning recorder** — writes outcome evidence only after settlement. It
    separates mechanical reliability, verified task outcome, judged quality,
    latency, usage, and cost, each with provenance and known/unknown truth.
12. **Loop plan/list operations** — allow a parent loop to create a bounded,
    situational subplan and add/remove work, candidates, or conditions through
    visible typed list transformations.

## Runtime and learning safeguards

- Freeze candidate inventory, policy revision, memory digest, capacity snapshot,
  and selection rationale for every activation.
- Log all qualified and rejected alternatives, not only the winner.
- Do not learn "model failure" from quota, transport, tool, operator, timeout,
  or harness failures. Keep failure cause orthogonal to model competence.
- Do not label a process-only signal as calibrated success probability.
- Counter evaluator bias with deterministic tests when possible; otherwise use
  blinded model identities, stable rubrics, order randomization, and occasional
  cross-judging.
- Use hysteresis/minimum dwell rules to avoid switching models on small score
  fluctuations during a long task.
- Maintain an exploration budget so overlapping models continue to receive
  enough comparable work to detect changed capabilities.
- Never automatically retry an uncertain effectful coding activation merely to
  collect routing evidence.

## Current repository questions for reviewers

Review the current implementations in:

- `server/src/routingLanguage.ts`
- `server/src/structuredControl.ts`
- `server/src/engine.ts`
- `server/src/learning.ts`
- `server/src/templates.ts`
- `server/src/types.ts`
- `web/src/routingLanguage.ts`
- `web/src/components/GraphEditor.tsx`
- `web/src/components/Inspector.tsx`
- `web/src/components/nodes.tsx`
- `web/src/runView.ts`
- `docs/NODE_LOGIC_SYSTEM.md`
- `docs/MODEL_COUNCIL.md`

Answer these questions independently:

1. Which of the twelve operations above are already real, which are merely
   presentation, and which are missing?
2. What is the smallest sound typed contract for a visible model-backed
   selector that distinguishes selector identity from selected worker identity?
3. How should deterministic policy, model judgment, and contextual-bandit
   learning cooperate without any one becoming an opaque source of truth?
4. How should feedback be attributed so overlapping model strengths are learned
   per project/area/task/stage while avoiding sparse-data overconfidence?
5. Which current code paths mechanically misclassify outcomes, hide routing,
   duplicate logic, or cannot resume safely inside nested loops?
6. Propose a flagship node graph that visibly demonstrates conditional routing,
   typed dynamic fanout, judging/fusion, nested revise/verify loops, exhaustion,
   and operator escape without always executing every branch.
7. Give a prioritized implementation plan and adversarial acceptance tests.

Reviewers should identify disagreements with this packet rather than silently
accepting its framing. Recommendations must cite concrete code paths and keep
the visual-programming requirement authoritative.
