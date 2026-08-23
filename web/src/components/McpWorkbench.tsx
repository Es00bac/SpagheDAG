import { useCallback, useEffect, useMemo, useState } from "react";
import * as api from "../api";
import { dismissAmbientCandidates, filterDismissedAmbient } from "../ambientMcp";
import { EvidenceDisclosure } from "./ComposerChrome";
import { bindMcpSelection, mcpSelectionIssues, parseMcpServerInput, type McpPluginCandidate } from "../mcp";
import type { McpCommandOutboxRecord } from "../mcpCommands";
import type {
  McpCatalog,
  McpRegistryCommandIntent,
  McpSelection,
  McpServerEntry,
  AmbientMcpCandidate,
  ProjectRecord,
  McpServerInput,
  McpServerTransport,
  WsEvent,
} from "../types";

type BindingDraft = { name: string; variable: string; required: boolean };
type ServerDraft = {
  serverId: string;
  name: string;
  scope: "user" | "project";
  enabled: boolean;
  transport: McpServerTransport;
  command: string;
  args: string[];
  url: string;
  bindings: BindingDraft[];
  timeoutMs: string;
};

const emptyDraft = (projectId?: string): ServerDraft => ({
  serverId: crypto.randomUUID(),
  name: "",
  scope: projectId ? "project" : "user",
  enabled: true,
  transport: "stdio",
  command: "",
  args: [],
  url: "",
  bindings: [],
  timeoutMs: "30000",
});

function draftFromEntry(entry: McpServerEntry): ServerDraft {
  return {
    serverId: entry.serverId,
    name: entry.name,
    scope: entry.scope,
    enabled: entry.enabled,
    transport: entry.transport.type,
    command: entry.transport.type === "stdio" ? entry.transport.command : "",
    args: entry.transport.type === "stdio" ? [...entry.transport.args] : [],
    url: entry.transport.type === "stdio" ? "" : entry.transport.url,
    bindings: (entry.transport.type === "stdio" ? entry.transport.env : entry.transport.headers).map((binding) => ({
      name: binding.name,
      variable: binding.source.variable,
      required: binding.required,
    })),
    timeoutMs: String(entry.timeoutMs),
  };
}

function serverFromDraft(draft: ServerDraft, projectId?: string): McpServerInput {
  return parseMcpServerInput({
    serverId: draft.serverId,
    name: draft.name,
    scope: draft.scope,
    ...(draft.scope === "project" ? { projectId } : {}),
    enabled: draft.enabled,
    transport: draft.transport === "stdio"
      ? {
          type: "stdio",
          command: draft.command,
          args: draft.args,
          env: draft.bindings.map((binding) => ({
            name: binding.name,
            source: { kind: "environment", variable: binding.variable },
            required: binding.required,
          })),
        }
      : {
          type: draft.transport,
          url: draft.url,
          headers: draft.bindings.map((binding) => ({
            name: binding.name,
            source: { kind: "environment", variable: binding.variable },
            required: binding.required,
          })),
        },
    timeoutMs: Number(draft.timeoutMs),
  });
}

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;
}

export function mcpDisplayText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "�");
}

function readinessLabel(entry: McpServerEntry): string {
  switch (entry.readiness.state) {
    case "ready": return "Configuration ready";
    case "missing_credentials": return "Missing environment references";
    case "unsupported_transport": return "Adapter transport unsupported";
    default: return "Invalid configuration";
  }
}

function selectedIds(catalog: McpCatalog, selection: McpSelection, pluginCandidates: McpPluginCandidate[]): string[] {
  if (selection.mode === "none") return [];
  if (selection.mode === "explicit") return selection.serverIds ?? [];
  return [
    ...catalog.entries.filter((entry) => entry.enabled).map((entry) => entry.serverId),
    ...pluginCandidates.filter((entry) => entry.server.enabled).map((entry) => entry.server.serverId),
  ];
}

