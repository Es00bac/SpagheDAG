# SpagheDAG node logic system

Status: implementation reference  
Last checked against the source: 2026-08-21

This document describes the node editor and graph runtime as they work today.
It covers the visual grammar, persisted graph schema, connection compiler,
lazy typed-value evaluator, control scheduler, every node type and setting,
adaptive model selection, learning nodes, transcript events, persistence, and
known behavioral limits.

The shortest correct mental model is:

> A SpagheDAG workflow is a control-flow program with a lazy typed expression
> graph attached to it. Language-v2 workflows may also contain explicit,
> finitely bounded loop regions with typed iteration state and named escapes.

The square top/bottom handles carry control. The circular left/right handles
carry values. A node can participate in the program through either kind of
connection; it does not need both.

## 1. Vocabulary

- **Graph**: the complete saved routing program: identity, display metadata,
  nodes, and edges.
- **Control flow**: the stage-order graph. It starts at exactly one `input`
  node and travels through square handles.
- **Typed data flow**: the value-dependency graph. It travels through colored
  circular handles and is evaluated only when a control node requests a value.
- **Node**: one control stage, value producer, value transform, router, model
  call, learning operation, join, or terminal.
- **Port**: the program-level input/output contract on a node.
- **Handle**: the small UI target used to connect a port.
- **Edge**: a persisted connection between two nodes. It has a channel
  (`control` or `data`) and, for control edges, an outcome kind.
- **Upstream text**: the text payload handed from one control stage to the next.
  This is separate from typed data values.
- **Routing boundary**: a `branch`, `switch`, or an experiment with a connected
  recommendation input. At these boundaries, cached typed values are cleared
  so live signals can be sampled again.
- **Synthetic node**: a runtime-only model stage created inside an adaptive,
  experiment, or reflection node. Its ID looks like
  `adaptive-node/execute-1` or `adaptive-node/verify-2`.
- **Loop region**: an authored lexical container with visible entries, body,
  next-iteration boundary, named exits, and hard iteration/step bounds.
- **Activation**: one runtime execution of a node or loop body. Repeated loop
  executions keep separate activation/iteration IDs; node ID alone is not
  sufficient runtime identity.
- **Loop-carried state**: a typed value register whose `initial`, `current`,
  and `next` ports make iteration state visible on the canvas.

An **unconnected handle** is only an unused port. It is not an executing step,
an error, or evidence that its entire node is disconnected. For example,
`task-profile.complexity` may be connected while the same node's `prompt`,
`taskKind`, and `profile` output handles remain unused.

## 2. The two graphs on one canvas

```mermaid
flowchart TD
    I["Input"] --> B{"Branch"}
    B -->|"true"| A["Control stage A"]
    B -->|"false"| C["Control stage B"]
    P["Task profile"] -. "number: complexity" .-> X["Compare"]
    L["Literal: 4"] -. "number: value" .-> X
    X -. "boolean: result" .-> B
```

The solid arrows above represent control edges. The dotted arrows represent
typed data dependencies. `Task profile`, `Literal`, and `Compare` are fully
connected members of the program even though control never travels through
them.

### 2.1 Control handles

- Shape: square, 10 px.
- Position: input at the top; output at the bottom.
- Type/color: `control`, off-white (`#d8d5cc`).
- A single-output node shows one centered bottom handle.
- A multi-output router spreads its handles evenly across the bottom and shows
  their names, such as `true`, `false`, case names, or classifier classes.
- Control inputs do not have a one-connection limit. Multiple paths may point
  to the same control node.
