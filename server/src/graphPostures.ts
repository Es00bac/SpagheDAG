import type { Graph, GraphNode } from "./types.js";

/**
 * Postures scale a flow's conditional escalation machinery only. Provider,
 * model, permission policy, and runtime selection are deliberately outside
 * their reach, and no posture may sever the memory system: recall nodes stay
 * intact and only their recall scope may be tuned.
 */
export const POSTURE_PATCH_KEYS: ReadonlySet<string> = new Set([
  "modelExperiment.mode",
  "modelExperiment.maxCandidates",
  "modelExperiment.minValue",
  "modelExperiment.cooldownHours",
  "maxParallel",
  "maxWaves",
  "independentReview",
  "maxGoalContinuations",
  "timeoutSec",
  "rubricExaminer.passThreshold",
  "synthesisJudge.passThreshold",
  "effort",
  "loop.maxIterations",
  "reflection.everyObservations",
  "memoryRecall.scope",
]);

const POSTURE_LIMITS = { maxPostures: 8, maxPatchesPerPosture: 32, maxLabelBytes: 240, maxDescriptionBytes: 2_000 } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural posture validation; returns one message per problem found. */
export function validateGraphPostures(graph: Graph): string[] {
  const problems: string[] = [];
  const postures = graph.postures ?? [];
  if (postures.length === 0) return problems;
  if (postures.length > POSTURE_LIMITS.maxPostures) {
    problems.push(`a graph may declare at most ${POSTURE_LIMITS.maxPostures} postures`);
  }
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const ids = new Set<string>();
  for (const posture of postures) {
    if (!isPlainObject(posture) || typeof posture.id !== "string" || !posture.id.trim()) {
      problems.push("every posture requires a non-empty string id");
      continue;
    }
    if (ids.has(posture.id)) problems.push(`duplicate posture id "${posture.id}"`);
    ids.add(posture.id);
    if (typeof posture.label !== "string" || !posture.label.trim()
      || Buffer.byteLength(posture.label) > POSTURE_LIMITS.maxLabelBytes) {
      problems.push(`posture "${posture.id}" requires a bounded non-empty label`);
    }
    if (posture.description !== undefined
      && (typeof posture.description !== "string"
        || Buffer.byteLength(posture.description) > POSTURE_LIMITS.maxDescriptionBytes)) {
      problems.push(`posture "${posture.id}" description must be a bounded string`);
    }
    if (!Array.isArray(posture.patches)) {
      problems.push(`posture "${posture.id}" requires a patches array`);
      continue;
    }
    if (posture.patches.length > POSTURE_LIMITS.maxPatchesPerPosture) {
      problems.push(`posture "${posture.id}" exceeds ${POSTURE_LIMITS.maxPatchesPerPosture} patches`);
    }
    for (const patch of posture.patches) {
      if (!isPlainObject(patch) || typeof patch.nodeId !== "string") {
        problems.push(`posture "${posture.id}" contains a patch without a nodeId`);
        continue;
      }
      if (!nodeIds.has(patch.nodeId)) {
        problems.push(`posture "${posture.id}" patches unknown node "${patch.nodeId}"`);
      }
      if (!isPlainObject(patch.config) || Object.keys(patch.config).length === 0) {
        problems.push(`posture "${posture.id}" patch for "${patch.nodeId}" requires a non-empty config object`);
        continue;
      }
      for (const key of Object.keys(patch.config)) {
        if (!POSTURE_PATCH_KEYS.has(key)) {
          problems.push(`posture "${posture.id}" patches disallowed key "${key}" on "${patch.nodeId}"`);
        }
      }
    }
  }
  return problems;
}

export function mergeGraphConfigPatch(existing: GraphNode["config"], patch: Record<string, unknown>): GraphNode["config"] {
  const next: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    const dot = key.indexOf(".");
    if (dot <= 0) {
      next[key] = value;
      continue;
    }
    const holder = key.slice(0, dot);
    const leaf = key.slice(dot + 1);
    const current = next[holder];
    // Nested keys merge into the existing object; they never replace it, so a
    // posture tuning one examiner threshold cannot drop its rubric or policy.
    next[holder] = isPlainObject(current) ? { ...current, [leaf]: value } : { [leaf]: value };
  }
  return next as GraphNode["config"];
}

/**
 * Deterministically apply one declared posture. The input graph is never
 * mutated; the returned graph carries the concrete patched values so the
 * frozen task graph remains the evidence of what ran.
 */
export function applyGraphPosture(graph: Graph, postureId: string): Graph {
  const posture = (graph.postures ?? []).find((candidate) => candidate.id === postureId);
  if (!posture) {
    throw new Error(`unknown posture "${postureId}" for graph "${graph.id}"`);
  }
  if (posture.patches.length === 0) return graph;
  const patched = new Map(posture.patches.map((patch) => [patch.nodeId, patch.config]));
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const config = patched.get(node.id);
      return config ? { ...node, config: mergeGraphConfigPatch(node.config, config) } : node;
    }),
  };
}

/** Apply already-admitted knob patches without requiring them to be declared as a named posture. */
export function applyGraphConfigPatches(
  graph: Graph,
  patches: Array<{ nodeId: string; config: Record<string, unknown> }>,
): Graph {
  const byNode = new Map<string, Record<string, unknown>>();
  for (const patch of patches) {
    const current = byNode.get(patch.nodeId) ?? {};
    byNode.set(patch.nodeId, { ...current, ...patch.config });
  }
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const patch = byNode.get(node.id);
      return patch ? { ...node, config: mergeGraphConfigPatch(node.config, patch) } : node;
    }),
  };
}
