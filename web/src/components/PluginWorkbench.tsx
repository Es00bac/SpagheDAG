import { useEffect, useMemo, useState } from "react";
import * as api from "../api";
import {
  bindPluginSelection,
  pluginDisplayText,
  pluginSelectionIssues,
  selectedPluginEntries,
} from "../plugins";
import type { PluginCommandOutboxRecord } from "../pluginCommands";
import type {
  ExtensionCatalogEntry,
  McpServerInput,
  PluginCatalog,
  PluginCatalogEntry,
  PluginComponentOwner,
  PluginDetailResource,
  PluginInspection,
  PluginRegistryCommandIntent,
  PluginRevisionResource,
  PluginSelection,
  TaskPluginCatalogView,
  WsEvent,
} from "../types";
import { TaskHookPanel } from "./TaskHookPanel";
import { EvidenceDisclosure } from "./ComposerChrome";

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 9)}…${value.slice(-7)}` : value;
}

function formatBytes(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(value < 10_240 ? 1 : 0)} KB`;
  return `${(value / 1_048_576).toFixed(1)} MB`;
}

function formatDate(value: number): string {
  return new Date(value).toLocaleString();
}

function copyText(value: string): void {
  void navigator.clipboard?.writeText(value).catch(() => undefined);
}

function selectedIds(catalog: PluginCatalog, selection: PluginSelection): string[] {
  if (selection.mode === "none") return [];
  return selection.mode === "enabled" ? catalog.enabledPluginIds : selection.pluginIds;
}

export function PluginSelectionControl({
  catalog,
  selection,
  disabled = false,
  onChange,
  onOpen,
}: {
  catalog?: PluginCatalog;
  selection: PluginSelection;
  disabled?: boolean;
  onChange: (selection: PluginSelection) => void;
  onOpen: () => void;
}) {
  if (!catalog) {
    return (
      <section className="plugin-composer-control unavailable" aria-label="Plugin task admission">
        <div><span className="plugin-glyph" aria-hidden="true">◇</span><div><strong>{selection.mode === "none" ? "No plugins for this task" : "Plugin catalog unavailable"}</strong><small>{selection.mode === "none" ? "No plugin revisions or components will be admitted." : "Load the live catalog or choose None."}</small></div></div>
        <select aria-label="Plugin task selection mode" value={selection.mode} disabled={disabled} onChange={(event) => onChange(event.target.value === "none" ? { mode: "none" } : { mode: "enabled", expectedCatalogDigest: "" })}>
          <option value="none">None</option><option value="enabled" disabled>All enabled · catalog required</option><option value="explicit" disabled>Exact enabled IDs · catalog required</option>
        </select>
        <button type="button" onClick={onOpen}>Open Plugins</button>
      </section>
    );
  }
  const ids = selectedIds(catalog, selection);
  const issues = pluginSelectionIssues(catalog, selection);
  const selected = selectedPluginEntries(catalog, selection);
  const componentCount = selected.reduce((sum, entry) => sum + entry.components.length, 0);
  return (
    <section className={`plugin-composer-control${issues.length ? " invalid" : ""}`} aria-label="Plugin task admission">
      <div className="plugin-composer-summary">
        <span className="plugin-glyph" aria-hidden="true">◇</span>
        <div><strong>Plugins for this task</strong><small>{ids.length} selected · {componentCount} visible component{componentCount === 1 ? "" : "s"} · activation stays separate</small></div>
        {selection.mode === "none" ? <em>none</em> : <code title={catalog.digest}>{short(catalog.digest)}</code>}
      </div>
      <label><span className="sr-only">Plugin task selection mode</span><select value={selection.mode} disabled={disabled} onChange={(event) => {
        const mode = event.target.value as PluginSelection["mode"];
        const first = catalog.entries.find((entry) => entry.enabled)?.pluginId;
        onChange(mode === "explicit" && !first
          ? { mode: "explicit", pluginIds: [], expectedCatalogDigest: catalog.digest }
          : bindPluginSelection(catalog, mode, first ? [first] : []));
      }}><option value="none">None</option><option value="enabled">All enabled</option><option value="explicit">Exact enabled IDs</option></select></label>
      {selection.mode === "explicit" && (
        <details className="plugin-explicit-picker">
          <summary>Choose immutable plugin IDs <span>{ids.length}/{catalog.limits.maxSelectedPlugins}</span></summary>
          <div>{catalog.entries.map((entry) => {
            const checked = ids.includes(entry.pluginId);
            return <label key={entry.pluginId} title={entry.enabled ? entry.pluginId : `${entry.manifest.name} is disabled`}><input type="checkbox" checked={checked} disabled={disabled || (!checked && (!entry.enabled || ids.length >= catalog.limits.maxSelectedPlugins))} onChange={(event) => {
              const pluginIds = event.target.checked ? [...ids, entry.pluginId] : ids.filter((id) => id !== entry.pluginId);
              onChange(pluginIds.length
                ? bindPluginSelection(catalog, "explicit", pluginIds)
                : { mode: "explicit", pluginIds: [], expectedCatalogDigest: catalog.digest });
            }} /><span><strong>{entry.manifest.name}</strong><small>{entry.format} · {entry.scope} · {entry.enabled ? "enabled" : "disabled"}</small></span><code>{entry.pluginId.slice(0, 8)}</code></label>;
          })}</div>
        </details>
      )}
      {selection.mode !== "none" && selection.expectedCatalogDigest !== catalog.digest && <button type="button" className="plugin-bind-selection" disabled={disabled || (selection.mode === "explicit" && ids.length === 0)} onClick={() => onChange(bindPluginSelection(catalog, selection.mode, ids))}>Bind current digest</button>}
      <button type="button" className="plugin-open-workbench" onClick={onOpen}>Configure</button>
      {issues.length > 0 && <p role="alert">{issues[0]}</p>}
    </section>
  );
}

