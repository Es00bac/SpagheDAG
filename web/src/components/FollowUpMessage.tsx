import type { TimelineItem } from "../runView";

/**
 * An operator follow-up renders as the operator's own message — a user-role
 * bubble with their exact text — not as a system notice. Queue state is a
 * small label on the author line until the turn is admitted; the host's
 * admission-bound preamble (goal binding, replay context) stays available
 * one disclosure down instead of being dumped inline.
 */
export function FollowUpMessage({
  item,
  prompt,
  nodeLabel,
}: {
  item: Extract<TimelineItem, { kind: "follow-up" }>;
  /** Frozen prompt text from durable queue evidence, for not-yet-dispatched items. */
  prompt?: string;
  nodeLabel?: string;
}) {
  const text = item.text ?? prompt;
  const stateLabel = item.state === "queued"
    ? "Queued"
    : item.state === "admitted"
      ? "Admitted · starting"
      : item.state === "cancelled"
        ? "Cancelled"
        : nodeLabel
          ? `Sent to ${nodeLabel}`
          : "Sent";
  return (
    <article className={`user-message follow-up follow-up-${item.state}`}>
      <div className="message-author">
        You{item.ordinal ? ` · follow-up #${item.ordinal}` : ""} · {stateLabel}
      </div>
      {text
        ? <div className="message-text">{text}</div>
        : <div className="message-text follow-up-text-pending">Text is frozen in the durable queue evidence.</div>}
      {item.hostContext && (
        <details className="follow-up-host-context">
          <summary>Host context bound at admission</summary>
          <pre>{item.hostContext}</pre>
        </details>
      )}
    </article>
  );
}
