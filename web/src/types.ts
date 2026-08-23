// Domain types — mirror CONTRACT.md (and server/src/types.ts, kept in sync manually).

export type ProviderId = "claude" | "codex" | "kimi" | "kimi-api" | "glm";

export type InstructionTarget = "all" | ProviderId;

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

export type RunInstructionResolution = {
  taskId: string;
  frozen: boolean;
} & InstructionResolution;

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
  | "arguments-only"
  | "zcode-one"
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
  limits: {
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
  };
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
  contextDelivery: "current_prompt" | "next_prompt" | "continuation_prompt" | "evidence_only" | "none";
  reason: string;
}

export type HookJsonValue = null | boolean | number | string | HookJsonValue[] | { [key: string]: HookJsonValue };

export type PluginHookOutput =
  | { action: "abstain" }
  | { action: "add_context"; context: string }
  | { action: "deny"; reason: string }
  | { action: "allow" }
  | { action: "replace_input"; input: HookJsonValue }
  | { action: "continue"; prompt: string };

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

export interface AgentProfileDefinitionInput {
  name: string;
  description: string;
  instructions: string;
  modelPolicy: AgentProfileModelPolicy;
  requiredExtensionIds: string[];
  requiredMcpServerIds: string[];
}

export type AgentProfileSource =
  | { type: "native"; scope: AgentProfileScope; projectId?: string }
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
  revisions: Array<{ revisionId: string; bundleSha256: string; format: PluginFormat; createdAt: number; current: boolean }>;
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
      interpreter?: { label: string; executableSha256: string };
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
  execution: "trusted_portable_v1";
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
  sourcePluginDigest: string;
  hookPlanDigest: string;
  reducerVersion: "spaghedag.hook-reducer/1";
  entries: TaskHookPlanEntry[];
  coverage: HookCoverageEvidence[];
  limits: TaskHookLimits;
  capabilities: TaskHookCapabilities;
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
  capabilities: Omit<TaskHookCapabilities, "execution"> & { execution: "unsupported" };
  reason: "legacy_snapshot_unavailable";
}

export type HookActivationStatus = "prepared" | "running" | "settled" | "needs_operator";
export type HookRunStatus = "prepared" | "dispatched" | "succeeded" | "failed" | "timed_out" | "uncertain" | "skipped_untrusted";
export type HookDecisionOutcome = "observed" | "allowed" | "denied" | "modified" | "continued" | "conflict" | "needs_operator";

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
  activationCounts: { total: number; prepared: number; running: number; settled: number; needsOperator: number };
  latestSeq: number;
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
  sourcePluginDigest: string;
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
  | { type: "plugin.put"; pluginId: string; inspectionId: string; expectedBundleSha256: string; enabled: boolean }
  | { type: "plugin.set-enabled"; pluginId: string; enabled: boolean }
  | { type: "plugin.set-hook-trust"; pluginId: string; revisionId: string; trusted: boolean; hooks: Array<{ hookId: string; hookDefinitionDigest: string }> }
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
  result?: { entry?: PluginCatalogEntry; deletedPluginId?: string; trustedHookIds?: string[] };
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
  | { type: "agent-profile.create"; scope: AgentProfileScope; projectId?: string; enabled: boolean; definition: AgentProfileDefinitionInput }
  | { type: "agent-profile.update"; profileId: string; expectedProfileRevisionId: string; definition: AgentProfileDefinitionInput }
  | { type: "agent-profile.set-enabled"; profileId: string; expectedProfileRevisionId: string; enabled: boolean }
  | { type: "agent-profile.delete"; profileId: string; expectedProfileRevisionId: string };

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
  result?: { entry?: AgentProfileCatalogEntry; deletedProfileId?: string };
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
export type McpReadinessState = "ready" | "missing_credentials" | "invalid" | "unsupported_transport";

export interface McpEnvironmentReference {
  kind: "environment";
  variable: string;
}

export interface McpEnvironmentBinding {
  name: string;
  source: McpEnvironmentReference;
  required: boolean;
}

export interface McpHeaderBinding {
  name: string;
  source: McpEnvironmentReference;
  required: boolean;
}

export type McpTransportConfig =
  | { type: "stdio"; command: string; args: string[]; env: McpEnvironmentBinding[] }
  | { type: "http" | "sse"; url: string; headers: McpHeaderBinding[] };

