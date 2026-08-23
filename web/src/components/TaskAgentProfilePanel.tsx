import type { TaskAgentProfileCatalogView, WsEvent } from "../types";
import { frozenProfileForBinding, shortAgentProfileId } from "../agentProfiles";
import { EvidenceDisclosure } from "./ComposerChrome";

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;
}

function routeLabel(event: Extract<WsEvent, { type: "agent-profile-bound" | "agent-lane-result" }>): string {
  return `${event.provider}/${event.model}${event.effort ? ` · ${event.effort}` : " · provider default effort"}`;
}

export function AgentProfileLifecycleCard({
  event,
  nodeLabel,
}: {
  event: Extract<WsEvent, { type: "agent-profile-bound" | "agent-lane-result" }>;
  nodeLabel: string;
}) {
  if (event.type === "agent-profile-bound") {
    const promptChanged = event.delegatedInputSha256 !== event.effectivePromptSha256 || event.delegatedInputBytes !== event.effectivePromptBytes;
    return (
      <details className="agent-profile-lifecycle-card phase-prepared">
        <summary><span className="agent-profile-mark" aria-hidden="true">◈</span><div><strong>Agent lane prepared · {nodeLabel}</strong><small>{routeLabel(event)} · same visible graph node</small></div><b>prepared</b><span className="disclosure">⌄</span></summary>
        <div className="agent-profile-lifecycle-detail">
          <dl><div><dt>Exact profile</dt><dd><code title={event.profileId}>{shortAgentProfileId(event.profileId)}</code> · <code title={event.profileRevisionId}>{shortAgentProfileId(event.profileRevisionId)}</code></dd></div><div><dt>Instructions</dt><dd>{event.instructionBytes} bytes · <code title={event.instructionSha256}>{short(event.instructionSha256)}</code></dd></div><div><dt>Context</dt><dd>{event.contextMode.replace(/_/g, " ")} · {event.session.kind}</dd></div><div><dt>Authority</dt><dd>{event.requirementEnforcement.replace(/_/g, " ")} · ambient {event.ambientRuntimeControl}</dd></div></dl>
          <div className="agent-profile-prompt-proof"><span><b>Delegated input</b>{event.delegatedInputBytes} bytes · <code title={event.delegatedInputSha256}>{short(event.delegatedInputSha256)}</code></span><span><b>Adapter-bound prompt</b>{event.effectivePromptBytes} bytes · <code title={event.effectivePromptSha256}>{short(event.effectivePromptSha256)}</code></span><em>{promptChanged ? "Ordered profile prefix changed the adapter-bound bytes; raw profile text is not duplicated in the event." : "Adapter-bound evidence matches the delegated input identity."}</em></div>
          <div className="agent-profile-requirement-proof"><span>{event.requiredExtensionIds.length} required extension{event.requiredExtensionIds.length === 1 ? "" : "s"}</span><span>{event.requiredMcpServerIds.length} required MCP server{event.requiredMcpServerIds.length === 1 ? "" : "s"}</span><code title={event.bindingDigest}>binding {short(event.bindingDigest)}</code><code title={event.agentProfileDigest}>task profiles {short(event.agentProfileDigest)}</code></div>
          <p>Prepared means the exact profile, route, requirements, host context, workspace, and node-session identity were frozen before provider dispatch. It does not create a child task or hidden agent.</p>
        </div>
      </details>
    );
  }
  return (
    <details className={`agent-profile-lifecycle-card phase-${event.status}`}>
      <summary><span className="agent-profile-mark" aria-hidden="true">◈</span><div><strong>Agent lane result · {nodeLabel}</strong><small>{routeLabel(event)} · {event.route}</small></div><b>{event.status}</b><span className="disclosure">⌄</span></summary>
      <div className="agent-profile-lifecycle-detail">
        <dl><div><dt>Exact profile</dt><dd><code title={event.profileId}>{shortAgentProfileId(event.profileId)}</code> · <code title={event.profileRevisionId}>{shortAgentProfileId(event.profileRevisionId)}</code></dd></div><div><dt>Output</dt><dd>{event.outputBytes} bytes · <code title={event.outputSha256}>{short(event.outputSha256)}</code></dd></div><div><dt>Typed handoff</dt><dd>{event.handoffBytes} bytes · <code title={event.handoffSha256}>{short(event.handoffSha256)}</code></dd></div><div><dt>Duration</dt><dd>{event.durationMs} ms</dd></div></dl>
        <div className="agent-profile-requirement-proof"><span>input {event.usageKnown.inputTokens ? event.usage.inputTokens : "unknown"} tokens</span><span>output {event.usageKnown.outputTokens ? event.usage.outputTokens : "unknown"} tokens</span><span>{event.edgeIds.length} routed edge{event.edgeIds.length === 1 ? "" : "s"}</span><code title={event.bindingDigest}>binding {short(event.bindingDigest)}</code></div>
        <p><strong>Execution completed; objective unverified.</strong> The durable result proves lane execution and the typed graph handoff identity, not that the task goal was correct.</p>
      </div>
    </details>
  );
}

