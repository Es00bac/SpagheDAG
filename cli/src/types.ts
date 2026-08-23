// Types mirroring CONTRACT.md (REST + WS protocol).

export type ProviderId = 'claude' | 'codex' | 'kimi' | 'kimi-api' | 'glm';

export type InstructionTarget = 'all' | ProviderId;

export interface InstructionSource {
  id: string;
  scope: 'user' | 'project' | 'subtree';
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
  protocol: 'spaghedag.instructions';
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

export interface TaskInstructionResolution extends InstructionResolution {
  taskId: string;
  /** False only when a legacy task predates frozen instruction snapshots. */
  frozen: boolean;
}

export type ExtensionKind = 'skill' | 'command';
export type ExtensionScope = 'project' | 'user' | 'admin' | 'system';
export type ExtensionTrust = 'trusted' | 'untrusted' | 'managed';
export type ExtensionSupport = 'fully-supported' | 'degraded' | 'unsupported';
export type ExtensionSourceFormat =
  | 'spaghedag-skill-v1'
  | 'spaghedag-command-v1'
  | 'agents-skill-v1'
  | 'codex-prompt-v1'
  | 'claude-skill-v1'
  | 'claude-command-v1'
  | 'kimi-skill-v1'
  | 'kimi-command-v1'
  | 'zcode-skill-v1'
  | 'zcode-command-v1';
export type ExtensionArgumentDialect =
  | 'spaghedag-v1'
  | 'codex-one'
  | 'claude-zero'
  | 'kimi-zero'
  | 'arguments-only'
  | 'zcode-one'
  | 'raw-append';

export interface ExtensionDiagnostic {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  extensionId?: string;
  displayPath?: string;
}

export interface ExtensionResourceManifest {
  id: string;
  path: string;
  kind: 'entry' | 'reference' | 'asset' | 'script' | 'other';
  sha256: string;
  bytes: number;
  mediaType: string;
  binary: boolean;
  executable: boolean;
  delivery: 'text' | 'manifest-only' | 'blocked';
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
  /** Immutable ownership provenance for task-materialized plugin components. */
  owner?: PluginComponentOwner;
}

export interface ExtensionAliasResolution {
  alias: string;
  status: 'unique' | 'ambiguous';
  extensionIds: string[];
  reason: string;
}

export interface ExtensionConflict {
  shortName: string;
  extensionIds: string[];
  resolution: 'stable-id-required';
  reason: string;
}

export interface ExtensionCatalogLimits {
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

export interface ExtensionCatalog {
  protocol: 'spaghedag.extensions';
  version: 1;
  view: 'catalog';
  frozen: boolean;
  taskId?: string;
  capturedAt: number;
  digest: string;
  workspaceLabel: string;
  entries: ExtensionCatalogEntry[];
  aliases: ExtensionAliasResolution[];
  conflicts: ExtensionConflict[];
  warnings: ExtensionDiagnostic[];
  limits: ExtensionCatalogLimits;
}

export interface ExtensionDetailResource {
  manifest: ExtensionResourceManifest;
  text?: string;
  blockedReason?: string;
}

export interface ExtensionDetail {
  protocol: 'spaghedag.extensions';
  version: 1;
  view: 'detail';
  /** Present for durable task snapshots; absent for direct live-workspace inspection. */
  taskId?: string;
  frozen: boolean;
  /** Required for a live detail read so it cannot be mistaken for frozen task evidence. */
  sourceDivergence?: 'live';
  /** Required on live inspection; frozen diagnostics live on the entry itself. */
  diagnostics?: ExtensionDiagnostic[];
  entry: ExtensionCatalogEntry;
  entryText?: string;
  resources: ExtensionDetailResource[];
}

export interface ExtensionInvocationRecord {
  invocationId: string;
  associationId: string;
  extensionId: string;
  kind: ExtensionKind;
  name: string;
  activation: 'explicit' | 'implicit';
  reason: string;
  catalogDigest: string;
  entrySha256: string;
  bundleSha256: string;
  expansionEngine: 'spaghedag.arguments/1';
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

export interface ExtensionInvocations {
  protocol: 'spaghedag.extensions';
  version: 1;
  view: 'invocations';
  taskId: string;
  frozen: boolean;
  invocations: ExtensionInvocationRecord[];
}

export interface ExtensionExplicitSelection {
  extensionId: string;
  argsRaw?: string;
}

export interface ExtensionSelection {
  explicit: ExtensionExplicitSelection[];
  implicit: 'allow' | 'deny';
  expectedCatalogDigest?: string;
}

export type PluginFormat = 'spaghedag' | 'codex' | 'claude' | 'kimi' | 'zcode';
export type PluginScope = 'user' | 'project';
export type PluginComponentKind = 'skill' | 'command' | 'mcp' | 'hook' | 'agent-profile';
export type PluginLifecycleEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PermissionRequest'
  | 'PostToolUse'
  | 'Stop'
  | 'SessionEnd'
  | 'PostToolUseFailure'
  | 'PreCompact'
  | 'PostCompact'
  | 'SubagentStart'
  | 'SubagentStop';

export type HookCoverage =
  | 'host_exact'
  | 'provider_native_verified'
  | 'observed_only'
  | 'unsupported';

export type HookCoveragePath =
  | 'provider_session'
  | 'provider_prompt'
  | 'provider_stop'
  | 'host_fs_read'
  | 'host_fs_write'
  | 'host_terminal_create'
  | 'host_terminal_output'
  | 'host_terminal_wait'
  | 'host_terminal_kill'
  | 'host_terminal_release'
  | 'provider_permission_request'
  | 'host_permission_request'
  | 'managed_mcp'
  | 'provider_native_tool'
  | 'host_compaction'
  | 'host_subagent';

export type HookPortableControl =
  | 'observe'
  | 'add_context'
  | 'deny'
  | 'allow'
  | 'replace_input'
  | 'continue';

export interface HookCoverageEvidence {
  path: HookCoveragePath;
  coverage: HookCoverage;
  controls: HookPortableControl[];
  contextDelivery:
    | 'current_prompt'
    | 'next_prompt'
    | 'continuation_prompt'
    | 'evidence_only'
    | 'none';
  reason: string;
}

export type PluginHookOutputAction =
  | 'abstain'
  | 'add_context'
  | 'deny'
  | 'allow'
  | 'replace_input'
  | 'continue';

export interface PluginDiagnostic {
  code: string;
  severity: 'warning' | 'error';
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
  type: 'plugin';
  pluginId: string;
  revisionId: string;
}

export type AgentProfileScope = 'user' | 'project';
export type AgentProfileAvailability = 'available' | 'unavailable';

export interface AgentProfileReference {
  profileId: string;
  revisionId: string;
  definitionDigest: string;
}

export type AgentProfileModelPolicy =
  | { mode: 'inherit' }
  | { mode: 'exact'; provider: ProviderId; model: string; effort?: string };

export interface AgentProfileDefinitionInput {
  name: string;
  description: string;
  instructions: string;
  modelPolicy: AgentProfileModelPolicy;
  requiredExtensionIds: string[];
  requiredMcpServerIds: string[];
}

export type AgentProfileSource =
  | { type: 'native'; scope: AgentProfileScope; projectId?: string }
  | {
      type: 'plugin';
      pluginId: string;
      pluginRevisionId: string;
      componentId: string;
      format: PluginFormat;
      displayPath: string;
    };

export interface AgentProfileDiagnostic {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  field?: string;
}

export interface AgentProfileRevisionRecord {
  profileId: string;
  revisionId: string;
  definitionDigest: string;
  parserVersion: 'spaghedag.agent-profile/1';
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
  support: 'discovered_unvalidated' | 'validated' | 'unsupported';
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
  protocol: 'spaghedag.plugin-materialization';
  version: 1;
  parserVersion: 'spaghedag.plugin-components/1';
  extensionDefinitions: PluginMaterializedExtensionDefinition[];
  mcpDefinitions: PluginMaterializedMcpDefinition[];
  agentProfileComponentIds: string[];
  componentDigest: string;
  materializationDigest: string;
}

export interface CurrentPluginRevisionMaterialization {
  protocol: 'spaghedag.plugin-materialization';
  version: 1;
  parserVersion: 'spaghedag.plugin-components/2';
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
  | { type: 'argv'; executable: string; argv: string[] }
  | { type: 'shell'; command: string; explicitShellTrustRequired: true }
  | { type: 'unsupported'; reason: string };

export interface PluginHookDefinition {
  hookId: string;
  event: PluginLifecycleEvent | 'Unsupported';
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

export interface PluginHookTrustBinding {
  hookId: string;
  hookDefinitionDigest: string;
  trusted: boolean;
  commandId: string;
  updatedAt: number;
}

export interface PluginHookTrustView {
  state: 'not_applicable' | 'none' | 'partial' | 'complete';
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
  inspection: 'local_directory_only';
  componentValidation: 'install_time_extension_mcp';
  componentIntegrity: 'task_admission_digest_reverified';
  taskSelection: 'frozen_at_task_admission';
  componentMaterialization: 'extensions_mcp_agent_profiles';
  hookExecution: 'trusted_task_frozen_v1';
  agentProfileExecution: 'graph_mounted_model_review_v1';
  remoteInspection: false;
}

export interface PluginCatalog {
  protocol: 'spaghedag.plugins';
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
  source: { type: 'local_directory'; path: string };
  scope: PluginScope;
  projectId?: string;
}

export interface PluginInspection {
  protocol: 'spaghedag.plugin-inspection';
  version: 1;
  inspectionId: string;
  status: 'ready' | 'consumed' | 'expired';
  source: { type: 'local_directory'; displayPath: string };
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
    bundle: 'descriptor_captured';
    manifest: 'validated';
    hooks: 'validated';
    extensions: 'deferred';
    mcp: 'deferred';
    agentProfiles: 'deferred';
  };
  capabilities: PluginRegistryCapabilities;
  limits: PluginLimits;
}

export interface PluginRevisionResource {
  protocol: 'spaghedag.plugin-revision';
  version: 1;
  catalogDigest: string;
  installed: boolean;
  current: boolean;
  revision: PluginRevisionRecord;
  hookTrust: PluginHookTrustView;
}

export interface PluginDetailResource {
  protocol: 'spaghedag.plugin';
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
  | { mode: 'none' }
  | { mode: 'enabled'; expectedCatalogDigest: string }
  | { mode: 'explicit'; pluginIds: string[]; expectedCatalogDigest: string };

export type TaskPluginSelectionMode = 'default_none' | 'none' | 'enabled' | 'explicit';
export type TaskPluginSkippedReason = 'invalid' | 'untrusted' | 'execution_unsupported' | 'not_materializable';

export interface TaskPluginComponentOutcome {
  componentId: string;
  kind: PluginComponentKind;
  definitionSha256: string;
  status: 'materialized' | 'planned' | 'skipped';
  extensionId?: string;
  mcpServerId?: string;
  reason?: TaskPluginSkippedReason;
}

export type TaskHookExecutorBinding =
  | {
      kind: 'bundle_argv';
      label: string;
      executableSha256: string;
      interpreter?: { label: string; executableSha256: string };
      identityDigest: string;
      explicitShellTrustRequired: false;
    }
  | {
      kind: 'host_interpreter_argv';
      label: string;
      executableSha256: string;
      identityDigest: string;
      explicitShellTrustRequired: false;
    }
  | {
      kind: 'trusted_shell';
      label: '/bin/sh';
      executableSha256: string;
      identityDigest: string;
      explicitShellTrustRequired: true;
    };

export type TaskHookEntrySupport = 'ready' | 'untrusted' | 'invalid' | 'unsupported_executor';

export interface TaskHookPlanEntry {
  frozenOrder: number;
  pluginId: string;
  revisionId: string;
  bundleSha256: string;
  hookId: string;
  hookDefinitionDigest: string;
  trustDigest: string;
  event: PluginLifecycleEvent | 'Unsupported';
  matcher: { grammar: 'exact-or-star-v1'; value?: string };
  required: boolean;
  trust: 'trusted' | 'untrusted';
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
  execution: 'trusted_portable_v1';
  coverage: 'per_activation_path';
  crashRecovery: 'no_replay_after_dispatch';
  automation: 'disabled_for_unattended';
  agentProfiles: 'unsupported';
  hotReload: false;
  requiredObservationHooks: 'invalid';
  operatorResolution: 'task_stop_only';
}

export interface TaskHookPlan {
  protocol: 'spaghedag.task-hooks';
  version: 1;
  frozen: true;
  taskId: string;
  sourcePluginDigest: string;
  hookPlanDigest: string;
  reducerVersion: 'spaghedag.hook-reducer/1';
  entries: TaskHookPlanEntry[];
  coverage: HookCoverageEvidence[];
  limits: TaskHookLimits;
  capabilities: TaskHookCapabilities;
}

export type HookActivationStatus = 'prepared' | 'running' | 'settled' | 'needs_operator';
export type HookRunStatus =
  | 'prepared'
  | 'dispatched'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'uncertain'
  | 'skipped_untrusted';
export type HookDecisionOutcome =
  | 'observed'
  | 'allowed'
  | 'denied'
  | 'modified'
  | 'continued'
  | 'conflict'
  | 'needs_operator';

export interface HookDecisionEvidence {
  reducerVersion: 'spaghedag.hook-reducer/1';
  outcome: HookDecisionOutcome;
  permission: 'allow' | 'deny' | 'abstain' | 'not_applicable';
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
  trust: 'trusted' | 'untrusted';
  required: boolean;
  status: HookRunStatus;
  inputSha256: string;
  inputBytes: number;
  stdoutSha256?: string;
  stdoutBytes?: number;
  stderrSha256?: string;
  stderrBytes?: number;
  outputAction?: PluginHookOutputAction;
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
  reducerVersion: 'spaghedag.hook-reducer/1';
  cohortSize: number;
  requiredCount: number;
  decision?: HookDecisionEvidence;
  resolution?: 'task_stop_only';
  reason: string;
  preparedAt: number;
  startedAt?: number;
  settledAt?: number;
}

export interface TaskHookActivationDetail {
  protocol: 'spaghedag.task-hook-activation';
  version: 1;
  taskId: string;
  activation: TaskHookActivationSummary;
  runs: TaskHookRunEvidence[];
}

export interface TaskHookActivationList {
  protocol: 'spaghedag.task-hook-activations';
  version: 1;
  taskId: string;
  order: 'asc' | 'desc';
  items: TaskHookActivationSummary[];
  previousSeq?: number;
  nextSeq?: number;
  limits: { maxItems: number };
}

export interface TaskHookView {
  protocol: 'spaghedag.task-hooks';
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
  protocol: 'spaghedag.task-hooks';
  version: 1;
  frozen: false;
  taskId: string;
  hookPlanDigest: string;
  reducerVersion: 'spaghedag.hook-reducer/1';
  entries: [];
  coverage: HookCoverageEvidence[];
  limits: TaskHookLimits;
  capabilities: Omit<TaskHookCapabilities, 'execution'> & { execution: 'unsupported' };
  reason: 'legacy_snapshot_unavailable';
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

export interface TaskPluginCapabilities {
  extensionMaterialization: 'frozen_catalog';
  mcpMaterialization: 'frozen_catalog';
  hookExecution: 'trusted_portable_v1' | 'unsupported';
  hookCoverage: 'per_activation_path';
  hookCrashRecovery: 'no_replay_after_dispatch';
  automationHookExecution: 'disabled_for_unattended';
  agentProfileExecution: 'graph_mounted_model_review_v1' | 'unsupported';
  hotReload: false;
}

export interface FrozenTaskPluginCatalog {
  protocol: 'spaghedag.task-plugins';
  version: 1;
  frozen: true;
  coverage: 'selected_only';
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
  protocol: 'spaghedag.task-plugins';
  version: 1;
  frozen: false;
  coverage: 'legacy_unavailable';
  taskId: string;
  capturedAt: number;
  digest: string;
  selectionMode: 'legacy_unavailable';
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
      type: 'plugin.put';
      pluginId: string;
      inspectionId: string;
      expectedBundleSha256: string;
      enabled: boolean;
    }
  | { type: 'plugin.set-enabled'; pluginId: string; enabled: boolean }
  | {
      type: 'plugin.set-hook-trust';
      pluginId: string;
      revisionId: string;
      trusted: boolean;
      hooks: Array<{ hookId: string; hookDefinitionDigest: string }>;
    }
  | { type: 'plugin.delete'; pluginId: string };

export interface PluginRegistryCommandEnvelope {
  protocol: 'spaghedag.plugin-commands';
  version: 1;
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: PluginRegistryCommandIntent;
}

export interface PluginRegistryCommandResult {
  protocol: 'spaghedag.plugin-command-results';
  version: 1;
  commandId: string;
  intentType: PluginRegistryCommandIntent['type'];
  status: 'applied' | 'rejected';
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
  execution: 'graph_mounted_model_review_v1';
  mountedNodeTypes: readonly ['model', 'review'];
  contextIsolation: 'existing_node_session';
  resultHandoff: 'typed_graph_edge';
  promptDelivery: 'ordered_prompt_prefix_v1';
  modelSelection: 'inherit_or_adapter_confirmed_exact';
  toolAuthority: 'requirements_only_no_expansion';
  automation: 'unsupported';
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
  sourceType: AgentProfileSource['type'];
  revision: AgentProfileRevisionRecord;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface AgentProfileCatalog {
  protocol: 'spaghedag.agent-profiles';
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
  protocol: 'spaghedag.agent-profile';
  version: 1;
  catalogDigest: string;
  installed: boolean;
  entry?: AgentProfileCatalogEntry;
  revisions: AgentProfileRevisionRecord[];
}

export interface AgentProfileRevisionResource {
  protocol: 'spaghedag.agent-profile-revision';
  version: 1;
  catalogDigest: string;
  installed: boolean;
  current: boolean;
  revision: AgentProfileRevisionRecord;
}

export type AgentProfileRegistryCommandIntent =
  | {
      type: 'agent-profile.create';
      scope: AgentProfileScope;
      projectId?: string;
      enabled: boolean;
      definition: AgentProfileDefinitionInput;
    }
  | {
      type: 'agent-profile.update';
      profileId: string;
      expectedProfileRevisionId: string;
      definition: AgentProfileDefinitionInput;
    }
  | {
      type: 'agent-profile.set-enabled';
      profileId: string;
      expectedProfileRevisionId: string;
      enabled: boolean;
    }
  | {
      type: 'agent-profile.delete';
      profileId: string;
      expectedProfileRevisionId: string;
    };

export interface AgentProfileRegistryCommandEnvelope {
  protocol: 'spaghedag.agent-profile-commands';
  version: 1;
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: AgentProfileRegistryCommandIntent;
}

export interface AgentProfileRegistryCommandResult {
  protocol: 'spaghedag.agent-profile-command-results';
  version: 1;
  commandId: string;
  intentType: AgentProfileRegistryCommandIntent['type'];
  status: 'applied' | 'rejected';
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
  promptDelivery: 'ordered_prompt_prefix_v1';
  modelPolicy: AgentProfileModelPolicy;
  requiredExtensionIds: string[];
  requiredMcpServerIds: string[];
  requirementEnforcement: 'verified_subset';
  contextMode: 'node_session';
}

export interface FrozenTaskAgentProfileCatalog {
  protocol: 'spaghedag.task-agent-profiles';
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
  protocol: 'spaghedag.task-agent-profiles';
  version: 1;
  frozen: false;
  taskId: string;
  capturedAt: number;
  digest: string;
  profiles: [];
  bindings: [];
  capabilities: AgentProfileCapabilities;
  limits: AgentProfileLimits;
  reason: 'legacy_snapshot_unavailable';
}

export type TaskAgentProfileCatalogView =
  | FrozenTaskAgentProfileCatalog
  | LegacyTaskAgentProfileCatalog;

export type McpServerScope = 'user' | 'project';
export type McpServerTransport = 'stdio' | 'http' | 'sse';
export type McpReadinessState =
  | 'ready'
  | 'missing_credentials'
  | 'invalid'
  | 'unsupported_transport';

/** A host environment-variable name, never the referenced credential value. */
export interface McpEnvironmentReference {
  kind: 'environment';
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
  | {
      type: 'stdio';
      command: string;
      args: string[];
      env: McpEnvironmentBinding[];
    }
  | {
      type: 'http' | 'sse';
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
  timeoutMs: number;
}

export interface McpServerEntry extends McpServerInput {
  source: 'configured' | 'plugin';
  owner?: PluginComponentOwner;
  serverRevision: number;
  configDigest: string;
  readiness: {
    state: McpReadinessState;
    missingEnvironmentVariables: string[];
    evidence: 'static_validation' | 'adapter_admission';
    checkedAt: number;
    reason?: string;
  };
  createdAt: number;
  updatedAt: number;
}

export interface McpNameConflict {
  name: string;
  serverIds: string[];
  resolution: 'stable-id-required';
  reason: string;
}

export interface McpCatalog {
  protocol: 'spaghedag.mcp-catalog';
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
    oauth: 'unsupported';
    credentialStorage: 'environment_references';
    toolPolicyEnforcement: 'provider_managed_unverified';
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
  protocol: 'spaghedag.mcp-server';
  version: 1;
  catalogDigest: string;
  server: McpServerEntry;
}

/** Backward-compatible local naming for formatter call sites. */
export type McpServerDetail = McpServerResource;

export interface McpSelection {
  mode: 'enabled' | 'explicit' | 'none';
  serverIds?: string[];
  expectedCatalogDigest?: string;
}

export type McpRegistryCommandIntent =
  | { type: 'mcp.put'; server: McpServerInput }
  | { type: 'mcp.set-enabled'; serverId: string; enabled: boolean }
  | { type: 'mcp.delete'; serverId: string };

export interface McpRegistryCommandEnvelope {
  protocol: 'spaghedag.mcp-commands';
  version: 1;
  commandId: string;
  expectedRevision: number;
  actor: string;
  intent: McpRegistryCommandIntent;
}

export interface McpRegistryCommandResult {
  protocol: 'spaghedag.mcp-command-results';
  version: 1;
  commandId: string;
  intentType: McpRegistryCommandIntent['type'];
  status: 'applied' | 'rejected';
  replayed: boolean;
  revisionBefore: number;
  revisionAfter: number;
  result?: { server?: McpServerEntry; deletedServerId?: string };
  error?: { code: string; message: string };
}

export interface Provider {
  id: string;
  configured: boolean;
  models: string[];
  note?: string;
  reasoningLevels?: string[];
  modelProfiles?: ModelCapabilityProfile[];
}

export type ModelStrength =
  | 'routing'
  | 'coding'
  | 'text-coding'
  | 'planning'
  | 'review'
  | 'long-horizon'
  | 'vision'
  | 'research';

export interface ModelCapabilityProfile {
  provider: string;
  id: string;
  label: string;
  reasoningLevels: string[];
  defaultEffort?: string;
  modalities: Array<'text' | 'image' | 'browser'>;
  strengths: ModelStrength[];
  scores: Record<string, number>;
  agentic: boolean;
  note: string;
}

export interface GraphNodeConfig extends Record<string, unknown> {
  /** One exact immutable reusable profile, supported only on model/review nodes. */
  agentProfile?: AgentProfileReference;
  /** Stable IDs resolved and frozen by the server with the task catalog. */
  extensionIds?: string[];
  /** Inert raw arguments keyed by an ID mounted in extensionIds. */
  extensionArgs?: Record<string, string>;
  implicitExtensions?: 'inherit' | 'allow' | 'deny';
  /** Node-local narrowing of the immutable task-selected MCP server set. */
  mcpServers?: {
    mode: 'inherit' | 'none' | 'explicit';
    serverIds: string[];
  };
}

export interface GraphNode {
  id: string;
  type:
    | 'input' | 'task-profile' | 'provider-state' | 'literal'
    | 'typed-list' | 'list-update' | 'list-length' | 'list-select' | 'envelope' | 'envelope-get'
    | 'fact-gate' | 'verdict-router' | 'loop-region' | 'loop-state' | 'loop-next' | 'loop-break' | 'loop-continue'
    | 'loop-plan-builder' | 'loop-plan-gate'
    | 'compare' | 'logic' | 'branch' | 'switch' | 'monitor' | 'memory-recall' | 'model-fit' | 'rubric-examiner'
    | 'model-experiment' | 'memory-write' | 'reflection' | 'condition' | 'classify'
    | 'adaptive' | 'model' | 'review' | 'fanout' | 'merge' | 'output';
  label: string;
  config: GraphNodeConfig;
  position: { x: number; y: number };
  parentLoopId?: string;
  dimensions?: { width: number; height: number };
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'success' | 'limit' | 'fail';
  label?: string;
  channel?: 'control' | 'data';
  dataType?: RoutingDataType;
  sourceHandle?: string;
  targetHandle?: string;
}

export interface WorkflowPreset {
  intent: 'adaptive' | 'balanced' | 'deliberation' | 'confidence' | 'throughput' | 'resilience' | 'direct';
  summary: string;
  recommendedFor: string;
  cost: 'minimal' | 'low' | 'moderate' | 'high' | 'adaptive';
  latency: 'fast' | 'moderate' | 'deliberate' | 'adaptive';
  learning: 'off' | 'passive' | 'selective' | 'intensive';
  categories?: string[];
  stages: string[];
  /** Presentation-only focus groups parallel to stages; graph nodes remain executable truth. */
  stageNodeIds?: string[][];
}

export interface Graph {
  id: string;
  name: string;
  projectId?: string;
  evolutionStatus?: 'draft' | 'active';
  evolutionExempt?: boolean;
  sourceGraphId?: string;
  builtin?: boolean;
  preset?: WorkflowPreset;
  languageVersion?: 1 | 2;
  limits?: { maxControlSteps?: number; maxLoopDepth?: number };
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  [k: string]: unknown;
}

export type RoutingAtomicDataType =
  | 'text' | 'number' | 'boolean' | 'json' | 'model-candidate' | 'work-item'
  | 'evidence' | 'assessment' | 'loop-condition' | 'loop-plan' | 'memory-snapshot' | 'model-fit' | 'budget-snapshot'
  | 'tool-result' | 'workspace-state' | 'unknown';
export type RoutingValueDataType =
  | RoutingAtomicDataType
  | { kind: 'list'; item: RoutingValueDataType | 'any' }
  | { kind: 'envelope'; item: RoutingValueDataType | 'any' }
  | { kind: 'record'; name?: string };
export type RoutingDataType = 'control' | 'any' | RoutingValueDataType;
export interface RoutingDataItem { id: string; label?: string; value: unknown }
export interface RoutingListValue {
  protocol: 'spaghedag.typed-list';
  version: 1;
  valueId: string;
  parentValueId?: string;
  itemType: RoutingValueDataType | 'any';
  items: RoutingDataItem[];
}
export interface RoutingEnvelopeItem extends RoutingDataItem { key: string }
export interface RoutingEnvelopeValue {
  protocol: 'spaghedag.data-envelope';
  version: 1;
  valueId: string;
  parentValueId?: string;
  itemType: RoutingValueDataType | 'any';
  entries: RoutingEnvelopeItem[];
}
export interface RoutingEvidenceRef {
  evidenceId: string;
  kind: 'event' | 'test' | 'artifact' | 'assessment' | 'operator';
  summary: string;
  eventSeq?: number;
  artifactId?: string;
}
export interface RoutingAssessmentValue {
  protocol: 'spaghedag.assessment';
  version: 1;
  assessmentId: string;
  verdict: 'pass' | 'fail' | 'unknown';
  score?: number;
  reason: string;
  evidence: RoutingEvidenceRef[];
}
export interface RoutingModelFitCandidate {
  provider: string;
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
  protocol: 'spaghedag.model-fit';
  version: 1;
  snapshotId: string;
  digest: string;
  asOf: number;
  projectKey: string;
  taskKind: string;
  taskCategory: string;
  projectArea: string;
  stage: 'route' | 'plan' | 'propose' | 'judge' | 'execute' | 'verify';
  scope: 'project' | 'global' | 'both';
  candidates: RoutingModelFitCandidate[];
  preferred?: { provider: string; model: string; effort?: string };
  costBasis: 'unavailable' | 'time-token-proxy';
  warnings: string[];
}
export interface RoutingModelResultValue {
  protocol: 'spaghedag.model-result';
  version: 1;
  resultId: string;
  batchId: string;
  sourceItemId: string;
  provider: string;
  model: string;
  effort?: string;
  status: 'ok' | 'limit' | 'error';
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
  protocol: 'spaghedag.synthesis';
  version: 1;
  synthesisId: string;
  text: string;
  assessment: RoutingAssessmentValue;
  sourceResultIds: string[];
  contributions: RoutingSynthesisContribution[];
  judge: { provider: string; model: string; effort?: string };
  rubricSha256: string;
}
export type RoutingFactOperator = 'equals' | 'not-equals' | 'contains' | 'greater-than' | 'at-least' | 'less-than' | 'at-most' | 'exists' | 'is-known' | 'is-unknown';
export interface RoutingLoopConditionValue {
  protocol: 'spaghedag.loop-condition';
  version: 1;
  conditionId: string;
  label: string;
  operator: RoutingFactOperator;
  expected?: string | number | boolean | Record<string, unknown> | unknown[];
  missing: 'unknown' | 'error';
  reason?: string;
}
export interface RoutingLoopPlanValue {
  protocol: 'spaghedag.loop-plan';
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
export type KnowledgeKind =
  | 'project-note'
  | 'model-insight'
  | 'comparison'
  | 'decision'
  | 'lesson'
  | 'reflection';

export const TASK_EVENT_PROTOCOL = 'spaghedag.task-events' as const;
export const TASK_EVENT_VERSION = 1 as const;

/**
 * Durable v1 task-event wire representation.
 *
 * Payloads and additional envelope fields intentionally remain open so newer
 * event types can pass through an older CLI without being discarded.
 */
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
  schema: string;
  [key: string]: unknown;
}

export const TASK_COMMAND_PROTOCOL = 'spaghedag.task-commands' as const;
export const TASK_COMMAND_RESULT_PROTOCOL = 'spaghedag.task-command-results' as const;
export const TASK_COMMAND_VERSION = 1 as const;
export const TASK_CONTROL_PROTOCOL = 'spaghedag.task-control' as const;
export const TASK_CONTROL_VERSION = 1 as const;

interface TaskReferenceBase {
  id: string;
  label?: string;
}

export type TaskReference =
  | (TaskReferenceBase & {
      type: 'project_file';
      projectId?: string;
      path: string;
    })
  | (TaskReferenceBase & {
      type: 'project_folder';
      projectId?: string;
      path: string;
    })
  | (TaskReferenceBase & {
      type: 'upload';
      uploadId: string;
    })
  | (TaskReferenceBase & {
      type: 'git_diff';
      projectId?: string;
      mode: 'working' | 'staged' | 'both';
      paths?: string[];
    })
  | (TaskReferenceBase & {
      type: 'task_event';
      taskId: string;
      eventSeq?: number;
    });

export type AutomationReferenceInput =
  | (Extract<TaskReference, { type: 'project_file' | 'project_folder' | 'git_diff' }> & {
      capture: 'at_occurrence';
    })
  | (Extract<TaskReference, { type: 'upload' | 'task_event' }> & {
      capture: 'at_definition';
    });

export type AutomationStatus = 'active' | 'paused' | 'completed' | 'deleted';
export type AutomationTrigger = 'scheduled' | 'manual';
export type AutomationOccurrenceStatus =
  | 'queued'
  | 'preparing'
  | 'admitted'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'needs_attention'
  | 'skipped'
  | 'cancelled';
export type AutomationOccurrenceDispatchState =
  | 'not_dispatched'
  | 'in_flight'
  | 'settled'
  | 'uncertain';

export type AutomationScheduleInput =
  | { kind: 'at'; at: string | number }
  | {
      kind: 'cron';
      expression: string;
      timezone: string;
      dialect?: 'numeric-vixie-5';
      dstPolicy?: { gap: 'skip'; overlap: 'first' };
    };

export type AutomationSchedule =
  | { kind: 'at'; at: number }
  | {
      kind: 'cron';
      expression: string;
      timezone: string;
      dialect: 'numeric-vixie-5';
      dstPolicy: { gap: 'skip'; overlap: 'first' };
    };

export type AutomationMisfirePolicy =
  | { mode: 'skip' }
  | { mode: 'fire_once'; graceMs: number }
  | { mode: 'catch_up'; graceMs: number; maxOccurrences: number };

export interface AutomationConcurrencyPolicy {
  maxActive: number;
  overlap: 'skip' | 'queue' | 'coalesce_latest';
  maxPending: number;
}

export interface AutomationUnattendedPolicy {
  approvalPolicy: 'deny';
  uncertainEffect: 'needs_attention';
}

export interface AutomationNotificationPolicy {
  notifyOn: Array<'success' | 'failure' | 'needs_attention' | 'skipped'>;
}

export type AutomationTargetInput =
  | {
      kind: 'fresh_task';
      projectId: string;
      prompt: string;
      graphId?: string;
      graph?: Graph;
      references?: AutomationReferenceInput[];
      extensions?: ExtensionSelection;
      mcp?: McpSelection;
      plugins?: PluginSelection;
      workspace?: { mode: 'isolated_git_worktree' | 'shared_read_only' };
    }
  | {
      kind: 'existing_task';
      taskId: string;
      nodeId: string;
      prompt: string;
      references?: AutomationReferenceInput[];
      extensions?: ExtensionSelection;
    };

export type AutomationTarget =
  | (Extract<AutomationTargetInput, { kind: 'fresh_task' }> & {
      workspace: { mode: 'isolated_git_worktree' | 'shared_read_only' };
    })
  | (Extract<AutomationTargetInput, { kind: 'existing_task' }> & { projectId: string });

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
  verdict: 'effect_free_read_only';
  policyVersion: 'automation-v1';
  graphDigest: string;
  forbiddenCapabilities: Array<'browser' | 'mcp' | 'terminal' | 'write' | 'approval' | 'unknown_runtime'>;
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
  protocol: 'spaghedag.automation';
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
  pauseReason?: 'operator' | 'system_attention';
  createdByCommandId: string;
  createdAt: number;
  updatedAt: number;
  capabilities: {
    executionHost: 'local_host';
    requiresServerRunning: true;
    providerNativeSchedule: false;
    unattendedWrite: 'unsupported';
    externalNotifications: false;
    approvalPolicy: 'deny_only';
    sharedWritableWorkspace: false;
    successSemantics: 'execution_completed_unverified';
  };
}

export interface AutomationRevisionView {
  protocol: 'spaghedag.automation-revision';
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
  protocol: 'spaghedag.automation-occurrence';
  version: 1;
  cursor: number;
  occurrenceId: string;
  automationId: string;
  definitionRevision: number;
  trigger: AutomationTrigger;
  targetKind: AutomationTargetInput['kind'];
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
  recoveryState?: 'none' | 'unavailable' | 'recoverable' | 'needs_operator';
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
    executionStatus: 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'skipped' | 'needs_attention';
    verificationStatus: 'not_configured' | 'unverified' | 'verified' | 'failed' | 'unknown';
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
  targetKind: AutomationTargetInput['kind'];
  templateDigest: string;
  selectorDigest: string;
  taskSnapshotDigest: string;
}

export type AutomationCommandIntent =
  | { type: 'automation.create'; definition: AutomationDefinitionInput }
  | { type: 'automation.update'; definition: AutomationDefinitionInput }
  | { type: 'automation.pause' }
  | { type: 'automation.resume' }
  | { type: 'automation.delete' }
  | { type: 'automation.trigger' }
  | { type: 'occurrence.cancel'; occurrenceId: string };

export type AutomationCommandAppliedResult =
  | {
      type: 'automation.created' | 'automation.updated';
      automationId: string;
      definitionRevision: number;
      templateDigest: string;
    }
  | { type: 'automation.state_changed'; automationId: string; status: AutomationStatus }
  | {
      type: 'automation.triggered';
      automationId: string;
      occurrenceId: string;
      status: AutomationOccurrenceStatus;
    }
  | {
      type: 'occurrence.cancelled';
      automationId: string;
      occurrenceId: string;
      status: AutomationOccurrenceStatus;
      noOp: boolean;
      interruptPending: boolean;
    };

export interface AutomationCommandEnvelope {
  protocol: 'spaghedag.automation-commands';
  version: 1;
  commandId: string;
  automationId: string;
  expectedRevision: number;
  actor: string;
  intent: AutomationCommandIntent;
}

export interface AutomationCommandResult {
  protocol: 'spaghedag.automation-command-results';
  version: 1;
  commandId: string;
  automationId: string;
  intentType: AutomationCommandIntent['type'];
  status: 'pending' | 'applied' | 'rejected';
  replayed: boolean;
  revisionBefore?: number;
  revisionAfter?: number;
  result?: AutomationCommandAppliedResult;
  error?: TaskCommandError;
}

export type AutomationEventPayload =
  | {
      type: 'automation-state';
      action: 'created' | 'updated' | 'paused' | 'resumed' | 'completed' | 'deleted' | 'system-paused';
      status: AutomationStatus;
      definitionRevision: number;
      nextFireAt?: number;
      reason?: string;
      commandId?: string;
      ts: number;
    }
  | {
      type: 'occurrence-state';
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
      type: 'automation-misfire';
      policy: AutomationMisfirePolicy['mode'];
      missedFrom: number;
      missedThrough: number;
      missedCount: number;
      materializedCount: number;
      ts: number;
    };

export interface AutomationEventEnvelope {
  protocol: 'spaghedag.automation-events';
  version: 1;
  cursor: number;
  seq: number;
  eventId: string;
  automationId: string;
  occurrenceId?: string;
  timestamp: string;
  type: AutomationEventPayload['type'];
  payload: AutomationEventPayload;
  notification: boolean;
  schema: `spaghedag.automation-events/${AutomationEventPayload['type']}@1`;
}

export interface AutomationNotificationReadCommand {
  protocol: 'spaghedag.automation-notification-commands';
  version: 1;
  commandId: string;
  actor: string;
  throughCursor: number;
}

export interface AutomationNotificationReadResult {
  protocol: 'spaghedag.automation-notification-results';
  version: 1;
  commandId: string;
  actor: string;
  previousCursor: number;
  throughCursor: number;
  replayed: boolean;
}

export interface AutomationListView {
  protocol: 'spaghedag.automations';
  version: 1;
  items: AutomationRecord[];
  nextCursor?: number;
  previousCursor?: number;
  limits: {
    maxAutomations: number;
    maxPendingOccurrences: number;
    maxCatchUpOccurrences: number;
    maxManagedWorktrees: number;
    occurrenceHistoryRetention: 'durable_unbounded_v1';
    eventHistoryRetention: 'durable_unbounded_v1';
  };
}

export interface AutomationOccurrenceListView {
  protocol: 'spaghedag.automation-occurrences';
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
  protocol: 'spaghedag.automation-schedule-preview';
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
  protocol: 'spaghedag.automation-notifications';
  version: 1;
  actor: string;
  readThroughCursor: number;
  items: AutomationEventEnvelope[];
  nextCursor?: number;
  previousCursor?: number;
}

export interface UploadMetadata {
  uploadId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: number;
}

export type TaskGoalState = 'active' | 'paused' | 'blocked' | 'complete' | 'cancelled';
export type TaskGoalVerificationStatus = 'pending' | 'verified' | 'failed';
export type TaskForkGoalInheritance = 'none' | 'active' | 'all';
export type TaskForkIsolation = 'isolated_git_worktree';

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

interface GoalEvidenceFields {
  evidenceId: string;
  kind: 'event' | 'test' | 'artifact' | 'operator_note';
  summary: string;
  outcome: 'supports' | 'contradicts' | 'neutral';
  eventSeq?: number;
  artifactId?: string;
}

export interface GoalEvidenceInput extends GoalEvidenceFields {
  /** Read-only inherited provenance is never legal in a mutation intent. */
  sourceTaskId?: never;
}

export interface GoalEvidence extends GoalEvidenceFields {
  goalId: string;
  taskId: string;
  /**
   * Host-owned provenance for evidence inherited across a task fork. Omitted
   * when the durable event/artifact belongs to this evidence record's task.
   * This is deliberately absent from GoalEvidenceInput.
   */
  sourceTaskId?: string;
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
  protocol: 'spaghedag.task-goals';
  version: 1;
  taskId: string;
  taskRevision: number;
  activeGoalId?: string;
  goals: TaskGoalRecord[];
  updatedAt: number;
}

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
  protocol: 'spaghedag.task-lineage';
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

export type TaskContextRevisionKind = 'initial' | 'manual_compaction' | 'fork';
export type TaskContextDispatchMode = 'native' | 'fresh_replay';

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
    origin: 'operator' | 'task_event';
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
  estimate: { beforeTokens: number; afterTokens: number; method: 'bytes_div_4' };
  verification: {
    status: 'structurally_verified';
    sourceHashVerified: true;
    summaryHashVerified: true;
    semanticStatus: 'unverified';
    verifiedAt: number;
  };
  createdByCommandId?: string;
  createdAt: number;
}

export type TaskContextRevisionSummary = Omit<TaskContextRevisionDetail, 'summary'> & {
  summary: Omit<TaskContextRevisionDetail['summary'], 'text'>;
  active: boolean;
};

export interface TaskContextView {
  protocol: 'spaghedag.task-context';
  version: 1;
  taskId: string;
  taskRevision: number;
  activeContextRevisionId: string;
  revisions: TaskContextRevisionSummary[];
  eligibility: {
    canCompact: boolean;
    reason?: string;
    headSeq: number;
    requiredQueueMode: 'paused';
  };
  capabilities: {
    manualCompaction: boolean;
    automaticCompaction: false;
    deletesTranscript: false;
    providerContextReduction: 'fresh_session_replay' | 'unsupported';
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

export type TaskCommandIntent =
  | {
      type: 'task.start';
      prompt: string;
      graphId?: string;
      graph?: Graph;
      cwd?: string;
      projectId?: string;
      references?: TaskReference[];
      extensions?: ExtensionSelection;
      mcp?: McpSelection;
      plugins?: PluginSelection;
      agentProfiles?: AgentProfileSelection;
    }
  | { type: 'task.rename'; title: string }
  | { type: 'task.pin'; pinned: boolean }
  | { type: 'task.archive' }
  | { type: 'task.restore' }
  | { type: 'task.stop' }
  | { type: 'task.recover' }
  | {
      type: 'turn.continue';
      nodeId: string;
      prompt: string;
      references?: TaskReference[];
      extensions?: ExtensionSelection;
    }
  | {
      type: 'prompt.enqueue';
      nodeId: string;
      prompt: string;
      references?: TaskReference[];
      extensions?: ExtensionSelection;
    }
  | { type: 'prompt.cancel'; queueItemId: string }
  | { type: 'queue.pause' }
  | { type: 'queue.resume' }
  | { type: 'turn.interrupt'; turnId: string }
  | { type: 'turn.steer'; turnId: string; nodeId: string; prompt: string }
  | {
      type: 'goal.set';
      goalId: string;
      objective: string;
      budget: TaskGoalBudget;
      verification: { required: boolean; criteria: string[] };
    }
  | {
      type: 'goal.update';
      goalId: string;
      state?: TaskGoalState;
      reason?: string;
      budget?: { mode: 'replace'; limits: TaskGoalBudget };
      evidence?: GoalEvidenceInput;
      verification?: {
        status: 'pending' | 'verified' | 'failed';
        summary?: string;
        evidenceIds: string[];
      };
    }
  | {
      type: 'task.fork';
      childTaskId: string;
      baseTurnId: string;
      expectedHeadSeq: number;
      goalInheritance: TaskForkGoalInheritance;
      isolation?: TaskForkIsolation;
    }
  | {
      type: 'context.compact';
      contextRevisionId: string;
      baseContextRevisionId: string;
      expectedHeadSeq: number;
      summary: string;
      reason?: string;
      summarySourceEventSeq?: number;
    }
  | { type: 'approval.resolve'; requestId: string; optionId: string }
  | { type: 'approval.cancel'; requestId: string };

export type PromptQueueItemStatus =
  | 'queued'
  | 'admitted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export interface PromptQueueItemView {
  queueItemId: string;
  ordinal: number;
  position?: number;
  nodeId: string;
  prompt: string;
  promptSha256: string;
  referenceIds: string[];
  extensionInvocationIds: string[];
  extensionImplicit: 'allow' | 'deny';
  status: PromptQueueItemStatus;
  admittedTurnId?: string;
  createdByCommandId: string;
  createdAt: number;
  updatedAt: number;
}

export type NonTerminalTaskTurnStatus =
  | 'admitted'
  | 'dispatching'
  | 'running'
  | 'waiting_approval'
  | 'waiting_hook'
  | 'cancelling';

export type TerminalTaskTurnStatus = 'succeeded' | 'failed' | 'interrupted';

export type TaskTurnStatus = NonTerminalTaskTurnStatus | TerminalTaskTurnStatus;

export interface TaskTurnView {
  turnId: string;
  ordinal: number;
  queueItemId?: string;
  nodeId: string;
  generation: number;
  status: TaskTurnStatus;
  dispatchState: 'not_dispatched' | 'in_flight' | 'settled' | 'uncertain';
  promptSha256: string;
  provider?: string;
  model?: string;
  effort?: string;
  contextRevisionId?: string;
  goalId?: string;
  hookActivationId?: string;
  startSeq?: number;
  endSeq?: number;
  startedAt?: number;
  endedAt?: number;
  reason?: string;
}

export type TaskTurnSteerUnavailableReason =
  | 'steer_in_flight'
  | 'capability_not_advertised'
  | 'adapter_not_fail_closed';

export interface TaskTurnSteerTarget {
  turnId: string;
  nodeId: string;
  backend: ProviderId;
  sessionId: string;
  dispatchId: string;
  generation: number;
  mode: 'immediate' | 'unsupported';
  availability: 'ready' | 'busy' | 'unsupported';
  reason?: TaskTurnSteerUnavailableReason;
}

/** Present together only when a settled prompt hook changed adapter-bound bytes. */
export interface TaskTurnSteerEffectivePromptEvidence {
  hookActivationId?: string;
  effectivePromptSha256?: string;
  effectivePromptBytes?: number;
}

export interface TaskTurnSteerResult extends TaskTurnSteerEffectivePromptEvidence {
  turnId: string;
  nodeId: string;
  sessionId: string;
  effectId: string;
  promptSha256: string;
  promptBytes: number;
  outcome: 'injected';
  delivery: 'adapter_accepted';
}

export interface TaskControlView {
  protocol: typeof TASK_CONTROL_PROTOCOL;
  version: typeof TASK_CONTROL_VERSION;
  taskId: string;
  taskRevision: number;
  queue: {
    mode: 'running' | 'paused';
    admission: 'eligible' | 'paused' | 'blocked';
    reason?: string;
    queued: number;
    items: PromptQueueItemView[];
  };
  activeTurn?: TaskTurnView;
  hookBlock?: {
    activationId: string;
    event: PluginLifecycleEvent;
    reason: string;
    resolution: 'task_stop_only';
  };
  steerTargets: TaskTurnSteerTarget[];
  capabilities: {
    queueItemEdit: false;
    steerMode: 'immediate' | 'safe_boundary' | 'unsupported';
    interruptMode: 'turn_native' | 'session_cancel' | 'unsupported';
    sessionResume: 'native' | 'replay' | 'unsupported';
    goalMode: 'host_bound';
    goalAutoDrive: 'unsupported';
    forkModes: Array<'isolated_git_worktree'>;
    sharedWritableFork: false;
    contextCompaction: 'manual_fresh_replay' | 'unsupported';
    combinedRewind: false;
    hookResolution: 'task_stop_only';
  };
  updatedAt: number;
}

export interface PromptEnqueueResult {
  queueItemId: string;
  ordinal: number;
  position: number;
  status: 'queued';
  nodeId: string;
  promptSha256: string;
  referenceIds: string[];
  invocationIds: string[];
}

export interface TaskCommandEnvelope {
  protocol: typeof TASK_COMMAND_PROTOCOL;
  version: typeof TASK_COMMAND_VERSION;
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

export interface TaskCommandResult {
  protocol: typeof TASK_COMMAND_RESULT_PROTOCOL;
  version: typeof TASK_COMMAND_VERSION;
  commandId: string;
  taskId: string;
  intentType: TaskCommandIntent['type'];
  status: 'pending' | 'applied' | 'rejected';
  replayed: boolean;
  revisionBefore?: number;
  revisionAfter?: number;
  result?: unknown;
  error?: TaskCommandError;
}

export interface TaskCommandStatus extends TaskCommandResult {
  actor?: string;
  expectedRevision?: number;
  intent?: TaskCommandIntent;
  httpStatus?: number;
  createdAt?: string;
  completedAt?: string;
}

export type WsEvent =
  | {
      type: 'automation-origin';
      automationId: string;
      definitionRevision: number;
      occurrenceId: string;
      trigger: AutomationTrigger;
      scheduledFor: number;
      scheduledUtc: number;
      capturedAt: number;
      dispatchedAt?: number;
      targetKind: AutomationTargetInput['kind'];
      templateDigest: string;
      selectorDigest: string;
      taskSnapshotDigest: string;
      ts: number;
    }
  | {
      type: 'plugin-session-configuration';
      phase: 'prepared' | 'activated' | 'failed';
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
        kind: 'hook' | 'agent-profile';
        reason: TaskPluginSkippedReason;
      }>;
      capabilities: TaskPluginCapabilities;
      reason: string;
      ts: number;
    }
  | {
      type: 'hook-activation';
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
      resolution?: 'task_stop_only';
      reason: string;
      ts: number;
    }
  | {
      type: 'hook-run';
      phase: HookRunStatus;
      activationId: string;
      runId: string;
      frozenOrder: number;
      pluginId: string;
      revisionId: string;
      hookId: string;
      hookDefinitionDigest: string;
      executorIdentityDigest?: string;
      trust: 'trusted' | 'untrusted';
      required: boolean;
      inputSha256: string;
      inputBytes: number;
      stdoutSha256?: string;
      stdoutBytes?: number;
      stderrSha256?: string;
      stderrBytes?: number;
      outputAction?: PluginHookOutputAction;
      reason: string;
      ts: number;
    }
  | {
      type: 'hook-decision';
      activationId: string;
      event: PluginLifecycleEvent;
      subjectId: string;
      subjectSha256: string;
      outcome: HookDecisionOutcome;
      permission: HookDecisionEvidence['permission'];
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
      reducerVersion: 'spaghedag.hook-reducer/1';
      reason: string;
      ts: number;
    }
  | {
      type: 'prompt-queue';
      action: 'enqueued' | 'cancelled' | 'admitted';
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
      type: 'goal-state';
      goalId: string;
      state: TaskGoalState;
      previousState?: TaskGoalState;
      reason?: string;
      commandId?: string;
      budgetBlocked?: boolean;
      ts: number;
    }
  | {
      type: 'goal-evidence';
      goalId: string;
      evidenceId: string;
      kind: GoalEvidence['kind'];
      outcome: GoalEvidence['outcome'];
      summary: string;
      commandId: string;
      ts: number;
    }
  | {
      type: 'goal-verification';
      goalId: string;
      status: TaskGoalVerificationStatus;
      evidenceIds: string[];
      summary?: string;
      commandId: string;
      ts: number;
    }
  | {
      type: 'task-fork';
      action: 'created' | 'origin';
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
      type: 'context-revision';
      contextRevisionId: string;
      parentContextRevisionId?: string;
      action: 'created' | 'compacted' | 'forked' | 'activated';
      kind: TaskContextRevisionKind;
      sourceFromSeq: number;
      sourceToSeq: number;
      sourceSha256: string;
      commandId?: string;
      ts: number;
    }
  | {
      type: 'queue-state';
      mode: 'running' | 'paused';
      admission: 'eligible' | 'paused' | 'blocked';
      reason?: string;
      commandId: string;
      ts: number;
    }
  | {
      type: 'turn-state';
      turnId: string;
      queueItemId?: string;
      status: NonTerminalTaskTurnStatus;
      nodeId: string;
      contextRevisionId?: string;
      goalId?: string;
      ts: number;
    }
  | {
      type: 'turn-control';
      turnId: string;
      action: 'interrupt-requested' | 'interrupt-sent';
      commandId: string;
      ts: number;
    }
  | ({
      type: 'turn-control';
      turnId: string;
      commandId: string;
      nodeId: string;
      promptSha256: string;
      promptBytes: number;
      effectId: string;
      sessionId: string;
      backend: ProviderId;
      ts: number;
    } & (
      | { action: 'steer-prepared' }
      | ({ action: 'steer-dispatched' } & TaskTurnSteerEffectivePromptEvidence)
      | ({ action: 'steer-injected'; outcome: 'injected'; delivery: 'adapter_accepted' }
        & TaskTurnSteerEffectivePromptEvidence)
      | ({ action: 'steer-uncertain'; reason: string }
        & TaskTurnSteerEffectivePromptEvidence)
    ))
  | ({
      type: 'turn-control';
      turnId: string;
      commandId: string;
      nodeId: string;
      promptSha256: string;
      promptBytes: number;
      action: 'steer-rejected';
      effectId?: string;
      sessionId?: string;
      backend?: ProviderId;
      outcome?: 'promptRequired';
      reason: string;
      ts: number;
    } & TaskTurnSteerEffectivePromptEvidence)
  | {
      type: 'turn-end';
      turnId: string;
      queueItemId?: string;
      status: 'succeeded' | 'failed' | 'interrupted';
      reason?: string;
      finalOutput: string;
      totalUsage: { inputTokens: number; outputTokens: number };
      recoveryState: 'none' | 'unavailable' | 'recoverable' | 'needs_operator';
      ts: number;
    }
  | {
      type: 'node-start';
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      provider?: string;
      model?: string;
      effort?: string;
      laneActivationId?: string;
      agentProfileId?: string;
      agentProfileRevisionId?: string;
      agentProfileBindingDigest?: string;
      ts?: number;
    }
  | {
      type: 'agent-profile-bound';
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
      contextMode: 'fresh' | 'continued' | 'natively_resumed' | 'one_shot_fresh';
      provider: string;
      model: string;
      effort?: string;
      runtime: 'acp' | 'legacy';
      session: {
        kind: 'acp' | 'legacy';
        logicalSessionId: string;
        nativeSessionId?: string;
        generation?: number;
      };
      hostContextDigest: string;
      workspaceDigest: string;
      requiredExtensionIds: string[];
      requiredMcpServerIds: string[];
      requirementEnforcement: 'verified_subset';
      ambientRuntimeControl: 'controlled' | 'uncontrolled';
      phase: 'prepared';
      ts: number;
    }
  | {
      type: 'agent-lane-result';
      laneActivationId: string;
      nodeId: string;
      turnId: string;
      profileId: string;
      profileRevisionId: string;
      bindingDigest: string;
      provider: string;
      model: string;
      effort?: string;
      status: 'ok' | 'limit' | 'error';
      outputSha256: string;
      outputBytes: number;
      handoffSha256: string;
      handoffBytes: number;
      route: 'success' | 'failover' | 'terminal';
      edgeIds: string[];
      usage: Usage;
      usageKnown: { inputTokens: boolean; outputTokens: boolean };
      verificationStatus: 'execution_completed_unverified';
      durationMs: number;
      ts: number;
    }
  | { type: 'text'; nodeId: string; delta: string }
  | {
      type: 'agent-session';
      nodeId: string;
      backend: string;
      sessionId: string;
      resumed: boolean;
      protocolVersion: number;
      capabilities?: unknown;
      modes?: unknown;
      configOptions?: unknown;
    }
  | {
      /** Pre-dispatch plan; node/turn completion is the delivery outcome evidence. */
      type: 'reference-delivery';
      nodeId: string;
      referenceId: string;
      referenceType: TaskReference['type'];
      label?: string;
      provider: string;
      model: string;
      phase: 'prepared';
      mode:
        | 'native_image'
        | 'native_audio'
        | 'embedded_context'
        | 'resource_link'
        | 'text_fallback'
        | 'metadata_only';
      reason: string;
      truncated: boolean;
      ts: number;
    }
  | {
      /** Frozen instruction bundle prepared for one concrete model dispatch. */
      type: 'instruction-delivery';
      nodeId: string;
      provider: ProviderId;
      model: string;
      instructionIds: string[];
      digest: string;
      sourceCount: number;
      totalBytes: number;
      truncated: boolean;
      phase: 'prepared';
      reason: string;
      ts: number;
    }
  | {
      /** Bounded extension metadata prepared for one concrete provider dispatch. */
      type: 'extension-catalog-delivery';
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
      phase: 'prepared';
      reason: string;
      ambientRuntimeControl: 'controlled' | 'uncontrolled';
      ambientRuntimeReason: string;
      logicalPayloadSha256: string;
      providerEnvelopeVersion: string;
      ts: number;
    }
  | {
      /** Exact host-side skill/command preparation and delivery evidence. */
      type: 'extension-invocation';
      phase: 'prepared' | 'delivered' | 'completed' | 'failed';
      invocationId: string;
      extensionId: string;
      extensionKind: ExtensionKind;
      name: string;
      activation: 'explicit' | 'implicit';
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
      ambientRuntimeControl?: 'controlled' | 'uncontrolled';
      diagnostic?: ExtensionDiagnostic;
      ts: number;
    }
  | {
      /** Exact task-frozen MCP configuration presented to one ACP session. */
      type: 'mcp-session-configuration';
      phase: 'prepared' | 'adapter-accepted' | 'failed';
      nodeId: string;
      provider: ProviderId;
      sessionKey: string;
      catalogDigest: string;
      configurationDigest: string;
      serverIds: string[];
      servers: Array<{ serverId: string; name: string; transport: McpServerTransport }>;
      credentialState: 'available' | 'missing';
      missingEnvironmentVariables: string[];
      adapterSupport: { stdio: boolean; http: boolean; sse: boolean };
      healthClaim: 'configuration-only';
      resumed?: boolean;
      reason: string;
      ts: number;
    }
  | {
      /** `prepared` is durable intent/effect journaling; only `applied` proves settlement. */
      type: 'git-operation';
      operation: 'stage' | 'unstage' | 'discard' | 'commit' | 'restore-files';
      phase: 'prepared' | 'applied';
      commandId: string;
      effectId: string;
      actor: string;
      paths: string[];
      before: { headOid: string; indexTree: string; workspaceHash: string };
      after?: { headOid: string; indexTree: string; workspaceHash: string };
      safetyCheckpointId?: string;
      commitOid?: string;
      ts: number;
    }
  | {
      type: 'file-checkpoint';
      phase: 'applied';
      commandId: string;
      checkpointId: string;
      automatic: boolean;
      paths: string[];
      source: { headOid: string; indexTree: string; workspaceHash: string };
      ts: number;
    }
  | {
      type: 'agent-turn-start';
      nodeId: string;
      sessionId?: string;
      prompt: string;
      continued: boolean;
      ts: number;
    }
  | {
      type: 'agent-turn-end';
      nodeId: string;
      sessionId?: string;
      status: 'ok' | 'limit' | 'error';
      output: string;
      usage?: Usage;
      durationMs?: number;
      error?: string;
    }
  | { type: 'agent-thought'; nodeId: string; content: unknown }
  | { type: 'tool-call'; nodeId: string; sessionId: string; toolCall: unknown }
  | { type: 'tool-call-update'; nodeId: string; sessionId: string; update: unknown }
  | {
      type: 'terminal-output';
      nodeId: string;
      sessionId: string;
      terminalId: string;
      output: string;
      truncated: boolean;
      exitStatus?: { exitCode?: number | null; signal?: string | null } | null;
    }
  | { type: 'agent-plan'; nodeId: string; sessionId: string; plan: unknown }
  | {
      type: 'approval-request';
      nodeId: string;
      sessionId: string;
      requestId: string;
      toolCall: unknown;
      options: Array<{ optionId: string; name: string; kind: string }>;
    }
  | { type: 'approval-resolved'; nodeId: string; sessionId: string; requestId: string; optionId?: string; outcome: string }
  | {
      type: 'usage-update';
      nodeId: string;
      sessionId: string;
      used: number;
      size: number;
      cost?: { amount: number; currency: string };
    }
  | { type: 'agent-event'; nodeId: string; sessionId: string; eventType: string; payload: unknown }
  | { type: 'backend-log'; nodeId: string; backend: string; line: string }
  | { type: 'workspace'; nodeId: string; branchNodeId: string; isolation: string; path?: string; reason?: string }
  | { type: 'recovery'; runId: string; action: 'interrupted'; message: string; ts: number }
  | { type: 'classify'; nodeId: string; class: string; nextNodeId?: string }
  | {
      type: 'condition';
      nodeId: string;
      signal: string;
      value: string | number | boolean;
      result: boolean;
      branch: 'true' | 'false';
      nextNodeId?: string;
    }
  | {
      type: 'routing-value';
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
      type: 'route-decision';
      nodeId: string;
      mode: 'branch' | 'switch';
      value: unknown;
      branch: string;
      nextNodeId?: string;
      ts: number;
    }
  | {
      type: 'gate-evaluated';
      nodeId: string;
      planId?: string;
      conditionId?: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      assessment: RoutingAssessmentValue;
      ts: number;
    }
  | { type: 'model-fit-bound'; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; snapshot: RoutingModelFitSnapshot; ts: number }
  | { type: 'model-map-started'; nodeId: string; batchId: string; stage: 'plan' | 'propose' | 'judge' | 'verify'; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; candidates: Array<{ sourceItemId: string; provider: string; model: string; effort?: string }>; maxParallel: number; ts: number }
  | { type: 'model-map-result'; nodeId: string; batchId: string; resultId: string; sourceItemId: string; lane: number; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; provider: string; model: string; effort?: string; status: 'ok' | 'limit' | 'error'; outputTruncated: boolean; durationMs: number; error?: string; ts: number }
  | { type: 'examiner-selected'; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; selection: 'fixed' | 'least-cost-qualified'; stage: 'route' | 'plan' | 'propose' | 'judge' | 'execute' | 'verify'; provider: string; model: string; effort?: string; modelFitSnapshotId?: string; score?: number; reasons: string[]; alternatives: Array<{ provider: string; model: string; effort?: string; score: number; qualified: boolean; reason: string }>; costBasis: 'unavailable' | 'time-token-proxy'; costComparable: boolean; ts: number }
  | { type: 'synthesis-evaluated'; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; provider: string; model: string; effort?: string; synthesis: RoutingSynthesisValue; ts: number }
  | { type: 'examiner-evaluated'; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; provider: string; model: string; effort?: string; rubricSha256: string; passThreshold: number; assessment: RoutingAssessmentValue; ts: number }
  | { type: 'loop-plan-created'; nodeId: string; activationId?: string; iterationId?: string; loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>; plan: RoutingLoopPlanValue; ts: number }
  | {
      type: 'loop-plan-bound';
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
      type: 'loop-enter';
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
      type: 'loop-iteration';
      nodeId: string;
      loopId: string;
      activationId: string;
      phase: 'started' | 'completed';
      iteration: number;
      iterationId: string;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      ts: number;
    }
  | {
      type: 'loop-control';
      nodeId: string;
      action: 'next' | 'continue' | 'break';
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
      type: 'loop-state';
      nodeId: string;
      loopId: string;
      activationId: string;
      iterationId: string;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      phase: 'initialized' | 'committed' | 'finalized' | 'discarded';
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
      type: 'loop-exit';
      nodeId: string;
      loopId: string;
      activationId: string;
      exitId?: string;
      exitLabel?: string;
      outcome: 'complete' | 'return' | 'needs-operator' | 'unsupported' | 'exhausted' | 'error' | 'unwound';
      completedIterations: number;
      elapsedMs: number;
      loopStack: Array<{ loopId: string; iteration: number; iterationId: string }>;
      reason: string;
      ts: number;
    }
  | {
      type: 'memory-recall';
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
      type: 'model-experiment';
      nodeId: string;
      action: 'run' | 'skip';
      stage: 'plan' | 'execute' | 'verify';
      value: number;
      reason: string;
      candidates?: string[];
      comparisonEntryId?: string;
      ts: number;
    }
  | {
      type: 'knowledge-written';
      nodeId: string;
      entryId: string;
      kind: KnowledgeKind;
      title: string;
      action?: 'created' | 'updated';
      occurrenceCount?: number;
      successRate?: number;
      addendumAdded?: boolean;
      ts: number;
    }
  | {
      type: 'reflection';
      nodeId: string;
      action: 'run' | 'skip';
      observations: number;
      entries: number;
      reason: string;
      ts: number;
    }
  | {
      type: 'adaptive-decision';
      nodeId: string;
      stage: 'profile' | 'plan' | 'propose' | 'judge' | 'execute' | 'verify' | 'replan';
      wave: number;
      taskKind: string;
      complexity: number;
      parallel: boolean;
      selected?: {
        provider: string;
        model: string;
        effort?: string;
        effortReason?: string;
        score: number;
        reasons?: string[];
      };
      alternatives?: Array<{
        provider: string;
        model: string;
        effort?: string;
        effortReason?: string;
        score: number;
        reasons?: string[];
      }>;
      reason: string;
    }
  | {
      type: 'node-end';
      nodeId: string;
      activationId?: string;
      iterationId?: string;
      loopStack?: Array<{ loopId: string; iteration: number; iterationId: string }>;
      status: 'ok' | 'limit' | 'error';
      usage?: Usage;
      durationMs?: number;
      error?: string;
    }
  | { type: 'failover'; fromNodeId: string; toNodeId: string; reason: string }
  | { type: 'run-end'; status: 'ok' | 'error' | 'limit'; finalOutput?: string; totalUsage?: Usage };

export interface RunInfo {
  id: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  status?: string;
  prompt?: string;
  cwd?: string;
  projectId?: string;
  startedAt?: number | string;
  createdAt?: number | string;
  updatedAt?: number | string;
  graphId?: string;
  graphName?: string;
  instructions?: InstructionResolution;
  /** Immutable host-owned occurrence provenance for scheduled/manual automation tasks. */
  automation?: AutomationTaskProvenance;
  /** Optimistic concurrency cursor for v1 task commands. */
  revision?: number;
  [k: string]: unknown;
}

export interface RunQuery {
  q?: string;
  projectId?: string;
  archived?: boolean | 'all';
}

export type ProjectIsolation = 'shared' | 'git-worktree';
export type FlowEvolutionPolicy = 'manual' | 'tuned' | 'autonomous';

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  trust: 'trusted';
  trustedAt: number;
  defaultGraphId?: string;
  flowEvolution?: FlowEvolutionPolicy;
  flowStewardDueRuns?: number;
  flowStewardMaxAgeDays?: number;
  flowStewardCadenceHours?: number;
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

export interface AgentSessionInfo {
  key: string;
  runId: string;
  nodeId: string;
  backend: string;
  agentSessionId: string;
  cwd: string;
  status: 'idle' | 'running' | 'closed' | 'error';
  protocolVersion: number;
  capabilities?: unknown;
  createdAt: number;
  updatedAt: number;
}

export interface PendingApprovalInfo {
  requestId: string;
  runId: string;
  nodeId: string;
  sessionId: string;
  toolCall: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
  createdAt: number;
}

/** Ephemeral server PTY snapshot. Cursor counts raw server output characters. */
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
