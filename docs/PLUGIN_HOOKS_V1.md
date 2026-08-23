# Provider-neutral plugins and lifecycle hooks v1

Status: implemented provider-neutral plugin registry, task admission, and
trusted lifecycle-hook runtime. Local-directory inspection, immutable
revisions, registry CAS, exact hook-definition trust, all-client management,
task selection, Skill/command/MCP materialization, task-frozen hook plans,
durable execution evidence, and the supported host lifecycle boundaries below
are delivered. Installing, enabling, selecting, or trusting a registry entry
still executes nothing by itself. Portable plugin Agent Profile components are
normalized into immutable declarative profiles; authority-bearing vendor
fields remain unavailable rather than being ignored.

## Principles

- A plugin is an immutable, digest-pinned package. Installing or enabling one
  never executes code and never implies trust in executable hooks.
- Plugin Skills and saved commands are owned entries in the existing frozen
  extension catalog. Plugin MCP servers are owned entries in the existing MCP
  registry. V1 adds plugin, hook, and agent-profile catalogs rather than a
  second extension runtime.
- A task freezes exact selected plugin revisions, hook trust metadata,
  component outcomes, owned extension IDs, owned MCP IDs, and all associated
  digests at admission. Registry changes affect future tasks only; continuation,
  forks, context replay, reopen, and export retain the frozen revisions.
- Hook enforcement is capability-explicit. Provider-internal tool events that
  SpagheDAG sees only after an effect are never presented as pre-effect gates.
- A hook subprocess can have arbitrary side effects. Once dispatched, an
  ambiguous outcome is never retried automatically.
- Executable hooks run only from a fresh task's immutable, trusted hook plan.
  Automation-origin tasks reject executable hooks, running tasks never hot
  reload, and a fork inherits the plan but not prior activations or hook data.

## Portable lifecycle

The exact all-provider intersection is the first six events. The final six are
documented by three of the four harnesses and complete the majority set.

| Event | Portable v1 behavior | Current coverage truth |
|---|---|---|
| `SessionStart` | bounded additive context | exact ACP session boundary |
| `UserPromptSubmit` | bounded context or deny | exact start, queue, continuation, and steer boundary |
| `PreToolUse` | bounded context, deny, or one full-input replacement | exact for seven host ACP file/terminal operations; provider-native tools are not pre-gated |
| `PermissionRequest` | allow, deny, or abstain | exact for direct ACP and synthesized host approval; host deny still wins |
| `PostToolUse` | bounded context only; the effect already happened | host context is delivered once to the next prompt in the same session lane; provider-native telemetry is evidence-only |
| `Stop` | request one bounded continuation per stop activation | exact host dispatch boundary; one crash-stable continuation cap |
| `SessionEnd` | observe only | exact only for an observed normal dispose; no fabricated crash event |
| `PostToolUseFailure` | observe only | exact host failure boundary; provider-native telemetry is evidence-only |
| `PreCompact` | observe only | unsupported until compact acceptance and post-commit recovery share one crash-exact journal |
| `PostCompact` | observe only | unsupported for the same reason |
| `SubagentStart` | observe only | exact host fanout boundary, serialized into durable activation order |
| `SubagentStop` | observe only | exact host fanout boundary, serialized into durable activation order |

Prompt replacement, portable ask/defer, permission-rule mutation, post-tool
blocking or output replacement, and control decisions on the observation-only
events are outside v1.

## Catalogs and selection

The following is a deliberately abbreviated overview; the fail-closed wire
types in `server/src/types.ts` are authoritative.

