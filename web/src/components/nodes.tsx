import { useEffect } from "react";
import { Handle, NodeResizer, Position, useUpdateNodeInternals, type NodeProps } from "@xyflow/react";
import { NODE_TYPE_META, type AppNode } from "../graph";
import {
  getRoutingPorts,
  ROUTING_TYPE_COLOR,
  routingDataTypeColor,
  routingDataTypeKey,
  type RoutingPort,
} from "../routingLanguage";
import { describeNodeLegibility, type NodeLegibility } from "../nodeLegibility";

function compactValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const MCP_AGENT_NODE_TYPES = new Set([
  "classify", "model", "review", "adaptive", "model-experiment",
  "model-map", "reflection", "rubric-examiner", "synthesis-judge",
]);

function DataPort({ port }: { port: RoutingPort }) {
  const isInput = port.direction === "input";
  const color = routingDataTypeColor(port.dataType);
  const typeLabel = routingDataTypeKey(port.dataType);
  return (
    <div
      className={`node-port node-port-${isInput ? "input" : "output"}`}
      style={{ color }}
    >
      {isInput && <span className="port-type">{typeLabel}</span>}
      <span className="port-label">{port.label}</span>
      {!isInput && <span className="port-type">{typeLabel}</span>}
      <Handle
        id={port.id ?? undefined}
        type={isInput ? "target" : "source"}
        position={isInput ? Position.Left : Position.Right}
        className="routing-handle data-handle"
        style={{ background: color, top: "50%" }}
        title={`${port.label}: ${typeLabel}`}
      />
    </div>
  );
}