export function McpSelectionControl({
  catalog,
  selection,
  disabled = false,
  frozen = false,
  pluginCandidates = [],
  onChange,
  onOpen,
}: {
  catalog?: McpCatalog;
  selection: McpSelection;
  disabled?: boolean;
  frozen?: boolean;
  pluginCandidates?: McpPluginCandidate[];
  onChange: (selection: McpSelection) => void;
  onOpen: () => void;
}) {
  if (!catalog) {
    return <section className="mcp-composer-control unavailable" aria-label="MCP task configuration"><div><strong>{selection.mode === "none" ? "MCP disabled for this task" : "MCP unavailable"}</strong><span>{selection.mode === "none" ? "No MCP server configuration will be captured." : "The catalog must load before a server configuration can be frozen. Choose None to continue without MCP."}</span></div>{!frozen && <select aria-label="MCP task selection mode" value={selection.mode} disabled={disabled} onChange={(event) => onChange(event.target.value === "none" ? { mode: "none" } : { mode: "enabled" })}><option value="enabled">All enabled · catalog required</option><option value="explicit" disabled>Exact stable IDs · catalog required</option><option value="none">None</option></select>}<button type="button" onClick={onOpen}>Open MCP</button></section>;
  }
  const ids = frozen ? catalog.selectedServerIds : selectedIds(catalog, selection, pluginCandidates);
  const issues = frozen ? [] : mcpSelectionIssues(catalog, selection, pluginCandidates);
  const explicitCandidates = [
    ...catalog.entries.map((entry) => ({
      serverId: entry.serverId,
      name: entry.name,
      transport: entry.transport.type,
      eligible: entry.enabled && entry.readiness.state === "ready",
      detail: readinessLabel(entry),
      source: "registry" as const,
    })),
    ...pluginCandidates.map(({ server, owner }) => ({
      serverId: server.serverId,
      name: server.name,
      transport: server.transport.type,
      eligible: server.enabled,
      detail: `plugin ${owner.pluginId.slice(0, 8)} · admission validates`,
      source: "plugin" as const,
    })),
  ];
  return (
    <section className={`mcp-composer-control${issues.length ? " invalid" : ""}`} aria-label="MCP task configuration">
      <div className="mcp-composer-summary">
        <span className="mcp-glyph" aria-hidden="true">⌬</span>
        <div><strong>{frozen ? "Frozen MCP set" : "MCP for this task"}</strong><span>{ids.length} server{ids.length === 1 ? "" : "s"} · configuration only</span></div>
        {selection.mode === "none" && !frozen ? <em>not mounted</em> : <code title={catalog.digest}>{short(catalog.digest)}</code>}
      </div>
      {!frozen && (
        <label>
          <span className="sr-only">MCP task selection mode</span>
          <select value={selection.mode} disabled={disabled} onChange={(event) => {
            const mode = event.target.value as McpSelection["mode"];
            const eligible = explicitCandidates.filter((entry) => entry.eligible);
            const serverIds = mode === "explicit" ? eligible.slice(0, 1).map((entry) => entry.serverId) : [];
            onChange(mode === "explicit" && serverIds.length === 0
              ? { mode, serverIds, expectedCatalogDigest: catalog.digest }
              : bindMcpSelection(catalog, mode, serverIds));
          }}>
            <option value="enabled">All enabled</option>
            <option value="explicit">Exact stable IDs</option>
            <option value="none">None</option>
          </select>
        </label>
      )}
      {!frozen && selection.mode === "explicit" && (
        <details className="mcp-explicit-picker">
          <summary>Choose exact servers <span>{ids.length}/{catalog.limits.maxSelectedServers}</span></summary>
          <div>
            {explicitCandidates.map((entry) => {
              const checked = ids.includes(entry.serverId);
              const eligible = entry.eligible;
              return (
                <label key={entry.serverId} title={!eligible ? `${entry.name} is not eligible for admission` : entry.serverId}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || (!checked && (!eligible || ids.length >= catalog.limits.maxSelectedServers))}
                    onChange={(event) => {
                      const serverIds = event.target.checked ? [...ids, entry.serverId] : ids.filter((id) => id !== entry.serverId);
                      onChange(serverIds.length > 0
                        ? bindMcpSelection(catalog, "explicit", serverIds)
                        : { mode: "explicit", serverIds, expectedCatalogDigest: catalog.digest });
                    }}
                  />
                  <span><strong>{entry.name}</strong><small>{entry.transport} · {entry.detail}</small></span>
                  <code>{entry.serverId.slice(0, 8)}</code>
                </label>
              );
            })}
          </div>
        </details>
      )}
      {!frozen && selection.expectedCatalogDigest !== catalog.digest && (
        <button type="button" className="mcp-bind-selection" disabled={disabled || (selection.mode === "explicit" && ids.length === 0)} onClick={() => onChange(bindMcpSelection(catalog, selection.mode, ids))}>Bind current digest</button>
      )}
      <button type="button" className="mcp-open-workbench" onClick={onOpen}>{frozen ? "Inspect" : "Configure"}</button>
      {issues.length > 0 && <p role="alert">{issues[0]}</p>}
    </section>
  );
}

