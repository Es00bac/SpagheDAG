import type {
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileDefinitionInput,
  AgentProfileDetailResource,
  AgentProfileNodeBinding,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionRecord,
  AgentProfileRevisionResource,
  AgentProfileSelection,
  ExtensionCatalog,
  FrozenTaskAgentProfileCatalog,
  FrozenTaskPluginCatalog,
  Graph,
  GraphNode,
  LegacyTaskAgentProfileCatalog,
  McpCatalog,
  ProviderInfo,
  RunRecord,
  TaskAgentProfileCatalogView,
} from "./types.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import { edgeChannel } from "./routingLanguage.js";
import { livePluginCatalog } from "./pluginRegistry.js";
import {
  executeAgentProfileRegistryCommand,
  getAgentProfileRegistryCommand,
  getAgentProfileRegistryRevision,
  getCommandIdDomains,
  getNativeAgentProfileEntry,
  getNativeAgentProfileRevision,
  getProject,
  listNativeAgentProfileEntries,
  listNativeAgentProfileRevisions,
} from "./store.js";
import {
  AGENT_PROFILE_CAPABILITIES,
  AGENT_PROFILE_ID_RE,
  AGENT_PROFILE_LIMITS,
  AGENT_PROFILE_REVISION_ID_RE,
  AgentProfileContractError,
  SHA256_RE,
  UUID_RE,
  materializeNativeAgentProfile,
  nativeProfileId,
  normalizeAgentProfileDefinition,
} from "./agentProfileParser.js";

const ACTOR_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new AgentProfileContractError("agent_profile_command_invalid", `${label} contains unsupported fields: ${unknown.sort().join(", ")}`);
  }
}

function actor(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value.trim(), "utf8") > 256
    || ACTOR_UNSAFE_RE.test(value.trim())) {
    throw new AgentProfileContractError("agent_profile_command_invalid", "actor must be a safe single-line string of at most 256 bytes");
  }
  return value.trim();
}

function profileId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_PROFILE_ID_RE.test(value)) {
    throw new AgentProfileContractError("agent_profile_id_invalid", "profileId must be agent_ followed by 64 lowercase hex characters");
  }
  return value;
}

function revisionId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_PROFILE_REVISION_ID_RE.test(value)) {
    throw new AgentProfileContractError("agent_profile_revision_id_invalid", "revisionId must be apr_ followed by 64 lowercase hex characters");
  }
  return value;
}

