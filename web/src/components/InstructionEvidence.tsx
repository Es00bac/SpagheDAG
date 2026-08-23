import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import * as api from "../api";
import {
  formatInstructionBytes,
  instructionScopeLabel,
  instructionTargetLabel,
  projectInstructionSnapshot,
} from "../instructions";
import { EvidenceDisclosure } from "./ComposerChrome";
import type { RunInstructionResolution, WsEvent } from "../types";

type InstructionDelivery = Extract<WsEvent, { type: "instruction-delivery" }>;

function capturedTime(value: number): string {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function InstructionDeliveryCard({
  delivery,
  nodeLabel,
}: {
  delivery: InstructionDelivery;
  nodeLabel: string;
}) {
  return (
    <details className={`instruction-delivery-card${delivery.truncated ? " is-truncated" : ""}`}>
      <summary>
        <span className="instruction-mark" aria-hidden="true">§</span>
        <span className="instruction-delivery-heading">
          <span>
            <strong>Instructions prepared</strong>
            <b className="instruction-badge">Frozen snapshot</b>
            {delivery.truncated && <b className="instruction-badge instruction-badge-warning">Truncated</b>}
          </span>
          <small>
            {nodeLabel} · {delivery.provider}/{delivery.model}
          </small>
        </span>
        <span className="instruction-delivery-metrics">
          <b>{delivery.sourceCount} source{delivery.sourceCount === 1 ? "" : "s"}</b>
          <small>{formatInstructionBytes(delivery.totalBytes)}</small>
        </span>
        <span className="disclosure" aria-hidden="true">⌄</span>
      </summary>
      <div className="instruction-delivery-detail">
        <dl>
          <div><dt>Provider</dt><dd>{delivery.provider}</dd></div>
          <div><dt>Model</dt><dd>{delivery.model}</dd></div>
          <div><dt>Phase</dt><dd>{delivery.phase}</dd></div>
          <div><dt>Recorded</dt><dd>{capturedTime(delivery.ts)}</dd></div>
        </dl>
        <p>{delivery.reason}</p>
        <div className="instruction-evidence-row">
          <span>Snapshot digest</span>
          <code>{delivery.digest}</code>
        </div>
        <div className="instruction-evidence-row">
          <span>Delivered source IDs</span>
          {delivery.instructionIds.length ? (
            <div className="instruction-id-list">
              {delivery.instructionIds.map((id) => <code key={id}>{id}</code>)}
            </div>
          ) : (
            <em>None — the frozen snapshot was empty for this provider.</em>
          )}
        </div>
      </div>
    </details>
  );
}

export function InstructionWorkbench({
  taskId,
  refreshKey,
}: {
  taskId?: string;
  refreshKey?: string | number;
}) {
  const [resolution, setResolution] = useState<RunInstructionResolution>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestGeneration = useRef(0);

  const load = useCallback(async () => {
    if (!taskId) return;
    const generation = ++requestGeneration.current;
    setLoading(true);
    setError("");
    try {
      const next = await api.getRunInstructions(taskId);
      if (generation !== requestGeneration.current) return;
      setResolution(next);
    } catch (nextError) {
      if (generation !== requestGeneration.current) return;
      setError((nextError as Error).message);
    } finally {
      if (generation === requestGeneration.current) setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    requestGeneration.current += 1;
    setResolution(undefined);
    setError("");
    if (!taskId) {
      setLoading(false);
      return;
    }
    void load();
  }, [load, refreshKey, taskId]);

  const view = useMemo(
    () => resolution?.frozen ? projectInstructionSnapshot(resolution) : undefined,
    [resolution],
  );

  if (!taskId) {
    return (
      <section className="instruction-workbench instruction-empty" aria-labelledby="instruction-panel-title">
        <span className="instruction-empty-mark" aria-hidden="true">§</span>
        <h2 id="instruction-panel-title">Task instructions</h2>
        <p>Start or select a task to inspect the exact instruction snapshot used by its models.</p>
      </section>
    );
  }

  if (loading && !resolution) {
    return (
      <section className="instruction-workbench instruction-loading" aria-labelledby="instruction-panel-title" aria-busy="true">
        <span className="instruction-spinner" aria-hidden="true" />
        <h2 id="instruction-panel-title">Reading frozen instructions</h2>
        <p role="status" aria-live="polite">Verifying the durable snapshot for this task…</p>
      </section>
    );
  }

  if (error && !resolution) {
    return (
      <section className="instruction-workbench instruction-empty" aria-labelledby="instruction-panel-title">
        <span className="instruction-empty-mark instruction-error-mark" aria-hidden="true">!</span>
        <h2 id="instruction-panel-title">Instruction evidence unavailable</h2>
        <p role="alert">{error}</p>
        <button className="button button-secondary" onClick={() => void load()}>Retry verification</button>
      </section>
    );
  }

  if (resolution && !resolution.frozen) {
    return (
      <section className="instruction-workbench instruction-empty" aria-labelledby="instruction-panel-title">
        <span className="instruction-empty-mark" aria-hidden="true">○</span>
        <h2 id="instruction-panel-title">No frozen instruction snapshot</h2>
        <p>Legacy task — instruction capture predates this task, so delivery cannot be proven.</p>
        <button className="button button-secondary" disabled={loading} onClick={() => void load()}>
          {loading ? "Checking…" : "Check again"}
        </button>
      </section>
    );
  }

  if (!resolution?.frozen || !view) return null;

  return (
    <section className="instruction-workbench" aria-labelledby="instruction-panel-title" aria-busy={loading}>
      <header className="instruction-workbench-header">
        <div className="instruction-title-row">
          <span className="instruction-mark" aria-hidden="true">§</span>
          <div>
            <h2 id="instruction-panel-title">Frozen instructions</h2>
            <p>Captured once at task start and reused for every continuation.</p>
          </div>
          <b className="instruction-badge">Verified snapshot</b>
        </div>
        <div className="instruction-summary-grid">
          <div><span>Captured</span><strong>{capturedTime(resolution.capturedAt)}</strong></div>
          <div><span>Sources</span><strong>{view.sources.length}</strong></div>
          <div><span>Captured text</span><strong>{formatInstructionBytes(view.totalBytes)}</strong></div>
        </div>
        <EvidenceDisclosure label="Evidence">
          <div className="instruction-evidence-row"><span>Snapshot digest</span><code title={resolution.digest}>{resolution.digest}</code></div>
          <div className="instruction-evidence-row"><span>Capture bounds</span><span>{resolution.limits.maxFiles} files · {formatInstructionBytes(resolution.limits.maxFileBytes)} / file · {formatInstructionBytes(resolution.limits.maxTotalBytes)} total</span></div>
        </EvidenceDisclosure>
        <div className="instruction-invariance-note">
          <span aria-hidden="true">◇</span>
          <p>
            Continuations keep this exact snapshot; edits on disk do not silently change the task. Subtree
            instructions apply only while work is inside their listed directory, with deeper scopes taking
            precedence later in the ordered stack.
          </p>
        </div>
      </header>

      {view.warnings.length > 0 && (
        <section className="instruction-warning-list" aria-labelledby="instruction-warning-title">
          <h3 id="instruction-warning-title">Capture warnings</h3>
          <ul>{view.warnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}</ul>
        </section>
      )}

      {!view.hasSources ? (
        <div className="instruction-empty-snapshot">
          <span aria-hidden="true">✓</span>
          <div>
            <strong>Frozen empty snapshot</strong>
            <p>No supported instruction files were found at task start. That empty result is durable and explicit.</p>
          </div>
        </div>
      ) : (
        <section className="instruction-source-section" aria-labelledby="instruction-source-title">
          <div className="instruction-section-heading">
            <div><h3 id="instruction-source-title">Precedence stack</h3><p>Broadest and earliest → deepest and latest</p></div>
            {view.truncatedSources > 0 && <b className="instruction-badge instruction-badge-warning">{view.truncatedSources} truncated</b>}
          </div>
          <ol className="instruction-source-list">
            {view.sources.map((source, index) => (
              <li key={source.id}>
                <details className={`instruction-source-card${source.truncated ? " is-truncated" : ""}`}>
                  <summary>
                    <span className="instruction-order" aria-label={`Precedence ${source.precedence}`}>{String(index + 1).padStart(2, "0")}</span>
                    <span className="instruction-source-heading">
                      <span>
                        <strong>{source.name}</strong>
                        <b className="instruction-badge">{instructionScopeLabel(source.scope)}</b>
                        <b className="instruction-badge instruction-target-badge">{instructionTargetLabel(source.target)}</b>
                        {source.truncated && <b className="instruction-badge instruction-badge-warning">Truncated</b>}
                      </span>
                      <code title={source.displayPath}>{source.displayPath}</code>
                    </span>
                    <span className="instruction-source-meta">
                      <small>applies to <code>{source.appliesTo}</code></small>
                      <small>{formatInstructionBytes(source.bytes)} · precedence {source.precedence}</small>
                    </span>
                    <span className="disclosure" aria-hidden="true">⌄</span>
                  </summary>
                  <div className="instruction-source-detail">
                    <dl>
                      <div><dt>Source ID</dt><dd><code>{source.id}</code></dd></div>
                      <div><dt>SHA-256</dt><dd><code>{source.sha256}</code></dd></div>
                      <div><dt>Captured</dt><dd>{capturedTime(source.capturedAt)}</dd></div>
                      <div><dt>Applicability</dt><dd><code>{source.appliesTo}</code></dd></div>
                    </dl>
                    {source.truncated && (
                      <p className="instruction-source-warning" role="note">
                        This source exceeded the configured capture bound. Only the durable text below was delivered.
                      </p>
                    )}
                    <div className="instruction-content markdown">
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          a: ({ children, ...props }) => <a {...props} target="_blank" rel="noreferrer">{children}</a>,
                          img: ({ alt, src }) => (
                            <span className="instruction-image-placeholder">
                              Embedded image not loaded{alt ? ` · ${alt}` : ""}
                              {src && <code>{String(src)}</code>}
                            </span>
                          ),
                        }}
                      >
                        {source.content || "_This instruction file was empty._"}
                      </ReactMarkdown>
                    </div>
                  </div>
                </details>
              </li>
            ))}
          </ol>
        </section>
      )}

      <footer className="instruction-limits">
        <span>Capture bounds</span>
        <code>{resolution.limits.maxFiles} files</code>
        <code>{formatInstructionBytes(resolution.limits.maxFileBytes)} / file</code>
        <code>{formatInstructionBytes(resolution.limits.maxTotalBytes)} total</code>
        <button className="instruction-refresh" disabled={loading} onClick={() => void load()} aria-label="Recheck durable instruction evidence">
          {loading ? "Checking…" : "Recheck evidence"}
        </button>
      </footer>
      {error && <p className="instruction-inline-error" role="alert">Latest recheck failed: {error}</p>}
    </section>
  );
}
