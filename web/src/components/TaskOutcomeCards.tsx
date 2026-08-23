import { evidenceAge } from "../runView";
import type { GraphPosture, OperatorDecision, RankedFlowFit, TaskPermissionMode } from "../types";

export function shouldOfferFlowRecommendation(input: { prompt: string; manualChoice: boolean; hasTask: boolean }): boolean {
  return !input.manualChoice && !input.hasTask && input.prompt.trim().length >= 8;
}

export function FlowRecommendationSlot({
  recommendation,
  offerDesigner,
  loading = false,
  designing = false,
  canDesign = false,
  onAccept,
  onDesign,
}: {
  recommendation?: RankedFlowFit;
  offerDesigner: boolean;
  loading?: boolean;
  designing?: boolean;
  canDesign?: boolean;
  onAccept: (graphId: string) => void;
  onDesign: () => void;
}) {
  if (loading) return <div className="flow-recommendation" role="status"><span aria-hidden="true">⌁</span><p>Checking this task against flow evidence…</p></div>;
  if (recommendation) {
    return (
      <div className="flow-recommendation" role="status">
        <span aria-hidden="true">⌁</span>
        <p><strong>Recommended: {recommendation.name}</strong><small>{recommendation.evidence}</small></p>
        <button type="button" className="button button-secondary" onClick={() => onAccept(recommendation.graphId)}>Use this flow</button>
      </div>
    );
  }
  if (!offerDesigner) return null;
  return (
    <div className="flow-recommendation low-confidence" role="status">
      <span aria-hidden="true">◇</span>
      <p><strong>No well-evidenced flow yet</strong><small>{canDesign ? "Design and compile a project flow for this task." : "Select a trusted project to design a project flow."}</small></p>
      <button type="button" className="button button-secondary" disabled={!canDesign || designing} onClick={onDesign}>
        {designing ? "Preparing designer…" : "Design a flow for this task"}
      </button>
    </div>
  );
}

export function EvidenceAgeLine({ lastSeenAt, now }: { lastSeenAt: number | undefined; now?: number }) {
  const age = evidenceAge(lastSeenAt, now);
  return (
    <small className={age.stale ? "evidence-age stale" : "evidence-age"}>
      {age.label}{age.stale ? " · stale evidence" : ""}
    </small>
  );
}

export function ComposerMcpNudge({ count, onAdd, onOpenWorkbench, onDismiss }: {
  count: number;
  onAdd: () => void;
  onOpenWorkbench: () => void;
  onDismiss: () => void;
}) {
  if (count <= 0) return null;
  return (
    <div className="composer-mcp-nudge" role="status">
      <span aria-hidden="true">⌬</span>
      <p>{count} server{count === 1 ? "" : "s"} found in your harness configs</p>
      <button type="button" className="button button-secondary" onClick={onAdd}>Add for this task</button>
      <button type="button" className="button button-ghost" onClick={onOpenWorkbench}>Review in MCP workbench</button>
      <button type="button" className="mcp-nudge-dismiss" aria-label="Dismiss MCP setup hint" onClick={onDismiss}>×</button>
    </div>
  );
}

export function McpBootstrapNotice({ serverNames, registered, onAdd }: {
  serverNames: string[];
  registered: boolean;
  onAdd: () => void;
}) {
  if (serverNames.length === 0) return null;
  return (
    <div className="mcp-bootstrap-notice" role="status">
      <span aria-hidden="true">⌬</span>
      <p>
        {registered
          ? `This run bootstrapped MCP server definitions (${serverNames.join(", ")}) and they were registered for this project.`
          : `This run added MCP server definitions (${serverNames.join(", ")}) — register for this project?`}
      </p>
      {!registered && <button type="button" className="button button-secondary" onClick={onAdd}>Add for this project</button>}
    </div>
  );
}

export const COMPOSER_PERMISSION_OPTIONS: Array<{
  value: TaskPermissionMode;
  label: string;
  title: string;
}> = [
  { value: "plan", label: "Plan · read-only, no file changes", title: "Read-only lanes; every change is denied" },
  { value: "ask", label: "Ask before changes", title: "Escalations surface for operator approval" },
  { value: "auto", label: "Auto · approve safe, escalate risky", title: "Approve safe actions, escalate risky ones; some providers fall back to Ask" },
  { value: "full", label: "Full access · fewer confirmations", title: "Run with fewer confirmations" },
];

