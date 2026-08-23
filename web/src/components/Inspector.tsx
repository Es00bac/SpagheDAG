// Right-hand inspector: edits the selected node (or edge).
// Model dropdowns are filtered by the chosen provider.

import { useEffect, useState } from "react";
import {
  agentProfileNodeIssues,
  agentProfileReference,
  resolveAgentProfileEntry,
  resolveAgentProfileRevision,
  shortAgentProfileId,
} from "../agentProfiles";
import {
  DEFAULT_EXTENSION_ARGUMENT_BYTES,
  addNodeExtensionId,
  extensionArgumentBytes,
  isCanonicalNodeExtensionId,
  retainNodeExtensionArgs,
  setNodeExtensionArgs,
} from "../extensions";
import type { AppEdge, AppNode } from "../graph";
import {
  getRoutingPorts,
  routingDataTypeColor,
  routingDataTypeKey,
  routingValueMatchesType,
} from "../routingLanguage";
import {
  type AgentProfileCatalog,
  type AgentProfileCatalogEntry,
  type AgentProfileRevisionResource,
  type EdgeKind,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type ProviderInfo,
  type RoutingAtomicDataType,
  type RoutingDataItem,
  type RoutingEnvelopeItem,
  type RoutingLoopConditionValue,
  type RoutingValueDataType,
} from "../types";

interface InspectorProps {
  node: AppNode | null;
  edge: AppEdge | null;
  graphNodes?: GraphNode[];
  graph?: Graph;
  agentProfiles?: AgentProfileCatalog;
  agentProfileRevisions?: ReadonlyMap<string, AgentProfileRevisionResource>;
  providers: ProviderInfo[];
  onUpdateNode: (id: string, patch: Partial<GraphNode>) => void;
  onUpdateConfig: (id: string, patch: Partial<GraphNode["config"]>) => void;
  onUpdateEdge: (id: string, patch: Partial<GraphEdge>) => void;
  onDeleteEdge: (id: string) => void;
  onDeleteNode: (id: string) => void;
  maxExtensionArgumentBytes?: number;
}

type LoopConfig = NonNullable<GraphNode["config"]["loop"]>;

function LoopConditionEditor({
  conditions,
  onChange,
}: {
  conditions: RoutingLoopConditionValue[];
  onChange: (conditions: RoutingLoopConditionValue[]) => void;
}) {
  return (
    <section className="loop-condition-editor">
      <header><strong>Situational conditions</strong><span>{conditions.length}/64</span></header>
      <p>These are typed predicates carried as data. A Loop Plan Gate chooses one by ID; visible router and loop-control nodes decide what it does.</p>
      {conditions.map((condition, index) => {
        const update = (patch: Partial<RoutingLoopConditionValue>) => onChange(conditions.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, ...patch } : candidate));
        return (
          <article key={`${condition.conditionId}-${index}`}>
            <div><b>{index + 1}</b><input aria-label={`Condition ${index + 1} ID`} value={condition.conditionId} onChange={(event) => update({ conditionId: event.target.value })} /><button type="button" aria-label={`Remove condition ${condition.label}`} onClick={() => onChange(conditions.filter((_, candidateIndex) => candidateIndex !== index))}>×</button></div>
            <label><span>label / question</span><input value={condition.label} onChange={(event) => update({ label: event.target.value })} /></label>
            <label><span>operator</span><select value={condition.operator} onChange={(event) => update({ operator: event.target.value as RoutingLoopConditionValue["operator"] })}>{(["equals", "not-equals", "contains", "greater-than", "at-least", "less-than", "at-most", "exists", "is-known", "is-unknown"] as const).map((operator) => <option key={operator} value={operator}>{operator}</option>)}</select></label>
            {!(["exists", "is-known", "is-unknown"] as string[]).includes(condition.operator) && <DataValueField type="any" value={condition.expected ?? true} label="expected value" onChange={(expected) => update({ expected })} />}
            <label><span>missing fact</span><select value={condition.missing} onChange={(event) => update({ missing: event.target.value as "unknown" | "error" })}><option value="unknown">route as unknown</option><option value="error">stop route</option></select></label>
            <label><span>reason shown at runtime</span><textarea rows={2} value={condition.reason ?? ""} onChange={(event) => update({ reason: event.target.value || undefined })} /></label>
          </article>
        );
      })}
      <button type="button" className="btn" disabled={conditions.length >= 64} onClick={() => {
        const conditionId = nextInterfaceId("condition", conditions.map((condition) => ({ id: condition.conditionId })));
        onChange([...conditions, { protocol: "spaghedag.loop-condition", version: 1, conditionId, label: `Condition ${conditions.length + 1}`, operator: "equals", expected: true, missing: "unknown" }]);
      }}>+ condition</button>
    </section>
  );
}

function nextInterfaceId(prefix: string, current: Array<{ id: string }>): string {
  const ids = new Set(current.map((item) => item.id));
  let ordinal = current.length + 1;
  while (ids.has(`${prefix}-${ordinal}`)) ordinal += 1;
  return `${prefix}-${ordinal}`;
}

function LoopInterfaceEditor({
  nodeId,
  loop,
  onChange,
}: {
  nodeId: string;
  loop: LoopConfig;
  onChange: (loop: LoopConfig) => void;
}) {
  return (
    <section className="loop-interface-editor" aria-labelledby={`loop-interface-${nodeId}`}>
      <header id={`loop-interface-${nodeId}`}>
        <strong>Named loop interface</strong>
        <span>{loop.entries.length} in · {loop.exits.length} out</span>
      </header>
      <p>Every route is a visible port. IDs are stable program identities; labels are the human-readable canvas text.</p>
      <div className="loop-interface-list">
        <b>Entry routes</b>
        {loop.entries.map((entry, index) => (
          <div key={`${entry.id}-${index}`}>
            <input aria-label={`Entry ${index + 1} ID`} value={entry.id} onChange={(event) => onChange({ ...loop, entries: loop.entries.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, id: event.target.value } : candidate) })} />
            <input aria-label={`Entry ${index + 1} label`} value={entry.label} onChange={(event) => onChange({ ...loop, entries: loop.entries.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, label: event.target.value } : candidate) })} />
            <button type="button" aria-label={`Remove entry ${entry.label}`} disabled={loop.entries.length === 1} onClick={() => onChange({ ...loop, entries: loop.entries.filter((_, candidateIndex) => candidateIndex !== index) })}>×</button>
          </div>
        ))}
        <button type="button" className="btn" disabled={loop.entries.length >= 16} onClick={() => onChange({ ...loop, entries: [...loop.entries, { id: nextInterfaceId("entry", loop.entries), label: `Entry ${loop.entries.length + 1}` }] })}>+ entry</button>
      </div>
      <div className="loop-interface-list exits">
        <b>Exit routes</b>
        {loop.exits.map((exit, index) => {
          const required = exit.id === loop.exhaustedExitId || exit.id === loop.errorExitId;
          return (
            <div key={`${exit.id}-${index}`}>
              <input aria-label={`Exit ${index + 1} ID`} value={exit.id} onChange={(event) => {
                const nextId = event.target.value;
                onChange({
                  ...loop,
                  exits: loop.exits.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, id: nextId } : candidate),
                  exhaustedExitId: exit.id === loop.exhaustedExitId ? nextId : loop.exhaustedExitId,
                  ...(exit.id === loop.errorExitId ? { errorExitId: nextId } : {}),
                });
              }} />
              <input aria-label={`Exit ${index + 1} label`} value={exit.label} onChange={(event) => onChange({ ...loop, exits: loop.exits.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, label: event.target.value } : candidate) })} />
              <select aria-label={`Exit ${index + 1} outcome`} value={exit.kind} onChange={(event) => onChange({ ...loop, exits: loop.exits.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, kind: event.target.value as LoopConfig["exits"][number]["kind"] } : candidate) })}>
                {(["complete", "return", "needs-operator", "unsupported", "exhausted", "error"] as const).map((kind) => <option key={kind} value={kind}>{kind}</option>)}
              </select>
              <button type="button" aria-label={`Remove exit ${exit.label}`} disabled={required || loop.exits.length === 1} onClick={() => onChange({ ...loop, exits: loop.exits.filter((_, candidateIndex) => candidateIndex !== index) })}>×</button>
            </div>
          );
        })}
        <button type="button" className="btn" disabled={loop.exits.length >= 16} onClick={() => onChange({ ...loop, exits: [...loop.exits, { id: nextInterfaceId("exit", loop.exits), label: `Exit ${loop.exits.length + 1}`, kind: "return" }] })}>+ exit</button>
      </div>
    </section>
  );
}

function reasoningLevels(providers: ProviderInfo[], provider?: string, model?: string): string[] {
  const selected = providers.find((item) => item.id === provider);
  return selected?.modelProfiles.find((item) => item.id === model)?.reasoningLevels
    ?? selected?.reasoningLevels
    ?? [];
}

function ModelPickers({
  provider,
  model,
  providers,
  onProvider,
  onModel,
  disabled = false,
}: {
  provider: string | undefined;
  model: string | undefined;
  providers: ProviderInfo[];
  onProvider: (provider: string) => void;
  onModel: (model: string) => void;
  disabled?: boolean;
}) {
  const selected = providers.find((p) => p.id === provider);
  const models = selected?.models ?? [];
  const profile = selected?.modelProfiles.find((item) => item.id === model);
  return (
    <>
      <label className="field">
        <span>provider</span>
        <select
          value={provider ?? ""}
          onChange={(e) => onProvider(e.target.value)}
          disabled={disabled}
        >
          <option value="">— pick —</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.configured}>
              {p.id}
              {p.configured ? "" : " (not configured)"}
            </option>
          ))}
        </select>
      </label>
      {profile && (
        <p className="model-capability-note">
          <strong>{profile.label}</strong>
          <span>{profile.note}</span>
          <span>{profile.strengths.join(" · ")}</span>
        </p>
      )}
      <label className="field">
        <span>model</span>
        <select
          value={model ?? ""}
          onChange={(e) => onModel(e.target.value)}
          disabled={disabled || !provider}
        >
          <option value="">— pick —</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {selected?.modelProfiles.find((profile) => profile.id === m)?.label ?? m}
            </option>
          ))}
          {model && !models.includes(model) && (
            <option value={model}>{model} (stale)</option>
          )}
        </select>
      </label>
    </>
  );
}

const DATA_ITEM_TYPES: Array<{ value: RoutingAtomicDataType | "any"; label: string }> = [
  { value: "work-item", label: "work item" },
  { value: "model-candidate", label: "model candidate" },
  { value: "model-result", label: "model result" },
  { value: "synthesis", label: "attributed synthesis" },
  { value: "evidence", label: "evidence" },
  { value: "assessment", label: "assessment / verdict" },
  { value: "loop-condition", label: "loop condition" },
  { value: "loop-plan", label: "purpose-specific loop plan" },
  { value: "memory-snapshot", label: "memory snapshot" },
  { value: "model-fit", label: "model-fit snapshot" },
  { value: "budget-snapshot", label: "budget snapshot" },
  { value: "tool-result", label: "tool result" },
  { value: "workspace-state", label: "workspace state" },
  { value: "text", label: "text" },
  { value: "number", label: "number" },
  { value: "boolean", label: "boolean" },
  { value: "json", label: "JSON" },
  { value: "unknown", label: "explicit unknown" },
  { value: "any", label: "any (compatibility boundary)" },
];