export function parseAgentProfileRegistryCommand(value: unknown): AgentProfileRegistryCommandEnvelope {
  if (!isRecord(value)) throw new AgentProfileContractError("agent_profile_command_invalid", "Agent profile command envelope is required");
  exactKeys(value, ["protocol", "version", "commandId", "expectedRevision", "actor", "intent"], "Agent profile command envelope");
  if (value.protocol !== "spaghedag.agent-profile-commands" || value.version !== 1) {
    throw new AgentProfileContractError("agent_profile_command_invalid", "Unsupported agent profile command protocol");
  }
  if (typeof value.commandId !== "string" || !UUID_RE.test(value.commandId)) {
    throw new AgentProfileContractError("agent_profile_command_invalid", "commandId must be a canonical lowercase UUID");
  }
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
    throw new AgentProfileContractError("agent_profile_command_invalid", "expectedRevision must be a non-negative safe integer");
  }
  if (!isRecord(value.intent) || typeof value.intent.type !== "string") {
    throw new AgentProfileContractError("agent_profile_command_invalid", "Agent profile command intent is required");
  }
  let intent: AgentProfileRegistryCommandEnvelope["intent"];
  if (value.intent.type === "agent-profile.create") {
    exactKeys(value.intent, ["type", "scope", "projectId", "enabled", "definition"], "agent-profile.create");
    if (value.intent.scope !== "user" && value.intent.scope !== "project") {
      throw new AgentProfileContractError("agent_profile_scope_invalid", "scope must be user or project");
    }
    if (typeof value.intent.enabled !== "boolean") {
      throw new AgentProfileContractError("agent_profile_command_invalid", "create requires enabled boolean");
    }
    const projectId = value.intent.projectId;
    if (value.intent.scope === "project" && (typeof projectId !== "string" || !projectId.trim())) {
      throw new AgentProfileContractError("agent_profile_scope_invalid", "Project profile requires projectId");
    }
    if (value.intent.scope === "user" && projectId !== undefined) {
      throw new AgentProfileContractError("agent_profile_scope_invalid", "User profile cannot carry projectId");
    }
    intent = {
      type: value.intent.type,
      scope: value.intent.scope,
      ...(typeof projectId === "string" ? { projectId: projectId.trim() } : {}),
      enabled: value.intent.enabled,
      definition: normalizeAgentProfileDefinition(value.intent.definition),
    };
  } else if (value.intent.type === "agent-profile.update") {
    exactKeys(value.intent, ["type", "profileId", "expectedProfileRevisionId", "definition"], "agent-profile.update");
    intent = {
      type: value.intent.type,
      profileId: profileId(value.intent.profileId),
      expectedProfileRevisionId: revisionId(value.intent.expectedProfileRevisionId),
      definition: normalizeAgentProfileDefinition(value.intent.definition),
    };
  } else if (value.intent.type === "agent-profile.set-enabled") {
    exactKeys(value.intent, ["type", "profileId", "expectedProfileRevisionId", "enabled"], "agent-profile.set-enabled");
    if (typeof value.intent.enabled !== "boolean") {
      throw new AgentProfileContractError("agent_profile_command_invalid", "set-enabled requires enabled boolean");
    }
    intent = {
      type: value.intent.type,
      profileId: profileId(value.intent.profileId),
      expectedProfileRevisionId: revisionId(value.intent.expectedProfileRevisionId),
      enabled: value.intent.enabled,
    };
  } else if (value.intent.type === "agent-profile.delete") {
    exactKeys(value.intent, ["type", "profileId", "expectedProfileRevisionId"], "agent-profile.delete");
    intent = {
      type: value.intent.type,
      profileId: profileId(value.intent.profileId),
      expectedProfileRevisionId: revisionId(value.intent.expectedProfileRevisionId),
    };
  } else {
    throw new AgentProfileContractError("agent_profile_command_invalid", "Unsupported agent profile command intent");
  }
  return {
    protocol: "spaghedag.agent-profile-commands",
    version: 1,
    commandId: value.commandId,
    expectedRevision: Number(value.expectedRevision),
    actor: actor(value.actor),
    intent,
  };
}

function pluginEntries(catalog: ReturnType<typeof livePluginCatalog>): AgentProfileCatalogEntry[] {
  const entries: AgentProfileCatalogEntry[] = [];
  for (const plugin of catalog.entries) {
    if (plugin.materialization.parserVersion !== "spaghedag.plugin-components/2") continue;
    for (const materialized of plugin.materialization.agentProfileDefinitions) {
      const profile = structuredClone(materialized.profile);
      entries.push({
        profileId: profile.profileId,
        scope: plugin.scope,
        ...(plugin.projectId ? { projectId: plugin.projectId } : {}),
        currentRevisionId: profile.revisionId,
        enabled: plugin.enabled && profile.availability === "available",
        mutable: false,
        sourceType: "plugin",
        revision: profile,
        createdAt: profile.createdAt,
        updatedAt: plugin.updatedAt,
      });
    }
  }
  return entries;
}