function Facet({ label, value, tone = "neutral" }: { label: string; value: string; tone?: "neutral" | "positive" | "warning" }) {
  return <span className={`plugin-facet ${tone}`}><b>{label}</b><em>{value}</em></span>;
}

function ComponentLedger({
  entry,
  disabled,
  onStageExtension,
  onStageMcp,
}: {
  entry: PluginCatalogEntry;
  disabled: boolean;
  onStageExtension?: (entry: ExtensionCatalogEntry) => void;
  onStageMcp?: (server: McpServerInput, owner: PluginComponentOwner) => void;
}) {
  const extensions = new Map(entry.materialization.extensionDefinitions.map((definition) => [definition.componentId, definition]));
  const mcp = new Map(entry.materialization.mcpDefinitions.map((definition) => [definition.componentId, definition]));
  const profiles = new Map(entry.materialization.parserVersion === "spaghedag.plugin-components/2"
    ? entry.materialization.agentProfileDefinitions.map((definition) => [definition.componentId, definition] as const)
    : []);
  return (
    <section className="plugin-component-ledger" aria-label={`${entry.manifest.name} components`}>
      <header><strong>Task-visible components</strong><span>Stable IDs · admission validates exact frozen definitions</span></header>
      {entry.components.map((component) => {
        const extension = extensions.get(component.componentId);
        const server = mcp.get(component.componentId);
        const profile = profiles.get(component.componentId);
        return (
          <article key={component.componentId} className={`kind-${component.kind} support-${component.support}`}>
            <span className="plugin-component-kind">{component.kind}</span>
            <div><strong>{component.displayPath}</strong><code title={component.componentId}>{component.componentId}</code><small>{component.support.replace(/_/g, " ")} · {formatBytes(component.bytes)}</small></div>
            <button type="button" className="plugin-copy-id" aria-label={`Copy ${component.kind} stable ID`} onClick={() => copyText(component.componentId)}>Copy ID</button>
            {extension && <button type="button" disabled={disabled || !entry.enabled} onClick={() => onStageExtension?.(extension.entry)}>Stage {extension.entry.kind}</button>}
            {server && <button type="button" disabled={disabled || !entry.enabled} onClick={() => onStageMcp?.(server.server, server.owner)}>Stage MCP</button>}
            {component.kind === "hook" && <b className="plugin-hook-plan-chip">future task plan</b>}
            {component.kind === "agent-profile" && <b className={profile ? "plugin-hook-plan-chip" : "plugin-unsupported-chip"}>{profile ? "normalized profile · mount in Flows" : "legacy definition unavailable"}</b>}
            {component.diagnostics.map((diagnostic) => <p key={`${diagnostic.code}:${diagnostic.message}`} className={diagnostic.severity}>{pluginDisplayText(diagnostic.message)}</p>)}
          </article>
        );
      })}
      {entry.components.length === 0 && <p>No portable components were discovered in this revision.</p>}
    </section>
  );
}

