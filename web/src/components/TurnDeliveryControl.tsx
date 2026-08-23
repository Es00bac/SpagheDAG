import type { ComposerDelivery } from "../taskDrafts";
import type { TaskControlView, TaskTurnSteerTarget } from "../types";

interface TurnDeliveryControlProps {
  delivery: ComposerDelivery;
  targets: TaskTurnSteerTarget[];
  steerMode: TaskControlView["capabilities"]["steerMode"];
  queueAdmitsNow: boolean;
  blockedReason?: string;
  disabled?: boolean;
  nodeLabel: (nodeId: string) => string;
  onChange: (delivery: ComposerDelivery) => void;
}

export function steerTargetKey(target: Pick<TaskTurnSteerTarget, "turnId" | "nodeId">): string {
  return `${target.turnId}\u0000${target.nodeId}`;
}

function reasonLabel(target: TaskTurnSteerTarget): string {
  if (target.reason === "steer_in_flight") return "another steer is in flight";
  if (target.reason === "capability_not_advertised") return "adapter does not advertise steering";
  if (target.reason === "adapter_not_fail_closed") return "adapter cannot fail closed";
  if (target.availability === "busy") return "busy";
  if (target.availability === "unsupported") return "unsupported";
  return "ready";
}

export function TurnDeliveryControl({
  delivery,
  targets,
  steerMode,
  queueAdmitsNow,
  blockedReason,
  disabled = false,
  nodeLabel,
  onChange,
}: TurnDeliveryControlProps) {
  const selectedIdentity = delivery.mode === "steer"
    ? { turnId: delivery.turnId, nodeId: delivery.nodeId }
    : delivery.steerTarget;
  const selectedKey = selectedIdentity ? steerTargetKey(selectedIdentity) : "";
  const selectedTarget = targets.find((target) => steerTargetKey(target) === selectedKey);
  const readyTargets = targets.filter((target) => target.mode === "immediate" && target.availability === "ready");
  const soleReadyTarget = targets.length === 1 && readyTargets.length === 1 ? readyTargets[0] : undefined;
  const steerTarget = selectedTarget?.availability === "ready" && selectedTarget.mode === "immediate"
    ? selectedTarget
    : !selectedIdentity ? soleReadyTarget : undefined;
  const targetUnavailable = delivery.mode === "steer" && !steerTarget;
  const steerDisabled = disabled || Boolean(blockedReason) || !steerTarget || steerMode !== "immediate";
  const showPicker = targets.length > 1 || (selectedIdentity !== undefined && !selectedTarget);
  const capabilityCopy = steerMode === "immediate"
    ? "Adapter can inject raw text into the same provider turn."
    : steerMode === "safe_boundary"
      ? "This client does not expose future safe-boundary steering as immediate injection."
      : "No live adapter currently supports same-turn steering.";

  const chooseQueue = (): void => {
    onChange({
      mode: "queue",
      ...(selectedIdentity ? { steerTarget: selectedIdentity } : {}),
    });
  };

  const chooseSteer = (): void => {
    if (!steerTarget || steerDisabled) return;
    onChange({ mode: "steer", turnId: steerTarget.turnId, nodeId: steerTarget.nodeId });
  };

  const chooseTarget = (key: string): void => {
    const target = targets.find((candidate) => steerTargetKey(candidate) === key);
    if (!target) return;
    if (delivery.mode === "steer" && target.availability === "ready" && target.mode === "immediate") {
      onChange({ mode: "steer", turnId: target.turnId, nodeId: target.nodeId });
      return;
    }
    onChange({ mode: "queue", steerTarget: { turnId: target.turnId, nodeId: target.nodeId } });
  };

  return (
    <fieldset className="turn-delivery-control" aria-describedby="turn-delivery-truth">
      <legend>Deliver as</legend>
      <div className="turn-delivery-options">
        <label className={delivery.mode === "queue" ? "selected queue" : "queue"}>
          <input
            type="radio"
            name="turn-delivery"
            checked={delivery.mode === "queue"}
            disabled={disabled}
            onChange={chooseQueue}
          />
          <span><strong>{queueAdmitsNow ? "Continue" : "Queue next"}</strong><small>{queueAdmitsNow ? "Durable FIFO · admits now" : "Durable FIFO · next turn"}</small></span>
        </label>
        <label className={`${delivery.mode === "steer" ? "selected " : ""}steer${steerDisabled ? " unavailable" : ""}`}>
          <input
            type="radio"
            name="turn-delivery"
            checked={delivery.mode === "steer"}
            disabled={steerDisabled}
            onChange={chooseSteer}
          />
          <span><strong>Steer current</strong><small>Raw text · same turn</small></span>
        </label>
      </div>

      {showPicker ? (
        <label className="steer-target-picker">
          <span>Exact live steer target</span>
          <select
            value={selectedTarget ? selectedKey : ""}
            disabled={disabled || targets.length === 0}
            onChange={(event) => chooseTarget(event.target.value)}
          >
            <option value="">Choose an exact turn and node…</option>
            {targets.map((target) => (
              <option
                key={steerTargetKey(target)}
                value={steerTargetKey(target)}
                disabled={target.availability !== "ready" || target.mode !== "immediate"}
              >
                {nodeLabel(target.nodeId)} · {target.backend} · turn {target.turnId.slice(0, 8)} · {reasonLabel(target)}
              </option>
            ))}
          </select>
        </label>
      ) : soleReadyTarget ? (
        <p className="steer-target-single">
          <strong>{nodeLabel(soleReadyTarget.nodeId)}</strong>
          <span>{soleReadyTarget.backend} · generation {soleReadyTarget.generation}</span>
          <code title={soleReadyTarget.turnId}>turn {soleReadyTarget.turnId}</code>
        </p>
      ) : null}

      <p id="turn-delivery-truth" className={blockedReason || targetUnavailable ? "turn-delivery-blocked" : "turn-delivery-truth"} role={blockedReason || targetUnavailable ? "status" : undefined}>
        {blockedReason
          ? blockedReason
          : targetUnavailable
            ? "The selected steer target is no longer authoritative. Nothing will be queued; choose Queue next or another ready target."
            : capabilityCopy}
      </p>
      {delivery.mode === "steer" && selectedTarget && (
        <details className="steer-target-audit">
          <summary>Target identity</summary>
          <dl>
            <div><dt>Turn</dt><dd><code>{selectedTarget.turnId}</code></dd></div>
            <div><dt>Node</dt><dd><code>{selectedTarget.nodeId}</code></dd></div>
            <div><dt>Session</dt><dd><code>{selectedTarget.sessionId}</code></dd></div>
            <div><dt>Dispatch</dt><dd><code>{selectedTarget.dispatchId}</code></dd></div>
          </dl>
        </details>
      )}
    </fieldset>
  );
}