export function liveAgentProfileCatalog(projectId?: string, capturedAt = Date.now()): AgentProfileCatalog {
  const plugins = livePluginCatalog(projectId);
  const entries = [...listNativeAgentProfileEntries(projectId), ...pluginEntries(plugins)]
    .sort((left, right) => left.profileId.localeCompare(right.profileId));
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index - 1]!.profileId === entries[index]!.profileId) {
      throw new AgentProfileContractError("agent_profile_identity_conflict", "Agent profile stable ID is owned by multiple sources", 409);
    }
  }
  const revision = getAgentProfileRegistryRevision();
  const base = {
    protocol: "spaghedag.agent-profiles" as const,
    version: 1 as const,
    frozen: false as const,
    ...(projectId ? { projectId } : {}),
    revision,
    pluginCatalogDigest: plugins.digest,
    capturedAt,
    entries,
    enabledProfileIds: entries.filter((entry) => entry.enabled && entry.deletedAt === undefined
      && entry.revision.availability === "available").map((entry) => entry.profileId),
    capabilities: { ...AGENT_PROFILE_CAPABILITIES, mountedNodeTypes: [...AGENT_PROFILE_CAPABILITIES.mountedNodeTypes] as ["model", "review"] },
    limits: { ...AGENT_PROFILE_LIMITS },
  };
  return {
    ...base,
    digest: sha256(canonicalJson({
      domain: "spaghedag.agent-profile-catalog/1",
      revision,
      pluginCatalogDigest: plugins.digest,
      projectId: projectId ?? null,
      entries: entries.map((entry) => ({
        profileId: entry.profileId,
        currentRevisionId: entry.currentRevisionId,
        enabled: entry.enabled,
        scope: entry.scope,
        projectId: entry.projectId ?? null,
        sourceType: entry.sourceType,
        definitionDigest: entry.revision.definitionDigest,
        availability: entry.revision.availability,
      })),
    })),
  };
}

export function agentProfileDetailView(profileIdValue: string, projectId?: string): AgentProfileDetailResource {
  profileId(profileIdValue);
  const catalog = liveAgentProfileCatalog(projectId);
  const entry = catalog.entries.find((candidate) => candidate.profileId === profileIdValue);
  if (entry?.sourceType === "native") {
    return {
      protocol: "spaghedag.agent-profile",
      version: 1,
      catalogDigest: catalog.digest,
      installed: true,
      entry,
      revisions: listNativeAgentProfileRevisions(profileIdValue),
    };
  }
  if (entry) {
    return {
      protocol: "spaghedag.agent-profile",
      version: 1,
      catalogDigest: catalog.digest,
      installed: true,
      entry,
      revisions: [entry.revision],
    };
  }
  const native = getNativeAgentProfileEntry(profileIdValue);
  if (native?.sourceType === "native"
    && native.deletedAt !== undefined
    && (native.scope === "user" || native.projectId === projectId)) {
    return {
      protocol: "spaghedag.agent-profile",
      version: 1,
      catalogDigest: catalog.digest,
      installed: false,
      revisions: listNativeAgentProfileRevisions(profileIdValue),
    };
  }
  throw new AgentProfileContractError("agent_profile_not_found", "Agent profile not found", 404);
}

export function agentProfileRevisionView(
  profileIdValue: string,
  revisionIdValue: string,
  projectId?: string,
): AgentProfileRevisionResource {
  profileId(profileIdValue);
  revisionId(revisionIdValue);
  const detail = agentProfileDetailView(profileIdValue, projectId);
  const revision = detail.revisions.find((candidate) => candidate.revisionId === revisionIdValue);
  if (!revision) throw new AgentProfileContractError("agent_profile_revision_not_found", "Agent profile revision not found", 404);
  return {
    protocol: "spaghedag.agent-profile-revision",
    version: 1,
    catalogDigest: detail.catalogDigest,
    installed: detail.installed,
    current: detail.entry?.currentRevisionId === revisionIdValue,
    revision,
  };
}

export function getAgentProfileCommandResult(commandId: string): AgentProfileRegistryCommandResult | undefined {
  if (!UUID_RE.test(commandId)) throw new AgentProfileContractError("agent_profile_command_invalid", "commandId must be a canonical lowercase UUID");
  return getAgentProfileRegistryCommand(commandId)?.result;
}