function HookLedger({ entry, disabled, onMutate }: { entry: PluginCatalogEntry; disabled: boolean; onMutate: (intent: PluginRegistryCommandIntent) => Promise<boolean> }) {
  const trusted = new Set(entry.hookTrust.trustedHookIds);
  return (
    <section className="plugin-hook-ledger" aria-label={`${entry.manifest.name} stored hook trust`}>
      <header><strong>Hook authorization records</strong><span>Stored per exact revision + definition digest</span></header>
      <div className="plugin-hook-warning" role="note"><span aria-hidden="true">!</span><p><strong>Trust is not activation.</strong> It authorizes this exact immutable definition for future task admission. Only selected, enabled, execution-ready definitions enter a task-frozen plan; matching, dispatch, coverage, and reducer outcomes remain separate evidence.</p></div>
      {entry.hookDefinitions.map((hook) => {
        const isTrusted = trusted.has(hook.hookId);
        const actionable = hook.valid && hook.executor.type !== "unsupported";
        return <article key={hook.hookId}><div><strong>{hook.event}</strong><small>{hook.required ? "required by plugin" : "optional"} · {hook.executor.type} definition · {actionable ? "reviewable" : "unsupported"}</small><code title={hook.hookId}>{hook.hookId}</code></div><span className={isTrusted ? "trusted" : "untrusted"}>{isTrusted ? "stored trusted" : "not trusted"}</span><button type="button" disabled={disabled || !actionable} onClick={() => void onMutate({ type: "plugin.set-hook-trust", pluginId: entry.pluginId, revisionId: entry.revisionId, trusted: !isTrusted, hooks: [{ hookId: hook.hookId, hookDefinitionDigest: hook.definitionDigest }] })}>{isTrusted ? "Revoke record" : "Record trust"}</button>{hook.environmentReferences.length > 0 && <p>Environment references: {hook.environmentReferences.map((name) => <code key={name}>{name}</code>)}</p>}</article>;
      })}
      {entry.hookDefinitions.length === 0 && <p>No hooks declared.</p>}
    </section>
  );
}

function InspectionCard({
  inspection,
  targetPluginId,
  disabled,
  onTargetPluginId,
  entries,
  onInstall,
  onDismiss,
}: {
  inspection: PluginInspection;
  targetPluginId: string;
  disabled: boolean;
  onTargetPluginId: (value: string) => void;
  entries: PluginCatalogEntry[];
  onInstall: (pluginId: string) => Promise<void>;
  onDismiss: () => void;
}) {
  const expired = inspection.status !== "ready" || inspection.expiresAt <= Date.now();
  return (
    <section className={`plugin-inspection-card${inspection.valid ? " valid" : " invalid"}`} aria-labelledby="plugin-inspection-title">
      <header><div><span>Immutable inspection</span><h3 id="plugin-inspection-title">{inspection.manifest.name}</h3><small>{inspection.format} · {inspection.scope} · expires {formatDate(inspection.expiresAt)}</small></div><b>{inspection.status} · {inspection.valid ? "valid" : "errors"}</b></header>
      <div className="plugin-inspection-summary"><span>{inspection.files.length} files</span><span>{inspection.components.length} components</span><span>{inspection.hookDefinitions.length} hooks</span><code title={inspection.bundleSha256}>bundle {short(inspection.bundleSha256)}</code></div>
      <p><strong>Validation boundary:</strong> the descriptor, manifest, and hooks are inspected now. Extension/MCP parsing and normalization occurs only on Install or Update; task admission later re-verifies the frozen digest and component set.</p>
      {inspection.diagnostics.map((diagnostic) => <div className={`plugin-diagnostic ${diagnostic.severity}`} key={`${diagnostic.code}:${diagnostic.message}`}><b>{diagnostic.code}</b><span>{pluginDisplayText(diagnostic.message)}</span></div>)}
      <label><span>Install target</span><select value={targetPluginId} disabled={disabled} onChange={(event) => onTargetPluginId(event.target.value)}><option value="new">New stable plugin ID</option>{entries.map((entry) => <option key={entry.pluginId} value={entry.pluginId}>Update {entry.manifest.name} · {entry.pluginId.slice(0, 8)}</option>)}</select></label>
      <footer><button className="button button-ghost" type="button" onClick={onDismiss}>Dismiss</button><button className="button button-primary" type="button" disabled={disabled || expired || !inspection.valid} onClick={() => void onInstall(targetPluginId === "new" ? crypto.randomUUID() : targetPluginId)}>{targetPluginId === "new" ? "Install inspected revision" : "Update from inspected revision"}</button></footer>
    </section>
  );
}

