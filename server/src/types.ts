// Shared domain types — mirrors CONTRACT.md graph schema and WS event protocol.

export type ProviderId = "claude" | "codex" | "kimi" | "kimi-api" | "glm";

/** A frozen instruction may apply to every provider or one concrete transport. */
export type InstructionTarget = "all" | ProviderId;

/**
 * One immutable instruction source captured when a task is admitted. Paths are
 * deliberately display-safe labels, never host filesystem paths.
 */
export interface InstructionSource {
  id: string;
  scope: "user" | "project" | "subtree";
  target: InstructionTarget;
  name: string;
  displayPath: string;
  appliesTo: string;
  precedence: number;
  sha256: string;
  bytes: number;
  content: string;
  truncated: boolean;
  capturedAt: number;
}

/** Durable provider-neutral instruction stack frozen at task start. */
export interface InstructionResolution {
  protocol: "spaghedag.instructions";
  version: 1;
  capturedAt: number;
  digest: string;
  sources: InstructionSource[];
  warnings: string[];
  limits: {
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
  };
}

export type ExtensionKind = "skill" | "command";
export type ExtensionScope = "project" | "user" | "admin" | "system";
export type ExtensionTrust = "trusted" | "untrusted" | "managed";
export type ExtensionSupport = "fully-supported" | "degraded" | "unsupported";
export type ExtensionSourceFormat =
  | "spaghedag-skill-v1"
  | "spaghedag-command-v1"
  | "agents-skill-v1"
  | "codex-prompt-v1"
  | "claude-skill-v1"
  | "claude-command-v1"
  | "kimi-skill-v1"
  | "kimi-command-v1"
  | "zcode-skill-v1"
  | "zcode-command-v1";
export type ExtensionArgumentDialect =
  | "spaghedag-v1"
  | "codex-one"
  | "claude-zero"
  | "kimi-zero"
  | "zcode-one"
  | "arguments-only"
  | "raw-append";

export interface ExtensionDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  extensionId?: string;
  displayPath?: string;
}

export interface ExtensionResourceManifest {
  id: string;
  path: string;
  kind: "entry" | "reference" | "asset" | "script" | "other";
  sha256: string;
  bytes: number;
  mediaType: string;
  binary: boolean;
  executable: boolean;
  delivery: "text" | "manifest-only" | "blocked";
  omittedReason?: string;
}

export interface ExtensionCatalogEntry {
  id: string;
  kind: ExtensionKind;
  name: string;
  aliases: string[];
  scope: ExtensionScope;
  sourceFormat: ExtensionSourceFormat;
  sourceId: string;
  /** Display-safe origin label; never an absolute host path. */
  displayPath: string;
  appliesTo: string;
  description: string;
  whenToUse?: string;
  enabled: boolean;
  valid: boolean;
  trust: ExtensionTrust;
  support: ExtensionSupport;
  userInvocable: boolean;
  modelInvocable: boolean;
  argumentDialect: ExtensionArgumentDialect;
  argumentHint?: string;
  metadata: Record<string, unknown>;
  extensions: Record<string, unknown>;
  entrySha256: string;
  bodySha256: string;
  bundleSha256: string;
  entryBytes: number;
  bodyBytes: number;
  resources: ExtensionResourceManifest[];
  warnings: ExtensionDiagnostic[];
  /** Immutable ownership provenance for task-materialized plugin components. */
  owner?: PluginComponentOwner;
}

export interface ExtensionAliasResolution {
  alias: string;
  status: "unique" | "ambiguous";
  extensionIds: string[];
  reason: string;
}

export interface ExtensionConflict {
  shortName: string;
  extensionIds: string[];
  resolution: "stable-id-required";
  reason: string;
}

export interface ExtensionLimits {
  maxEntries: number;
  maxDescriptionChars: number;
  maxEntryBytes: number;
  maxFilesPerBundle: number;
  maxResourceFileBytes: number;
  maxBundleBytes: number;
  maxCatalogBytes: number;
  maxSelectedSupportBytes: number;
  maxRenderedBytes: number;
  maxArgumentBytes: number;
  maxImplicitInvocations: number;
}

/** Immutable provider-neutral extension catalog captured at task admission. */
export interface ExtensionCatalog {
  protocol: "spaghedag.extensions";
  version: 1;
  view: "catalog";
  frozen: boolean;
  taskId?: string;
  capturedAt: number;
  digest: string;
  workspaceLabel: string;
  entries: ExtensionCatalogEntry[];
  aliases: ExtensionAliasResolution[];
  conflicts: ExtensionConflict[];
  warnings: ExtensionDiagnostic[];
  limits: ExtensionLimits;
}

export interface ExtensionExplicitSelection {
  extensionId: string;
  argsRaw?: string;
}

export interface ExtensionSelection {
  explicit: ExtensionExplicitSelection[];
  implicit: "allow" | "deny";
  expectedCatalogDigest?: string;
}

export interface ExtensionInvocationRecord {
  invocationId: string;
  associationId: string;
  extensionId: string;
  kind: ExtensionKind;
  name: string;
  activation: "explicit" | "implicit";
  reason: string;
  catalogDigest: string;
  entrySha256: string;
  bundleSha256: string;
  expansionEngine: "spaghedag.arguments/1";
  argsSha256: string;
  argsBytes: number;
  expandedArgsSha256: string;
  renderedSha256: string;
  renderedBytes: number;
  selectedResourceIds: string[];
  manifestOnlyResourceIds: string[];
  support: ExtensionSupport;
  diagnostics: ExtensionDiagnostic[];
  createdAt: number;
}

export interface ExtensionExportBlob {
  sha256: string;
  bytes: number;
  encoding: "base64";
  contentBase64: string;
  roles: string[];
}

export interface ExtensionExportSnapshot {
  protocol: "spaghedag.extension-export";
  version: 1;
  frozen: boolean;
  coverage: "complete" | "partial" | "legacy-unavailable";
  portable: boolean;
  catalog: ExtensionCatalog;
  invocations: ExtensionInvocationRecord[];
  blobs: ExtensionExportBlob[];
  omitted: Array<{ sha256: string; bytes: number; reason: string; roles: string[] }>;
  totalBytes: number;
  maxBytes: number;
}

export type PluginFormat = "spaghedag" | "codex" | "claude" | "kimi" | "zcode";
export type PluginScope = "user" | "project";
export type PluginComponentKind = "skill" | "command" | "mcp" | "hook" | "agent-profile";
export type PluginLifecycleEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PostToolUse"
  | "Stop"
  | "SessionEnd"
  | "PostToolUseFailure"
  | "PreCompact"
  | "PostCompact"
  | "SubagentStart"
  | "SubagentStop";

export type HookCoverage =
  | "host_exact"
  | "provider_native_verified"
  | "observed_only"
  | "unsupported";

export type HookCoveragePath =
  | "provider_session"
  | "provider_prompt"
  | "provider_stop"
  | "host_fs_read"
  | "host_fs_write"
  | "host_terminal_create"
  | "host_terminal_output"
  | "host_terminal_wait"
  | "host_terminal_kill"
  | "host_terminal_release"
  | "provider_permission_request"
  | "host_permission_request"
  | "managed_mcp"
  | "provider_native_tool"
  | "host_compaction"
  | "host_subagent";

export type HookPortableControl =
  | "observe"
  | "add_context"
  | "deny"
  | "allow"
  | "replace_input"
  | "continue";

export interface HookCoverageEvidence {
  path: HookCoveragePath;
  coverage: HookCoverage;
  controls: HookPortableControl[];
  contextDelivery:
    | "current_prompt"
    | "next_prompt"
    | "continuation_prompt"
    | "evidence_only"
    | "none";
  reason: string;
}

export type HookJsonValue =
  | null
  | boolean
  | number
  | string
  | HookJsonValue[]
  | { [key: string]: HookJsonValue };

export type PluginHookOutput =
  | { action: "abstain" }
  | { action: "add_context"; context: string }
  | { action: "deny"; reason: string }
  | { action: "allow" }
  | { action: "replace_input"; input: HookJsonValue }
  | { action: "continue"; prompt: string };

export type PluginHookSubject =
  | {
      type: "session";
      logicalSessionId: string;
      sessionGeneration: number;
      phase: "start" | "end";
      reason?: string;
    }
  | {
      type: "prompt";
      associationId: string;
      source: "task_start" | "prompt_queue" | "turn_steer" | "hook_continuation";
      prompt: string;
      promptSha256: string;
      promptBytes: number;
    }
  | {
      type: "tool";
      callId: string;
      operation: string;
      matchKey: string;
      input?: HookJsonValue;
      inputSha256: string;
      inputBytes: number;
      outcome?: "succeeded" | "failed" | "unknown";
      outputSha256?: string;
      outputBytes?: number;
    }
  | {
      type: "permission";
      requestId: string;
      origin: "provider" | "host";
      operation: string;
      matchKey: string;
      inputSha256: string;
      inputBytes: number;
      optionKinds: string[];
    }
  | {
      type: "stop";
      dispatchId: string;
      status: "ok" | "limit" | "error";
      outputSha256: string;
      outputBytes: number;
      continuationConsumed: boolean;
    }
  | {
      type: "compact";
      commandId: string;
      phase: "pre" | "post";
      contextRevisionId: string;
      sourceSha256: string;
    }
  | {
      type: "subagent";
      invocationId: string;
      parentNodeId: string;
      nodeId: string;
      phase: "start" | "stop";
      status?: "ok" | "limit" | "error";
    };

/** Exact bounded stdin document delivered only to the trusted hook process. */
export interface PluginHookInput {
  protocol: "spaghedag.hook-input";
  version: 1;
  activationId: string;
  runId: string;
  taskId: string;
  turnId?: string;
  sessionId?: string;
  generation: number;
  contextRevisionId?: string;
  goalId?: string;
  event: PluginLifecycleEvent | "Unsupported";
  cwdIdentity: string;
  provider?: ProviderId;
  model?: string;
  pluginDigest: string;
  hookPlanDigest: string;
  coverage: HookCoverageEvidence;
  subject: PluginHookSubject;
}

export interface PluginDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  displayPath?: string;
  componentId?: string;
}

export interface PluginLimits {
  maxRegistryPlugins: number;
  maxSelectedPlugins: number;
  maxFiles: number;
  maxDirectories: number;
  maxDepth: number;
  maxFileBytes: number;
  maxBundleBytes: number;
  maxManifestBytes: number;
  maxDiagnostics: number;
  maxComponents: number;
  maxHooks: number;
  maxTrustBindingsPerCommand: number;
  inspectionTtlMs: number;
}

export interface PluginManifestSummary {
  name: string;
  version?: string;
  description?: string;
}

export interface PluginBundleFileManifest {
  path: string;
  sha256: string;
  bytes: number;
  executable: boolean;
  mediaType: string;
}

export interface PluginComponentOwner {
  type: "plugin";
  pluginId: string;
  revisionId: string;
}

export type AgentProfileScope = "user" | "project";
export type AgentProfileAvailability = "available" | "unavailable";

export interface AgentProfileReference {
  profileId: string;
  revisionId: string;
  definitionDigest: string;
}

export type AgentProfileModelPolicy =
  | { mode: "inherit" }
  | { mode: "exact"; provider: ProviderId; model: string; effort?: string };

/** The complete portable authority-neutral definition authored in the app. */
export interface AgentProfileDefinitionInput {
  name: string;
  description: string;
  instructions: string;
  modelPolicy: AgentProfileModelPolicy;
  requiredExtensionIds: string[];
  requiredMcpServerIds: string[];
}

export type AgentProfileSource =
  | {
      type: "native";
      scope: AgentProfileScope;
      projectId?: string;
    }
  | {
      type: "plugin";
      pluginId: string;
      pluginRevisionId: string;
      componentId: string;
      format: PluginFormat;
      displayPath: string;
    };

export interface AgentProfileDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  field?: string;
}

/** Parser-version-bound immutable normalized profile revision. */
export interface AgentProfileRevisionRecord {
  profileId: string;
  revisionId: string;
  definitionDigest: string;
  parserVersion: "spaghedag.agent-profile/1";
  definition: AgentProfileDefinitionInput;
  source: AgentProfileSource;
  translatedFields: string[];
  untranslatedFields: string[];
  diagnostics: AgentProfileDiagnostic[];
  availability: AgentProfileAvailability;
  unavailableReason?: string;
  createdByCommandId?: string;
  createdAt: number;
}

export interface PluginMaterializedAgentProfileDefinition {
  componentId: string;
  definitionSha256: string;
  profile: AgentProfileRevisionRecord;
  owner: PluginComponentOwner;
}

export interface PluginComponentDescriptor {
  componentId: string;
  kind: PluginComponentKind;
  displayPath: string;
  definitionSha256: string;
  bytes: number;
  support: "discovered_unvalidated" | "validated" | "unsupported";
  owner?: PluginComponentOwner;
  diagnostics: PluginDiagnostic[];
}

export interface PluginMaterializedExtensionDefinition {
  componentId: string;
  definitionSha256: string;
  entry: ExtensionCatalogEntry;
  owner: PluginComponentOwner;
}

export interface PluginMaterializedMcpDefinition {
  componentId: string;
  definitionSha256: string;
  server: McpServerInput;
  configDigest: string;
  owner: PluginComponentOwner;
}

/** Legacy parser output retained for immutable installed revision compatibility. */
export interface LegacyPluginRevisionMaterialization {
  protocol: "spaghedag.plugin-materialization";
  version: 1;
  parserVersion: "spaghedag.plugin-components/1";
  extensionDefinitions: PluginMaterializedExtensionDefinition[];
  mcpDefinitions: PluginMaterializedMcpDefinition[];
  agentProfileComponentIds: string[];
  componentDigest: string;
  materializationDigest: string;
}

/** Parser-version-bound normalized definitions stored with a new immutable revision. */
export interface CurrentPluginRevisionMaterialization {
  protocol: "spaghedag.plugin-materialization";
  version: 1;
  parserVersion: "spaghedag.plugin-components/2";
  extensionDefinitions: PluginMaterializedExtensionDefinition[];
  mcpDefinitions: PluginMaterializedMcpDefinition[];
  agentProfileDefinitions: PluginMaterializedAgentProfileDefinition[];
  componentDigest: string;
  materializationDigest: string;
}

export type PluginRevisionMaterialization =
  | LegacyPluginRevisionMaterialization
  | CurrentPluginRevisionMaterialization;

export type PluginHookExecutor =
  | { type: "argv"; executable: string; argv: string[] }
  | { type: "shell"; command: string; explicitShellTrustRequired: true }
  | { type: "unsupported"; reason: string };

export interface PluginHookDefinition {
  hookId: string;
  event: PluginLifecycleEvent | "Unsupported";
  sourceEvent: string;
  matcher?: string;
  executor: PluginHookExecutor;
  environmentReferences: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  maxContextBytes: number;
  required: boolean;
  definitionDigest: string;
  displayPath: string;
  valid: boolean;
  diagnostics: PluginDiagnostic[];
  owner?: PluginComponentOwner;
}

/** Immutable package bytes and normalized definitions for one plugin revision. */
export interface PluginRevisionRecord {
  pluginId: string;
  revisionId: string;
  bundleSha256: string;
  format: PluginFormat;
  scope: PluginScope;
  projectId?: string;
  manifest: PluginManifestSummary;
  files: PluginBundleFileManifest[];
  components: PluginComponentDescriptor[];
  hookDefinitions: PluginHookDefinition[];
  hookDigest: string;
  materialization: PluginRevisionMaterialization;
  createdByCommandId: string;
  createdAt: number;
}