export function applyAgentProfileRegistryCommand(
  envelope: AgentProfileRegistryCommandEnvelope,
  at = Date.now(),
): AgentProfileRegistryCommandResult {
  const prior = getAgentProfileRegistryCommand(envelope.commandId);
  if (prior) {
    if (prior.envelopeJson !== canonicalJson(envelope)) throw new AgentProfileContractError("agent_profile_command_id_conflict", "commandId is already bound to another agent profile command", 409);
    return { ...prior.result, replayed: true };
  }
  if (getCommandIdDomains(envelope.commandId).length > 0) {
    throw new AgentProfileContractError("agent_profile_command_domain_conflict", "commandId is already bound to another command domain", 409);
  }
  let prepared;
  if (envelope.intent.type === "agent-profile.create") {
    if (envelope.intent.scope === "project") {
      const project = getProject(envelope.intent.projectId!);
      if (!project || project.archived) throw new AgentProfileContractError("agent_profile_project_not_found", "Project profile requires an active trusted project", 404);
    }
    const id = nativeProfileId(envelope.commandId);
    prepared = {
      profileId: id,
      revision: materializeNativeAgentProfile({
        profileId: id,
        definition: envelope.intent.definition,
        scope: envelope.intent.scope,
        ...(envelope.intent.projectId ? { projectId: envelope.intent.projectId } : {}),
        commandId: envelope.commandId,
        at,
      }),
      maxRegistryProfiles: AGENT_PROFILE_LIMITS.maxRegistryProfiles,
    };
  } else if (envelope.intent.type === "agent-profile.update") {
    const existing = getNativeAgentProfileEntry(envelope.intent.profileId);
    if (existing?.sourceType === "native") {
      prepared = {
        profileId: existing.profileId,
        revision: materializeNativeAgentProfile({
          profileId: existing.profileId,
          definition: envelope.intent.definition,
          scope: existing.scope,
          ...(existing.projectId ? { projectId: existing.projectId } : {}),
          commandId: envelope.commandId,
          at,
        }),
        maxRegistryProfiles: AGENT_PROFILE_LIMITS.maxRegistryProfiles,
      };
    }
  }
  return executeAgentProfileRegistryCommand(envelope, prepared, at);
}

export function parseAgentProfileSelection(value: unknown): AgentProfileSelection | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new AgentProfileContractError("agent_profile_selection_invalid", "agentProfiles must be an object");
  exactKeys(value, ["expectedCatalogDigest"], "agentProfiles selection");
  if (typeof value.expectedCatalogDigest !== "string" || !SHA256_RE.test(value.expectedCatalogDigest)) {
    throw new AgentProfileContractError("agent_profile_catalog_digest_required", "agentProfiles.expectedCatalogDigest must be lowercase SHA-256");
  }
  return { expectedCatalogDigest: value.expectedCatalogDigest };
}

export function controlReachableNodeIds(graph: Graph): Set<string> {
  const input = graph.nodes.find((node) => node.type === "input");
  const reachable = new Set<string>();
  if (!input) return reachable;
  const queue = [input.id];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    for (const edge of graph.edges) {
      if (edge.from === current && edgeChannel(edge) === "control") queue.push(edge.to);
    }
  }
  return reachable;
}

function hasVisibleCandidateInput(graph: Graph, nodeId: string): boolean {
  return graph.edges.some((edge) => edge.to === nodeId && edgeChannel(edge) === "data" && edge.targetHandle === "candidate");
}

function selectedExtensionsForNode(node: GraphNode): Set<string> {
  return new Set(node.config.extensionIds ?? []);
}

function selectedMcpForNode(node: GraphNode, mcp: McpCatalog): Set<string> {
  const selected = new Set(mcp.selectedServerIds);
  const narrowing = node.config.mcpServers;
  if (!narrowing || narrowing.mode === "inherit") return selected;
  if (narrowing.mode === "none") return new Set();
  return new Set(narrowing.serverIds.filter((id) => selected.has(id)));
}