type EditableDataValue = NonNullable<GraphNode["config"]["literalValue"]>;

function defaultDataValue(type: RoutingValueDataType | "any"): EditableDataValue {
  if (type === "text") return "";
  if (type === "number") return 0;
  if (type === "boolean") return false;
  if (type === "unknown") return { protocol: "spaghedag.unknown", version: 1, reason: "not_set" };
  if (type === "loop-condition") return { protocol: "spaghedag.loop-condition", version: 1, conditionId: "condition-1", label: "Condition 1", operator: "equals", expected: true, missing: "unknown" };
  if (type === "loop-plan") return { protocol: "spaghedag.loop-plan", version: 1, planId: `loopplan_${"0".repeat(64)}`, purpose: "Draft plan", targetLoopId: "loop", entryId: "start", bounds: { maxIterations: 1 }, conditions: [] };
  if (type === "any" || type === "json") return {};
  if (typeof type === "object" && type.kind === "list") {
    return { protocol: "spaghedag.typed-list", version: 1, valueId: "data_draft", itemType: type.item, items: [] };
  }
  if (typeof type === "object" && type.kind === "envelope") {
    return { protocol: "spaghedag.data-envelope", version: 1, valueId: "data_draft", itemType: type.item, entries: [] };
  }
  return {};
}

function nextDataItemId(items: Array<{ id: string }>, prefix: string): string {
  const used = new Set(items.map((item) => item.id));
  let ordinal = items.length + 1;
  while (used.has(`${prefix}-${ordinal}`)) ordinal += 1;
  return `${prefix}-${ordinal}`;
}