export interface McpServerInput {
  serverId: string;
  name: string;
  scope: McpServerScope;
  projectId?: string;
  enabled: boolean;
  transport: McpTransportConfig;
  timeoutMs: number;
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

interface ExtensionDetailBase {
  protocol: "spaghedag.extensions";
  version: 1;
  view: "detail";
  entry: ExtensionCatalogEntry;
  entryText?: string;
  resources: Array<{
    manifest: ExtensionResourceManifest;
    text?: string;
    blockedReason?: string;
  }>;
}

export type ExtensionDetailResponse = ExtensionDetailBase & (
  | { frozen: true; taskId: string; sourceDivergence?: never }
  | { frozen: false; taskId?: never; sourceDivergence: "live"; diagnostics: ExtensionDiagnostic[] }
);

export interface ExtensionInvocationsResponse {
  protocol: "spaghedag.extensions";
  version: 1;
  view: "invocations";
  taskId: string;
  frozen: boolean;
  invocations: ExtensionInvocationRecord[];
}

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
  provider: string;
  model: string;
}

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
export interface OperatorDecision {
  id: string;
  title: string;
  detail: string;
  /** Only blocking decisions halt a flow; the rest are recorded assumptions. */
  blocking?: boolean;
}
export interface RoutingAssessmentValue {
  protocol: "spaghedag.assessment";
  version: 1;
  assessmentId: string;
  verdict: RoutingVerdict;
  score?: number;
  reason: string;
  evidence: RoutingEvidenceRef[];
  objective?: "artifact" | "informational";
  completion?: "delivered" | "advisory";
  operatorDecisions?: OperatorDecision[];
  workItems?: string[];
}
export interface RoutingModelFitCandidate {
  provider: ProviderId;
  model: string;
  effort?: string;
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
  candidates: RoutingModelFitCandidate[];
  preferred?: { provider: ProviderId; model: string; effort?: string };
  costBasis: "unavailable" | "time-token-proxy";
  warnings: string[];
}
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
export type RoutingFactOperator = "equals" | "not-equals" | "contains" | "greater-than" | "at-least" | "less-than" | "at-most" | "exists" | "is-known" | "is-unknown";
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
  provider?: string;
  model?: string;
  effort?: string;
  role?: string;
  timeoutSec?: number;
  agentProfile?: AgentProfileReference;
  runtime?: "legacy" | "acp";
  permissionPolicy?: PermissionPolicy;
  sessionMode?: string;
  browserMode?: "off" | "headless" | "headed";
  workspaceIsolation?: "shared" | "git-worktree";
  extensionIds?: string[];
  extensionArgs?: Record<string, string>;
  implicitExtensions?: "inherit" | "allow" | "deny";
  mcpServers?: { mode: "inherit" | "none" | "explicit"; serverIds: string[] };
  // classify node
  classes?: string[];
  classifierModel?: ModelRef;
  condition?: {
    signal: "complexity" | "task-kind" | "requires-browser" | "requires-vision" | "parallel-beneficial" | "provider-available";
    operator?: "equals" | "contains" | "at-least";
    value?: string;
    provider?: ProviderId;
  };
  strategy?: "balanced" | "quality" | "throughput";
  maxParallel?: number;
  /** Required bounded Fanout settlement policy; never inferred at admission. */
  fanoutFailurePolicy?: "fail_fast" | "collect_all";
  maxWaves?: number;
  independentReview?: boolean;
  maxGoalContinuations?: number;
  literalType?: RoutingAtomicDataType;
  literalValue?: string | number | boolean | Record<string, unknown> | unknown[];
  typedList?: { itemType: RoutingValueDataType | "any"; items: RoutingDataItem[] };
  listUpdate?: {
    itemType: RoutingValueDataType | "any";
    operation: "append" | "prepend" | "append-all" | "remove-first" | "remove-all";
    match?: "deep-equal" | "text-case-insensitive";
  };
  listSelect?: { itemType: RoutingValueDataType | "any"; index?: number; missing?: "unknown" | "error" };
  listSlice?: { itemType: RoutingValueDataType | "any"; start?: number; count: number };
  envelope?: { itemType: RoutingValueDataType | "any"; entries: RoutingEnvelopeItem[] };
  envelopeGet?: { itemType: RoutingValueDataType | "any"; key?: string; missing?: "unknown" | "error" };
  factGate?: {
    operator: RoutingFactOperator;
    expected?: string | number | boolean | Record<string, unknown> | unknown[];
    missing: "unknown" | "error";
    reason?: string;
  };
  loopState?: {
    valueType: RoutingValueDataType;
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
  loopPlanGate?: { conditionId: string };
  loop?: {
    maxIterations: number;
    maxElapsedMs?: number;
    entries: Array<{ id: string; label: string }>;
    exits: Array<{ id: string; label: string; kind: "complete" | "return" | "needs-operator" | "unsupported" | "exhausted" | "error" }>;
    exhaustedExitId: string;
    errorExitId?: string;
  };
  comparison?: {
    operator: "equals" | "not-equals" | "contains" | "greater-than" | "at-least" | "less-than" | "at-most";
  };
  logic?: { operator: "and" | "or" | "xor" | "not" };
  providerState?: { provider: ProviderId };
  cases?: string[];
  memoryRecall?: { scope?: "project" | "global" | "both"; query?: string; taskKind?: string };
  modelFit?: {
    scope?: "project" | "global" | "both";
    stage?: "route" | "plan" | "propose" | "judge" | "execute" | "verify";
    taskKind?: string;
    taskCategory?: string;
    projectArea?: string;
    allowedProviders?: ProviderId[];
    allowedModels?: string[];
    mcpServerId?: string;
  };
  modelMap?: {
    stage: "plan" | "propose" | "judge" | "verify" | "execute";
    maxCandidates: number;
    maxParallel: number;
    failurePolicy: "allow-partial" | "require-all";
  };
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
  modelExperiment?: { mode?: "auto" | "always" | "never"; stage?: "plan" | "execute" | "verify"; maxCandidates?: number; minValue?: number; cooldownHours?: number };
  memoryWrite?: { scope?: KnowledgeScope; kind?: KnowledgeKind; title?: string; tags?: string[]; confidence?: number };
  reflection?: { cadence?: "when-due" | "always"; everyObservations?: number; provider?: ProviderId; model?: string; effort?: string; maxEntries?: number };
}

export interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  config: GraphNodeConfig;
  position: { x: number; y: number };
  parentLoopId?: string;
  size?: { width: number; height: number };
}

