import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import * as api from "../api";
import {
  extensionInvocationPolicy,
  extensionStageBlockReason,
  extensionScopeLabel,
  extensionSupportLabel,
  filterExtensionEntries,
  formatExtensionBytes,
  projectExtensionCatalog,
} from "../extensions";
import type {
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionDetailResponse,
  ExtensionInvocationRecord,
  WsEvent,
} from "../types";
import { EvidenceDisclosure } from "./ComposerChrome";

type CatalogDelivery = Extract<WsEvent, { type: "extension-catalog-delivery" }>;
export type InvocationEvent = Extract<WsEvent, { type: "extension-invocation" }>;

export function invocationProviderEventSummary(events: InvocationEvent[]): string {
  const providerEvents = events.filter((event) => event.provider && event.model);
  if (providerEvents.length > 1) return `${providerEvents.length} chronological provider events`;
  const event = providerEvents[0];
  return event?.provider && event.model
    ? `${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : ""}`
    : "No provider event in the loaded task log";
}

function capturedTime(value: number): string {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatSource(value: ExtensionCatalogEntry["sourceFormat"]): string {
  return value
    .replace(/-v\d+$/, "")
    .split("-")
    .map((part) => part === "codex" || part === "kimi" || part === "zcode" ? part.toUpperCase() : part)
    .join(" ");
}

function supportClass(entry: Pick<ExtensionCatalogEntry, "support">): string {
  if (entry.support === "fully-supported") return "supported";
  return entry.support;
}

function invocable(entry: ExtensionCatalogEntry): { allowed: boolean; reason?: string } {
  const reason = extensionStageBlockReason(entry);
  return reason ? { allowed: false, reason } : { allowed: true };
}

function diagnosticMessage(diagnostic: { code: string; message: string }): string {
  return diagnostic.code === "EXTENSION_TOOL_POLICY_UNENFORCED" || diagnostic.code === "EXTENSION_TOOL_POLICY_RESTRICT_ONLY"
    ? "Restrictive tool metadata was declared, but tool-policy enforcement is unavailable in v1. The declaration is audit-only and never grants or preapproves a capability."
    : diagnostic.message;
}

function restrictiveToolMetadata(entry: ExtensionCatalogEntry): boolean {
  const restrictions = typeof entry.extensions.restrictions === "object" && entry.extensions.restrictions !== null && !Array.isArray(entry.extensions.restrictions)
    ? entry.extensions.restrictions as Record<string, unknown>
    : undefined;
  return [restrictions?.allowedTools, restrictions?.disallowedTools]
    .some((value) => Array.isArray(value) && value.length > 0);
}

function ExtensionBadge({ children, tone = "default" }: { children: string; tone?: string }) {
  return <b className={`extension-badge extension-badge-${tone}`}>{children}</b>;
}

export function ExtensionCatalogDeliveryCard({
  delivery,
  nodeLabel,
}: {
  delivery: CatalogDelivery;
  nodeLabel: string;
}) {
  return (
    <details className={`extension-delivery-card${delivery.truncated ? " is-truncated" : ""}${delivery.ambientRuntimeControl === "uncontrolled" ? " is-uncontrolled" : ""}`}>
      <summary>
        <span className="extension-mark" aria-hidden="true">◇</span>
        <span className="extension-delivery-heading">
          <span>
            <strong>Extension catalog prepared</strong>
            <ExtensionBadge>{delivery.phase}</ExtensionBadge>
            <ExtensionBadge tone={delivery.ambientRuntimeControl === "controlled" ? "supported" : "warning"}>
              {delivery.ambientRuntimeControl === "controlled" ? "Ambient controlled" : "Ambient uncontrolled"}
            </ExtensionBadge>
            {delivery.truncated && <ExtensionBadge tone="warning">Budget limited</ExtensionBadge>}
          </span>
          <small>{nodeLabel} · {delivery.provider}/{delivery.model}{delivery.effort ? ` · ${delivery.effort}` : ""}</small>
        </span>
        <span className="extension-delivery-metrics">
          <b>{delivery.selectedIds.length} selected</b>
          <small>{formatExtensionBytes(delivery.metadataBytes)} / {formatExtensionBytes(delivery.budgetBytes)}</small>
        </span>
        <span className="disclosure" aria-hidden="true">⌄</span>
      </summary>
      <div className="extension-delivery-detail">
        <dl>
          <div><dt>Provider</dt><dd>{delivery.provider}</dd></div>
          <div><dt>Model</dt><dd>{delivery.model}</dd></div>
          <div><dt>Envelope</dt><dd>{delivery.providerEnvelopeVersion}</dd></div>
          <div><dt>Recorded</dt><dd>{capturedTime(delivery.ts)}</dd></div>
        </dl>
        <p>{delivery.reason}</p>
        <p className={delivery.ambientRuntimeControl === "controlled" ? "extension-runtime-controlled" : "extension-runtime-warning"}>
          <strong>Ambient runtime:</strong> {delivery.ambientRuntimeReason}
        </p>
        <div className="extension-evidence-row"><span>Catalog digest</span><code>{delivery.catalogDigest}</code></div>
        <div className="extension-evidence-row"><span>Logical payload</span><code>{delivery.logicalPayloadSha256}</code></div>
        <div className="extension-id-groups">
          <div><span>Candidates</span><div>{delivery.candidateIds.length ? delivery.candidateIds.map((id) => <code key={id}>{id}</code>) : <em>None</em>}</div></div>
          <div><span>Selected</span><div>{delivery.selectedIds.length ? delivery.selectedIds.map((id) => <code key={id}>{id}</code>) : <em>None this turn</em>}</div></div>
          <div><span>Omitted whole</span><div>{delivery.omittedIds.length ? delivery.omittedIds.map((id) => <code key={id}>{id}</code>) : <em>None</em>}</div></div>
        </div>
        {delivery.truncated && <p className="extension-runtime-warning">Selected bodies are never cut mid-file. IDs under “Omitted whole” did not fit the recorded delivery budget.</p>}
      </div>
    </details>
  );
}

export function ExtensionInvocationCard({
  event,
  nodeLabel,
}: {
  event: InvocationEvent;
  nodeLabel?: string;
}) {
  const failed = event.phase === "failed";
  return (
    <details className={`extension-invocation-card extension-phase-${event.phase}`}>
      <summary>
        <span className="extension-mark" aria-hidden="true">{event.extensionKind === "skill" ? "@" : "/"}</span>
        <span className="extension-delivery-heading">
          <span>
            <strong>{event.name}</strong>
            <ExtensionBadge>{event.extensionKind}</ExtensionBadge>
            <ExtensionBadge tone={event.activation === "explicit" ? "explicit" : "implicit"}>{event.activation}</ExtensionBadge>
            <ExtensionBadge tone={failed ? "error" : supportClass(event)}>{event.phase}</ExtensionBadge>
          </span>
          <small>{nodeLabel ?? event.nodeId ?? "Task admission"}{event.provider && event.model ? ` · ${event.provider}/${event.model}` : ""}{event.effort ? ` · ${event.effort}` : ""}</small>
        </span>
        <span className="extension-delivery-metrics"><b>{formatExtensionBytes(event.renderedBytes)}</b><small>{event.support.replace("-", " ")}</small></span>
        <span className="disclosure" aria-hidden="true">⌄</span>
      </summary>
      <div className="extension-delivery-detail">
        <dl>
          <div><dt>Activation actor</dt><dd>{event.activation === "explicit" ? "Operator selection" : "SpagheDAG implicit resolver"}</dd></div>
          <div><dt>Status</dt><dd>{event.phase}</dd></div>
          <div><dt>Arguments</dt><dd>{formatExtensionBytes(event.argsBytes)}</dd></div>
          <div><dt>Recorded</dt><dd>{capturedTime(event.ts)}</dd></div>
        </dl>
        <p>{event.reason}</p>
        {event.ambientRuntimeControl === "uncontrolled" && <p className="extension-runtime-warning">The provider runtime reported uncontrolled ambient extensions for this delivery.</p>}
        {event.diagnostic && <p className="extension-runtime-warning"><strong>{event.diagnostic.code}:</strong> {diagnosticMessage(event.diagnostic)}</p>}
        <div className="extension-evidence-row"><span>Extension ID</span><code>{event.extensionId}</code></div>
        <div className="extension-evidence-row"><span>Catalog digest</span><code>{event.catalogDigest}</code></div>
        <div className="extension-evidence-row"><span>Rendered SHA-256</span><code>{event.renderedSha256}</code></div>
        {event.logicalPayloadSha256 && <div className="extension-evidence-row"><span>Logical payload</span><code>{event.logicalPayloadSha256}</code></div>}
        <div className="extension-id-groups two-column">
          <div><span>Text resources</span><div>{event.selectedResourceIds.length ? event.selectedResourceIds.map((id) => <code key={id}>{id}</code>) : <em>None</em>}</div></div>
          <div><span>Manifest only</span><div>{event.manifestOnlyResourceIds.length ? event.manifestOnlyResourceIds.map((id) => <code key={id}>{id}</code>) : <em>None</em>}</div></div>
        </div>
      </div>
    </details>
  );
}

interface ExtensionWorkbenchProps {
  catalog?: ExtensionCatalog;
  loading: boolean;
  error?: string;
  taskId?: string;
  projectId?: string;
  cwd?: string;
  active?: boolean;
  refreshKey?: string | number;
  invocationEvents: InvocationEvent[];
  onRetry: () => void | Promise<void>;
  onRefreshEvents?: () => void | Promise<void>;
  onStage: (entry: ExtensionCatalogEntry) => void;
}

export function ExtensionWorkbench({
  catalog,
  loading,
  error = "",
  taskId,
  projectId,
  cwd,
  active = true,
  refreshKey,
  invocationEvents,
  onRetry,
  onRefreshEvents,
  onStage,
}: ExtensionWorkbenchProps) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | "skill" | "command">("all");
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<ExtensionDetailResponse>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [invocations, setInvocations] = useState<ExtensionInvocationRecord[]>([]);
  const [invocationLoading, setInvocationLoading] = useState(false);
  const [invocationError, setInvocationError] = useState("");
  const detailGeneration = useRef(0);
  const invocationGeneration = useRef(0);

  const view = useMemo(() => catalog ? projectExtensionCatalog(catalog) : undefined, [catalog]);
  const filtered = useMemo(
    () => filterExtensionEntries(view?.entries ?? [], query, kind),
    [kind, query, view?.entries],
  );
  const selected = catalog?.entries.find((entry) => entry.id === selectedId)
    ?? filtered[0]
    ?? catalog?.entries[0];

  useEffect(() => {
    if (!catalog) return;
    if (!selectedId || !catalog.entries.some((entry) => entry.id === selectedId)) {
      setSelectedId(catalog.entries[0]?.id ?? "");
    }
  }, [catalog, selectedId]);

  const loadDetail = useCallback(async (entry: ExtensionCatalogEntry) => {
    if (!catalog || (catalog.frozen ? !taskId : !projectId && !cwd)) return;
    const generation = ++detailGeneration.current;
    setDetailLoading(true);
    setDetailError("");
    try {
      const next = catalog.frozen
        ? await api.getRunExtensionDetail(taskId!, entry.id)
        : await api.getExtensionDetail(entry.id, projectId ? { projectId } : { cwd: cwd! });
      if (generation !== detailGeneration.current) return;
      if (next.entry.id !== entry.id) throw new Error("The detail response did not match the selected extension ID.");
      if (next.frozen !== catalog.frozen) throw new Error("The detail response did not match the catalog's frozen state.");
      setDetail(next);
    } catch (nextError) {
      if (generation !== detailGeneration.current) return;
      setDetailError((nextError as Error).message);
    } finally {
      if (generation === detailGeneration.current) setDetailLoading(false);
    }
  }, [catalog, cwd, projectId, taskId]);

  useEffect(() => {
    detailGeneration.current += 1;
    setDetail(undefined);
    setDetailError("");
    const canLoad = catalog?.frozen ? Boolean(taskId) : Boolean(projectId || cwd);
    if (active && selected && canLoad) void loadDetail(selected);
  }, [active, catalog?.digest, catalog?.frozen, cwd, loadDetail, projectId, selected?.id, taskId]);

  const loadInvocations = useCallback(async () => {
    if (!taskId) return;
    const generation = ++invocationGeneration.current;
    setInvocationLoading(true);
    setInvocationError("");
    try {
      const [next] = await Promise.all([
        api.getRunExtensionInvocations(taskId),
        Promise.resolve(onRefreshEvents?.()),
      ]);
      if (generation !== invocationGeneration.current) return;
      setInvocations([...next.invocations].sort((left, right) => left.createdAt - right.createdAt));
    } catch (nextError) {
      if (generation !== invocationGeneration.current) return;
      setInvocationError((nextError as Error).message);
    } finally {
      if (generation === invocationGeneration.current) setInvocationLoading(false);
    }
  }, [onRefreshEvents, taskId]);

  const refreshAllEvidence = useCallback(async () => {
    await Promise.all([Promise.resolve(onRetry()), loadInvocations()]);
  }, [loadInvocations, onRetry]);

  useEffect(() => {
    invocationGeneration.current += 1;
    setInvocations([]);
    setInvocationError("");
    if (active && taskId) void loadInvocations();
  }, [active, loadInvocations, refreshKey, taskId]);

  const eventsByInvocation = useMemo(() => {
    const result = new Map<string, InvocationEvent[]>();
    for (const event of invocationEvents) {
      const events = result.get(event.invocationId) ?? [];
      events.push(event);
      result.set(event.invocationId, events);
    }
    return result;
  }, [invocationEvents]);

  if (!catalog && loading) {
    return <section className="extension-workbench extension-empty" aria-busy="true"><span className="extension-spinner" /><h2>Reading Skills &amp; Commands</h2><p role="status">Resolving the provider-neutral extension catalog…</p></section>;
  }
  if (!catalog && error) {
    return <section className="extension-workbench extension-empty"><span className="extension-empty-mark error">!</span><h2>Extension catalog unavailable</h2><p role="alert">{error}</p><button className="button button-secondary" onClick={onRetry}>Retry catalog</button></section>;
  }
  if (!catalog) {
    return <section className="extension-workbench extension-empty"><span className="extension-empty-mark">◇</span><h2>Skills &amp; Commands</h2><p>Choose a trusted project to preview its live extension catalog, or select a task to inspect its frozen catalog.</p></section>;
  }
  if (taskId && !catalog.frozen) {
    return (
      <section className="extension-workbench extension-empty">
        <span className="extension-empty-mark">○</span>
        <h2>No frozen extension catalog</h2>
        <p>This legacy task predates durable skill and saved-command capture. SpagheDAG cannot prove which ambient vendor extensions were available, so it does not present an empty catalog as verified.</p>
        {catalog.warnings.map((warning) => <p className="extension-inline-warning" key={`${warning.code}:${warning.message}`}>{warning.code}: {diagnosticMessage(warning)}</p>)}
        <button className="button button-secondary" disabled={loading || invocationLoading} onClick={() => void refreshAllEvidence()}>{loading || invocationLoading ? "Checking…" : "Check again"}</button>
      </section>
    );
  }
  if (!view) return null;

  return (
    <section className="extension-workbench" aria-labelledby="extension-panel-title" aria-busy={loading}>
      <header className="extension-workbench-header">
        <div className="extension-title-row">
          <span className="extension-mark" aria-hidden="true">◇</span>
          <div><h2 id="extension-panel-title">Skills &amp; Commands</h2><p>{catalog.workspaceLabel}</p></div>
          <ExtensionBadge tone={catalog.frozen ? "frozen" : "preview"}>{catalog.frozen ? "Frozen task catalog" : "Live project preview"}</ExtensionBadge>
        </div>
        <div className="extension-summary-grid">
          <div><span>Captured</span><strong>{capturedTime(catalog.capturedAt)}</strong></div>
          <div><span>Catalog</span><strong>{view.skills} skills · {view.commands} commands</strong></div>
          <div><span>Available</span><strong>{view.enabled} enabled · {view.invalid} invalid</strong></div>
        </div>
        <EvidenceDisclosure label="Evidence">
          <div className="extension-evidence-row"><span>Catalog digest</span><code title={catalog.digest}>{catalog.digest}</code></div>
          <div className="extension-evidence-row"><span>Admission bounds</span><span>{catalog.limits.maxEntries} definitions · {catalog.limits.maxFilesPerBundle} files / bundle · {formatExtensionBytes(catalog.limits.maxBundleBytes)} / bundle · {catalog.limits.maxImplicitInvocations} implicit / turn</span></div>
        </EvidenceDisclosure>
        <div className="extension-invariance-note">
          <span aria-hidden="true">◇</span>
          <p>{catalog.frozen
            ? "This exact catalog is reused for continuations. Source edits do not silently change the task; explicit selections are guarded by this digest."
            : `This live preview revalidates entry bytes inside the trusted project when you inspect a definition. Starting a task freezes the exact admitted catalog. Implicit activation is limited to ${catalog.limits.maxImplicitInvocations} extension${catalog.limits.maxImplicitInvocations === 1 ? "" : "s"} per turn. Provider-neutral v1 always keeps vendor-compatibility adapters explicit-only.`}</p>
        </div>
      </header>

      {(catalog.warnings.length > 0 || view.warningCount > 0) && (
        <section className="extension-warning-list" aria-label="Extension diagnostics">
          <h3>Catalog diagnostics</h3>
          {[...catalog.warnings, ...catalog.entries.flatMap((entry) => entry.warnings)].map((warning, index) => (
            <div className={`extension-diagnostic ${warning.severity}`} key={`${index}:${warning.code}:${warning.message}`}>
              <b className="extension-diagnostic-code">{warning.code}</b><span className="extension-diagnostic-message">{diagnosticMessage(warning)}</span>{warning.displayPath && <code className="extension-diagnostic-source">{warning.displayPath}</code>}
            </div>
          ))}
        </section>
      )}

      {catalog.conflicts.length > 0 && (
        <section className="extension-conflicts" aria-labelledby="extension-conflicts-title">
          <div><h3 id="extension-conflicts-title">Duplicate names require an exact choice</h3><p>SpagheDAG never guesses between aliases. Composer selections store a stable extension ID.</p></div>
          {catalog.conflicts.map((conflict) => (
            <details key={conflict.shortName}>
              <summary><code>{conflict.shortName}</code><span>{conflict.extensionIds.length} candidates</span><b>Stable ID required</b></summary>
              <p>{conflict.reason}</p><div>{conflict.extensionIds.map((id) => <code key={id}>{id}</code>)}</div>
            </details>
          ))}
        </section>
      )}

      <div className="extension-catalog-layout">
        <section className="extension-catalog-list" aria-label="Extension catalog">
          <div className="extension-search-row">
            <label><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names, paths, scopes…" aria-label="Search skills and commands" /></label>
            <div className="extension-kind-filter" role="group" aria-label="Extension kind">
              {(["all", "skill", "command"] as const).map((value) => <button key={value} className={kind === value ? "active" : ""} aria-pressed={kind === value} onClick={() => setKind(value)}>{value}</button>)}
            </div>
          </div>
          <div className="extension-result-count">{filtered.length} of {catalog.entries.length} definitions</div>
          <div className="extension-entry-list">
            {filtered.map((entry) => (
              <button key={entry.id} className={`extension-entry-row${selected?.id === entry.id ? " selected" : ""}`} aria-pressed={selected?.id === entry.id} onClick={() => setSelectedId(entry.id)}>
                <span className="extension-entry-icon" aria-hidden="true">{entry.kind === "skill" ? "@" : "/"}</span>
                <span><strong>{entry.name}</strong><small>{entry.description || "No description supplied"}</small><code title={entry.displayPath}>{entry.displayPath}</code></span>
                <span className="extension-entry-state"><ExtensionBadge>{extensionScopeLabel(entry.scope)}</ExtensionBadge><ExtensionBadge tone={supportClass(entry)}>{extensionSupportLabel(entry.support)}</ExtensionBadge>{!entry.enabled && <ExtensionBadge tone="muted">Disabled</ExtensionBadge>}{!entry.valid && <ExtensionBadge tone="error">Invalid</ExtensionBadge>}</span>
              </button>
            ))}
            {!filtered.length && <div className="extension-no-results"><strong>No definitions match</strong><span>Change the search or kind filter.</span></div>}
          </div>
        </section>

        <section className="extension-detail" aria-label="Selected extension details">
          {selected ? (
            <>
              <header className="extension-detail-header">
                <span className="extension-entry-icon" aria-hidden="true">{selected.kind === "skill" ? "@" : "/"}</span>
                <div><span>{selected.kind}</span><h3>{selected.name}</h3></div>
                <button className="button button-primary" disabled={!invocable(selected).allowed} title={invocable(selected).reason} onClick={() => onStage(selected)}>Stage {selected.kind}</button>
              </header>
              <div className="extension-badge-line">
                <ExtensionBadge>{extensionScopeLabel(selected.scope)}</ExtensionBadge>
                <ExtensionBadge tone={selected.trust}>{selected.trust}</ExtensionBadge>
                <ExtensionBadge tone={supportClass(selected)}>{extensionSupportLabel(selected.support)}</ExtensionBadge>
                <ExtensionBadge tone={selected.enabled ? "supported" : "muted"}>{selected.enabled ? "Enabled" : "Disabled"}</ExtensionBadge>
                <ExtensionBadge tone={selected.valid ? "supported" : "error"}>{selected.valid ? "Valid" : "Invalid"}</ExtensionBadge>
                <ExtensionBadge>{extensionInvocationPolicy(selected)}</ExtensionBadge>
              </div>
              {detail?.entry.id === selected.id && !detail.frozen && detail.diagnostics.length > 0 && (
                <section className="extension-detail-diagnostics" aria-label="Live source inspection diagnostics">
                  <strong>Live source inspection</strong>
                  {detail.diagnostics.map((diagnostic, index) => (
                    <div className={`extension-diagnostic ${diagnostic.severity}`} key={`${index}:${diagnostic.code}:${diagnostic.message}`}>
                      <b className="extension-diagnostic-code">{diagnostic.code}</b><span className="extension-diagnostic-message">{diagnosticMessage(diagnostic)}</span>{diagnostic.displayPath && <code className="extension-diagnostic-source">{diagnostic.displayPath}</code>}
                    </div>
                  ))}
                </section>
              )}
              <p className="extension-description">{selected.description || "No description was supplied by this source."}</p>
              {selected.whenToUse && <p className="extension-when"><strong>Activation guidance</strong>{selected.whenToUse}</p>}
              <dl className="extension-definition-grid">
                <div><dt>Source format</dt><dd>{formatSource(selected.sourceFormat)}</dd></div>
                <div><dt>Arguments</dt><dd>{selected.argumentHint || "No hint"} · {selected.argumentDialect}</dd></div>
                <div><dt>Applies to</dt><dd><code>{selected.appliesTo}</code></dd></div>
                <div><dt>Source</dt><dd><code>{selected.displayPath}</code></dd></div>
                <div><dt>Entry</dt><dd>{formatExtensionBytes(selected.entryBytes)}</dd></div>
                <div><dt>Bundle</dt><dd>{formatExtensionBytes(selected.resources.reduce((sum, resource) => sum + resource.bytes, 0))} · {selected.resources.length} file{selected.resources.length === 1 ? "" : "s"}</dd></div>
              </dl>
              <EvidenceDisclosure label="Evidence">
                <div className="extension-evidence-row"><span>Extension ID</span><code title={selected.id}>{selected.id}</code></div>
                <div className="extension-evidence-row"><span>Entry SHA-256</span><code title={selected.entrySha256}>{selected.entrySha256}</code></div>
                <div className="extension-evidence-row"><span>Bundle SHA-256</span><code title={selected.bundleSha256}>{selected.bundleSha256}</code></div>
              </EvidenceDisclosure>

              {selected.resources.some((resource) => resource.kind === "script" || resource.delivery === "blocked") && (
                <div className="extension-safety-note" role="note"><span>!</span><p><strong>Selection never auto-executes scripts or dynamic shell.</strong> Script bytes are withheld from the frozen extension payload. A downstream coding harness may still reach a live project script through its ordinary workspace tools; check the ambient-control evidence and normal permission policy.</p></div>
              )}
              {restrictiveToolMetadata(selected) && (
                <div className="extension-safety-note extension-tool-policy-note" role="note"><span>!</span><p><strong>Restrictive tool metadata is declared, not enforced.</strong> Tool-policy enforcement is unavailable in v1. Treat these fields as audit-only provenance; the task and node permission policies remain authoritative, and this definition never grants or preapproves a capability.</p></div>
              )}

              <section className="extension-entry-content">
                <div className="extension-section-heading"><h4>Entry instructions</h4><span>{detailLoading ? "Verifying…" : detail?.entry.id === selected.id ? detail.frozen ? "Frozen task bytes" : "Live · containment revalidated" : ""}</span></div>
                {detail?.entry.id === selected.id && detail.entryText !== undefined ? (
                  <div className="extension-markdown markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{a: ({ children, ...props }) => <a {...props} target="_blank" rel="noreferrer">{children}</a>, img: ({ alt, src }) => <span className="extension-image-placeholder">Image withheld from workbench{alt ? ` · ${alt}` : ""}{src && <code>{String(src)}</code>}</span>}}>{detail.entryText || "_The entry body is empty._"}</ReactMarkdown></div>
                ) : detailLoading ? <div className="extension-content-state">{catalog.frozen ? "Loading the frozen entry bytes…" : "Containment-checking the current source bytes…"}</div>
                : detailError ? <div className="extension-content-state error"><span>{detailError}</span><button onClick={() => void loadDetail(selected)}>Retry detail</button></div>
                : detail?.entry.id === selected.id ? <div className="extension-content-state"><strong>The server did not expose entry text for this definition.</strong><span>The manifest and hashes remain visible; no client-side expansion or filesystem read was substituted.</span></div>
                : <div className="extension-content-state"><strong>Entry inspection is unavailable without a project context.</strong><span>Choose a trusted project to request a containment-revalidated live view.</span></div>}
              </section>

              <section className="extension-resources">
                <div className="extension-section-heading"><h4>Resource manifest</h4><span>{selected.resources.length} file{selected.resources.length === 1 ? "" : "s"}</span></div>
                {selected.resources.map((resource) => {
                  const content = detail?.entry.id === selected.id ? detail.resources.find((item) => item.manifest.id === resource.id) : undefined;
                  return (
                    <details key={resource.id} className={`extension-resource resource-${resource.delivery}`}>
                      <summary><span>{resource.kind}</span><code title={resource.path}>{resource.path}</code><b>{resource.delivery}</b><small>{formatExtensionBytes(resource.bytes)}</small><i aria-hidden="true">⌄</i></summary>
                      <div><dl><div><dt>Resource ID</dt><dd><code>{resource.id}</code></dd></div><div><dt>SHA-256</dt><dd><code>{resource.sha256}</code></dd></div><div><dt>Media</dt><dd>{resource.mediaType}</dd></div><div><dt>Flags</dt><dd>{[resource.binary ? "binary" : "text", resource.executable ? "executable" : "not executable"].join(" · ")}</dd></div></dl>{(resource.omittedReason || content?.blockedReason) && <p className="extension-resource-warning">{content?.blockedReason ?? resource.omittedReason}</p>}{content?.text !== undefined && <pre>{content.text}</pre>}</div>
                    </details>
                  );
                })}
                {!selected.resources.length && <div className="extension-content-state">No supporting files were captured for this definition.</div>}
              </section>
            </>
          ) : <div className="extension-no-results"><strong>No extension selected</strong></div>}
        </section>
      </div>

      {taskId && (
        <section className="extension-invocation-ledger" aria-labelledby="extension-invocations-title">
          <div className="extension-section-heading"><div><h3 id="extension-invocations-title">Invocation ledger</h3><p>Durable expansion evidence enriched with chronological provider events from the task log.</p></div><button disabled={invocationLoading} onClick={() => void loadInvocations()}>{invocationLoading ? "Checking…" : "Refresh"}</button></div>
          {invocationError && <p className="extension-inline-error" role="alert">Invocation or provider-event evidence refresh failed: {invocationError}</p>}
          {invocations.map((invocation) => {
            const events = eventsByInvocation.get(invocation.invocationId) ?? [];
            const event = events.at(-1);
            const providerEvents = events.filter((item) => item.provider && item.model);
            return (
              <details className={`extension-ledger-row extension-${supportClass(invocation)}`} key={invocation.invocationId}>
                <summary><span>{invocation.kind === "skill" ? "@" : "/"}</span><div><strong>{invocation.name}</strong><small>{invocationProviderEventSummary(events)}</small></div><ExtensionBadge tone={invocation.activation}>{invocation.activation}</ExtensionBadge><ExtensionBadge tone={event?.phase === "failed" ? "error" : supportClass(invocation)}>{event?.phase ?? "recorded"}</ExtensionBadge><time>{capturedTime(invocation.createdAt)}</time><i aria-hidden="true">⌄</i></summary>
                <div><p>{event?.reason ?? invocation.reason}</p><dl><div><dt>Actor</dt><dd>{invocation.activation === "explicit" ? "Operator selection" : "SpagheDAG implicit resolver"}</dd></div><div><dt>Latest node</dt><dd>{event?.nodeId ?? "Not supplied"}</dd></div><div><dt>Arguments</dt><dd>{formatExtensionBytes(invocation.argsBytes)}</dd></div><div><dt>Rendered</dt><dd>{formatExtensionBytes(invocation.renderedBytes)}</dd></div></dl>{providerEvents.length > 0 && <div className="extension-id-groups"><div><span>Chronological provider events</span><div>{providerEvents.map((providerEvent, index) => <code key={`${providerEvent.ts}:${providerEvent.nodeId ?? "task"}:${providerEvent.provider}:${providerEvent.model}:${providerEvent.phase}:${index}`}>{capturedTime(providerEvent.ts)} · {providerEvent.nodeId ?? "task"} · {providerEvent.provider}/{providerEvent.model}{providerEvent.effort ? ` · ${providerEvent.effort}` : ""} · {providerEvent.phase}</code>)}</div></div></div>}<code>{invocation.invocationId}</code>{invocation.diagnostics.map((diagnostic) => <p className="extension-resource-warning" key={`${diagnostic.code}:${diagnostic.message}`}>{diagnostic.code}: {diagnosticMessage(diagnostic)}</p>)}</div>
              </details>
            );
          })}
          {!invocationLoading && !invocations.length && !invocationError && <div className="extension-content-state">No extension invocation is recorded for this task yet.</div>}
        </section>
      )}

      <footer className="extension-limits"><span>Admission bounds</span><code>{catalog.limits.maxEntries} definitions</code><code>{catalog.limits.maxFilesPerBundle} files / bundle</code><code>{formatExtensionBytes(catalog.limits.maxBundleBytes)} / bundle</code><code>{formatExtensionBytes(catalog.limits.maxCatalogBytes)} catalog</code><code>{catalog.limits.maxImplicitInvocations} implicit / turn</code><button disabled={loading || invocationLoading} onClick={() => void refreshAllEvidence()}>{loading || invocationLoading ? "Checking…" : catalog.frozen ? "Recheck evidence" : "Refresh preview"}</button></footer>
      {error && <p className="extension-inline-error" role="alert">Latest catalog refresh failed; the prior catalog remains visible: {error}</p>}
    </section>
  );
}