function FrozenPluginWorkbench({ catalog, sessionEvents, hookRefreshKey }: { catalog: TaskPluginCatalogView; sessionEvents: Array<Extract<WsEvent, { type: "plugin-session-configuration" }>>; hookRefreshKey?: number }) {
  if (!catalog.frozen) return <section className="plugin-workbench plugin-empty"><span className="plugin-empty-mark">◇</span><h2>Plugin snapshot unavailable</h2><p>This legacy task predates frozen plugin admission evidence. It does not prove that no plugins were present.</p><div className="plugin-capability-strip"><span><b>Coverage</b> legacy unavailable</span><span><b>Hot reload</b> unavailable</span></div></section>;
  const latest = sessionEvents.at(-1);
  return (
    <section className="plugin-workbench" aria-labelledby="plugin-workbench-title">
      <header className="plugin-workbench-header"><div><span className="plugin-mark" aria-hidden="true">◇</span><div><h2 id="plugin-workbench-title">Task plugins</h2><p>{catalog.selectedPluginIds.length} selected · immutable admission snapshot</p></div><b>Frozen</b></div><div className="plugin-summary-grid"><article><span>Selected</span><strong>{catalog.selectedPluginIds.length}</strong></article><article><span>Extensions</span><strong>{catalog.materializedExtensionIds.length}</strong></article><article><span>MCP</span><strong>{catalog.materializedMcpServerIds.length}</strong></article></div><EvidenceDisclosure label="Evidence"><div className="plugin-evidence-row"><span>Admission digest</span><code title={catalog.digest}>{catalog.digest}</code></div></EvidenceDisclosure></header>
      <div className="plugin-truth-banner"><span aria-hidden="true">i</span><p><strong>Admission is not activation.</strong> Skills/commands still use the extension selector; MCP still uses the MCP selector. Trusted execution-ready hooks enter the exact task plan. Normalized profiles become eligible only when an exact revision is visibly mounted on a reachable Model or Review node.</p></div>
      <section className="plugin-capability-strip" aria-label="Task plugin capability truth"><span><b>Extensions</b> frozen catalog</span><span><b>MCP</b> frozen catalog</span><span><b>Hooks</b> {catalog.capabilities.hookExecution === "trusted_portable_v1" ? "trusted portable V1" : "unsupported on this host"}</span><span><b>Coverage</b> per path</span><span><b>Agent profiles</b> {catalog.capabilities.agentProfileExecution === "graph_mounted_model_review_v1" ? "visible graph-mounted lanes" : "unsupported"}</span><span><b>Hot reload</b> no</span></section>
      {catalog.warnings.map((warning) => <div className={`plugin-diagnostic ${warning.severity}`} key={`${warning.code}:${warning.message}`}><b>{warning.code}</b><span>{pluginDisplayText(warning.message)}</span></div>)}
      <div className="plugin-frozen-list">{catalog.revisions.map((revision) => {
        const materialized = revision.components.filter((component) => component.status === "materialized");
        const skipped = revision.components.filter((component) => component.status === "skipped");
        const configured = latest?.revisions.some((item) => item.pluginId === revision.pluginId && item.revisionId === revision.revisionId);
        return <article key={revision.pluginId}><header><div><strong title={`${revision.pluginId} @ ${revision.revisionId}`}>Plugin {short(revision.pluginId)}</strong></div><b>{revision.format}</b></header><div className="plugin-facets"><Facet label="Installed" value="captured" tone="positive" /><Facet label="Enabled" value="at capture" tone="positive" /><Facet label="Trusted hooks" value={`${revision.trustedHookIds.length}`} tone={revision.trustedHookIds.length ? "warning" : "neutral"} /><Facet label="Materialized" value={`${materialized.length}/${revision.components.length}`} tone={materialized.length ? "positive" : "neutral"} /><Facet label="Admitted" value="selected" tone="positive" /><Facet label="Session configured" value={configured ? latest?.phase ?? "yes" : "no event yet"} tone={configured ? "positive" : "neutral"} /></div><div className="plugin-frozen-components">{revision.components.map((component) => <span key={component.componentId} className={component.status} title={component.componentId}><b>{component.kind}</b><em>{component.status}{component.reason ? ` · ${component.reason.replace(/_/g, " ")}` : ""}</em></span>)}</div>{skipped.length > 0 && <p>{skipped.length} component{skipped.length === 1 ? " was" : "s were"} intentionally skipped; this is durable admission evidence, not a runtime failure.</p>}</article>;
      })}{catalog.revisions.length === 0 && <div className="plugin-detail-empty"><strong>No plugins admitted</strong><span>Selection mode {catalog.selectionMode.replace(/_/g, " ")} froze an empty set.</span></div>}</div>
      <TaskHookPanel taskId={catalog.taskId} catalog={catalog} refreshKey={hookRefreshKey} />
    </section>
  );
}