export type EdgeKind = "success" | "limit" | "fail";
export type EdgeChannel = "control" | "data";
export type RoutingDataType = "control" | "any" | RoutingValueDataType;

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
  sourceHandle?: string;
  targetHandle?: string;
  channel?: EdgeChannel;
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

export interface WorkflowPreset {
  intent: WorkflowIntent;
  summary: string;
  recommendedFor: string;
  cost: "minimal" | "low" | "moderate" | "high" | "adaptive";
  latency: "fast" | "moderate" | "deliberate" | "adaptive";
  learning: "off" | "passive" | "selective" | "intensive";
  /** Stable task-category tags used by evidence-thin flow recommendation. */
  categories?: string[];
  stages: string[];
  /** Presentation-only focus groups parallel to stages; graph nodes remain executable truth. */
  stageNodeIds?: string[][];
}

export type PermissionPolicy = "ask" | "allow" | "deny" | "auto";
export type TaskPermissionMode = "plan" | "ask" | "auto" | "full";
export const TASK_PERMISSION_MODE_POLICY: Record<TaskPermissionMode, PermissionPolicy> = {
  plan: "deny",
  ask: "ask",
  auto: "auto",
  full: "allow",
};

export interface GraphPosture {
  id: string;
  label: string;
  description?: string;
  patches: Array<{ nodeId: string; config: Record<string, unknown> }>;
}

export interface Graph {
  id: string;
  name: string;
  /** Absent means globally available; otherwise this flow belongs to one project. */
  projectId?: string;
  evolutionStatus?: "draft" | "active";
  evolutionExempt?: boolean;
  sourceGraphId?: string;
  languageVersion?: 1 | 2;
  limits?: { maxControlSteps: number; maxLoopDepth: number };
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
  graph: Graph;
  createdAt: number;
  subsequent?: { runs: number; deliveredRate: number; beforeRuns: number; beforeDeliveredRate?: number };
}

