import { useEffect, useState } from "react";
import { shortIdentity } from "../sessionLifecycle";
import { EvidenceDisclosure } from "./ComposerChrome";
import type { TaskContextRevisionDetail, TaskContextView, TaskLineageView } from "../types";

interface ContextPanelProps {
  taskId: string;
  context?: TaskContextView;
  detail?: TaskContextRevisionDetail;
  lineage?: TaskLineageView;
  loading: boolean;
  error?: string;
  busyAction?: string;
  commandLocked?: boolean;
  onRefresh: () => void;
  onSelectRevision: (revisionId: string) => void;
  onCompact: (input: { summary: string; reason?: string; summarySourceEventSeq?: number }) => Promise<boolean>;
  onConversationCheckpoint: () => void;
  onOpenFileCheckpoints: () => void;
}

function number(value: number): string {
  return new Intl.NumberFormat().format(value);
}

function revisionLabel(kind: TaskContextRevisionDetail["kind"]): string {
  if (kind === "manual_compaction") return "Manual compaction";
  if (kind === "fork") return "Fork origin";
  return "Initial context";
}

function DigestRow({ label, value }: { label: string; value?: string }) {
  return <div className="context-digest-row"><span>{label}</span>{value ? <code title={value}>{value}</code> : <em>none retained</em>}</div>;
}