export interface PluginWorkbenchProps {
  catalog?: PluginCatalog;
  taskCatalog?: TaskPluginCatalogView;
  loading: boolean;
  error?: string;
  projectId?: string;
  taskId?: string;
  lock?: PluginCommandOutboxRecord;
  busy?: string;
  notice?: { tone: "success" | "error" | "uncertain"; text: string };
  sessionEvents?: Array<Extract<WsEvent, { type: "plugin-session-configuration" }>>;
  hookRefreshKey?: number;
  onRefresh: () => void;
  onMutate: (intent: PluginRegistryCommandIntent) => Promise<boolean>;
  onReconcile: (commandId: string) => Promise<void>;
  onStageExtension?: (entry: ExtensionCatalogEntry) => void;
  onStageMcp?: (server: McpServerInput, owner: PluginComponentOwner) => void;
}

export function PluginWorkbench({ catalog, taskCatalog, loading, error, projectId, taskId, lock, busy, notice, sessionEvents = [], hookRefreshKey, onRefresh, onMutate, onReconcile, onStageExtension, onStageMcp }: PluginWorkbenchProps) {
  const [scope, setScope] = useState<"all" | "user" | "project">("all");
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<PluginDetailResource>();
  const [revision, setRevision] = useState<PluginRevisionResource>();
  const [detailError, setDetailError] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [inspectPath, setInspectPath] = useState("");
  const [inspectScope, setInspectScope] = useState<"user" | "project">(projectId ? "project" : "user");
  const [inspection, setInspection] = useState<PluginInspection>();
  const [inspectionTarget, setInspectionTarget] = useState("new");
  const [inspectionError, setInspectionError] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState("");
  const entries = useMemo(() => (catalog?.entries ?? []).filter((entry) => scope === "all" || entry.scope === scope), [catalog?.entries, scope]);
  const selected = entries.find((entry) => entry.pluginId === selectedId) ?? entries[0];
  const mutationLocked = Boolean(lock) || Boolean(busy);

  useEffect(() => {
    if (taskId || !catalog || !selected) return;
    setSelectedId(selected.pluginId);
    let cancelled = false;
    setDetailLoading(true);
    setDetailError("");
    void api.getPluginDetail(selected.pluginId, catalog.limits, projectId).then(async (next) => {
      if (cancelled) return;
      setDetail(next);
      const current = next.revisions.find((item) => item.current) ?? next.revisions[0];
      if (!current) { setRevision(undefined); return; }
      const loaded = await api.getPluginRevision(selected.pluginId, current.revisionId, catalog.limits, projectId);
      if (!cancelled) setRevision(loaded);
    }).catch((nextError) => { if (!cancelled) setDetailError((nextError as Error).message); }).finally(() => { if (!cancelled) setDetailLoading(false); });
    return () => { cancelled = true; };
  }, [catalog, projectId, selected, taskId]);

  useEffect(() => {
    setScope("all"); setDeleteArmed(""); setInspection(undefined); setInspectionError("");
  }, [projectId, taskId]);

  if (taskCatalog) return <FrozenPluginWorkbench catalog={taskCatalog} sessionEvents={sessionEvents} hookRefreshKey={hookRefreshKey} />;
  if (!catalog && loading) return <section className="plugin-workbench plugin-empty" aria-busy="true"><span className="plugin-spinner" /><h2>Reading plugin registry</h2><p role="status">Loading immutable revisions and stored authorization records…</p></section>;
  if (!catalog) return <section className="plugin-workbench plugin-empty"><span className="plugin-empty-mark">◇</span><h2>Plugin registry unavailable</h2><p role="alert">{error || "Choose a trusted project to inspect user and project plugin revisions."}</p><button className="button button-secondary" onClick={onRefresh}>Retry registry</button></section>;

  return (
    <section className="plugin-workbench" aria-labelledby="plugin-workbench-title" aria-busy={loading || detailLoading || inspecting}>
      <header className="plugin-workbench-header"><div><span className="plugin-mark" aria-hidden="true">◇</span><div><h2 id="plugin-workbench-title">Plugins</h2><p>{catalog.entries.length} installed · {projectId ? "user + current project registry" : "user registry"}</p></div><b>Live registry</b></div><div className="plugin-summary-grid"><article><span>Installed</span><strong>{catalog.entries.length}</strong></article><article><span>Enabled</span><strong>{catalog.enabledPluginIds.length}</strong></article><article><span>Revision</span><strong>{catalog.revision}</strong></article></div><EvidenceDisclosure label="Evidence"><div className="plugin-evidence-row"><span>Registry digest</span><code title={catalog.digest}>{catalog.digest}</code></div></EvidenceDisclosure></header>
      <div className="plugin-truth-banner"><span aria-hidden="true">i</span><p><strong>Registry, not activation.</strong> Installed, enabled, exact-definition trusted, task-frozen, matched, subprocess-dispatched, and enforced are distinct states. Registry trust executes nothing immediately.</p></div>
      <section className="plugin-capability-strip" aria-label="Plugin capability limits"><span><b>Inspect</b> local directory only</span><span><b>Normalize</b> extensions + MCP + profiles at install</span><span><b>Admission</b> digest + set reverified</span><span><b>Hooks</b> frozen at task start</span><span><b>Agent profiles</b> visible Model/Review mounts only</span><span><b>Hot reload</b> unavailable</span></section>
      {catalog.warnings.map((warning) => <div className={`plugin-diagnostic ${warning.severity}`} key={`${warning.code}:${warning.message}`}><b>{warning.code}</b><span>{pluginDisplayText(warning.message)}</span></div>)}
      {error && <div className="plugin-inline-error" role="alert">{error}</div>}
      {detailError && <div className="plugin-inline-error" role="alert">{detailError}</div>}
      {notice && <div className={`plugin-notice ${notice.tone}`} role={notice.tone === "success" ? "status" : "alert"}>{notice.text}</div>}
      {lock && <section className="plugin-command-lock" role="alert"><span aria-hidden="true">⌁</span><div><strong>Plugin mutation outcome is uncertain</strong><p>All plugin registry changes are locked to exact command <code>{lock.commandId}</code>. The original envelope must be replayed; do not submit a replacement.</p></div><button className="button button-ghost" disabled={busy === "reconcile"} onClick={() => void onReconcile(lock.commandId)}>{busy === "reconcile" ? "Checking…" : "Replay exact command"}</button></section>}
      <form className="plugin-inspector" onSubmit={(event) => { event.preventDefault(); setInspecting(true); setInspectionError(""); void api.inspectPlugin({ source: { type: "local_directory", path: inspectPath }, scope: inspectScope, ...(inspectScope === "project" && projectId ? { projectId } : {}) }).then((next) => { setInspection(next); setInspectionTarget(selected?.pluginId ?? "new"); }).catch((nextError) => setInspectionError((nextError as Error).message)).finally(() => setInspecting(false)); }}><div><label><span>Local plugin directory</span><input value={inspectPath} disabled={mutationLocked || inspecting} autoComplete="off" placeholder="/trusted/path/to/plugin" onChange={(event) => setInspectPath(event.target.value)} /></label><label><span>Registry scope</span><select value={inspectScope} disabled={mutationLocked || inspecting} onChange={(event) => setInspectScope(event.target.value as "user" | "project")}><option value="user">User</option><option value="project" disabled={!projectId}>Current project</option></select></label></div><button className="button button-primary" disabled={mutationLocked || inspecting || !inspectPath.trim()}>{inspecting ? "Inspecting…" : "Inspect directory"}</button><p>Inspection captures immutable descriptors only; it does not install, execute, fetch, or trust anything.</p></form>
      {inspectionError && <div className="plugin-inline-error" role="alert">{inspectionError}</div>}
      {inspection && <InspectionCard inspection={inspection} targetPluginId={inspectionTarget} disabled={mutationLocked} onTargetPluginId={setInspectionTarget} entries={catalog.entries} onDismiss={() => setInspection(undefined)} onInstall={async (pluginId) => { const applied = await onMutate({ type: "plugin.put", pluginId, inspectionId: inspection.inspectionId, expectedBundleSha256: inspection.bundleSha256, enabled: true }); if (applied) setInspection(undefined); }} />}
      <div className="plugin-toolbar"><div role="group" aria-label="Plugin scope">{(["all", "user", "project"] as const).map((value) => <button key={value} aria-pressed={scope === value} className={scope === value ? "active" : ""} onClick={() => setScope(value)}>{value}</button>)}</div><button className="icon-button" aria-label="Refresh plugin registry" onClick={onRefresh}>↻</button></div>
      <div className="plugin-layout">
        <section className="plugin-list" aria-label="Installed plugins">{entries.map((entry) => <button key={entry.pluginId} className={`${selected?.pluginId === entry.pluginId ? "selected " : ""}${entry.enabled ? "" : "disabled"}`} aria-pressed={selected?.pluginId === entry.pluginId} title={entry.pluginId} onClick={() => { setSelectedId(entry.pluginId); setDeleteArmed(""); }}><span className={`plugin-format format-${entry.format}`}>{entry.format.slice(0, 2)}</span><div><strong>{entry.manifest.name}</strong><small>{entry.scope}{entry.manifest.version ? ` · ${entry.manifest.version}` : ""}</small></div><span className={`plugin-enabled-dot ${entry.enabled ? "enabled" : "disabled"}`}><span className="sr-only">{entry.enabled ? "Enabled" : "Disabled"}</span></span></button>)}{entries.length === 0 && <p>No {scope === "all" ? "" : `${scope}-scoped `}plugins are installed.</p>}</section>
        <section className="plugin-detail">{selected ? <><header><div><span>{selected.format} · {selected.scope}</span><h3>{selected.manifest.name}</h3></div><b>{selected.enabled ? "Enabled" : "Disabled"}</b></header><p>{selected.manifest.description || "No manifest description."}</p><div className="plugin-facets"><Facet label="Installed" value="yes" tone="positive" /><Facet label="Enabled" value={selected.enabled ? "yes" : "no"} tone={selected.enabled ? "positive" : "neutral"} /><Facet label="Trusted" value={selected.hookTrust.state.replace(/_/g, " ")} tone={selected.hookTrust.trustedHookIds.length ? "warning" : "neutral"} /><Facet label="Materialized" value={`${selected.materialization.extensionDefinitions.length + selected.materialization.mcpDefinitions.length} definitions`} tone="positive" /><Facet label="Admitted" value="not task-bound" /><Facet label="Session configured" value="no task evidence" /></div><dl className="plugin-facts"><dt>Files</dt><dd>{selected.files.length} · {formatBytes(selected.files.reduce((sum, file) => sum + file.bytes, 0))}</dd><dt>Updated</dt><dd>{formatDate(selected.updatedAt)}</dd></dl><EvidenceDisclosure label="Evidence"><div className="plugin-facts"><div><dt>Plugin ID</dt><dd><code title={selected.pluginId}>{selected.pluginId}</code></dd></div><div><dt>Current revision</dt><dd><code title={selected.revisionId}>{selected.revisionId}</code></dd></div><div><dt>Bundle digest</dt><dd><code title={selected.bundleSha256}>{selected.bundleSha256}</code></dd></div><div><dt>Component digest</dt><dd><code title={selected.materialization.componentDigest}>{selected.materialization.componentDigest}</code></dd></div></div></EvidenceDisclosure><div className="plugin-detail-actions"><button disabled={mutationLocked} onClick={() => void onMutate({ type: "plugin.set-enabled", pluginId: selected.pluginId, enabled: !selected.enabled })}>{selected.enabled ? "Disable" : "Enable"}</button>{deleteArmed === selected.pluginId ? <><span>Delete live registry pointer? Immutable revisions remain in history.</span><button className="danger" disabled={mutationLocked} onClick={() => void onMutate({ type: "plugin.delete", pluginId: selected.pluginId })}>Confirm delete</button><button onClick={() => setDeleteArmed("")}>Keep</button></> : <button className="danger" disabled={mutationLocked} onClick={() => setDeleteArmed(selected.pluginId)}>Delete…</button>}</div><ComponentLedger entry={selected} disabled={mutationLocked} onStageExtension={onStageExtension} onStageMcp={onStageMcp} /><HookLedger entry={selected} disabled={mutationLocked} onMutate={onMutate} />{detail && <section className="plugin-revision-history"><header><strong>Immutable revision history</strong><span>{detail.revisions.length}</span></header>{detail.revisions.map((item) => <button key={item.revisionId} className={revision?.revision.revisionId === item.revisionId ? "selected" : ""} onClick={() => { setDetailLoading(true); setDetailError(""); void api.getPluginRevision(selected.pluginId, item.revisionId, catalog.limits, projectId).then(setRevision).catch((nextError) => setDetailError((nextError as Error).message)).finally(() => setDetailLoading(false)); }}><span>{item.current ? "current" : "history"}</span><time>{formatDate(item.createdAt)}</time></button>)}{revision && <div className="plugin-revision-proof"><strong>{revision.current ? "Current revision" : "Historical revision"}</strong><span title={revision.revision.bundleSha256}>bundle {short(revision.revision.bundleSha256)}</span><span>trust {revision.hookTrust.state.replace(/_/g, " ")}</span><span>{revision.revision.components.length} components</span></div>}</section>}</> : <div className="plugin-detail-empty"><strong>No plugin selected</strong><span>Inspect a local directory, then install an immutable revision.</span></div>}</section>
      </div>
    </section>
  );
}

