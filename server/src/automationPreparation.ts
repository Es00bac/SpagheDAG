import crypto from "node:crypto";
import fs from "node:fs";
import type {
  AutomationDefinition,
  AutomationFrozenDigests,
  AutomationFrozenLaunchSnapshot,
  AutomationReferenceInput,
  AutomationSafetyProof,
  AutomationWorkspaceIdentity,
  Graph,
  TaskReferenceInput,
} from "./types.js";
import type { PreparedAutomationDefinition } from "./durableStore.js";
import type { ParsedAutomationDefinition } from "./automationCommands.js";
import { nextAutomationOccurrence } from "./automationSchedule.js";
import { getActiveTaskContext, getGraph, getProject, getRun } from "./store.js";
import { resolveInstructionResolution } from "./instructions.js";
import {
  composeExtensionCatalog,
  resolveExtensionCatalog,
  resolveExtensionInvocations,
  resolveGraphExtensionInvocations,
} from "./extensions.js";
import { resolveTaskMcpCatalog } from "./mcpRegistry.js";
import { resolveTaskPlugins } from "./pluginRegistry.js";
import { resolveTaskReferences } from "./taskReferences.js";
import { canonicalJson, sha256 } from "./runtimeJournal.js";
import { validateRoutingGraph } from "./routingLanguage.js";
import { controlReachableNodeIds } from "./agentProfiles.js";

const PROVIDER_DISPATCH_NODE_TYPES = new Set([
  "adaptive",
  "classify",
  "model",
  "review",
  "rubric-examiner",
  "synthesis-judge",
  "model-map",
  "model-experiment",
  "reflection",
]);

export function captureAutomationWorkspaceIdentity(root: string): AutomationWorkspaceIdentity {
  const canonical = fs.realpathSync(root);
  const link = fs.lstatSync(root);
  const stat = fs.statSync(root);
  if (canonical !== root || link.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("automation_project_root_changed");
  }
  return { device: String(stat.dev), inode: String(stat.ino) };
}

export function automationWorkspaceIdentityMatches(
  root: string,
  expected: AutomationWorkspaceIdentity,
): boolean {
  try {
    return canonicalJson(captureAutomationWorkspaceIdentity(root)) === canonicalJson(expected);
  } catch {
    return false;
  }
}