export function ComposerModeRow({
  flows,
  selectedFlowId,
  onSelectFlow,
  postures,
  selectedPostureId,
  onSelectPosture,
  postureDescription,
  permissionMode,
  onPermissionChange,
  disabled = false,
}: {
  flows: Array<{ id: string; name: string; scope?: "project" | "global" | "builtin" }>;
  selectedFlowId: string;
  onSelectFlow: (id: string) => void;
  postures: GraphPosture[];
  selectedPostureId: string;
  onSelectPosture: (id: string) => void;
  postureDescription?: string;
  permissionMode: TaskPermissionMode;
  onPermissionChange: (mode: TaskPermissionMode) => void;
  disabled?: boolean;
}) {
  return (
    <div className="composer-mode-row" aria-label="Task setup">
      <select
        className="composer-flow-select"
        value={selectedFlowId}
        disabled={disabled}
        onChange={(event) => onSelectFlow(event.target.value)}
        title="Flow"
        aria-label="Flow"
      >
        {(["project", "global", "builtin"] as const).map((scope) => {
          const scoped = flows.filter((flow) => (flow.scope ?? "global") === scope);
          return scoped.length ? (
            <optgroup key={scope} label={scope === "project" ? "This project" : scope === "global" ? "Global" : "Builtin"}>
              {scoped.map((flow) => <option key={flow.id} value={flow.id}>{flow.name}</option>)}
            </optgroup>
          ) : null;
        })}
      </select>
      {postures.length > 0 && (
        <select
          className="composer-posture-select"
          value={selectedPostureId}
          disabled={disabled}
          onChange={(event) => onSelectPosture(event.target.value)}
          title={postureDescription || "Reasoning posture for this flow"}
          aria-label="Reasoning posture"
        >
          {!selectedPostureId && <option value="">Default posture</option>}
          {postures.map((posture) => (
            <option key={posture.id} value={posture.id} title={posture.description ?? posture.label}>
              {posture.label}
            </option>
          ))}
        </select>
      )}
      <select
        className={`composer-permission-select${permissionMode === "full" ? " full-access" : ""}`}
        value={permissionMode}
        disabled={disabled}
        onChange={(event) => onPermissionChange(event.target.value as TaskPermissionMode)}
        title={COMPOSER_PERMISSION_OPTIONS.find((option) => option.value === permissionMode)?.title}
        aria-label="Task permission mode"
      >
        {COMPOSER_PERMISSION_OPTIONS.map((option) => (
          <option key={option.value} value={option.value} title={option.title}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}

export function JumpToLatestPill({ unseenCount, onJump }: {
  unseenCount: number;
  onJump: () => void;
}) {
  return (
    <button
      type="button"
      className="jump-latest-pill"
      onClick={onJump}
      aria-label={unseenCount > 0 ? `Jump to latest, ${unseenCount} new cards` : "Jump to latest"}
    >
      ↓ Jump to latest{unseenCount > 0 ? ` · ${unseenCount} new` : ""}
    </button>
  );
}

export function TaskLoadErrorBanner({ error, onRetry, onDismiss }: {
  error: { id: string; message: string };
  onRetry: (id: string) => void;
  onDismiss: () => void;
}) {
  return (
    <div className="task-load-error" role="alert">
      <span className="task-load-error-mark" aria-hidden="true">⚠</span>
      <div className="task-load-error-copy">
        <strong>Could not open task: {error.message}</strong>
        <p>The transcript is unavailable right now. Retry, or pick another task from the sidebar.</p>
      </div>
      <div className="task-load-error-actions">
        <button className="button button-primary" onClick={() => onRetry(error.id)}>Retry</button>
        <button className="button button-ghost" onClick={onDismiss}>Dismiss</button>
      </div>
    </div>
  );
}

export function OperatorDecisionCard({ decisions }: { decisions: OperatorDecision[] }) {
  if (decisions.length === 0) return null;
  const blocking = decisions.filter((decision) => decision.blocking === true);
  const assumed = decisions.filter((decision) => decision.blocking !== true);
  return (
    <section className="decision-card" aria-label="Decisions needed from the operator">
      <span className="decision-mark" aria-hidden="true">!</span>
      <div className="decision-content">
        <strong>{blocking.length > 0 ? "Decisions needed from the operator" : "Assumptions this run recorded"}</strong>
        <ul>
          {blocking.map((decision) => (
            <li key={decision.id}>
              <em className="decision-blocking">blocking</em> <b>{decision.title}</b>
              <p>{decision.detail}</p>
            </li>
          ))}
          {assumed.map((decision) => (
            <li key={decision.id} className="decision-assumed">
              <b>{decision.title}</b>
              <p>{decision.detail}</p>
            </li>
          ))}
        </ul>
        <p className="decision-note">
          {blocking.length > 0
            ? "Blocking items halted the flow; answer through the continuation composer below. Non-blocking items were resolved with the recorded defaults."
            : "Nothing here halted the flow; these choices were resolved with recorded defaults and are listed for review."}
        </p>
      </div>
    </section>
  );
}
