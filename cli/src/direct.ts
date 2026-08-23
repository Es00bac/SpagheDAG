import type { Graph } from './types.js';

/**
 * Build the "Direct" single-model graph client-side (CONTRACT.md §Graph schema):
 * input → model → output, no failover edges.
 */
export function directGraph(
  provider: string,
  model: string,
  effort?: string,
  permissionPolicy: 'ask' | 'allow' | 'deny' | 'auto' = 'allow',
  browserMode: 'off' | 'headless' | 'headed' = 'off',
): Graph {
  return {
    id: 'direct',
    name: `Direct: ${provider}/${model}`,
    preset: {
      intent: 'direct',
      summary: 'Sends the task to exactly one selected model without automatic routing, comparison, verification, or reflection.',
      recommendedFor: 'Known-model experiments and quick work where you deliberately want full manual control.',
      cost: 'minimal',
      latency: 'fast',
      learning: 'off',
      stages: ['Selected model', 'Result'],
    },
    nodes: [
      { id: 'n1', type: 'input', label: 'Input', config: {}, position: { x: 0, y: 0 } },
      {
        id: 'n2',
        type: 'model',
        label: 'Model',
        config: {
          provider,
          model,
          runtime: provider === 'kimi-api' ? 'legacy' : 'acp',
          permissionPolicy,
          browserMode,
          ...(effort ? { effort } : {}),
          timeoutSec: 1800,
        },
        position: { x: 0, y: 120 },
      },
      { id: 'n3', type: 'output', label: 'Output', config: {}, position: { x: 0, y: 240 } },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', kind: 'success' },
      { id: 'e2', from: 'n2', to: 'n3', kind: 'success' },
    ],
  };
}

/** Parse "provider:model" (used by headless --model). Model may contain slashes/colons. */
export function parseModelSpec(spec: string): { provider: string; model: string } | null {
  const idx = spec.indexOf(':');
  if (idx <= 0 || idx === spec.length - 1) return null;
  return { provider: spec.slice(0, idx), model: spec.slice(idx + 1) };
}