function confirmExactModel(definition: AgentProfileDefinitionInput, providers: ProviderInfo[]): void {
  const policy = definition.modelPolicy;
  if (policy.mode !== "exact") return;
  const provider = providers.find((candidate) => candidate.id === policy.provider);
  if (!provider?.configured || !provider.models.includes(policy.model)) {
    throw new AgentProfileContractError("agent_profile_model_unconfirmed", "Exact profile model is not confirmed by the configured adapter", 409);
  }
  if (policy.effort) {
    const modelProfile = provider.modelProfiles.find((candidate) => candidate.id === policy.model);
    const levels = modelProfile?.reasoningLevels ?? provider.reasoningLevels;
    if (!levels.includes(policy.effort)) {
      throw new AgentProfileContractError("agent_profile_effort_unconfirmed", "Exact profile effort is not confirmed for the configured model", 409);
    }
  }
}

export function resolveTaskAgentProfiles(input: {
  taskId: string;
  projectId?: string;
  graph: Graph;
  selection?: AgentProfileSelection;
  plugins: FrozenTaskPluginCatalog;
  extensions: ExtensionCatalog;
  mcp: McpCatalog;
  providers: ProviderInfo[];
  capturedAt?: number;
}): FrozenTaskAgentProfileCatalog | undefined {
  const reachable = controlReachableNodeIds(input.graph);
  const mounted = input.graph.nodes.filter((node) => reachable.has(node.id) && node.config.agentProfile);
  if (mounted.length === 0) return undefined;
  if (!input.selection) throw new AgentProfileContractError("agent_profile_catalog_digest_required", "Reachable agent profile mounts require agentProfiles.expectedCatalogDigest", 409);
  if (mounted.length > AGENT_PROFILE_LIMITS.maxSelectedProfiles) {
    throw new AgentProfileContractError("agent_profile_selection_limit", `A task may bind at most ${AGENT_PROFILE_LIMITS.maxSelectedProfiles} profiles`);
  }
  const live = liveAgentProfileCatalog(input.projectId);
  if (live.digest !== input.selection.expectedCatalogDigest) {
    throw new AgentProfileContractError("agent_profile_catalog_stale", "Agent profile catalog changed before task admission", 409);
  }
  const entries = new Map(live.entries.map((entry) => [entry.profileId, entry]));
  const extensionIds = new Set(input.extensions.entries.map((entry) => entry.id));
  const bindings: AgentProfileNodeBinding[] = [];
  // A graph may intentionally compare retained revisions of one logical
  // native profile, so revision identity is part of the frozen-set key.
  const profiles = new Map<string, AgentProfileRevisionRecord>();
  let totalInstructionBytes = 0;
  for (const node of mounted) {
    if (node.type !== "model" && node.type !== "review") {
      throw new AgentProfileContractError("agent_profile_node_unsupported", "Agent profiles may be mounted only on model or review nodes");
    }
    const ref = node.config.agentProfile!;
    if (!AGENT_PROFILE_ID_RE.test(ref.profileId) || !AGENT_PROFILE_REVISION_ID_RE.test(ref.revisionId)
      || !SHA256_RE.test(ref.definitionDigest)) {
      throw new AgentProfileContractError("agent_profile_reference_invalid", "Graph contains an invalid agent profile reference");
    }
    const entry = entries.get(ref.profileId);
    if (!entry || !entry.enabled || entry.deletedAt !== undefined) {
      throw new AgentProfileContractError("agent_profile_unavailable", "Mounted agent profile is missing, disabled, deleted, or outside project scope", 409);
    }
    const resolvedRevision = entry.currentRevisionId === ref.revisionId
      ? entry.revision
      : entry.sourceType === "native"
        ? getNativeAgentProfileRevision(entry.profileId, ref.revisionId)
        : undefined;
    if (!resolvedRevision || resolvedRevision.definitionDigest !== ref.definitionDigest) {
      throw new AgentProfileContractError("agent_profile_reference_stale", "Mounted agent profile revision or definition digest is unavailable", 409);
    }
    if (resolvedRevision.source.type === "native"
      && (resolvedRevision.source.scope !== entry.scope || resolvedRevision.source.projectId !== entry.projectId)) {
      throw new AgentProfileContractError("agent_profile_scope_changed", "Mounted historical profile revision changed ownership scope", 409);
    }
    if (resolvedRevision.availability !== "available") {
      throw new AgentProfileContractError("agent_profile_translation_unsupported", "Mounted plugin profile contains unsupported authority-bearing fields", 409);
    }
    const source = resolvedRevision.source;
    if (source.type === "plugin") {
      const selected = input.plugins.revisions.find((revision) => revision.pluginId === source.pluginId);
      if (!selected || selected.revisionId !== source.pluginRevisionId) {
        throw new AgentProfileContractError("agent_profile_plugin_not_selected", "Plugin-owned profile requires its exact plugin revision in task selection", 409);
      }
    }
    confirmExactModel(resolvedRevision.definition, input.providers);
    const policy = resolvedRevision.definition.modelPolicy;
    if (policy.mode === "exact") {
      if (hasVisibleCandidateInput(input.graph, node.id)) {
        throw new AgentProfileContractError("agent_profile_model_conflict", "Exact agent profile model cannot be combined with a visible candidate input", 409);
      }
      if ((node.config.provider && node.config.provider !== policy.provider)
        || (node.config.model && node.config.model !== policy.model)
        || (policy.effort && node.config.effort && node.config.effort !== policy.effort)) {
        throw new AgentProfileContractError("agent_profile_model_conflict", "Node model configuration conflicts with the exact agent profile model", 409);
      }
    } else if (!hasVisibleCandidateInput(input.graph, node.id)
      && (!node.config.provider || !node.config.model)) {
      throw new AgentProfileContractError(
        "agent_profile_model_route_unresolved",
        "Inherit-model profile requires an explicit node provider/model or visible candidate input",
        409,
      );
    }
    const nodeExtensionIds = selectedExtensionsForNode(node);
    for (const id of resolvedRevision.definition.requiredExtensionIds) {
      if (!extensionIds.has(id) || !nodeExtensionIds.has(id)) {
        throw new AgentProfileContractError("agent_profile_extension_requirement_missing", "Agent profile extension requirement is not mounted by the node", 409);
      }
    }
    const nodeMcpIds = selectedMcpForNode(node, input.mcp);
    for (const id of resolvedRevision.definition.requiredMcpServerIds) {
      if (!nodeMcpIds.has(id)) {
        throw new AgentProfileContractError("agent_profile_mcp_requirement_missing", "Agent profile MCP requirement is not selected and visible to the node", 409);
      }
    }
    const instructionBytes = Buffer.byteLength(resolvedRevision.definition.instructions, "utf8");
    totalInstructionBytes += instructionBytes;
    const bindingBase = {
      nodeId: node.id,
      profile: { ...ref },
      instructionSha256: sha256(resolvedRevision.definition.instructions),
      instructionBytes,
      promptDelivery: "ordered_prompt_prefix_v1" as const,
      modelPolicy: structuredClone(policy),
      requiredExtensionIds: [...resolvedRevision.definition.requiredExtensionIds],
      requiredMcpServerIds: [...resolvedRevision.definition.requiredMcpServerIds],
      requirementEnforcement: "verified_subset" as const,
      contextMode: "node_session" as const,
    };
    bindings.push({
      ...bindingBase,
      bindingDigest: sha256(canonicalJson({ domain: "spaghedag.agent-profile-binding/1", ...bindingBase })),
    });
    profiles.set(`${resolvedRevision.profileId}@${resolvedRevision.revisionId}`, structuredClone(resolvedRevision));
  }
  if (totalInstructionBytes > AGENT_PROFILE_LIMITS.maxTotalInstructionBytes) {
    throw new AgentProfileContractError("agent_profile_instruction_total_limit", "Selected agent profile instructions exceed the task total byte limit");
  }
  bindings.sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  const frozenProfiles = [...profiles.values()].sort((left, right) =>
    left.profileId.localeCompare(right.profileId) || left.revisionId.localeCompare(right.revisionId));
  const capturedAt = input.capturedAt ?? Date.now();
  const base = {
    protocol: "spaghedag.task-agent-profiles" as const,
    version: 1 as const,
    frozen: true as const,
    taskId: input.taskId,
    capturedAt,
    sourceCatalogDigest: live.digest,
    profiles: frozenProfiles,
    bindings,
    capabilities: { ...AGENT_PROFILE_CAPABILITIES, mountedNodeTypes: [...AGENT_PROFILE_CAPABILITIES.mountedNodeTypes] as ["model", "review"] },
    limits: { ...AGENT_PROFILE_LIMITS },
  };
  // The immutable task digest binds only the selected profile revisions and
  // node bindings. The live catalog digest remains provenance/CAS evidence,
  // but an unrelated profile mutation must not change equal selected bytes.
  const {
    taskId: _taskId,
    capturedAt: _capturedAt,
    sourceCatalogDigest: _sourceCatalogDigest,
    ...evidence
  } = base;
  return {
    ...base,
    digest: sha256(canonicalJson({ domain: "spaghedag.task-agent-profiles/1", ...evidence })),
  };
}

