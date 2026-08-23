import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import {
  agentProfileEffectiveRoute,
  parseAgentProfileDefinition,
  shortAgentProfileId,
} from "../agentProfiles";
import {
  AgentProfileCommandClientError,
  dispatchAgentProfileRegistryCommand,
  listUncertainAgentProfileCommands,
  reconcileAgentProfileRegistryCommand,
  type AgentProfileCommandOutboxRecord,
} from "../agentProfileCommands";
import type {
  AgentProfileCatalog,
  AgentProfileCatalogEntry,
  AgentProfileDefinitionInput,
  AgentProfileDetailResource,
  AgentProfileRegistryCommandIntent,
  AgentProfileRevisionRecord,
  GraphNode,
  ProjectRecord,
  ProviderInfo,
} from "../types";

interface Draft {
  name: string;
  description: string;
  instructions: string;
  modelMode: "inherit" | "exact";
  provider: string;
  model: string;
  effort: string;
  extensions: string;
  mcp: string;
  scope: "user" | "project";
  enabled: boolean;
}

const EMPTY_DRAFT: Draft = {
  name: "",
  description: "",
  instructions: "",
  modelMode: "inherit",
  provider: "",
  model: "",
  effort: "",
  extensions: "",
  mcp: "",
  scope: "user",
  enabled: true,
};

function draftFrom(entry: AgentProfileCatalogEntry): Draft {
  const policy = entry.revision.definition.modelPolicy;
  return {
    name: entry.revision.definition.name,
    description: entry.revision.definition.description,
    instructions: entry.revision.definition.instructions,
    modelMode: policy.mode,
    provider: policy.mode === "exact" ? policy.provider : "",
    model: policy.mode === "exact" ? policy.model : "",
    effort: policy.mode === "exact" ? policy.effort ?? "" : "",
    extensions: entry.revision.definition.requiredExtensionIds.join("\n"),
    mcp: entry.revision.definition.requiredMcpServerIds.join("\n"),
    scope: entry.scope,
    enabled: entry.enabled,
  };
}

function lines(value: string): string[] {
  return [...new Set(value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean))];
}

function definitionFrom(draft: Draft, catalog?: AgentProfileCatalog): AgentProfileDefinitionInput {
  return parseAgentProfileDefinition({
    name: draft.name,
    description: draft.description,
    instructions: draft.instructions,
    modelPolicy: draft.modelMode === "inherit" ? { mode: "inherit" } : { mode: "exact", provider: draft.provider, model: draft.model, ...(draft.effort ? { effort: draft.effort } : {}) },
    requiredExtensionIds: lines(draft.extensions),
    requiredMcpServerIds: lines(draft.mcp),
  }, catalog?.limits);
}

function bytes(value: string): string {
  const count = new TextEncoder().encode(value).byteLength;
  return count >= 1024 ? `${(count / 1024).toFixed(count >= 10_240 ? 0 : 1)} KiB` : `${count} B`;
}

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;
}

function sourceLabel(entry: AgentProfileCatalogEntry): string {
  if (entry.revision.source.type === "plugin") return `${entry.revision.source.format} plugin · ${entry.revision.source.displayPath}`;
  return entry.scope === "project" ? "Project native" : "User native";
}

function RevisionDiff({ current, selected }: { current: AgentProfileRevisionRecord; selected: AgentProfileRevisionRecord }) {
  const rows = [
    ["Name", selected.definition.name, current.definition.name],
    ["Description", selected.definition.description || "—", current.definition.description || "—"],
    ["Instructions", `${bytes(selected.definition.instructions)} · ${selected.definitionDigest.slice(0, 10)}…`, `${bytes(current.definition.instructions)} · ${current.definitionDigest.slice(0, 10)}…`],
    ["Model policy", JSON.stringify(selected.definition.modelPolicy), JSON.stringify(current.definition.modelPolicy)],
    ["Extensions", selected.definition.requiredExtensionIds.join(", ") || "none", current.definition.requiredExtensionIds.join(", ") || "none"],
    ["MCP", selected.definition.requiredMcpServerIds.join(", ") || "none", current.definition.requiredMcpServerIds.join(", ") || "none"],
  ];
  return (
    <section className="agent-profile-diff" aria-label="Immutable revision comparison">
      <header><strong>Revision comparison</strong><span>Older → current</span></header>
      {rows.map(([label, before, after]) => <div key={label} className={before === after ? "same" : "changed"}><b>{label}</b><span>{before}</span><span>{after}</span></div>)}
    </section>
  );
}