export function ContextPanel({
  taskId,
  context,
  detail,
  lineage,
  loading,
  error,
  busyAction,
  commandLocked,
  onRefresh,
  onSelectRevision,
  onCompact,
  onConversationCheckpoint,
  onOpenFileCheckpoints,
}: ContextPanelProps) {
  const [summary, setSummary] = useState("");
  const [reason, setReason] = useState("");
  const [sourceEventSeq, setSourceEventSeq] = useState("");
  const [selectedRevisionId, setSelectedRevisionId] = useState<string>();
  useEffect(() => {
    setSummary("");
    setReason("");
    setSourceEventSeq("");
    setSelectedRevisionId(undefined);
  }, [taskId]);
  useEffect(() => {
    if (!context) return;
    const requested = selectedRevisionId ?? context.activeContextRevisionId;
    if (detail?.contextRevisionId !== requested) onSelectRevision(requested);
  }, [context, detail?.contextRevisionId, onSelectRevision, selectedRevisionId]);

  if (!context) {
    return (
      <section className="context-workbench lifecycle-loading" aria-live="polite" aria-busy={loading}>
        <div><strong>{loading ? "Loading context ledger…" : "Context ledger unavailable"}</strong><p>{error || "Active context identity could not be verified."}</p></div>
        {!loading && <button className="button button-ghost" onClick={onRefresh}>Retry</button>}
      </section>
    );
  }

  const canCompact = context.capabilities.manualCompaction
    && context.eligibility.canCompact
    && !busyAction
    && !commandLocked;
  const sourceSequence = Number(sourceEventSeq);
  const activeRevision = context.revisions.find((revision) => revision.active);
  return (
    <section className="context-workbench" aria-label="Task context revisions">
      <header className="context-workbench-header">
        <div>
          <span className="lifecycle-eyebrow">Context ledger</span>
          <h2>{context.revisions.length} revision{context.revisions.length === 1 ? "" : "s"} · active {activeRevision ? `#${activeRevision.ordinal} ${revisionLabel(activeRevision.kind).toLowerCase()}` : "revision"}</h2>
          <p>{context.eligibility.canCompact ? "Compaction available at a quiescent boundary." : "Compaction not eligible right now."} The task transcript remains complete.</p>
          <EvidenceDisclosure label="Evidence">
            <div className="context-digest-row"><span>Active revision</span><code title={context.activeContextRevisionId}>{shortIdentity(context.activeContextRevisionId, 12)}</code></div>
          </EvidenceDisclosure>
        </div>
        <button className="button button-ghost" disabled={loading} onClick={onRefresh}>{loading ? "Refreshing…" : "Refresh"}</button>
      </header>

      <div className="context-truth-grid">
        <article><span>Provider reduction</span><strong>{context.capabilities.providerContextReduction === "fresh_session_replay" ? "Fresh-session replay" : "Unsupported"}</strong><small>Old native sessions are not resumed after compaction.</small></article>
        <article><span>Transcript</span><strong>{context.capabilities.deletesTranscript ? "Deletion allowed" : "Always retained"}</strong><small>Compaction creates a new projection; it never edits history.</small></article>
        <article><span>Automatic compaction</span><strong>{context.capabilities.automaticCompaction ? "Enabled" : "Not supported"}</strong><small>Every V1-1 compaction is an explicit operator command.</small></article>
        <article><span>Combined rewind</span><strong>{context.capabilities.combinedRewind ? "Available" : "Unsupported"}</strong><small>Conversation and file restoration are intentionally separate.</small></article>
      </div>

      {error && <div className="lifecycle-inline-error" role="alert">{error}</div>}
      {commandLocked && <div className="lifecycle-command-lock" role="alert">The compaction receipt is uncertain. This exact request is locked to its original command ID and cannot be re-sent.</div>}

      <section className={`context-eligibility ${context.eligibility.canCompact ? "eligible" : "blocked"}`} role={context.eligibility.canCompact ? "status" : "alert"}>
        <span aria-hidden="true">{context.eligibility.canCompact ? "✓" : "!"}</span>
        <div><strong>{context.eligibility.canCompact ? "Quiescent boundary verified" : "Compaction is not eligible"}</strong><p>{context.eligibility.canCompact ? `Exact event head ${context.eligibility.headSeq}; queue mode ${context.eligibility.requiredQueueMode}.` : (context.eligibility.reason ?? "The server did not provide a block reason.").replace(/_/g, " ")}</p></div>
      </section>

      <div className="context-layout">
        <aside className="context-revision-list" aria-label="Context revision history">
          <header><strong>Revisions</strong><span>{context.revisions.length} / 50</span></header>
          {context.revisions.map((revision) => (
            <button
              key={revision.contextRevisionId}
              className={`${revision.active ? "active " : ""}${selectedRevisionId === revision.contextRevisionId ? "selected" : ""}`}
              aria-pressed={(selectedRevisionId ?? context.activeContextRevisionId) === revision.contextRevisionId}
              onClick={() => { setSelectedRevisionId(revision.contextRevisionId); onSelectRevision(revision.contextRevisionId); }}
            >
              <span className={`revision-kind kind-${revision.kind}`}>{revision.ordinal}</span>
              <div><strong>{revisionLabel(revision.kind)}</strong><small>{revision.source.fromSeq > revision.source.toSeq ? "empty native base" : `events ${revision.source.fromSeq}–${revision.source.toSeq}`} · {number(revision.source.eventCount)} retained</small></div>
              {revision.active && <b>Active</b>}
            </button>
          ))}
        </aside>

        <div className="context-revision-detail">
          {!detail && <div className="tool-loading">Loading immutable revision artifact…</div>}
          {detail && (
            <>
              <header>
                <div><span>{revisionLabel(detail.kind)}</span><h3>Revision {detail.ordinal}</h3></div>
                <span className={`dispatch-mode mode-${detail.dispatchMode}`}>{detail.dispatchMode.replace("_", " ")}</span>
              </header>
              <div className="context-token-comparison">
                <div><span>Before</span><strong>{number(detail.estimate.beforeTokens)}</strong><small>estimated tokens</small></div>
                <span aria-hidden="true">→</span>
                <div><span>After</span><strong>{number(detail.estimate.afterTokens)}</strong><small>estimated tokens</small></div>
                <b>{detail.estimate.beforeTokens > 0 ? `${Math.max(0, Math.round((1 - detail.estimate.afterTokens / detail.estimate.beforeTokens) * 100))}% smaller` : "initial"}</b>
              </div>
              <EvidenceDisclosure label="Revision evidence">
                <div className="context-revision-evidence">
                  <div className="context-digest-row"><span>Revision ID</span><code title={detail.contextRevisionId}>{detail.contextRevisionId}</code></div>
                  <section className="context-source-card">
                    <header><strong>Canonical source inventory</strong><span>{detail.source.eventCount} events</span></header>
                    <dl><dt>Cutoff</dt><dd>{detail.source.fromSeq > detail.source.toSeq ? "Empty native base; no transcript events projected" : `event ${detail.source.fromSeq} through ${detail.source.toSeq}`}</dd><dt>Source hash</dt><dd><code title={detail.source.sha256}>{detail.source.sha256}</code></dd><dt>Method</dt><dd>{detail.estimate.method.replace(/_/g, " ")}</dd></dl>
                  </section>
                  <section className="context-summary-card">
                    <header><strong>Summary artifact</strong><span>{number(detail.summary.bytes)} bytes · {detail.summary.origin}</span></header>
                    <p>{detail.summary.text || "This initial revision does not require a summary."}</p>
                    <dl><dt>Hash</dt><dd><code title={detail.summary.sha256}>{detail.summary.sha256}</code></dd>{detail.summary.provider && <><dt>Generated by</dt><dd>{[detail.summary.provider, detail.summary.model, detail.summary.effort].filter(Boolean).join(" · ")}</dd></>}{detail.summary.eventSeq && <><dt>Source event</dt><dd>{detail.summary.eventSeq}</dd></>}</dl>
                  </section>
                  <section className="context-retained-card">
                    <header><strong>Retained frozen sources</strong><span>Exact digests</span></header>
                    <DigestRow label="Instructions" value={detail.retained.instructionDigest} />
                    <DigestRow label="Extensions" value={detail.retained.extensionDigest} />
                    <DigestRow label="References" value={detail.retained.referenceDigest} />
                    <DigestRow label="Goal" value={detail.retained.goalDigest} />
                  </section>
                  <div className="context-verification-note"><span>✓</span><div><strong>Hashes structurally verified</strong><p>Source and summary hashes passed at {new Date(detail.verification.verifiedAt).toLocaleString()}. Semantic accuracy remains <b>{detail.verification.semanticStatus}</b>.</p></div></div>
                </div>
              </EvidenceDisclosure>
            </>
          )}
        </div>
      </div>

      <details className="context-compact-drawer">
        <summary><div><strong>Compact context</strong><small>Create a manual fresh-replay revision at the exact quiescent head.</small></div><span>{context.eligibility.canCompact ? "Ready" : "Blocked"}</span></summary>
        <form onSubmit={async (event) => {
          event.preventDefault();
          const applied = await onCompact({
            summary: summary.trim(),
            ...(reason.trim() ? { reason: reason.trim() } : {}),
            ...(Number.isSafeInteger(sourceSequence) && sourceSequence > 0 ? { summarySourceEventSeq: sourceSequence } : {}),
          });
          if (!applied) return;
          setSummary("");
          setReason("");
          setSourceEventSeq("");
        }}>
          <div className="context-compaction-warning"><strong>This is a context projection, not deletion.</strong><span>The host starts a fresh provider session with this summary and applicable goal context. Instructions and extensions follow normal delivery; the reference digest is audit evidence, not automatic replay of reference bytes. Semantic accuracy is not automatically verified.</span></div>
          <label><span>Manual context summary</span><textarea value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="Preserve decisions, constraints, unresolved work, exact evidence, and operator intent…" /></label>
          <div>
            <label><span>Reason</span><input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Why compact now? (optional)" /></label>
            <label><span>Summary source event</span><input inputMode="numeric" value={sourceEventSeq} onChange={(event) => setSourceEventSeq(event.target.value)} placeholder="Optional exact event" /></label>
          </div>
          <footer><span title={`base ${context.activeContextRevisionId} · head ${context.eligibility.headSeq}`}>base {activeRevision ? `#${activeRevision.ordinal}` : "active"} · head event {context.eligibility.headSeq}</span><button className="button button-primary" disabled={!canCompact || !summary.trim()}>{busyAction === "context.compact" ? "Compacting…" : "Create compacted revision"}</button></footer>
        </form>
      </details>

      <section className="restore-separation-grid" aria-label="Checkpoint and restore distinctions">
        <header><strong>Checkpoint and restore scopes</strong><span>No operation silently crosses these boundaries.</span></header>
        <button onClick={onConversationCheckpoint}><span>Conversation</span><strong>Fork isolated task</strong><small>New task from the latest completed turn; parent and files remain untouched.</small></button>
        <button onClick={onOpenFileCheckpoints}><span>Files</span><strong>Files-only checkpoints</strong><small>Review or restore Git index/worktree layers without changing conversation history.</small></button>
        <button disabled title="Combined conversation and file rewind is intentionally unsupported"><span>Both</span><strong>Unavailable</strong><small>No crash-safe combined rewind contract exists yet.</small></button>
      </section>

      {lineage?.parent && <section className="context-origin-note"><strong>Forked context origin</strong><span>Parent {shortIdentity(lineage.parent.parentTaskId)} · turn {shortIdentity(lineage.parent.baseTurnId)} · event {lineage.parent.baseEventSeq}</span></section>}
    </section>
  );
}
