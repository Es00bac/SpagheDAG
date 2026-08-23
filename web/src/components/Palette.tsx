import { useMemo, useState } from "react";
import { NODE_TYPE_META } from "../graph";
import { shortAgentProfileId } from "../agentProfiles";
import type { AgentProfileCatalog, AgentProfileCatalogEntry, NodeType } from "../types";

export const NODE_DRAG_MIME = "application/x-spaghedag-node";
export const AGENT_PROFILE_DRAG_MIME = "application/x-spaghedag-agent-profile";

const GROUPS: Array<{ label: string; types: NodeType[] }> = [
  { label: "Signals & values", types: ["input", "task-profile", "provider-state", "literal"] },
  { label: "Lists & envelopes", types: ["typed-list", "list-update", "list-length", "list-select", "list-slice", "envelope", "envelope-get"] },
  { label: "Examine & decide", types: ["fact-gate", "rubric-examiner", "synthesis-judge", "verdict-router", "compare", "logic", "branch", "switch", "monitor"] },
  { label: "Structured loops", types: ["loop-region", "loop-state", "loop-next", "loop-break", "loop-continue", "loop-plan-builder", "loop-plan-gate"] },
  { label: "Memory & learning", types: ["memory-recall", "model-fit", "model-map", "model-experiment", "memory-write", "reflection"] },
  { label: "Agents", types: ["adaptive", "model", "review"] },
  { label: "Control", types: ["classify", "fanout", "merge", "output"] },
  { label: "Legacy", types: ["condition"] },
];

function displayName(type: NodeType): string {
  return type.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

export function Palette({ onAdd, agentProfiles, agentProfileError, onAddAgentProfile }: {
  onAdd: (type: NodeType) => void;
  agentProfiles?: AgentProfileCatalog;
  agentProfileError?: string;
  onAddAgentProfile?: (entry: AgentProfileCatalogEntry, type: "model" | "review") => void;
}) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return GROUPS;
    return GROUPS.map((group) => ({
      ...group,
      types: group.types.filter((type) => `${type} ${NODE_TYPE_META[type].hint}`.includes(needle)),
    })).filter((group) => group.types.length > 0);
  }, [query]);
  const profileEntries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (agentProfiles?.entries ?? []).filter((entry) => entry.enabled && entry.revision.availability === "available" && (!needle || `${entry.revision.definition.name} ${entry.revision.definition.description} ${entry.sourceType}`.toLowerCase().includes(needle)));
  }, [agentProfiles, query]);
  return (
    <aside className="palette">
      <div className="palette-heading">
        <span>Node library</span>
        <small>typed routing</small>
      </div>
      <input
        className="palette-search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search nodes"
        aria-label="Search nodes"
      />
      <div className="palette-groups">
        {(profileEntries.length > 0 || agentProfileError) && (
          <section className="palette-group palette-agent-profiles" aria-label="Reusable agent profiles">
            <div className="palette-title">Reusable agent profiles</div>
            <p>Each action adds exactly one visible lane. Profiles add no branches or authority.</p>
            {agentProfileError && <small className="palette-profile-error" role="alert">{agentProfileError}</small>}
            {profileEntries.map((entry) => <article key={entry.profileId} className="palette-profile-item"><div><span aria-hidden="true">◈</span><strong>{entry.revision.definition.name}</strong><small>{entry.sourceType} · {shortAgentProfileId(entry.currentRevisionId)}</small></div><div role="group" aria-label={`Add ${entry.revision.definition.name} to canvas`}>{(["model", "review"] as const).map((type) => <button key={type} type="button" draggable title={`Add one visible ${type === "model" ? "Model" : "Review"} lane`} onDragStart={(event) => { event.dataTransfer.setData(AGENT_PROFILE_DRAG_MIME, JSON.stringify({ profileId: entry.profileId, revisionId: entry.currentRevisionId, definitionDigest: entry.revision.definitionDigest, type })); event.dataTransfer.effectAllowed = "copy"; }} onClick={() => onAddAgentProfile?.(entry, type)}>+ {type === "model" ? "Model" : "Review"}</button>)}</div></article>)}
          </section>
        )}
        {groups.map((group) => (
          <section className="palette-group" key={group.label}>
            <div className="palette-title">{group.label}</div>
            {group.types.map((type) => {
              const meta = NODE_TYPE_META[type];
              return (
                <button
                  key={type}
                  type="button"
                  className="palette-item"
                  draggable
                  title={`${meta.hint} — drag onto canvas or click to add`}
                  onDragStart={(event) => {
                    event.dataTransfer.setData(NODE_DRAG_MIME, type);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onClick={() => onAdd(type)}
                >
                  <span className="palette-icon" style={{ color: meta.color }}>{meta.icon}</span>
                  <span className="palette-copy">
                    <strong>{displayName(type)}</strong>
                    <small>{meta.hint}</small>
                  </span>
                </button>
              );
            })}
          </section>
        ))}
      </div>
      <div className="palette-legend">
        <span><i className="legend-control" /> control</span>
        <span><i className="legend-data" /> typed value</span>
      </div>
    </aside>
  );
}