function OperationalContract({ contract }: { contract: NodeLegibility }) {
  return (
    <section className="node-operational-contract" aria-label="Operational contract">
      <div className="node-contract-label">Operational contract</div>
      <dl>
        {contract.rows.map((item, index) => (
          <div key={`${item.label}-${index}`} data-tone={item.tone} title={item.title}>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
      {contract.details.length > 0 && (
        <details className="node-contract-details nodrag nopan">
          <summary>More context · {contract.details.length}</summary>
          <dl>
            {contract.details.map((item, index) => <div key={`${item.label}-${index}`}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
          </dl>
        </details>
      )}
    </section>
  );
}

function DataPortContract({ inputs, outputs }: { inputs: RoutingPort[]; outputs: RoutingPort[] }) {
  if (inputs.length === 0 && outputs.length === 0) return null;
  return (
    <section className="node-data-contract" aria-label="Typed data ports">
      <div className="node-data-port-column inputs">
        {inputs.length > 0 && <b>Inputs</b>}
        {inputs.map((port) => <DataPort key={`in-${port.id}`} port={port} />)}
      </div>
      <div className="node-data-port-column outputs">
        {outputs.length > 0 && <b>Outputs</b>}
        {outputs.map((port) => <DataPort key={`out-${port.id}`} port={port} />)}
      </div>
    </section>
  );
}

function CollectionPreview({ node }: { node: AppNode["data"]["node"] }) {
  if (node.type === "typed-list") {
    const items = node.config.typedList?.items ?? [];
    return (
      <div className="node-data-preview" aria-label={`${items.length} configured list items`}>
        {items.length === 0 ? <span className="empty">empty working set</span> : items.slice(0, 3).map((item, index) => (
          <span key={item.id}><b>{index + 1}</b>{item.label || compactValue(item.value)}</span>
        ))}
        {items.length > 3 && <span className="more">+{items.length - 3} more</span>}
      </div>
    );
  }
  if (node.type === "envelope") {
    const entries = node.config.envelope?.entries ?? [];
    return (
      <div className="node-data-preview" aria-label={`${entries.length} configured envelope entries`}>
        {entries.length === 0 ? <span className="empty">empty envelope</span> : entries.slice(0, 3).map((entry) => (
          <span key={entry.id}><b>{entry.key}</b>{entry.label || compactValue(entry.value)}</span>
        ))}
        {entries.length > 3 && <span className="more">+{entries.length - 3} more</span>}
      </div>
    );
  }
  if (node.type === "loop-plan-builder") {
    const config = node.config.loopPlan;
    return (
      <div className="node-data-preview loop-plan-preview" aria-label={`${config?.conditions.length ?? 0} configured loop conditions`}>
        <span><b>template</b>{config?.targetLoopId || "choose a Loop Region"}</span>
        {(config?.conditions ?? []).slice(0, 2).map((condition) => <span key={condition.conditionId}><b>{condition.conditionId}</b>{condition.label}</span>)}
        {(config?.conditions.length ?? 0) > 2 && <span className="more">+{(config?.conditions.length ?? 0) - 2} conditions</span>}
      </div>
    );
  }
  return null;
}

function LoopRegionPorts({ ports }: { ports: RoutingPort[] }) {
  const inputs = ports.filter((port) => port.channel === "control" && port.direction === "input");
  const outputs = ports.filter((port) => port.channel === "control" && port.direction === "output");
  const entries = inputs.filter((port) => port.id?.startsWith("enter:"));
  const transfers = inputs.filter((port) => !port.id?.startsWith("enter:"));
  const bodies = outputs.filter((port) => port.id?.startsWith("body:"));
  const exits = outputs.filter((port) => port.id?.startsWith("exit:"));
  return (
    <>
      {entries.map((port, index) => {
        const top = `${((index + 1) / (entries.length + 1)) * 100}%`;
        return <div className="loop-port loop-port-entry" key={`entry-${port.id}`} style={{ top }}><span>IN · {port.label}</span><Handle id={port.id ?? undefined} type="target" position={Position.Left} className="routing-handle control-handle" title={`external entry: ${port.label}`} /></div>;
      })}
      {exits.map((port, index) => {
        const top = `${((index + 1) / (exits.length + 1)) * 100}%`;
        return <div className="loop-port loop-port-exit" key={`exit-${port.id}`} style={{ top }}><span>OUT · {port.label}</span><Handle id={port.id ?? undefined} type="source" position={Position.Right} className="routing-handle control-handle" title={`external exit: ${port.label}`} /></div>;
      })}
      {bodies.map((port, index) => {
        const left = `${((index + 1) / (bodies.length + 1)) * 100}%`;
        return <div className="loop-port loop-port-body" key={`body-${port.id}`} style={{ left }}><span>BODY · {port.label.replace(/^body · /, "")}</span><Handle id={port.id ?? undefined} type="source" position={Position.Top} className="routing-handle control-handle" title={port.label} /></div>;
      })}
      {transfers.map((port, index) => {
        const left = `${((index + 1) / (transfers.length + 1)) * 100}%`;
        return <div className="loop-port loop-port-transfer" key={`transfer-${port.id}`} style={{ left }}><span>{port.label}</span><Handle id={port.id ?? undefined} type="target" position={Position.Bottom} className="routing-handle control-handle" title={`loop transfer: ${port.label}`} /></div>;
      })}
    </>
  );
}

function ControlPorts({ ports }: { ports: RoutingPort[] }) {
  const targets = ports.filter((port) => port.channel === "control" && port.direction === "input");
  const sources = ports.filter((port) => port.channel === "control" && port.direction === "output");
  return (
    <>
      {targets.map((port, index) => {
        const left = `${((index + 1) / (targets.length + 1)) * 100}%`;
        return (
          <div className="control-port-input" key={`target-${port.id ?? "default"}`} style={{ left }}>
            {targets.length > 1 && <span>{port.label}</span>}
            <Handle
              id={port.id ?? undefined}
              type="target"
              position={Position.Top}
              className="routing-handle control-handle"
              style={{ background: ROUTING_TYPE_COLOR.control, left: "50%" }}
              title={`control: ${port.label}`}
            />
          </div>
        );
      })}
      {sources.map((port, index) => {
        const left = `${((index + 1) / (sources.length + 1)) * 100}%`;
        return (
          <div className="control-port-output" key={`source-${port.id ?? "default"}`} style={{ left }}>
            {sources.length > 1 && <span>{port.label}</span>}
            <Handle
              id={port.id ?? undefined}
              type="source"
              position={Position.Bottom}
              className="routing-handle control-handle"
              style={{ background: ROUTING_TYPE_COLOR.control, left: "50%" }}
              title={`control: ${port.label}`}
            />
          </div>
        );
      })}
    </>
  );
}

function NodeShell({ node, selected, directMemberCount, nestedLoopCount, scopeBreadcrumb, runtimeState, legibility }: { node: AppNode["data"]["node"]; selected?: boolean; directMemberCount?: number; nestedLoopCount?: number; scopeBreadcrumb?: string[]; runtimeState?: AppNode["data"]["runtime"]; legibility?: NodeLegibility }) {
  const meta = NODE_TYPE_META[node.type];
  const ports = getRoutingPorts(node);
  const inputs = ports.filter((port) => port.channel === "data" && port.direction === "input");
  const outputs = ports.filter((port) => port.channel === "data" && port.direction === "output");
  const dataRows = Math.max(inputs.length, outputs.length);
  const { provider, model, effort, classes, runtime } = node.config;
  const contract = legibility ?? describeNodeLegibility(node);
  const isLoopRegion = node.type === "loop-region";
  const supportsMcp = MCP_AGENT_NODE_TYPES.has(node.type);
  const profileBound = Boolean(node.config.agentProfile);
  const mcpMode = node.config.mcpServers?.mode ?? "inherit";
  const mcpLabel = mcpMode === "explicit" ? `⌬ ${node.config.mcpServers?.serverIds.length ?? 0}` : `⌬ ${mcpMode}`;
  return (
    <div
      className={`mm-node node-${node.type}${dataRows ? " has-data-ports" : ""}${profileBound ? " has-agent-profile" : ""}${selected ? " selected" : ""}${runtimeState ? ` runtime-node runtime-${runtimeState.status}` : ""}`}
      style={{ borderTopColor: meta.color }}
      role={isLoopRegion ? "group" : runtimeState ? "region" : undefined}
      aria-label={runtimeState ? `${node.label}, ${runtimeState.status}, ${runtimeState.executions} executions${node.config.agentProfile ? `, profile ${node.config.agentProfile.profileId}, revision ${node.config.agentProfile.revisionId}` : ""}` : isLoopRegion ? `${node.label}, bounded loop region` : node.config.agentProfile ? `${node.label}, ${node.type} lane, pinned profile ${node.config.agentProfile.profileId}, revision ${node.config.agentProfile.revisionId}` : undefined}
      data-runtime-node-id={runtimeState ? node.id : undefined}
      tabIndex={runtimeState ? 0 : undefined}
    >
      {isLoopRegion && <NodeResizer minWidth={520} minHeight={360} isVisible={selected} color={meta.color} />}
      {isLoopRegion ? <LoopRegionPorts ports={ports} /> : <ControlPorts ports={ports} />}
      <div className="mm-node-header">
        <span className="mm-node-icon" style={{ color: meta.color }}>{meta.icon}</span>
        <span className="mm-node-label">{node.label}</span>
        <span className="mm-node-type">{node.type}</span>
      </div>
      <div className="mm-node-summary">{contract.headline}</div>
      {node.config.agentProfile && <div className="node-agent-profile-binding" title={`Definition ${node.config.agentProfile.definitionDigest}`}><span aria-hidden="true">◈</span> exact revision <code>{node.config.agentProfile.revisionId.slice(0, 13)}…</code></div>}
      <OperationalContract contract={contract} />
      {runtimeState && (
        <div className="node-runtime-strip" aria-label={`${runtimeState.status}; ${runtimeState.executions} executions`}>
          <span className="node-runtime-state"><i />{runtimeState.status}</span>
          <span>{runtimeState.executions}×</span>
          {runtimeState.loopStack?.length ? <span>⟳ {runtimeState.loopStack.map((frame) => `${frame.loopId} ${frame.iteration}`).join(" › ")}</span> : null}
          {runtimeState.verdict ? <b data-verdict={runtimeState.verdict}>ƒ {runtimeState.verdict}</b> : null}
        </div>
      )}
      {runtimeState?.lastLoopTransfer && <div className="node-runtime-transfer" title={runtimeState.lastLoopTransfer.reason ?? "Transfer reason unavailable in event"}>↪ {runtimeState.lastLoopTransfer.action} → {runtimeState.lastLoopTransfer.targetLoopId}{runtimeState.lastLoopTransfer.unwindLoopIds.length ? ` · unwind ${runtimeState.lastLoopTransfer.unwindLoopIds.length}` : ""}</div>}
      {runtimeState?.loopState && <div className="node-runtime-state-value" title={`${runtimeState.loopState.valueId} · SHA-256 ${runtimeState.loopState.valueSha256}`}>◇ state {runtimeState.loopState.phase} · {runtimeState.loopState.valueAvailability === "available" ? "value visible" : "value unavailable"} · {runtimeState.loopState.valueId.slice(0, 18)}…</div>}
      {runtimeState?.recovery && <div className="node-runtime-recovery" data-classification={runtimeState.recovery.classification}>{runtimeState.recovery.classification === "pure-host-recoverable" ? "↺ pure-host class" : runtimeState.recovery.classification === "effectful-needs-operator" ? "⚠ effectful" : "? recovery unknown"}</div>}
      {runtimeState?.lastDetail && <div className="node-runtime-detail">{runtimeState.lastDetail}</div>}
      {isLoopRegion && node.config.loop && (
        <div className="loop-interface-summary">
          <div><b>IN</b>{node.config.loop.entries.map((entry) => <span key={entry.id}>{entry.label}</span>)}</div>
          <div><b>OUT</b>{node.config.loop.exits.map((exit) => <span key={exit.id} data-kind={exit.kind}>{exit.label}</span>)}</div>
          <small>{directMemberCount ?? 0} direct nodes · {nestedLoopCount ?? 0} nested loops · explicit membership</small>
        </div>
      )}
      {!isLoopRegion && scopeBreadcrumb && scopeBreadcrumb.length > 0 && <div className="node-loop-breadcrumb">⟳ {scopeBreadcrumb.join(" / ")}</div>}
      <CollectionPreview node={node} />
      {(provider || model || effort || runtime || supportsMcp) && (
        <div className="mm-node-badges">
          {provider && <span className="badge badge-provider">{provider}</span>}
          {model && <span className="badge badge-model">{model}</span>}
          {effort && <span className="badge badge-effort">{effort}</span>}
          {runtime && <span className="badge badge-runtime">{runtime}</span>}
          {supportsMcp && <span className="badge badge-mcp" title={mcpMode === "explicit" ? "Exact subset of the task-frozen MCP set" : mcpMode === "none" ? "No MCP servers on this node" : "Inherit the task-frozen MCP set"}>{mcpLabel}</span>}
        </div>
      )}
      {node.type === "classify" && classes && classes.length > 0 && (
        <div className="mm-node-badges">
          {classes.map((name) => <span key={name} className="badge badge-class">{name}</span>)}
        </div>
      )}
      <DataPortContract inputs={inputs} outputs={outputs} />
    </div>
  );
}

function GraphNodeComponent({ id, data, selected }: NodeProps<AppNode>) {
  const updateNodeInternals = useUpdateNodeInternals();
  const portSignature = getRoutingPorts(data.node)
    .map((port) => `${port.direction}:${port.channel}:${port.id ?? "default"}:${routingDataTypeKey(port.dataType)}`)
    .join("|");
  useEffect(() => updateNodeInternals(id), [id, portSignature, updateNodeInternals]);
  return <NodeShell node={data.node} selected={selected} directMemberCount={data.directMemberCount} nestedLoopCount={data.nestedLoopCount} scopeBreadcrumb={data.scopeBreadcrumb} runtimeState={data.runtime} legibility={data.legibility} />;
}

export const nodeTypes = {
  input: GraphNodeComponent,
  "task-profile": GraphNodeComponent,
  "provider-state": GraphNodeComponent,
  literal: GraphNodeComponent,
  "typed-list": GraphNodeComponent,
  "list-update": GraphNodeComponent,
  "list-length": GraphNodeComponent,
  "list-select": GraphNodeComponent,
  "list-slice": GraphNodeComponent,
  envelope: GraphNodeComponent,
  "envelope-get": GraphNodeComponent,
  "fact-gate": GraphNodeComponent,
  "verdict-router": GraphNodeComponent,
  "loop-region": GraphNodeComponent,
  "loop-state": GraphNodeComponent,
  "loop-next": GraphNodeComponent,
  "loop-break": GraphNodeComponent,
  "loop-continue": GraphNodeComponent,
  "loop-plan-builder": GraphNodeComponent,
  "loop-plan-gate": GraphNodeComponent,
  compare: GraphNodeComponent,
  logic: GraphNodeComponent,
  branch: GraphNodeComponent,
  switch: GraphNodeComponent,
  monitor: GraphNodeComponent,
  "memory-recall": GraphNodeComponent,
  "model-fit": GraphNodeComponent,
  "model-map": GraphNodeComponent,
  "rubric-examiner": GraphNodeComponent,
  "synthesis-judge": GraphNodeComponent,
  "model-experiment": GraphNodeComponent,
  "memory-write": GraphNodeComponent,
  reflection: GraphNodeComponent,
  condition: GraphNodeComponent,
  classify: GraphNodeComponent,
  adaptive: GraphNodeComponent,
  model: GraphNodeComponent,
  review: GraphNodeComponent,
  fanout: GraphNodeComponent,
  merge: GraphNodeComponent,
  output: GraphNodeComponent,
};