function BindingEditor({ transport, bindings, disabled, onChange }: {
  transport: McpServerTransport;
  bindings: BindingDraft[];
  disabled: boolean;
  onChange: (bindings: BindingDraft[]) => void;
}) {
  const environment = transport === "stdio";
  return (
    <fieldset className="mcp-binding-editor">
      <legend>{environment ? "Environment bindings" : "Header bindings"}</legend>
      <p>Enter variable names only. Credential values remain in the host environment and are never returned to this interface.</p>
      {bindings.map((binding, index) => (
        <div key={index}>
          <label><span>{environment ? "Server variable" : "Header"}</span><input value={binding.name} disabled={disabled} autoComplete="off" onChange={(event) => onChange(bindings.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} /></label>
          <span aria-hidden="true">←</span>
          <label><span>Host environment variable</span><input value={binding.variable} disabled={disabled} autoComplete="off" placeholder="MCP_TOKEN" onChange={(event) => onChange(bindings.map((item, itemIndex) => itemIndex === index ? { ...item, variable: event.target.value } : item))} /></label>
          <label className="mcp-required-binding"><input type="checkbox" checked={binding.required} disabled={disabled} onChange={(event) => onChange(bindings.map((item, itemIndex) => itemIndex === index ? { ...item, required: event.target.checked } : item))} /><span>Required</span></label>
          <button type="button" disabled={disabled} aria-label={`Remove ${environment ? "environment" : "header"} binding ${index + 1}`} onClick={() => onChange(bindings.filter((_, itemIndex) => itemIndex !== index))}>×</button>
        </div>
      ))}
      <button type="button" disabled={disabled || bindings.length >= 32} onClick={() => onChange([...bindings, { name: "", variable: "", required: true }])}>+ Add {environment ? "variable" : "header"} reference</button>
    </fieldset>
  );
}

function ServerEditor({ draft, projectId, disabled, onChange, onCancel, onSave }: {
  draft: ServerDraft;
  projectId?: string;
  disabled: boolean;
  onChange: (draft: ServerDraft) => void;
  onCancel: () => void;
  onSave: (server: McpServerInput) => Promise<void>;
}) {
  const [error, setError] = useState("");
  return (
    <form className="mcp-server-editor" onSubmit={(event) => {
      event.preventDefault();
      try {
        const server = serverFromDraft(draft, projectId);
        setError("");
        void onSave(server);
      } catch (nextError) {
        setError((nextError as Error).message.replace(/^server returned invalid MCP data:\s*/, ""));
      }
    }}>
      <header><div><span>{draft.name ? "Edit MCP server" : "Add MCP server"}</span><code>{draft.serverId}</code></div><button type="button" aria-label="Close MCP server editor" onClick={onCancel}>×</button></header>
      <div className="mcp-editor-grid">
        <label><span>Stable name</span><input value={draft.name} disabled={disabled} placeholder="github-tools" autoComplete="off" onChange={(event) => onChange({ ...draft, name: event.target.value })} /></label>
        <label><span>Scope</span><select value={draft.scope} disabled={disabled} onChange={(event) => onChange({ ...draft, scope: event.target.value as "user" | "project" })}><option value="user">User · all trusted projects</option><option value="project" disabled={!projectId}>Current project</option></select></label>
        <label><span>Transport</span><select value={draft.transport} disabled={disabled} onChange={(event) => onChange({ ...draft, transport: event.target.value as McpServerTransport, bindings: [] })}><option value="stdio">stdio</option><option value="http">HTTP</option><option value="sse">SSE</option></select></label>
        <label><span>Advisory timeout (ms)</span><input inputMode="numeric" value={draft.timeoutMs} disabled={disabled} onChange={(event) => onChange({ ...draft, timeoutMs: event.target.value })} /><small>Stored as a hint; ACP V1 does not enforce a portable per-server timeout.</small></label>
      </div>
      {draft.transport === "stdio" ? (
        <fieldset className="mcp-stdio-editor">
          <legend>stdio process</legend>
          <label><span>Absolute executable path</span><input value={draft.command} disabled={disabled} autoComplete="off" placeholder="/usr/local/bin/mcp-server" onChange={(event) => onChange({ ...draft, command: event.target.value })} /></label>
          <div className="mcp-argument-list">
            <span>Exact arguments</span>
            {draft.args.map((argument, index) => <div key={index}><input value={argument} disabled={disabled} aria-label={`Argument ${index + 1}`} onChange={(event) => onChange({ ...draft, args: draft.args.map((item, itemIndex) => itemIndex === index ? event.target.value : item) })} /><button type="button" disabled={disabled} aria-label={`Remove argument ${index + 1}`} onClick={() => onChange({ ...draft, args: draft.args.filter((_, itemIndex) => itemIndex !== index) })}>×</button></div>)}
            <button type="button" disabled={disabled || draft.args.length >= 64} onClick={() => onChange({ ...draft, args: [...draft.args, ""] })}>+ Add argument</button>
          </div>
        </fieldset>
      ) : <label className="mcp-url-field"><span>{draft.transport.toUpperCase()} URL</span><input value={draft.url} disabled={disabled} autoComplete="off" placeholder="https://mcp.example.com/" onChange={(event) => onChange({ ...draft, url: event.target.value })} /><small>HTTP(S) only. Embedded credentials, query parameters, fragments, and control characters are rejected.</small></label>}
      <BindingEditor transport={draft.transport} bindings={draft.bindings} disabled={disabled} onChange={(bindings) => onChange({ ...draft, bindings })} />
      <label className="mcp-enabled-field"><input type="checkbox" checked={draft.enabled} disabled={disabled} onChange={(event) => onChange({ ...draft, enabled: event.target.checked })} /><span>Enabled for “All enabled” task admission</span></label>
      {error && <p className="mcp-form-error" role="alert">{error}</p>}
      <footer><button type="button" className="button button-ghost" onClick={onCancel}>Cancel</button><button className="button button-primary" disabled={disabled}>Save configuration</button></footer>
    </form>
  );
}

interface McpWorkbenchProps {
  catalog?: McpCatalog;
  loading: boolean;
  error?: string;
  taskId?: string;
  projectId?: string;
  lock?: McpCommandOutboxRecord;
  busy?: string;
  notice?: { tone: "success" | "error" | "uncertain"; text: string };
  onRefresh: () => void;
  onMutate: (intent: McpRegistryCommandIntent) => Promise<boolean>;
  onReconcile: (commandId: string) => Promise<void>;
  project?: ProjectRecord;
  onProjectInheritanceChange?: (mode: "off" | "inherit") => Promise<void>;
}

export function AmbientMcpImportSection({ candidates, onRegister, onRescan, onDismiss, disabled = false }: {
  candidates: AmbientMcpCandidate[];
  onRegister: (candidate: AmbientMcpCandidate) => void;
  onRescan: () => void;
  onDismiss: (candidate: AmbientMcpCandidate) => void;
  disabled?: boolean;
}) {
  if (candidates.length === 0) return null;
  return (
    <section className="mcp-ambient-import" aria-label="Found in your harness configs">
      <header>
        <div><strong>Found in your harness configs</strong><small>{candidates.length} server definition{candidates.length === 1 ? "" : "s"} discovered read-only from Claude and Codex config files. Registration is explicit; secret values are never imported.</small></div>
        <button className="icon-button" aria-label="Rescan harness configs" onClick={onRescan}>↻</button>
      </header>
      {candidates.map((candidate) => {
        const needsCredential = candidate.envReferences.some((reference) => reference.secretShaped);
        return (
          <div className="mcp-ambient-row" key={`${candidate.source}:${candidate.name}`}>
            <span className={`mcp-transport transport-${candidate.transport}`}>{candidate.transport}</span>
            <div>
              <strong>{candidate.name}{needsCredential && <em className="mcp-ambient-credential" title="The ambient definition embeds a credential; register it and supply the value as an environment reference">needs credential</em>}</strong>
              <small><code>{candidate.transport === "stdio" ? [candidate.command ?? candidate.rawCommand, candidate.argsPreview].filter(Boolean).join(" ") : candidate.url}</code></small>
              <small>{candidate.sourcePath}</small>
            </div>
            {candidate.envReferences.length > 0 && <span className="mcp-ambient-env" title={candidate.envReferences.map((reference) => reference.name).join(", ")}>{candidate.envReferences.length} env reference{candidate.envReferences.length === 1 ? "" : "s"}</span>}
            <button
              className="button button-secondary"
              disabled={disabled || !candidate.registrable}
              title={candidate.registrable ? undefined : "The harness command is not resolvable to an absolute executable on this machine"}
              onClick={() => onRegister(candidate)}
            >{candidate.registrable ? "Register…" : "Unresolvable"}</button>
            <button className="icon-button" aria-label={`Dismiss ${candidate.name} from discovery`} title="Dismiss; re-discovery will skip it" onClick={() => onDismiss(candidate)}>×</button>
          </div>
        );
      })}
    </section>
  );
}

export function McpWorkbench({ catalog, loading, error, taskId, projectId, lock, busy, notice, onRefresh, onMutate, onReconcile, project, onProjectInheritanceChange }: McpWorkbenchProps) {
  const [scope, setScope] = useState<"all" | "user" | "project">("all");
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<ServerDraft>();
  const [deleteArmed, setDeleteArmed] = useState("");
  const [ambient, setAmbient] = useState<AmbientMcpCandidate[]>();
  const frozen = Boolean(taskId || catalog?.frozen);
  const refreshAmbient = useCallback(() => {
    if (frozen) return;
    void api.getMcpAmbientCandidates()
      .then((candidates) => setAmbient(filterDismissedAmbient(candidates.filter((candidate) => !candidate.alreadyRegistered))))
      .catch(() => setAmbient(undefined));
  }, [frozen]);
  const dismissAmbient = useCallback((candidate: AmbientMcpCandidate) => {
    dismissAmbientCandidates([candidate]);
    setAmbient((current) => current?.filter((item) => item.source !== candidate.source || item.name !== candidate.name));
  }, []);
  const toggleInheritance = useCallback(() => {
    if (!project || !onProjectInheritanceChange) return;
    void onProjectInheritanceChange(project.mcpInheritance === "inherit" ? "off" : "inherit");
  }, [onProjectInheritanceChange, project]);
  useEffect(() => {
    refreshAmbient();
  }, [refreshAmbient]);
  const registerAmbient = useCallback((candidate: AmbientMcpCandidate) => {
    setDraft({
      serverId: crypto.randomUUID(),
      name: candidate.name,
      scope: projectId ? "project" : "user",
      enabled: true,
      transport: candidate.transport === "stdio" ? "stdio" : candidate.transport,
      command: candidate.transport === "stdio" ? candidate.command ?? "" : "",
      args: candidate.transport === "stdio" ? [...candidate.args] : [],
      url: candidate.transport === "stdio" ? "" : candidate.url ?? "",
      // Values never travel with the import: every env entry arrives as a
      // reference the operator confirms, secret or not.
      bindings: candidate.envReferences.map((reference) => ({
        name: reference.name,
        variable: reference.name,
        required: reference.secretShaped,
      })),
      timeoutMs: "30000",
    });
  }, [projectId]);
  const mutationLocked = Boolean(lock) || Boolean(busy);
  const entries = useMemo(() => (catalog?.entries ?? []).filter((entry) => scope === "all" || entry.scope === scope), [catalog?.entries, scope]);
  const selected = entries.find((entry) => entry.serverId === selectedId) ?? entries[0];

  useEffect(() => {
    if (!catalog) return;
    if (!selectedId || !entries.some((entry) => entry.serverId === selectedId)) setSelectedId(entries[0]?.serverId ?? "");
  }, [catalog, entries, selectedId]);

  useEffect(() => {
    setScope("all");
    setDeleteArmed("");
    if (!lock) setDraft(undefined);
  }, [lock, projectId, taskId]);

  useEffect(() => {
    if (!lock || lock.envelope.intent.type !== "mcp.put") return;
    setDraft(draftFromEntry({
      ...lock.envelope.intent.server,
      source: "configured",
      serverRevision: 1,
      configDigest: "0".repeat(64),
      readiness: { state: "invalid", missingEnvironmentVariables: [], evidence: "static_validation", checkedAt: lock.createdAt },
      createdAt: lock.createdAt,
      updatedAt: lock.updatedAt,
    }));
  }, [lock]);

  if (!catalog && loading) return <section className="mcp-workbench mcp-empty" aria-busy="true"><span className="mcp-spinner" /><h2>Reading MCP registry</h2><p role="status">Loading configured server references and static readiness evidence…</p></section>;
  if (!catalog) return <section className="mcp-workbench mcp-empty"><span className="mcp-empty-mark">⌬</span><h2>MCP registry unavailable</h2><p role="alert">{error || "Choose a trusted project to inspect user and project MCP configuration."}</p><button className="button button-secondary" onClick={onRefresh}>Retry registry</button></section>;

  return (
    <section className="mcp-workbench" aria-labelledby="mcp-workbench-title" aria-busy={loading}>
      <header className="mcp-workbench-header">
        <div><span className="mcp-mark" aria-hidden="true">⌬</span><div><h2 id="mcp-workbench-title">Model Context Protocol</h2><p>{frozen ? "Immutable task snapshot" : projectId ? "User + current project registry" : "User registry"}</p></div><b>{frozen ? "Frozen" : "Live registry"}</b></div>
        <div className="mcp-summary-grid"><article><span>Configured</span><strong>{catalog.entries.length}</strong></article><article><span>{frozen ? "Selected" : "Enabled"}</span><strong>{frozen ? catalog.selectedServerIds.length : catalog.entries.filter((entry) => entry.enabled).length}</strong></article>{frozen ? null : <article><span>Found in harness configs</span><strong>{ambient?.length ?? 0}</strong></article>}</div>
        <EvidenceDisclosure label="Evidence">
          <div className="mcp-evidence-row"><span>Registry revision</span><b>{catalog.revision}</b></div>
          <div className="mcp-evidence-row"><span>Catalog digest</span><code title={catalog.digest}>{catalog.digest}</code></div>
        </EvidenceDisclosure>
        <div className="mcp-truth-banner"><span aria-hidden="true">i</span><p><strong>Configuration evidence, not live health.</strong> “Ready” means static references and supported shape passed validation. It does not claim a connection, enumerate tools, or prove provider policy enforcement.</p></div>
      </header>
      <section className="mcp-capability-strip" aria-label="MCP capability limits"><span><b>Credentials</b> environment references only</span><span><b>OAuth</b> unsupported</span><span><b>Health probe</b> unavailable</span><span><b>Tool policy</b> provider-managed · unverified</span></section>
      {catalog.warnings.map((warning) => <div className="mcp-catalog-warning" key={`${warning.code}:${warning.serverId ?? "catalog"}`}><b>{warning.code}</b><span>{warning.message}</span></div>)}
      {catalog.conflicts.map((conflict) => <div className="mcp-name-conflict" key={conflict.name}><b>Duplicate name · {conflict.name}</b><span>{conflict.reason}</span><code>{conflict.serverIds.join(" · ")}</code></div>)}
      {error && <div className="mcp-inline-error" role="alert">{error}</div>}
      {notice && <div className={`mcp-notice ${notice.tone}`} role={notice.tone === "success" ? "status" : "alert"}>{notice.text}</div>}
      {lock && <section className="mcp-command-lock" role="alert"><span aria-hidden="true">⌁</span><div><strong>MCP mutation outcome is uncertain</strong><p>All registry changes are locked to original command <code>{lock.commandId}</code>. Reconcile that exact ID; never submit a replacement.</p>{lock.envelope.intent.type === "mcp.put" && lock.envelope.intent.server.scope === "project" && <small>Original project <code>{lock.envelope.intent.server.projectId}</code></small>}</div><button className="button button-ghost" disabled={busy === "reconcile"} onClick={() => void onReconcile(lock.commandId)}>{busy === "reconcile" ? "Checking…" : "Check receipt"}</button></section>}
      <div className="mcp-toolbar">
        <div role="group" aria-label="MCP server scope">{(["all", "user", "project"] as const).map((value) => <button key={value} aria-pressed={scope === value} className={scope === value ? "active" : ""} onClick={() => setScope(value)}>{value}</button>)}</div>
        {project && !frozen && (
          <button
            className={`mcp-inherit-toggle${project.mcpInheritance === "inherit" ? " on" : ""}`}
            aria-pressed={project.mcpInheritance === "inherit"}
            disabled={mutationLocked || !onProjectInheritanceChange}
            title="Inherit: ambient harness MCP servers for this project are auto-registered as recorded commands and selected on new tasks"
            onClick={toggleInheritance}
          >⌬ Inherit harness MCP: {project.mcpInheritance === "inherit" ? "on" : "off"}</button>
        )}
        <button className="button button-primary" disabled={frozen || mutationLocked} onClick={() => setDraft(emptyDraft(projectId))}>+ Add server</button>
        <button className="icon-button" aria-label="Refresh MCP registry" onClick={onRefresh}>↻</button>
      </div>
      {ambient && ambient.length > 0 && !frozen && (
        <AmbientMcpImportSection
          candidates={ambient}
          onRegister={registerAmbient}
          onRescan={refreshAmbient}
          onDismiss={dismissAmbient}
          disabled={mutationLocked}
        />
      )}
      <div className="mcp-layout">
        <section className="mcp-server-list" aria-label="Configured MCP servers">
          {entries.map((entry) => {
            const taskSelected = !frozen || catalog.selectedServerIds.includes(entry.serverId);
            return <button key={entry.serverId} className={`${selected?.serverId === entry.serverId ? "selected " : ""}${entry.enabled ? "" : "disabled "}${taskSelected ? "" : "task-unselected"}`} aria-pressed={selected?.serverId === entry.serverId} onClick={() => { setSelectedId(entry.serverId); setDeleteArmed(""); }}><span className={`mcp-transport transport-${entry.transport.type}`}>{entry.transport.type}</span><div><strong>{entry.name}</strong><small>{frozen ? taskSelected ? "selected for this task" : "captured · not selected" : `${entry.scope}${entry.scope === "project" ? " · current project" : " · all trusted projects"}`}</small></div><span className={`mcp-readiness state-${entry.readiness.state}`} title={`${readinessLabel(entry)}; ${entry.readiness.evidence.replace(/_/g, " ")} only`}><span className="sr-only">{readinessLabel(entry)}</span></span><code>{entry.serverId.slice(0, 8)}</code></button>;
          })}
          {entries.length === 0 && <p>No {scope === "all" ? "" : `${scope}-scoped `}MCP servers are configured.</p>}
        </section>
        <section className="mcp-server-detail">
          {selected ? (
            <>
              <header><div><span>{selected.scope} server</span><h3>{selected.name}</h3><code title={selected.serverId}>{selected.serverId}</code></div><span className={`mcp-readiness-badge state-${selected.readiness.state}`}>{readinessLabel(selected)}</span></header>
              <div className="mcp-readiness-card"><strong>{selected.readiness.evidence.replace(/_/g, " ")}</strong><span>Checked {new Date(selected.readiness.checkedAt).toLocaleString()} · no live ping</span>{selected.readiness.reason && <p>{selected.readiness.reason}</p>}{selected.readiness.missingEnvironmentVariables.length > 0 && <div>{selected.readiness.missingEnvironmentVariables.map((variable) => <code key={variable}>{variable}</code>)}</div>}</div>
              <dl className="mcp-config-facts"><dt>Transport</dt><dd>{selected.transport.type}</dd><dt>{selected.transport.type === "stdio" ? "Executable" : "URL"}</dt><dd><code>{selected.transport.type === "stdio" ? selected.transport.command : selected.transport.url}</code></dd><dt>Credential references</dt><dd>{(selected.transport.type === "stdio" ? selected.transport.env : selected.transport.headers).length}</dd><dt>Advisory timeout</dt><dd>{selected.timeoutMs} ms · unenforced</dd><dt>Config digest</dt><dd><code title={selected.configDigest}>{selected.configDigest}</code></dd><dt>Server revision</dt><dd>{selected.serverRevision}</dd></dl>
              <section className="mcp-reference-ledger"><header><strong>{selected.transport.type === "stdio" ? "Environment" : "Header"} references</strong><span>names only · values never exposed</span></header>{(selected.transport.type === "stdio" ? selected.transport.env : selected.transport.headers).map((binding) => <div key={binding.name}><code>{binding.name}</code><span aria-hidden="true">←</span><code>{binding.source.variable}</code><b>{binding.required ? "required" : "optional"}</b></div>)}{(selected.transport.type === "stdio" ? selected.transport.env : selected.transport.headers).length === 0 && <p>No credential references configured.</p>}</section>
              {!frozen && <footer><button disabled={mutationLocked} onClick={() => setDraft(draftFromEntry(selected))}>Edit</button><button disabled={mutationLocked} onClick={() => void onMutate({ type: "mcp.set-enabled", serverId: selected.serverId, enabled: !selected.enabled })}>{selected.enabled ? "Disable" : "Enable"}</button>{deleteArmed === selected.serverId ? <><span>Delete this registry entry?</span><button className="danger" disabled={mutationLocked} onClick={() => void onMutate({ type: "mcp.delete", serverId: selected.serverId })}>Confirm delete</button><button disabled={Boolean(busy)} onClick={() => setDeleteArmed("")}>Keep</button></> : <button className="danger" disabled={mutationLocked} onClick={() => setDeleteArmed(selected.serverId)}>Delete…</button>}</footer>}
              {frozen && <div className={`mcp-frozen-note${catalog.selectedServerIds.includes(selected.serverId) ? "" : " excluded"}`}><strong>{catalog.selectedServerIds.includes(selected.serverId) ? "Selected in the immutable task set." : "Captured for audit, but not selected."}</strong><span>{catalog.selectedServerIds.includes(selected.serverId) ? "Registry edits would not alter this task. Start a new task to freeze a different set or digest." : "This server was not admitted to provider sessions for this task."}</span></div>}
            </>
          ) : <div className="mcp-detail-empty"><strong>No server selected</strong><span>Add a user or project server configuration to begin.</span></div>}
        </section>
      </div>
      {draft && !frozen && <ServerEditor draft={draft} projectId={projectId} disabled={Boolean(lock) || Boolean(busy)} onChange={setDraft} onCancel={() => setDraft(undefined)} onSave={async (server) => { if (await onMutate({ type: "mcp.put", server })) setDraft(undefined); }} />}
    </section>
  );
}

export function McpSessionConfigurationCard({ event, nodeLabel }: {
  event: Extract<WsEvent, { type: "mcp-session-configuration" }>;
  nodeLabel: string;
}) {
  return (
    <details className={`mcp-session-card evidence-line phase-${event.phase}`}>
      <summary>
        <span className="mcp-mark" aria-hidden="true">⌬</span>
        <strong>MCP · {event.servers.length} server{event.servers.length === 1 ? "" : "s"}</strong>
        <small>{nodeLabel} · {event.provider} · {event.phase.replace("-", " ")}{event.resumed ? " · resumed" : ""}</small>
        {event.missingEnvironmentVariables.length > 0 && <b className="evidence-flag warn">{event.missingEnvironmentVariables.length} missing env</b>}
      </summary>
      <div className="evidence-line-body">
        <div className="mcp-session-summary"><span>credentials {event.credentialState}</span><span>configuration only</span></div>
        {event.servers.length > 0 && <div className="mcp-session-servers">{event.servers.map((server) => <span key={server.serverId}><b>{server.name}</b><code>{server.transport}</code></span>)}</div>}
        {event.missingEnvironmentVariables.length > 0 && <div className="mcp-session-missing"><strong>Missing environment references</strong>{event.missingEnvironmentVariables.map((variable) => <code key={variable}>{variable}</code>)}</div>}
        <p>{mcpDisplayText(event.reason)}</p>
        <footer><code title={event.catalogDigest}>catalog {short(event.catalogDigest)}</code><code title={event.configurationDigest}>configuration {short(event.configurationDigest)}</code><span>adapter: stdio {event.adapterSupport.stdio ? "yes" : "no"} · HTTP {event.adapterSupport.http ? "yes" : "no"} · SSE {event.adapterSupport.sse ? "yes" : "no"}</span></footer>
      </div>
    </details>
  );
}
