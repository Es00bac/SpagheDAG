import { readableReferenceSize, referenceKindLabel } from "../references";
import type { NodeView } from "../runView";
import type { ResolvedTaskReference, TaskReferenceInput, WsEvent } from "../types";

export type ReferenceDeliveryView = Pick<
  Extract<WsEvent, { type: "reference-delivery" }>,
  "nodeId" | "referenceId" | "referenceType" | "label" | "provider" | "model" | "mode" | "reason" | "truncated"
>;

function provenanceLabel(reference: ResolvedTaskReference): string {
  const source = reference.provenance;
  switch (source.type) {
    case "project_file":
    case "project_folder":
      return source.path;
    case "upload":
      return source.name;
    case "git_diff":
      return `${source.mode} Git diff`;
    case "task_event":
      return source.requestedEventSeq ? `Task event ${source.requestedEventSeq}` : `Task events ${source.fromSeq}–${source.toSeq}`;
  }
}

function evidenceLabel(reference: ResolvedTaskReference | undefined, fallbackType: TaskReferenceInput["type"]): string {
  return reference ? (reference.label ?? provenanceLabel(reference)) : fallbackType.replace(/_/g, " ");
}

function snapshotSummary(reference: ResolvedTaskReference): string {
  const snapshot = reference.snapshot;
  const parts = [
    snapshot.storage === "manifest" ? "bounded manifest" : snapshot.storage.replace(/_/g, " "),
    readableReferenceSize(snapshot.size),
    snapshot.itemCount !== undefined ? `${snapshot.itemCount} item${snapshot.itemCount === 1 ? "" : "s"}` : "",
    snapshot.includedTextBytes !== undefined ? `${readableReferenceSize(snapshot.includedTextBytes)} text` : "",
    snapshot.truncated ? "truncated to safety limit" : "complete snapshot",
  ];
  return parts.filter(Boolean).join(" · ");
}

function deliveryMode(mode: ReferenceDeliveryView["mode"]): string {
  switch (mode) {
    case "native_image": return "native image";
    case "native_audio": return "native audio";
    case "embedded_context": return "embedded context";
    case "resource_link": return "resource link";
    case "text_fallback": return "text fallback";
    case "metadata_only": return "metadata only";
  }
}

export function ReferenceDeliveryCard({
  delivery,
  reference,
  node,
}: {
  delivery: ReferenceDeliveryView;
  reference?: ResolvedTaskReference;
  node?: NodeView;
}) {
  const providerModel = [delivery.provider ?? node?.provider, delivery.model ?? node?.model].filter(Boolean).join("/");
  const truncated = delivery.truncated || reference?.snapshot.truncated;
  return (
    <details className={`reference-delivery-card evidence-line reference-${delivery.referenceType}`}>
      <summary>
        <span className="reference-delivery-mark" aria-hidden="true">↗</span>
        <strong>{delivery.label ?? evidenceLabel(reference, delivery.referenceType)}</strong>
        <small>{deliveryMode(delivery.mode)}{truncated ? " · truncated" : ""}</small>
        <b>{node?.label ?? delivery.nodeId}</b>
      </summary>
      <div className="evidence-line-body">
        <p>
          Prepared for {node?.label ?? delivery.nodeId}
          {providerModel ? ` · ${providerModel}` : ""}
          {truncated ? " · bounded/truncated" : ""}
        </p>
        <small>{delivery.reason}</small>
      </div>
    </details>
  );
}

export function ReferenceEvidence({
  requested,
  resolved,
  deliveries,
  nodes,
  compact = false,
  error,
}: {
  requested: TaskReferenceInput[];
  resolved: ResolvedTaskReference[];
  deliveries: ReferenceDeliveryView[];
  nodes: NodeView[];
  compact?: boolean;
  error?: string;
}) {
  if (!requested.length && !resolved.length && !deliveries.length && !error) return null;
  const resolvedById = new Map(resolved.map((item) => [item.id, item]));
  const deliveryByReference = new Map<string, ReferenceDeliveryView[]>();
  for (const event of deliveries) {
    const list = deliveryByReference.get(event.referenceId) ?? [];
    list.push(event);
    deliveryByReference.set(event.referenceId, list);
  }
  const requestedById = new Map(requested.map((item) => [item.id, item]));
  const orderedIds = [...new Set([...requested.map((item) => item.id), ...resolved.map((item) => item.id), ...deliveries.map((item) => item.referenceId)])];

  return (
    <section className={`reference-evidence${compact ? " compact" : ""}`} aria-label="Task context delivery">
      <header>
        <div><strong>Context ledger</strong><span>Requested → frozen snapshot → per-model delivery plan</span></div>
        <b>{resolved.length}/{Math.max(requested.length, resolved.length)} frozen</b>
      </header>
      {error && <div className="reference-evidence-error">Reference evidence unavailable: {error}</div>}
      <div className="reference-evidence-list">
        {orderedIds.map((id) => {
          const reference = resolvedById.get(id);
          const input = requestedById.get(id);
          const kind = reference?.type ?? input?.type ?? deliveries.find((event) => event.referenceId === id)?.referenceType;
          if (!kind) return null;
          const label = reference?.label ?? input?.label ?? (reference ? provenanceLabel(reference) : kind.replace(/_/g, " "));
          const itemDeliveries = deliveryByReference.get(id) ?? [];
          return (
            <details className={`reference-evidence-item reference-${kind}`} key={id} open={!compact && orderedIds.length <= 4}>
              <summary>
                <span className="reference-evidence-kind">{referenceKindLabel(kind)}</span>
                <span><strong>{label}</strong><small>{reference ? snapshotSummary(reference) : "Requested · awaiting frozen server snapshot"}</small></span>
                <b className={reference ? "resolved" : "requested"}>{reference ? "Frozen" : "Requested"}</b>
                <span className="disclosure">⌄</span>
              </summary>
              <div className="reference-evidence-detail">
                {reference && (
                  <dl>
                    <div><dt>Snapshot</dt><dd><code title={reference.snapshot.sha256}>{reference.snapshot.sha256.slice(0, 12)}</code></dd></div>
                    <div><dt>Captured</dt><dd>{new Date(reference.snapshot.capturedAt).toLocaleString()}</dd></div>
                    <div><dt>Text fallback</dt><dd>{reference.deliveryPolicy.textFallback.replace(/_/g, " ")}</dd></div>
                    <div><dt>Native path</dt><dd>{reference.deliveryPolicy.acpEligible.replace(/_/g, " ")}</dd></div>
                  </dl>
                )}
                {itemDeliveries.length ? itemDeliveries.map((delivery, index) => (
                  <ReferenceDeliveryCard
                    key={`${delivery.nodeId}:${delivery.mode}:${index}`}
                    delivery={delivery}
                    reference={reference}
                    node={nodes.find((node) => node.id === delivery.nodeId)}
                  />
                )) : <p className="reference-delivery-pending">No model delivery has been prepared yet.</p>}
              </div>
            </details>
          );
        })}
      </div>
      {!compact && <footer>Delivery rows prove how SpagheDAG prepared context for each node; the node outcome records whether that model turn completed.</footer>}
    </section>
  );
}
