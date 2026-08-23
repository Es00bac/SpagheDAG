import type { ReactNode } from "react";
import { COMPOSER_PERMISSION_OPTIONS } from "./TaskOutcomeCards";
import type { TaskPermissionMode } from "../types";

/**
 * Harness-parity composer chrome: a thin status chip row above the single
 * input box, a compact delivery toggle that exists only while a live steer
 * target does, a colored permission chip, and the flow/posture tray that sits
 * bottom-right next to the send arrow.
 */

export function ComposerStatusChips({
  status,
  activeLabel,
  elapsed,
  queued,
  blockedReason,
  paused,
  onTogglePause,
  onInterrupt,
  interruptible,
  expanded,
  onToggleExpanded,
}: {
  status: string;
  activeLabel?: string;
  elapsed?: string;
  queued?: number;
  blockedReason?: string;
  paused?: boolean;
  onTogglePause?: () => void;
  onInterrupt?: () => void;
  interruptible?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
}) {
  return (
    <div className="composer-status-chips" role="status" aria-label="Task status">
      <span className={`chip chip-status-${status}`}><i aria-hidden="true" />{status.replace(/_/g, " ")}</span>
      {activeLabel && <span className="chip chip-dim">{activeLabel}</span>}
      {elapsed && <span className="chip chip-dim">{elapsed}</span>}
      {(queued ?? 0) > 0 && <span className="chip chip-dim">{queued} queued</span>}
      {paused && <span className="chip chip-warn">paused</span>}
      {blockedReason && <span className="chip chip-blocked" role="alert">⚠ blocked · {blockedReason.replace(/_/g, " ")}</span>}
      <span className="chip-actions">
        {onTogglePause && (
          <button type="button" className="chip-icon" title={paused ? "Resume queue admission" : "Pause queue admission"} aria-label={paused ? "Resume queue" : "Pause queue"} onClick={onTogglePause}>{paused ? "▶" : "⏸"}</button>
        )}
        {interruptible && onInterrupt && (
          <button type="button" className="chip-icon" title="Interrupt the active turn" aria-label="Interrupt active turn" onClick={onInterrupt}>⏹</button>
        )}
        {onToggleExpanded && (
          <button type="button" className="chip-icon" aria-expanded={expanded} title="Queue and turn controls" aria-label="Toggle turn controls" onClick={onToggleExpanded}>{expanded ? "▴" : "▾"}</button>
        )}
      </span>
    </div>
  );
}

export function ComposerDeliveryToggle({ mode, onChange, disabled }: {
  mode: "queue" | "steer";
  onChange: (mode: "queue" | "steer") => void;
  disabled?: boolean;
}) {
  return (
    <div className="composer-delivery-toggle" role="group" aria-label="Delivery mode">
      <button type="button" aria-pressed={mode === "queue"} disabled={disabled} onClick={() => onChange("queue")} title="Queue an immutable next turn">Queue</button>
      <button type="button" aria-pressed={mode === "steer"} disabled={disabled} onClick={() => onChange("steer")} title="Inject raw text into the exact live turn">Steer</button>
    </div>
  );
}

export function PermissionChip({ mode, onChange, disabled }: {
  mode: TaskPermissionMode;
  onChange: (mode: TaskPermissionMode) => void;
  disabled?: boolean;
}) {
  const option = COMPOSER_PERMISSION_OPTIONS.find((candidate) => candidate.value === mode);
  return (
    <label
      className={`permission-chip${mode === "full" ? " full-access" : ""}${mode === "plan" ? " plan" : ""}${mode === "auto" ? " auto" : ""}`}
      title={option?.title}
    >
      <i aria-hidden="true" />
      <span className="sr-only">Task permission mode</span>
      <select value={mode} disabled={disabled} aria-label="Task permission mode" onChange={(event) => onChange(event.target.value as TaskPermissionMode)}>
        {COMPOSER_PERMISSION_OPTIONS.map((candidate) => (
          <option key={candidate.value} value={candidate.value} title={candidate.title}>{candidate.label}</option>
        ))}
      </select>
    </label>
  );
}

export function ComposerModeTray({ flows, selectedFlowId, onSelectFlow, postures, selectedPostureId, onSelectPosture, disabled }: {
  flows: Array<{ id: string; name: string }>;
  selectedFlowId: string;
  onSelectFlow: (id: string) => void;
  postures: Array<{ id: string; label: string; description?: string }>;
  selectedPostureId: string;
  onSelectPosture: (id: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="composer-mode-tray">
      <select value={selectedFlowId} disabled={disabled} onChange={(event) => onSelectFlow(event.target.value)} title="Flow" aria-label="Flow">
        {flows.map((flow) => <option key={flow.id} value={flow.id}>{flow.name}</option>)}
      </select>
      {postures.length > 0 && (
        <select value={selectedPostureId} disabled={disabled} onChange={(event) => onSelectPosture(event.target.value)} title={postures.find((posture) => posture.id === selectedPostureId)?.description ?? "Reasoning posture"} aria-label="Reasoning posture">
          {!selectedPostureId && <option value="">Default posture</option>}
          {postures.map((posture) => (
            <option key={posture.id} value={posture.id} title={posture.description ?? posture.label}>{posture.label}</option>
          ))}
        </select>
      )}
    </div>
  );
}

/** Audit material renders one disclosure down, never ambient. */
export function EvidenceDisclosure({ children, label = "Evidence" }: { children: ReactNode; label?: string }) {
  return (
    <details className="evidence-disclosure">
      <summary>{label}</summary>
      <div className="evidence-disclosure-body">{children}</div>
    </details>
  );
}