function ProfileDefinitionView({ revision }: { revision: AgentProfileRevisionRecord }) {
  const node: GraphNode = { id: "preview", type: "model", label: revision.definition.name, config: {}, position: { x: 0, y: 0 } };
  return (
    <section className="agent-profile-definition" aria-label={`${revision.definition.name} immutable definition`}>
      <header><div><strong>{revision.definition.name}</strong><span>{revision.source.type === "plugin" ? `Imported from ${revision.source.format} plugin` : `${revision.source.scope} native`}</span></div><code title={revision.definitionDigest}>{short(revision.definitionDigest)}</code></header>
      <p>{revision.definition.description || "No description."}</p>
      <dl>
        <div><dt>Model</dt><dd>{agentProfileEffectiveRoute(node, revision)}</dd></div>
        <div><dt>Instructions</dt><dd>{bytes(revision.definition.instructions)} · definition digest {short(revision.definitionDigest)}</dd></div>
        <div><dt>Extensions required</dt><dd>{revision.definition.requiredExtensionIds.length ? revision.definition.requiredExtensionIds.join(", ") : "none"}</dd></div>
        <div><dt>MCP required</dt><dd>{revision.definition.requiredMcpServerIds.length ? revision.definition.requiredMcpServerIds.join(", ") : "none"}</dd></div>
        <div><dt>Translation</dt><dd>{revision.translatedFields.length} translated · {revision.untranslatedFields.length} untranslated</dd></div>
        <div><dt>Availability</dt><dd>{revision.availability}{revision.unavailableReason ? ` · ${revision.unavailableReason}` : ""}</dd></div>
      </dl>
      <details><summary>Full instruction prefix</summary><pre>{revision.definition.instructions || "(empty prefix)"}</pre></details>
      {revision.diagnostics.length > 0 && <section className="agent-profile-diagnostics" aria-label="Profile diagnostics">{revision.diagnostics.map((diagnostic, index) => <p key={`${diagnostic.code}-${index}`} data-severity={diagnostic.severity}><b>{diagnostic.code}</b>{diagnostic.message}{diagnostic.field ? <code>{diagnostic.field}</code> : null}</p>)}</section>}
      <div className="agent-profile-authority-truth" role="note"><span aria-hidden="true">i</span><p><strong>Requirements, not authority.</strong> This prefix can require already-mounted extensions and selected MCP servers. It cannot add tools, permissions, a child task, background work, or hidden parallel topology.</p></div>
    </section>
  );
}