export function TaskAgentProfilePanel({
  catalog,
  loading,
  error,
  onRefresh,
}: {
  catalog?: TaskAgentProfileCatalogView;
  loading: boolean;
  error?: string;
  onRefresh: () => void;
}) {
  if (!catalog) return <section className="task-agent-profile-panel empty" aria-busy={loading}><span className="agent-profile-empty-mark" aria-hidden="true">◈</span><h2>{loading ? "Reading task profile snapshot" : "Task profiles unavailable"}</h2><p role={error ? "alert" : "status"}>{error || "The task-frozen profile catalog has not loaded."}</p><button className="button button-secondary" onClick={onRefresh} disabled={loading}>{loading ? "Loading…" : "Retry"}</button></section>;
  if (!catalog.frozen) return <section className="task-agent-profile-panel empty"><span className="agent-profile-empty-mark" aria-hidden="true">◈</span><h2>Legacy task · profile snapshot unavailable</h2><p>This task predates immutable agent-profile capture; no profile binding can be reconstructed.</p></section>;
  return (
    <section className="task-agent-profile-panel" aria-labelledby="task-agent-profile-title" aria-busy={loading}>
      <header><div><span className="agent-profile-mark" aria-hidden="true">◈</span><div><h2 id="task-agent-profile-title">Task agent profiles</h2><p>{catalog.profiles.length} profile{catalog.profiles.length === 1 ? "" : "s"} · {catalog.bindings.length} lane binding{catalog.bindings.length === 1 ? "" : "s"} · immutable snapshot</p></div><b>Frozen</b></div><div><article><span>Profiles</span><strong>{catalog.profiles.length}</strong></article><article><span>Lane bindings</span><strong>{catalog.bindings.length}</strong></article><article><span>Instructions</span><strong>{catalog.bindings.reduce((sum, binding) => sum + binding.instructionBytes, 0)} B</strong></article></div><EvidenceDisclosure label="Evidence"><div className="plugin-evidence-row"><span>Snapshot digest</span><code title={catalog.digest}>{catalog.digest}</code></div></EvidenceDisclosure></header>
      <div className="agent-profile-truth-banner"><span aria-hidden="true">i</span><p><strong>Frozen configuration is not hidden topology.</strong> Every binding names one visible graph node and one exact revision. Requirements were verified as subsets; they did not add tool authority.</p></div>
      <section className="agent-profile-capabilities" aria-label="Frozen task agent profile capability truth"><span><b>Context</b> {catalog.capabilities.contextIsolation.replace(/_/g, " ")}</span><span><b>Handoff</b> {catalog.capabilities.resultHandoff.replace(/_/g, " ")}</span><span><b>Prompt</b> ordered prefix</span><span><b>Tools</b> requirements only</span><span><b>Child tasks</b> no</span><span><b>Hot reload</b> no</span></section>
      <div className="task-agent-profile-bindings">{catalog.bindings.map((binding) => {
        const resolved = frozenProfileForBinding(catalog, binding.nodeId);
        return <article key={binding.nodeId}><header><div><strong>{resolved?.profile.definition.name ?? binding.nodeId}</strong><span title={binding.nodeId}>visible graph node</span></div><b>{binding.modelPolicy.mode}</b></header><dl><div><dt>Model route</dt><dd>{binding.modelPolicy.mode === "exact" ? `${binding.modelPolicy.provider}/${binding.modelPolicy.model}${binding.modelPolicy.effort ? ` · ${binding.modelPolicy.effort}` : ""}` : "candidate edge or node fallback"}</dd></div><div><dt>Requirements</dt><dd>{binding.requiredExtensionIds.length} extensions · {binding.requiredMcpServerIds.length} MCP</dd></div></dl><details><summary>Inspect immutable definition and evidence</summary><p>{resolved?.profile.definition.description || "No description."}</p><pre>{resolved?.profile.definition.instructions || "(empty instruction prefix)"}</pre><dl><div><dt>Exact revision</dt><dd><code title={binding.profile.profileId}>{shortAgentProfileId(binding.profile.profileId)}</code> · <code title={binding.profile.revisionId}>{shortAgentProfileId(binding.profile.revisionId)}</code></dd></div><div><dt>Instruction evidence</dt><dd>{binding.instructionBytes} bytes · <code title={binding.instructionSha256}>{short(binding.instructionSha256)}</code></dd></div><div><dt>Binding digest</dt><dd><code title={binding.bindingDigest}>{binding.bindingDigest}</code></dd></div></dl></details></article>;
      })}{catalog.bindings.length === 0 && <div className="agent-profile-empty"><strong>No reachable profile lanes were frozen</strong><span>Disconnected draft pins remain graph diagnostics and do not enter the task snapshot.</span></div>}</div>
      {error && <p className="agent-profile-inline-error" role="alert">{error}</p>}
      <button className="button button-ghost" onClick={onRefresh}>Refresh immutable snapshot</button>
    </section>
  );
}