```ts
interface PluginCatalog {
  protocol: "spaghedag.plugins";
  version: 1;
  frozen: false;
  projectId?: string;
  revision: number;
  capturedAt: number;
  digest: string;
  entries: PluginCatalogEntry[];
  enabledPluginIds: string[];
  warnings: PluginDiagnostic[];
  capabilities: PluginRegistryCapabilities;
  limits: PluginLimits;
}

interface PluginCatalogEntry {
  pluginId: string;
  revisionId: string;
  bundleSha256: string;
  format: "spaghedag" | "codex" | "claude" | "kimi" | "zcode";
  scope: "user" | "project";
  projectId?: string;
  enabled: boolean;
  components: PluginComponentDescriptor[];
  hookDefinitions: PluginHookDefinition[];
  hookDigest: string;
  materialization: PluginRevisionMaterialization;
  hookTrust: PluginHookTrustView;
}

type PluginSelection =
  | { mode: "none" }
  | { mode: "enabled"; expectedCatalogDigest: string }
  | { mode: "explicit"; pluginIds: string[]; expectedCatalogDigest: string };

type HookCoverage =
  | "host_exact"
  | "provider_native_verified"
  | "observed_only"
  | "unsupported";
```

Coverage is reported separately for lifecycle events, host tools, managed MCP,
and provider-native tools. It is never inferred merely from the provider name.

## Inspection and mutation

- `POST /api/plugins/inspections` copies and validates a bounded local
  directory without executing it. Remote/archive inspection is deferred until
  a portable archive and retrieval contract is frozen. The expiring result contains an
  inspection ID, bundle hash, components, and diagnostics.
- `GET /api/plugins?projectId=...` and `GET /api/plugins/:pluginId` expose the
  live catalog and immutable revision detail.
- `POST /api/plugins/commands` accepts
  `spaghedag.plugin-commands` version 1 envelopes.
- `GET /api/runs/:id/plugins` exposes the exact selected task-frozen revisions,
  materialized extension/MCP IDs, skipped unsupported components, trust
  metadata, digests, and no-hot-reload capability truth.
- `GET /api/runs/:id/hooks` exposes the frozen plan and exact per-path coverage.
- `GET /api/runs/:id/hooks/activations` exposes bounded activation history;
  default and `beforeSeq` pages are newest-first, while `afterSeq` is ascending.
- `GET /api/runs/:id/hooks/activations/:activationId` exposes one activation's
  bounded, secret-safe run and decision evidence.

Plugin commands are `plugin.put`, `plugin.set-enabled`,
`plugin.set-hook-trust`, and `plugin.delete`. Every command has an exact
`commandId`, actor, and expected catalog revision. Exact replay returns the
same receipt; the same ID with a changed envelope conflicts; ambiguous
transport remains locked to an exact retry. Updating creates a new immutable
revision. Deleting removes future selection but retains bytes referenced by
existing tasks.

The registry reserves ownership and rejects conflicts. Install-time
normalization creates immutable plugin-owned Skill, command, and MCP
definitions. Task admission independently checks the live plugin catalog, the
ordinary extension catalog, and the ordinary MCP catalog, reverifies the
selected revision/component digests, then composes owned entries into the
existing frozen task catalogs. Plugin selection controls visibility; ordinary
extension invocation and MCP selection still control activation. Ordinary MCP
mutations cannot edit plugin-owned IDs.

Omitting plugin selection is equivalent to `none`. `enabled` and `explicit`
selection require the exact live plugin catalog digest, and explicit selection
is bounded to 32 stable IDs. A successful task emits one path/secret-safe
`plugin-session-configuration` activation event before provider dispatch.

## Execution trust and I/O

Registry, trust, selection, and materialization operations never start a hook
subprocess. A supported lifecycle boundary may do so only after a fresh task
has frozen an exact, execution-ready plan.

Hook execution trust binds the exact event, matcher, executor, argv or explicit
trusted-shell command, environment-reference names, timeout/output/context
limits, plugin revision, bundle hash, and hook-definition digest. Any change
invalidates trust. Executables and Node entry modules come from the immutable
captured bundle; host interpreters and the explicit trusted shell are bound to
canonical executable hashes, never ambient `PATH` or `$SHELL`. Plaintext
secrets in definitions are rejected; a hook receives only a minimal
environment plus named host-environment references and managed plugin
root/data locations.

`spaghedag.hook-input` version 1 carries the activation/run/task/session/turn,
generation/context/goal IDs, lifecycle event, safe cwd identity, provider and
model, frozen plugin/hook digests, exact coverage, and an event-discriminated
bounded subject. Durable evidence stores hashes and safe previews/artifacts,
not secret-bearing raw transcripts or unbounded stdout.