function deterministicUuid(...parts: string[]): string {
  const hex = sha256(canonicalJson(parts)).slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function validGraph(value: unknown): value is Graph {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const graph = value as Partial<Graph>;
  return typeof graph.id === "string"
    && typeof graph.name === "string"
    && Array.isArray(graph.nodes)
    && Array.isArray(graph.edges);
}

function automationReferenceInputs(
  references: AutomationReferenceInput[] | undefined,
  capture: AutomationReferenceInput["capture"],
  automationId: string,
  commandId: string,
): TaskReferenceInput[] {
  return (references ?? [])
    .filter((reference) => reference.capture === capture)
    .map((reference) => {
      const { capture: _capture, ...input } = reference;
      return {
        ...input,
        id: deterministicUuid("automation-reference", automationId, commandId, reference.id),
      } as TaskReferenceInput;
    });
}

function recordUnsafe(
  forbidden: Set<AutomationSafetyProof["forbiddenCapabilities"][number]>,
  reasons: string[],
  capability: AutomationSafetyProof["forbiddenCapabilities"][number],
  reason: string,
): void {
  forbidden.add(capability);
  if (reasons.length < 20) reasons.push(reason);
}

function inspectProviderNodeSafety(
  node: Graph["nodes"][number],
  forbidden: Set<AutomationSafetyProof["forbiddenCapabilities"][number]>,
  reasons: string[],
): void {
  if (node.config.sessionMode !== undefined) {
    recordUnsafe(forbidden, reasons, "unknown_runtime", `${node.id}:explicit_session_mode`);
  }
  // Adaptive/model-bearing nodes can dynamically decide that a prompt needs a
  // browser. In that path an omitted mode defaults to headless, so only an
  // explicit `off` is a V1 unattended-safe browser ceiling.
  if (node.config.browserMode !== "off") {
    recordUnsafe(forbidden, reasons, "browser", `${node.id}:browser_not_forced_off`);
  }
  if (node.config.runtime !== "acp") {
    recordUnsafe(forbidden, reasons, "unknown_runtime", `${node.id}:runtime_not_acp`);
  }
  if (node.config.permissionPolicy === "allow") {
    recordUnsafe(forbidden, reasons, "write", `${node.id}:permission_allow`);
  } else if (node.config.permissionPolicy !== "deny") {
    recordUnsafe(forbidden, reasons, "approval", `${node.id}:permission_not_deny`);
  }
}

export function automationSafetyProof(graph: Graph): AutomationSafetyProof {
  const forbidden = new Set<AutomationSafetyProof["forbiddenCapabilities"][number]>();
  const reasons: string[] = [];
  for (const diagnostic of validateRoutingGraph(graph).filter((item) => item.severity === "error")) {
    recordUnsafe(forbidden, reasons, "unknown_runtime", `graph:${diagnostic.code}`);
  }
  for (const node of graph.nodes) {
    if (node.type === "fanout" && node.config.workspaceIsolation === "git-worktree") {
      recordUnsafe(forbidden, reasons, "write", `${node.id}:fanout_git_worktree`);
    }
    if (node.type === "memory-write") {
      recordUnsafe(forbidden, reasons, "write", `${node.id}:memory_write`);
    }
    if (node.config.mcpServers && node.config.mcpServers.mode !== "none") {
      recordUnsafe(forbidden, reasons, "mcp", `${node.id}:mcp`);
    }
    if (!PROVIDER_DISPATCH_NODE_TYPES.has(node.type)) continue;
    inspectProviderNodeSafety(node, forbidden, reasons);
  }
  const forbiddenCapabilities = [...forbidden].sort();
  return {
    verdict: "effect_free_read_only",
    policyVersion: "automation-v1",
    graphDigest: sha256(canonicalJson(graph)),
    forbiddenCapabilities,
    reasons,
  };
}

export function automationExistingTaskSafetyProof(input: {
  graph: Graph;
  nodeId: string;
  selectedMcpServerIds?: string[];
}): AutomationSafetyProof {
  const node = input.graph.nodes.find((candidate) => candidate.id === input.nodeId);
  const forbidden = new Set<AutomationSafetyProof["forbiddenCapabilities"][number]>();
  const reasons: string[] = [];
  if (!node || !PROVIDER_DISPATCH_NODE_TYPES.has(node.type)) {
    recordUnsafe(forbidden, reasons, "unknown_runtime", `${input.nodeId}:provider_node_unavailable`);
  } else {
    inspectProviderNodeSafety(node, forbidden, reasons);
    const selected = new Set(input.selectedMcpServerIds ?? []);
    const effectiveMcp = node.config.mcpServers?.mode === "none"
      ? []
      : node.config.mcpServers?.mode === "explicit"
        ? node.config.mcpServers.serverIds.filter((serverId) => selected.has(serverId))
        : [...selected];
    if (effectiveMcp.length > 0) {
      recordUnsafe(forbidden, reasons, "mcp", `${node.id}:effective_mcp`);
    }
  }
  return {
    verdict: "effect_free_read_only",
    policyVersion: "automation-v1",
    graphDigest: sha256(canonicalJson(input.graph)),
    forbiddenCapabilities: [...forbidden].sort(),
    reasons,
  };
}

function frozenDigests(input: Omit<AutomationFrozenDigests, "templateDigest">, definition: AutomationDefinition): AutomationFrozenDigests {
  return {
    ...input,
    templateDigest: sha256(canonicalJson({ definition, frozen: input })),
  };
}

function nextPreparedFire(definition: AutomationDefinition, captureStartedAt: number): number | undefined {
  const completedAt = Math.max(captureStartedAt, Date.now());
  const next = nextAutomationOccurrence(definition.schedule, completedAt)?.scheduledFor;
  if (definition.schedule.kind === "at" && next === undefined) {
    throw new Error("automation_schedule_at_elapsed_during_preparation");
  }
  return next;
}

export function prepareAutomationDefinition(input: {
  automationId: string;
  commandId: string;
  parsed: ParsedAutomationDefinition;
  at?: number;
}): PreparedAutomationDefinition {
  const captureStartedAt = input.at ?? Date.now();
  const target = input.parsed.target;
  if (target.kind === "fresh_task") {
    const project = getProject(target.projectId);
    if (!project || project.archived) throw new Error("automation_project_unavailable");
    const canonicalRoot = fs.realpathSync(project.root);
    const workspaceIdentity = captureAutomationWorkspaceIdentity(project.root);
    const graph = target.graph
      ? structuredClone(target.graph)
      : getGraph(target.graphId ?? project.defaultGraphId ?? "direct");
    if (!graph || !validGraph(graph)) throw new Error("automation_graph_unavailable");
    const diagnostics = validateRoutingGraph(graph).filter((item) => item.severity === "error");
    if (diagnostics.length > 0) {
      throw new Error(`automation_graph_invalid:${diagnostics.map((item) => item.code).join(",")}`);
    }
    const reachable = controlReachableNodeIds(graph);
    if (graph.nodes.some((node) => reachable.has(node.id) && node.config.agentProfile !== undefined)) {
      throw new Error("automation_agent_profile_unsupported");
    }
    const proof = automationSafetyProof(graph);
    if (proof.forbiddenCapabilities.length > 0) {
      throw new Error(`automation_unattended_graph_unsafe:${proof.forbiddenCapabilities.join(",")}`);
    }
    const instructions = resolveInstructionResolution({ cwd: canonicalRoot });
    const baseExtensions = resolveExtensionCatalog({
      cwd: canonicalRoot,
      taskId: input.automationId,
      frozen: true,
      projectTrusted: true,
      workspaceLabel: project.name,
    });
    const plugins = resolveTaskPlugins({
      taskId: input.automationId,
      projectId: project.id,
      selection: target.plugins ?? { mode: "none" },
      capturedAt: captureStartedAt,
    });
    if (plugins.catalog.hooks.entries.some((entry) => entry.support === "ready")) {
      throw new Error("automation_unattended_hooks_unsupported");
    }
    const extensions = composeExtensionCatalog(
      baseExtensions,
      plugins.extensionDefinitions,
      input.automationId,
      captureStartedAt,
    );
    if (target.extensions?.expectedCatalogDigest
      && target.extensions.expectedCatalogDigest !== baseExtensions.digest) {
      throw new Error("automation_extension_catalog_changed");
    }
    const extensionSelection = target.extensions
      ? { ...target.extensions, expectedCatalogDigest: undefined }
      : undefined;
    const extensionInvocations = resolveExtensionInvocations({
      catalog: extensions,
      prompt: target.prompt,
      associationId: input.commandId,
      selection: extensionSelection,
    });
    const graphExtensions = resolveGraphExtensionInvocations({
      catalog: extensions,
      graph,
      prompt: target.prompt,
      taskId: input.automationId,
      turnId: input.commandId,
    });
    const mcp = resolveTaskMcpCatalog({
      taskId: input.automationId,
      projectId: project.id,
      selection: target.mcp ?? { mode: "none" },
      graph,
      pluginEntries: plugins.mcpEntries,
    });
    if (mcp.selectedServerIds.length > 0) throw new Error("automation_unattended_mcp_unsupported");
    const staticReferences = resolveTaskReferences({
      taskId: input.automationId,
      cwd: canonicalRoot,
      projectId: project.id,
      association: { associationId: input.commandId, kind: "task_start", commandId: input.commandId },
    }, automationReferenceInputs(target.references, "at_definition", input.automationId, input.commandId), {
      persist: false,
    });
    const mutableReferences = (target.references ?? []).filter((reference) => reference.capture === "at_occurrence");
    const normalizedTarget = { ...target, workspace: target.workspace ?? { mode: "shared_read_only" as const } };
    const definition: AutomationDefinition = { ...input.parsed, target: normalizedTarget };
    const baseDigests = {
      projectBindingDigest: sha256(canonicalJson({ projectId: project.id, root: canonicalRoot, workspaceIdentity })),
      graphDigest: sha256(canonicalJson(graph)),
      instructionDigest: instructions.digest,
      extensionDigest: extensions.digest,
      mcpDigest: mcp.digest,
      pluginDigest: plugins.catalog.digest,
      staticReferenceDigest: sha256(canonicalJson(staticReferences)),
      mutableReferencePolicyDigest: sha256(canonicalJson(mutableReferences)),
      effectFreeProofDigest: sha256(canonicalJson(proof)),
    };
    const digests = frozenDigests(baseDigests, definition);
    const capturedAt = Date.now();
    const snapshot: AutomationFrozenLaunchSnapshot = {
      targetKind: "fresh_task",
      target: normalizedTarget,
      digests,
      capturedAt,
      freshTask: {
        projectId: project.id,
        projectRoot: canonicalRoot,
        workspaceIdentity,
        projectTrustedAt: project.updatedAt,
        graph,
        instructions,
        extensions,
        extensionInvocations: [...extensionInvocations, ...graphExtensions.invocations],
        graphExtensionInvocationIds: graphExtensions.byNode,
        mcp,
        plugins: plugins.catalog,
        staticReferences,
        mutableReferences,
        safetyProof: proof,
      },
    };
    return {
      definition,
      snapshot,
      nextFireAt: nextPreparedFire(definition, captureStartedAt),
    };
  }

  const run = getRun(target.taskId);
  if (!run || run.archived || !run.projectId || !run.cwd) throw new Error("automation_existing_task_unavailable");
  if (run.agentProfiles?.bindings.length) throw new Error("automation_agent_profile_unsupported");
  if (run.plugins?.hooks.entries.some((entry) => entry.support === "ready")) {
    throw new Error("automation_unattended_hooks_unsupported");
  }
  const node = run.graph.nodes.find((candidate) => candidate.id === target.nodeId);
  if (!node
    || !PROVIDER_DISPATCH_NODE_TYPES.has(node.type)
    || node.config.runtime !== "acp") {
    throw new Error("automation_existing_task_node_unavailable");
  }
  const project = getProject(run.projectId);
  if (!project || project.archived) throw new Error("automation_project_unavailable");
  const canonicalRoot = fs.realpathSync(run.cwd);
  const workspaceIdentity = captureAutomationWorkspaceIdentity(run.cwd);
  const proof = automationExistingTaskSafetyProof({
    graph: run.graph,
    nodeId: node.id,
    selectedMcpServerIds: run.mcp?.selectedServerIds,
  });
  if (proof.forbiddenCapabilities.length > 0) {
    throw new Error(`automation_unattended_existing_task_unsafe:${proof.forbiddenCapabilities.join(",")}`);
  }
  const staticReferences = resolveTaskReferences({
    taskId: input.automationId,
    cwd: canonicalRoot,
    projectId: project.id,
    association: { associationId: input.commandId, kind: "task_start", commandId: input.commandId },
  }, automationReferenceInputs(target.references, "at_definition", input.automationId, input.commandId), {
    persist: false,
  });
  const mutableReferences = (target.references ?? []).filter((reference) => reference.capture === "at_occurrence");
  if (target.extensions?.expectedCatalogDigest
    && target.extensions.expectedCatalogDigest !== run.extensions?.digest) {
    throw new Error("automation_extension_catalog_changed");
  }
  const normalizedTarget = { ...target, projectId: project.id };
  const definition: AutomationDefinition = { ...input.parsed, target: normalizedTarget };
  const context = getActiveTaskContext(run.id);
  const baseDigests = {
    projectBindingDigest: sha256(canonicalJson({ projectId: project.id, root: canonicalRoot, workspaceIdentity })),
    graphDigest: sha256(canonicalJson(run.graph)),
    instructionDigest: run.instructions?.digest,
    extensionDigest: run.extensions?.digest,
    mcpDigest: run.mcp?.digest,
    pluginDigest: run.plugins?.digest,
    staticReferenceDigest: sha256(canonicalJson(staticReferences)),
    mutableReferencePolicyDigest: sha256(canonicalJson(mutableReferences)),
    effectFreeProofDigest: sha256(canonicalJson(proof)),
  };
  const digests = frozenDigests(baseDigests, definition);
  const capturedAt = Date.now();
  return {
    definition,
    snapshot: {
      targetKind: "existing_task",
      target: normalizedTarget,
      digests,
      capturedAt,
      existingTask: {
        taskId: run.id,
        projectId: project.id,
        nodeId: node.id,
        taskRevision: run.revision ?? 0,
        workspaceRoot: canonicalRoot,
        workspaceIdentity,
        ...(context ? { contextRevisionId: context.contextRevisionId } : {}),
        staticReferences,
        mutableReferences,
        ...(target.extensions ? { extensions: target.extensions } : {}),
        safetyProof: proof,
      },
    },
    nextFireAt: nextPreparedFire(definition, captureStartedAt),
  };
}

export function automationTaskSnapshotDigest(input: {
  revision: AutomationFrozenLaunchSnapshot;
  occurrenceId: string;
  mutableReferences: unknown;
  /** Admission-time dynamic boundary for existing-task targets. */
  dispatchBinding?: {
    taskRevision: number;
    contextRevisionId: string;
  };
}): string {
  return crypto.createHash("sha256").update(canonicalJson({
    templateDigest: input.revision.digests.templateDigest,
    occurrenceId: input.occurrenceId,
    mutableReferences: input.mutableReferences,
    ...(input.dispatchBinding ? { dispatchBinding: input.dispatchBinding } : {}),
  })).digest("hex");
}
