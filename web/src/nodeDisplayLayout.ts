import type { AppNode } from "./graph";

// Authored templates predate the always-visible operational contract. These
// factors expand only the canvas presentation grid; graph JSON keeps its
// original semantic coordinates and loop dimensions.
export const NODE_LEGIBILITY_LAYOUT = { x: 1.12, y: 1.7 } as const;

export interface CanvasPoint {
  x: number;
  y: number;
}

export function displayPosition(position: CanvasPoint): CanvasPoint {
  return {
    x: position.x * NODE_LEGIBILITY_LAYOUT.x,
    y: position.y * NODE_LEGIBILITY_LAYOUT.y,
  };
}

export function authoredPosition(position: CanvasPoint): CanvasPoint {
  return {
    x: position.x / NODE_LEGIBILITY_LAYOUT.x,
    y: position.y / NODE_LEGIBILITY_LAYOUT.y,
  };
}

function numericDimension(value: string | number | undefined, factor: number): string | number | undefined {
  return typeof value === "number" ? value * factor : value;
}

export function displayFlowNode(node: AppNode): AppNode {
  // Lexical loop membership is explicit in parentLoopId/parentId. Keeping the
  // visual parent preserves nested movement and coordinates, while disabling
  // extent clamping prevents React Flow from collapsing a newly measured,
  // taller operational card against a parent's stale initialization bounds.
  const scope = node.parentId ? { extent: undefined, expandParent: false } as const : {};
  if (node.type !== "loop-region") {
    return { ...node, ...scope, position: displayPosition(node.position) };
  }
  return {
    ...node,
    ...scope,
    position: displayPosition(node.position),
    style: {
      ...node.style,
      width: numericDimension(node.style?.width ?? node.data.node.size?.width ?? 600, NODE_LEGIBILITY_LAYOUT.x),
      height: numericDimension(node.style?.height ?? node.data.node.size?.height ?? 420, NODE_LEGIBILITY_LAYOUT.y),
    },
  };
}

export function displayFlowNodes(nodes: AppNode[]): AppNode[] {
  return nodes.map(displayFlowNode);
}

export function authoredFlowNode(node: AppNode): AppNode {
  if (node.type !== "loop-region") {
    return { ...node, position: authoredPosition(node.position) };
  }
  return {
    ...node,
    position: authoredPosition(node.position),
    style: {
      ...node.style,
      width: numericDimension(node.style?.width, 1 / NODE_LEGIBILITY_LAYOUT.x),
      height: numericDimension(node.style?.height, 1 / NODE_LEGIBILITY_LAYOUT.y),
    },
    ...(node.measured ? {
      measured: {
        width: node.measured.width === undefined ? undefined : node.measured.width / NODE_LEGIBILITY_LAYOUT.x,
        height: node.measured.height === undefined ? undefined : node.measured.height / NODE_LEGIBILITY_LAYOUT.y,
      },
    } : {}),
  };
}

export function authoredFlowNodes(nodes: AppNode[]): AppNode[] {
  return nodes.map(authoredFlowNode);
}