export interface FlowProposal {
  proposalId: string;
  graphId: string;
  scope: "global" | "project";
  projectId?: string;
  taskId: string;
  authoredBy: "steward" | "designer";
  kind: "knob" | "structural" | "designer";
  verdict: "healthy" | "tune" | "repair" | "redesign" | "design";
  status: "pending" | "applied" | "dismissed" | "rejected";
  rationale: string;
  evidenceCited: string[];
  evidenceDigest: string;
  baseGraphSha256?: string;
  targetGraphSha256?: string | null;
  knobPatches?: Array<{ nodeId: string; config: Record<string, unknown> }>;
  structuralGraph?: Graph;
  diagnostics?: string[];
  appliedRevisionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface FlowDueAssessment {
  runsSince: number;
  deliveredRate: number;
  advisoryRate: number;
  needsOperatorRate: number;
  observationsSince: number;
  journalEntriesSince: number;
  lastRevisedAt: number;
  evidenceChangedAt: number;
  due: boolean;
  reasons: string[];
  deliveredRateBefore: number;
  deliveredRateDrop: number;
}

export interface RankedFlowFit {
  graphId: string;
  name: string;
  scope: "project" | "global" | "builtin";
  projectId?: string;
  score: number;
  confidence: number;
  interval: { low: number; high: number };
  samples: number;
  delivered: number;
  advisory: number;
  needsOperator: number;
  evidence: string;
  metadataMatch: boolean;
}

export interface FlowFitResult {
  profile: {
    kind: string;
    categories: string[];
    primaryCategory: string;
    complexity: number;
    needsBrowser: boolean;
    needsVision: boolean;
    longHorizon: boolean;
    parallelBeneficial: boolean;
    highRisk: boolean;
    signals: string[];
  };
  ranked: RankedFlowFit[];
  recommended?: RankedFlowFit;
  offerDesigner: boolean;
  floor: number;
  nearMisses: string[];
}

export interface FlowTuningReport {
  graphId: string;
  projectKey?: string;
  evidenceDigest: string;
  evidenceFloorRuns: number;
  metrics: FlowDueAssessment & { relevantRuns: number };
  proposals: Array<{
    id: string;
    rationale: string;
    evidence: string[];
    patch: { nodeId: string; config: Record<string, unknown> };
  }>;
}

export interface FlowEvolutionView {
  graph: Graph;
  policy: FlowEvolutionPolicy;
  due: FlowDueAssessment;
  tuning: FlowTuningReport;
  revisions: FlowRevision[];
  proposals: FlowProposal[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type NodeEndStatus = "ok" | "limit" | "error";
export type RunStatus = "ok" | "error";

export const TASK_EVENT_PROTOCOL = "spaghedag.task-events" as const;
export const TASK_EVENT_VERSION = 1 as const;

export interface TaskEventEnvelope<TPayload = unknown> {
  protocol: typeof TASK_EVENT_PROTOCOL;
  version: typeof TASK_EVENT_VERSION;
  eventId: string;
  taskId: string;
  turnId: string;
  seq: number;
  parentEventId: string | null;
  timestamp: string;
  type: string;
  payload: TPayload;
  schema: `${typeof TASK_EVENT_PROTOCOL}/${string}@${typeof TASK_EVENT_VERSION}`;
}

export const TASK_COMMAND_PROTOCOL = "spaghedag.task-commands" as const;
export const TASK_COMMAND_RESULT_PROTOCOL = "spaghedag.task-command-results" as const;
export const TASK_COMMAND_VERSION = 1 as const;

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

/**
 * Durable context handles carried by task.start and turn.continue.  The
 * descriptor deliberately contains no file bytes: project content is resolved
 * inside the task's trusted root and uploads are addressed by a server-issued
 * opaque ID.
 */
export type TaskReferenceInput =
  | {
      id: string;
      type: "project_file";
      label?: string;
      projectId?: string;
      path: string;
    }
  | {
      id: string;
      type: "project_folder";
      label?: string;
      projectId?: string;
      path: string;
    }
  | {
      id: string;
      type: "upload";
      label?: string;
      uploadId: string;
    }
  | {
      id: string;
      type: "git_diff";
      label?: string;
      projectId?: string;
      mode: "working" | "staged" | "both";
      paths?: string[];
    }
  | {
      id: string;
      type: "task_event";
      label?: string;
      taskId: string;
      eventSeq?: number;
    };

export type TaskReference = TaskReferenceInput;

export interface UploadReferenceMetadata {
  uploadId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: number;
}

export interface ResolvedTaskReference {
  id: string;
  type: TaskReferenceInput["type"];
  label?: string;
  taskId: string;
  association: {
    associationId: string;
    kind: "task_start" | "turn_continue";
    commandId?: string;
    nodeId?: string;
  };
  provenance:
    | { type: "project_file"; scope: "project" | "task_workspace"; projectId?: string; path: string }
    | { type: "project_folder"; scope: "project" | "task_workspace"; projectId?: string; path: string }
    | { type: "upload"; uploadId: string; name: string }
    | { type: "git_diff"; scope: "project" | "task_workspace"; projectId?: string; mode: "working" | "staged" | "both"; paths: string[] }
    | { type: "task_event"; taskId: string; requestedEventSeq?: number; fromSeq: number; toSeq: number };
  snapshot: {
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
  };
  deliveryPolicy: {
    textFallback: "embedded_text" | "manifest" | "metadata_only";
    acpEligible: "embedded_context" | "image" | "audio" | "resource_link";
  };
}

export type TaskCommandIntent =
  | {
      type: "task.start";
      prompt: string;
      graphId?: string;
      graph?: Graph;
      cwd?: string;
      projectId?: string;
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
  | { type: "turn.continue"; nodeId: string; prompt: string; references?: TaskReferenceInput[]; extensions?: ExtensionSelection }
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
  protocol: typeof TASK_COMMAND_PROTOCOL;
  version: typeof TASK_COMMAND_VERSION;
  commandId: string;
  taskId: string;
  expectedRevision: number;
  actor: string;
  intent: TaskCommandIntent;
}

export interface TaskCommandErrorDetail {
  code: string;
  message: string;
}

export interface TaskCommandResult {
  protocol: typeof TASK_COMMAND_RESULT_PROTOCOL;
  version: typeof TASK_COMMAND_VERSION;
  commandId: string;
  taskId: string;
  intentType: TaskCommandIntent["type"];
  status: "pending" | "applied" | "rejected";
  replayed: boolean;
  revisionBefore?: number;
  revisionAfter?: number;
  result?: unknown;
  error?: TaskCommandErrorDetail;
}

export interface TaskCommandLookup extends TaskCommandResult {
  actor: string;
  expectedRevision: number;
  intent: TaskCommandIntent;
  httpStatus?: number;
  createdAt: string;
  completedAt?: string;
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

export interface PromptQueueItemView {
  queueItemId: string;
  ordinal: number;
  position?: number;
  nodeId: string;
  prompt: string;
  promptSha256: string;
  referenceIds: string[];
  extensionInvocationIds: string[];
  extensionImplicit: "allow" | "deny";
  contextRevisionId?: string;
  goalId?: string;
  hookActivationId?: string;
  status: PromptQueueStatus;
  admittedTurnId?: string;
  createdByCommandId: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskTurnView {
  turnId: string;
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

export type TaskTurnSteerUnavailableReason =
  | "steer_in_flight"
  | "capability_not_advertised"
  | "adapter_not_fail_closed";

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

/** Present only when a settled prompt hook changed the adapter-bound bytes. */
export type TaskTurnSteerEffectivePromptEvidence = {
  hookActivationId?: string;
  effectivePromptSha256?: string;
  effectivePromptBytes?: number;
};

export interface TaskTurnSteerResult extends TaskTurnSteerEffectivePromptEvidence {
  turnId: string;
  nodeId: string;
  sessionId: string;
  effectId: string;
  promptSha256: string;
  promptBytes: number;
  outcome: "injected";
  delivery: "adapter_accepted";
}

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

export interface PromptEnqueueResult {
  queueItemId: string;
  ordinal: number;
  position: number;
  status: "queued";
  nodeId: string;
  promptSha256: string;
  referenceIds: string[];
  invocationIds: string[];
}

export interface PromptCancelResult {
  queueItemId: string;
  status: "cancelled";
}

export interface QueueAdmissionMutationResult {
  mode: TaskQueueMode;
  admission: { state: TaskQueueAdmission; reason?: string };
  queued: number;
  activeTurnId?: string;
}

export interface TurnInterruptResult {
  turnId: string;
  status: "cancelling";
  accepted: true;
}

// WebSocket server -> client events (CONTRACT.md §Events)
export type WsEvent =
  | {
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
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      provider?: ProviderId;
      model?: string;
      effort?: string;
      laneActivationId?: string;
      agentProfileId?: string;
      agentProfileRevisionId?: string;
      agentProfileBindingDigest?: string;
      ts: number;
    }
  | {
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
      runtime: "legacy" | "acp";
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
  | { type: "recovery"; runId: string; action: "interrupted"; message: string; ts: number }
  | {
      type: "reference-delivery";
      referenceId: string;
      referenceType: TaskReferenceInput["type"];
      label?: string;
      nodeId: string;
      provider: ProviderId;
      model: string;
      phase: "prepared";
      mode: "native_image" | "native_audio" | "embedded_context" | "resource_link" | "text_fallback" | "metadata_only";
      reason: string;
      truncated: boolean;
      ts: number;
    }
  | {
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
      adapterSupport: { stdio: boolean; http: boolean; sse: boolean };
      healthClaim: "configuration-only";
      resumed?: boolean;
      reason: string;
      ts: number;
    }
  | {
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
      skippedComponents: Array<{ componentId: string; kind: "hook" | "agent-profile"; reason: TaskPluginSkippedReason }>;
      capabilities: TaskPluginCapabilities;
      reason: string;
      ts: number;
    }
  | {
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
      type: "node-end";
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      status: NodeEndStatus;
      usage?: Usage;
      durationMs?: number;
      error?: string;
    }
  | {
      type: "failover";
      fromNodeId: string;
      toNodeId: string;
      reason: "limit" | "fail";
    }
  | { type: "classify"; nodeId: string; class: string; nextNodeId?: string }
  | { type: "condition"; nodeId: string; signal: string; value: string | number | boolean; result: boolean; branch: "true" | "false"; nextNodeId?: string }
  | { type: "routing-value"; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; port: string; dataType: RoutingDataType; value: unknown; ts: number }
  | { type: "route-decision"; nodeId: string; mode: "branch" | "switch"; value: unknown; branch: string; nextNodeId?: string; ts: number }
  | { type: "gate-evaluated"; nodeId: string; planId?: string; conditionId?: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; assessment: RoutingAssessmentValue; ts: number }
  | { type: "model-fit-bound"; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; snapshot: RoutingModelFitSnapshot; ts: number }
  | { type: "model-map-started"; nodeId: string; batchId: string; stage: "plan" | "propose" | "judge" | "verify"; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; candidates: Array<{ sourceItemId: string; provider: ProviderId; model: string; effort?: string }>; maxParallel: number; ts: number }
  | { type: "model-map-result"; nodeId: string; batchId: string; resultId: string; sourceItemId: string; lane: number; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; provider: ProviderId; model: string; effort?: string; status: "ok" | "limit" | "error"; outputTruncated: boolean; durationMs: number; error?: string; ts: number }
  | { type: "examiner-selected"; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; selection: "fixed" | "least-cost-qualified"; stage: "route" | "plan" | "propose" | "judge" | "execute" | "verify"; provider: ProviderId; model: string; effort?: string; modelFitSnapshotId?: string; score?: number; reasons: string[]; alternatives: Array<{ provider: ProviderId; model: string; effort?: string; score: number; qualified: boolean; reason: string }>; costBasis: "unavailable" | "time-token-proxy"; costComparable: boolean; ts: number }
  | { type: "synthesis-evaluated"; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; provider: ProviderId; model: string; effort?: string; synthesis: RoutingSynthesisValue; ts: number }
  | { type: "examiner-evaluated"; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; provider: ProviderId; model: string; effort?: string; rubricSha256: string; passThreshold: number; assessment: RoutingAssessmentValue; ts: number }
  | { type: "loop-plan-created"; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; plan: RoutingLoopPlanValue; ts: number }
  | { type: "loop-plan-bound"; nodeId: string; loopId: string; activationId: string; planId: string; purpose: string; entryId: string; maxIterations: number; maxElapsedMs?: number; conditionIds: string[]; workItemCount: number; modelCandidateCount: number; ts: number }
  | { type: "loop-enter"; nodeId: string; loopId: string; entryId: string; activationId: string; iteration: number; iterationId: string; loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>; maxIterations: number; maxElapsedMs?: number; ts: number }
  | { type: "loop-iteration"; nodeId: string; loopId: string; activationId: string; phase: "started" | "completed"; iteration: number; iterationId: string; loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>; ts: number }
  | { type: "loop-control"; nodeId: string; action: "next" | "continue" | "break"; targetLoopId: string; activationId: string; iterationId: string; loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>; unwindLoopIds: string[]; assessmentId?: string; reason?: string; ts: number }
  | { type: "loop-state"; nodeId: string; loopId: string; activationId: string; iterationId: string; loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>; phase: "initialized" | "committed" | "finalized" | "discarded"; valueType: RoutingValueDataType; valueId: string; valueSha256: string; bytes: number; fromIteration: number; toIteration?: number; reason: string; ts: number }
  | { type: "loop-exit"; nodeId: string; loopId: string; activationId: string; exitId?: string; exitLabel?: string; outcome: "complete" | "return" | "needs-operator" | "unsupported" | "exhausted" | "error" | "unwound"; completedIterations: number; elapsedMs: number; loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>; reason: string; ts: number }
  | { type: "memory-recall"; nodeId: string; projectKey: string; taskKind: string; entries: number; preferredModel?: string; confidence: number; comparisonRecommended: boolean; ts: number }
  | { type: "model-experiment"; nodeId: string; action: "run" | "skip"; stage: "plan" | "execute" | "verify"; value: number; reason: string; candidates?: string[]; comparisonEntryId?: string; ts: number }
  | { type: "knowledge-written"; nodeId: string; entryId: string; kind: KnowledgeKind; title: string; action?: "created" | "updated"; occurrenceCount?: number; successRate?: number; addendumAdded?: boolean; ts: number }
  | { type: "reflection"; nodeId: string; action: "run" | "skip"; observations: number; entries: number; reason: string; ts: number }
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
      totalUsage?: Usage;
      outcome?: RunOutcome;
      deliverableEvidence?: RunDeliverableEvidence;
    }
  | {
      type: "mcp-bootstrap";
      serverNames: string[];
      registered: boolean;
      auto: boolean;
      ts: number;
    };

export interface ProviderInfo {
  id: string;
  configured: boolean;
  models: string[];
  note?: string;
  reasoningLevels: string[];
  modelProfiles: ModelCapabilityProfile[];
}

export type ModelStrength = "routing" | "coding" | "text-coding" | "planning" | "review" | "long-horizon" | "vision" | "research";
export interface ModelCapabilityProfile {
  provider: ProviderId;
  id: string;
  label: string;
  reasoningLevels: string[];
  defaultEffort?: string;
  modalities: Array<"text" | "image" | "browser">;
  strengths: ModelStrength[];
  scores: Record<ModelStrength | "speed", number>;
  agentic: boolean;
  note: string;
}

export interface AmbientMcpEnvReference {
  name: string;
  valuePreview: string;
  secretShaped: boolean;
}

export interface AmbientMcpCandidate {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  rawCommand?: string;
  url?: string;
  args: string[];
  argsPreview: string;
  envReferences: AmbientMcpEnvReference[];
  sourcePath: string;
  source: "claude-user" | "claude-project" | "codex-user";
  alreadyRegistered: boolean;
  registrable: boolean;
}

export type KnowledgeScope = "global" | "project";
export type KnowledgeKind = "project-note" | "model-insight" | "comparison" | "decision" | "lesson" | "reflection";
export type KnowledgeStatus = "active" | "pinned" | "superseded" | "archived";
export type KnowledgeOutcome = "success" | "failure" | "neutral";

export interface WorkContext {
  taskKind: string;
  taskCategory: string;
  taskCategories: string[];
  projectArea: string;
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
  successRate?: number;
  lastOutcome?: KnowledgeOutcome;
  lastObservedAt: number;
  addenda: KnowledgeAddendum[];
}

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
  outcomeCause?: ModelOutcomeCause;
  status: NodeEndStatus;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  quality?: number;
  comparisonId?: string;
  note?: string;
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

export interface ProviderSchedule {
  provider: ProviderId;
  active: number;
  queued: number;
  maxConcurrent: number;
  available: boolean;
  cooldownUntil?: number;
  lastLimitAt?: number;
  lastLimitMessage?: string;
  lastSuccessAt?: number;
}

/**
 * Durable user-authored automation contracts. These deliberately use a
 * different namespace from ProviderSchedule (provider capacity) and from a
 * task's prompt queue.
 */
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
export type AutomationOccurrenceDispatchState = "not_dispatched" | "in_flight" | "settled" | "uncertain";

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
  cursor: number;
  automationId: string;
  revision: number;
  definitionRevision: number;
  status: AutomationStatus;
  definition: AutomationDefinition;
  frozen: AutomationFrozenDigests;
  safetyProof?: AutomationSafetyProof;
  nextFireAt?: number;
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
  cursor: number;
  occurrenceId: string;
  automationId: string;
  definitionRevision: number;
  trigger: AutomationTrigger;
  targetKind: AutomationTargetInput["kind"];
  scheduledFor: number;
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

export type AutomationCommandAppliedResult =
  | { type: "automation.created" | "automation.updated"; automationId: string; definitionRevision: number; templateDigest: string }
  | { type: "automation.state_changed"; automationId: string; status: AutomationStatus }
  | { type: "automation.triggered"; automationId: string; occurrenceId: string; status: AutomationOccurrenceStatus }
  | { type: "occurrence.cancelled"; automationId: string; occurrenceId: string; status: AutomationOccurrenceStatus; noOp: boolean; interruptPending: boolean };

export type AutomationCommandIntent =
  | { type: "automation.create"; definition: AutomationDefinitionInput }
  | { type: "automation.update"; definition: AutomationDefinitionInput }
  | { type: "automation.pause" }
  | { type: "automation.resume" }
  | { type: "automation.delete" }
  | { type: "automation.trigger" }
  | { type: "occurrence.cancel"; occurrenceId: string };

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
  error?: TaskCommandErrorDetail;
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
  error?: TaskCommandErrorDetail;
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

export interface AutomationNotificationListView {
  protocol: "spaghedag.automation-notifications";
  version: 1;
  actor: string;
  readThroughCursor: number;
  items: AutomationEventEnvelope[];
  nextCursor?: number;
  previousCursor?: number;
}

export type RunOutcome = "delivered" | "advisory" | "needs_operator";

export interface RunDeliverableEvidence {
  mutatingToolCalls: number;
  /** Terminal commands can write files invisibly to tool-kind counting. */
  terminalCommands?: number;
  totalToolCalls: number;
}

export interface RunRecord {
  id: string;
  graphId?: string;
  graph?: Graph;
  prompt: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  revision?: number;
  projectId?: string;
  cwd?: string;
  status: "running" | "ok" | "error" | "stopped" | "interrupted";
  outcome?: RunOutcome;
  deliverableEvidence?: RunDeliverableEvidence;
  permissionMode?: TaskPermissionMode;
  postureId?: string;
  instructions?: InstructionResolution;
  extensions?: ExtensionCatalog;
  mcp?: McpCatalog;
  plugins?: FrozenTaskPluginCatalog;
  agentProfiles?: FrozenTaskAgentProfileCatalog;
  agentProfileDigest?: string;
  automation?: AutomationTaskProvenance;
  events: WsEvent[];
  finalOutput?: string;
  totalUsage?: Usage;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface RunSummary {
  id: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  revision?: number;
  projectId?: string;
  cwd?: string;
  status?: string;
  outcome?: RunOutcome;
  permissionMode?: TaskPermissionMode;
  postureId?: string;
  displayStatus?:
    | "running"
    | "waiting_approval"
    | "waiting_hook"
    | "ok"
    | "error"
    | "stopped"
    | "interrupted";
  pendingApprovalCount?: number;
  activeNodeId?: string;
  activeProvider?: ProviderId;
  activeModel?: string;
  graphName?: string;
  prompt?: string;
  graphId?: string;
  automation?: AutomationTaskProvenance;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
}

export type RuntimeExecutionState =
  | "running"
  | "stopped"
  | "interrupted"
  | "succeeded"
  | "failed"
  | "abandoned";

export type RuntimeRecoveryState =
  | "none"
  | "unavailable"
  | "recoverable"
  | "needs_operator"
  | "abandoned";

export interface TaskRuntimeRecord {
  taskId: string;
  generation: number;
  executionState: RuntimeExecutionState;
  recoveryState: RuntimeRecoveryState;
  recoveryReason?: string;
  schedulerRevision: number;
  currentCheckpointId?: string;
  graphHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExecutionGenerationRecord {
  taskId: string;
  generation: number;
  graphHash: string;
  graph: unknown;
  engineVersion: string;
  contextRevision: number;
  permissionProfile: unknown;
  budget: unknown;
  createdAt: number;
  endedAt?: number;
  terminalState?: RuntimeExecutionState;
}

export interface ExecutionCheckpointRecord {
  checkpointId: string;
  taskId: string;
  generation: number;
  ordinal: number;
  schedulerRevision: number;
  schemaVersion: 1;
  reason: string;
  restorable: boolean;
  coverage: Record<string, boolean>;
  state: {
    protocol: string;
    version: number;
    taskId: string;
    generation: number;
    graphHash: string;
    schedulerRevision: number;
    observational: boolean;
    observed: Record<string, unknown>;
    unsettledEffectIds: string[];
  };
  stateHash: string;
  lastEventSeq: number;
  createdAt: number;
}

export type EffectRecoveryClass = "replayable" | "probeable" | "manual" | "opaque";
export type RuntimeEffectState =
  | "prepared"
  | "in_flight"
  | "succeeded"
  | "failed"
  | "uncertain"
  | "needs_operator"
  | "abandoned";

export interface RuntimeEffectRecord {
  effectId: string;
  taskId: string;
  generation: number;
  attemptId: string;
  sourceKind: string;
  sourceCallId: string;
  operation: string;
  recoveryClass: EffectRecoveryClass;
  state: RuntimeEffectState;
  intentHash: string;
  redactedIntent: unknown;
  result?: unknown;
  evidence?: unknown;
  dispatchCount: number;
  preparedAt: number;
  dispatchedAt?: number;
  settledAt?: number;
  updatedAt: number;
}

export interface EffectTransitionRecord {
  effectId: string;
  ordinal: number;
  fromState?: RuntimeEffectState;
  toState: RuntimeEffectState;
  actor: string;
  reason: string;
  evidence?: unknown;
  createdAt: number;
}

export interface RuntimeAuditRecord {
  protocol: "spaghedag.runtime-audit";
  version: 1;
  taskId: string;
  runtime: TaskRuntimeRecord | null;
  generations: ExecutionGenerationRecord[];
  checkpoints: ExecutionCheckpointRecord[];
  effects: RuntimeEffectRecord[];
  scheduler?: {
    generations: SchedulerGenerationRecord[];
    workItems: SchedulerWorkItemRecord[];
  };
  recovery?: RuntimeRecoveryAssessment;
  warning: string;
}

export interface SchedulerGenerationRecord {
  taskId: string;
  generation: number;
  mode: "deterministic-linear-v1" | "unsupported";
  status: "running" | "interrupted" | "completed" | "abandoned";
  plan: unknown;
  unavailableReason?: string;
  finalOutput?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SchedulerWorkItemRecord {
  taskId: string;
  generation: number;
  ordinal: number;
  nodeId: string;
  status: "pending" | "running" | "completed";
  inputs: string[];
  outputs?: string[];
  nextNodeId?: string;
  startedAt?: number;
  completedAt?: number;
}

export interface RuntimeRecoveryAssessment {
  taskId: string;
  generation?: number;
  state: "recoverable" | "unavailable" | "needs_operator";
  reason: string;
  checkpointId?: string;
  frontier?: SchedulerWorkItemRecord;
}

export interface EffectTransitionAudit {
  protocol: "spaghedag.effect-transitions";
  version: 1;
  effectId: string;
  transitions: EffectTransitionRecord[];
}

export type ProjectIsolation = "shared" | "git-worktree";

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  trust: "trusted";
  trustedAt: number;
  defaultGraphId?: string;
  flowEvolution?: FlowEvolutionPolicy;
  flowStewardDueRuns?: number;
  flowStewardMaxAgeDays?: number;
  flowStewardCadenceHours?: number;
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

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number;
  modifiedAt?: number;
}

export interface WorkspaceTree {
  root: string;
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export interface WorkspaceFile {
  root: string;
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  mimeType: string;
  binary: boolean;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
}

export interface GitChange {
  path: string;
  originalPath?: string;
  status: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  untracked: boolean;
}

export interface WorkspaceChanges {
  root: string;
  repositoryRoot?: string;
  branch?: string;
  files: GitChange[];
  error?: string;
}

export interface WorkspaceDiff {
  root: string;
  repositoryRoot: string;
  path: string;
  patch: string;
  truncated: boolean;
}

export type GitDiffScope = "working" | "staged" | "both";

export interface TaskGitStatus {
  protocol: "spaghedag.git-status";
  version: 1;
  taskId: string;
  projectId: string;
  branch?: string;
  headOid: string;
  indexTree: string;
  workspaceHash: string;
  files: GitChange[];
}

export interface TaskGitDiff {
  protocol: "spaghedag.git-diff";
  version: 1;
  taskId: string;
  projectId: string;
  path: string;
  scope: GitDiffScope;
  sections: Array<{
    scope: "working" | "staged" | "untracked";
    patch: string;
    binary: boolean;
  }>;
  patch: string;
  truncated: boolean;
  originalPath?: string;
}

export interface GitMutationEffect {
  path: string;
  operation: "modify" | "delete" | "create";
  tracked: boolean;
}

export interface GitMutationPreview {
  protocol: "spaghedag.mutation-preview";
  version: 1;
  previewToken: string;
  action: "git.discard" | "checkpoint.restore-files";
  taskId: string;
  projectId: string;
  createdAt: number;
  expiresAt: number;
  workspaceHash: string;
  taskRevision: number;
  confirmationText: string;
  selection: {
    mode: "explicit" | "full_coverage";
    requestedPaths: string[];
  };
  paths: string[];
  effects: GitMutationEffect[];
  patch: string;
  truncated: false;
  checkpointId?: string;
  scope?: "working" | "all";
}

export interface FileCheckpointCounts {
  paths: number;
  staged: number;
  working: number;
  untracked: number;
  bytes: number;
}

export interface FileCheckpointView {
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
  source: {
    headOid: string;
    indexTree: string;
    workspaceHash: string;
  };
  counts: FileCheckpointCounts;
  paths: string[];
  restorable: boolean;
  reason?: string;
  createdByCommandId: string;
  createdAt: number;
}

export interface FileCheckpointList {
  protocol: "spaghedag.file-checkpoints";
  version: 1;
  taskId: string;
  checkpoints: FileCheckpointView[];
}

export interface FileCheckpointManifestItem {
  path: string;
  status: string;
  index: { exists: boolean; mode?: string; size?: number; sha256?: string; gitOid?: string };
  worktree: { exists: boolean; mode?: string; size?: number; sha256?: string; gitOid?: string };
}

export interface FileCheckpointDetail {
  protocol: "spaghedag.file-checkpoint-detail";
  version: 1;
  checkpoint: FileCheckpointView;
  manifest: FileCheckpointManifestItem[];
  patch: string;
  stagedPatch: string;
  workingPatch: string;
  patchTruncated: boolean;
}

export interface GitIndexMutationResult {
  workspaceHash: string;
  changedPaths: string[];
  effectId: string;
  noOp: boolean;
}

export interface GitDiscardMutationResult extends GitIndexMutationResult {
  safetyCheckpointId: string;
}

export interface GitCommitMutationResult {
  commitOid: string;
  parentOid: string;
  treeOid: string;
  effectId: string;
  hooksRun: false;
}

export interface FileCheckpointCreateResult {
  checkpoint: FileCheckpointView;
}

export interface FileCheckpointRestoreResult extends GitIndexMutationResult {
  safetyCheckpointId: string;
}

export interface TerminalSnapshot {
  id: string;
  cwd: string;
  shell: string;
  data: string;
  cursor: number;
  reset: boolean;
  exited: boolean;
  exitCode?: number;
  signal?: number;
}

export interface BrowserSnapshot {
  id: string;
  url: string;
  title: string;
  screenshot: string;
  viewport: { width: number; height: number };
  text: string;
  canGoBack: boolean;
  canGoForward: boolean;
  selectedElement?: BrowserElementContext;
  console: BrowserConsoleEntry[];
}

export interface BrowserElementContext {
  tagName: string;
  role?: string;
  text: string;
  title?: string;
  ariaLabel?: string;
  selector: string;
  safeHtml: string;
  bounds: { x: number; y: number; width: number; height: number };
  attributes: Record<string, string>;
}

export interface BrowserConsoleEntry {
  type: string;
  text: string;
  ts: number;
}

export type BrowserAction =
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right" }
  | { type: "double-click"; x: number; y: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string }
  | { type: "scroll"; deltaX?: number; deltaY: number }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "inspect"; x: number; y: number }
  | { type: "resize"; width: number; height: number };

export const NODE_TYPES: NodeType[] = [
  "input",
  "task-profile",
  "provider-state",
  "literal",
  "typed-list",
  "list-update",
  "list-length",
  "list-select",
  "envelope",
  "envelope-get",
  "fact-gate",
  "verdict-router",
  "loop-region",
  "loop-next",
  "loop-break",
  "loop-continue",
  "loop-plan-builder",
  "loop-plan-gate",
  "compare",
  "logic",
  "branch",
  "switch",
  "monitor",
  "memory-recall",
  "model-fit",
  "rubric-examiner",
  "model-experiment",
  "memory-write",
  "reflection",
  "condition",
  "classify",
  "adaptive",
  "model",
  "review",
  "fanout",
  "merge",
  "output",
];