- Control outputs also permit multiple edges, but their runtime meaning depends
  on the source node. See [Control-edge selection](#73-control-edge-selection).

### 2.2 Typed data handles

- Shape: circular, 9 px.
- Position: inputs on the left; outputs on the right.
- Each row shows the human label and a small type badge.
- Inputs and outputs are laid out from 72 px below the node top in 24 px rows.
- Nodes with data ports expand from 226 px to 276 px wide and grow to fit the
  greater of their input-row and output-row counts.
- Every data input accepts at most one connection.
- A data output may feed any number of compatible inputs.

### 2.3 Value colors

| Type | Color | Meaning |
|---|---:|---|
| `control` | `#d8d5cc` | Execution order, not a value |
| `text` | `#4fc3d7` | String |
| `number` | `#e7a84f` | Finite number by convention |
| `boolean` | `#ef7994` | `true` or `false` |
| `json`, `record<T>` | `#aa8cf2` | Structured object value |
| `list<T>` | `#44c7b0` | Versioned, item-typed working set |
| `envelope<T>` | `#8d9bf6` | Keyed typed orchestration bundle |
| `model-candidate`, `model-result` | blue | Frozen candidate or attributed lane result |
| `assessment` | `#f778ba` | Typed pass/fail/unknown decision plus evidence |
| `synthesis` | `#d2a8ff` | Attributed judge output and assessment |
| `loop-condition`, `loop-plan` | amber / teal | Visible condition or bounded situational plan |
| `model-fit`, `memory-snapshot` | `#5bd6c2` | Frozen contextual routing evidence |
| `unknown` | `#a09e98` | Explicitly unavailable/indeterminate value |
| `any` | `#85837d` | Type wildcard accepted by generic transforms |

`any` is compatible with every data type in either direction. It is not a
runtime conversion instruction; it only relaxes the connection contract.

### 2.4 Edge appearance

| Edge | Appearance | Runtime meaning |
|---|---|---|
| Control `success` | Solid gray | Normal next stage |
| Control `limit` | Dashed amber | Fixed-stage rate/quota failover |
| Control `fail` | Dashed red | Error failover |
| Typed data | Solid, colored by inferred source type | Value dependency |
| Invalid edge | Short red dashes | Compiler rejected its contract |

Selected control or data edges become 3 px wide. Unselected data edges are
2.25 px; unselected control edges are 1.6 px. A typed edge label displays its
saved label (normally the source handle) and inferred type. A control edge
displays a label only when one is set.

Node top-border colors, icons, and palette groups are visual categories only.
They do not influence execution.

## 3. Persisted graph format

The authoritative TypeScript contract is in
[`server/src/types.ts`](../server/src/types.ts). A graph has this shape:

```jsonc
{
  "id": "my-flow",
  "name": "My flow",
  "builtin": false,
  "languageVersion": 2,
  "preset": {
    "intent": "adaptive",
    "summary": "Operator-facing description",
    "recommendedFor": "When to choose it",
    "cost": "adaptive",
    "latency": "adaptive",
    "learning": "selective",
    "stages": ["Profile", "Execute", "Verify"],
    "stageNodeIds": [["profile"], ["execute"], ["verify"]]
  },
  "nodes": [
    {
      "id": "in",
      "type": "input",
      "label": "Task",
      "parentLoopId": "optional-containing-loop-id",
      "config": {},
      "position": { "x": 0, "y": 0 }
    }
  ],
  "edges": [
    {
      "id": "edge-1",
      "from": "in",
      "to": "work",
      "kind": "success",
      "channel": "control",
      "dataType": "control",
      "sourceHandle": "optional-named-output",
      "targetHandle": "optional-named-input",
      "label": "optional display/legacy routing label"
    }
  ]
}
```

### 3.1 Executable and non-executable fields

- `id` selects and stores a graph. It is also part of memory consolidation
  keys for `memory-write` nodes.
- `name` is operator-facing.
- `builtin` protects built-in templates from overwrite/deletion.
- `languageVersion: 2` opts into structured loop compilation. Missing/v1
  graphs keep legacy behavior and cannot use v2-only loop constructs.
- `preset` is presentation metadata only. It never changes execution.
  `stageNodeIds` only focuses the corresponding real nodes in the editor.
- `node.id`, `node.type`, and `node.config` are executable.
- `node.label` appears in the UI, errors, and generated memory titles. It does
  not select node behavior.
- `node.position` affects only canvas layout. `parentLoopId`, when present, is
  executable lexical membership; geometric overlap never changes scope.
- `edge.channel` defaults to `control` when omitted for old saved graphs.
- `edge.dataType` is only a persisted inspection hint. The compiler derives
  the source type again and ignores stale metadata for safety.
- `sourceHandle` and `targetHandle` identify named ports. Omitted handles mean
  the node's default control port.
- `edge.label` is presentation metadata for most edges. It is the classifier's
  runtime class key and is also accepted as a legacy Branch/Switch route name.

## 4. Adding, selecting, editing, saving, and deleting

### 4.1 Node library

The palette groups the orchestration primitives as follows:

| Group | Nodes |
|---|---|
| Signals & values | Input, Task Profile, Provider State, Literal |
| Lists & envelopes | Typed List, List Update, List Length, List Select, List Slice, Envelope, Envelope Get |
| Examine & decide | Fact Gate, Rubric Examiner, Synthesis Judge, Verdict Router, Compare, Logic, Branch, Switch, Monitor |
| Structured loops | Loop Region, Loop State, Loop Next, Loop Break, Loop Continue, Loop Plan Builder, Loop Plan Gate |
| Memory & learning | Memory Recall, Model Fit, Model Map, Model Experiment, Memory Write, Reflection |
| Agents | Adaptive, Model, Review |
| Control | Classify, Fanout, Merge, Output |
| Legacy | Condition |

The small glyph and colored top border form a redundant visual legend. For
example, `[ ]`, `±`, and `[i:j]` are list operations; `ƒ`, `◈?`, and `◈Σ` are
deterministic examination, model examination, and attributed synthesis;
`⟳`, `z⁻¹`, `↻`, `↗`, and `↺` are region, state, next, break, and continue;
`FIT` and `MAP` are frozen model-fit evidence and bounded model execution. The
node card also prints its type-specific summary, so meaning never depends on
color or icon alone.

The search box matches node type and short hint. Clicking adds the node near
the screen center. Dragging uses the exact drop position. New IDs combine the
requested prefix, the current time in base 36, and a process-local counter.

The default label is made by capitalizing the first character of the internal
type. The operator can rename it immediately in the inspector.

### 4.2 Selection and deletion

- Selecting a node or edge opens its inspector.
- The inspector exposes an explicit delete button.
- Backspace and Delete are also registered as React Flow deletion keys.
- Deleting a node through the inspector removes all edges attached to it.
- The selected node gets a blue outline; selected edges become wider.

### 4.3 Canvas controls

The editor supplies React Flow pan/zoom controls, a pannable and zoomable
minimap, a 20 px dot grid, and fit-to-view. Loading a graph or returning to a
previously hidden Flows tab schedules a fit after the canvas becomes measurable.

`Node library` and `Inspector` are persistent labelled toggles rather than
hidden modes. The Inspector starts collapsed and opens when a node or edge is
selected. A preset may publish `stageNodeIds`, a presentation-only list of
real node IDs parallel to its stage descriptions. Clicking a stage collapses
the side panels and fits those exact nodes; it does not create hidden runtime
logic or a second execution graph.

If every stored node position is missing or exactly `(0, 0)`, the client runs
a simple layered layout. It computes depth from all edges, including data
edges, spaces layers by 260 px, and places nodes in a layer 130 px apart. Any
meaningful stored position disables this automatic layout.

### 4.4 Presets and custom copies

The editor initially loads `Adaptive Whiffletree` as a custom copy. Loading a
built-in preset clears its ID, appends `· Custom` to its name, and preserves
its descriptive `preset` metadata. This prevents an edit from overwriting the
built-in policy.

### 4.5 Save and run

- A graph without an ID receives a slug made from its name: lowercase,
  non-alphanumeric runs replaced by `-`, and leading/trailing hyphens removed.
- Saving is allowed even when compiler errors exist. This supports incomplete
  drafts.
- Running is disabled in the web editor while compiler errors exist.
- The server compiles again at task admission, so an invalid graph submitted
  through another client cannot run.
- Warnings do not block saving or running.
- User graphs are JSON files under `data/graphs` and are written through an
  atomic temporary-file rename.
- Built-in IDs are reserved and cannot be overwritten or deleted.
- A run stores the selected graph snapshot with the task. Later edits to the
  saved graph do not rewrite that task's graph history.

## 5. Port contract for every node

`in`/`next` below mean the unnamed top/bottom control handles. `*` means the
data input is required. Every data input has a maximum of one incoming edge.

| Node | Control ports | Typed inputs | Typed outputs |
|---|---|---|---|
| `input` | out `next` | — | — |
| `task-profile` | — | — | `prompt:text`, `complexity:number`, `taskKind:text`, `requiresBrowser:boolean`, `requiresVision:boolean`, `parallelBeneficial:boolean`, `profile:json` |
| `provider-state` | — | — | `provider:text`, `available:boolean`, `active:number`, `queued:number`, `capacity:number`, `coolingDown:boolean`, `state:json` |
| `literal` | — | — | `value:<configured type>` |
| `typed-list` | — | — | `list:list<T>`, `length:number` |
| `list-update` | — | `list:list<T>*`, `item:T*`, `condition:boolean` optional | `list:list<T>`, `changed:boolean`, `length:number` |
| `list-length` | — | `list:list<any>*` | `length:number`, `empty:boolean` |
| `list-select` | — | `list:list<T>*`, `index:number` optional | `item:T`, `itemId:text`, `found:boolean` |
| `list-slice` | — | `list:list<T>*`, `start:number`, `count:number` optional | `list:list<T>`, `length:number`, `sourceLength:number`, `hasMore:boolean` |
| `envelope` | — | — | `envelope:envelope<T>`, `keys:list<text>`, `length:number` |
| `envelope-get` | — | `envelope:envelope<T>*`, `key:text` optional | `item:T`, `itemId:text`, `found:boolean` |
| `fact-gate` | — | `actual:any*`, `expected:any`, `evidence:list<evidence>` optional | `assessment:assessment`, `verdict:text` |
| `verdict-router` | in `in`; out `pass`, `fail`, `unknown` | `assessment:assessment*` | — |
| `loop-region` | named `enter:*`, `next`, `continue`, `exit:*` inputs; `body:*`, `exit:*` outputs | `plan:loop-plan` optional | `activePlan:loop-plan` |
| `loop-state` | — | `initial:T*`, `next:T*` | `current:T`, `iteration:number`, `hasPrevious:boolean` |
| `loop-next` | in `in`; out `next` | `assessment:assessment` optional cause | — |
| `loop-break` | in `in`; out `break` | `assessment:assessment` optional cause | — |
| `loop-continue` | in `in`; out `continue` | `assessment:assessment` optional cause | — |
| `loop-plan-builder` | — | `purpose:text`, `workItems:list<work-item>`, `modelCandidates:list<model-candidate>`, `bindings:envelope<any>`, `conditions:list<loop-condition>` optional | `plan:loop-plan`, `planId:text` |
| `loop-plan-gate` | — | `plan:loop-plan*`, `actual:any*`, `evidence:list<evidence>` optional | `assessment:assessment`, `verdict:text` |
| `compare` | — | `a:any*`, `b:any*` | `result:boolean` |
| `logic` | — | `a:boolean*`, `b:boolean*` except for `NOT` | `result:boolean` |
| `branch` | in `in`; out `true`, `false` | `condition:boolean*` | — |
| `switch` | in `in`; one output per case plus `default` | `value:any*` | — |
| `monitor` | — | `value:any*` | `value:any` with inferred upstream type |
| `memory-recall` | — | — | `preferredModel:text`, `confidence:number`, `comparisonRecommended:boolean`, `memory:json` |
| `model-fit` | — | — | `snapshot:model-fit`, `candidates:list<model-candidate>`, `preferred:model-candidate`, `known:boolean` |
| `model-map` | in `in`; out `complete`, `partial`, `failed` | `subject:any*`, `candidates:list<model-candidate>*` | `results:list<model-result>`, success/failure counts |
| `rubric-examiner` | in `in`; out `evaluated` | `subject:any*`; optional evidence, model-fit, candidates | `assessment`, `verdict:text`, `selectedModel:model-candidate` |
| `synthesis-judge` | in `in`; out `evaluated` | `subject:list<model-result>*`; optional model-fit and candidates | `synthesis`, `text`, `assessment`, `selectedModel:model-candidate` |
| `model-experiment` | in `in`; out `next` | `recommendation:boolean` optional | — |
| `memory-write` | in `in`; out `next` | — | — |
| `reflection` | in `in`; out `next` | — | — |
| `condition` | in `in`; out `true`, `false` | — | — |
| `classify` | in `in`; one output per configured class | `context:any` optional | — |
| `adaptive` | in `in`; out `next` | `context:any` optional | — |
| `model` | in `in`; out `next` | optional `context:any`, `candidate:model-candidate` | `result:text`, `selectedModel:model-candidate` |
| `review` | in `in`; out `next` | optional `context:any`, `candidate:model-candidate` | `result:text`, `selectedModel:model-candidate` |
| `fanout` | in `in`; out `next` | — | — |
| `merge` | in `in`; out `next` | — | — |
| `output` | in `in` | — | — |

The `fanout` node has one visual output handle, but it intentionally accepts
multiple success edges from that handle. Those edges are its parallel branches.

## 6. Connection compiler

The web editor validates while drawing. The server repeats validation before
starting a task.

### 6.1 Channel inference

When a new edge is drawn, the editor tries channels in this order:

1. `data`
2. `control`

It accepts the first channel for which the source handle is an output port and
the target handle is an input port. Because data and control handles occupy
different sides and use different IDs, this normally has one unambiguous answer.

### 6.2 Per-edge checks

An edge is rejected when:

- either endpoint node does not exist;
- it connects a node to itself, except the explicit typed
  `loop-state.current → loop-state.next` feedback boundary;
- the chosen source handle is not an output on that channel;
- the chosen target handle is not an input on that channel;
- the source and target data types are incompatible;
- a single-connection data input is already occupied;
- an identical edge already exists with the same endpoints, handles, channel,
  and outcome kind.

Type compatibility is exact equality except that `any` on either side is a
wildcard. No implicit `text`-to-`number`, `number`-to-`boolean`, or JSON
conversion occurs at connection time.

The monitor's output type is recursively inferred from its input source. If a
cycle or missing source prevents inference, its type falls back to `any`.

### 6.3 Whole-graph diagnostics

| Severity | Diagnostic | Meaning |
|---|---|---|
| Error | Duplicate node ID | Node identity must be unique |
| Error | Duplicate edge ID | Edge identity must be unique |
| Error | Invalid connection | One of the per-edge checks failed |
| Error | Structured-control violation | A language-v2 cycle, scope crossing, missing finite bound, invalid escape target, or stale iteration-data path is not representable as a structured loop |
| Warning | Data edge has `limit`/`fail` kind | Data evaluation ignores outcome kinds |
| Error | Missing Input | A control program must have one entry |
| Error | Multiple Inputs | A control program may have only one entry |
| Warning | Missing Output | The last reached stage becomes the result |
| Error | Missing required data port | Required typed input has no edge |
| Warning | Unconfigured Model/Review | Provider or model is absent; runtime would fail if reached |
| Error | Provider State not configured | No provider was selected to observe |
| Error | Partial reflection model | Provider and model must both be present or both be absent |
| Warning | Open Branch route | `true` or `false` has no control connection |
| Error | Typed-data cycle | Lazy value evaluation must be acyclic |
| Warning | Unreachable control node | A control-stage node cannot be reached from Input |
| Error | Invalid extension mounts | IDs, arguments, or implicit policy violate their bounded contract |
| Error | Ambiguous control output | More than one edge leaves the same outcome/handle even though the node can execute only one; Fanout's default success handle is the sole multi-route exception |
| Error | Invalid Merge input | Legacy Merge is not a proven convergence of at least two distinct branches owned by one nearest Fanout |
| Error | Unstructured control cycle | A legacy control SCC/back-edge is not a durable loop and must be expressed as a language-v2 Loop Region |

Data-only node types are exempt from control reachability warnings because
their reachability is through typed dependencies. The exempt set is Task
Profile, Provider State, Literal, Typed List and its transforms, Envelope and
Envelope Get, Fact Gate, Loop State, Loop Plan Builder/Gate, Compare, Logic,
Monitor, Memory Recall, and Model Fit.

Extension mounts are limited to 16 unique canonical `ext_<64 hex>` IDs per
node. Arguments must be strings keyed only by mounted IDs, at most 16 entries,
and no larger than the frozen catalog's argument-byte limit (32 KiB by default).
The implicit policy must be `inherit`, `allow`, or `deny`.

### 6.4 What the compiler does not currently reject

These are current implementation limits, not recommended graph shapes:

- Switch case names and classifier class names are not checked for duplicates.
- Open Switch or Classify outputs do not produce the same warning as open
  Branch outputs.
- Multiple Output nodes are permitted.
- An unconfigured Model/Review is only a warning, but throws if execution
  reaches it.
- The web inspector's numeric min/max attributes improve editing but are not a
  complete schema validator. Runtime code defensively clamps the most
  important adaptive/learning values.

## 7. Control runtime

The main engine is in [`server/src/engine.ts`](../server/src/engine.ts).

### 7.1 Admission and entry

1. The server compiles the graph and rejects any error diagnostic.
2. It finds the single `input` node.
3. It freezes the task's graph, workspace, references, instructions, extension
   catalog, and extension invocations into the durable task record.
4. General recursive execution begins at Input with an empty upstream-text
   array. The special recoverable language-v2 `input | merge | output` linear
   scheduler instead seeds Input with the exact operator prompt so a pure
   passthrough graph returns that prompt. Legacy Merge is reserved for proven
   Fanout convergence and cannot be used as a linear placeholder.

In the general model/branch/adaptive engine, the original operator prompt is
not inserted into the upstream-text array. Every model-like node receives it
separately in its generated prompt.

### 7.2 Text propagation

Control nodes pass `string[]` payloads. Their important propagation rules are:

| Node behavior | Text passed onward |
|---|---|
| Input | Existing inputs unchanged; normally empty in the recursive engine, exact prompt in the recoverable pure-linear scheduler |
| Branch/Switch/Condition | Inputs unchanged down the selected route |
| Memory Write | Inputs unchanged after the durable side effect |
| Reflection | Inputs unchanged; reflection output is not user output |
| Model Experiment skipped | Inputs unchanged |
| Model Experiment completed | Judge synthesis appended to existing inputs |
| Model/Review | Model response replaces prior inputs |
| Classify | Classifier response becomes the selected route's input |
| Adaptive | Adaptive final response replaces prior inputs |
| Merge | Inputs concatenated with two newlines into one string |
| Output | Inputs concatenated with two newlines and emitted as final text |

Model prompts have this logical order:

```text
<optional role/system prefix>

## Original task
<operator prompt>

## Upstream output
<upstream values separated by horizontal rules>
```

Frozen extensions and persistent instructions are prepared and prefixed before
provider dispatch. Frozen references are delivered natively when supported or
as bounded text fallback according to their per-provider delivery plan.

### 7.3 Control-edge selection

- A normal node follows its single outgoing `success` control edge. Admission
  rejects multiple edges on the same outcome and output handle rather than
  silently relying on saved edge order.
- Branch and Switch select a named success edge.
- Classify matches a success-edge label to the model's class response.
- Fanout schedules **all** outgoing success branches through its explicit
  `maxParallel` worker bound.
- On a fixed model-like failure, `limit` chooses the first limit edge and any
  other error chooses the first fail edge.
- If no matching failover edge exists, that chain returns unsuccessful.
- If a normal node has no success edge, the chain ends successfully at that
  node and its current text becomes the terminal result.
- Output is always terminal.

Branch/Switch route matching first uses `sourceHandle`. It also accepts an edge
label case-insensitively for legacy graphs. Named router edges must remain
`success` edges; changing one to `fail` or `limit` removes it from normal route
selection even though its handle is still visible.

Failover starts the fallback stage with the inputs that reached the failed
node, not with partial failed-model output. A `failover` event records the
transition.

### 7.4 Depth guard

Recursive control execution retains a 100-hop defense-in-depth guard for a
corrupt, externally injected, or already-running legacy snapshot. Normal
admission rejects every legacy control cycle; the hop guard is not an authored
loop or a normal completion condition.

### 7.5 Provider scheduling

Every provider call acquires a provider-local concurrency slot first.

- Default concurrency: 2 for Claude, Codex, and GLM; 1 for Kimi ACP and Kimi
  API.
- Environment variables such as `SPAGHEDAG_CODEX_CONCURRENCY` override these
  positive integer limits.
- Excess calls wait in FIFO order.
- Aborting the task removes its queued waiter.
- A detected provider usage limit creates a durable cooldown, rejects queued
  calls, and makes that provider unavailable to adaptive ranking.
- The default cooldown is five minutes and is configurable with
  `SPAGHEDAG_LIMIT_COOLDOWN_MS`.
- A successful provider response clears expired cooldown state and records the
  last-success time.

Provider installation/authentication probes are cached for 30 seconds. Adaptive
ranking may therefore retain a just-changed configured flag for that interval,
while active/queued/cooldown load is sampled from the live scheduler on every
ranking pass.

## 8. Lazy typed-value runtime

Typed nodes never execute merely because they are visible or connected. A
Branch, Switch, or Model Experiment requests one of its data inputs; the engine
then recursively evaluates only the upstream nodes required to produce it.

### 8.1 Evaluation algorithm

1. Return the node's cached output map if present.
2. Reject recursion into an already-active node as a data cycle.
3. Emit `node-start` for the data node.
4. Compute all outputs of that node, recursively reading its connected inputs.
5. Cache the complete output map by node ID.
6. Emit `routing-value` for each output that has an outgoing data edge.
   Monitor always emits its observed value when evaluated.
7. Emit a zero-token `node-end`.

An unused data node is never evaluated and produces no transcript events.

### 8.2 Cache lifetime and live values

The cache is global to the active run, not to one edge. Reusing the same data
node before a cache clear returns the same snapshot.

- Branch clears the entire value cache before reading its condition.
- Switch clears the entire value cache before reading its value.
- Model Experiment clears the cache before reading a connected recommendation.
- Static nodes such as Literal are recomputed after a clear as well, which is
  cheap.
- Provider State is therefore re-sampled at each routing boundary that depends
  on it.
- Task Profile and Memory Recall are also recomputed at those boundaries,
  although the task prompt itself is frozen.

## 9. Core and legacy node types

This section retains the detailed behavior of the original control, model, and
learning primitives. Collection, examination, structured-loop, model-fit/map,
and synthesis primitives are specified with their exact ports in section 5
and their shared execution invariants in section 13.

### 9.1 Input (`input`)

Purpose: the unique control entry.

- No configuration beyond label.
- Emits immediate `node-start` and zero-token `node-end`.
- Adds no upstream text in the general recursive engine. In the special
  recoverable pure-linear scheduler, its work item is deliberately seeded with
  the exact prompt and Input passes that seed through unchanged.
- The original prompt remains available to every model-like stage separately.
- Exactly one Input is required by the compiler.

### 9.2 Task Profile (`task-profile`)

Purpose: deterministic task-shape signals. It does not call a model.

The profiler examines the lowercase prompt plus bounded reference
classification text. Verified visual references can force the vision signal
even when the prompt does not mention an image.

#### Outputs

- `prompt`: the original operator prompt, not the appended reference classifier
  text.
- `complexity`: integer 1–5.
- `taskKind`: one of `simple`, `text-code`, `architecture`, `review`,
  `research`, `multimodal`, or `general`.
- `requiresBrowser`: research/browser keywords matched.
- `requiresVision`: visual keywords or verified visual reference.
- `parallelBeneficial`: comparison/alternative/parallel/ambiguity keywords or
  complexity 5.
- `profile`: full JSON containing the above plus primary category, all matched
  categories, `longHorizon`, `highRisk`, and diagnostic signals.

#### Complexity calculation

1. Start at 1 when exact/small-work phrases match (`reply exactly`, `answer
   only`, `rename`, `typo`, `one-line`, `small change`, `quick fix`); otherwise
   start at 2.
2. Add 1 when prompt length exceeds 900 characters.
3. Add another 1 when it exceeds 2,600 characters.
4. Add 1 for at least four Markdown/numbered list steps.
5. Add 2 for architecture/migration/long-horizon/orchestration/distributed or
   cross-cutting terms.
6. Add 1 for security/auth/payment/destructive/production/deploy/migration or
   privacy risk terms.
7. Clamp to 1–5.

Task kind precedence is: exact/simple, vision, architecture, review, research,
code/text-code, then general. `longHorizon` is true for architecture,
complexity at least 4, or at least five explicit steps. `highRisk` follows the
risk keyword match.

Categories are more specific and may contain several entries, including
security, bug-fix, testing, refactor, frontend UI, backend API, data/database,
documentation, infrastructure, architecture design, code review, research,
multimodal, feature implementation, quick change, or general.

### 9.3 Provider State (`provider-state`)

Purpose: a live deterministic view of one provider's scheduler state.

Setting:

- `provider`: Claude, Codex, Kimi, Kimi API, or GLM. Required.

Outputs:

- `provider`: selected provider ID.
- `available`: scheduler is not cooling down **and** active calls are below
  capacity.
- `active`: calls currently holding capacity.
- `queued`: calls waiting for capacity.
- `capacity`: configured maximum concurrency.
- `coolingDown`: a cooldown timestamp exists in the future.
- `state`: the full scheduler snapshot, including recent limit/success metadata
  when available.

If no scheduler snapshot exists, evaluation fails. The normal scheduler always
creates a state row for every canonical provider.

This node reports scheduler capacity/cooldown only. `available: true` does not
prove that the provider is installed, authenticated, or otherwise configured;
adaptive model eligibility separately checks provider configuration.

### 9.4 Literal (`literal`)

Purpose: a typed constant.

Supported types and coercion:

- `text`: `String(raw)`.
- `number`: numeric conversion; rejects `NaN` and infinity.
- `boolean`: an actual Boolean is preserved; otherwise case-insensitive
  `true`, `1`, `yes`, and `on` mean true and everything else means false.
- `json`: a non-string value is preserved; a string is parsed with
  `JSON.parse`, and invalid JSON fails evaluation.

Changing the type in the inspector resets its value to `""`, `0`, `false`, or
`{}`. The JSON editor stores its current text immediately; validation happens
when the node is evaluated.

### 9.5 Compare (`compare`)

Purpose: compare required `A` and `B` values and emit a Boolean.

Operators:

- `equals`: primitive `Object.is`; objects/arrays compare their
  `JSON.stringify` output.
- `not-equals`: inverse of `equals`.
- `contains`: case-insensitive `String(A).includes(String(B))`.
- `greater-than`: `Number(A) > Number(B)`.
- `at-least`: `Number(A) >= Number(B)`.
- `less-than`: `Number(A) < Number(B)`.
- `at-most`: `Number(A) <= Number(B)`.

Object equality is serialization equality, so property order matters. A cyclic
object compares unequal because it cannot be serialized. Numeric operators use
JavaScript number coercion; nonnumeric values normally produce `false` through
`NaN` comparisons.

### 9.6 Logic (`logic`)

Purpose: Boolean combination.

- `AND`: `A && B`
- `OR`: `A || B`
- `XOR`: `A !== B`
- `NOT`: `!A`; the B port becomes optional

Inputs pass through JavaScript `Boolean(...)` at runtime even though the
connection contract expects Boolean values.

### 9.7 Branch (`branch`)

Purpose: convert one Boolean data value into one of two control routes.

- Clears the typed-value cache.
- Lazily reads required `condition`.
- JavaScript truthiness chooses `true` or `false`.
- Emits a `route-decision` containing the raw value, chosen branch, and next
  node when connected.
- Passes upstream text unchanged.
- If the selected route is unconnected, the chain ends successfully with its
  current text.

### 9.8 Switch (`switch`)

Purpose: convert one arbitrary value into one of several named control routes.

- Clears the typed-value cache.
- Converts the input with `String(value).trim().toLowerCase()`.
- Compares that text to trimmed, lowercase configured case names.
- Exact match chooses that named output; otherwise it chooses `default`.
- Matching is case-insensitive but not substring-based.
- Objects become `[object Object]`, not serialized JSON.
- Passes upstream text unchanged.
- An unconnected selected route ends the chain successfully.

When `cases` is absent, the port contract falls back to `case-a`, `case-b`, and
`default`. A newly created Switch instead starts with `simple`, `text-code`,
`architecture`, and `default`.

### 9.9 Monitor (`monitor`)

Purpose: an identity transform that makes one typed value visible in the run
transcript.

- Reads its required input.
- Returns the exact same value.
- Its output type is inferred from the connected upstream output.
- Always emits a `routing-value` when evaluated, even when its own output is
  not observed by another edge.
- It still needs a downstream consumer to trigger lazy evaluation in the first
  place.

### 9.10 Memory Recall (`memory-recall`)

Purpose: expose durable knowledge and contextual model-competence evidence as
typed values. It never excludes a model.

Settings:

- `scope`: project, global, or both; default both.
- `query`: optional knowledge-entry search/topic.
- `taskKind`: optional kind override used for the recall query.

Outputs:

- `preferredModel`: `provider/model` for the highest-ranked competence row, or
  an empty string.
- `confidence`: competence confidence from 0–1, or 0.
- `comparisonRecommended`: true when no preferred model exists, confidence is
  below 0.55, or the task profile says parallel work is beneficial.
- `memory`: JSON with `evidence` knowledge entries and `competence` rows.

The scope/query controls the human-readable knowledge entries. Competence is
still computed from contextual observations with discounted cross-project
backoff. An adaptive node also reads competence directly; connecting Memory
Recall is not required for adaptive learning to influence model ranking.

Each task freezes a canonical learning-project key independently from its
physical execution root. Fanout worktrees and fork descendants inherit that
key, so their observations aggregate with the parent project. The physical
worktree root is still used to classify an observation's relative project
area. Reopen and export preserve both truths; unrelated projects remain
cross-project backoff evidence rather than being merged by path coincidence.

Only outputs with connected data edges are emitted individually as
`routing-value` events. A separate `memory-recall` summary event is always
emitted when the node is evaluated.

### 9.11 Model Experiment (`model-experiment`)

Purpose: optionally buy side-by-side model evidence and append an independent
judge's synthesis to the control stream.

Settings:

- `mode`: `auto`, `always`, or `never`; default `auto`.
- `stage`: the skill context being measured: `plan`, `execute`, or `verify`.
- `maxCandidates`: requested candidates, clamped to 2–4.
- `minValue`: comparison threshold, clamped to 0.20–0.95.
- `cooldownHours`: same-context cooldown, at least one hour in automatic mode.
- Optional `recommendation` Boolean data input.

Automatic information value combines:

- 38% uncertainty in the top two candidates' learned competence;
- 27% ambiguity from the top-two capability-score margin;
- 35% task stakes from complexity, high risk, and long-horizon status;
- minus 0.42 when a matching comparison ran inside the cooldown.

Simple/complexity-1 work is assigned value 0.08 and skipped. Fewer than two
ranked candidate models is value 0 and skipped (the current reason string calls
these “model families,” although the initial count is model rows). The later
proposal selector enforces actual provider-family diversity; if it cannot
complete two diverse proposals, the experiment skips.

The optional graph Boolean is an additional gate:

- `false` vetoes an automatic comparison.
- `true` does **not** force one past the cost/stakes/cooldown estimator.
- `always` ignores both gates and forces the attempt.
- `never` always skips.

When running:

1. Rank candidates for the requested skill context.
2. Select 2–4 candidates from different provider families. Kimi ACP and Kimi
   API count as the same family.
3. Run them concurrently in read-only mode.
4. If fewer than two finish, skip optional learning and continue.
5. Select a judge while excluding candidate provider families.
6. Ask it for a synthesis plus structured 0–1 scores.
7. Store the comparison and quality observations.
8. Append the judge output to upstream guidance.

If an independent judge is unavailable, the optional experiment is skipped so
core execution can continue. Child model calls carry their own usage events;
the parent experiment node ends with zero direct token usage.

### 9.12 Memory Write (`memory-write`)

Purpose: persist upstream text as conservative, consolidating knowledge.

Settings:

- `scope`: project or global; default project.
- `kind`: project note, model insight, comparison, decision, lesson, or
  reflection. The web picker exposes every kind except comparison because
  structured comparison records normally come from Model Experiment.
- `title`: optional; otherwise generated from node label, task category, and
  project area.
- `tags`: configured list. If the property is absent, task/category/area tags
  are generated; an explicitly empty list stays empty.
- `confidence`: default 0.72, clamped to 0–1 by knowledge storage.

The body is all upstream text joined with two newlines. If that is blank, the
original prompt becomes the body. The node writes neutral outcome evidence and
passes upstream text unchanged.

Generated records consolidate by a stable flow/context key or conservative
lexical plus structured-context similarity. A match increments occurrence and
outcome tallies and adds materially new text as a dated addendum. Exact
duplicate text increments evidence without duplicating the body. Manual notes
are not implicitly consolidated.

### 9.13 Reflection (`reflection`)

Purpose: periodically turn execution/comparison evidence into a small number
of editable project memories without replacing the task result.

Settings:

- `cadence`: `when-due` or `always`.
- `everyObservations`: threshold; runtime requires at least 2.
- `maxEntries`: clamped to 1–8.
- Optional reflection `provider`, `model`, and `effort`. Provider and model
  must be configured together; otherwise an adaptive judge is selected.

`when-due` counts model observations since the most recently updated project
reflection. Below threshold it emits a cheap skip event and passes through.

When due, the read-only judge receives:

- the current task;
- at most 20,000 characters of upstream evidence;
- up to 30 contextual competence rows;
- up to 20 relevant memories with bounded bodies;
- a request for a structured `<memories>` record.

Structured results are capped to the configured maximum and consolidated into
project memory. If parsing yields no entries, the entire judge response is
stored as one low-confidence (`0.4`) unstructured reflection. Reflection output
is intentionally discarded from the user-facing control stream; the original
upstream text passes through unchanged.

All reflection model calls run with denial/read-only permission policy.

### 9.14 Legacy Condition (`condition`)

Purpose: the old combined profile-and-branch node. New graphs should normally
compose Task Profile, Provider State, Compare/Logic, and Branch instead.

Signals:

- `complexity`
- `task-kind`
- `requires-browser`
- `requires-vision`
- `parallel-beneficial`
- `provider-available`

Operators are case-insensitive `equals`, case-insensitive `contains`, and
numeric `at-least`. The node emits a durable `condition` event and takes its
named true/false success edge. For legacy graphs, it falls back to the first
success edge when no named match exists.

Important distinction: `provider-available` checks only the scheduler's
cooldown availability flag. The newer Provider State node's `available` output
also requires active calls to be below capacity. Neither signal proves that the
provider is installed/authenticated; use adaptive eligibility or configured
provider information for that question.

### 9.15 Classify (`classify`)

Purpose: use one fixed model to choose a configured class route.

Settings:

- `classes`: output-port names.
- `classifierModel`: provider and model.
- `runtime`: ACP or legacy.
- `permissionPolicy`: defaults to deny for ACP classification.
- `effort`: optional reasoning level.

The generated instruction asks for exactly one class label and nothing else.
Routing tries:

1. exact lowercase response equals an edge label;
2. response contains a configured class edge label;
3. first success edge as fallback.

The emitted `classify` event reports the matched label or `(no match)`. The
classifier response, not the previous upstream text, becomes the selected
route's input.

### 9.16 Adaptive (`adaptive`)

Purpose: profile work, select a model separately for each stage, plan complex
tasks, optionally compare independent approaches, execute, verify, revise, and
replan around unavailable providers.

Settings:

- `strategy`: balanced, quality, or throughput.
- `maxParallel`: 1–4 read-only plan lanes/subtask workers.
- `maxWaves`: 1–5 outer execution/verification revision waves.
- `independentReview`: enables risk-based verification.
- `permissionPolicy`: execution-stage approval policy.
- `browserMode`: browser available when the task/subtask needs it.
- `modelExperiment`: optional internal side-by-side learning policy.
- `timeoutSec`: per synthetic model turn.

The complete adaptive algorithm is in [Adaptive execution](#11-adaptive-execution).

### 9.17 Model (`model`)

Purpose: one fixed provider/model call.

It receives optional role text, original task, and upstream text. Its response
replaces upstream text. Success takes the first success edge. A usage limit
takes the first limit edge; other failures take the first fail edge.

Every completed attempt records a contextual model observation containing
mechanical status, duration, token use, task/category/area/stage, effort,
selection explanation, and tool-path evidence.

### 9.18 Review (`review`)

Purpose: one fixed provider/model review call.

It behaves like Model but automatically prefixes this contract before any
custom role:

> Critically review upstream work against the original task, identify defects,
> gaps and risks, and do not re-implement it.

Its response replaces upstream text, and its observation stage is `verify`.
Read-only behavior is requested by the prompt, but actual tool permissions are
still determined by the configured runtime/session/permission policy.

### 9.19 Fanout (`fanout`)

Purpose: run every outgoing success child under a visible concurrency and
settlement policy.

Settings:

- `shared`: every branch receives the same working directory.
- `git-worktree`: request one detached clean worktree per branch.
- `maxParallel`: required integer from 1 through 16.
- `fanoutFailurePolicy`: required `fail_fast` or `collect_all`.

For worktree isolation:

- Successful creation emits a workspace event and changes that branch's CWD.
- The retained worktree path is prepended to branch output for downstream
  inspection/merge.
- Dirty, non-Git, or failed worktree creation rejects that branch before its
  graph executes; requested isolation never falls back to the shared directory.
- Worktrees are retained and keyed by task/Fan-out/branch. A later task
  continuation through the same branch reuses that exact workspace and native
  session; language-v2 rejects Fan-out inside Loop Regions, so loop iterations
  cannot accidentally alias one retained branch workspace.

After all branches finish, the driver groups deferred Merge hits owned by that
exact Fanout, combines their inputs, and resumes each merge. A nested Fanout
passes an outer Merge hit upward to the outer owning driver instead of running
it prematurely with one branch's partial inputs. Terminal branch outputs and
merge continuations are concatenated, and nested ownership may repeat through
the enclosing Fanout stack.

`fail_fast` stops starting new branches after the first terminal branch
failure; already-running branches settle. `collect_all` runs every branch
within the bound and retains each result. If any branch remains unsuccessful
after its own failovers, Fanout takes its first fail edge when present;
otherwise Fanout is unsuccessful. Fanout does not have a distinct aggregate
limit route—the child stages handle their own limit edges first.

### 9.20 Merge (`merge`)

Purpose: join branch text.

- When a fanout branch reaches Merge, execution is deferred and the branch's
  current inputs are reported to the fanout driver.
- Admission proves one nearest unique owning Fanout, at least two distinct
  ordinary-success source stages, and attribution to at least two of that
  Fanout's direct branches. The owning driver collects those hits and executes
  Merge exactly once.
- Sources from only one branch, unrelated Fanouts, direct Fanout-to-Merge
  edges, router/failover entries, and ordinary non-Fanout Merge shapes are
  rejected as `merge-input-invalid` instead of looking like a join they cannot
  perform.
- A language-v2 pure-host Merge remains an ordinary typed passthrough in the
  structured scheduler. That is distinct from legacy recursive Fanout
  convergence.

### 9.21 Output (`output`)

Purpose: terminal result.

- Joins inputs with two newlines.
- Emits one `text` event containing the result.
- Emits zero-token `node-end`.
- Does not follow another edge.
- If no Output exists, the last reached stage's text becomes the result and the
  compiler reports only a warning.

## 10. Shared fixed-model settings

The inspector exposes these for Model and Review, with a related subset for
Classify and Adaptive.

### 10.1 Provider and model

The provider list shows configured and unconfigured providers. Unconfigured
providers are disabled in the fixed-model picker. The model picker is filtered
by provider and retains an out-of-date saved selection as a `(stale)` option so
the operator can see and repair it.

Selecting a new provider clears the model. Selecting Kimi API forces the legacy
runtime because Kimi API is a tool-less transport, not an ACP backend.

### 10.2 Runtime

- `acp`: persistent native agent session with structured messages, reasoning,
  tools, approvals, references, and possible continuation.
- `legacy`: one-shot provider CLI/API invocation.

Old graphs with omitted runtime behave as legacy for fixed Model/Review nodes.
New nodes default to ACP.

### 10.3 Approval policy

- `ask`: choose a conservative advertised mode and pause on escalation
  requests.
- `allow`: use the normal agent mode and automatically select an allow-once
  option for escalation requests.
- `deny`: choose a read-only/don't-ask/plan mode when possible and reject
  remaining escalation requests.

Host-brokered filesystem writes and terminal operations are also checked; the
runtime does not rely solely on vendor modes.

### 10.4 ACP session mode

An optional raw mode string such as `agent`, `read-only`, or `plan`. When set,
it overrides automatic mode choice. The backend must actually advertise or
understand the chosen mode.

### 10.5 Browser mode

- `off`: no agent-side Playwright MCP.
- `headless`: isolated browser without a visible window.
- `headed`: isolated visible browser window.

For Adaptive, browser tools are supplied only when the current task/subtask
profile says browsing is needed. A configured browser mode does not force a
browser into every turn.

### 10.6 Effort

The picker uses model-specific reasoning levels, falling back to the provider's
union of levels. Blank means provider default for a fixed node. Adaptive effort
is selected per stage as described below.

### 10.7 Role

Role is a prompt prefix, not a separate hidden provider role. Review adds its
review contract before the custom text. The role is already folded into the
prompt before legacy providers are called.

### 10.8 Timeout

Timeout is per provider turn, not per whole graph. Default for newly created
Model/Review/Adaptive nodes is 1,800 seconds. Adaptive Long Horizon's deep node
uses 3,600 seconds. Timeout aborts that provider turn and produces an error;
the surrounding node may then replan or use a fail edge.

### 10.9 Skills & Commands

The web inspector exposes node-local extension controls for Model, Review, and
Adaptive:

- Up to 16 canonical frozen extension IDs.
- Exact raw argument strings with live byte counts.
- `inherit`, `allow`, or `deny` implicit activation.
- Removing an ID also removes its stored arguments.

At task admission, IDs resolve against the task-frozen catalog. Raw arguments
stay unexpanded in the graph and are expanded only after the catalog freezes.
Graph-explicit mounts outrank task-explicit, task-implicit, and graph-implicit
matches. Equally ranked explicit mounts with conflicting arguments fail closed.

Synthetic Adaptive/Experiment/Reflection node IDs inherit the longest matching
parent graph node's extension configuration. `deny` suppresses implicit catalog
activation for that node, but never suppresses an explicitly mounted or
turn-selected definition.

### 10.10 Managed MCP servers

Task admission may capture the enabled managed-MCP catalog, freeze an explicit
set of stable server IDs, or bind no managed servers. Enabled and explicit
selection require the exact live catalog digest; omission intentionally means
the server's admission-time enabled default rather than a client guess.

Model, Review, Adaptive, Model Map, Rubric Examiner, and Synthesis nodes expose
only narrowing controls over the task-frozen set:

- `inherit` uses the frozen task selection;
- `none` attaches no managed MCP server to that node; and
- `explicit` names a nonempty subset of frozen stable IDs.

The compiler rejects unknown IDs, duplicates, over-limit sets, MCP selection on
non-provider nodes, and any attempt to widen beyond the task snapshot. Runtime
selection is resolved before provider dispatch. ACP receives the exact narrowed
configuration; a legacy/non-ACP path with a nonempty set returns
`mcp_runtime_unsupported` rather than silently omitting it. Cyan
`mcp-session-configuration` events show prepared, adapter-accepted, and failed
phases with catalog/configuration digests and safe server identities. They prove
configuration admission only: timeout is advisory, health/tool enumeration is
unavailable, OAuth is unsupported, and provider tool policy remains unverified.

## 11. Adaptive execution

### 11.1 Stage sequence

```mermaid
flowchart TD
    P["Deterministic task profile"] --> Q{"Long horizon or complexity ≥ 4?"}
    Q -->|"yes"| L["Read-only adaptive planner"]
    Q -->|"no"| E["Execution"]
    L --> M{"Valid adaptive-plan manifest?"}
    M -->|"yes"| S["Dependency scheduler"]
    M -->|"no"| E
    S --> V{"Independent review required?"}
    E --> V
    V -->|"no"| O["Final adaptive output"]
    V -->|"VERDICT: COMPLETE"| O
    V -->|"REVISE and waves remain"| E
    V -->|"revision limit"| O
```

An optional internal Model Experiment may run after planning and before core
execution when `maxParallel > 1` and experiment mode is not `never`.

### 11.2 Planner and manifest

Planning runs when `longHorizon` is true or complexity is at least 4. It is
read-only. The planner is asked for prose plus:

```jsonc
{
  "subtasks": [{
    "id": "short-id",
    "title": "Short title",
    "goal": "Concrete outcome",
    "kind": "text-code",
    "complexity": 3,
    "dependsOn": ["other-id"],
    "readOnly": false,
    "needsBrowser": false,
    "needsVision": false
  }]
}
```

The parser accepts a marked `<adaptive-plan>...</adaptive-plan>` payload, or
falls back to the first JSON code fence. It then:

- keeps at most 24 rows;
- sanitizes IDs to 64 characters of letters, digits, `.`, `_`, or `-`;
- drops duplicate IDs and rows without goals;
- clamps rounded complexity to 1–5, default 3;
- limits dependencies to 24 strings;
- drops self-dependencies and references to unknown IDs;
- defaults unknown task kinds to `general`;
- treats `readOnly`, `needsBrowser`, and `needsVision` as true only for literal
  JSON `true`.

Invalid/missing structured data does not fail planning. Planner prose stays as
guidance and the Adaptive node falls back to a normal execution stage.

### 11.3 Subtask dependency scheduler

While subtasks remain:

1. Find rows whose declared dependencies are complete.
2. Sort ready work by complexity, then ID.
3. Inspect the first row.
4. If it is writable, run only that row.
5. If it is read-only, batch ready read-only rows of exactly the same
   complexity, up to `maxParallel`.
6. Give each row only the outputs of its declared dependencies plus common
   guidance.
7. Fail the Adaptive node if any scheduled row fails after provider replanning.

An unresolved dependency cycle fails explicitly. Writable shared-workspace
subtasks never run in parallel through this scheduler.

The scheduler's dependency batches are also called “waves” in events, but they
are **not** capped by `maxWaves`. `maxWaves` caps the later
execution/verification revision loop. A 24-row dependency chain can therefore
produce more than five scheduling-wave events.

### 11.4 When independent review runs

Review is required when `independentReview` is not false and at least one is
true:

- complexity is at least 3;
- task is high risk;
- task is long horizon.

The verifier is read-only and is asked to begin with exactly
`VERDICT: COMPLETE` or `VERDICT: REVISE`.

- COMPLETE appends the verification report and stops.
- Any other verdict requests another execution wave when one remains.
- At the configured wave limit, the remaining verification report is appended
  with a “revision limit reached” heading.
- Each new execution/verification attempt re-ranks current models.

The verifier excludes the previous whole-task/last-subtask executor's provider
family and the planner's provider family when alternatives exist. It does not
currently exclude every provider used by every earlier planned subtask.

### 11.5 Candidate eligibility

For every stage, Adaptive starts from provider-advertised capability profiles
and filters to:

- configured providers;
- providers not excluded by family;
- models with image modality when vision is required;
- models whose provider is not in scheduler cooldown;
- agentic models for actual `execute` stages.

Tool-less Kimi API models can participate in planning, proposals, judging, and
verification, but not workspace execution.

### 11.6 Capability score

Each model profile has 1–5 scores for routing, coding, text coding, planning,
review, long horizon, vision, research, and speed. Stage-specific weights are:

- route: routing ×5, speed ×3;
- plan: planning ×5, long horizon ×4 for long-horizon work (otherwise ×1),
  review ×1;
- judge: review ×5, planning ×3, long horizon ×2 when applicable;
- verify: review ×5, coding ×2 for text-code work (otherwise ×1), vision ×4
  when required;
- execute/propose: task-dependent coding/text-coding/planning/long-horizon/
  vision/research/speed weights.

Additional adjustments:

- +8 for a text-coding specialist on text-code work;
- +5 for a long-horizon specialist on long-horizon work;
- subtract `12 × (active + queued) / capacity` for live provider load;
- throughput strategy adds `speed × 4`;
- quality strategy subtracts 1 from maximum-speed profiles;
- learned contextual adjustment is capped to ±8;
- non-quality strategies may subtract up to 2.5 for observed time/token cost
  when evidence confidence is at least 0.35.

Ties sort by provider ID, then model ID. The transcript records the selected
score, reasons, and up to three alternatives.

### 11.7 Adaptive effort selection

Desired effort is selected before scoring evidence at that effort:

- route: low;
- complexity 5, or long-horizon planning: max;
- complexity 4, judge, or verify: high;
- simple task: low;
- otherwise: model default, usually medium/high.

If a model lacks the desired level, the nearest supported level is chosen from
`minimal < low < medium < high < xhigh < max < ultra`. The decision event
explains both the target and any fallback.

### 11.8 Replanning after failure

Each adaptive stage gets up to three attempts:

1. Rank against current provider info, live scheduler state, and learned
   evidence.
2. Run the top selection.
3. On error or limit, exclude that provider family.
4. Emit a replan event and rank again.

If all attempts fail, the adaptive stage returns an error. Provider limits are
absorbed as internal replanning; after alternatives are exhausted the parent
Adaptive node currently reports `error`, so its outer `fail` edge is used
rather than preserving a final `limit` status.

### 11.9 Adaptive permissions and browser behavior

- Plan, propose, judge, and verify stages force `deny`/read-only policy.
- Planned `readOnly: true` subtasks also force deny.
- Execute uses the Adaptive node's configured approval policy, default ask.
- Browser tools are attached only when the current task/subtask says they are
  needed, using the node's configured browser mode.
- Each synthetic stage has its own timeout and provider concurrency slot.

## 12. Learning and memory mechanics

### 12.1 Model observations

Every fixed and adaptive model attempt records:

- run/node identity;
- provider/model and reasoning effort;
- task kind, primary and related categories;
- project area and how it was inferred;
- stage;
- selection score, reasons, and alternatives when adaptive;
- mechanical status, latency, and tokens;
- optional independent quality score and comparison identity.

Tool/file paths take precedence over task-text area inference. Areas may be a
top-level directory, `src/<child>`, `tests`, `docs`, `project-wide`, or
`cross-area`.

### 12.2 Competence aggregation

Evidence is context-weighted:

- exact category: 1.0; related category: 0.72; same coarse kind: 0.24; other:
  0.08;
- exact area: 1.0; related parent: 0.72; project-wide: 0.48; cross-area: 0.55;
  unrelated: 0.14;
- exact effort: 1.0; adjacent effort: 0.5; missing effort: 0.45; farther: 0.2;
- another project's evidence: 0.18 before other discounts;
- age decays with a 90-day half-life.

Mechanical completion and independent judged quality remain separate.
Comparison-only score rows do not make a model appear faster or more reliable.
A Jeffreys prior keeps tiny samples near neutral and produces a visible
reliability interval. Confidence combines mechanical evidence (35%) and judged
evidence (65%). Final learned routing adjustment is capped to ±8, and negative
evidence never removes an otherwise eligible model.

### 12.3 Knowledge consolidation

Generated memory uses title (44%), body (24%), tags (17%), and structured
context (15%) similarity. An exact consolidation key is a definite match.
Otherwise ordinary entries require roughly 0.74 similarity plus title support;
reflections use a stricter 0.80 threshold. Matching records accumulate up to
100 addenda and keep success/failure/neutral tallies with a smoothed outcome
estimate.

Storage bounds include 240-character titles, 200,000-character bodies, 40
unique lowercase tags, 100 links, and confidence clamped to 0–1.

## 13. Structured loops, examination, and visible multi-model routing

Language-v2 repetition is not an ordinary control back-edge. A `loop-region`
is an explicit lexical container with authored entry/body and exit ports,
finite `maxIterations`, global control-step protection, and optional elapsed
guard. `parentLoopId` defines membership; layout does not. The compiler rejects
unstructured control cycles, crossing regions, ordinary jumps into or out of a
loop interior, escapes to non-ancestor loops, and missing exhaustion routes.

At runtime every region entry creates a durable activation ID and every
iteration gets its own iteration ID and loop stack. `loop-next` closes the
current iteration and begins the nearest loop's next iteration.
`loop-continue` may target an enclosing loop, unwinds intervening inner frames,
and begins the target's next iteration. `loop-break` unwinds through its named
ancestor target and resumes only through that region's named exit. Exhaustion,
deadline/budget guard, explicit break, error, and operator interruption remain
different outcomes in the event ledger.

### 13.1 Typed loop-carried state

`loop-state` is the one explicit typed data-feedback boundary:

```text
parent scope initial ──▶ initial    current ──▶ iteration body
                         Loop State
iteration transform ──▶ next       iteration/hasPrevious ──▶ gates
```

- `initial` must come from the owning loop's parent scope and is frozen once
  per activation.
- `current` is immutable for the duration of one iteration.
- `next` must be computed inside the owning loop and is a proposal, not an
  immediate mutation.
- `Next` and `Continue` atomically validate and commit every proposed state
  value before advancing iteration.
- `Break` finalizes the current value and discards any uncommitted proposal.
- Runtime type, byte bound, value ID, and SHA-256 are checked and emitted in a
  `loop-state` event. A task-wide aggregate byte limit prevents nested state
  registers from becoming an unbounded hidden context store.

The durable `structured-control-v1` scheduler can reopen the exact cursor,
loop stack, activation/iteration identities, bounds, and typed state for its
pure host subset. Graphs containing provider/model/tool effects—including
`model-map` and `synthesis-judge`—currently keep durable observation history
but fail closed as non-restorable rather than replaying an uncertain effect.

### 13.2 Examination and escape decisions

`fact-gate` deterministically produces one exact `assessment` with verdict
`pass`, `fail`, or `unknown`; missing evidence is never Boolean-coerced.
`rubric-examiner` asks a selected model for a bounded typed assessment, then the
host validates its rubric threshold, evidence closure, and schema. Malformed,
contradictory, or invented evidence is an error/unknown path, not a convenient
false. `verdict-router` exposes all three results as named control edges, and
that assessment can be connected to Break/Continue as the durable cause.

### 13.3 Model memory, bounded lanes, and synthesis

`model-fit` freezes contextual effectiveness evidence and a ranked candidate
list for the current project/area/stage. The candidate record carries the
provider, exact model, reasoning level, qualification/rationale, evidence
sample and uncertainty/known-state truth used at that boundary.

`list-slice` visibly limits that candidate list. `model-map` then runs one
read-only lane per supplied candidate, within its explicit candidate and
parallelism bounds, and emits attributed `model-result` records plus named
`complete`, `partial`, and `failed` routes. The number and identity of lanes
therefore come from graph data; they are not a hidden fixed “parallel pattern.”

`synthesis-judge` consumes those exact result IDs. It may select a fixed judge
or a least-cost-qualified judge from a second visible model-fit list. Its
output cites every contributing result and contains a host-validated typed
assessment, allowing the graph to accept, enter review, or route to an
operator without losing attribution.

`loop-plan-builder` can also construct a bounded purpose-specific plan from
typed work items, candidate models, bindings, and condition records. The plan
may narrow an authored region's entry and limits, never widen or invent a
control program. `loop-plan-gate` exposes each chosen condition as an ordinary
assessment on the canvas. Situational loops are therefore data operated on by
the authored loop machinery, not invisible generated nodes.

The separation between routing, escalation, parallel perspectives, ranking,
and fusion is intentional. The primary research basis and its concrete mapping
to visible graph constructions is recorded in
[MODEL_ORCHESTRATION_RESEARCH.md](./MODEL_ORCHESTRATION_RESEARCH.md).

## 14. Default configuration for newly added nodes

These defaults come from the client-side node factory, not from every runtime
fallback:

| Node | New-node defaults |
|---|---|
| Model / Review | ACP, ask, medium effort, empty role, 1,800 s |
| Classify | classes `bugfix`, `feature`; ACP; deny |
| Condition | complexity at least 4 |
| Provider State | Codex |
| Literal | number 4 |
| Typed List | empty `work-item` list |
| List Update / Select / Slice | `work-item` type; append / index 0 / at most 3 respectively |
| Envelope / Envelope Get | `work-item` entries |
| Fact Gate | `equals`; missing data routes `unknown` |
| Verdict Router | explicit pass/fail/unknown outputs |
| Loop Region | one `start` entry; complete/exhausted/error exits; finite 8-iteration and one-hour bounds |
| Loop State | `list<work-item>`, bounded to 1 MiB |
| Loop Plan Builder | target/entry selected explicitly; finite narrowing only |
| Loop Plan Gate | first declared condition; missing data is unknown |
| Compare | at least |
| Logic | AND |
| Switch | `simple`, `text-code`, `architecture` |
| Adaptive | ACP, ask, headless, balanced, 2 parallel, 2 waves, independent review, auto execute experiment at 0.62/24 h, 1,800 s |
| Memory Recall | both scopes |
| Model Fit | both scopes, current area/stage, bounded candidate list |
| Model Map | propose stage, at most 4 candidates, at most 2 parallel, partial allowed |
| Rubric Examiner | least-cost-qualified, explicit rubric/threshold, unknown on missing evidence |
| Synthesis Judge | least-cost-qualified, threshold-consistent attributed synthesis |
| Model Experiment | auto execute, 2 candidates, value 0.62, 24 h |
| Memory Write | project note, project scope, empty tags, confidence 0.72 |
| Reflection | when due, every 8 observations, max 4 entries |
| Fanout | detached Git worktree, `maxParallel: 2`, `collect_all` |
| All others | Empty config |

Runtime fallbacks remain important for old or externally authored graphs. For
example, a fixed Model with omitted `runtime` runs legacy, while a newly added
Model explicitly stores `runtime: "acp"`.

## 15. Inspector coverage

All selected nodes expose label, port contract, and delete. Additional fields:

| Node | Inspector controls |
|---|---|
| Model / Review | Runtime, approval, session mode, browser, provider, model, effort, role, timeout, extensions |
| Classify | Runtime, approval, class list, classifier provider/model, effort |
| Condition | Signal, provider when relevant, operator, value |
| Adaptive | Strategy, parallel limit, revision waves, review toggle, approval, browser, internal experiment mode/stage/threshold, extensions |
| Memory Recall | Scope, search/topic, task-kind override |
| Model Fit | Scope, area/stage/category, candidate policy, and frozen evidence contract |
| Model Map | Stage, candidate/parallel bounds, partial-failure policy |
| Rubric Examiner | Fixed or least-cost-qualified selection, provider/model/effort, rubric, threshold, unknown policy, candidate qualification |
| Synthesis Judge | Judge selection, rubric/instruction, threshold, attribution and unknown policy |
| Model Experiment | Mode, stage, candidates, threshold, cooldown |
| Memory Write | Scope, kind, title, tags, confidence |
| Reflection | Cadence, observation threshold, maximum entries, optional provider/model/effort |
| Provider State | Provider |
| Literal | Type and value editor |
| Typed List / Envelope | Recursive item type and initial values/entries |
| List Update / Select / Slice / Envelope Get | Item type, operation/index/range/key, missing-data policy |
| Fact Gate | Operator, expected value, missing-data policy, durable reason |
| Verdict Router | Exact pass/fail/unknown route explanation |
| Loop Region | Entries/exits, finite iteration/elapsed guards, nesting, purpose-plan binding, worst-case bounds |
| Loop State | Recursive value type, byte bound, and initial/current/next commit semantics |
| Loop Next / Break / Continue | Enclosing target, named exit/entry, unwind meaning, optional assessment cause |
| Loop Plan Builder / Gate | Target/entry, narrowed bounds, typed bindings/conditions, selected condition |
| Compare | Operator |
| Logic | Operator |
| Switch | Case names |
| Branch | Explanatory route note |
| Fanout | Workspace isolation |

Input, Task Profile, Monitor, Merge, and Output have no type-specific settings.

When an edge is selected, its inspector shows endpoints and handles. Data edges
show their inferred type and a type-checked badge. Control edges allow editing
`success`, `limit`, or `fail`. Both channels allow an optional label.

## 16. Transcript and audit events

The graph is not a black box. Relevant durable events include:

| Event | Emitted when |
|---|---|
| `node-start` | Any control/data/synthetic node starts |
| `node-end` | A node finishes with `ok`, `limit`, or `error`, usage, duration, and optional error |
| `routing-value` | An evaluated typed output is observed |
| `route-decision` | Branch or Switch selects a named route |
| `gate-evaluated` | A deterministic fact or plan condition produces a closed three-state assessment |
| `model-fit-bound` | A node freezes the exact contextual model-fit snapshot used for this activation |
| `model-map-started` / `model-map-result` | A bounded candidate batch starts and each attributed lane settles |
| `examiner-selected` / `examiner-evaluated` | The host records candidate qualification/selection and a rubric result |
| `synthesis-evaluated` | A judge emits a source-closed synthesis and typed assessment |
| `loop-plan-created` / `loop-plan-bound` | A purpose-specific plan is constructed and bound to an authored region |
| `loop-enter` / `loop-iteration` | A loop activation or exact iteration begins/ends |
| `loop-control` / `loop-exit` | Next, continue, break, unwind, exhaustion, or error selects an explicit transfer |
| `loop-state` | Typed iteration state is initialized, committed, finalized, or discarded with hash and byte evidence |
| `condition` | Legacy Condition evaluates its signal |
| `classify` | Classifier chooses/falls back to a route |
| `memory-recall` | Recall summarizes evidence and confidence |
| `model-experiment` | Comparison runs or skips with value/reason/candidates |
| `knowledge-written` | Generated knowledge is created or consolidated |
| `reflection` | Reflection runs or reports why it is not due |
| `adaptive-decision` | Profile, model choice, alternatives, effort, parallel batch, or replan |
| `failover` | A limit/error edge is taken |
| `workspace` | Fanout creates an exact branch worktree or reports a fail-closed isolation error |
| `text` | Model or Output emits user-visible text |
| `run-end` | Graph execution settles with status, output, and total usage |

The web run view turns these into timeline notices. Adaptive synthetic IDs are
displayed as labels such as `Execute · wave 1 · lane 2`.

Node start/end, approvals, and terminal events also create observational
checkpoints. Those checkpoints are audit evidence, not automatically a promise
of replay. The durable scheduler accepts a strict pure-host subset that now
includes structured loops, deterministic gates, typed collection transforms,
and loop-state registers; it reopens the exact verified frontier without
resetting iteration bounds or repeating completed nodes. Model, adaptive,
model-map, synthesis, fanout, approval, learning, and other external-effect
frontiers remain observational/non-restorable after a process crash.

## 17. Adaptive Whiffletree, exactly

The default template is the clearest executable statement of the project
philosophy. Its nine focusable stage groups point at real nodes and do not
affect execution:

```text
Task input
→ seed typed work queue
→ enter bounded outer work loop
  → test queue length (pass/fail/unknown)
  → select current work item
  → freeze project/area model fit
  → take up to three visible candidates
  → map attributed read-only proposal lanes
  → freeze judge fit and synthesize those exact results
  → if needed, enter bounded nested review loop
      → carry synthesis as typed review state
      → select independent examiner from memory
      → route pass / fail / unknown
      → break accepted / next review / break unresolved
  → remove completed item
  → atomically commit the next queue version
→ reflect on verified routing evidence
→ result
```

The whole preset may look more complex than a particular run because only the
routes whose visible predicates match execute. Clicking a stage in the editor
fits the responsible nodes, so an operator can move between the high-level
program and its concrete ports without replacing the graph with a hidden
summary.

## 18. Adaptive Long Horizon, exactly

The built-in template is defined in
[`server/src/templates.ts`](../server/src/templates.ts).

### 16.1 Control path

```text
Task
→ Compare when valuable
→ Choose work depth
  ├─ true  → Deep adaptive route
  └─ false → Balanced adaptive route
→ Consolidate learning when due
→ Result
```

### 16.2 Typed dependencies

```text
Recall contextual fit.comparisonRecommended
→ Compare when valuable.recommendation

Profile task.complexity
→ Complex enough?.A

Deep-work threshold.value (number 4)
→ Complex enough?.B

Complex enough?.result
→ Choose work depth.condition
```

Every node is connected. The unused circles are optional outputs from Recall
and Profile, not disconnected nodes.

### 16.3 Exact node policy

- Recall: project + global memory.
- Experiment: automatic execute-context comparison, at most 2 candidates,
  minimum information value 0.60, 24-hour cooldown.
- Complexity test: `profile.complexity >= 4`.
- Deep route: quality strategy, up to 3 read-only parallel lanes, up to 3
  outer revision waves, independent review, headless browser when needed,
  3,600-second turns, internal experiment disabled because the explicit
  experiment already ran.
- Balanced route: balanced strategy, up to 2 read-only lanes, up to 2 outer
  revision waves, independent review, headless browser when needed,
  1,800-second turns, internal experiment disabled.
- Reflection: when due after 8 new observations, at most 4 memories.

The deep/balanced node summaries say “lanes,” but this is capacity, not a
guaranteed number of concurrent agents. The balanced route often uses one
executor. The `maxWaves` label likewise refers to revision waves, not every
dependency-scheduler batch.

## 19. Other built-in policies

| Preset | Executable distinction |
|---|---|
| Balanced Delivery | One balanced adaptive node, optional 2-model comparison, review when risk requires, reflection every 12 observations |
| Parallel Deliberation | Forced attempt at up to 3 provider-diverse read-only approaches + independent judge, then serial adaptive execution and reflection every 6 observations |
| Maximum Confidence | Forced attempts at up to 3 planning proposals and 3 final-audit proposals around deep adaptive execution, with reflection every run |
| Efficient Throughput | Profiles `complexity <= 2`; chooses a one-pass lane or a bounded reviewed lane; no experiments; sparse reflection |
| Provider Resilience | Branches on whether parallel work is useful; 2-lane or serial adaptive route, three revision waves, live provider replanning |
| Direct Model | Input → one fixed model → Output; no adaptive routing, comparison, verification, or reflection |

Preset cards' cost, pace, learning, recommendation, and stage preview are
descriptive. Only nodes and edges execute.

## 20. Practical graph-authoring rules

1. Build the square-handle control spine first.
2. Use value producers/transforms—profiles, lists, envelopes, gates, loop
   state/plans, model-fit, Compare, Logic, and Monitor—on circular typed
   connections. Their lack of square control edges is intentional.
3. Connect every required data input; unused outputs are harmless.
4. Give ordinary control nodes one success edge. Use Fanout for static
   multi-child execution or Model Map for a visible data-driven candidate set.
5. Keep router edges as `success`; use their named handles for branch identity.
6. Add explicit limit/fail edges to fixed Model/Review/Classify nodes when
   deterministic fallback matters.
7. Use Merge after Fanout when branches must produce one downstream payload.
8. Treat shared-workspace fanout as potentially concurrent mutation. Prefer
   worktrees or read-only branches.
9. Remember that warnings run. Repair unconfigured fixed models before their
   route can be selected.
10. For repetition, use a language-v2 Loop Region and explicit Next/Break/
    Continue. Never draw an ordinary back-edge and expect loop semantics.
11. Inspect run events to confirm the actual activation, iteration/state hash,
    value, route, model candidates, effort, synthesis attribution, failover,
    and learning decision.

## 21. Current caveats worth remembering

- “Connected” has two meanings: control-connected and data-connected. A data
  node without square lines can still be fully active.
- Unused output handles do nothing and cost nothing.
- Data evaluation is lazy and cached; Monitor observes only if demanded.
- A broad memory recommendation cannot force an automatic benchmark.
- Adaptive `maxParallel` controls both read-only subtask concurrency and its
  internal comparison candidate count. The nested
  `modelExperiment.maxCandidates` value is used by a standalone Model
  Experiment but is not the candidate-count control for an Adaptive node.
- Adaptive `maxWaves` does not cap dependency-scheduler batches.
- Normal multi-success edges are rejected; intentional parallel control starts
  at Fanout's default success handle.
- Multiple incoming edges are not automatically a join; use Fanout + Merge.
- An ordinary success edge into Merge is deferred for a Fanout driver; do not
  use Merge as a generic non-fanout join.
- Legacy v1 and language-v2 graphs reject every unstructured control cycle;
  repetition must compile as a bounded Loop Region. The old runtime hop guard
  remains defense in depth for an already-running or corrupt snapshot only.
- Reflection mutates durable memory but deliberately does not alter final text.
- Provider availability in legacy Condition is weaker than the newer Provider
  State `available` signal.
- The parent Adaptive/Experiment/Reflection node reports zero direct usage;
  synthetic child node events and run totals contain the actual usage.
- Pure structured-control graphs can be replay-safe, including exact typed
  loop state. Provider/model/tool/effectful graph frontiers are still not
  replay-safe after a server crash even though their event history and
  observational checkpoints are durable.

## 22. Source map

- Graph/node/edge schema: [`server/src/types.ts`](../server/src/types.ts)
- Authoritative ports and compiler: [`server/src/routingLanguage.ts`](../server/src/routingLanguage.ts)
- Structured-loop compiler: [`server/src/structuredControl.ts`](../server/src/structuredControl.ts)
- Durable pure structured frontier: [`server/src/runtimeJournal.ts`](../server/src/runtimeJournal.ts)
- Mirrored web compiler/type colors: [`web/src/routingLanguage.ts`](../web/src/routingLanguage.ts)
- Editor conversion, defaults, layout, and node metadata: [`web/src/graph.ts`](../web/src/graph.ts)
- Canvas behavior: [`web/src/components/GraphEditor.tsx`](../web/src/components/GraphEditor.tsx)
- Stage focus/preset explanation: [`web/src/components/WorkflowBrief.tsx`](../web/src/components/WorkflowBrief.tsx)
- Node/handle rendering: [`web/src/components/nodes.tsx`](../web/src/components/nodes.tsx)
- Edge rendering: [`web/src/components/KindEdge.tsx`](../web/src/components/KindEdge.tsx)
- Inspector fields: [`web/src/components/Inspector.tsx`](../web/src/components/Inspector.tsx)
- Control and typed-value runtime: [`server/src/engine.ts`](../server/src/engine.ts)
- Task profiling, plan parsing, model capability scoring: [`server/src/capabilities.ts`](../server/src/capabilities.ts)
- Scheduler capacity/cooldown: [`server/src/scheduler.ts`](../server/src/scheduler.ts)
- Memory, evidence, comparison, and reflection policy: [`server/src/learning.ts`](../server/src/learning.ts)
- Built-in graphs: [`server/src/templates.ts`](../server/src/templates.ts)
- User graph persistence: [`server/src/store.ts`](../server/src/store.ts)
- Runtime presentation: [`web/src/runView.ts`](../web/src/runView.ts)
- Live activation/iteration projection: [`web/src/runtimeGraph.ts`](../web/src/runtimeGraph.ts)
- Compiler tests: [`server/src/routingLanguage.test.ts`](../server/src/routingLanguage.test.ts)
- Structured execution/recovery tests:
  [`server/src/loopRuntime.test.ts`](../server/src/loopRuntime.test.ts) and
  [`server/src/structuredScheduler.test.ts`](../server/src/structuredScheduler.test.ts)
- Adaptive scoring tests: [`server/src/capabilities.test.ts`](../server/src/capabilities.test.ts)
- Learning tests: [`server/src/learning.test.ts`](../server/src/learning.test.ts)
