import type { Graph, GraphNode } from "./types";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeConfig(existing: GraphNode["config"], patch: Record<string, unknown>): GraphNode["config"] {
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
    // Mirrors server/src/graphPostures.ts: nested keys merge into the
    // existing object so one tuned knob never drops its siblings.
    next[holder] = isPlainObject(current) ? { ...current, [leaf]: value } : { [leaf]: value };
  }
  return next as GraphNode["config"];
}

/**
 * Client-side twin of the server's posture application. The composer applies
 * the selected posture to the graph it sends in the run body — the full
 * patched graph remains the contract — and postureId rides along as
 * provenance.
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
      return config ? { ...node, config: mergeConfig(node.config, config) } : node;
    }),
  };
}

export function graphPosture(graph: Graph | undefined, postureId: string | undefined) {
  if (!graph || !postureId) return undefined;
  return graph.postures?.find((candidate) => candidate.id === postureId);
}
