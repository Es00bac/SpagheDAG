# Reusable Agent Profiles V1

Reusable Agent Profiles let an operator save a provider-neutral agent
configuration and mount an exact immutable revision on a visible Model or
Review lane.

They do not introduce hidden topology. One mounted profile means one authored
model-like invocation. Parallel work still requires visible Fan-out branches,
and a future durable child-agent workflow must use explicit spawn/join nodes
rather than a profile flag.

## Why this is a Wiffletree feature

Codex, Claude Code, Kimi Code, and ZCode all provide reusable agent or
subagent definitions. Their file formats and runtime meanings differ, but the
portable center is stable:

- a name, description, and instruction body;
- an optional exact model choice or inherited routing;
- declared extension and MCP requirements;
- a reusable definition that can be selected again; and
- an attributable result returned to the parent workflow.

SpagheDAG translates that center into a graph binding. The graph remains the
source of truth for control flow, fan-out, joining, review, retries, and
background lifecycle. Vendor-specific permission modes, tool-name dialects,
implicit delegation, memory, hooks, background flags, and nesting rules are
not silently copied into the portable definition.

## Definition and identity

A V1 definition contains:

- bounded non-empty name, description, and instructions;
- model policy: inherit the visible lane route, or require an exact
  provider/model and optional effort;
- required frozen extension IDs; and
- required frozen MCP server IDs.

Every V1 definition may be mounted on either a Model or Review lane. The lane
kind remains graph topology rather than profile metadata.

Every update creates an immutable revision. A graph pins
`profileId`, `revisionId`, and `definitionDigest`; it never floats to the
latest revision. Updating a live profile therefore cannot change a saved graph
or running task.

Native user/project profiles retain historical revisions. An exact historical
pin remains admissible while the profile's live pointer is present, enabled,
and visible in the task's scope. Disabling or deleting the live pointer blocks
future admission, but retained revisions and old task evidence remain
inspectable. Plugin-owned profiles additionally require the exact selected
plugin revision that supplied them.

## Graph and admission rules

- `agentProfile` is valid only on Model and Review nodes.
- Only structurally control-reachable nodes from the single Input participate
  in admission. Disconnected draft nodes are diagnostic only.
- A fixed profile conflicts with a connected model-candidate edge; the graph
  must not hide which model wins.
- An inherited profile uses the lane's visible provider/model/effort route.
- Extension and MCP requirements must be subsets of the task-frozen catalogs.
  Requirements never add authority.
- Provider, runtime, and requirement conflicts fail before provider dispatch.
- Automation V1 rejects profile-mounted graphs because its current unattended
  safety proof does not cover this execution class.

Task admission freezes a selected-only profile snapshot and digest. Reopen,
continuation, context retention, fork, lineage, and export use that snapshot;
they do not consult the live registry.

## Runtime truth

The engine applies the profile instruction body at the final provider prompt
boundary. It does not mutate the operator's stored task prompt.

Before dispatch, `agent-profile-bound` evidence records the exact task, turn,
node, profile revision, effective provider/model/effort, session identity,
requirement digests, and effective prompt hash. The provider session key also
binds the effective profile and route, so changing a candidate cannot reuse an
incompatible conversation context.

Before graph routing, `agent-lane-result` records the exact terminal state,
actual routed handoff hash and edge identities, known usage, and unverified
outcome truth. Binding evidence proves what SpagheDAG configured; it does not
claim provider compliance, tool-policy enforcement, or objective success.

## Visible parallelism and isolation

Agent Profiles do not contain a concurrency switch. To run several profiles,
the author creates several visible Model/Review lanes under Fan-out.

Fan-out requires an explicit `maxParallel` bound and `fail_fast` or
`collect_all` failure policy. Requested Git-worktree isolation is fail-closed:
failure to create the isolated branch may not silently fall back to a shared
writable workspace.

## Client contract

Web, TUI, and headless clients share the same registry, exact command receipts,
task-start digest binding, frozen snapshot, and runtime events.

The web Agents library supports user/project scope, immutable history,
create/update-as-revision, enable/disable, delete-with-history, and adding or
replacing one compatible Model/Review lane. A bound canvas card and Inspector
show the exact revision, route, execution mode, authority, requirements, and
instruction evidence without hiding decisive configuration.

The TUI and headless CLI expose the same catalog and revision identities,
strict start preflight, task-frozen inspection, and lossless JSON/event
evidence. An ambiguous mutation locks its original command envelope and is
reconciled by command ID; it is never resent under a new identity.

## Deliberate V1 exclusions

V1 does not claim:

- durable child Tasks or parent/child transcript navigation;
- profile-owned background execution, nesting, or automatic delegation;
- portable imported tool allow/deny enforcement;
- profile-level permission, browser, workspace, hook, or memory policies;
- hidden fan-out, map, retry, or join behavior;
- automation execution of profile-mounted graphs; or
- hot reload of a task-frozen profile.

Those are separate graph, authority, or lifecycle features. Adding them later
requires explicit nodes or independently auditable runtime contracts, not more
fields on a profile.