export function taskAgentProfileCatalogView(run: RunRecord): TaskAgentProfileCatalogView {
  if (run.agentProfiles) return {
    ...structuredClone(run.agentProfiles),
    taskId: run.id,
    frozen: true,
  };
  const base: Omit<LegacyTaskAgentProfileCatalog, "digest"> = {
    protocol: "spaghedag.task-agent-profiles",
    version: 1,
    frozen: false,
    taskId: run.id,
    capturedAt: run.startedAt,
    profiles: [],
    bindings: [],
    capabilities: { ...AGENT_PROFILE_CAPABILITIES, mountedNodeTypes: [...AGENT_PROFILE_CAPABILITIES.mountedNodeTypes] as ["model", "review"] },
    limits: { ...AGENT_PROFILE_LIMITS },
    reason: "legacy_snapshot_unavailable",
  };
  return { ...base, digest: sha256(canonicalJson({ domain: "spaghedag.task-agent-profiles-unavailable/1" })) };
}

// Dispatch-time revalidation must recompute every digest in the frozen tree,
// not merely compare stored digests to each other: a coherently rewritten
// local record keeps stored digests self-consistent while carrying forged
// definitions, model policies, or requirement sets.
function verifyFrozenSnapshotDigests(snapshot: FrozenTaskAgentProfileCatalog): void {
  const {
    taskId: _taskId,
    capturedAt: _capturedAt,
    sourceCatalogDigest: _sourceCatalogDigest,
    digest,
    ...evidence
  } = snapshot;
  if (sha256(canonicalJson({ domain: "spaghedag.task-agent-profiles/1", ...evidence })) !== digest) {
    throw new AgentProfileContractError("agent_profile_snapshot_corrupt", "Frozen agent profile snapshot digest failed integrity verification", 409);
  }
  for (const profile of snapshot.profiles) {
    if (sha256(canonicalJson(profile.definition)) !== profile.definitionDigest) {
      throw new AgentProfileContractError("agent_profile_snapshot_corrupt", "Frozen agent profile definition digest failed integrity verification", 409);
    }
  }
  for (const binding of snapshot.bindings) {
    const { bindingDigest, ...bindingBase } = binding;
    if (sha256(canonicalJson({ domain: "spaghedag.agent-profile-binding/1", ...bindingBase })) !== bindingDigest) {
      throw new AgentProfileContractError("agent_profile_snapshot_corrupt", "Frozen agent profile binding digest failed integrity verification", 409);
    }
  }
}

