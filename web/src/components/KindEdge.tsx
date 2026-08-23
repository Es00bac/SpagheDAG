// Edge renderer: success solid, limit dashed amber, fail dashed red,
// with an optional mid-edge label (used by classify routing).

import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
} from "@xyflow/react";
import type { AppEdge } from "../graph";
import type { EdgeKind } from "../types";
import { routingDataTypeColor, routingDataTypeKey } from "../routingLanguage";

const KIND_STYLE: Record<EdgeKind, { stroke: string; dash?: string }> = {
  success: { stroke: "#8b949e" },
  limit: { stroke: "#d29922", dash: "7 5" },
  fail: { stroke: "#f85149", dash: "7 5" },
};

export function KindEdge(props: EdgeProps<AppEdge>) {
  const {
    id,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    data,
    selected,
  } = props;
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });
  const kind = data?.kind ?? "success";
  const style = KIND_STYLE[kind];
  const channel = data?.channel ?? "control";
  const dataType = data?.dataType ?? "any";
  const dataColor = routingDataTypeColor(dataType);
  const invalid = data?.valid === false;
  const runtime = data?.runtime;
  const label = channel === "data"
    ? `${data?.label ?? "value"} · ${routingDataTypeKey(dataType)}`
    : data?.label;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={{
          stroke: invalid ? "#e56a6a" : runtime?.state === "active" ? "#f5d978" : channel === "data" ? dataColor : style.stroke,
          strokeWidth: selected ? 3 : runtime?.state === "active" ? 4 : runtime?.state === "traversed" ? 2.7 : channel === "data" ? 2.25 : 1.6,
          strokeDasharray: invalid ? "3 4" : style.dash,
          opacity: runtime?.state === "idle" ? .28 : 1,
          filter: runtime?.state === "active" ? "drop-shadow(0 0 5px rgba(245,217,120,.7))" : undefined,
        }}
      />
      {label && (
        <EdgeLabelRenderer>
          <div
            className={`mm-edge-label edge-${kind} edge-${channel}${invalid ? " edge-invalid" : ""}`}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
          >
            {label}{runtime && runtime.traversals > 0 ? ` · ${runtime.traversals}×` : ""}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const edgeTypes = { kind: KindEdge };