function ProfileEditor({ draft, catalog, providers, projectId, locked, editing, onChange, onCancel, onSave }: {
  draft: Draft;
  catalog?: AgentProfileCatalog;
  providers: ProviderInfo[];
  projectId?: string;
  locked: boolean;
  editing: boolean;
  onChange: (draft: Draft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const provider = providers.find((item) => item.id === draft.provider);
  let issue = "";
  try { definitionFrom(draft, catalog); } catch (error) { issue = (error as Error).message; }
  if (draft.scope === "project" && !projectId) issue = "Choose a project before saving a project-scoped profile.";
  if (draft.modelMode === "exact" && (!draft.provider || !draft.model)) issue = "An exact model policy requires provider and model.";
  return (
    <section className="agent-profile-editor" aria-labelledby="agent-profile-editor-title">
      <header><div><strong id="agent-profile-editor-title">{draft.name ? "Profile revision draft" : "New reusable profile"}</strong><span>One immutable configuration prefix for a visible Model or Review lane</span></div><button onClick={onCancel} aria-label="Close agent profile editor">×</button></header>
      <div className="agent-profile-form-grid">
        <label><span>Name</span><input value={draft.name} disabled={locked} maxLength={128} onChange={(event) => onChange({ ...draft, name: event.target.value })} /></label>
        <label><span>Scope</span><select value={draft.scope} disabled={locked || editing} onChange={(event) => onChange({ ...draft, scope: event.target.value as Draft["scope"] })}><option value="user">User</option><option value="project" disabled={!projectId}>Current project</option></select></label>
        <label className="wide"><span>Description</span><textarea rows={2} value={draft.description} disabled={locked} onChange={(event) => onChange({ ...draft, description: event.target.value })} /></label>
        <label><span>Model policy</span><select value={draft.modelMode} disabled={locked} onChange={(event) => onChange({ ...draft, modelMode: event.target.value as Draft["modelMode"] })}><option value="inherit">Inherit visible node route</option><option value="exact">Exact provider/model</option></select></label>
        {draft.modelMode === "exact" && <><label><span>Provider</span><select value={draft.provider} disabled={locked} onChange={(event) => onChange({ ...draft, provider: event.target.value, model: "", effort: "" })}><option value="">Choose provider</option>{providers.map((item) => <option key={item.id} value={item.id}>{item.id}{item.configured ? "" : " · unavailable"}</option>)}</select></label><label><span>Model</span><select value={draft.model} disabled={locked || !provider} onChange={(event) => onChange({ ...draft, model: event.target.value, effort: "" })}><option value="">Choose model</option>{provider?.models.map((model) => <option key={model} value={model}>{model}</option>)}</select></label><label><span>Reasoning effort</span><select value={draft.effort} disabled={locked || !provider} onChange={(event) => onChange({ ...draft, effort: event.target.value })}><option value="">Provider default</option>{(provider?.modelProfiles.find((item) => item.id === draft.model)?.reasoningLevels ?? provider?.reasoningLevels ?? []).map((effort) => <option key={effort} value={effort}>{effort}</option>)}</select></label></>}
        <label className="wide"><span>Ordered instruction prefix</span><textarea rows={10} value={draft.instructions} disabled={locked} onChange={(event) => onChange({ ...draft, instructions: event.target.value })} /><small>{bytes(draft.instructions)} / {Math.round((catalog?.limits.maxInstructionBytes ?? 131_072) / 1024)} KiB · delivered before delegated input</small></label>
        <label className="wide"><span>Required extension IDs · one per line</span><textarea rows={3} value={draft.extensions} disabled={locked} onChange={(event) => onChange({ ...draft, extensions: event.target.value })} /><small>Requirements never mount or activate an extension.</small></label>
        <label className="wide"><span>Required MCP server UUIDs · one per line</span><textarea rows={3} value={draft.mcp} disabled={locked} onChange={(event) => onChange({ ...draft, mcp: event.target.value })} /><small>Requirements never select or connect an MCP server.</small></label>
        {!editing ? <label className="checkbox-field wide"><input type="checkbox" checked={draft.enabled} disabled={locked} onChange={(event) => onChange({ ...draft, enabled: event.target.checked })} /><span>Eligible for future task admission</span></label> : <p className="wide inspector-note">Saving creates a new immutable definition revision and preserves the current enabled/disabled state. Change eligibility separately after the revision is applied.</p>}
      </div>
      {issue && <p className="agent-profile-form-error" role="alert">{issue}</p>}
      {locked && <p className="agent-profile-form-error" role="alert">The exact submitted definition is locked to an unresolved command. Reconcile it before editing or resubmitting.</p>}
      <footer><button className="button button-ghost" onClick={onCancel}>Cancel</button><button className="button button-primary" disabled={Boolean(issue) || locked} onClick={onSave}>Save immutable revision</button></footer>
    </section>
  );
}

export function AgentProfileWorkbench({ active, providers }: { active: boolean; providers: ProviderInfo[] }) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [projectId, setProjectId] = useState(() => window.localStorage.getItem("spaghedag.project") ?? "");
  const [catalog, setCatalog] = useState<AgentProfileCatalog>();
  const [detail, setDetail] = useState<AgentProfileDetailResource>();
  const [selectedId, setSelectedId] = useState("");
  const [historyRevisionId, setHistoryRevisionId] = useState("");
  const [draft, setDraft] = useState<Draft>();
  const [editingProfileId, setEditingProfileId] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ tone: "success" | "error" | "uncertain"; text: string }>();
  const [busy, setBusy] = useState("");
  const [lock, setLock] = useState<AgentProfileCommandOutboxRecord>();
  const [deleteArmed, setDeleteArmed] = useState(false);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await api.getAgentProfileCatalog(projectId || undefined);
      setCatalog(next);
      setSelectedId((current) => next.entries.some((entry) => entry.profileId === current) ? current : next.entries[0]?.profileId ?? "");
    } catch (nextError) { setError((nextError as Error).message); }
    finally { setLoading(false); }
  }, [projectId]);

  useEffect(() => { void api.getProjects().then(setProjects).catch(() => setProjects([])); }, []);
  useEffect(() => { void loadCatalog(); }, [loadCatalog]);
  useEffect(() => {
    void listUncertainAgentProfileCommands().then((items) => {
      setLock(items[0]);
      if (items.length > 1) setNotice({ tone: "uncertain", text: `${items.length} profile receipts require reconciliation. All profile mutations remain globally locked.` });
    }).catch((nextError: Error) => setError(`Agent profile command journal unavailable: ${nextError.message}`));
  }, []);
  useEffect(() => {
    if (!active || !selectedId || !catalog) { setDetail(undefined); return; }
    let cancelled = false;
    api.getAgentProfileDetail(selectedId, projectId || undefined).then((next) => { if (!cancelled) { setDetail(next); setHistoryRevisionId(""); } }).catch((nextError: Error) => { if (!cancelled) setError(nextError.message); });
    return () => { cancelled = true; };
  }, [active, catalog, projectId, selectedId]);

  const selected = catalog?.entries.find((entry) => entry.profileId === selectedId);
  const historyRevision = detail?.revisions.find((revision) => revision.revisionId === historyRevisionId);
  const nativeCount = catalog?.entries.filter((entry) => entry.sourceType === "native").length ?? 0;
  const pluginCount = catalog?.entries.filter((entry) => entry.sourceType === "plugin").length ?? 0;

  const mutate = useCallback(async (intent: AgentProfileRegistryCommandIntent): Promise<void> => {
    if (!catalog || lock || busy) return;
    setBusy(intent.type);
    setNotice(undefined);
    try {
      const receipt = await dispatchAgentProfileRegistryCommand({ expectedRevision: catalog.revision, intent, limits: catalog.limits });
      setNotice({ tone: "success", text: `${intent.type.replace("agent-profile.", "Profile ")} applied at registry revision ${receipt.revisionAfter}. Existing graphs remain pinned to their exact revision until explicitly updated.` });
      setDraft(undefined);
      setEditingProfileId("");
      setDeleteArmed(false);
      await loadCatalog();
    } catch (nextError) {
      if (nextError instanceof AgentProfileCommandClientError && (nextError.kind === "uncertain" || nextError.kind === "global-lock")) {
        const items = await listUncertainAgentProfileCommands().catch(() => []);
        setLock(items.find((item) => item.commandId === nextError.details.commandId) ?? items[0]);
        setNotice({ tone: "uncertain", text: `${nextError.message} No replacement command was created.` });
      } else {
        setNotice({ tone: "error", text: (nextError as Error).message });
        if (nextError instanceof AgentProfileCommandClientError && nextError.kind === "revision-conflict") await loadCatalog();
      }
    } finally { setBusy(""); }
  }, [busy, catalog, loadCatalog, lock]);

  const reconcile = useCallback(async () => {
    if (!lock) return;
    setBusy("reconcile");
    try {
      const receipt = await reconcileAgentProfileRegistryCommand(lock.commandId);
      setNotice({ tone: "success", text: `Exact command ${lock.commandId} reconciled as applied at revision ${receipt.revisionAfter}.` });
      const remaining = await listUncertainAgentProfileCommands();
      setLock(remaining[0]);
      setDraft(undefined);
      setEditingProfileId("");
      await loadCatalog();
    } catch (nextError) {
      const items = await listUncertainAgentProfileCommands().catch(() => []);
      setLock(items[0]);
      setNotice({ tone: nextError instanceof AgentProfileCommandClientError && nextError.kind === "uncertain" ? "uncertain" : "error", text: (nextError as Error).message });
      if (!(nextError instanceof AgentProfileCommandClientError) || nextError.kind !== "uncertain") await loadCatalog();
    } finally { setBusy(""); }
  }, [loadCatalog, lock]);

  const saveDraft = useCallback(() => {
    if (!draft || !catalog) return;
    const definition = definitionFrom(draft, catalog);
    if (editingProfileId) {
      const entry = catalog.entries.find((item) => item.profileId === editingProfileId);
      if (!entry?.mutable) return;
      void mutate({ type: "agent-profile.update", profileId: entry.profileId, expectedProfileRevisionId: entry.currentRevisionId, definition });
    } else {
      void mutate({ type: "agent-profile.create", scope: draft.scope, ...(draft.scope === "project" && projectId ? { projectId } : {}), enabled: draft.enabled, definition });
    }
  }, [catalog, draft, editingProfileId, mutate, projectId]);

  return (
    <main className="agent-profile-workbench" aria-labelledby="agent-profile-workbench-title" aria-busy={loading}>
      <header className="agent-profile-workbench-header">
        <div><span className="agent-profile-mark" aria-hidden="true">◈</span><div><h2 id="agent-profile-workbench-title">Agent profiles</h2><p>Reusable instruction and requirement prefixes for visible Model and Review lanes</p></div><b>Live registry</b></div>
        <section aria-label="Agent profile registry summary"><article><span>Native</span><strong>{nativeCount}</strong></article><article><span>Plugin imports</span><strong>{pluginCount}</strong></article><article><span>Enabled</span><strong>{catalog?.enabledProfileIds.length ?? 0}</strong></article><article><span>Digest</span><code title={catalog?.digest}>{catalog ? short(catalog.digest) : "unavailable"}</code></article></section>
      </header>
      <div className="agent-profile-truth-banner"><span aria-hidden="true">i</span><p><strong>Configuration is not topology or authority.</strong> Mounting a profile configures one existing Model or Review node. It cannot create a child task, background agent, branch, tool permission, or hidden parallel lane.</p></div>
      <section className="agent-profile-capabilities" aria-label="Agent profile capability truth"><span><b>Execution</b> graph-mounted lane</span><span><b>Context</b> existing node session</span><span><b>Handoff</b> typed graph edge</span><span><b>Tools</b> requirements only</span><span><b>Background</b> unavailable</span><span><b>Automation</b> unsupported</span></section>
      <div className="agent-profile-toolbar">
        <label><span>Registry scope</span><select value={projectId} disabled={Boolean(lock)} onChange={(event) => { setProjectId(event.target.value); setSelectedId(""); setDraft(undefined); setEditingProfileId(""); window.localStorage.setItem("spaghedag.project", event.target.value); }}><option value="">User profiles only</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name} · user + project</option>)}</select></label>
        <button className="icon-button" aria-label="Refresh agent profiles" onClick={() => void loadCatalog()}>↻</button>
        <button className="button button-primary" disabled={!catalog || Boolean(lock)} onClick={() => { setEditingProfileId(""); setDraft({ ...EMPTY_DRAFT, scope: projectId ? "project" : "user" }); }}>New profile</button>
      </div>
      {error && <p className="agent-profile-inline-error" role="alert">{error}</p>}
      {notice && <p className={`agent-profile-notice ${notice.tone}`} role={notice.tone === "success" ? "status" : "alert"}>{notice.text}</p>}
      {lock && <section className="agent-profile-command-lock" role="alert"><span aria-hidden="true">⌁</span><div><strong>All profile mutations are locked</strong><p>Command <code>{lock.commandId}</code> has no authoritative receipt. Check that exact ID; never resend the definition under a new command.</p><small>{lock.envelope.intent.type} · {lock.state} · every user/project profile context</small></div><button className="button button-ghost" disabled={busy === "reconcile"} onClick={() => void reconcile()}>{busy === "reconcile" ? "Checking…" : "Check exact receipt"}</button></section>}
      {draft && <ProfileEditor draft={draft} catalog={catalog} providers={providers} projectId={projectId || undefined} locked={Boolean(lock)} editing={Boolean(editingProfileId)} onChange={setDraft} onCancel={() => { if (!lock) { setDraft(undefined); setEditingProfileId(""); } }} onSave={saveDraft} />}
      <div className="agent-profile-layout">
        <section className="agent-profile-list" aria-label="Reusable agent profiles">
          {catalog?.entries.map((entry) => <button key={entry.profileId} className={`${selectedId === entry.profileId ? "selected " : ""}${entry.enabled ? "" : "disabled "}${entry.revision.availability === "available" ? "" : "unavailable"}`} aria-pressed={selectedId === entry.profileId} onClick={() => { setSelectedId(entry.profileId); setDeleteArmed(false); }}><span className="agent-profile-source-glyph" data-source={entry.sourceType} aria-hidden="true">{entry.sourceType === "plugin" ? "◇" : "◈"}</span><div><strong>{entry.revision.definition.name}</strong><small>{sourceLabel(entry)} · {entry.revision.definition.modelPolicy.mode === "exact" ? `${entry.revision.definition.modelPolicy.provider}/${entry.revision.definition.modelPolicy.model}` : "inherits node route"}</small></div><b>{entry.enabled ? "Enabled" : "Disabled"}</b><code>{shortAgentProfileId(entry.currentRevisionId)}</code></button>)}
          {!loading && catalog?.entries.length === 0 && <p>No profiles in this scope. Create a native profile or install a plugin that exposes a normalized profile.</p>}
        </section>
        <section className="agent-profile-detail" aria-live="polite">
          {!selected && <div className="agent-profile-empty"><span aria-hidden="true">◈</span><h3>Select a reusable profile</h3><p>Definitions remain fully inspectable and revision-pinned. They never hide graph branches or authority.</p></div>}
          {selected && <>
            <header><div><h3>{selected.revision.definition.name}</h3><p>{sourceLabel(selected)} · <code>{selected.profileId}</code></p></div><span className={`agent-profile-status ${selected.enabled ? "enabled" : "disabled"}`}>{selected.enabled ? "Enabled" : "Disabled"}</span></header>
            <div className="agent-profile-actions">
              {selected.mutable ? <><button className="button button-secondary" disabled={Boolean(lock)} onClick={() => { setEditingProfileId(selected.profileId); setDraft(draftFrom(selected)); }}>Edit as new revision</button><button className="button button-ghost" disabled={Boolean(lock)} onClick={() => void mutate({ type: "agent-profile.set-enabled", profileId: selected.profileId, expectedProfileRevisionId: selected.currentRevisionId, enabled: !selected.enabled })}>{selected.enabled ? "Disable" : "Enable"}</button>{deleteArmed ? <button className="button button-danger" disabled={Boolean(lock)} onClick={() => void mutate({ type: "agent-profile.delete", profileId: selected.profileId, expectedProfileRevisionId: selected.currentRevisionId })}>Confirm delete live pointer</button> : <button className="button button-ghost" disabled={Boolean(lock)} onClick={() => setDeleteArmed(true)}>Delete…</button>}</> : <span className="agent-profile-readonly">Read-only plugin import · managed by its plugin revision</span>}
              <button className="button button-ghost" onClick={() => void navigator.clipboard?.writeText(`${selected.profileId}@${selected.currentRevisionId}`)}>Copy exact pin</button>
            </div>
            <ProfileDefinitionView revision={historyRevision ?? selected.revision} />
            {detail && <section className="agent-profile-history" aria-label="Immutable profile revision history"><header><strong>Revision history</strong><span>{detail.revisions.length} immutable revision{detail.revisions.length === 1 ? "" : "s"}</span></header>{detail.revisions.map((revision) => <button key={revision.revisionId} aria-pressed={(historyRevisionId || selected.currentRevisionId) === revision.revisionId} onClick={() => setHistoryRevisionId(revision.revisionId === selected.currentRevisionId ? "" : revision.revisionId)}><span>{revision.revisionId === selected.currentRevisionId ? "Current" : new Date(revision.createdAt).toLocaleString()}</span><code>{shortAgentProfileId(revision.revisionId)}</code><b>{revision.definitionDigest.slice(0, 10)}…</b></button>)}</section>}
            {historyRevision && historyRevision.revisionId !== selected.currentRevisionId && <RevisionDiff current={selected.revision} selected={historyRevision} />}
          </>}
        </section>
      </div>
    </main>
  );
}