Strict hook output permits only abstain, deny, allow, one full replacement
input, one bounded continuation request, and bounded additive context where the
event table allows it. Unknown or event-illegal fields reject the hook result.
A replacement is schema-validated and then passes through hard host policy
again; a hook can never grant around a host deny.

Matching hooks run as a prepared parallel cohort. The versioned deterministic
reducer applies these rules in frozen order:

1. deny wins;
2. additive contexts append in frozen definition order;
3. identical full replacements coalesce;
4. multiple distinct replacements fail closed as `hook_modify_conflict`;
5. permission decisions reduce as deny, allow, abstain; and
6. identical Stop continuations coalesce, distinct continuations conflict, and
   the single continuation cap is consumed before adapter dispatch.

## Durability

Activation identity is derived from task ID, stable logical subject ID and
hash, lifecycle event, and frozen hook catalog digest. Prompt submission uses
the queue-item/start association, so crash requeue under a new turn ID cannot
run the same hook twice.

Hook activations persist as `prepared | running | settled | needs_operator`.
Individual runs persist as
`prepared | dispatched | succeeded | failed | timed_out | uncertain |
skipped_untrusted`. The complete cohort and intended reduction are durable
before any process starts. Activations in one task scope serialize into durable
order while runs inside one cohort may execute in bounded parallel. A
prepared-but-undispatched run may retry exactly; after dispatch, a crash
produces `uncertain` and never re-executes. Advisory uncertainty visibly
fail-opens to abstention. A required managed hook fails closed and needs an
operator; the only v1 resolution is the ordinary exact task stop command.

The private journal freezes bounded raw hook input and resolved environment
values so a proven-undispatched retry cannot silently change its invocation.
Those owner-readable SQLite/WAL/SHM files are held at mode `0600` on POSIX and
are intentionally secret-bearing local state. Raw inputs, environment values,
stdout, stderr, and private decision bodies are never returned by public hook
resources or task export. Encryption-at-rest/keyring integration is later
hardening, not a current claim.

The delivered lifecycle events are:

- `plugin-session-configuration`;
- `hook-activation`;
- `hook-run`; and
- `hook-decision`.

They carry stable identities, frozen revision/digests, trust/enforcement,
coverage, statuses, bounded hashes/previews, reducer version, original and
effective input hashes, and a path/secret-safe reason.

## Hook-execution release acceptance

The registry, frozen plan, subprocess journal, reducer, supported host
coverage, evidence resources, web/TUI/headless projections, crash boundaries,
and adversarial fixtures below are delivered. Explicit unsupported paths
remain future work rather than simulated coverage.

1. Import all four formats for Skills/commands/MCP/hooks and normalize the
   three-provider majority Agent Profile component; unsupported authority and
   extras remain visible.
2. Inspection/install executes nothing and rejects containment escapes,
   special files, control characters, size limits, digest mismatch, and
   plaintext secrets.
3. Install/enable does not trust hooks; exact digest trust invalidates on a
   one-byte definition change. Running tasks never hot-reload.
4. Command replay, revision conflict, ambiguous transport, and ownership across
   task/MCP/plugin command domains fail safely.
5. The reducer proves deny precedence, stable context order, replacement
   coalescing/conflict, and hard-policy rechecking.
6. Prompt denial produces no provider dispatch; pre-tool denial produces no
   approval/effect; post-tool context never claims rollback.
7. Crash tests prove no duplicate subprocess after dispatch uncertainty and a
   restart-stable Stop continuation cap.
8. Coverage labels provider-native tool paths `observed_only` and managed MCP
   `unsupported` until an actual host gateway or verified native adapter moves
   either path to exact enforcement.
9. Events/exports are bounded and secret-safe; web, TUI, and JSONL preserve the
   exact durable envelope while projecting hostile text safely.

Intentional v1 limits: no executable hooks on Windows, no hook execution for
automation-origin tasks, no compaction-hook subprocess, no managed-MCP
pre-effect hook, no retry/waiver mutation, no hot reload, and no executable
vendor profile code or profile-hidden child Task. Provider-native observation
can never deny, modify, or block a task after an opaque effect.