export function PluginSessionConfigurationCard({ event }: { event: Extract<WsEvent, { type: "plugin-session-configuration" }> }) {
  return (
    <details className={`plugin-session-card evidence-line phase-${event.phase}`}>
      <summary>
        <span className="plugin-mark" aria-hidden="true">◇</span>
        <strong>Plugins · {event.selectedPluginIds.length} selected</strong>
        <small>{event.materializedExtensionIds.length} extension{event.materializedExtensionIds.length === 1 ? "" : "s"} · {event.materializedMcpServerIds.length} MCP · {event.plannedHookIds.length} hook{event.plannedHookIds.length === 1 ? "" : "s"} · {event.phase}</small>
        {event.skippedComponents.length > 0 && <b className="evidence-flag warn">{event.skippedComponents.length} skipped</b>}
      </summary>
      <div className="evidence-line-body">
        {event.revisions.length > 0 && <div className="plugin-session-revisions">{event.revisions.map((revision) => <span key={revision.pluginId}><code title={revision.pluginId}>{revision.pluginId.slice(0, 8)}</code><code title={revision.revisionId}>{short(revision.revisionId)}</code></span>)}</div>}
        {event.skippedComponents.length > 0 && <div className="plugin-session-skipped"><strong>Unsupported or skipped</strong>{event.skippedComponents.map((component) => <span key={component.componentId}><b>{component.kind}</b><code>{short(component.componentId)}</code><em>{component.reason.replace(/_/g, " ")}</em></span>)}</div>}
        <p>{pluginDisplayText(event.reason)}</p>
        <footer><code title={event.pluginDigest}>plugins {short(event.pluginDigest)}</code><code title={event.hookPlanDigest}>hooks {short(event.hookPlanDigest)}</code><code title={event.extensionCatalogDigest}>extensions {short(event.extensionCatalogDigest)}</code><code title={event.mcpCatalogDigest}>MCP {short(event.mcpCatalogDigest)}</code><span>configuration evidence; not a hook match or subprocess dispatch</span></footer>
      </div>
    </details>
  );
}