function ItemTypeField({
  value,
  label = "item type",
  onChange,
}: {
  value: RoutingValueDataType | "any";
  label?: string;
  onChange: (value: RoutingValueDataType | "any") => void;
}) {
  const key = routingDataTypeKey(value);
  const directlyEditable = DATA_ITEM_TYPES.some((option) => option.value === value);
  return (
    <label className="field">
      <span>{label}</span>
      <select value={directlyEditable ? String(value) : key} onChange={(event) => onChange(event.target.value as RoutingAtomicDataType | "any")}>
        {!directlyEditable && <option value={key}>{key} (nested contract)</option>}
        {DATA_ITEM_TYPES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}

function LoopStateTypeField({
  value,
  onChange,
}: {
  value: RoutingValueDataType;
  onChange: (value: RoutingValueDataType) => void;
}) {
  const container = typeof value === "object" && (value.kind === "list" || value.kind === "envelope")
    ? value.kind
    : "value";
  const item = container === "value"
    ? value
    : (value as { kind: "list" | "envelope"; item: RoutingValueDataType | "any" }).item;
  const atomic = typeof item === "string" && item !== "any" ? item : "work-item";
  return (
    <section className="loop-state-type">
      <label className="field"><span>state shape</span><select value={container} onChange={(event) => {
        const next = event.target.value as "value" | "list" | "envelope";
        onChange(next === "value" ? atomic : { kind: next, item: atomic });
      }}><option value="value">one typed value</option><option value="list">typed list</option><option value="envelope">typed envelope</option></select></label>
      <label className="field"><span>{container === "value" ? "value type" : "item type"}</span><select value={atomic} onChange={(event) => {
        const next = event.target.value as RoutingAtomicDataType;
        onChange(container === "value" ? next : { kind: container, item: next });
      }}>{DATA_ITEM_TYPES.filter((option) => option.value !== "any").map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
    </section>
  );
}

function DataValueField({
  type,
  value,
  label,
  onChange,
}: {
  type: RoutingValueDataType | "any";
  value: unknown;
  label: string;
  onChange: (value: EditableDataValue) => void;
}) {
  if (type === "boolean") {
    return <label className="data-item-value boolean"><input type="checkbox" checked={value === true} onChange={(event) => onChange(event.target.checked)} /><span>{label}</span></label>;
  }
  if (type === "number") {
    return <label className="data-item-value"><span>{label}</span><input type="number" value={typeof value === "number" ? value : 0} onChange={(event) => onChange(Number(event.target.value))} /></label>;
  }
  if (type === "text") {
    return <label className="data-item-value"><span>{label}</span><input value={typeof value === "string" ? value : ""} onChange={(event) => onChange(event.target.value)} /></label>;
  }
  const encoded = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <label className="data-item-value wide">
      <span>{label} · JSON</span>
      <textarea
        rows={4}
        spellCheck={false}
        value={encoded ?? ""}
        onChange={(event) => {
          try { onChange(JSON.parse(event.target.value) as EditableDataValue); }
          catch { onChange(event.target.value); }
        }}
      />
    </label>
  );
}

function CollectionEditor({
  nodeId,
  itemType,
  items,
  envelope,
  onType,
  onItems,
}: {
  nodeId: string;
  itemType: RoutingValueDataType | "any";
  items: Array<RoutingDataItem | RoutingEnvelopeItem>;
  envelope: boolean;
  onType: (type: RoutingValueDataType | "any", items: Array<RoutingDataItem | RoutingEnvelopeItem>) => void;
  onItems: (items: Array<RoutingDataItem | RoutingEnvelopeItem>) => void;
}) {
  return (
    <section className="collection-editor" aria-labelledby={`collection-editor-${nodeId}`}>
      <header id={`collection-editor-${nodeId}`}>
        <strong>{envelope ? "Envelope entries" : "Initial working set"}</strong>
        <span>{items.length}/256</span>
      </header>
      <ItemTypeField value={itemType} onChange={(nextType) => {
        onType(nextType, items.map((item) => routingValueMatchesType(item.value, nextType)
          ? item
          : { ...item, value: defaultDataValue(nextType) }));
      }} />
      <div className="collection-item-list">
        {items.length === 0 && <p className="collection-empty">Empty is a valid initial state. Conditional update nodes can add work at runtime.</p>}
        {items.map((item, index) => {
          const entry = item as RoutingDataItem & { key?: string };
          const update = (patch: Partial<RoutingDataItem & { key: string }>) => onItems(items.map((candidate, candidateIndex) => candidateIndex === index ? { ...candidate, ...patch } : candidate));
          return (
            <article key={item.id} className={!routingValueMatchesType(item.value, itemType) ? "invalid" : ""}>
              <div className="collection-item-head">
                <b>{index + 1}</b>
                <code>{item.id}</code>
                <button type="button" aria-label={`Remove ${envelope ? "entry" : "item"} ${index + 1}`} onClick={() => onItems(items.filter((_, candidateIndex) => candidateIndex !== index))}>×</button>
              </div>
              {envelope && <label><span>key</span><input value={entry.key ?? ""} onChange={(event) => update({ key: event.target.value })} /></label>}
              <label><span>label</span><input value={item.label ?? ""} placeholder="human-readable purpose" onChange={(event) => update({ label: event.target.value || undefined })} /></label>
              <DataValueField type={itemType} value={item.value} label="value" onChange={(value) => update({ value })} />
            </article>
          );
        })}
      </div>
      <button
        type="button"
        className="btn collection-add"
        disabled={items.length >= 256}
        onClick={() => {
          const id = nextDataItemId(items, envelope ? "entry" : "item");
          onItems([...items, envelope
            ? { id, key: `key-${items.length + 1}`, label: `Entry ${items.length + 1}`, value: defaultDataValue(itemType) }
            : { id, label: `Item ${items.length + 1}`, value: defaultDataValue(itemType) }]);
        }}
      >+ add {envelope ? "entry" : "item"}</button>
    </section>
  );
}

function NodeExtensionControls({
  nodeId,
  extensionIds,
  extensionArgs,
  implicit,
  maxArgumentBytes,
  onUpdate,
}: {
  nodeId: string;
  extensionIds: string[];
  extensionArgs: Record<string, string>;
  implicit: "inherit" | "allow" | "deny";
  maxArgumentBytes: number;
  onUpdate: (patch: Pick<GraphNode["config"], "extensionIds" | "extensionArgs" | "implicitExtensions">) => void;
}) {
  const [draft, setDraft] = useState("");
  const [issue, setIssue] = useState("");

  useEffect(() => {
    setDraft("");
    setIssue("");
  }, [nodeId]);

  const add = (): void => {
    const result = addNodeExtensionId(extensionIds, draft);
    if (result.issue) {
      setIssue(result.issue);
      return;
    }
    onUpdate({ extensionIds: result.ids, implicitExtensions: implicit });
    setDraft("");
    setIssue("");
  };

  return (
    <section className="node-extension-controls" aria-labelledby={`node-extension-title-${nodeId}`}>
      <header>
        <span className="node-extension-glyph" aria-hidden="true">◇</span>
        <div><strong id={`node-extension-title-${nodeId}`}>Skills &amp; Commands</strong><small>Node-level extension policy</small></div>
        <b>{extensionIds.length}/16</b>
      </header>
      <label className="field">
        <span>implicit activation</span>
        <select
          value={implicit}
          onChange={(event) => onUpdate({
            extensionIds: extensionIds.length ? extensionIds : undefined,
            implicitExtensions: event.target.value as "inherit" | "allow" | "deny",
          })}
        >
          <option value="inherit">inherit task policy</option>
          <option value="allow">allow eligible implicit activation</option>
          <option value="deny">deny implicit activation on this node</option>
        </select>
      </label>
      {extensionIds.length > 0 && (
        <div className="node-extension-id-list" aria-label="Extensions mounted on this node">
          {extensionIds.map((id) => {
            const argsRaw = extensionArgs[id] ?? "";
            const argsBytes = extensionArgumentBytes(argsRaw);
            const overLimit = argsBytes > maxArgumentBytes;
            return (
              <div className={`${isCanonicalNodeExtensionId(id) ? "" : "invalid"}${overLimit ? " arguments-invalid" : ""}`} key={id}>
                <div className="node-extension-id-row">
                  <code title={id}>{id}</code>
                  {!isCanonicalNodeExtensionId(id) && <span title="This is not a canonical extension ID">!</span>}
                  <button
                    type="button"
                    aria-label={`Remove extension ${id}`}
                    onClick={() => {
                      const next = extensionIds.filter((candidate) => candidate !== id);
                      onUpdate({
                        extensionIds: next.length ? next : undefined,
                        extensionArgs: retainNodeExtensionArgs(extensionArgs, next),
                        implicitExtensions: implicit,
                      });
                      setIssue("");
                    }}
                  >×</button>
                </div>
                <label className="node-extension-arguments">
                  <span>
                    raw arguments
                    <small className={overLimit ? "over-limit" : ""}>{argsBytes}/{maxArgumentBytes} bytes</small>
                  </span>
                  <textarea
                    value={argsRaw}
                    rows={2}
                    aria-label={`Raw arguments for extension ${id}`}
                    aria-invalid={overLimit || undefined}
                    aria-describedby={`node-extension-args-note-${nodeId}`}
                    placeholder="Optional raw arguments"
                    spellCheck={false}
                    onChange={(event) => onUpdate({
                      extensionIds,
                      extensionArgs: setNodeExtensionArgs(extensionArgs, id, event.target.value),
                      implicitExtensions: implicit,
                    })}
                  />
                </label>
              </div>
            );
          })}
        </div>
      )}
      <div className="node-extension-add">
        <input
          value={draft}
          placeholder="ext_… canonical stable ID"
          aria-label="Canonical extension ID to mount"
          spellCheck={false}
          onChange={(event) => { setDraft(event.target.value); setIssue(""); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            add();
          }}
        />
        <button type="button" disabled={!draft.trim() || extensionIds.length >= 16} onClick={add}>Mount</button>
      </div>
      {issue && <p className="node-extension-issue" role="alert">{issue}</p>}
      <p className="inspector-note" id={`node-extension-args-note-${nodeId}`}>Mounted IDs resolve against the task-frozen catalog at admission. Arguments stay exact and unexpanded in the graph; the server expands them only after freezing the catalog and rechecks its byte limit. Deny removes model catalog summaries and implicit activation here, but never suppresses explicitly mounted or turn-selected definitions.</p>
    </section>
  );
}

const MCP_SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function NodeMcpControls({
  nodeId,
  value = { mode: "inherit", serverIds: [] },
  onChange,
}: {
  nodeId: string;
  value?: NonNullable<GraphNode["config"]["mcpServers"]>;
  onChange: (value: NonNullable<GraphNode["config"]["mcpServers"]>) => void;
}) {
  const [draft, setDraft] = useState("");
  const [issue, setIssue] = useState("");
  useEffect(() => { setDraft(""); setIssue(""); }, [nodeId]);
  const add = () => {
    const serverId = draft.trim().toLowerCase();
    if (!MCP_SERVER_ID.test(serverId)) {
      setIssue("Use the canonical UUID shown in the MCP registry.");
      return;
    }
    if (value.serverIds.includes(serverId)) {
      setIssue("That stable server ID is already selected.");
      return;
    }
    if (value.serverIds.length >= 16) {
      setIssue("A node can narrow to at most 16 MCP servers.");
      return;
    }
    onChange({ mode: "explicit", serverIds: [...value.serverIds, serverId] });
    setDraft("");
    setIssue("");
  };
  return (
    <section className="node-mcp-controls" aria-labelledby={`node-mcp-title-${nodeId}`}>
      <header><span aria-hidden="true">⌬</span><div><strong id={`node-mcp-title-${nodeId}`}>MCP servers</strong><small>Node-local narrowing only</small></div><b>{value.mode === "explicit" ? `${value.serverIds.length}/16` : value.mode}</b></header>
      <label className="field"><span>server set</span><select value={value.mode} onChange={(event) => onChange({ mode: event.target.value as "inherit" | "none" | "explicit", serverIds: [] })}><option value="inherit">inherit task-frozen set</option><option value="none">no MCP servers on this node</option><option value="explicit">exact subset of task set</option></select></label>
      {value.mode === "explicit" && <>
        <div className="node-mcp-id-list" aria-label="Exact MCP server IDs">{value.serverIds.map((serverId) => <div key={serverId}><code title={serverId}>{serverId}</code><button type="button" aria-label={`Remove MCP server ${serverId}`} onClick={() => onChange({ mode: "explicit", serverIds: value.serverIds.filter((id) => id !== serverId) })}>×</button></div>)}</div>
        <div className="node-mcp-add"><input value={draft} spellCheck={false} placeholder="MCP server UUID" aria-label="MCP server UUID" onChange={(event) => { setDraft(event.target.value); setIssue(""); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} /><button type="button" disabled={!draft.trim() || value.serverIds.length >= 16} onClick={add}>Add</button></div>
        {value.serverIds.length === 0 && <p className="node-mcp-issue" role="alert">Explicit mode requires at least one stable server ID.</p>}
      </>}
      {issue && <p className="node-mcp-issue" role="alert">{issue}</p>}
      <p className="inspector-note">A node can inherit, suppress, or narrow the task-frozen MCP set. It cannot add a server that was not admitted at task start. Connectivity and tool availability are verified only by runtime evidence.</p>
    </section>
  );
}

function AgentProfileNodeEditor({
  node,
  graph,
  catalog,
  historical,
  onUpdate,
}: {
  node: GraphNode;
  graph?: Graph;
  catalog?: AgentProfileCatalog;
  historical?: ReadonlyMap<string, AgentProfileRevisionResource>;
  onUpdate: (patch: Partial<GraphNode["config"]>) => void;
}) {
  const reference = node.config.agentProfile;
  const entry = resolveAgentProfileEntry(catalog, reference);
  const revision = resolveAgentProfileRevision(catalog, reference, historical);
  const currentAvailable = entry?.enabled && entry.revision.availability === "available";
  const updateAvailable = Boolean(reference && entry && entry.currentRevisionId !== reference.revisionId);
  const issues = reference && graph ? agentProfileNodeIssues(node, graph, catalog, historical) : [];
  const choices = (catalog?.entries ?? []).filter((candidate) => candidate.enabled && candidate.revision.availability === "available");
  const applyEntry = (candidate: AgentProfileCatalogEntry): void => {
    const policy = candidate.revision.definition.modelPolicy;
    onUpdate({
      agentProfile: agentProfileReference(candidate),
      ...(policy.mode === "exact" ? {
        provider: policy.provider,
        model: policy.model,
        ...(policy.effort ? { effort: policy.effort } : {}),
      } : {}),
    });
  };
  const requiredExtensions = revision?.definition.requiredExtensionIds ?? [];
  const missingExtensions = requiredExtensions.filter((id) => !(node.config.extensionIds ?? []).includes(id));
  const requiredMcp = revision?.definition.requiredMcpServerIds ?? [];
  const missingMcp = node.config.mcpServers?.mode === "explicit"
    ? requiredMcp.filter((id) => !node.config.mcpServers?.serverIds.includes(id))
    : node.config.mcpServers?.mode === "none" ? requiredMcp : [];
  const instructionBytes = revision ? new TextEncoder().encode(revision.definition.instructions).byteLength : 0;

  return (
    <section className={`agent-profile-node-editor${issues.length ? " invalid" : ""}`} aria-labelledby={`agent-profile-node-${node.id}`}>
      <header><span aria-hidden="true">◈</span><div><strong id={`agent-profile-node-${node.id}`}>Reusable agent profile</strong><small>Exact revision on this one visible lane</small></div><b>{reference ? "Pinned" : "None"}</b></header>
      <label className="field"><span>profile revision</span><select value={reference?.profileId ?? ""} onChange={(event) => {
        const selected = choices.find((candidate) => candidate.profileId === event.target.value);
        if (selected) applyEntry(selected);
        else onUpdate({ agentProfile: undefined });
      }}><option value="">No profile</option>{choices.map((candidate) => <option key={candidate.profileId} value={candidate.profileId}>{candidate.revision.definition.name} · {candidate.sourceType} · {shortAgentProfileId(candidate.currentRevisionId)}</option>)}</select></label>
      {reference && revision && <>
        <div className="agent-profile-node-pin"><div><strong>{revision.definition.name}</strong><span>{revision.source.type === "plugin" ? `Plugin import · ${revision.source.format}` : `${revision.source.scope} native profile`}</span></div><code title={reference.revisionId}>{shortAgentProfileId(reference.revisionId)}</code><code title={reference.definitionDigest}>{reference.definitionDigest.slice(0, 12)}…</code></div>
        {updateAvailable && entry && <div className="agent-profile-update-available" role="status"><span><strong>Update available</strong> The historical pin remains admissible; task behavior will not change until you choose the current revision.</span><button type="button" disabled={!currentAvailable} onClick={() => applyEntry(entry)}>Update to {shortAgentProfileId(entry.currentRevisionId)}</button></div>}
        {!entry && revision.source.type === "native" && <p className="agent-profile-node-error" role="alert">This immutable revision is still inspectable, but its live native profile is deleted or no longer visible in this scope. New task admission is blocked until an eligible live profile entry exists.</p>}
        <dl className="agent-profile-node-facts"><div><dt>Model policy</dt><dd>{revision.definition.modelPolicy.mode === "exact" ? `${revision.definition.modelPolicy.provider}/${revision.definition.modelPolicy.model}${revision.definition.modelPolicy.effort ? ` · ${revision.definition.modelPolicy.effort}` : ""}` : "inherit visible candidate edge or node fallback"}</dd></div><div><dt>Instructions</dt><dd>{instructionBytes} bytes · definition <code title={revision.definitionDigest}>{revision.definitionDigest.slice(0, 12)}…</code></dd></div><div><dt>Context</dt><dd>existing node session · ordered prefix</dd></div><div><dt>Authority</dt><dd>requirements only · never expanded</dd></div></dl>
        {revision.source.type === "plugin" && <div className="agent-profile-plugin-owner"><strong>Required task plugin</strong><span>Task admission must explicitly include enabled plugin <code>{revision.source.pluginId}</code> at exact owner revision <code>{revision.source.pluginRevisionId}</code>. This node does not widen plugin selection.</span></div>}
        {(requiredExtensions.length > 0 || requiredMcp.length > 0) && <div className="agent-profile-requirements"><strong>Pre-existing task authority required</strong>{requiredExtensions.length > 0 && <div><span>Extensions</span>{requiredExtensions.map((id) => <code key={id} className={missingExtensions.includes(id) ? "missing" : "ready"}>{id}</code>)}</div>}{requiredMcp.length > 0 && <div><span>MCP servers</span>{requiredMcp.map((id) => <code key={id} className={missingMcp.includes(id) ? "missing" : "ready"}>{id}</code>)}</div>}{missingExtensions.length > 0 && <button type="button" disabled={new Set([...(node.config.extensionIds ?? []), ...requiredExtensions]).size > 16} onClick={() => onUpdate({ extensionIds: [...new Set([...(node.config.extensionIds ?? []), ...requiredExtensions])] })}>Mount required extension IDs on this node</button>}{missingMcp.length > 0 && <button type="button" disabled={new Set([...(node.config.mcpServers?.serverIds ?? []), ...requiredMcp]).size > 16} onClick={() => onUpdate({ mcpServers: { mode: "explicit", serverIds: [...new Set([...(node.config.mcpServers?.serverIds ?? []), ...requiredMcp])] } })}>Include required MCP IDs in node subset</button>}<p>These actions narrow already admitted catalogs. They do not install, select, connect, trust, or grant tools.</p></div>}
        <details className="agent-profile-node-instructions"><summary>Inspect immutable profile instructions and requirements</summary><p>{revision.definition.description || "No description."}</p><pre>{revision.definition.instructions || "(empty instruction prefix)"}</pre></details>
      </>}
      {reference && !revision && <p className="agent-profile-node-error" role="alert">The exact pinned revision could not be resolved in this registry scope. It was not silently replaced with the current revision.</p>}
      {issues.length > 0 && <ul className="agent-profile-node-issues" aria-label="Agent profile admission blockers">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
      {reference && <button type="button" className="btn" onClick={() => onUpdate({ agentProfile: undefined })}>Detach profile · keep visible node settings</button>}
      <p className="inspector-note">A profile contributes an instruction prefix, model constraint, and admission requirements to this existing lane only. Runtime, permissions, browser, workspace, Skills, MCP narrowing, role, timeout, and graph edges remain owned and visible on the node.</p>
    </section>
  );
}

export function Inspector(props: InspectorProps) {
  const { node, edge, providers } = props;

  if (edge) {
    const kind = edge.data?.kind ?? "success";
    const channel = edge.data?.channel ?? "control";
    return (
      <aside className="inspector">
        <div className="inspector-title">{channel === "data" ? "Typed value" : "Control route"}</div>
        <div className="field">
          <span>
            {edge.source}{edge.sourceHandle ? `:${edge.sourceHandle}` : ""} → {edge.target}{edge.targetHandle ? `:${edge.targetHandle}` : ""}
          </span>
        </div>
        {channel === "data" ? (
          <div className="edge-contract-card">
            <i style={{ background: routingDataTypeColor(edge.data?.dataType ?? "any") }} />
            <span>{routingDataTypeKey(edge.data?.dataType ?? "any")}</span>
            <small>type checked</small>
          </div>
        ) : (
          <label className="field">
            <span>outcome</span>
            <select value={kind} onChange={(e) => props.onUpdateEdge(edge.id, { kind: e.target.value as EdgeKind })}>
              <option value="success">success</option>
              <option value="limit">limit (rate-limit failover)</option>
              <option value="fail">fail (error failover)</option>
            </select>
          </label>
        )}
        <label className="field">
          <span>label</span>
          <input
            type="text"
            value={edge.data?.label ?? ""}
            placeholder="e.g. bugfix"
            onChange={(e) =>
              props.onUpdateEdge(edge.id, {
                label: e.target.value || undefined,
              })
            }
          />
        </label>
        <button
          className="btn btn-danger"
          onClick={() => props.onDeleteEdge(edge.id)}
        >
          delete edge
        </button>
      </aside>
    );
  }

  if (!node) {
    return (
      <aside className="inspector inspector-empty">
        <div className="inspector-title">Inspector</div>
        <p>select a node or edge to configure it</p>
      </aside>
    );
  }

  const gn = node.data.node;
  const cfg = gn.config;
  const isModelLike = gn.type === "model" || gn.type === "review";
  const isClassify = gn.type === "classify";
  const isFanout = gn.type === "fanout";
  const isCondition = gn.type === "condition";
  const isAdaptive = gn.type === "adaptive";
  const isProviderState = gn.type === "provider-state";
  const isLiteral = gn.type === "literal";
  const isTypedList = gn.type === "typed-list";
  const isListUpdate = gn.type === "list-update";
  const isListSelect = gn.type === "list-select";
  const isListSlice = gn.type === "list-slice";
  const isEnvelope = gn.type === "envelope";
  const isEnvelopeGet = gn.type === "envelope-get";
  const isFactGate = gn.type === "fact-gate";
  const isRubricExaminer = gn.type === "rubric-examiner";
  const isModelMap = gn.type === "model-map";
  const isSynthesisJudge = gn.type === "synthesis-judge";
  const isVerdictRouter = gn.type === "verdict-router";
  const isLoopRegion = gn.type === "loop-region";
  const isLoopState = gn.type === "loop-state";
  const isLoopAction = gn.type === "loop-next" || gn.type === "loop-break" || gn.type === "loop-continue";
  const isLoopPlanBuilder = gn.type === "loop-plan-builder";
  const isLoopPlanGate = gn.type === "loop-plan-gate";
  const isCompare = gn.type === "compare";
  const isLogic = gn.type === "logic";
  const isSwitch = gn.type === "switch";
  const isBranch = gn.type === "branch";
  const isMemoryRecall = gn.type === "memory-recall";
  const isModelFit = gn.type === "model-fit";
  const isModelExperiment = gn.type === "model-experiment";
  const isMemoryWrite = gn.type === "memory-write";
  const isReflection = gn.type === "reflection";
  const supportsMcp = isModelLike || isClassify || isAdaptive || isRubricExaminer || isModelMap
    || isSynthesisJudge || isModelExperiment || isReflection;
  const efforts = reasoningLevels(providers, cfg.provider, cfg.model);
  const reflectionEfforts = reasoningLevels(providers, cfg.reflection?.provider, cfg.reflection?.model);
  const ports = getRoutingPorts(gn);
  const graphNodes = props.graphNodes ?? [];
  const agentProfileRevision = resolveAgentProfileRevision(props.agentProfiles, cfg.agentProfile, props.agentProfileRevisions);
  const exactAgentProfile = agentProfileRevision?.definition.modelPolicy.mode === "exact";
  const loopOptions = graphNodes.filter((candidate) => {
    if (candidate.type !== "loop-region" || candidate.id === gn.id) return false;
    let cursor: GraphNode | undefined = candidate;
    const seen = new Set<string>();
    while (cursor?.parentLoopId && !seen.has(cursor.parentLoopId)) {
      if (cursor.parentLoopId === gn.id) return false;
      seen.add(cursor.parentLoopId);
      cursor = graphNodes.find((item) => item.id === cursor?.parentLoopId);
    }
    return true;
  });

  return (
    <aside className="inspector">
      <div className="inspector-title">
        {gn.type} node <code>{gn.id}</code>
      </div>
      <label className="field">
        <span>label</span>
        <input
          type="text"
          value={gn.label}
          onChange={(e) => props.onUpdateNode(gn.id, { label: e.target.value })}
        />
      </label>

      {gn.type !== "input" && (
        <label className="field loop-scope-field">
          <span>lexical loop scope</span>
          <select value={gn.parentLoopId ?? ""} onChange={(event) => props.onUpdateNode(gn.id, { parentLoopId: event.target.value || undefined })}>
            <option value="">root workflow</option>
            {loopOptions.map((loop) => <option key={loop.id} value={loop.id}>{loop.label} · {loop.id}</option>)}
          </select>
          <small>Scope is explicit. Moving geometry alone never changes membership.</small>
        </label>
      )}

      {isFactGate && (
        <section className="fact-gate-editor">
          <label className="field"><span>deterministic operator</span><select value={cfg.factGate?.operator ?? "equals"} onChange={(event) => props.onUpdateConfig(gn.id, { factGate: { ...cfg.factGate!, operator: event.target.value as LoopConfig extends never ? never : NonNullable<typeof cfg.factGate>["operator"] } })}>
            {(["equals", "not-equals", "contains", "greater-than", "at-least", "less-than", "at-most", "exists", "is-known", "is-unknown"] as const).map((operator) => <option key={operator} value={operator}>{operator}</option>)}
          </select></label>
          {!(["exists", "is-known", "is-unknown"] as string[]).includes(cfg.factGate?.operator ?? "equals") && <DataValueField type="any" value={cfg.factGate?.expected ?? true} label="configured expected value (connected input wins)" onChange={(expected) => props.onUpdateConfig(gn.id, { factGate: { ...cfg.factGate!, expected } })} />}
          <label className="field"><span>missing or unavailable fact</span><select value={cfg.factGate?.missing ?? "unknown"} onChange={(event) => props.onUpdateConfig(gn.id, { factGate: { ...cfg.factGate!, missing: event.target.value as "unknown" | "error" } })}><option value="unknown">emit explicit unknown assessment</option><option value="error">stop this route with an error</option></select></label>
          <label className="field"><span>human-readable purpose</span><textarea rows={3} value={cfg.factGate?.reason ?? ""} placeholder="Why this fact decides the next route" onChange={(event) => props.onUpdateConfig(gn.id, { factGate: { ...cfg.factGate!, reason: event.target.value || undefined } })} /></label>
          <p className="inspector-note">This node never calls a model and never coerces a value to Boolean. It emits a typed assessment with pass, fail, or unknown plus cited evidence.</p>
        </section>
      )}

      {isRubricExaminer && cfg.rubricExaminer && (
        <section className="rubric-examiner-editor">
          <div className="loop-plan-truth"><span>MODEL-BACKED, TYPED RESULT</span><p>The subject, evidence, model-fit memory, selected model, threshold, and unknown route are all visible. Free prose never becomes a Boolean.</p></div>
          <label className="field"><span>examiner selection</span><select value={cfg.rubricExaminer.selection} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, selection: event.target.value as "fixed" | "least-cost-qualified" } })}>
            <option value="least-cost-qualified">least-cost qualified (evidence-aware)</option>
            <option value="fixed">fixed provider / model</option>
          </select></label>
          <label className="field"><span>examination stage</span><select value={cfg.rubricExaminer.stage} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, stage: event.target.value as NonNullable<typeof cfg.rubricExaminer>["stage"] } })}>
            {(["route", "plan", "propose", "judge", "execute", "verify"] as const).map((stage) => <option key={stage} value={stage}>{stage}</option>)}
          </select></label>
          <label className="field"><span>rubric</span><textarea rows={7} value={cfg.rubricExaminer.rubric} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, rubric: event.target.value } })} /></label>
          <div className="loop-bound-grid">
            <label className="field"><span>pass threshold</span><input type="number" min={0} max={1} step={0.01} value={cfg.rubricExaminer.passThreshold} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, passThreshold: Number(event.target.value) } })} /></label>
            <label className="field"><span>malformed / unavailable result</span><select value={cfg.rubricExaminer.unknownPolicy} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, unknownPolicy: event.target.value as "route-unknown" | "error" } })}><option value="route-unknown">emit typed unknown</option><option value="error">fail this route</option></select></label>
          </div>
          {cfg.rubricExaminer.selection === "least-cost-qualified" ? (
            <>
              <div className="loop-bound-grid">
                <label className="field"><span>minimum evidence confidence</span><input type="number" min={0} max={1} step={0.01} value={cfg.rubricExaminer.minConfidence ?? 0} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, minConfidence: Number(event.target.value) } })} /></label>
                <label className="field"><span>minimum observed outcome lower bound</span><input type="number" min={0} max={1} step={0.01} value={cfg.rubricExaminer.minSuccessLow ?? 0} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, minSuccessLow: Number(event.target.value) } })} /></label>
              </div>
              <label className="field"><span>maximum candidates considered</span><input type="number" min={1} max={32} value={cfg.rubricExaminer.maxCandidates ?? 12} onChange={(event) => props.onUpdateConfig(gn.id, { rubricExaminer: { ...cfg.rubricExaminer!, maxCandidates: Math.max(1, Math.trunc(Number(event.target.value) || 1)) } })} /></label>
              <p className="inspector-note">Connect a Model Fit snapshot to make contextual memory explicit. Only configured, live, modality-compatible candidates are considered. If observed time/token proxies are not comparable, capability and fit decide; unknown monetary cost is never treated as zero.</p>
            </>
          ) : (
            <>
              <label className="field"><span>runtime</span><select value={cfg.runtime ?? "acp"} onChange={(event) => props.onUpdateConfig(gn.id, { runtime: event.target.value as "legacy" | "acp" })}><option value="acp">ACP session</option><option value="legacy">legacy one-shot transport</option></select></label>
              <ModelPickers provider={cfg.provider} model={cfg.model} providers={providers} onProvider={(provider) => props.onUpdateConfig(gn.id, { provider, model: undefined, runtime: provider === "kimi-api" ? "legacy" : (cfg.runtime ?? "acp") })} onModel={(model) => props.onUpdateConfig(gn.id, { model })} />
              <label className="field"><span>reasoning effort</span><select value={cfg.effort ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { effort: event.target.value || undefined })}><option value="">provider default</option>{efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</select></label>
            </>
          )}
          <label className="field"><span>timeout (sec)</span><input type="number" min={1} value={cfg.timeoutSec ?? 600} onChange={(event) => props.onUpdateConfig(gn.id, { timeoutSec: Number(event.target.value) || undefined })} /></label>
          <p className="inspector-note">The model must return one schema-validated assessment that agrees with this threshold and cites only connected evidence IDs. A separate Verdict Router makes pass, fail, and unknown paths visible.</p>
        </section>
      )}

      {isModelMap && cfg.modelMap && (
        <section className="model-map-editor">
          <div className="loop-plan-truth"><span>BOUNDED READ-ONLY LANES</span><p>Each connected candidate model runs the same visible subject in its own lane. Lanes never write shared state; complete, partial, and failed are separate visible control routes.</p></div>
          <label className="field"><span>lane stage</span><select value={cfg.modelMap.stage} onChange={(event) => props.onUpdateConfig(gn.id, { modelMap: { ...cfg.modelMap!, stage: event.target.value as NonNullable<typeof cfg.modelMap>["stage"] } })}>
            {(["plan", "propose", "judge", "verify"] as const).map((stage) => <option key={stage} value={stage}>{stage}</option>)}
          </select></label>
          <div className="loop-bound-grid">
            <label className="field"><span>maximum candidates</span><input type="number" min={1} max={16} value={cfg.modelMap.maxCandidates} onChange={(event) => props.onUpdateConfig(gn.id, { modelMap: { ...cfg.modelMap!, maxCandidates: Math.max(1, Math.trunc(Number(event.target.value) || 1)) } })} /></label>
            <label className="field"><span>parallel lanes</span><input type="number" min={1} max={4} value={cfg.modelMap.maxParallel} onChange={(event) => props.onUpdateConfig(gn.id, { modelMap: { ...cfg.modelMap!, maxParallel: Math.max(1, Math.trunc(Number(event.target.value) || 1)) } })} /></label>
          </div>
          <label className="field"><span>lane failure policy</span><select value={cfg.modelMap.failurePolicy} onChange={(event) => props.onUpdateConfig(gn.id, { modelMap: { ...cfg.modelMap!, failurePolicy: event.target.value as "allow-partial" | "require-all" } })}><option value="allow-partial">allow partial — failed lanes stay visible</option><option value="require-all">require all — one failure fails the batch</option></select></label>
          <p className="inspector-note">Connect a typed list of candidate models. Each lane result is a typed model-result value with provider, model, status, and usage visible.</p>
        </section>
      )}

      {isSynthesisJudge && cfg.synthesisJudge && (
        <section className="synthesis-judge-editor">
          <div className="loop-plan-truth"><span>MODEL-BACKED, TYPED RESULT</span><p>The connected model results, judge model fit, selected judge, threshold, and unknown route are all visible. The synthesis cites every contributing result; free prose never becomes a Boolean.</p></div>
          <label className="field"><span>judge selection</span><select value={cfg.synthesisJudge.selection} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, selection: event.target.value as "fixed" | "least-cost-qualified" } })}>
            <option value="least-cost-qualified">least-cost qualified (evidence-aware)</option>
            <option value="fixed">fixed provider / model</option>
          </select></label>
          <label className="field"><span>synthesis instruction</span><textarea rows={4} value={cfg.synthesisJudge.instruction} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, instruction: event.target.value } })} /></label>
          <label className="field"><span>rubric</span><textarea rows={7} value={cfg.synthesisJudge.rubric} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, rubric: event.target.value } })} /></label>
          <div className="loop-bound-grid">
            <label className="field"><span>pass threshold</span><input type="number" min={0} max={1} step={0.01} value={cfg.synthesisJudge.passThreshold} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, passThreshold: Number(event.target.value) } })} /></label>
            <label className="field"><span>malformed / unavailable result</span><select value={cfg.synthesisJudge.unknownPolicy} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, unknownPolicy: event.target.value as "route-unknown" | "error" } })}><option value="route-unknown">emit typed unknown</option><option value="error">fail this route</option></select></label>
          </div>
          {cfg.synthesisJudge.selection === "least-cost-qualified" ? (
            <>
              <div className="loop-bound-grid">
                <label className="field"><span>minimum evidence confidence</span><input type="number" min={0} max={1} step={0.01} value={cfg.synthesisJudge.minConfidence ?? 0} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, minConfidence: Number(event.target.value) } })} /></label>
                <label className="field"><span>minimum observed outcome lower bound</span><input type="number" min={0} max={1} step={0.01} value={cfg.synthesisJudge.minSuccessLow ?? 0} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, minSuccessLow: Number(event.target.value) } })} /></label>
              </div>
              <label className="field"><span>maximum candidates considered</span><input type="number" min={1} max={32} value={cfg.synthesisJudge.maxCandidates ?? 12} onChange={(event) => props.onUpdateConfig(gn.id, { synthesisJudge: { ...cfg.synthesisJudge!, maxCandidates: Math.max(1, Math.trunc(Number(event.target.value) || 1)) } })} /></label>
              <p className="inspector-note">Connect a judge-stage Model Fit snapshot to make contextual memory explicit. Only configured, live, modality-compatible judge candidates are considered. If observed time/token proxies are not comparable, capability and fit decide; unknown monetary cost is never treated as zero.</p>
            </>
          ) : (
            <>
              <label className="field"><span>runtime</span><select value={cfg.runtime ?? "acp"} onChange={(event) => props.onUpdateConfig(gn.id, { runtime: event.target.value as "legacy" | "acp" })}><option value="acp">ACP session</option><option value="legacy">legacy one-shot transport</option></select></label>
              <ModelPickers provider={cfg.provider} model={cfg.model} providers={providers} onProvider={(provider) => props.onUpdateConfig(gn.id, { provider, model: undefined, runtime: provider === "kimi-api" ? "legacy" : (cfg.runtime ?? "acp") })} onModel={(model) => props.onUpdateConfig(gn.id, { model })} />
              <label className="field"><span>reasoning effort</span><select value={cfg.effort ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { effort: event.target.value || undefined })}><option value="">provider default</option>{efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</select></label>
            </>
          )}
          <label className="field"><span>timeout (sec)</span><input type="number" min={1} value={cfg.timeoutSec ?? 600} onChange={(event) => props.onUpdateConfig(gn.id, { timeoutSec: Number(event.target.value) || undefined })} /></label>
          <p className="inspector-note">The judge must return one schema-validated synthesis that agrees with this threshold and attributes every cited model result. With no usable sources the verdict is an explicit unknown, never a silent pass.</p>
        </section>
      )}

      {isVerdictRouter && <p className="inspector-note">Routes only the exact assessment verdict. Pass, fail, and unknown are separate visible control paths; unknown is never treated as failure.</p>}

      {isLoopRegion && cfg.loop && (
        <>
          <div className="loop-bound-grid">
            <label className="field"><span>maximum iterations</span><input type="number" min={1} max={100000} step={1} value={cfg.loop.maxIterations} onChange={(event) => props.onUpdateConfig(gn.id, { loop: { ...cfg.loop!, maxIterations: Math.max(1, Math.trunc(Number(event.target.value) || 1)) } })} /></label>
            <label className="field"><span>maximum elapsed ms</span><input type="number" min={1} max={2592000000} step={1000} value={cfg.loop.maxElapsedMs ?? ""} placeholder="optional" onChange={(event) => props.onUpdateConfig(gn.id, { loop: { ...cfg.loop!, maxElapsedMs: event.target.value ? Math.max(1, Math.trunc(Number(event.target.value))) : undefined } })} /></label>
          </div>
          <LoopInterfaceEditor nodeId={gn.id} loop={cfg.loop} onChange={(loop) => props.onUpdateConfig(gn.id, { loop })} />
          <p className="inspector-note">Each entry begins a named body route. Break nodes choose a named exit. Exhaustion and errors are distinct from successful completion, and all bounds survive restart once the durable scheduler is enabled.</p>
        </>
      )}

      {isLoopState && cfg.loopState && (
        <section className="loop-state-editor">
          <div className="loop-plan-truth"><span>VISIBLE ONE-ITERATION DELAY</span><p>Initial is frozen once when the owning loop activates. Current emits that value in iteration one, then the value sampled from Next at each explicit Next/Continue boundary. Break preserves Current and discards an uncommitted proposal.</p></div>
          <LoopStateTypeField value={cfg.loopState.valueType} onChange={(valueType) => props.onUpdateConfig(gn.id, { loopState: { ...cfg.loopState!, valueType } })} />
          <label className="field"><span>maximum serialized state bytes</span><input type="number" min={1024} max={4194304} step={1024} value={cfg.loopState.maxBytes} onChange={(event) => props.onUpdateConfig(gn.id, { loopState: { ...cfg.loopState!, maxBytes: Math.min(4_194_304, Math.max(1_024, Math.trunc(Number(event.target.value) || 1_024))) } })} /></label>
          <p className="inspector-note">Feedback is legal only through this node’s Next input. The compiler still rejects every ordinary data cycle. All Loop State nodes owned by the same region commit atomically, and state never crosses task or loop activations.</p>
        </section>
      )}

      {isLoopAction && <p className="inspector-note">Connect this node’s patterned control edge to a visible port on an enclosing Loop Region. Its optional assessment input records the exact reason for the transfer. The compiler rejects hidden back-edges and non-ancestor targets.</p>}

      {isLoopPlanBuilder && cfg.loopPlan && (() => {
        const target = graphNodes.find((candidate) => candidate.id === cfg.loopPlan?.targetLoopId && candidate.type === "loop-region");
        const entries = target?.config.loop?.entries ?? [];
        return (
          <section className="loop-plan-builder-editor">
            <div className="loop-plan-truth"><span>DATA, NOT HIDDEN CODE</span><p>The authored region is the reusable grammar. Each emitted value is one visible, bounded, purpose-specific activation that lists can add, remove, select, and pass onward.</p></div>
            <label className="field"><span>authored Loop Region template</span><select value={cfg.loopPlan.targetLoopId} onChange={(event) => {
              const nextTarget = graphNodes.find((candidate) => candidate.id === event.target.value && candidate.type === "loop-region");
              const firstEntry = nextTarget?.config.loop?.entries[0]?.id ?? "";
              const hardIterations = nextTarget?.config.loop?.maxIterations ?? cfg.loopPlan!.maxIterations;
              props.onUpdateConfig(gn.id, { loopPlan: { ...cfg.loopPlan!, targetLoopId: event.target.value, entryId: firstEntry, maxIterations: Math.min(cfg.loopPlan!.maxIterations, hardIterations) } });
            }}><option value="">— choose visible region —</option>{graphNodes.filter((candidate) => candidate.type === "loop-region").map((loop) => <option key={loop.id} value={loop.id}>{loop.label} · {loop.id}</option>)}</select></label>
            <label className="field"><span>named entry</span><select value={cfg.loopPlan.entryId} disabled={!target} onChange={(event) => props.onUpdateConfig(gn.id, { loopPlan: { ...cfg.loopPlan!, entryId: event.target.value } })}><option value="">— choose entry —</option>{entries.map((entry) => <option key={entry.id} value={entry.id}>{entry.label} · {entry.id}</option>)}</select></label>
            <label className="field"><span>default purpose (connected text can override)</span><textarea rows={3} value={cfg.loopPlan.purpose} onChange={(event) => props.onUpdateConfig(gn.id, { loopPlan: { ...cfg.loopPlan!, purpose: event.target.value } })} /></label>
            <div className="loop-bound-grid">
              <label className="field"><span>instance max iterations</span><input type="number" min={1} max={target?.config.loop?.maxIterations ?? 100000} value={cfg.loopPlan.maxIterations} onChange={(event) => props.onUpdateConfig(gn.id, { loopPlan: { ...cfg.loopPlan!, maxIterations: Math.max(1, Math.trunc(Number(event.target.value) || 1)) } })} /></label>
              <label className="field"><span>instance max elapsed ms</span><input type="number" min={1} max={target?.config.loop?.maxElapsedMs ?? 2592000000} value={cfg.loopPlan.maxElapsedMs ?? ""} placeholder="template bound" onChange={(event) => props.onUpdateConfig(gn.id, { loopPlan: { ...cfg.loopPlan!, maxElapsedMs: event.target.value ? Math.max(1, Math.trunc(Number(event.target.value))) : undefined } })} /></label>
            </div>
            <LoopConditionEditor conditions={cfg.loopPlan.conditions} onChange={(conditions) => props.onUpdateConfig(gn.id, { loopPlan: { ...cfg.loopPlan!, conditions } })} />
            <p className="inspector-note">Optional work-item, model-candidate, bindings, conditions, and purpose ports freeze situational inputs into the plan. The instance can only narrow its template’s hard limits.</p>
          </section>
        );
      })()}

      {isLoopPlanGate && (
        <section className="fact-gate-editor">
          <label className="field"><span>condition ID from active plan</span><input value={cfg.loopPlanGate?.conditionId ?? ""} placeholder="work-complete" onChange={(event) => props.onUpdateConfig(gn.id, { loopPlanGate: { conditionId: event.target.value } })} /></label>
          <p className="inspector-note">The active plan and observed fact are explicit typed inputs. This node evaluates only the selected declarative predicate, then emits pass, fail, or unknown for visible routing.</p>
        </section>
      )}

      {isModelLike && (
        <>
          <AgentProfileNodeEditor
            node={gn}
            graph={props.graph}
            catalog={props.agentProfiles}
            historical={props.agentProfileRevisions}
            onUpdate={(patch) => props.onUpdateConfig(gn.id, patch)}
          />
          <div className="loop-plan-truth">
            <span>VISIBLE MODEL SELECTION</span>
            <p>{exactAgentProfile ? "The profile pins the exact provider/model tuple. Candidate input is forbidden; the locked values remain visible below." : "Connect a typed model-candidate to select provider, model, and reasoning level at runtime. The fixed pickers below are the explicit fallback when that port is not connected."}</p>
          </div>
          <label className="field">
            <span>runtime</span>
            <select
              value={cfg.runtime ?? "legacy"}
              onChange={(e) =>
                props.onUpdateConfig(gn.id, {
                  runtime: e.target.value as "legacy" | "acp",
                })
              }
            >
              <option value="acp">ACP session (recommended)</option>
              <option value="legacy">legacy one-shot CLI</option>
            </select>
          </label>
          {cfg.runtime === "acp" && (
            <>
              <label className="field">
                <span>approval policy</span>
                <select
                  value={cfg.permissionPolicy ?? "ask"}
                  onChange={(e) =>
                    props.onUpdateConfig(gn.id, {
                      permissionPolicy: e.target.value as "ask" | "allow" | "deny",
                    })
                  }
                >
                  <option value="ask">ask in run console</option>
                  <option value="allow">allow once automatically</option>
                  <option value="deny">deny automatically</option>
                </select>
              </label>
              <label className="field">
                <span>ACP session mode (optional)</span>
                <input
                  type="text"
                  value={cfg.sessionMode ?? ""}
                  placeholder="agent / read-only / plan"
                  onChange={(e) =>
                    props.onUpdateConfig(gn.id, {
                      sessionMode: e.target.value || undefined,
                    })
                  }
                />
              </label>
              <label className="field">
                <span>browser tools</span>
                <select
                  value={cfg.browserMode ?? "off"}
                  onChange={(e) =>
                    props.onUpdateConfig(gn.id, {
                      browserMode: e.target.value as "off" | "headless" | "headed",
                    })
                  }
                >
                  <option value="off">off</option>
                  <option value="headless">Playwright headless (isolated)</option>
                  <option value="headed">Playwright window (isolated)</option>
                </select>
              </label>
            </>
          )}
          <ModelPickers
            provider={cfg.provider}
            model={cfg.model}
            providers={providers}
            disabled={exactAgentProfile}
            onProvider={(provider) =>
              props.onUpdateConfig(gn.id, {
                provider,
                model: undefined,
                runtime: provider === "kimi-api" ? "legacy" : (cfg.runtime ?? "acp"),
              })
            }
            onModel={(model) => props.onUpdateConfig(gn.id, { model })}
          />
          <label className="field">
            <span>effort</span>
            <select
              value={cfg.effort ?? ""}
              disabled={Boolean(exactAgentProfile && agentProfileRevision?.definition.modelPolicy.mode === "exact" && agentProfileRevision.definition.modelPolicy.effort)}
              onChange={(e) =>
                props.onUpdateConfig(gn.id, {
                  effort: e.target.value || undefined,
                })
              }
            >
              <option value="">(default)</option>
              {efforts.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>role (system prefix)</span>
            <textarea
              rows={5}
              value={cfg.role ?? ""}
              placeholder={
                gn.type === "review"
                  ? "You are the reviewer…"
                  : "You are the implementer…"
              }
              onChange={(e) => props.onUpdateConfig(gn.id, { role: e.target.value })}
            />
          </label>
          <label className="field">
            <span>timeout (sec)</span>
            <input
              type="number"
              min={1}
              value={cfg.timeoutSec ?? 1800}
              onChange={(e) =>
                props.onUpdateConfig(gn.id, {
                  timeoutSec: Number(e.target.value) || undefined,
                })
              }
            />
          </label>
        </>
      )}

      {isClassify && (
        <>
          <label className="field">
            <span>runtime</span>
            <select
              value={cfg.runtime ?? "legacy"}
              onChange={(event) =>
                props.onUpdateConfig(gn.id, {
                  runtime: event.target.value as "legacy" | "acp",
                })
              }
            >
              <option value="acp">ACP session (recommended)</option>
              <option value="legacy">legacy one-shot CLI</option>
            </select>
          </label>
          {cfg.runtime === "acp" && (
            <label className="field">
              <span>approval policy</span>
              <select
                value={cfg.permissionPolicy ?? "deny"}
                onChange={(event) =>
                  props.onUpdateConfig(gn.id, {
                    permissionPolicy: event.target.value as "ask" | "allow" | "deny",
                  })
                }
              >
                <option value="deny">deny tools (recommended)</option>
                <option value="ask">ask in run console</option>
                <option value="allow">allow automatically</option>
              </select>
            </label>
          )}
          <label className="field">
            <span>classes (comma separated)</span>
            <input
              type="text"
              value={(cfg.classes ?? []).join(", ")}
              placeholder="bugfix, feature, refactor"
              onChange={(e) =>
                props.onUpdateConfig(gn.id, {
                  classes: e.target.value
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </label>
          <div className="field">
            <span>classifier model</span>
          </div>
          <ModelPickers
            provider={cfg.classifierModel?.provider}
            model={cfg.classifierModel?.model}
            providers={providers}
            onProvider={(provider) =>
              props.onUpdateConfig(gn.id, {
                classifierModel: { provider, model: "" },
              })
            }
            onModel={(model) =>
              props.onUpdateConfig(gn.id, {
                classifierModel: {
                  provider: cfg.classifierModel?.provider ?? "",
                  model,
                },
              })
            }
          />
          <label className="field">
            <span>classifier effort</span>
            <select value={cfg.effort ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { effort: event.target.value || undefined })}>
              <option value="">(default)</option>
              {reasoningLevels(providers, cfg.classifierModel?.provider, cfg.classifierModel?.model).map((level) => <option key={level} value={level}>{level}</option>)}
            </select>
          </label>
          <p className="inspector-note">
            add one success edge per class, with the edge label set to the
            class name
          </p>
        </>
      )}

      {isCondition && (
        <>
          <label className="field">
            <span>signal</span>
            <select
              value={cfg.condition?.signal ?? "complexity"}
              onChange={(event) => {
                const signal = event.target.value as NonNullable<typeof cfg.condition>["signal"];
                const booleanSignal = ["requires-browser", "requires-vision", "parallel-beneficial", "provider-available"].includes(signal);
                props.onUpdateConfig(gn.id, {
                  condition: {
                    signal,
                    operator: signal === "complexity" ? "at-least" : "equals",
                    value: signal === "complexity" ? "4" : booleanSignal ? "true" : "text-code",
                    ...(signal === "provider-available" && cfg.condition?.provider ? { provider: cfg.condition.provider } : {}),
                  },
                });
              }}
            >
              <option value="complexity">task complexity (1–5)</option>
              <option value="task-kind">task kind</option>
              <option value="requires-browser">requires browser</option>
              <option value="requires-vision">requires vision</option>
              <option value="parallel-beneficial">parallel proposals useful</option>
              <option value="provider-available">provider available now</option>
            </select>
          </label>
          {cfg.condition?.signal === "provider-available" && (
            <label className="field">
              <span>provider</span>
              <select value={cfg.condition.provider ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { condition: { ...cfg.condition!, provider: event.target.value as NonNullable<typeof cfg.condition>["provider"] } })}>
                <option value="">— pick —</option>
                {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.id}</option>)}
              </select>
            </label>
          )}
          <label className="field">
            <span>operator</span>
            <select value={cfg.condition?.operator ?? "equals"} onChange={(event) => props.onUpdateConfig(gn.id, { condition: { ...cfg.condition!, operator: event.target.value as NonNullable<typeof cfg.condition>["operator"] } })}>
              <option value="equals">equals</option>
              <option value="contains">contains</option>
              <option value="at-least">at least</option>
            </select>
          </label>
          <label className="field">
            <span>value</span>
            <input value={cfg.condition?.value ?? ""} placeholder="true, text-code, 4…" onChange={(event) => props.onUpdateConfig(gn.id, { condition: { ...cfg.condition!, value: event.target.value } })} />
          </label>
          <p className="inspector-note">Connect the named true and false handles. The predicate is deterministic and is recorded in the task transcript.</p>
        </>
      )}

      {isAdaptive && (
        <>
          <label className="field">
            <span>routing objective</span>
            <select value={cfg.strategy ?? "balanced"} onChange={(event) => props.onUpdateConfig(gn.id, { strategy: event.target.value as NonNullable<typeof cfg.strategy> })}>
              <option value="balanced">balanced capability + availability</option>
              <option value="quality">quality first</option>
              <option value="throughput">throughput first</option>
            </select>
          </label>
          <label className="field">
            <span>independent proposals (max)</span>
            <input type="number" min={1} max={4} value={cfg.maxParallel ?? 2} onChange={(event) => props.onUpdateConfig(gn.id, { maxParallel: Number(event.target.value) || 1 })} />
          </label>
          <label className="field">
            <span>execution / verification waves</span>
            <input type="number" min={1} max={5} value={cfg.maxWaves ?? 2} onChange={(event) => props.onUpdateConfig(gn.id, { maxWaves: Number(event.target.value) || 1 })} />
          </label>
          <label className="field checkbox-field">
            <input type="checkbox" checked={cfg.independentReview !== false} onChange={(event) => props.onUpdateConfig(gn.id, { independentReview: event.target.checked })} />
            <span>independent verification on non-trivial work</span>
          </label>
          <label className="field">
            <span>implementation approval policy</span>
            <select value={cfg.permissionPolicy ?? "ask"} onChange={(event) => props.onUpdateConfig(gn.id, { permissionPolicy: event.target.value as "ask" | "allow" | "deny" })}>
              <option value="ask">ask in run console</option>
              <option value="allow">allow once automatically</option>
              <option value="deny">deny modifications</option>
            </select>
          </label>
          <label className="field">
            <span>browser tools when needed</span>
            <select value={cfg.browserMode ?? "headless"} onChange={(event) => props.onUpdateConfig(gn.id, { browserMode: event.target.value as "off" | "headless" | "headed" })}>
              <option value="headless">headless</option>
              <option value="headed">visible isolated browser</option>
              <option value="off">off</option>
            </select>
          </label>
          <label className="field">
            <span>side-by-side learning</span>
            <select value={cfg.modelExperiment?.mode ?? "auto"} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, mode: event.target.value as "auto" | "always" | "never" } })}>
              <option value="auto">only when information value justifies cost</option>
              <option value="always">always compare (expensive)</option>
              <option value="never">never compare</option>
            </select>
          </label>
          <label className="field">
            <span>skill context to learn</span>
            <select value={cfg.modelExperiment?.stage ?? "execute"} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, stage: event.target.value as "plan" | "execute" | "verify" } })}>
              <option value="plan">planning</option>
              <option value="execute">implementation / solution</option>
              <option value="verify">verification / review</option>
            </select>
          </label>
          <label className="field">
            <span>comparison value threshold</span>
            <input type="number" min={0.2} max={0.95} step={0.01} value={cfg.modelExperiment?.minValue ?? 0.62} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, minValue: Number(event.target.value) || 0.62 } })} />
          </label>
          <p className="inspector-note">Each stage combines declared capability, live availability, and bounded project-specific evidence. Side-by-side runs are read-only, confidence-aware, cooldown-limited, and judged independently.</p>
        </>
      )}

      {(isModelLike || isAdaptive) && (
        <NodeExtensionControls
          nodeId={gn.id}
          extensionIds={cfg.extensionIds ?? []}
          extensionArgs={cfg.extensionArgs ?? {}}
          implicit={cfg.implicitExtensions ?? "inherit"}
          maxArgumentBytes={props.maxExtensionArgumentBytes ?? DEFAULT_EXTENSION_ARGUMENT_BYTES}
          onUpdate={(patch) => props.onUpdateConfig(gn.id, patch)}
        />
      )}

      {supportsMcp && (
        <NodeMcpControls
          nodeId={gn.id}
          value={cfg.mcpServers}
          onChange={(mcpServers) => props.onUpdateConfig(gn.id, { mcpServers })}
        />
      )}

      {isMemoryRecall && (
        <>
          <label className="field">
            <span>memory scope</span>
            <select value={cfg.memoryRecall?.scope ?? "both"} onChange={(event) => props.onUpdateConfig(gn.id, { memoryRecall: { ...cfg.memoryRecall, scope: event.target.value as "project" | "global" | "both" } })}>
              <option value="both">project + global experience</option>
              <option value="project">current project only</option>
              <option value="global">cross-project only</option>
            </select>
          </label>
          <label className="field"><span>search / topic (optional)</span><input value={cfg.memoryRecall?.query ?? ""} placeholder="authentication, React, migrations…" onChange={(event) => props.onUpdateConfig(gn.id, { memoryRecall: { ...cfg.memoryRecall, query: event.target.value || undefined } })} /></label>
          <label className="field"><span>task kind override (optional)</span><select value={cfg.memoryRecall?.taskKind ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { memoryRecall: { ...cfg.memoryRecall, taskKind: event.target.value || undefined } })}><option value="">infer from task</option>{["simple", "text-code", "architecture", "review", "research", "multimodal", "general"].map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select></label>
          <p className="inspector-note">Outputs the current best-supported model, confidence, whether another comparison is worthwhile, and the underlying evidence bundle. It never returns an exclusion list.</p>
        </>
      )}

      {isModelFit && (
        <section className="model-fit-editor">
          <label className="field"><span>evidence scope</span><select value={cfg.modelFit?.scope ?? "both"} onChange={(event) => props.onUpdateConfig(gn.id, { modelFit: { ...cfg.modelFit, scope: event.target.value as "project" | "global" | "both" } })}><option value="both">project-weighted + cross-project prior</option><option value="project">project-context estimator</option><option value="global">global evidence only</option></select></label>
          <label className="field"><span>work stage</span><select value={cfg.modelFit?.stage ?? "judge"} onChange={(event) => props.onUpdateConfig(gn.id, { modelFit: { ...cfg.modelFit, stage: event.target.value as NonNullable<typeof cfg.modelFit>["stage"] } })}>{(["route", "plan", "propose", "judge", "execute", "verify"] as const).map((stage) => <option key={stage} value={stage}>{stage}</option>)}</select></label>
          <label className="field"><span>task kind override</span><input value={cfg.modelFit?.taskKind ?? ""} placeholder="infer from current task" onChange={(event) => props.onUpdateConfig(gn.id, { modelFit: { ...cfg.modelFit, taskKind: event.target.value || undefined } })} /></label>
          <label className="field"><span>task category override</span><input value={cfg.modelFit?.taskCategory ?? ""} placeholder="infer exact category" onChange={(event) => props.onUpdateConfig(gn.id, { modelFit: { ...cfg.modelFit, taskCategory: event.target.value || undefined } })} /></label>
          <label className="field"><span>project area override</span><input value={cfg.modelFit?.projectArea ?? ""} placeholder="infer from task and references" onChange={(event) => props.onUpdateConfig(gn.id, { modelFit: { ...cfg.modelFit, projectArea: event.target.value || undefined } })} /></label>
          <p className="inspector-note">Freezes the model knowledge relevant to this exact task kind, category, project area, stage, and reasoning level. Outputs expose contributor counts, outcome intervals, judged quality, uncertainty, and time/token proxies. They do not claim calibrated success probability or known monetary price.</p>
        </section>
      )}

      {isModelExperiment && (
        <>
          <label className="field"><span>comparison mode</span><select value={cfg.modelExperiment?.mode ?? "auto"} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, mode: event.target.value as "auto" | "always" | "never" } })}><option value="auto">auto — run only when valuable</option><option value="always">always</option><option value="never">disabled</option></select></label>
          <label className="field"><span>skill context to learn</span><select value={cfg.modelExperiment?.stage ?? "execute"} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, stage: event.target.value as "plan" | "execute" | "verify" } })}><option value="plan">planning</option><option value="execute">implementation / solution</option><option value="verify">verification / review</option></select></label>
          <label className="field"><span>candidate models</span><input type="number" min={2} max={4} value={cfg.modelExperiment?.maxCandidates ?? 2} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, maxCandidates: Number(event.target.value) || 2 } })} /></label>
          <label className="field"><span>minimum information value</span><input type="number" min={0.2} max={0.95} step={0.01} value={cfg.modelExperiment?.minValue ?? 0.62} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, minValue: Number(event.target.value) || 0.62 } })} /></label>
          <label className="field"><span>same-context cooldown (hours)</span><input type="number" min={1} max={720} value={cfg.modelExperiment?.cooldownHours ?? 24} onChange={(event) => props.onUpdateConfig(gn.id, { modelExperiment: { ...cfg.modelExperiment, cooldownHours: Number(event.target.value) || 24 } })} /></label>
          <p className="inspector-note">Connect Recall’s “compare useful” Boolean to make the decision visible in the graph. Candidate work is read-only; an independent model scores it and the record becomes durable evidence.</p>
        </>
      )}

      {isMemoryWrite && (
        <>
          <label className="field"><span>scope</span><select value={cfg.memoryWrite?.scope ?? "project"} onChange={(event) => props.onUpdateConfig(gn.id, { memoryWrite: { ...cfg.memoryWrite, scope: event.target.value as "project" | "global" } })}><option value="project">current project</option><option value="global">all projects</option></select></label>
          <label className="field"><span>memory type</span><select value={cfg.memoryWrite?.kind ?? "project-note"} onChange={(event) => props.onUpdateConfig(gn.id, { memoryWrite: { ...cfg.memoryWrite, kind: event.target.value as NonNullable<typeof cfg.memoryWrite>["kind"] } })}>{["project-note", "model-insight", "decision", "lesson", "reflection"].map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select></label>
          <label className="field"><span>title</span><input value={cfg.memoryWrite?.title ?? ""} placeholder="derive from node and task" onChange={(event) => props.onUpdateConfig(gn.id, { memoryWrite: { ...cfg.memoryWrite, title: event.target.value || undefined } })} /></label>
          <label className="field"><span>tags (comma separated)</span><input value={(cfg.memoryWrite?.tags ?? []).join(", ")} onChange={(event) => props.onUpdateConfig(gn.id, { memoryWrite: { ...cfg.memoryWrite, tags: event.target.value.split(",").map((tag) => tag.trim()).filter(Boolean) } })} /></label>
          <label className="field"><span>confidence</span><input type="number" min={0} max={1} step={0.05} value={cfg.memoryWrite?.confidence ?? 0.72} onChange={(event) => props.onUpdateConfig(gn.id, { memoryWrite: { ...cfg.memoryWrite, confidence: Number(event.target.value) } })} /></label>
        </>
      )}

      {isReflection && (
        <>
          <label className="field"><span>cadence</span><select value={cfg.reflection?.cadence ?? "when-due"} onChange={(event) => props.onUpdateConfig(gn.id, { reflection: { ...cfg.reflection, cadence: event.target.value as "when-due" | "always" } })}><option value="when-due">when enough new evidence exists</option><option value="always">every time control reaches node</option></select></label>
          <label className="field"><span>new observations before reflection</span><input type="number" min={2} max={100} value={cfg.reflection?.everyObservations ?? 8} onChange={(event) => props.onUpdateConfig(gn.id, { reflection: { ...cfg.reflection, everyObservations: Number(event.target.value) || 8 } })} /></label>
          <label className="field"><span>maximum memories</span><input type="number" min={1} max={8} value={cfg.reflection?.maxEntries ?? 4} onChange={(event) => props.onUpdateConfig(gn.id, { reflection: { ...cfg.reflection, maxEntries: Number(event.target.value) || 4 } })} /></label>
          <div className="field"><span>reflection model (optional; blank = adaptive judge)</span></div>
          <ModelPickers provider={cfg.reflection?.provider} model={cfg.reflection?.model} providers={providers} onProvider={(provider) => props.onUpdateConfig(gn.id, { reflection: { ...cfg.reflection, provider: provider as NonNullable<typeof cfg.reflection>["provider"], model: undefined } })} onModel={(model) => props.onUpdateConfig(gn.id, { reflection: { ...cfg.reflection, model } })} />
          <label className="field"><span>reflection effort</span><select value={cfg.reflection?.effort ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { reflection: { ...cfg.reflection, effort: event.target.value || undefined } })}><option value="">default</option>{reflectionEfforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</select></label>
          <p className="inspector-note">Reflection reads evidence and writes a small set of editable, confidence-labelled memories. It is skipped cheaply until its cadence is due.</p>
        </>
      )}

      {isProviderState && (
        <>
          <label className="field">
            <span>provider to observe</span>
            <select value={cfg.providerState?.provider ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { providerState: { provider: event.target.value as NonNullable<typeof cfg.providerState>["provider"] } })}>
              <option value="">— pick —</option>
              {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.id}{provider.configured ? "" : " (not configured)"}</option>)}
            </select>
          </label>
          <p className="inspector-note">Samples active work, queue depth, concurrency capacity, and cooldown state when a downstream route is reached.</p>
        </>
      )}

      {isLiteral && (
        <>
          <label className="field">
            <span>value type</span>
            <select value={cfg.literalType ?? "text"} onChange={(event) => {
              const literalType = event.target.value as NonNullable<typeof cfg.literalType>;
              props.onUpdateConfig(gn.id, {
                literalType,
                literalValue: defaultDataValue(literalType),
              });
            }}>
              {DATA_ITEM_TYPES.filter((option) => option.value !== "any").map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          {cfg.literalType === "boolean" ? (
            <label className="field checkbox-field"><input type="checkbox" checked={Boolean(cfg.literalValue)} onChange={(event) => props.onUpdateConfig(gn.id, { literalValue: event.target.checked })} /><span>value is true</span></label>
          ) : cfg.literalType === "text" || cfg.literalType === "number" || cfg.literalType === undefined ? (
            <label className="field"><span>value</span><input type={cfg.literalType === "number" ? "number" : "text"} value={String(cfg.literalValue ?? "")} onChange={(event) => props.onUpdateConfig(gn.id, { literalValue: cfg.literalType === "number" ? Number(event.target.value) : event.target.value })} /></label>
          ) : (
            <DataValueField type={cfg.literalType} value={cfg.literalValue ?? defaultDataValue(cfg.literalType)} label="value" onChange={(literalValue) => props.onUpdateConfig(gn.id, { literalValue })} />
          )}
        </>
      )}

      {isTypedList && (
        <CollectionEditor
          nodeId={gn.id}
          itemType={cfg.typedList?.itemType ?? "work-item"}
          items={cfg.typedList?.items ?? []}
          envelope={false}
          onType={(itemType, items) => props.onUpdateConfig(gn.id, { typedList: { itemType, items: items as RoutingDataItem[] } })}
          onItems={(items) => props.onUpdateConfig(gn.id, { typedList: { itemType: cfg.typedList?.itemType ?? "work-item", items: items as RoutingDataItem[] } })}
        />
      )}

      {isListUpdate && (
        <>
          <ItemTypeField value={cfg.listUpdate?.itemType ?? "work-item"} onChange={(itemType) => props.onUpdateConfig(gn.id, { listUpdate: { ...cfg.listUpdate, itemType, operation: cfg.listUpdate?.operation ?? "append" } })} />
          <label className="field">
            <span>operation</span>
            <select value={cfg.listUpdate?.operation ?? "append"} onChange={(event) => props.onUpdateConfig(gn.id, { listUpdate: { ...cfg.listUpdate, itemType: cfg.listUpdate?.itemType ?? "work-item", operation: event.target.value as NonNullable<typeof cfg.listUpdate>["operation"] } })}>
              <option value="append">append item</option>
              <option value="prepend">prepend item</option>
              <option value="remove-first">remove first matching item</option>
              <option value="remove-all">remove every matching item</option>
            </select>
          </label>
          {(cfg.listUpdate?.operation === "remove-first" || cfg.listUpdate?.operation === "remove-all") && (
            <label className="field"><span>match policy</span><select value={cfg.listUpdate.match ?? "deep-equal"} onChange={(event) => props.onUpdateConfig(gn.id, { listUpdate: { ...cfg.listUpdate!, match: event.target.value as "deep-equal" | "text-case-insensitive" } })}><option value="deep-equal">exact typed value</option><option value="text-case-insensitive">case-insensitive text form</option></select></label>
          )}
          <p className="inspector-note">The list and item ports are required. The optional Boolean “when” port makes the update conditional. False returns the original version unchanged; no truthy coercion is performed. The outputs expose the new list, whether it changed, and its length.</p>
        </>
      )}

      {isListSelect && (
        <>
          <ItemTypeField value={cfg.listSelect?.itemType ?? "work-item"} onChange={(itemType) => props.onUpdateConfig(gn.id, { listSelect: { ...cfg.listSelect, itemType } })} />
          <label className="field"><span>default zero-based index</span><input type="number" min={0} step={1} value={cfg.listSelect?.index ?? 0} onChange={(event) => props.onUpdateConfig(gn.id, { listSelect: { ...cfg.listSelect, itemType: cfg.listSelect?.itemType ?? "work-item", index: Math.max(0, Math.trunc(Number(event.target.value) || 0)) } })} /></label>
          <label className="field"><span>missing item</span><select value={cfg.listSelect?.missing ?? "unknown"} onChange={(event) => props.onUpdateConfig(gn.id, { listSelect: { ...cfg.listSelect, itemType: cfg.listSelect?.itemType ?? "work-item", missing: event.target.value as "unknown" | "error" } })}><option value="unknown">emit explicit unknown + found=false</option><option value="error">fail this route</option></select></label>
          <p className="inspector-note">A connected index value overrides the configured index. Item identity remains stable so later dynamic workers and judges can cite the exact source work item.</p>
        </>
      )}

      {isListSlice && (
        <>
          <ItemTypeField value={cfg.listSlice?.itemType ?? "work-item"} onChange={(itemType) => props.onUpdateConfig(gn.id, { listSlice: { ...cfg.listSlice, itemType, count: cfg.listSlice?.count ?? 3 } })} />
          <label className="field"><span>default start index</span><input type="number" min={0} step={1} value={cfg.listSlice?.start ?? 0} onChange={(event) => props.onUpdateConfig(gn.id, { listSlice: { ...cfg.listSlice, itemType: cfg.listSlice?.itemType ?? "work-item", count: cfg.listSlice?.count ?? 3, start: Math.max(0, Math.trunc(Number(event.target.value) || 0)) } })} /></label>
          <label className="field"><span>maximum items</span><input type="number" min={1} max={256} step={1} value={cfg.listSlice?.count ?? 3} onChange={(event) => props.onUpdateConfig(gn.id, { listSlice: { ...cfg.listSlice, itemType: cfg.listSlice?.itemType ?? "work-item", start: cfg.listSlice?.start ?? 0, count: Math.min(256, Math.max(1, Math.trunc(Number(event.target.value) || 1))) } })} /></label>
          <p className="inspector-note">Connected start/count values override these defaults. The node preserves stable item identities while exposing the selected length, source length, and whether more candidates remain.</p>
        </>
      )}

      {isEnvelope && (
        <CollectionEditor
          nodeId={gn.id}
          itemType={cfg.envelope?.itemType ?? "work-item"}
          items={cfg.envelope?.entries ?? []}
          envelope
          onType={(itemType, items) => props.onUpdateConfig(gn.id, { envelope: { itemType, entries: items as RoutingEnvelopeItem[] } })}
          onItems={(items) => props.onUpdateConfig(gn.id, { envelope: { itemType: cfg.envelope?.itemType ?? "work-item", entries: items as RoutingEnvelopeItem[] } })}
        />
      )}

      {isEnvelopeGet && (
        <>
          <ItemTypeField value={cfg.envelopeGet?.itemType ?? "work-item"} onChange={(itemType) => props.onUpdateConfig(gn.id, { envelopeGet: { ...cfg.envelopeGet, itemType } })} />
          <label className="field"><span>default key</span><input value={cfg.envelopeGet?.key ?? ""} placeholder="work-item" onChange={(event) => props.onUpdateConfig(gn.id, { envelopeGet: { ...cfg.envelopeGet, itemType: cfg.envelopeGet?.itemType ?? "work-item", key: event.target.value || undefined } })} /></label>
          <label className="field"><span>missing entry</span><select value={cfg.envelopeGet?.missing ?? "unknown"} onChange={(event) => props.onUpdateConfig(gn.id, { envelopeGet: { ...cfg.envelopeGet, itemType: cfg.envelopeGet?.itemType ?? "work-item", missing: event.target.value as "unknown" | "error" } })}><option value="unknown">emit explicit unknown + found=false</option><option value="error">fail this route</option></select></label>
          <p className="inspector-note">A connected key overrides the configured key. Envelopes retain stable entry IDs and human labels while exposing machine-safe keys to the graph.</p>
        </>
      )}

      {isCompare && (
        <label className="field">
          <span>comparison</span>
          <select value={cfg.comparison?.operator ?? "equals"} onChange={(event) => props.onUpdateConfig(gn.id, { comparison: { operator: event.target.value as NonNullable<typeof cfg.comparison>["operator"] } })}>
            <option value="equals">A equals B</option>
            <option value="not-equals">A does not equal B</option>
            <option value="contains">A contains B</option>
            <option value="greater-than">A &gt; B</option>
            <option value="at-least">A ≥ B</option>
            <option value="less-than">A &lt; B</option>
            <option value="at-most">A ≤ B</option>
          </select>
        </label>
      )}

      {isLogic && (
        <label className="field">
          <span>Boolean operation</span>
          <select value={cfg.logic?.operator ?? "and"} onChange={(event) => props.onUpdateConfig(gn.id, { logic: { operator: event.target.value as NonNullable<typeof cfg.logic>["operator"] } })}>
            <option value="and">A AND B</option>
            <option value="or">A OR B</option>
            <option value="xor">A XOR B</option>
            <option value="not">NOT A</option>
          </select>
        </label>
      )}

      {isSwitch && (
        <>
          <label className="field"><span>case names (comma separated)</span><input value={(cfg.cases ?? []).join(", ")} onChange={(event) => props.onUpdateConfig(gn.id, { cases: event.target.value.split(",").map((value) => value.trim()).filter(Boolean) })} /></label>
          <p className="inspector-note">The incoming typed value is matched case-insensitively. Unmatched values take the default control port.</p>
        </>
      )}

      {isBranch && <p className="inspector-note">Control arrives at the top. A connected Boolean value chooses exactly one named control output. Live data sources are sampled again here.</p>}

      {isFanout && (
        <>
          <label className="field">
            <span>maximum concurrent branches</span>
            <input type="number" min={1} max={16} value={cfg.maxParallel ?? ""} placeholder="Required · 1–16" onChange={(event) => props.onUpdateConfig(gn.id, { maxParallel: event.target.value === "" ? undefined : Math.max(1, Math.min(16, Math.trunc(Number(event.target.value) || 1))) })} />
          </label>
          <label className="field">
            <span>branch failure settlement</span>
            <select value={cfg.fanoutFailurePolicy ?? ""} onChange={(event) => props.onUpdateConfig(gn.id, { fanoutFailurePolicy: event.target.value ? event.target.value as "fail_fast" | "collect_all" : undefined })}>
              <option value="" disabled>Required · choose settlement</option>
              <option value="collect_all">collect all outcomes</option>
              <option value="fail_fast">fail fast; do not start remaining branches</option>
            </select>
          </label>
          <label className="field">
            <span>branch workspace isolation</span>
            <select
              value={cfg.workspaceIsolation ?? "shared"}
              onChange={(event) =>
                props.onUpdateConfig(gn.id, {
                  workspaceIsolation: event.target.value as "shared" | "git-worktree",
                })
              }
            >
              <option value="git-worktree">detached git worktree per branch</option>
              <option value="shared">shared working directory</option>
            </select>
          </label>
          <p className="inspector-note">
            Detached worktrees are retained for inspection. If a clean Git worktree cannot be
            created, that branch fails closed; it never silently falls back to a shared writable directory.
          </p>
        </>
      )}

      <div className="port-contracts">
        <header>Port contract</header>
        {ports.map((port) => (
          <div key={`${port.direction}-${port.channel}-${port.id ?? "default"}`}>
            <i style={{ background: routingDataTypeColor(port.dataType) }} />
            <span>{port.direction === "input" ? "in" : "out"} · {port.label}</span>
            <code>{routingDataTypeKey(port.dataType)}</code>
            {port.required && <b>required</b>}
          </div>
        ))}
      </div>

      <button
        className="btn btn-danger"
        onClick={() => props.onDeleteNode(gn.id)}
      >
        delete node
      </button>
    </aside>
  );
}