export function bindingForNode(run: RunRecord, nodeId: string): {
  binding: AgentProfileNodeBinding;
  profile: AgentProfileRevisionRecord;
} | undefined {
  const snapshot = run.agentProfiles;
  if (!snapshot || run.agentProfileDigest !== snapshot.digest) return undefined;
  verifyFrozenSnapshotDigests(snapshot);
  const binding = snapshot.bindings.find((candidate) => candidate.nodeId === nodeId);
  if (!binding) return undefined;
  const profile = snapshot.profiles.find((candidate) => candidate.profileId === binding.profile.profileId
    && candidate.revisionId === binding.profile.revisionId
    && candidate.definitionDigest === binding.profile.definitionDigest);
  if (!profile) throw new AgentProfileContractError("agent_profile_snapshot_corrupt", "Frozen agent profile binding is corrupt", 409);
  if (sha256(profile.definition.instructions) !== binding.instructionSha256
    || Buffer.byteLength(profile.definition.instructions, "utf8") !== binding.instructionBytes) {
    throw new AgentProfileContractError("agent_profile_snapshot_corrupt", "Frozen agent profile instruction bytes failed integrity verification", 409);
  }
  return { binding, profile };
}

export function applyAgentProfilePrompt(run: RunRecord, nodeId: string, delegatedPrompt: string): {
  prompt: string;
  binding: AgentProfileNodeBinding;
  profile: AgentProfileRevisionRecord;
  delegatedInputSha256: string;
  delegatedInputBytes: number;
  effectivePromptSha256: string;
  effectivePromptBytes: number;
  deliveryDigest: string;
} | undefined {
  const resolved = bindingForNode(run, nodeId);
  if (!resolved) return undefined;
  const prompt = [
    `[SpagheDAG reusable agent profile ${resolved.profile.profileId}@${resolved.profile.revisionId}]`,
    resolved.profile.definition.instructions,
    "[Delegated task input]",
    delegatedPrompt,
  ].join("\n\n");
  const delegatedInputSha256 = sha256(delegatedPrompt);
  const delegatedInputBytes = Buffer.byteLength(delegatedPrompt, "utf8");
  const effectivePromptSha256 = sha256(prompt);
  const effectivePromptBytes = Buffer.byteLength(prompt, "utf8");
  return {
    prompt,
    ...resolved,
    delegatedInputSha256,
    delegatedInputBytes,
    effectivePromptSha256,
    effectivePromptBytes,
    deliveryDigest: sha256(canonicalJson({
      domain: "spaghedag.agent-profile-delivery/1",
      bindingDigest: resolved.binding.bindingDigest,
      order: ["profile_instructions", "delegated_task_input"],
      instructionSha256: resolved.binding.instructionSha256,
      delegatedInputSha256,
      effectivePromptSha256,
    })),
  };
}

export function effectiveProfileModel(
  node: GraphNode,
  profile: AgentProfileRevisionRecord | undefined,
  visible?: { provider: GraphNode["config"]["provider"]; model: string; effort?: string },
): { provider?: GraphNode["config"]["provider"]; model?: string; effort?: string } {
  if (profile?.definition.modelPolicy.mode === "exact") {
    return {
      provider: profile.definition.modelPolicy.provider,
      model: profile.definition.modelPolicy.model,
      ...(profile.definition.modelPolicy.effort
        ? { effort: profile.definition.modelPolicy.effort }
        : node.config.effort ? { effort: node.config.effort } : {}),
    };
  }
  return {
    provider: visible?.provider ?? node.config.provider,
    model: visible?.model ?? node.config.model,
    ...(visible?.effort ?? node.config.effort ? { effort: visible?.effort ?? node.config.effort } : {}),
  };
}

export function nativeRevisionForAudit(profileIdValue: string, revisionIdValue: string): AgentProfileRevisionRecord | undefined {
  return getNativeAgentProfileRevision(profileIdValue, revisionIdValue);
}