/** Durable registry pointer. Revision records and bundle bytes outlive deletion. */
export interface PluginInstallationRecord {
  pluginId: string;
  scope: PluginScope;
  projectId?: string;
  currentRevisionId: string;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface PluginHookTrustBinding {
  hookId: string;
  hookDefinitionDigest: string;
  trusted: boolean;
  commandId: string;
  updatedAt: number;
}

export interface PluginHookTrustView {
  state: "not_applicable" | "none" | "partial" | "complete";
  trustedHookIds: string[];
  bindings: PluginHookTrustBinding[];
}

/** Live registry projection. Enabled state and trust never mutate the immutable revision. */
export interface PluginCatalogEntry extends PluginRevisionRecord {
  enabled: boolean;
  hookTrust: PluginHookTrustView;
  installedAt: number;
  updatedAt: number;
}

export interface PluginRegistryCapabilities {
  inspection: "local_directory_only";
  componentValidation: "install_time_extension_mcp";
  componentIntegrity: "task_admission_digest_reverified";
  taskSelection: "frozen_at_task_admission";
  componentMaterialization: "extensions_mcp_agent_profiles";
  hookExecution: "trusted_task_frozen_v1";
  agentProfileExecution: "graph_mounted_model_review_v1";
  remoteInspection: false;
}

export interface PluginCatalog {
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

export interface PluginInspectionRequest {
  source: { type: "local_directory"; path: string };
  scope: PluginScope;
  projectId?: string;
}

export interface PluginInspection {
  protocol: "spaghedag.plugin-inspection";
  version: 1;
  inspectionId: string;
  status: "ready" | "consumed" | "expired";
  source: { type: "local_directory"; displayPath: string };
  scope: PluginScope;
  projectId?: string;
  createdAt: number;
  expiresAt: number;
  valid: boolean;
  bundleSha256: string;
  format: PluginFormat;
  manifest: PluginManifestSummary;
  files: PluginBundleFileManifest[];
  components: PluginComponentDescriptor[];
  hookDefinitions: PluginHookDefinition[];
  hookDigest: string;
  diagnostics: PluginDiagnostic[];
  consumedBy?: { pluginId: string; revisionId: string };
  validation: {
    bundle: "descriptor_captured";
    manifest: "validated";
    hooks: "validated";
    extensions: "deferred";
    mcp: "deferred";
    agentProfiles: "deferred";
  };
  capabilities: PluginRegistryCapabilities;
  limits: PluginLimits;
}

export interface PluginRevisionResource {
  protocol: "spaghedag.plugin-revision";
  version: 1;
  catalogDigest: string;
  installed: boolean;
  current: boolean;
  revision: PluginRevisionRecord;
  hookTrust: PluginHookTrustView;
}

export interface PluginDetailResource {
  protocol: "spaghedag.plugin";
  version: 1;
  catalogDigest: string;
  installed: boolean;
  entry?: PluginCatalogEntry;
  revisions: Array<{
    revisionId: string;
    bundleSha256: string;
    format: PluginFormat;
    createdAt: number;
    current: boolean;
  }>;
}

export type PluginSelection =
  | { mode: "none" }
  | { mode: "enabled"; expectedCatalogDigest: string }
  | { mode: "explicit"; pluginIds: string[]; expectedCatalogDigest: string };

export type TaskPluginSelectionMode = "default_none" | "none" | "enabled" | "explicit";
export type TaskPluginSkippedReason = "invalid" | "untrusted" | "execution_unsupported" | "not_materializable";

export interface TaskPluginComponentOutcome {
  componentId: string;
  kind: PluginComponentKind;
  definitionSha256: string;
  status: "materialized" | "planned" | "skipped";
  extensionId?: string;
  mcpServerId?: string;
  reason?: TaskPluginSkippedReason;
}

export interface TaskPluginRevisionSnapshot {
  pluginId: string;
  revisionId: string;
  bundleSha256: string;
  format: PluginFormat;
  scope: PluginScope;
  projectId?: string;
  enabledAtCapture: true;
  componentDigest: string;
  hookDigest: string;
  trustDigest: string;
  materializationDigest: string;
  trustedHookIds: string[];
  components: TaskPluginComponentOutcome[];
}

export type TaskHookExecutorBinding =
  | {
      kind: "bundle_argv";
      label: string;
      executableSha256: string;
      interpreter?: {
        label: string;
        executableSha256: string;
      };
      identityDigest: string;
      explicitShellTrustRequired: false;
    }
  | {
      kind: "host_interpreter_argv";
      label: string;
      executableSha256: string;
      identityDigest: string;
      explicitShellTrustRequired: false;
    }
  | {
      kind: "trusted_shell";
      label: "/bin/sh";
      executableSha256: string;
      identityDigest: string;
      explicitShellTrustRequired: true;
    };

export type TaskHookEntrySupport = "ready" | "untrusted" | "invalid" | "unsupported_executor";

export interface TaskHookPlanEntry {
  frozenOrder: number;
  pluginId: string;
  revisionId: string;
  bundleSha256: string;
  hookId: string;
  hookDefinitionDigest: string;
  trustDigest: string;
  event: PluginLifecycleEvent | "Unsupported";
  matcher: { grammar: "exact-or-star-v1"; value?: string };
  required: boolean;
  trust: "trusted" | "untrusted";
  executor?: TaskHookExecutorBinding;
  environmentReferenceNames: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  maxContextBytes: number;
  support: TaskHookEntrySupport;
  reason?: string;
}

export interface TaskHookLimits {
  maxEntries: number;
  maxActivationsPerTurn: number;
  maxConcurrentRuns: number;
  maxInputBytes: number;
  maxOutputBytes: number;
  maxContextBytes: number;
  maxStopContinuationsPerActivation: 1;
  maxListItems: number;
}

export interface TaskHookCapabilities {
  /** Windows is fail-closed until a Job Object-backed descendant supervisor is implemented. */
  execution: "trusted_portable_v1" | "unsupported";
  coverage: "per_activation_path";
  crashRecovery: "no_replay_after_dispatch";
  automation: "disabled_for_unattended";
  agentProfiles: "unsupported";
  hotReload: false;
  requiredObservationHooks: "invalid";
  operatorResolution: "task_stop_only";
}

export interface TaskHookPlan {
  protocol: "spaghedag.task-hooks";
  version: 1;
  frozen: true;
  taskId: string;
  /** Acyclic digest of selected revisions/materialization/trust, before hook-plan composition. */
  sourcePluginDigest: string;
  hookPlanDigest: string;
  reducerVersion: "spaghedag.hook-reducer/1";
  entries: TaskHookPlanEntry[];
  coverage: HookCoverageEvidence[];
  limits: TaskHookLimits;
  capabilities: TaskHookCapabilities;
}

export type HookActivationStatus = "prepared" | "running" | "settled" | "needs_operator";
export type HookRunStatus =
  | "prepared"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "uncertain"
  | "skipped_untrusted";

export type HookDecisionOutcome =
  | "observed"
  | "allowed"
  | "denied"
  | "modified"
  | "continued"
  | "conflict"
  | "needs_operator";

/** Public, secret-safe evidence for one deterministic cohort reduction. */
export interface HookDecisionEvidence {
  reducerVersion: "spaghedag.hook-reducer/1";
  outcome: HookDecisionOutcome;
  permission: "allow" | "deny" | "abstain" | "not_applicable";
  contextCount: number;
  contextSha256?: string;
  contextBytes: number;
  replacementSha256?: string;
  replacementBytes?: number;
  continuationSha256?: string;
  continuationBytes?: number;
  continuationConsumed: boolean;
  originalInputSha256: string;
  effectiveInputSha256: string;
  requiredFailure: boolean;
  reason: string;
}

/** Public journal row. Raw hook stdin/stdout/stderr and decisions are never exposed here. */
export interface TaskHookRunEvidence {
  runId: string;
  activationId: string;
  frozenOrder: number;
  pluginId: string;
  revisionId: string;
  hookId: string;
  hookDefinitionDigest: string;
  executorIdentityDigest?: string;
  trust: "trusted" | "untrusted";
  required: boolean;
  status: HookRunStatus;
  inputSha256: string;
  inputBytes: number;
  stdoutSha256?: string;
  stdoutBytes?: number;
  stderrSha256?: string;
  stderrBytes?: number;
  outputAction?: PluginHookOutput["action"];
  reason: string;
  preparedAt: number;
  dispatchedAt?: number;
  settledAt?: number;
}

export interface TaskHookActivationSummary {
  seq: number;
  activationId: string;
  taskId: string;
  event: PluginLifecycleEvent;
  subjectId: string;
  subjectSha256: string;
  turnId?: string;
  nodeId?: string;
  logicalSessionId?: string;
  sessionGeneration?: number;
  dispatchId?: string;
  contextRevisionId?: string;
  predecessorSeq?: number;
  status: HookActivationStatus;
  coverage: HookCoverageEvidence;
  sourcePluginDigest: string;
  hookPlanDigest: string;
  reducerVersion: "spaghedag.hook-reducer/1";
  cohortSize: number;
  requiredCount: number;
  decision?: HookDecisionEvidence;
  resolution?: "task_stop_only";
  reason: string;
  preparedAt: number;
  startedAt?: number;
  settledAt?: number;
}

export interface TaskHookActivationDetail {
  protocol: "spaghedag.task-hook-activation";
  version: 1;
  taskId: string;
  activation: TaskHookActivationSummary;
  runs: TaskHookRunEvidence[];
}

export interface TaskHookActivationList {
  protocol: "spaghedag.task-hook-activations";
  version: 1;
  taskId: string;
  /** Default/before pages are DESC; after pages are ASC. */
  order: "asc" | "desc";
  items: TaskHookActivationSummary[];
  previousSeq?: number;
  nextSeq?: number;
  limits: { maxItems: number };
}

export interface TaskHookView {
  protocol: "spaghedag.task-hooks";
  version: 1;
  taskId: string;
  frozen: boolean;
  plan: TaskHookPlan | LegacyTaskHookPlan;
  activationCounts: {
    total: number;
    prepared: number;
    running: number;
    settled: number;
    needsOperator: number;
  };
  latestSeq: number;
}

export interface LegacyTaskHookPlan {
  protocol: "spaghedag.task-hooks";
  version: 1;
  frozen: false;
  taskId: string;
  hookPlanDigest: string;
  reducerVersion: "spaghedag.hook-reducer/1";
  entries: [];
  coverage: HookCoverageEvidence[];
  limits: TaskHookLimits;
  capabilities: TaskHookCapabilities & { execution: "unsupported" };
  reason: "legacy_snapshot_unavailable";
}

export interface TaskPluginCapabilities {
  extensionMaterialization: "frozen_catalog";
  mcpMaterialization: "frozen_catalog";
  hookExecution: "trusted_portable_v1" | "unsupported";
  hookCoverage: "per_activation_path";
  hookCrashRecovery: "no_replay_after_dispatch";
  automationHookExecution: "disabled_for_unattended";
  agentProfileExecution: "graph_mounted_model_review_v1" | "unsupported";
  hotReload: false;
}

export interface FrozenTaskPluginCatalog {
  protocol: "spaghedag.task-plugins";
  version: 1;
  frozen: true;
  coverage: "selected_only";
  taskId: string;
  projectId?: string;
  capturedAt: number;
  sourceCatalogRevision: number;
  sourceCatalogDigest: string;
  /** Acyclic selected-revision/materialization/trust digest used by the hook plan. */
  sourcePluginDigest: string;
  /** Outer task snapshot digest; excludes taskId, capturedAt, and this self field. */
  digest: string;
  selectionMode: TaskPluginSelectionMode;
  selectedPluginIds: string[];
  revisions: TaskPluginRevisionSnapshot[];
  materializedExtensionIds: string[];
  materializedMcpServerIds: string[];
  hooks: TaskHookPlan;
  warnings: PluginDiagnostic[];
  capabilities: TaskPluginCapabilities;
}

export interface LegacyTaskPluginCatalog {
  protocol: "spaghedag.task-plugins";
  version: 1;
  frozen: false;
  coverage: "legacy_unavailable";
  taskId: string;
  capturedAt: number;
  digest: string;
  selectionMode: "legacy_unavailable";
  selectedPluginIds: [];
  revisions: [];
  materializedExtensionIds: [];
  materializedMcpServerIds: [];
  hooks: LegacyTaskHookPlan;
  warnings: PluginDiagnostic[];
  capabilities: TaskPluginCapabilities;
}

export type TaskPluginCatalogView = FrozenTaskPluginCatalog | LegacyTaskPluginCatalog;

export type PluginRegistryCommandIntent =
  | {
      type: "plugin.put";
      pluginId: string;
      inspectionId: string;
      expectedBundleSha256: string;
      enabled: boolean;
    }
  | { type: "plugin.set-enabled"; pluginId: string; enabled: boolean }
  | {
      type: "plugin.set-hook-trust";
      pluginId: string;
      revisionId: string;
      trusted: boolean;
      hooks: Array<{ hookId: string; hookDefinitionDigest: string }>;
    }
  | { type: "plugin.delete"; pluginId: string };

export interface PluginRegistryCommandEnvelope {
  protocol: "spaghedag.plugin-commands";
  version: 1;
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: PluginRegistryCommandIntent;
}

export interface PluginRegistryCommandResult {
  protocol: "spaghedag.plugin-command-results";
  version: 1;
  commandId: string;
  intentType: PluginRegistryCommandIntent["type"];
  status: "applied" | "rejected";
  replayed: boolean;
  revisionBefore: number;
  revisionAfter: number;
  result?: {
    entry?: PluginCatalogEntry;
    deletedPluginId?: string;
    trustedHookIds?: string[];
  };
  error?: { code: string; message: string };
}

export interface AgentProfileLimits {
  maxRegistryProfiles: number;
  maxSelectedProfiles: number;
  maxNameBytes: number;
  maxDescriptionBytes: number;
  maxInstructionBytes: number;
  maxTotalInstructionBytes: number;
  maxRequiredExtensions: number;
  maxRequiredMcpServers: number;
  maxUntranslatedFields: number;
  maxDiagnostics: number;
}

export interface AgentProfileCapabilities {
  execution: "graph_mounted_model_review_v1";
  mountedNodeTypes: readonly ["model", "review"];
  contextIsolation: "existing_node_session";
  resultHandoff: "typed_graph_edge";
  promptDelivery: "ordered_prompt_prefix_v1";
  modelSelection: "inherit_or_adapter_confirmed_exact";
  toolAuthority: "requirements_only_no_expansion";
  automation: "unsupported";
  childTasks: false;
  background: false;
  nesting: false;
  hotReload: false;
}

export interface AgentProfileCatalogEntry {
  profileId: string;
  scope: AgentProfileScope;
  projectId?: string;
  currentRevisionId: string;
  enabled: boolean;
  mutable: boolean;
  sourceType: AgentProfileSource["type"];
  revision: AgentProfileRevisionRecord;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface AgentProfileCatalog {
  protocol: "spaghedag.agent-profiles";
  version: 1;
  frozen: false;
  projectId?: string;
  revision: number;
  pluginCatalogDigest: string;
  capturedAt: number;
  digest: string;
  entries: AgentProfileCatalogEntry[];
  enabledProfileIds: string[];
  capabilities: AgentProfileCapabilities;
  limits: AgentProfileLimits;
}

export interface AgentProfileDetailResource {
  protocol: "spaghedag.agent-profile";
  version: 1;
  catalogDigest: string;
  installed: boolean;
  entry?: AgentProfileCatalogEntry;
  revisions: AgentProfileRevisionRecord[];
}

export interface AgentProfileRevisionResource {
  protocol: "spaghedag.agent-profile-revision";
  version: 1;
  catalogDigest: string;
  installed: boolean;
  current: boolean;
  revision: AgentProfileRevisionRecord;
}

export type AgentProfileRegistryCommandIntent =
  | {
      type: "agent-profile.create";
      scope: AgentProfileScope;
      projectId?: string;
      enabled: boolean;
      definition: AgentProfileDefinitionInput;
    }
  | {
      type: "agent-profile.update";
      profileId: string;
      expectedProfileRevisionId: string;
      definition: AgentProfileDefinitionInput;
    }
  | {
      type: "agent-profile.set-enabled";
      profileId: string;
      expectedProfileRevisionId: string;
      enabled: boolean;
    }
  | {
      type: "agent-profile.delete";
      profileId: string;
      expectedProfileRevisionId: string;
    };

export interface AgentProfileRegistryCommandEnvelope {
  protocol: "spaghedag.agent-profile-commands";
  version: 1;
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: AgentProfileRegistryCommandIntent;
}

export interface AgentProfileRegistryCommandResult {
  protocol: "spaghedag.agent-profile-command-results";
  version: 1;
  commandId: string;
  intentType: AgentProfileRegistryCommandIntent["type"];
  status: "applied" | "rejected";
  replayed: boolean;
  revisionBefore: number;
  revisionAfter: number;
  result?: {
    entry?: AgentProfileCatalogEntry;
    deletedProfileId?: string;
  };
  error?: { code: string; message: string };
}

export interface AgentProfileSelection {
  expectedCatalogDigest: string;
}

export interface AgentProfileNodeBinding {
  nodeId: string;
  profile: AgentProfileReference;
  bindingDigest: string;
  instructionSha256: string;
  instructionBytes: number;
  promptDelivery: "ordered_prompt_prefix_v1";
  modelPolicy: AgentProfileModelPolicy;
  requiredExtensionIds: string[];
  requiredMcpServerIds: string[];
  requirementEnforcement: "verified_subset";
  contextMode: "node_session";
}

export interface FrozenTaskAgentProfileCatalog {
  protocol: "spaghedag.task-agent-profiles";
  version: 1;
  frozen: true;
  taskId: string;
  capturedAt: number;
  sourceCatalogDigest: string;
  digest: string;
  profiles: AgentProfileRevisionRecord[];
  bindings: AgentProfileNodeBinding[];
  capabilities: AgentProfileCapabilities;
  limits: AgentProfileLimits;
}

export interface LegacyTaskAgentProfileCatalog {
  protocol: "spaghedag.task-agent-profiles";
  version: 1;
  frozen: false;
  taskId: string;
  capturedAt: number;
  digest: string;
  profiles: [];
  bindings: [];
  capabilities: AgentProfileCapabilities;
  limits: AgentProfileLimits;
  reason: "legacy_snapshot_unavailable";
}

export type TaskAgentProfileCatalogView = FrozenTaskAgentProfileCatalog | LegacyTaskAgentProfileCatalog;

export type McpServerScope = "user" | "project";
export type McpServerTransport = "stdio" | "http" | "sse";
export type McpReadinessState =
  | "ready"
  | "missing_credentials"
  | "invalid"
  | "unsupported_transport";

/**
 * A credential reference is deliberately not a credential value. The named
 * host environment variable is resolved only at provider-session admission and
 * is never copied into a task, event, API response, or export.
 */
export interface McpEnvironmentReference {
  kind: "environment";
  variable: string;
}

export interface McpEnvironmentBinding {
  /** Environment variable name presented to the spawned MCP server. */
  name: string;
  source: McpEnvironmentReference;
  required: boolean;
}

export interface McpHeaderBinding {
  /** HTTP header name presented to the remote MCP server. */
  name: string;
  source: McpEnvironmentReference;
  required: boolean;
}

export type McpTransportConfig =
  | {
      type: "stdio";
      /** Canonical absolute executable; execution never passes through a shell. */
      command: string;
      args: string[];
      env: McpEnvironmentBinding[];
    }
  | {
      type: "http" | "sse";
      url: string;
      headers: McpHeaderBinding[];
    };

export interface McpServerInput {
  serverId: string;
  name: string;
  scope: McpServerScope;
  projectId?: string;
  enabled: boolean;
  transport: McpTransportConfig;
  /**
   * Advisory registry metadata only. ACP V1 exposes no portable per-MCP
   * connection deadline, so SpagheDAG does not claim this is enforced.
   */
  timeoutMs: number;
  /** Recorded origin for automatically proposed registrations; never a secret. */
  provenance?: {
    kind: "harness-config" | "task-bootstrap";
    path?: string;
    taskId?: string;
    needsCredential?: boolean;
  };
}

export interface McpServerEntry extends McpServerInput {
  source: "configured" | "plugin";
  owner?: PluginComponentOwner;
  serverRevision: number;
  configDigest: string;
  readiness: {
    state: McpReadinessState;
    missingEnvironmentVariables: string[];
    /** V1 validates configuration and adapter support; it does not fake a live ping. */
    evidence: "static_validation" | "adapter_admission";
    checkedAt: number;
    reason?: string;
  };
  createdAt: number;
  updatedAt: number;
}

export interface McpNameConflict {
  name: string;
  serverIds: string[];
  resolution: "stable-id-required";
  reason: string;
}

/** Live registry view or immutable task-owned snapshot. */
export interface McpCatalog {
  protocol: "spaghedag.mcp-catalog";
  version: 1;
  frozen: boolean;
  taskId?: string;
  projectId?: string;
  revision: number;
  capturedAt: number;
  digest: string;
  entries: McpServerEntry[];
  selectedServerIds: string[];
  conflicts: McpNameConflict[];
  warnings: Array<{ code: string; message: string; serverId?: string }>;
  capabilities: {
    transports: McpServerTransport[];
    oauth: "unsupported";
    credentialStorage: "environment_references";
    toolPolicyEnforcement: "provider_managed_unverified";
    liveHealthProbe: false;
  };
  limits: {
    maxServers: number;
    maxSelectedServers: number;
    maxNameBytes: number;
    maxArgs: number;
    maxArgBytes: number;
    maxBindings: number;
    maxUrlBytes: number;
  };
}

export interface McpServerResource {
  protocol: "spaghedag.mcp-server";
  version: 1;
  catalogDigest: string;
  server: McpServerEntry;
}

export interface McpSelection {
  mode: "enabled" | "explicit" | "none";
  serverIds?: string[];
  expectedCatalogDigest?: string;
}

export type McpRegistryCommandIntent =
  | { type: "mcp.put"; server: McpServerInput }
  | { type: "mcp.set-enabled"; serverId: string; enabled: boolean }
  | { type: "mcp.delete"; serverId: string };

export interface McpRegistryCommandEnvelope {
  protocol: "spaghedag.mcp-commands";
  version: 1;
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: McpRegistryCommandIntent;
}

export interface McpRegistryCommandResult {
  protocol: "spaghedag.mcp-command-results";
  version: 1;
  commandId: string;
  intentType: McpRegistryCommandIntent["type"];
  status: "applied" | "rejected";
  replayed: boolean;
  revisionBefore: number;
  revisionAfter: number;
  result?: { server?: McpServerEntry; deletedServerId?: string };
  error?: { code: string; message: string };
}

export type ExecutionRuntime = "legacy" | "acp";
/**
 * `auto` approves safe actions and escalates risky ones. Only adapters with a
 * native auto-equivalent session mode honor it directly; every other adapter
 * fails closed to `ask` with the divergence recorded as session evidence.
 */
export type PermissionPolicy = "ask" | "allow" | "deny" | "auto";

/** Harness-style task permission modes; fixed mapping onto PermissionPolicy. */
export type TaskPermissionMode = "plan" | "ask" | "auto" | "full";

export const TASK_PERMISSION_MODE_POLICY: Record<TaskPermissionMode, PermissionPolicy> = {
  plan: "deny",
  ask: "ask",
  auto: "auto",
  full: "allow",
};

export type NodeType =
  | "input"
  | "task-profile"
  | "provider-state"
  | "literal"
  | "typed-list"
  | "list-update"
  | "list-length"
  | "list-select"
  | "list-slice"
  | "envelope"
  | "envelope-get"
  | "fact-gate"
  | "verdict-router"
  | "loop-region"
  | "loop-state"
  | "loop-next"
  | "loop-break"
  | "loop-continue"
  | "loop-plan-builder"
  | "loop-plan-gate"
  | "compare"
  | "logic"
  | "branch"
  | "switch"
  | "monitor"
  | "memory-recall"
  | "model-fit"
  | "model-map"
  | "rubric-examiner"
  | "synthesis-judge"
  | "model-experiment"
  | "memory-write"
  | "reflection"
  | "condition"
  | "classify"
  | "adaptive"
  | "model"
  | "review"
  | "fanout"
  | "merge"
  | "output";

export interface ModelRef {
  provider: ProviderId;
  model: string;
}

/**
 * The routing language is deliberately domain-specific. These types describe
 * values used to coordinate coding agents; they are not an escape hatch to a
 * general-purpose runtime. Container descriptors are recursive so a workflow
 * can visibly express lists/envelopes of work items, candidates, evidence, or
 * other typed orchestration values.
 */
export type RoutingAtomicDataType =
  | "text"
  | "number"
  | "boolean"
  | "json"
  | "model-candidate"
  | "model-result"
  | "synthesis"
  | "work-item"
  | "evidence"
  | "assessment"
  | "loop-condition"
  | "loop-plan"
  | "memory-snapshot"
  | "model-fit"
  | "budget-snapshot"
  | "tool-result"
  | "workspace-state"
  | "unknown";

export type RoutingValueDataType =
  | RoutingAtomicDataType
  | { kind: "list"; item: RoutingValueDataType | "any" }
  | { kind: "envelope"; item: RoutingValueDataType | "any" }
  | { kind: "record"; name?: string };

export interface RoutingDataItem {
  id: string;
  label?: string;
  value: unknown;
}

export interface RoutingEnvelopeItem extends RoutingDataItem {
  key: string;
}

export interface RoutingListValue {
  protocol: "spaghedag.typed-list";
  version: 1;
  valueId: string;
  parentValueId?: string;
  itemType: RoutingValueDataType | "any";
  items: RoutingDataItem[];
}

export interface RoutingEnvelopeValue {
  protocol: "spaghedag.data-envelope";
  version: 1;
  valueId: string;
  parentValueId?: string;
  itemType: RoutingValueDataType | "any";
  entries: RoutingEnvelopeItem[];
}

export type RoutingVerdict = "pass" | "fail" | "unknown";

export interface RoutingEvidenceRef {
  evidenceId: string;
  kind: "event" | "test" | "artifact" | "assessment" | "operator";
  summary: string;
  eventSeq?: number;
  artifactId?: string;
}

/**
 * The common output of deterministic fact gates and model-backed examiners.
 * Unknown is a first-class outcome; routing must never coerce it to false.
 */
export interface RoutingAssessmentValue {
  protocol: "spaghedag.assessment";
  version: 1;
  assessmentId: string;
  verdict: RoutingVerdict;
  score?: number;
  reason: string;
  evidence: RoutingEvidenceRef[];
  /** Synthesis-judge v2: what kind of deliverable the task prompt asked for. */
  objective?: "artifact" | "informational";
  /** Synthesis-judge v2: whether the requested deliverables verifiably exist. */
  completion?: "delivered" | "advisory";
  /** Synthesis-judge v2: decisions the output explicitly defers to the operator. */
  operatorDecisions?: OperatorDecision[];
  /**
   * Synthesis-judge v3: the work this judgement decomposed the task into.
   * Appended to the flow's typed work queue so the outer loop iterates a
   * growing, visible list instead of one monolithic item. Bounded at 16 items
   * of at most 2,000 characters each, and validated fail-closed: a malformed
   * decomposition rejects the whole envelope rather than growing the queue
   * with guesses.
   */
  workItems?: string[];
}

export interface OperatorDecision {
  /** Stable slug, e.g. "license-choice". */
  id: string;
  /** Short imperative title. */
  title: string;
  /** One-paragraph description of the decision needed. */
  detail: string;
  /**
   * True only when the work cannot proceed without operator-held authority or
   * knowledge (credentials, spending, irreversible or externally visible
   * actions, owner-arbitrated conflicts). Non-blocking decisions are resolved
   * in-flow with recorded default assumptions and never halt a task.
   */
  blocking?: boolean;
}

export interface RoutingModelFitCandidate {
  provider: ProviderId;
  model: string;
  effort?: string;
  /** Learned adjustment only; this is not a price or success probability. */
  adjustment: number;
  confidence: number;
  effectiveSamples: number;
  exactSamples: number;
  judgedSamples: number;
  projectSamples: number;
  crossProjectSamples: number;
  successRate?: number;
  successLow?: number;
  successHigh?: number;
  quality?: number;
  averageDurationMs?: number;
  averageTokens?: number;
  known: boolean;
  reasons: string[];
}

/**
 * An immutable, activation-time view of what durable evidence says about the
 * available model families for one exact kind/category/area/stage. Monetary
 * cost is deliberately not fabricated when provider pricing is unavailable.
 */
export interface RoutingModelFitSnapshot {
  protocol: "spaghedag.model-fit";
  version: 1;
  snapshotId: string;
  digest: string;
  asOf: number;
  projectKey: string;
  taskKind: string;
  taskCategory: string;
  projectArea: string;
  stage: "route" | "plan" | "propose" | "judge" | "execute" | "verify";
  scope: "project" | "global" | "both";
  /** Present when the fit is tool-scoped to one MCP server. */
  mcpServerId?: string;
  candidates: RoutingModelFitCandidate[];
  preferred?: { provider: ProviderId; model: string; effort?: string };
  costBasis: "unavailable" | "time-token-proxy";
  warnings: string[];
}

/** One immutable lane result produced by mapping a visible candidate list. */
export interface RoutingModelResultValue {
  protocol: "spaghedag.model-result";
  version: 1;
  resultId: string;
  batchId: string;
  sourceItemId: string;
  provider: ProviderId;
  model: string;
  effort?: string;
  status: "ok" | "limit" | "error";
  output: string;
  outputTruncated: boolean;
  usage: { inputTokens: number; outputTokens: number };
  durationMs: number;
  error?: string;
}

export interface RoutingSynthesisContribution {
  resultId: string;
  summary: string;
}

/** A judge-authored third result with host-validated source attribution. */
export interface RoutingSynthesisValue {
  protocol: "spaghedag.synthesis";
  version: 1;
  synthesisId: string;
  text: string;
  assessment: RoutingAssessmentValue;
  sourceResultIds: string[];
  contributions: RoutingSynthesisContribution[];
  judge: { provider: ProviderId; model: string; effort?: string };
  rubricSha256: string;
}

export type RoutingFactOperator =
  | "equals"
  | "not-equals"
  | "contains"
  | "greater-than"
  | "at-least"
  | "less-than"
  | "at-most"
  | "exists"
  | "is-known"
  | "is-unknown";

/**
 * A bounded declarative predicate carried by a runtime loop plan. The graph
 * still owns evaluation and routing: a Loop Plan Gate chooses one condition,
 * consumes its visible fact input, and emits the normal three-state assessment.
 */
export interface RoutingLoopConditionValue {
  protocol: "spaghedag.loop-condition";
  version: 1;
  conditionId: string;
  label: string;
  operator: RoutingFactOperator;
  expected?: string | number | boolean | Record<string, unknown> | unknown[];
  missing: "unknown" | "error";
  reason?: string;
}

/**
 * A purpose-specific activation of an authored Loop Region. It may narrow,
 * never widen, the region's hard bounds. Work, model candidates, and arbitrary
 * bindings remain typed immutable values with their own lineage IDs.
 */
export interface RoutingLoopPlanValue {
  protocol: "spaghedag.loop-plan";
  version: 1;
  planId: string;
  purpose: string;
  targetLoopId: string;
  entryId: string;
  bounds: { maxIterations: number; maxElapsedMs?: number };
  conditions: RoutingLoopConditionValue[];
  workItems?: RoutingListValue;
  modelCandidates?: RoutingListValue;
  bindings?: RoutingEnvelopeValue;
}

export interface GraphNodeConfig {
  // model/review nodes
  provider?: ProviderId;
  model?: string;
  effort?: string;
  role?: string;
  timeoutSec?: number;
  /** One exact immutable reusable profile, supported only on model/review nodes. */
  agentProfile?: AgentProfileReference;
  // execution runtime. Existing graphs default to legacy until explicitly
  // migrated; new agent graphs should use ACP.
  runtime?: ExecutionRuntime;
  permissionPolicy?: PermissionPolicy;
  sessionMode?: string;
  browserMode?: "off" | "headless" | "headed";
  /** Stable frozen extension IDs explicitly mounted by this graph node. */
  extensionIds?: string[];
  /** Bounded raw arguments keyed only by IDs present in extensionIds. */
  extensionArgs?: Record<string, string>;
  /** Node-local implicit Skill policy; inherit uses the durable turn policy. */
  implicitExtensions?: "inherit" | "allow" | "deny";
  /** Visible node-local narrowing of the task-frozen MCP server set. */
  mcpServers?: {
    mode: "inherit" | "none" | "explicit";
    serverIds: string[];
  };
  // fanout nodes
  workspaceIsolation?: "shared" | "git-worktree";
  // classify node
  classes?: string[];
  classifierModel?: ModelRef;
  // deterministic control-flow node. Named `true` / `false` source handles
  // mirror Flow's typed If/Else node instead of hiding routing in a prompt.
  condition?: {
    signal:
      | "complexity"
      | "task-kind"
      | "requires-browser"
      | "requires-vision"
      | "parallel-beneficial"
      | "provider-available";
    operator?: "equals" | "contains" | "at-least";
    value?: string;
    provider?: ProviderId;
  };
  // adaptive long-horizon controller
  strategy?: "balanced" | "quality" | "throughput";
  maxParallel?: number;
  /** Fan-out settlement policy. Required together with bounded maxParallel. */
  fanoutFailurePolicy?: "fail_fast" | "collect_all";
  maxWaves?: number;
  independentReview?: boolean;
  /**
   * Bounded same-session goal continuations for this node's execute lanes: how
   * many times the host may say "the artifacts still do not exist; continue"
   * to the same provider session before the attempt trail goes to the
   * operator. Separate from the provider-limit continuation budget. Default 3,
   * hard-capped at 8, posture-patchable.
   */
  maxGoalContinuations?: number;
  // Typed routing-language nodes. These nodes are evaluated lazily from data
  // edges when a control node (branch/switch) needs their value.
  literalType?: RoutingAtomicDataType;
  literalValue?: string | number | boolean | Record<string, unknown> | unknown[];
  // Visible, deterministic orchestration data. Every transform returns a new
  // value rather than mutating hidden global state; structured loop activations
  // will bind those versions to a durable iteration frontier.
  typedList?: {
    itemType: RoutingValueDataType | "any";
    items: RoutingDataItem[];
  };
  listUpdate?: {
    itemType: RoutingValueDataType | "any";
    /**
     * `append-all` takes a typed LIST on the item port and appends every
     * element, so a queue can grow by a whole decomposition in one committed
     * version instead of one node per item.
     */
    operation: "append" | "prepend" | "append-all" | "remove-first" | "remove-all";
    match?: "deep-equal" | "text-case-insensitive";
  };
  listSelect?: {
    itemType: RoutingValueDataType | "any";
    index?: number;
    missing?: "unknown" | "error";
  };
  listSlice?: {
    itemType: RoutingValueDataType | "any";
    start?: number;
    count: number;
  };
  envelope?: {
    itemType: RoutingValueDataType | "any";
    entries: RoutingEnvelopeItem[];
  };
  envelopeGet?: {
    itemType: RoutingValueDataType | "any";
    key?: string;
    missing?: "unknown" | "error";
  };
  factGate?: {
    operator: RoutingFactOperator;
    expected?: string | number | boolean | Record<string, unknown> | unknown[];
    missing: "unknown" | "error";
    reason?: string;
  };
  /** A visible, typed, activation-local one-iteration delay register. */
  loopState?: {
    valueType: RoutingValueDataType;
    /** Per-register serialized-value ceiling. */
    maxBytes: number;
  };
  loopPlan?: {
    targetLoopId: string;
    entryId: string;
    purpose: string;
    maxIterations: number;
    maxElapsedMs?: number;
    conditions: RoutingLoopConditionValue[];
  };
  loopPlanGate?: {
    conditionId: string;
  };
  loop?: {
    /** Required finite guard; reaching it routes through `exhausted`. */
    maxIterations: number;
    /** Optional wall-time guard measured from the durable loop activation. */
    maxElapsedMs?: number;
    /** Visible named entrances; each has a matching body output. */
    entries: Array<{ id: string; label: string }>;
    /** Visible named returns to the parent orchestration scope. */
    exits: Array<{
      id: string;
      label: string;
      kind: "complete" | "return" | "needs-operator" | "unsupported" | "exhausted" | "error";
    }>;
    /** Exit selected when a finite iteration/time guard is reached. */
    exhaustedExitId: string;
    /** Optional exit selected for an otherwise-unhandled child failure. */
    errorExitId?: string;
  };
  comparison?: {
    operator:
      | "equals"
      | "not-equals"
      | "contains"
      | "greater-than"
      | "at-least"
      | "less-than"
      | "at-most";
  };
  logic?: { operator: "and" | "or" | "xor" | "not" };
  providerState?: { provider: ProviderId };
  cases?: string[];
  // Durable learning and selective experimentation. Learning is intentionally
  // bounded: it informs routing but can never remove a configured model.
  memoryRecall?: {
    scope?: "project" | "global" | "both";
    query?: string;
    taskKind?: string;
  };
  modelFit?: {
    scope?: "project" | "global" | "both";
    stage?: "route" | "plan" | "propose" | "judge" | "execute" | "verify";
    taskKind?: string;
    taskCategory?: string;
    projectArea?: string;
    allowedProviders?: ProviderId[];
    allowedModels?: string[];
    /** Tool-scoped fit: rank by evidence recorded with this MCP server. */
    mcpServerId?: string;
  };
  /** Maps a visible typed candidate list to bounded read-only model lanes. */
  modelMap?: {
    stage: "plan" | "propose" | "judge" | "verify" | "execute";
    maxCandidates: number;
    maxParallel: number;
    failurePolicy: "allow-partial" | "require-all";
  };
  /**
   * Routes on one facet of the incoming assessment. `verdict` (default) keeps
   * the historical pass/fail/unknown switch; the delivery facets let a flow
   * make execution conditional on what the judge actually verified. Absent
   * facet fields always route to their fail-closed branch (`unknown`/`none`).
   */
  verdictRouter?: {
    facet: "verdict" | "completion" | "objective" | "operator-decisions";
  };
  rubricExaminer?: {
    selection: "fixed" | "least-cost-qualified";
    stage: "route" | "plan" | "propose" | "judge" | "execute" | "verify";
    rubric: string;
    passThreshold: number;
    unknownPolicy: "route-unknown" | "error";
    minConfidence?: number;
    minSuccessLow?: number;
    maxCandidates?: number;
    allowedProviders?: ProviderId[];
    allowedModels?: string[];
  };
  synthesisJudge?: {
    selection: "fixed" | "least-cost-qualified";
    rubric: string;
    instruction: string;
    passThreshold: number;
    unknownPolicy: "route-unknown" | "error";
    minConfidence?: number;
    minSuccessLow?: number;
    maxCandidates?: number;
    allowedProviders?: ProviderId[];
    allowedModels?: string[];
  };
  modelExperiment?: {
    mode?: "auto" | "always" | "never";
    stage?: "plan" | "execute" | "verify";
    maxCandidates?: number;
    minValue?: number;
    cooldownHours?: number;
  };
  memoryWrite?: {
    scope?: KnowledgeScope;
    kind?: KnowledgeKind;
    title?: string;
    tags?: string[];
    confidence?: number;
  };
  reflection?: {
    cadence?: "when-due" | "always";
    everyObservations?: number;
    provider?: ProviderId;
    model?: string;
    effort?: string;
    maxEntries?: number;
  };
}

export interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  config: GraphNodeConfig;
  position: { x: number; y: number };
  /** Explicit lexical membership. Geometry never changes execution scope. */
  parentLoopId?: string;
  /** Persisted visual region size for loop containers. */
  size?: { width: number; height: number };
}

export type EdgeKind = "success" | "limit" | "fail";
export type EdgeChannel = "control" | "data";
export type RoutingDataType =
  | "control"
  | "any"
  | RoutingValueDataType;

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
  sourceHandle?: string;
  targetHandle?: string;
  // Omitted on old graphs and treated as control for compatibility.
  channel?: EdgeChannel;
  // Persisted as an inspection hint. The compiler always derives the source
  // type again, so stale metadata can never make an invalid graph runnable.
  dataType?: RoutingDataType;
}

export type WorkflowIntent =
  | "adaptive"
  | "balanced"
  | "deliberation"
  | "confidence"
  | "throughput"
  | "resilience"
  | "direct";

/**
 * Operator-facing policy metadata for built-in workflows. The graph remains
 * the executable source of truth; this describes the trade-offs before a run
 * so a preset is more than an opaque name in a select menu.
 */
export interface WorkflowPreset {
  intent: WorkflowIntent;
  summary: string;
  recommendedFor: string;
  cost: "minimal" | "low" | "moderate" | "high" | "adaptive";
  latency: "fast" | "moderate" | "deliberate" | "adaptive";
  learning: "off" | "passive" | "selective" | "intensive";
  /** Stable classification tags used by flow-fit when run evidence is thin. */
  categories?: string[];
  stages: string[];
  /**
   * Optional canvas-navigation groups parallel to `stages`. These IDs never
   * alter execution; they let an operator focus the real nodes that implement
   * a visible stage without replacing the graph with an opaque summary.
   */
  stageNodeIds?: string[][];
}

/**
 * A named variation of a flow's conditional escalation machinery. Patches are
 * restricted to a strict key allowlist (see graphPostures.ts); a posture can
 * never pick providers/models, change permission policy, or sever memory.
 */
export interface GraphPosture {
  id: string;
  label: string;
  description?: string;
  patches: Array<{ nodeId: string; config: Record<string, unknown> }>;
}

export interface Graph {
  id: string;
  name: string;
  /** Absent means a global custom flow. Builtins never carry project scope. */
  projectId?: string;
  /** Machine-designed flows remain drafts until policy or operator activation. */
  evolutionStatus?: "draft" | "active";
  /** Meta-flows are immutable infrastructure and never tune or recommend themselves. */
  evolutionExempt?: boolean;
  /** Copy-on-write provenance for builtin/global customization. */
  sourceGraphId?: string;
  /** Omitted means the legacy v1 control graph. Structured regions require 2. */
  languageVersion?: 1 | 2;
  limits?: {
    /** Global guard across all nested regions and ordinary stages. */
    maxControlSteps: number;
    /** Maximum lexical nesting accepted by the compiler. */
    maxLoopDepth: number;
  };
  builtin?: boolean;
  preset?: WorkflowPreset;
  postures?: GraphPosture[];
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export type FlowEvolutionPolicy = "manual" | "tuned" | "autonomous";
export type FlowRevisionAuthor =
  | { kind: "operator" }
  | { kind: "deploy" }
  | { kind: "steward"; taskId: string }
  | { kind: "designer"; taskId: string };

export interface FlowRevision {
  revisionId: string;
  graphId: string;
  scope: "global" | "project";
  projectId?: string;
  authoredBy: FlowRevisionAuthor;
  reason?: string;
  evidenceDigest?: string;
  patchSummary: string;
  graphSha256: string;
  /** Snapshot makes every revision immediately rollback-able. */
  graph: Graph;
  createdAt: number;
}

export type FlowProposalStatus = "pending" | "applied" | "dismissed" | "rejected";

export interface FlowProposal {
  proposalId: string;
  graphId: string;
  scope: "global" | "project";
  projectId?: string;
  taskId: string;
  authoredBy: "steward" | "designer";
  kind: "knob" | "structural" | "designer";
  verdict: "healthy" | "tune" | "repair" | "redesign" | "design";
  status: FlowProposalStatus;
  rationale: string;
  evidenceCited: string[];
  evidenceDigest: string;
  /** Optimistic admission base; applying a stale proposal fails closed. */
  baseGraphSha256?: string;
  /** Exact write-target state at authorship; null means the custom target did not exist yet. */
  targetGraphSha256?: string | null;
  knobPatches?: Array<{ nodeId: string; config: Record<string, unknown> }>;
  structuralGraph?: Graph;
  diagnostics?: string[];
  appliedRevisionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface FlowEvidenceDelta {
  runsSince: number;
  deliveredRate: number;
  advisoryRate: number;
  needsOperatorRate: number;
  observationsSince: number;
  journalEntriesSince: number;
  lastRevisedAt: number;
  evidenceChangedAt: number;
}

export interface FlowDueAssessment extends FlowEvidenceDelta {
  due: boolean;
  reasons: string[];
  deliveredRateBefore: number;
  deliveredRateDrop: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type TaskGoalState = "active" | "paused" | "blocked" | "complete" | "cancelled";
export type TaskGoalVerificationStatus = "pending" | "verified" | "failed";

export interface TaskGoalBudget {
  maxTurns?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxElapsedMs?: number;
}

export interface TaskGoalUsage {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  inputTokensKnown: boolean;
  outputTokensKnown: boolean;
  elapsedKnown: boolean;
}

export interface GoalEvidence {
  evidenceId: string;
  goalId: string;
  /** Owning task when omitted; ancestor task for fork-inherited durable sources. */
  sourceTaskId?: string;
  taskId: string;
  kind: "event" | "test" | "artifact" | "operator_note";
  summary: string;
  outcome: "supports" | "contradicts" | "neutral";
  eventSeq?: number;
  artifactId?: string;
  createdByCommandId: string;
  createdAt: number;
}

export interface TaskGoalVerification {
  required: boolean;
  criteria: string[];
  status: TaskGoalVerificationStatus;
  evidenceIds: string[];
  summary?: string;
  updatedAt?: number;
}

export interface TaskGoalRecord {
  goalId: string;
  taskId: string;
  objective: string;
  state: TaskGoalState;
  budget: TaskGoalBudget;
  usage: TaskGoalUsage;
  verification: TaskGoalVerification;
  evidenceCount: number;
  createdByCommandId: string;
  createdAt: number;
  updatedAt: number;
  stateReason?: string;
}

export interface TaskGoalDetail extends TaskGoalRecord {
  evidence: GoalEvidence[];
}

export interface TaskGoalList {
  protocol: "spaghedag.task-goals";
  version: 1;
  taskId: string;
  taskRevision: number;
  activeGoalId?: string;
  goals: TaskGoalRecord[];
  updatedAt: number;
}

export type TaskForkGoalInheritance = "none" | "active" | "all";
export type TaskForkIsolation = "isolated_git_worktree";

export interface TaskForkLineageEntry {
  parentTaskId: string;
  childTaskId: string;
  childProjectId: string;
  baseTurnId: string;
  baseEventSeq: number;
  commandId: string;
  isolation: TaskForkIsolation;
  worktree: { path: string; headOid: string; branch: null };
  contextRevisionId: string;
  goalInheritance: TaskForkGoalInheritance;
  inheritedGoalIds: string[];
  configDigest: string;
  instructionDigest?: string;
  extensionDigest?: string;
  mcpDigest?: string;
  pluginDigest?: string;
  agentProfileDigest?: string;
  referenceDigest: string;
  createdAt: number;
}

export interface TaskLineageView {
  protocol: "spaghedag.task-lineage";
  version: 1;
  taskId: string;
  taskRevision: number;
  headSeq: number;
  parent?: TaskForkLineageEntry;
  children: TaskForkLineageEntry[];
  workspace?: {
    isolation: TaskForkIsolation;
    projectId: string;
    path: string;
    headOid: string;
    branch: null;
  };
  contextRevisionId?: string;
  goalInheritance?: TaskForkGoalInheritance;
  inheritedGoalIds: string[];
  createdAt?: number;
  frozen: {
    configDigest: string;
    instructionDigest?: string;
    extensionDigest?: string;
    mcpDigest?: string;
    pluginDigest?: string;
    agentProfileDigest?: string;
    referenceDigest: string;
    contextRevisionId: string;
  };
  eligibleBoundary?: {
    baseTurnId: string;
    baseEventSeq: number;
    headSeq: number;
  };
  eligibility: { canFork: boolean; reason?: string };
  capabilities: { isolatedGitWorktree: boolean; sharedWritable: false };
  automation?: AutomationTaskProvenance;
}

export type TaskContextRevisionKind = "initial" | "manual_compaction" | "fork";
export type TaskContextDispatchMode = "native" | "fresh_replay";

export interface TaskContextRevisionDetail {
  contextRevisionId: string;
  taskId: string;
  ordinal: number;
  parentContextRevisionId?: string;
  kind: TaskContextRevisionKind;
  dispatchMode: TaskContextDispatchMode;
  source: { fromSeq: number; toSeq: number; eventCount: number; sha256: string };
  summary: {
    text: string;
    sha256: string;
    bytes: number;
    origin: "operator" | "task_event";
    provider?: ProviderId;
    model?: string;
    effort?: string;
    eventSeq?: number;
  };
  retained: {
    instructionDigest?: string;
    extensionDigest?: string;
    mcpDigest?: string;
    pluginDigest?: string;
    agentProfileDigest?: string;
    referenceDigest: string;
    goalDigest?: string;
  };
  estimate: { beforeTokens: number; afterTokens: number; method: "bytes_div_4" };
  verification: {
    status: "structurally_verified";
    sourceHashVerified: true;
    summaryHashVerified: true;
    semanticStatus: "unverified";
    verifiedAt: number;
  };
  createdByCommandId?: string;
  createdAt: number;
}

export type TaskContextRevisionSummary = Omit<TaskContextRevisionDetail, "summary"> & {
  summary: Omit<TaskContextRevisionDetail["summary"], "text">;
  active: boolean;
};

export interface TaskContextView {
  protocol: "spaghedag.task-context";
  version: 1;
  taskId: string;
  taskRevision: number;
  activeContextRevisionId: string;
  revisions: TaskContextRevisionSummary[];
  eligibility: {
    canCompact: boolean;
    reason?: string;
    headSeq: number;
    requiredQueueMode: "paused";
  };
  capabilities: {
    manualCompaction: boolean;
    automaticCompaction: false;
    deletesTranscript: false;
    providerContextReduction: "fresh_session_replay" | "unsupported";
    combinedRewind: false;
  };
  updatedAt: number;
}

export interface TaskForkResult {
  parentTaskId: string;
  childTaskId: string;
  childProjectId: string;
  baseTurnId: string;
  baseEventSeq: number;
  parentRevisionAfter: number;
  childRevision: 0;
  isolation: TaskForkIsolation;
  worktree: { path: string; headOid: string; branch: null };
  contextRevisionId: string;
  goalInheritance: TaskForkGoalInheritance;
  inheritedGoalIds: string[];
  configDigest: string;
  instructionDigest?: string;
  extensionDigest?: string;
  mcpDigest?: string;
  pluginDigest?: string;
  agentProfileDigest?: string;
  referenceDigest: string;
}

export type NodeEndStatus = "ok" | "limit" | "error";
export type RunStatus = "ok" | "error";

export type TaskTurnInterruptControlEvent = {
  type: "turn-control";
  turnId: string;
  action: "interrupt-requested" | "interrupt-sent";
  commandId: string;
  ts: number;
};

type TaskTurnSteerEventIdentity = {
  type: "turn-control";
  turnId: string;
  commandId: string;
  nodeId: string;
  promptSha256: string;
  promptBytes: number;
  ts: number;
};

type TaskTurnSteerDispatchEvidence = {
  effectId: string;
  sessionId: string;
  backend: ProviderId;
};

/** Present only when a settled prompt hook changed the adapter-bound bytes. */
export type TaskTurnSteerEffectivePromptEvidence = {
  hookActivationId?: string;
  effectivePromptSha256?: string;
  effectivePromptBytes?: number;
};

export type TaskTurnSteerControlEvent =
  | (TaskTurnSteerEventIdentity & TaskTurnSteerDispatchEvidence & {
      action: "steer-prepared";
    })
  | (TaskTurnSteerEventIdentity & TaskTurnSteerDispatchEvidence & TaskTurnSteerEffectivePromptEvidence & {
      action: "steer-dispatched";
    })
  | (TaskTurnSteerEventIdentity & TaskTurnSteerDispatchEvidence & TaskTurnSteerEffectivePromptEvidence & {
      action: "steer-injected";
      outcome: "injected";
      delivery: "adapter_accepted";
    })
  | (TaskTurnSteerEventIdentity & Partial<TaskTurnSteerDispatchEvidence> & TaskTurnSteerEffectivePromptEvidence & {
      action: "steer-rejected";
      outcome?: "promptRequired";
      reason: string;
    })
  | (TaskTurnSteerEventIdentity & TaskTurnSteerDispatchEvidence & TaskTurnSteerEffectivePromptEvidence & {
      action: "steer-uncertain";
      reason: string;
    });

// WebSocket server -> client events (CONTRACT.md §Events)
export type WsEvent =
  | {
      /** Immutable host-owned automation provenance committed before dispatch. */
      type: "automation-origin";
      automationId: string;
      definitionRevision: number;
      occurrenceId: string;
      trigger: AutomationTrigger;
      scheduledFor: number;
      scheduledUtc: number;
      capturedAt: number;
      dispatchedAt?: number;
      targetKind: AutomationTargetInput["kind"];
      templateDigest: string;
      selectorDigest: string;
      taskSnapshotDigest: string;
      ts: number;
    }
  | {
      type: "node-start";
      nodeId: string;
      /** Present for language-v2 executions; distinguishes repeated nodes. */
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      provider?: ProviderId;
      model?: string;
      /** The reasoning level selected for this concrete execution lane. */
      effort?: string;
      laneActivationId?: string;
      agentProfileId?: string;
      agentProfileRevisionId?: string;
      agentProfileBindingDigest?: string;
      ts: number;
    }
  | {
      /** Exact secret-safe profile delivery evidence emitted before provider dispatch. */
      type: "agent-profile-bound";
      laneActivationId: string;
      nodeId: string;
      turnId: string;
      profileId: string;
      profileRevisionId: string;
      definitionDigest: string;
      agentProfileDigest: string;
      bindingDigest: string;
      instructionSha256: string;
      instructionBytes: number;
      deliveryDigest: string;
      delegatedInputSha256: string;
      delegatedInputBytes: number;
      effectivePromptSha256: string;
      effectivePromptBytes: number;
      contextMode: "fresh" | "continued" | "natively_resumed" | "one_shot_fresh";
      provider: ProviderId;
      model: string;
      effort?: string;
      runtime: ExecutionRuntime;
      session: {
        kind: "acp" | "legacy";
        logicalSessionId: string;
        nativeSessionId?: string;
        generation?: number;
      };
      hostContextDigest: string;
      workspaceDigest: string;
      requiredExtensionIds: string[];
      requiredMcpServerIds: string[];
      requirementEnforcement: "verified_subset";
      ambientRuntimeControl: "controlled" | "uncontrolled";
      phase: "prepared";
      ts: number;
    }
  | {
      /** Terminal lane output is journaled before any success/failover routing. */
      type: "agent-lane-result";
      laneActivationId: string;
      nodeId: string;
      turnId: string;
      profileId: string;
      profileRevisionId: string;
      bindingDigest: string;
      provider: ProviderId;
      model: string;
      effort?: string;
      status: NodeEndStatus;
      outputSha256: string;
      outputBytes: number;
      handoffSha256: string;
      handoffBytes: number;
      route: "success" | "failover" | "terminal";
      edgeIds: string[];
      usage: Usage;
      usageKnown: { inputTokens: boolean; outputTokens: boolean };
      verificationStatus: "execution_completed_unverified";
      durationMs: number;
      ts: number;
    }
  | { type: "text"; nodeId: string; delta: string }
  | {
      type: "agent-turn-start";
      nodeId: string;
      sessionId?: string;
      prompt: string;
      continued: boolean;
      ts: number;
    }
  | {
      type: "agent-turn-end";
      nodeId: string;
      sessionId?: string;
      status: NodeEndStatus;
      output: string;
      usage: Usage;
      durationMs: number;
      error?: string;
    }
  | {
      type: "agent-session";
      nodeId: string;
      backend: ProviderId;
      sessionId: string;
      protocolVersion: number;
      capabilities: unknown;
      modes?: unknown;
      configOptions?: unknown;
      resumed: boolean;
      /** Recorded when an adapter could not honor the requested policy natively. */
      policyDowngrade?: { requested: "auto"; applied: "ask" };
    }
  | {
      /** Pre-dispatch plan. A later node/turn outcome is receipt evidence. */
      type: "reference-delivery";
      nodeId: string;
      referenceId: string;
      referenceType: TaskReferenceType;
      label?: string;
      provider: ProviderId;
      model: string;
      phase: "prepared";
      mode:
        | "native_image"
        | "native_audio"
        | "embedded_context"
        | "resource_link"
        | "text_fallback"
        | "metadata_only";
      reason: string;
      truncated: boolean;
      ts: number;
    }
  | {
      /** Frozen instruction provenance emitted immediately before dispatch. */
      type: "instruction-delivery";
      nodeId: string;
      provider: ProviderId;
      model: string;
      instructionIds: string[];
      digest: string;
      sourceCount: number;
      totalBytes: number;
      truncated: boolean;
      phase: "prepared";
      reason: string;
      ts: number;
    }
  | {
      /** Budgeted catalog metadata plus the exact frozen selection for this lane. */
      type: "extension-catalog-delivery";
      nodeId: string;
      provider: ProviderId;
      model: string;
      effort?: string;
      catalogDigest: string;
      candidateIds: string[];
      selectedIds: string[];
      omittedIds: string[];
      metadataBytes: number;
      budgetBytes: number;
      truncated: boolean;
      phase: "prepared";
      reason: string;
      ambientRuntimeControl: "controlled" | "uncontrolled";
      ambientRuntimeReason: string;
      logicalPayloadSha256: string;
      providerEnvelopeVersion: string;
      ts: number;
    }
  | {
      /** One durable phase of a provider-neutral Skill or saved-command invocation. */
      type: "extension-invocation";
      phase: "prepared" | "delivered" | "completed" | "failed";
      invocationId: string;
      extensionId: string;
      extensionKind: ExtensionKind;
      name: string;
      activation: "explicit" | "implicit";
      reason: string;
      catalogDigest: string;
      entrySha256: string;
      bundleSha256: string;
      argsSha256: string;
      argsBytes: number;
      expandedArgsSha256: string;
      renderedSha256: string;
      renderedBytes: number;
      selectedResourceIds: string[];
      manifestOnlyResourceIds: string[];
      support: ExtensionSupport;
      nodeId?: string;
      provider?: ProviderId;
      model?: string;
      effort?: string;
      logicalPayloadSha256?: string;
      ambientRuntimeControl?: "controlled" | "uncontrolled";
      diagnostic?: ExtensionDiagnostic;
      ts: number;
    }
  | {
      /** Task-frozen plugin materialization evidence emitted before provider dispatch. */
      type: "plugin-session-configuration";
      phase: "prepared" | "activated" | "failed";
      taskId: string;
      pluginDigest: string;
      sourcePluginDigest: string;
      hookPlanDigest: string;
      sourceCatalogDigest: string;
      extensionCatalogDigest: string;
      mcpCatalogDigest: string;
      selectionMode: TaskPluginSelectionMode;
      selectedPluginIds: string[];
      revisions: Array<{
        pluginId: string;
        revisionId: string;
        bundleSha256: string;
        componentDigest: string;
        hookDigest: string;
        trustDigest: string;
        materializationDigest: string;
      }>;
      materializedExtensionIds: string[];
      materializedMcpServerIds: string[];
      plannedHookIds: string[];
      skippedComponents: Array<{
        componentId: string;
        kind: "hook" | "agent-profile";
        reason: TaskPluginSkippedReason;
      }>;
      capabilities: TaskPluginCapabilities;
      reason: string;
      ts: number;
    }
  | {
      /** Secret-safe lifecycle cohort state; raw subject and decisions remain private. */
      type: "hook-activation";
      phase: HookActivationStatus;
      activationId: string;
      event: PluginLifecycleEvent;
      subjectId: string;
      subjectSha256: string;
      nodeId?: string;
      logicalSessionId?: string;
      sessionGeneration?: number;
      dispatchId?: string;
      predecessorSeq?: number;
      coverage: HookCoverage;
      coveragePath: HookCoveragePath;
      sourcePluginDigest: string;
      hookPlanDigest: string;
      cohortSize: number;
      requiredCount: number;
      resolution?: "task_stop_only";
      reason: string;
      ts: number;
    }
  | {
      /** One subprocess boundary. Hashes and byte counts are evidence, not raw streams. */
      type: "hook-run";
      phase: HookRunStatus;
      activationId: string;
      runId: string;
      frozenOrder: number;
      pluginId: string;
      revisionId: string;
      hookId: string;
      hookDefinitionDigest: string;
      executorIdentityDigest?: string;
      trust: "trusted" | "untrusted";
      required: boolean;
      inputSha256: string;
      inputBytes: number;
      stdoutSha256?: string;
      stdoutBytes?: number;
      stderrSha256?: string;
      stderrBytes?: number;
      outputAction?: PluginHookOutput["action"];
      reason: string;
      ts: number;
    }
  | {
      /** Deterministic cohort reduction. Delivery/consumption is not implied. */
      type: "hook-decision";
      activationId: string;
      event: PluginLifecycleEvent;
      subjectId: string;
      subjectSha256: string;
      outcome: HookDecisionOutcome;
      permission: HookDecisionEvidence["permission"];
      contextCount: number;
      contextSha256?: string;
      contextBytes: number;
      replacementSha256?: string;
      replacementBytes?: number;
      continuationSha256?: string;
      continuationBytes?: number;
      continuationConsumed: boolean;
      originalInputSha256: string;
      effectiveInputSha256: string;
      requiredFailure: boolean;
      reducerVersion: "spaghedag.hook-reducer/1";
      reason: string;
      ts: number;
    }
  | {
      /** Exact task-frozen MCP configuration attached to one ACP session request. */
      type: "mcp-session-configuration";
      phase: "prepared" | "adapter-accepted" | "failed";
      nodeId: string;
      provider: ProviderId;
      sessionKey: string;
      catalogDigest: string;
      configurationDigest: string;
      serverIds: string[];
      servers: Array<{ serverId: string; name: string; transport: McpServerTransport }>;
      credentialState: "available" | "missing";
      missingEnvironmentVariables: string[];
      adapterSupport: {
        stdio: boolean;
        http: boolean;
        sse: boolean;
      };
      healthClaim: "configuration-only";
      resumed?: boolean;
      reason: string;
      ts: number;
    }
  | {
      /** Metadata-only audit event; file content remains in Git or checkpoint storage. */
      type: "git-operation";
      operation: "stage" | "unstage" | "discard" | "commit" | "restore-files";
      phase: "prepared" | "applied";
      commandId: string;
      effectId: string;
      actor: string;
      paths: string[];
      before: GitStateIdentity;
      after?: GitStateIdentity;
      safetyCheckpointId?: string;
      commitOid?: string;
      ts: number;
    }
  | {
      /** A file-state checkpoint never represents a conversation rewind. */
      type: "file-checkpoint";
      phase: "applied";
      commandId: string;
      checkpointId: string;
      automatic: boolean;
      paths: string[];
      source: GitStateIdentity;
      ts: number;
    }
  | { type: "agent-thought"; nodeId: string; content: unknown }
  | { type: "tool-call"; nodeId: string; sessionId: string; toolCall: unknown }
  | { type: "tool-call-update"; nodeId: string; sessionId: string; update: unknown }
  | {
      type: "terminal-output";
      nodeId: string;
      sessionId: string;
      terminalId: string;
      output: string;
      truncated: boolean;
      exitStatus?: { exitCode?: number | null; signal?: string | null } | null;
    }
  | { type: "agent-plan"; nodeId: string; sessionId: string; plan: unknown }
  | {
      type: "approval-request";
      nodeId: string;
      sessionId: string;
      requestId: string;
      toolCall: unknown;
      options: Array<{ optionId: string; name: string; kind: string }>;
      ts?: number;
    }
  | {
      type: "approval-resolved";
      nodeId: string;
      sessionId: string;
      requestId: string;
      optionId?: string;
      outcome: "selected" | "cancelled";
      ts?: number;
    }
  | {
      type: "usage-update";
      nodeId: string;
      sessionId: string;
      used: number;
      size: number;
      cost?: { amount: number; currency: string };
    }
  | {
      type: "agent-event";
      nodeId: string;
      sessionId: string;
      eventType: string;
      payload: unknown;
    }
  | { type: "backend-log"; nodeId: string; backend: ProviderId; line: string }
  | {
      type: "workspace";
      nodeId: string;
      branchNodeId: string;
      isolation: "shared" | "git-worktree";
      path?: string;
      reason?: string;
    }
  | { type: "recovery"; runId: string; action: "interrupted" | "resumed"; message: string; ts: number }
  | {
      type: "node-end";
      nodeId: string;
      /** Present for language-v2 executions; distinguishes repeated nodes. */
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      status: NodeEndStatus;
      usage: Usage;
      durationMs: number;
      error?: string;
    }
  | {
      type: "failover";
      fromNodeId: string;
      toNodeId: string;
      reason: "limit" | "fail";
    }
  | {
      type: "classify";
      nodeId: string;
      class: string;
      nextNodeId?: string;
    }
  | {
      type: "condition";
      nodeId: string;
      signal: string;
      value: string | number | boolean;
      result: boolean;
      branch: "true" | "false";
      nextNodeId?: string;
    }
  | {
      type: "routing-value";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      port: string;
      dataType: RoutingDataType;
      value: unknown;
      ts: number;
    }
  | {
      type: "route-decision";
      nodeId: string;
      mode: "branch" | "switch";
      value: unknown;
      branch: string;
      nextNodeId?: string;
      ts: number;
    }
  | {
      type: "gate-evaluated";
      nodeId: string;
      planId?: string;
      conditionId?: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      assessment: RoutingAssessmentValue;
      ts: number;
    }
  | {
      type: "model-fit-bound";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      snapshot: RoutingModelFitSnapshot;
      ts: number;
    }
  | {
      type: "model-map-started";
      nodeId: string;
      batchId: string;
      stage: "plan" | "propose" | "judge" | "verify" | "execute";
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      candidates: Array<{ sourceItemId: string; provider: ProviderId; model: string; effort?: string }>;
      maxParallel: number;
      ts: number;
    }
  | {
      type: "model-map-result";
      nodeId: string;
      batchId: string;
      resultId: string;
      sourceItemId: string;
      lane: number;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      provider: ProviderId;
      model: string;
      effort?: string;
      status: "ok" | "limit" | "error";
      outputTruncated: boolean;
      durationMs: number;
      error?: string;
      ts: number;
    }
  | {
      type: "examiner-selected";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      selection: "fixed" | "least-cost-qualified";
      stage: "route" | "plan" | "propose" | "judge" | "execute" | "verify";
      provider: ProviderId;
      model: string;
      effort?: string;
      modelFitSnapshotId?: string;
      score?: number;
      reasons: string[];
      alternatives: Array<{ provider: ProviderId; model: string; effort?: string; score: number; qualified: boolean; reason: string }>;
      costBasis: "unavailable" | "time-token-proxy";
      costComparable: boolean;
      ts: number;
    }
  | {
      type: "synthesis-evaluated";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      provider: ProviderId;
      model: string;
      effort?: string;
      synthesis: RoutingSynthesisValue;
      ts: number;
    }
  | {
      type: "examiner-evaluated";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      provider: ProviderId;
      model: string;
      effort?: string;
      rubricSha256: string;
      passThreshold: number;
      assessment: RoutingAssessmentValue;
      ts: number;
    }
  | {
      type: "loop-plan-created";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      plan: RoutingLoopPlanValue;
      ts: number;
    }
  | {
      type: "loop-plan-bound";
      nodeId: string;
      loopId: string;
      activationId: string;
      planId: string;
      purpose: string;
      entryId: string;
      maxIterations: number;
      maxElapsedMs?: number;
      conditionIds: string[];
      workItemCount: number;
      modelCandidateCount: number;
      ts: number;
    }
  | {
      type: "loop-enter";
      nodeId: string;
      loopId: string;
      entryId: string;
      activationId: string;
      iteration: number;
      iterationId: string;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      maxIterations: number;
      maxElapsedMs?: number;
      ts: number;
    }
  | {
      type: "loop-iteration";
      nodeId: string;
      loopId: string;
      activationId: string;
      phase: "started" | "completed";
      iteration: number;
      iterationId: string;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      ts: number;
    }
  | {
      type: "loop-control";
      nodeId: string;
      action: "next" | "continue" | "break";
      targetLoopId: string;
      activationId: string;
      iterationId: string;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      unwindLoopIds: string[];
      assessmentId?: string;
      reason?: string;
      ts: number;
    }
  | {
      type: "loop-state";
      nodeId: string;
      loopId: string;
      activationId: string;
      iterationId: string;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      phase: "initialized" | "committed" | "finalized" | "discarded";
      valueType: RoutingValueDataType;
      valueId: string;
      valueSha256: string;
      bytes: number;
      fromIteration: number;
      toIteration?: number;
      reason: string;
      ts: number;
    }
  | {
      type: "loop-exit";
      nodeId: string;
      loopId: string;
      activationId: string;
      exitId?: string;
      exitLabel?: string;
      outcome: "complete" | "return" | "needs-operator" | "unsupported" | "exhausted" | "error" | "unwound";
      completedIterations: number;
      elapsedMs: number;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      reason: string;
      ts: number;
    }
  | {
      type: "memory-recall";
      nodeId: string;
      projectKey: string;
      taskKind: string;
      entries: number;
      preferredModel?: string;
      confidence: number;
      comparisonRecommended: boolean;
      ts: number;
    }
  | {
      type: "model-experiment";
      nodeId: string;
      action: "run" | "skip";
      stage: "plan" | "execute" | "verify";
      value: number;
      reason: string;
      candidates?: string[];
      comparisonEntryId?: string;
      ts: number;
    }
  | {
      type: "knowledge-written";
      nodeId: string;
      entryId: string;
      kind: KnowledgeKind;
      title: string;
      action?: "created" | "updated";
      occurrenceCount?: number;
      successRate?: number;
      addendumAdded?: boolean;
      ts: number;
    }
  | {
      type: "reflection";
      nodeId: string;
      action: "run" | "skip";
      observations: number;
      entries: number;
      reason: string;
      ts: number;
    }
  | {
      type: "adaptive-decision";
      nodeId: string;
      stage: "profile" | "plan" | "propose" | "judge" | "execute" | "verify" | "replan";
      wave: number;
      taskKind: string;
      complexity: number;
      parallel: boolean;
      selected?: { provider: ProviderId; model: string; effort?: string; effortReason?: string; score: number; reasons?: string[] };
      alternatives?: Array<{ provider: ProviderId; model: string; effort?: string; effortReason?: string; score: number; reasons?: string[] }>;
      reason: string;
    }
  | {
      type: "prompt-queue";
      action: "enqueued" | "cancelled" | "admitted";
      queueItemId: string;
      ordinal: number;
      nodeId: string;
      turnId?: string;
      commandId?: string;
      contextRevisionId?: string;
      goalId?: string;
      ts: number;
    }
  | {
      type: "goal-state";
      goalId: string;
      state: TaskGoalState;
      previousState?: TaskGoalState;
      reason?: string;
      commandId?: string;
      budgetBlocked?: boolean;
      ts: number;
    }
  | {
      type: "goal-evidence";
      goalId: string;
      evidenceId: string;
      kind: GoalEvidence["kind"];
      outcome: GoalEvidence["outcome"];
      summary: string;
      commandId: string;
      ts: number;
    }
  | {
      type: "goal-verification";
      goalId: string;
      status: TaskGoalVerificationStatus;
      evidenceIds: string[];
      summary?: string;
      commandId: string;
      ts: number;
    }
  | {
      type: "task-fork";
      action: "created" | "origin";
      parentTaskId: string;
      childTaskId: string;
      baseTurnId: string;
      baseEventSeq: number;
      isolation: TaskForkIsolation;
      contextRevisionId: string;
      goalInheritance: TaskForkGoalInheritance;
      commandId: string;
      ts: number;
    }
  | {
      type: "context-revision";
      contextRevisionId: string;
      parentContextRevisionId?: string;
      action: "created" | "compacted" | "forked" | "activated";
      kind: TaskContextRevisionKind;
      sourceFromSeq: number;
      sourceToSeq: number;
      sourceSha256: string;
      commandId?: string;
      ts: number;
    }
  | {
      type: "queue-state";
      mode: TaskQueueMode;
      admission: TaskQueueAdmission;
      reason?: string;
      commandId: string;
      ts: number;
    }
  | {
      type: "turn-state";
      turnId: string;
      queueItemId?: string;
      status: NonTerminalTaskTurnStatus;
      nodeId: string;
      contextRevisionId?: string;
      goalId?: string;
      ts: number;
    }
  | TaskTurnInterruptControlEvent
  | TaskTurnSteerControlEvent
  | {
      type: "turn-end";
      turnId: string;
      queueItemId?: string;
      status: TerminalTaskTurnStatus;
      reason?: string;
      finalOutput: string;
      totalUsage: Usage;
      recoveryState: "none" | "unavailable" | "recoverable" | "needs_operator";
      contextRevisionId?: string;
      goalId?: string;
      ts: number;
    }
  | {
      type: "run-end";
      status: RunStatus;
      finalOutput: string;
      totalUsage: Usage;
      outcome?: RunOutcome;
      deliverableEvidence?: RunDeliverableEvidence;
    }
  | {
      /** The workspace gained or modified MCP definitions during the run. */
      type: "mcp-bootstrap";
      serverNames: string[];
      /** True when the inherit policy already registered them as commands. */
      registered: boolean;
      auto: boolean;
      ts: number;
    };

export type TaskEventPayload =
  | Exclude<WsEvent, { type: "run-end" }>
  | (Extract<WsEvent, { type: "run-end" }> & { lastSettledSeq: number });

export type TaskReferenceType =
  | "project_file"
  | "project_folder"
  | "upload"
  | "git_diff"
  | "task_event";

interface TaskReferenceInputBase {
  /** Client-assigned stable UUID. It participates in command idempotency. */
  id: string;
  type: TaskReferenceType;
  label?: string;
}

export type TaskReferenceInput =
  | (TaskReferenceInputBase & {
      type: "project_file";
      projectId?: string;
      /** Project-relative POSIX path; absolute host paths are rejected. */
      path: string;
    })
  | (TaskReferenceInputBase & {
      type: "project_folder";
      projectId?: string;
      /** Project-relative POSIX path; absolute host paths are rejected. */
      path: string;
    })
  | (TaskReferenceInputBase & {
      type: "upload";
      uploadId: string;
    })
  | (TaskReferenceInputBase & {
      type: "git_diff";
      projectId?: string;
      mode: "working" | "staged" | "both";
      paths?: string[];
    })
  | (TaskReferenceInputBase & {
      type: "task_event";
      taskId: string;
      /** Omitted means a bounded transcript frozen through the current event sequence. */
      eventSeq?: number;
    });

export type AutomationReferenceInput =
  | (Extract<TaskReferenceInput, { type: "project_file" | "project_folder" | "git_diff" }> & {
      capture: "at_occurrence";
    })
  | (Extract<TaskReferenceInput, { type: "upload" | "task_event" }> & {
      capture: "at_definition";
    });

export type AutomationStatus = "active" | "paused" | "completed" | "deleted";
export type AutomationTrigger = "scheduled" | "manual";
export type AutomationOccurrenceStatus =
  | "queued"
  | "preparing"
  | "admitted"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "needs_attention"
  | "skipped"
  | "cancelled";
export type AutomationOccurrenceDispatchState =
  | "not_dispatched"
  | "in_flight"
  | "settled"
  | "uncertain";

export type AutomationScheduleInput =
  | { kind: "at"; at: string | number }
  | {
      kind: "cron";
      expression: string;
      timezone: string;
      dialect?: "numeric-vixie-5";
      dstPolicy?: { gap: "skip"; overlap: "first" };
    };

export type AutomationSchedule =
  | { kind: "at"; at: number }
  | {
      kind: "cron";
      expression: string;
      timezone: string;
      dialect: "numeric-vixie-5";
      dstPolicy: { gap: "skip"; overlap: "first" };
    };

export type AutomationMisfirePolicy =
  | { mode: "skip" }
  | { mode: "fire_once"; graceMs: number }
  | { mode: "catch_up"; graceMs: number; maxOccurrences: number };

export interface AutomationConcurrencyPolicy {
  maxActive: number;
  overlap: "skip" | "queue" | "coalesce_latest";
  maxPending: number;
}

export interface AutomationUnattendedPolicy {
  approvalPolicy: "deny";
  uncertainEffect: "needs_attention";
}

export interface AutomationNotificationPolicy {
  notifyOn: Array<"success" | "failure" | "needs_attention" | "skipped">;
}

export type AutomationTargetInput =
  | {
      kind: "fresh_task";
      projectId: string;
      prompt: string;
      graphId?: string;
      graph?: Graph;
      references?: AutomationReferenceInput[];
      extensions?: ExtensionSelection;
      mcp?: McpSelection;
      plugins?: PluginSelection;
      workspace?: { mode: "isolated_git_worktree" | "shared_read_only" };
    }
  | {
      kind: "existing_task";
      taskId: string;
      nodeId: string;
      prompt: string;
      references?: AutomationReferenceInput[];
      extensions?: ExtensionSelection;
    };

export type AutomationTarget =
  | (Extract<AutomationTargetInput, { kind: "fresh_task" }> & {
      workspace: { mode: "isolated_git_worktree" | "shared_read_only" };
    })
  | (Extract<AutomationTargetInput, { kind: "existing_task" }> & {
      /** Frozen owning project identity; never resolved from the live task at list time. */
      projectId: string;
    });

export interface AutomationDefinitionInput {
  name: string;
  schedule: AutomationScheduleInput;
  target: AutomationTargetInput;
  misfirePolicy?: AutomationMisfirePolicy;
  concurrencyPolicy?: AutomationConcurrencyPolicy;
  unattendedPolicy?: AutomationUnattendedPolicy;
  notifications?: AutomationNotificationPolicy;
}

export interface AutomationFrozenDigests {
  templateDigest: string;
  projectBindingDigest?: string;
  graphDigest?: string;
  instructionDigest?: string;
  extensionDigest?: string;
  mcpDigest?: string;
  pluginDigest?: string;
  staticReferenceDigest: string;
  mutableReferencePolicyDigest: string;
  effectFreeProofDigest?: string;
}

export interface AutomationSafetyProof {
  verdict: "effect_free_read_only";
  policyVersion: "automation-v1";
  graphDigest: string;
  forbiddenCapabilities: Array<"browser" | "mcp" | "terminal" | "write" | "approval" | "unknown_runtime">;
  reasons: string[];
}

/** Internal stable identity for a trusted workspace directory object. */
export interface AutomationWorkspaceIdentity {
  device: string;
  inode: string;
}

export interface AutomationFrozenLaunchSnapshot {
  targetKind: AutomationTargetInput["kind"];
  target: AutomationTarget;
  digests: AutomationFrozenDigests;
  capturedAt: number;
  /** Internal immutable task materialization; APIs may project only its digests. */
  freshTask?: {
    projectId: string;
    projectRoot: string;
    workspaceIdentity: AutomationWorkspaceIdentity;
    projectTrustedAt: number;
    graph: Graph;
    instructions: InstructionResolution;
    extensions: ExtensionCatalog;
    extensionInvocations: ExtensionInvocationRecord[];
    graphExtensionInvocationIds: Record<string, string[]>;
    mcp: McpCatalog;
    plugins: FrozenTaskPluginCatalog;
    staticReferences: TaskReferenceRecord[];
    mutableReferences: AutomationReferenceInput[];
    safetyProof: AutomationSafetyProof;
  };
  existingTask?: {
    taskId: string;
    projectId: string;
    nodeId: string;
    taskRevision: number;
    workspaceRoot: string;
    workspaceIdentity: AutomationWorkspaceIdentity;
    contextRevisionId?: string;
    staticReferences: TaskReferenceRecord[];
    mutableReferences: AutomationReferenceInput[];
    extensions?: ExtensionSelection;
    /** Admission-time proof for the exact continuation node and frozen task tools. */
    safetyProof: AutomationSafetyProof;
  };
}

export interface AutomationDefinition {
  name: string;
  schedule: AutomationSchedule;
  target: AutomationTarget;
  misfirePolicy: AutomationMisfirePolicy;
  concurrencyPolicy: AutomationConcurrencyPolicy;
  unattendedPolicy: AutomationUnattendedPolicy;
  notifications: AutomationNotificationPolicy;
}

export interface AutomationRecord {
  protocol: "spaghedag.automation";
  version: 1;
  /** Latest automation-event cursor that changed this resource. */
  cursor: number;
  automationId: string;
  revision: number;
  definitionRevision: number;
  status: AutomationStatus;
  definition: AutomationDefinition;
  frozen: AutomationFrozenDigests;
  safetyProof?: AutomationSafetyProof;
  nextFireAt?: number;
  /** Definition revision that owns the persisted next-fire slot. */
  nextFireDefinitionRevision?: number;
  pausedAt?: number;
  pauseReason?: "operator" | "system_attention";
  createdByCommandId: string;
  createdAt: number;
  updatedAt: number;
  capabilities: {
    executionHost: "local_host";
    requiresServerRunning: true;
    providerNativeSchedule: false;
    unattendedWrite: "unsupported";
    externalNotifications: false;
    approvalPolicy: "deny_only";
    sharedWritableWorkspace: false;
    successSemantics: "execution_completed_unverified";
  };
}

export interface AutomationRevisionRecord {
  automationId: string;
  definitionRevision: number;
  definition: AutomationDefinition;
  snapshot: AutomationFrozenLaunchSnapshot;
  createdByCommandId: string;
  createdAt: number;
}

export interface AutomationRevisionView {
  protocol: "spaghedag.automation-revision";
  version: 1;
  automationId: string;
  definitionRevision: number;
  definition: AutomationDefinition;
  frozen: AutomationFrozenDigests;
  safetyProof?: AutomationSafetyProof;
  capturedAt: number;
  componentCounts: {
    staticReferences: number;
    mutableReferences: number;
    extensions: number;
    mcpServers: number;
    plugins: number;
  };
  createdByCommandId: string;
  createdAt: number;
}

export interface AutomationOccurrenceRecord {
  protocol: "spaghedag.automation-occurrence";
  version: 1;
  /** Monotonic global history cursor used for bounded pagination. */
  cursor: number;
  occurrenceId: string;
  automationId: string;
  definitionRevision: number;
  trigger: AutomationTrigger;
  targetKind: AutomationTargetInput["kind"];
  scheduledFor: number;
  /** Explicit UTC slot identity; equal to scheduledFor in V1. */
  scheduledUtc: number;
  status: AutomationOccurrenceStatus;
  dispatchState: AutomationOccurrenceDispatchState;
  templateDigest: string;
  selectorDigest: string;
  taskSnapshotDigest?: string;
  taskId?: string;
  taskCommandId?: string;
  queueItemId?: string;
  turnId?: string;
  reason?: string;
  recoveryState?: "none" | "unavailable" | "recoverable" | "needs_operator";
  coalescedCount?: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  schedulerOwnerId?: string;
  schedulerGeneration?: number;
  createdAt: number;
  capturedAt?: number;
  dispatchedAt?: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  outcome?: {
    executionStatus: "completed" | "failed" | "interrupted" | "cancelled" | "skipped" | "needs_attention";
    verificationStatus: "not_configured" | "unverified" | "verified" | "failed" | "unknown";
  };
}

export interface AutomationTaskProvenance {
  automationId: string;
  definitionRevision: number;
  occurrenceId: string;
  trigger: AutomationTrigger;
  scheduledFor: number;
  scheduledUtc: number;
  capturedAt: number;
  dispatchedAt?: number;
  targetKind: AutomationTargetInput["kind"];
  templateDigest: string;
  selectorDigest: string;
  taskSnapshotDigest: string;
}

export type AutomationCommandIntent =
  | { type: "automation.create"; definition: AutomationDefinitionInput }
  | { type: "automation.update"; definition: AutomationDefinitionInput }
  | { type: "automation.pause" }
  | { type: "automation.resume" }
  | { type: "automation.delete" }
  | { type: "automation.trigger" }
  | { type: "occurrence.cancel"; occurrenceId: string };

export type AutomationCommandAppliedResult =
  | {
      type: "automation.created" | "automation.updated";
      automationId: string;
      definitionRevision: number;
      templateDigest: string;
    }
  | {
      type: "automation.state_changed";
      automationId: string;
      status: AutomationStatus;
    }
  | {
      type: "automation.triggered";
      automationId: string;
      occurrenceId: string;
      status: AutomationOccurrenceStatus;
    }
  | {
      type: "occurrence.cancelled";
      automationId: string;
      occurrenceId: string;
      status: AutomationOccurrenceStatus;
      noOp: boolean;
      interruptPending: boolean;
    };

export interface AutomationCommandEnvelope {
  protocol: "spaghedag.automation-commands";
  version: 1;
  commandId: string;
  automationId: string;
  expectedRevision: number;
  actor: string;
  intent: AutomationCommandIntent;
}

export interface AutomationCommandRecord extends AutomationCommandEnvelope {
  status: "pending" | "applied" | "rejected";
  revisionBefore?: number;
  revisionAfter?: number;
  httpStatus?: number;
  result?: AutomationCommandAppliedResult;
  error?: TaskCommandError;
  createdAt: number;
  completedAt?: number;
}

export interface AutomationCommandResult {
  protocol: "spaghedag.automation-command-results";
  version: 1;
  commandId: string;
  automationId: string;
  intentType: AutomationCommandIntent["type"];
  status: AutomationCommandRecord["status"];
  replayed: boolean;
  revisionBefore?: number;
  revisionAfter?: number;
  result?: AutomationCommandAppliedResult;
  error?: TaskCommandError;
}

export type AutomationEventPayload =
  | {
      type: "automation-state";
      action: "created" | "updated" | "paused" | "resumed" | "completed" | "deleted" | "system-paused";
      status: AutomationStatus;
      definitionRevision: number;
      nextFireAt?: number;
      reason?: string;
      commandId?: string;
      ts: number;
    }
  | {
      type: "occurrence-state";
      occurrenceId: string;
      definitionRevision: number;
      trigger: AutomationTrigger;
      scheduledFor: number;
      status: AutomationOccurrenceStatus;
      taskId?: string;
      queueItemId?: string;
      turnId?: string;
      reason?: string;
      ts: number;
    }
  | {
      type: "automation-misfire";
      policy: AutomationMisfirePolicy["mode"];
      missedFrom: number;
      missedThrough: number;
      missedCount: number;
      materializedCount: number;
      ts: number;
    };

export interface AutomationEventEnvelope {
  protocol: "spaghedag.automation-events";
  version: 1;
  cursor: number;
  seq: number;
  eventId: string;
  automationId: string;
  occurrenceId?: string;
  timestamp: string;
  type: AutomationEventPayload["type"];
  payload: AutomationEventPayload;
  notification: boolean;
  schema: `spaghedag.automation-events/${AutomationEventPayload["type"]}@1`;
}

export interface AutomationNotificationReadCommand {
  protocol: "spaghedag.automation-notification-commands";
  version: 1;
  commandId: string;
  actor: string;
  throughCursor: number;
}

export interface AutomationNotificationReadResult {
  protocol: "spaghedag.automation-notification-results";
  version: 1;
  commandId: string;
  actor: string;
  previousCursor: number;
  throughCursor: number;
  replayed: boolean;
}

export interface AutomationListView {
  protocol: "spaghedag.automations";
  version: 1;
  items: AutomationRecord[];
  nextCursor?: number;
  previousCursor?: number;
  limits: {
    maxAutomations: number;
    maxPendingOccurrences: number;
    maxCatchUpOccurrences: number;
    maxManagedWorktrees: number;
    occurrenceHistoryRetention: "durable_unbounded_v1";
    eventHistoryRetention: "durable_unbounded_v1";
  };
}

export interface AutomationOccurrenceListView {
  protocol: "spaghedag.automation-occurrences";
  version: 1;
  automationId: string;
  items: AutomationOccurrenceRecord[];
  nextCursor?: number;
  previousCursor?: number;
}

export interface AutomationSchedulePreviewItem {
  scheduledFor: number;
  localDateTime: string;
  timezone: string;
  utcOffsetMinutes: number;
}

export interface AutomationSchedulePreviewView {
  protocol: "spaghedag.automation-schedule-preview";
  version: 1;
  schedule: AutomationSchedule;
  after: number;
  occurrences: AutomationSchedulePreviewItem[];
}

export interface AutomationSchedulePreviewRequest {
  schedule: AutomationScheduleInput;
  after?: number;
  count?: number;
}

export const AUTOMATION_LIMITS = Object.freeze({
  maxAutomations: 1_000,
  maxNameChars: 200,
  maxActorChars: 200,
  maxPromptChars: 100_000,
  maxReferences: 20,
  maxCronChars: 120,
  maxTimezoneChars: 128,
  maxNotifications: 4,
  maxActive: 4,
  maxPending: 100,
  maxCatchUpOccurrences: 10,
  maxPreviewOccurrences: 20,
  maxManagedWorktrees: 128,
  minMisfireGraceMs: 60_000,
  maxMisfireGraceMs: 604_800_000,
} as const);

export interface AutomationNotificationListView {
  protocol: "spaghedag.automation-notifications";
  version: 1;
  actor: string;
  readThroughCursor: number;
  items: AutomationEventEnvelope[];
  nextCursor?: number;
  previousCursor?: number;
}

export interface TaskReferenceAssociation {
  /** Stable operator-turn association (command UUID for command-v1 turns). */
  associationId: string;
  kind: "task_start" | "turn_continue" | "prompt_enqueue";
  commandId?: string;
  nodeId?: string;
}

export type TaskReferenceProvenance =
  | { type: "project_file"; scope: "project" | "task_workspace"; projectId?: string; path: string }
  | { type: "project_folder"; scope: "project" | "task_workspace"; projectId?: string; path: string }
  | { type: "upload"; uploadId: string; name: string }
  | {
      type: "git_diff";
      scope: "project" | "task_workspace";
      projectId?: string;
      mode: "working" | "staged" | "both";
      paths: string[];
    }
  | {
      type: "task_event";
      taskId: string;
      requestedEventSeq?: number;
      fromSeq: number;
      toSeq: number;
    };

export interface TaskReferenceSnapshotInfo {
  sha256: string;
  size: number;
  mimeType?: string;
  binary: boolean;
  truncated: boolean;
  storage: "inline_text" | "managed_blob" | "manifest" | "metadata_only";
  capturedAt: number;
  itemCount?: number;
  includedTextBytes?: number;
  estimatedInputTokens?: number;
}

export interface TaskReferenceDeliveryPolicy {
  textFallback: "embedded_text" | "manifest" | "metadata_only";
  acpEligible: "embedded_context" | "image" | "audio" | "resource_link";
}

/**
 * Durable resolved reference. `content` is server-internal and is never
 * returned by generic task/reference APIs or copied into command envelopes.
 */
export interface TaskReferenceRecord {
  id: string;
  type: TaskReferenceType;
  label?: string;
  taskId: string;
  association: TaskReferenceAssociation;
  provenance: TaskReferenceProvenance;
  snapshot: TaskReferenceSnapshotInfo;
  deliveryPolicy: TaskReferenceDeliveryPolicy;
  content?:
    | { kind: "text"; text: string }
    | { kind: "managed_blob"; sha256: string };
}

export type TaskReferenceView = Omit<TaskReferenceRecord, "content">;

export interface UploadRecord {
  uploadId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: number;
}

export interface GitStateIdentity {
  headOid: string;
  indexTree: string;
  workspaceHash: string;
}

export interface GitStatusFile {
  path: string;
  originalPath?: string;
  status: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  untracked: boolean;
}

export interface TaskGitStatus extends GitStateIdentity {
  protocol: "spaghedag.git-status";
  version: 1;
  taskId: string;
  projectId: string;
  branch?: string;
  files: GitStatusFile[];
}

export interface FileSnapshotLayer {
  exists: boolean;
  mode?: string;
  size?: number;
  sha256?: string;
  gitOid?: string;
}

export interface FileCheckpointManifestEntry {
  path: string;
  status: string;
  index: FileSnapshotLayer;
  worktree: FileSnapshotLayer;
}

export interface FileCheckpointRecord {
  protocol: "spaghedag.file-checkpoint";
  version: 1;
  checkpointId: string;
  taskId: string;
  projectId: string;
  label?: string;
  automatic: boolean;
  coverage: "project_delta" | "selected_paths";
  association: {
    taskRevision: number;
    eventSeq: number;
    turnId?: string;
  };
  source: GitStateIdentity;
  counts: {
    paths: number;
    staged: number;
    working: number;
    untracked: number;
    bytes: number;
  };
  paths: string[];
  restorable: boolean;
  reason?: string;
  createdByCommandId: string;
  createdAt: number;
}

export interface FileCheckpointPayload {
  manifest: FileCheckpointManifestEntry[];
  /** Display/audit projections only; restore uses the layered manifest blobs. */
  stagedPatch: string;
  workingPatch: string;
  patchTruncated: boolean;
}

export interface FileCheckpointBundle {
  checkpoint: FileCheckpointRecord;
  payload: FileCheckpointPayload;
  blobs: Array<{ sha256: string; bytes: Buffer }>;
}

export interface MutationPreviewRecord {
  protocol: "spaghedag.mutation-preview";
  version: 1;
  previewToken: string;
  action: "git.discard" | "checkpoint.restore-files";
  taskId: string;
  projectId: string;
  taskRevision: number;
  createdAt: number;
  expiresAt: number;
  workspaceHash: string;
  confirmationText: string;
  selection: {
    mode: "explicit" | "full_coverage";
    requestedPaths: string[];
  };
  /** Exactly the affected paths; no-op requested paths are excluded. */
  paths: string[];
  effects: Array<{
    path: string;
    operation: "modify" | "delete" | "create";
    tracked: boolean;
  }>;
  patch: string;
  truncated: false;
  checkpointId?: string;
  scope?: "working" | "all";
  selectionHash: string;
  consumedByCommandId?: string;
}

/**
 * Durable v1 representation of a legacy run event. The payload deliberately
 * keeps the complete raw event (including its `type`) so old and new clients
 * can project the same append-only transcript without lossy translation.
 */
export interface TaskEventEnvelope {
  protocol: "spaghedag.task-events";
  version: 1;
  eventId: string;
  taskId: string;
  turnId: string;
  seq: number;
  parentEventId: string | null;
  timestamp: string;
  type: WsEvent["type"];
  payload: TaskEventPayload;
  schema: `spaghedag.task-events/${WsEvent["type"]}@1`;
}

export type TaskCommandIntent =
  | {
      type: "task.start";
      prompt: string;
      graphId?: string;
      graph?: Graph;
      cwd?: string;
      projectId?: string;
      permissionMode?: TaskPermissionMode;
      postureId?: string;
      references?: TaskReferenceInput[];
      extensions?: ExtensionSelection;
      mcp?: McpSelection;
      plugins?: PluginSelection;
      agentProfiles?: AgentProfileSelection;
    }
  | { type: "task.rename"; title: string }
  | { type: "task.pin"; pinned: boolean }
  | { type: "task.archive" }
  | { type: "task.restore" }
  | { type: "task.stop" }
  | { type: "task.recover" }
  | {
      type: "goal.set";
      goalId: string;
      objective: string;
      budget: TaskGoalBudget;
      verification: { required: boolean; criteria: string[] };
    }
  | {
      type: "goal.update";
      goalId: string;
      state?: TaskGoalState;
      reason?: string;
      budget?: { mode: "replace"; limits: TaskGoalBudget };
      evidence?: {
        evidenceId: string;
        kind: GoalEvidence["kind"];
        summary: string;
        outcome: GoalEvidence["outcome"];
        eventSeq?: number;
        artifactId?: string;
      };
      verification?: {
        status: TaskGoalVerificationStatus;
        summary?: string;
        evidenceIds: string[];
      };
    }
  | {
      type: "task.fork";
      childTaskId: string;
      baseTurnId: string;
      expectedHeadSeq: number;
      goalInheritance: TaskForkGoalInheritance;
      isolation?: TaskForkIsolation;
    }
  | {
      type: "context.compact";
      contextRevisionId: string;
      baseContextRevisionId: string;
      expectedHeadSeq: number;
      summary: string;
      reason?: string;
      summarySourceEventSeq?: number;
    }
  | {
      type: "prompt.enqueue";
      nodeId: string;
      prompt: string;
      references?: TaskReferenceInput[];
      extensions?: ExtensionSelection;
    }
  | { type: "prompt.cancel"; queueItemId: string }
  | { type: "queue.pause" }
  | { type: "queue.resume" }
  | { type: "turn.interrupt"; turnId: string }
  | { type: "turn.steer"; turnId: string; nodeId: string; prompt: string }
  | {
      type: "turn.continue";
      nodeId: string;
      prompt: string;
      references?: TaskReferenceInput[];
      extensions?: ExtensionSelection;
    }
  | { type: "approval.resolve"; requestId: string; optionId: string }
  | { type: "approval.cancel"; requestId: string }
  | { type: "git.stage"; paths: string[]; expectedWorkspaceHash: string }
  | { type: "git.unstage"; paths: string[]; expectedWorkspaceHash: string }
  | {
      type: "git.discard";
      paths: string[];
      scope: "working" | "all";
      previewToken: string;
      confirmation: string;
    }
  | { type: "git.commit"; message: string; expectedIndexTree: string }
  | { type: "checkpoint.create"; label?: string }
  | {
      type: "checkpoint.restore-files";
      checkpointId: string;
      previewToken: string;
      confirmation: string;
    };

export interface TaskCommandEnvelope {
  protocol: "spaghedag.task-commands";
  version: 1;
  commandId: string;
  taskId: string;
  expectedRevision: number;
  actor: string;
  intent: TaskCommandIntent;
}

export interface TaskCommandError {
  code: string;
  message: string;
}

export interface TaskCommandRecord extends TaskCommandEnvelope {
  intentType: TaskCommandIntent["type"];
  status: "pending" | "applied" | "rejected";
  revisionBefore?: number;
  revisionAfter?: number;
  httpStatus?: number;
  result?: unknown;
  error?: TaskCommandError;
  createdAt: number;
  completedAt?: number;
}

export interface TaskCommandResult {
  protocol: "spaghedag.task-command-results";
  version: 1;
  commandId: string;
  taskId: string;
  intentType: TaskCommandIntent["type"];
  status: TaskCommandRecord["status"];
  replayed: boolean;
  revisionBefore?: number;
  revisionAfter?: number;
  result?: unknown;
  error?: TaskCommandError;
}

/** Terminal delivery axis; never inferred without a synthesis assessment. */
export type RunOutcome = "delivered" | "advisory" | "needs_operator";

export interface RunDeliverableEvidence {
  mutatingToolCalls: number;
  /** Terminal commands can write files invisibly to tool-kind counting. */
  terminalCommands?: number;
  totalToolCalls: number;
}

export interface RunRecord {
  id: string;
  graphId: string;
  graph: Graph;
  prompt: string;
  title?: string;
  projectId?: string;
  cwd?: string;
  /**
   * Stable, path-shaped identity used by project-scoped learning. New tasks
   * freeze their original canonical cwd here; isolated worktrees keep their
   * own physical `cwd` while inheriting this key.
   */
  learningProjectKey?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Optimistic concurrency cursor for durable task command mutations. */
  revision?: number;
  /** Creation provenance used to reconcile a crash-left pending task.start command. */
  createdByCommandId?: string;
  /** Metadata-only IDs whose immutable snapshots are held in durable storage. */
  referenceIds?: string[];
  /** Provider-neutral instruction stack frozen at task admission. */
  instructions?: InstructionResolution;
  /** Provider-neutral Skill/saved-command catalog frozen at task admission. */
  extensions?: ExtensionCatalog;
  /** Durable argument/render evidence; rendered bytes live in content-addressed storage. */
  extensionInvocations?: ExtensionInvocationRecord[];
  /** Invocation IDs that apply to the currently executing operator turn. */
  activeExtensionInvocationIds?: string[];
  /** Durable per-turn catalog-advertisement and host implicit-selection policy. */
  activeExtensionImplicit?: "allow" | "deny";
  /** Graph-node-mounted invocation IDs, resolved only against the frozen catalog. */
  graphExtensionInvocationIds?: Record<string, string[]>;
  /** Provider-neutral MCP registry and selected set frozen at task admission. */
  mcp?: McpCatalog;
  /** Immutable selected plugin revisions and component materialization evidence. */
  plugins?: FrozenTaskPluginCatalog;
  /** Exact graph-referenced reusable profiles and compiled node bindings. */
  agentProfiles?: FrozenTaskAgentProfileCatalog;
  /** Must equal agentProfiles.digest when a frozen profile snapshot is present. */
  agentProfileDigest?: string;
  /** Immutable host-owned schedule occurrence provenance. */
  automation?: AutomationTaskProvenance;
  /** Composer-requested harness permission mode; the frozen graph holds the applied policy. */
  permissionMode?: TaskPermissionMode;
  /** Composer-selected flow posture; the frozen graph holds the concrete patched values. */
  postureId?: string;
  status: "running" | "ok" | "error" | "stopped" | "interrupted";
  /** Content fingerprint of the workspace `.mcp.json` at admission; null = absent. */
  mcpBootstrapBaseline?: { sha256: string | null };
  /**
   * Terminal delivery axis, stamped only when a synthesis assessment exists.
   * Orthogonal to `status`: an "ok" run may still only have delivered advice.
   */
  outcome?: RunOutcome;
  /** Host-verified tool-call evidence backing the outcome stamp. */
  deliverableEvidence?: RunDeliverableEvidence;
  events: WsEvent[];
  finalOutput: string;
  totalUsage: Usage;
  startedAt: number;
  updatedAt?: number;
  endedAt?: number;
  error?: string;
}

export type TaskQueueMode = "running" | "paused";
export type TaskQueueAdmission = "eligible" | "paused" | "blocked";
export type PromptQueueStatus =
  | "queued"
  | "admitted"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled";
export type NonTerminalTaskTurnStatus =
  | "admitted"
  | "dispatching"
  | "running"
  | "waiting_approval"
  | "waiting_hook"
  | "cancelling";
export type TerminalTaskTurnStatus = "succeeded" | "failed" | "interrupted";
export type TaskTurnStatus = NonTerminalTaskTurnStatus | TerminalTaskTurnStatus;
export type TaskTurnDispatchState = "not_dispatched" | "in_flight" | "settled" | "uncertain";

export interface PromptQueueItemRecord {
  queueItemId: string;
  taskId: string;
  ordinal: number;
  nodeId: string;
  sessionKey: string;
  prompt: string;
  promptSha256: string;
  referenceIds: string[];
  extensionInvocationIds: string[];
  graphExtensionInvocationIds: Record<string, string[]>;
  extensionImplicit: "allow" | "deny";
  contextRevisionId?: string;
  goalId?: string;
  status: PromptQueueStatus;
  admittedTurnId?: string;
  createdByCommandId: string;
  createdAt: number;
  updatedAt: number;
}

export type PromptQueueItemView = Omit<PromptQueueItemRecord, "taskId" | "sessionKey" | "graphExtensionInvocationIds"> & {
  position?: number;
};

export interface TaskTurnRecord {
  turnId: string;
  taskId: string;
  ordinal: number;
  queueItemId?: string;
  nodeId: string;
  generation: number;
  status: TaskTurnStatus;
  dispatchState: TaskTurnDispatchState;
  promptSha256: string;
  provider?: ProviderId;
  model?: string;
  effort?: string;
  contextRevisionId?: string;
  goalId?: string;
  /** Present only while a required hook has an uncertain or fail-closed outcome. */
  hookActivationId?: string;
  startSeq?: number;
  endSeq?: number;
  startedAt?: number;
  endedAt?: number;
  reason?: string;
}

export type TaskTurnView = Omit<TaskTurnRecord, "taskId">;

export type TaskTurnSteerUnavailableReason =
  | "steer_in_flight"
  | "capability_not_advertised"
  | "adapter_not_fail_closed";

/**
 * A point-in-time projection of one exact live provider dispatch. Targets are
 * never resumable handles: callers must submit the exact task/turn/node and
 * the server revalidates the complete private dispatch identity before send.
 */
export interface TaskTurnSteerTarget {
  turnId: string;
  nodeId: string;
  backend: ProviderId;
  sessionId: string;
  dispatchId: string;
  generation: number;
  mode: "immediate" | "unsupported";
  availability: "ready" | "busy" | "unsupported";
  reason?: TaskTurnSteerUnavailableReason;
}

export interface TaskTurnSteerResult extends TaskTurnSteerEffectivePromptEvidence {
  turnId: string;
  nodeId: string;
  sessionId: string;
  effectId: string;
  promptSha256: string;
  promptBytes: number;
  outcome: "injected";
  /** Adapter acceptance is delivery evidence, not evidence the model consumed the text. */
  delivery: "adapter_accepted";
}

export interface TaskControlView {
  protocol: "spaghedag.task-control";
  version: 1;
  taskId: string;
  taskRevision: number;
  queue: {
    mode: TaskQueueMode;
    admission: TaskQueueAdmission;
    reason?: string;
    queued: number;
    items: PromptQueueItemView[];
  };
  activeTurn?: TaskTurnView;
  hookBlock?: {
    activationId: string;
    event: PluginLifecycleEvent;
    reason: string;
    resolution: "task_stop_only";
  };
  /** Exact, bounded live ACP dispatches; absent provider work cannot be steered. */
  steerTargets: TaskTurnSteerTarget[];
  capabilities: {
    queueItemEdit: false;
    steerMode: "immediate" | "safe_boundary" | "unsupported";
    interruptMode: "turn_native" | "session_cancel" | "unsupported";
    sessionResume: "native" | "replay" | "unsupported";
    goalMode: "host_bound";
    goalAutoDrive: "unsupported";
    forkModes: TaskForkIsolation[];
    sharedWritableFork: false;
    contextCompaction: "manual_fresh_replay" | "unsupported";
    combinedRewind: false;
    hookResolution: "task_stop_only";
  };
  updatedAt: number;
}

export type ProjectIsolation = "shared" | "git-worktree";

export interface ProjectRecord {
  id: string;
  name: string;
  /** Canonical, immutable real path used as the task security boundary. */
  root: string;
  trust: "trusted";
  trustedAt: number;
  defaultGraphId?: string;
  /** Project-owned authority for machine-authored flow evolution. */
  flowEvolution?: FlowEvolutionPolicy;
  flowStewardDueRuns?: number;
  flowStewardMaxAgeDays?: number;
  flowStewardCadenceHours?: number;
  /** "inherit" auto-registers ambient harness MCP servers as recorded commands. */
  mcpInheritance?: "off" | "inherit";
  isolation: ProjectIsolation;
  repositoryRoot?: string;
  branch?: string;
  color: string;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number;
}

export interface AppConfig {
  glm: { apiKey?: string };
  kimi: { apiKey?: string; baseUrl?: string };
  defaults: { timeoutSec: number };
}

export interface ProviderInfo {
  id: ProviderId;
  configured: boolean;
  models: string[];
  note?: string;
  reasoningLevels: string[];
  modelProfiles: ModelCapabilityProfile[];
}

export type ModelModality = "text" | "image" | "browser";
export type ModelStrength =
  | "routing"
  | "coding"
  | "text-coding"
  | "planning"
  | "review"
  | "long-horizon"
  | "vision"
  | "research";

export interface ModelCapabilityProfile {
  provider: ProviderId;
  id: string;
  label: string;
  reasoningLevels: string[];
  defaultEffort?: string;
  modalities: ModelModality[];
  strengths: ModelStrength[];
  scores: Record<ModelStrength | "speed", number>;
  agentic: boolean;
  note: string;
}

export type KnowledgeScope = "global" | "project";
export type KnowledgeKind =
  | "project-note"
  | "model-insight"
  | "comparison"
  | "decision"
  | "lesson"
  | "reflection";
export type KnowledgeStatus = "active" | "pinned" | "superseded" | "archived";

export type KnowledgeOutcome = "success" | "failure" | "neutral";

export interface WorkContext {
  /** Stable, coarse family used as a safe statistical backoff. */
  taskKind: string;
  /** More specific primary category, such as bug-fix or frontend-ui. */
  taskCategory: string;
  /** Additional applicable categories retained for similarity/backoff. */
  taskCategories: string[];
  /** Stable project-relative area such as web, server, or project-wide. */
  projectArea: string;
  /** Whether the area came from concrete tool/file evidence or inference. */
  projectAreaSource: "tool-evidence" | "task-text" | "fallback";
  stage?: string;
}

export interface KnowledgeAddendum {
  id: string;
  body: string;
  outcome: KnowledgeOutcome;
  confidence: number;
  context?: WorkContext;
  sourceRunId?: string;
  sourceNodeId?: string;
  createdAt: number;
}

export interface KnowledgeEvidence {
  occurrences: number;
  successes: number;
  failures: number;
  neutral: number;
  /** Beta(1,1)-smoothed estimate; omitted until an outcome is observed. */
  successRate?: number;
  lastOutcome?: KnowledgeOutcome;
  lastObservedAt: number;
  addenda: KnowledgeAddendum[];
}

/** An operator-visible durable note. Entries are editable so a human can
 * correct an inference instead of silently training the router on bad lore. */
export interface KnowledgeEntry {
  id: string;
  scope: KnowledgeScope;
  projectKey?: string;
  kind: KnowledgeKind;
  title: string;
  body: string;
  tags: string[];
  links: string[];
  confidence: number;
  status: KnowledgeStatus;
  /** Exact identity for generated records with a known semantic context. */
  consolidationKey?: string;
  context?: WorkContext;
  evidence?: KnowledgeEvidence;
  sourceRunId?: string;
  sourceNodeId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ModelObservation {
  id: string;
  runId: string;
  nodeId: string;
  agentProfileId?: string;
  agentProfileRevisionId?: string;
  agentProfileBindingDigest?: string;
  projectKey: string;
  provider: ProviderId;
  model: string;
  taskKind: string;
  taskCategory?: string;
  taskCategories?: string[];
  projectArea?: string;
  projectAreaSource?: WorkContext["projectAreaSource"];
  stage: string;
  effort?: string;
  effortReason?: string;
  selectionReason?: string;
  selectionScore?: number;
  alternatives?: Array<{ provider: ProviderId; model: string; effort?: string; score: number }>;
  evidenceKind?: "execution" | "comparison" | "operator";
  /**
   * Why this observation settled. Only `model-answered` is model competence
   * evidence; every other cause remains useful capacity/reliability audit
   * evidence without being blamed on the model.
   */
  outcomeCause?: ModelOutcomeCause;
  status: NodeEndStatus;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  /** Only populated by an explicit judge or operator correction. */
  quality?: number;
  comparisonId?: string;
  note?: string;
  /** MCP servers the lane actually carried, from the frozen task catalog. */
  mcpServerIds?: string[];
  /** Terminal delivery outcome of the owning run, stamped at run finalization. */
  runOutcome?: RunOutcome;
  /** Operator corrections applied after the fact; never silent. */
  annotations?: Array<{ outcome: RunOutcome; reason: string; at: number }>;
  createdAt: number;
}

export type ModelOutcomeCause =
  | "model-answered"
  | "capacity"
  | "transport"
  | "harness-config"
  | "operator"
  | "timeout"
  | "tool"
  | "not-dispatched"
  | "advisory-run-outcome"
  | "unknown";

export interface ModelCompetence {
  provider: ProviderId;
  model: string;
  taskKind: string;
  taskCategory: string;
  projectArea: string;
  stage: string;
  effort: string;
  samples: number;
  exactSamples: number;
  successes: number;
  failures: number;
  projectSamples: number;
  crossProjectSamples: number;
  effectiveSamples: number;
  judgedSamples: number;
  comparisons: number;
  successRate: number;
  successLow: number;
  successHigh: number;
  quality: number;
  confidence: number;
  adjustment: number;
  averageDurationMs: number;
  averageTokens: number;
  lastSeenAt?: number;
}

export interface KnowledgeOverview {
  projectKey?: string;
  entries: KnowledgeEntry[];
  competencies: ModelCompetence[];
  recentObservations: ModelObservation[];
  projects: Array<{ key: string; entries: number; observations: number; updatedAt: number }>;
  totals: { entries: number; observations: number; comparisons: number; models: number };
}

// What the engine hands to a provider adapter.
export interface RunRequest {
  provider: ProviderId;
  model: string;
  prompt: string;
  role?: string;
  effort?: string;
  cwd?: string;
  signal: AbortSignal;
  onText: (delta: string) => void;
}

export interface RunResult {
  status: NodeEndStatus;
  text: string;
  usage: Usage;
  /** True only when the provider response explicitly carried this counter. */
  usageKnown?: { inputTokens: boolean; outputTokens: boolean };
  /** Provider/adapter settlement provenance for competence-safe learning. */
  outcomeCause?: ModelOutcomeCause;
  error?: string;
}
