import { routingDataTypeKey } from "./routingLanguage";
import type { AgentProfileRevisionRecord, Graph, GraphNode, NodeType, ProviderId, RoutingLoopConditionValue } from "./types";

export type NodeLegibilityTone = "route" | "data" | "gate" | "scope" | "limit" | "authority" | "warning";

export interface NodeLegibilityRow {
  label: string;
  value: string;
  tone: NodeLegibilityTone;
  title?: string;
}

export interface NodeLegibilityDetail {
  label: string;
  value: string;
}

export interface NodeLegibility {
  headline: string;
  rows: NodeLegibilityRow[];
  details: NodeLegibilityDetail[];
}

const row = (label: string, value: string, tone: NodeLegibilityTone, title?: string): NodeLegibilityRow => ({
  label,
  value,
  tone,
  ...(title && title !== value ? { title } : {}),
});

const detail = (label: string, value: string): NodeLegibilityDetail => ({ label, value });

function compact(value: unknown, limit = 96): { visible: string; full: string } {
  let full: string;
  if (typeof value === "string") full = value;
  else {
    try { full = JSON.stringify(value); }
    catch { full = String(value); }
  }
  full = full.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return { visible: full.length > limit ? `${full.slice(0, Math.max(1, limit - 1))}…` : full, full };
}

function duration(ms: number | undefined): string {
  if (ms === undefined) return "no elapsed-time bound";
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function bytes(value: number): string {
  if (value >= 1_048_576 && value % 1_048_576 === 0) return `${value / 1_048_576} MiB`;
  if (value >= 1_024) return `${Math.round(value / 1_024)} KiB`;
  return `${value} B`;
}

const percent = (value: number | undefined, fallback = 0): string => `${Math.round((value ?? fallback) * 100)}%`;

function nodeName(graph: Graph | undefined, nodeId: string | undefined): string {
  if (!nodeId) return "unconfigured";
  const node = graph?.nodes.find((candidate) => candidate.id === nodeId);
  return node ? `${node.label} · ${node.id}` : nodeId;
}

function scopePath(node: GraphNode, graph?: Graph): string {
  if (!node.parentLoopId) return "root workflow";
  const parts: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = node.parentLoopId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parent = graph?.nodes.find((candidate) => candidate.id === cursor);
    parts.unshift(parent?.label ?? cursor);
    cursor = parent?.parentLoopId;
  }
  return parts.join(" › ");
}

function commonScope(node: GraphNode, graph?: Graph): NodeLegibilityRow {
  return row("scope", scopePath(node, graph), "scope");
}

function mcpValue(node: GraphNode): string {
  const selection = node.config.mcpServers;
  if (!selection || selection.mode === "inherit") return "inherit task-frozen set";
  if (selection.mode === "none") return "none";
  return `explicit ${selection.serverIds.length}: ${selection.serverIds.join(", ") || "empty"}`;
}

function extensionValue(node: GraphNode): string {
  const ids = node.config.extensionIds ?? [];
  return `explicit ${ids.length}${ids.length ? `: ${ids.join(", ")}` : ""} · implicit ${node.config.implicitExtensions ?? "inherit"}`;
}

const MCP_NODE_TYPES = new Set<NodeType>([
  "classify", "model", "review", "adaptive", "model-experiment", "model-map", "reflection",
  "rubric-examiner", "synthesis-judge",
]);
const EXTENSION_NODE_TYPES = new Set<NodeType>(["model", "review", "adaptive"]);

function toolRows(node: GraphNode): NodeLegibilityRow[] {
  const values: string[] = [];
  if (MCP_NODE_TYPES.has(node.type)) values.push(`MCP ${mcpValue(node)}`);
  if (EXTENSION_NODE_TYPES.has(node.type)) values.push(`extensions ${extensionValue(node)}`);
  return values.length ? [row("tools", values.join(" · "), "authority")] : [];
}

function agentExecutionRows(node: GraphNode, defaults: { runtime: "legacy" | "acp"; permission: "ask" | "allow" | "deny"; timeout: number }): NodeLegibilityRow[] {
  const runtime = node.config.runtime ?? defaults.runtime;
  const result = [
    row("execution", runtime === "acp" ? `ACP · session ${node.config.sessionMode || "provider default"} · timeout ${node.config.timeoutSec ?? defaults.timeout}s` : `legacy one-shot · timeout ${node.config.timeoutSec ?? defaults.timeout}s`, "route"),
  ];
  if (runtime === "acp") {
    result.push(row("authority", `${node.config.permissionPolicy ?? defaults.permission} · browser ${node.config.browserMode ?? "off"}`, "authority"));
  } else {
    result.push(row("authority", "ACP approval/browser controls inactive on legacy runtime", "warning"));
  }
  return [...result, ...toolRows(node)];
}

function fixedAgentRows(node: GraphNode, candidateOverride: boolean, defaults: { runtime: "legacy" | "acp"; permission: "ask" | "allow" | "deny"; timeout: number }): NodeLegibilityRow[] {
  const route = node.config.provider && node.config.model
    ? `${node.config.provider}/${node.config.model} · effort ${node.config.effort ?? "provider default"}${candidateOverride ? " · candidate input overrides" : ""}`
    : candidateOverride ? "connected candidate required; fixed fallback unset" : "provider/model unconfigured";
  return [row("route", route, "route"), ...agentExecutionRows(node, defaults)];
}

function profileRows(node: GraphNode, profile?: AgentProfileRevisionRecord): NodeLegibilityRow[] {
  const reference = node.config.agentProfile;
  if (!reference) return [];
  const source = profile?.source.type === "plugin"
    ? `plugin ${profile.source.format}`
    : profile?.source.type === "native" ? profile.source.scope : "unresolved";
  const policy = profile?.definition.modelPolicy;
  const route = policy?.mode === "exact"
    ? `exact ${policy.provider}/${policy.model} · effort ${policy.effort ?? node.config.effort ?? "provider default"} · candidate edge forbidden`
    : policy?.mode === "inherit"
      ? `inherit node route · visible candidate edge overrides node fallback`
      : "resolve exact revision before admission";
  const requirements = profile
    ? `${profile.definition.requiredExtensionIds.length} extension${profile.definition.requiredExtensionIds.length === 1 ? "" : "s"} · ${profile.definition.requiredMcpServerIds.length} MCP · requirements do not add authority`
    : "requirements unavailable until the exact revision resolves";
  const instructionBytes = profile ? new TextEncoder().encode(profile.definition.instructions).byteLength : undefined;
  return [
    row("profile", `${profile?.definition.name ?? reference.profileId} · ${source} · ${reference.revisionId} · definition ${reference.definitionDigest.slice(0, 10)}…`, profile?.availability === "unavailable" ? "warning" : "route"),
    row("profile route", route, policy ? "route" : "warning"),
    row("requirements", requirements, profile ? "authority" : "warning"),
    row("instructions", instructionBytes === undefined ? `unresolved · definition ${reference.definitionDigest.slice(0, 12)}…` : `${bytes(instructionBytes)} · definition ${reference.definitionDigest.slice(0, 12)}…`, profile ? "data" : "warning"),
  ];
}

function allowlist(providers: ProviderId[] | undefined, models: string[] | undefined): string {
  return `providers ${providers?.length ? providers.join(", ") : "all configured"} · models ${models?.length ? models.join(", ") : "all eligible"}`;
}

function leastCostRows(config: {
  minConfidence?: number;
  minSuccessLow?: number;
  maxCandidates?: number;
  allowedProviders?: ProviderId[];
  allowedModels?: string[];
}): NodeLegibilityRow[] {
  return [
    row("qualification", `confidence ≥ ${percent(config.minConfidence)} · outcome lower bound ≥ ${percent(config.minSuccessLow)} · consider ≤${config.maxCandidates ?? 12} · ${allowlist(config.allowedProviders, config.allowedModels)}`, "gate"),
    row("cost truth", "frozen fit evidence; unknown monetary cost is not treated as free", "warning"),
  ];
}

function loopStack(node: GraphNode, graph?: Graph): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  let cursor = node.parentLoopId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    result.unshift(cursor);
    cursor = graph?.nodes.find((candidate) => candidate.id === cursor)?.parentLoopId;
  }
  return result;
}

function loopTransferRows(node: GraphNode, graph: Graph | undefined, action: "next" | "break" | "continue"): NodeLegibilityRow[] {
  const edges = graph?.edges.filter((edge) => (edge.channel ?? "control") === "control" && edge.from === node.id) ?? [];
  const edge = edges.length === 1 ? edges[0] : undefined;
  const target = edge ? graph?.nodes.find((candidate) => candidate.id === edge.to && candidate.type === "loop-region") : undefined;
  const stack = loopStack(node, graph);
  const targetIndex = target ? stack.indexOf(target.id) : -1;
  const exitId = action === "break" && edge?.targetHandle?.startsWith("exit:") ? edge.targetHandle.slice(5) : undefined;
  const exit = target?.config.loop?.exits.find((candidate) => candidate.id === exitId);
  const validHandle = action === "break" ? Boolean(exitId) : edge?.targetHandle === action;
  const transfer = edge && target && validHandle
    ? `${action} → ${target.label}${exit ? ` / ${exit.label} [${exit.kind}]` : ""}`
    : `unwired or ambiguous ${action} target`;
  const unwind = targetIndex < 0
    ? "unavailable until a valid ancestor target is wired"
    : stack.slice(targetIndex + (action === "break" ? 0 : 1)).reverse().map((id) => graph?.nodes.find((candidate) => candidate.id === id)?.label ?? id).join(" › ") || "none";
  return [
    commonScope(node, graph),
    row("transfer", transfer, edge && target && validHandle ? "gate" : "warning"),
    row("unwind", unwind, "scope"),
    row("reason", "optional typed assessment input is recorded as the transfer cause", "data"),
  ];
}

function conditionSummary(condition: RoutingLoopConditionValue): string {
  const expected = ["exists", "is-known", "is-unknown"].includes(condition.operator)
    ? ""
    : ` ${compact(condition.expected ?? true, 48).visible}`;
  return `${condition.conditionId}: ${condition.operator}${expected} · missing ${condition.missing}`;
}

function branchCount(graph: Graph | undefined, nodeId: string, direction: "in" | "out"): number | undefined {
  if (!graph) return undefined;
  return graph.edges.filter((edge) => (edge.channel ?? "control") === "control" && (direction === "out" ? edge.from === nodeId : edge.to === nodeId)).length;
}

function classifyRows(node: GraphNode): NodeLegibilityRow[] {
  const runtime = node.config.runtime ?? "legacy";
  const model = node.config.classifierModel;
  return [
    row("route", model ? `${model.provider}/${model.model} · effort ${node.config.effort ?? "provider default"}` : "classifier provider/model unconfigured", "route"),
    row("runtime", runtime === "acp" ? "ACP" : "legacy one-shot", "route"),
    ...(runtime === "acp" ? [row("authority", `${node.config.permissionPolicy ?? "deny"} · browser ${node.config.browserMode ?? "off"}`, "authority")] : [row("authority", "ACP approval/browser controls inactive on legacy runtime", "warning")]),
    row("execution", `${runtime === "acp" ? "ACP" : "legacy one-shot"} · timeout ${node.config.timeoutSec ? `${node.config.timeoutSec}s` : "workspace default"}`, "route"),
    row("classes", (node.config.classes ?? []).join(" · ") || "none configured", "gate"),
    ...toolRows(node),
  ];
}

function assertNever(value: never): never {
  throw new Error(`Unsupported node type: ${String(value)}`);
}

/**
 * Exhaustive canvas disclosure for every graph node type. Rows are the
 * collapsed operational contract; details may contain only long prose or
 * identifiers that do not alter the already-visible choice.
 */
export function describeNodeLegibility(node: GraphNode, graph?: Graph, agentProfile?: AgentProfileRevisionRecord): NodeLegibility {
  const cfg = node.config;
  const scoped = () => [commonScope(node, graph)];
  switch (node.type) {
    case "input": return { headline: "control entry", rows: [row("boundary", "one root control entry", "scope")], details: [] };
    case "task-profile": return {
      headline: "Evaluated from every incoming task",
      rows: [...scoped(), row("source", "current task prompt at each routing boundary", "data"), row("outputs", "kind · complexity · browser · vision · parallel benefit", "route")],
      details: [],
    };
    case "provider-state": {
      const provider = cfg.providerState?.provider ?? "unconfigured";
      return { headline: `${provider} · live scheduler snapshot`, rows: [...scoped(), row("provider", provider, "route"), row("sampling", "live availability/load at the routing boundary", "data")], details: [] };
    }
    case "literal": {
      const value = compact(cfg.literalValue ?? "");
      return { headline: `${cfg.literalType ?? "text"} · ${value.visible}`, rows: [...scoped(), row("value type", cfg.literalType ?? "text", "data"), row("constant", value.visible || "empty", "data", value.full)], details: value.full !== value.visible ? [detail("Full constant", value.full)] : [] };
    }
    case "typed-list": {
      const list = cfg.typedList;
      return { headline: `${routingDataTypeKey({ kind: "list", item: list?.itemType ?? "any" })} · ${list?.items.length ?? 0} items`, rows: [...scoped(), row("element type", routingDataTypeKey(list?.itemType ?? "any"), "data"), row("seed", `${list?.items.length ?? 0} stable identified items`, "data")], details: (list?.items ?? []).map((item, index) => detail(`Item ${index + 1} · ${item.id}`, compact(item.value, 2_000).full)) };
    }
    case "list-update": {
      const config = cfg.listUpdate;
      const removes = config?.operation === "remove-first" || config?.operation === "remove-all";
      return { headline: `${config?.operation ?? "append"} · ${routingDataTypeKey(config?.itemType ?? "any")} · optional condition`, rows: [...scoped(), row("mutation", `${config?.operation ?? "append"}${removes ? ` · match ${config?.match ?? "deep-equal"}` : ""}`, "gate"), row("element type", routingDataTypeKey(config?.itemType ?? "any"), "data"), row("inputs", "typed list + item · optional Boolean when", "data")], details: [] };
    }
    case "list-length": return { headline: "list size + empty signal", rows: [...scoped(), row("input", "list<any>", "data"), row("outputs", "exact length + explicit empty Boolean", "data")], details: [] };
    case "list-select": {
      const config = cfg.listSelect;
      return { headline: `index ${config?.index ?? 0} · ${config?.missing ?? "unknown"} when missing`, rows: [...scoped(), row("element type", routingDataTypeKey(config?.itemType ?? "any"), "data"), row("index", `${config?.index ?? 0} default · connected index overrides`, "gate"), row("missing", config?.missing ?? "unknown", "warning")], details: [] };
    }
    case "list-slice": {
      const config = cfg.listSlice;
      return { headline: `items ${config?.start ?? 0}…+${config?.count ?? 3} · ${routingDataTypeKey(config?.itemType ?? "any")}`, rows: [...scoped(), row("element type", routingDataTypeKey(config?.itemType ?? "any"), "data"), row("range", `start ${config?.start ?? 0} · count ≤${config?.count ?? 3} · connected values override`, "limit")], details: [] };
    }
    case "envelope": {
      const envelope = cfg.envelope;
      return { headline: `${routingDataTypeKey({ kind: "envelope", item: envelope?.itemType ?? "any" })} · ${envelope?.entries.length ?? 0} entries`, rows: [...scoped(), row("value type", routingDataTypeKey(envelope?.itemType ?? "any"), "data"), row("seed", `${envelope?.entries.length ?? 0} keyed stable entries`, "data")], details: (envelope?.entries ?? []).map((entry) => detail(`${entry.key} · ${entry.id}`, compact(entry.value, 2_000).full)) };
    }
    case "envelope-get": {
      const config = cfg.envelopeGet;
      return { headline: `key ${config?.key || "from input"} · ${config?.missing ?? "unknown"} when missing`, rows: [...scoped(), row("value type", routingDataTypeKey(config?.itemType ?? "any"), "data"), row("key", `${config?.key || "unset"} default · connected key overrides`, "gate"), row("missing", config?.missing ?? "unknown", "warning")], details: [] };
    }
    case "fact-gate": {
      const gate = cfg.factGate;
      const expected = compact(gate?.expected ?? true);
      const unary = ["exists", "is-known", "is-unknown"].includes(gate?.operator ?? "equals");
      return { headline: `${gate?.operator ?? "equals"} · missing → ${gate?.missing ?? "unknown"}`, rows: [...scoped(), row("source", "connected observed fact; optional evidence list", "data"), row("predicate", `${gate?.operator ?? "equals"}${unary ? "" : ` ${expected.visible}`} · connected expected overrides`, "gate", expected.full), row("missing", gate?.missing === "error" ? "stop route with error" : "emit typed unknown assessment", gate?.missing === "error" ? "warning" : "gate")], details: gate?.reason ? [detail("Purpose", gate.reason)] : [] };
    }
    case "verdict-router": return { headline: "assessment → pass / fail / unknown", rows: [...scoped(), row("input", "schema-validated assessment", "data"), row("routes", "pass · fail · unknown remain distinct", "gate")], details: [] };
    case "loop-region": {
      const loop = cfg.loop;
      const entries = loop?.entries.map((entry) => `${entry.label} [${entry.id}]`).join(" · ") || "none";
      const exits = loop?.exits.map((exit) => `${exit.label} [${exit.id}:${exit.kind}]`).join(" · ") || "none";
      const direct = graph?.nodes.filter((candidate) => candidate.parentLoopId === node.id).length;
      const nested = graph?.nodes.filter((candidate) => candidate.type === "loop-region" && candidate.parentLoopId === node.id).length;
      return {
        headline: `${loop?.entries.length ?? 0} entries · ${loop?.exits.length ?? 0} exits · ≤${loop?.maxIterations ?? 0} iterations`,
        rows: [commonScope(node, graph), row("bounds", `≤${loop?.maxIterations ?? 0} iterations · ${duration(loop?.maxElapsedMs)}`, "limit"), row("entries", entries, "gate"), row("exits", exits, "gate"), row("safety", `exhausted → ${loop?.exhaustedExitId ?? "unconfigured"} · error → ${loop?.errorExitId ?? "unconfigured"}`, "warning"), row("members", graph ? `${direct ?? 0} direct · ${nested ?? 0} nested regions` : "graph context unavailable", "scope")],
        details: [],
      };
    }
    case "loop-state": {
      const state = cfg.loopState;
      return { headline: `${routingDataTypeKey(state?.valueType ?? "unknown")} · initial → current → next · ≤${bytes(state?.maxBytes ?? 0)}`, rows: [...scoped(), row("owner", nodeName(graph, node.parentLoopId), "scope"), row("value type", routingDataTypeKey(state?.valueType ?? "unknown"), "data"), row("mutation", "initial frozen once · next commits on Next/Continue · break discards proposal", "gate"), row("state bound", `serialized ≤${bytes(state?.maxBytes ?? 0)}`, "limit")], details: [] };
    }
    case "loop-next": return { headline: "close iteration → nearest loop", rows: loopTransferRows(node, graph, "next"), details: [] };
    case "loop-break": return { headline: "named exit from an enclosing loop", rows: loopTransferRows(node, graph, "break"), details: [] };
    case "loop-continue": return { headline: "unwind inner loops → next iteration", rows: loopTransferRows(node, graph, "continue"), details: [] };
    case "loop-plan-builder": {
      const plan = cfg.loopPlan;
      const conditions = plan?.conditions ?? [];
      return {
        headline: `${plan?.purpose || "purpose not set"} · ${conditions.length} conditions · ≤${plan?.maxIterations ?? 0}`,
        rows: [...scoped(), row("template", `${nodeName(graph, plan?.targetLoopId)} · entry ${plan?.entryId || "unconfigured"}`, "scope"), row("bounds", `instance ≤${plan?.maxIterations ?? 0} iterations · ${duration(plan?.maxElapsedMs)} · may only narrow template`, "limit"), row("inputs", "purpose · work-item list · candidate list · typed bindings · condition list may override", "data"), ...conditions.map((condition) => row("predicate", conditionSummary(condition), condition.missing === "error" ? "warning" : "gate"))],
        details: [detail("Default purpose", plan?.purpose || "not configured"), ...conditions.filter((condition) => condition.reason).map((condition) => detail(`${condition.conditionId} purpose`, condition.reason!))],
      };
    }
    case "loop-plan-gate": return { headline: `condition · ${cfg.loopPlanGate?.conditionId || "not selected"}`, rows: [...scoped(), row("source", "connected active loop plan + observed fact + optional evidence", "data"), row("predicate", `condition ${cfg.loopPlanGate?.conditionId || "unconfigured"} from the frozen plan`, "gate"), row("unknown policy", "supplied by that named plan condition", "gate")], details: [] };
    case "compare": return { headline: `A ${cfg.comparison?.operator ?? "equals"} B`, rows: [...scoped(), row("predicate", `A ${cfg.comparison?.operator ?? "equals"} B`, "gate"), row("output", "explicit Boolean", "data")], details: [] };
    case "logic": return { headline: (cfg.logic?.operator ?? "and").toUpperCase(), rows: [...scoped(), row("operator", (cfg.logic?.operator ?? "and").toUpperCase(), "gate"), row("inputs", cfg.logic?.operator === "not" ? "A only" : "A + B", "data")], details: [] };
    case "branch": return { headline: "boolean value → control route", rows: [...scoped(), row("input", "required explicit Boolean", "data"), row("routes", "true · false", "gate")], details: [] };
    case "switch": return { headline: `${(cfg.cases ?? []).length} cases + default`, rows: [...scoped(), row("cases", (cfg.cases ?? []).join(" · ") || "none", "gate"), row("fallback", "default route", "gate")], details: [] };
    case "monitor": return { headline: "records and passes a value", rows: [...scoped(), row("mutation", "none · observes and passes any typed value", "data")], details: [] };
    case "memory-recall": {
      const memory = cfg.memoryRecall;
      return { headline: `${memory?.scope ?? "both"} scope · confidence + evidence`, rows: [...scoped(), row("memory scope", memory?.scope ?? "both", "scope"), row("as-of", "reads durable memory current at this node activation", "data"), row("task kind", memory?.taskKind || "infer from current task", "route"), row("query", memory?.query || "current task context", "data")], details: [] };
    }
    case "model-fit": {
      const fit = cfg.modelFit;
      return { headline: `${fit?.scope ?? "both"} · ${fit?.stage ?? "judge"} · contextual intervals`, rows: [...scoped(), row("memory scope", fit?.scope ?? "both", "scope"), row("as-of", "snapshot freezes memory and competence evidence at activation", "data"), row("work context", `${fit?.stage ?? "judge"} · kind ${fit?.taskKind || "infer"} · category ${fit?.taskCategory || "infer"} · area ${fit?.projectArea || "infer"}`, "route"), row("allowlist", allowlist(fit?.allowedProviders, fit?.allowedModels), "route")], details: [] };
    }
    case "model-map": {
      const map = cfg.modelMap;
      return { headline: `${map?.stage ?? "propose"} · ≤${map?.maxCandidates ?? 4} candidates · ${map?.maxParallel ?? 2} parallel · ${map?.failurePolicy ?? "allow-partial"}`, rows: [...scoped(), row("inputs", "required work subject + typed candidate list", "data"), row("lanes", `${map?.stage ?? "propose"} · read-only · ≤${map?.maxCandidates ?? 4} candidates · ≤${map?.maxParallel ?? 2} concurrent · ${map?.failurePolicy ?? "allow-partial"}`, "limit"), row("execution", `selected provider: ACP except Kimi API legacy · timeout ${cfg.timeoutSec ? `${cfg.timeoutSec}s` : "workspace default"}`, "route"), row("authority", "browser only when task requires it · modifications denied", "authority"), ...toolRows(node)], details: [] };
    }
    case "rubric-examiner": {
      const examiner = cfg.rubricExaminer;
      const selection = examiner?.selection ?? "fixed";
      const selectionRows = selection === "least-cost-qualified"
        ? [row("selection", `least-cost-qualified · stage ${examiner?.stage ?? "judge"} · model-fit input required`, "route"), ...leastCostRows(examiner ?? {}), ...agentExecutionRows(node, { runtime: "acp", permission: "deny", timeout: 600 })]
        : fixedAgentRows(node, false, { runtime: "acp", permission: "deny", timeout: 600 });
      return { headline: `${selection} · ${examiner?.stage ?? "judge"} · pass ≥ ${examiner?.passThreshold ?? 0.8}`, rows: [...scoped(), ...selectionRows, row("gate + inputs", `subject required · evidence optional · model fit ${selection === "least-cost-qualified" ? "required" : "optional"} · candidates optional · pass ≥ ${percent(examiner?.passThreshold, .8)} · malformed/unavailable → ${examiner?.unknownPolicy ?? "route-unknown"}`, "gate")], details: examiner?.rubric ? [detail("Rubric", examiner.rubric)] : [] };
    }
    case "synthesis-judge": {
      const judge = cfg.synthesisJudge;
      const selection = judge?.selection ?? "fixed";
      const fixed = selection === "fixed" && cfg.provider && cfg.model ? ` · ${cfg.provider}/${cfg.model}` : "";
      const selectionRows = selection === "least-cost-qualified"
        ? [row("selection", "least-cost-qualified · judge model-fit input required", "route"), ...leastCostRows(judge ?? {}), ...agentExecutionRows(node, { runtime: "acp", permission: "deny", timeout: 600 })]
        : fixedAgentRows(node, false, { runtime: "acp", permission: "deny", timeout: 600 });
      return { headline: `${selection}${fixed} · pass ≥ ${percent(judge?.passThreshold, .8)} · ${judge?.unknownPolicy ?? "route-unknown"}`, rows: [...scoped(), ...selectionRows, row("gate + inputs", `model-result list required · model fit ${selection === "least-cost-qualified" ? "required" : "optional"} · candidates optional · pass ≥ ${percent(judge?.passThreshold, .8)} · malformed/unavailable → ${judge?.unknownPolicy ?? "route-unknown"}`, "gate")], details: [...(judge?.instruction ? [detail("Synthesis instruction", judge.instruction)] : []), ...(judge?.rubric ? [detail("Rubric", judge.rubric)] : [])] };
    }
    case "model-experiment": {
      const experiment = cfg.modelExperiment;
      return { headline: `${experiment?.mode ?? "auto"} ${experiment?.stage ?? "execute"} · up to ${experiment?.maxCandidates ?? 2} candidates`, rows: [...scoped(), row("policy", `${experiment?.mode ?? "auto"} comparison · stage ${experiment?.stage ?? "execute"}`, "route"), row("threshold", `information value ≥ ${experiment?.minValue ?? .62} · cooldown ${experiment?.cooldownHours ?? 24}h`, "gate"), row("bound", `≤${experiment?.maxCandidates ?? 2} candidates · timeout ${cfg.timeoutSec ? `${cfg.timeoutSec}s` : "workspace default"}`, "limit"), row("authority", "read-only comparison lanes · browser only when task requires it · modifications denied", "authority"), row("runtime", "selected provider: ACP except Kimi API legacy", "route"), ...toolRows(node)], details: [] };
    }
    case "memory-write": {
      const memory = cfg.memoryWrite;
      return { headline: `${memory?.kind ?? "project-note"} · ${memory?.scope ?? "project"}`, rows: [...scoped(), row("memory scope", memory?.scope ?? "project", "scope"), row("record", `${memory?.kind ?? "project-note"} · confidence ${percent(memory?.confidence, .72)}`, "data"), row("tags", memory?.tags?.join(" · ") || "none", "data")], details: memory?.title ? [detail("Title", memory.title)] : [] };
    }
    case "reflection": {
      const reflection = cfg.reflection;
      const fixed = Boolean(reflection?.provider && reflection?.model);
      return { headline: `${reflection?.cadence ?? "when-due"} · every ${reflection?.everyObservations ?? 8} observations`, rows: [...scoped(), row("cadence", `${reflection?.cadence ?? "when-due"} · every ${reflection?.everyObservations ?? 8} observations · write ≤${reflection?.maxEntries ?? 4} entries`, "gate"), row("route", fixed ? `${reflection!.provider}/${reflection!.model} · effort ${reflection?.effort ?? "provider default"}` : "adaptive reflection model", "route"), row("execution", `ACP except Kimi API legacy · timeout ${cfg.timeoutSec ? `${cfg.timeoutSec}s` : "workspace default"} · judge-stage · browser off · modifications denied`, "authority"), ...toolRows(node)], details: [] };
    }
    case "condition": {
      const condition = cfg.condition;
      const source = condition?.signal === "provider-available" ? `${condition.signal}:${condition.provider ?? "unconfigured provider"}` : condition?.signal ?? "complexity";
      return { headline: `${source} ${condition?.operator ?? "equals"} ${condition?.value ?? "true"}`, rows: [...scoped(), row("source", `live ${source}`, "data"), row("predicate", `${condition?.operator ?? "equals"} ${condition?.value ?? "true"}`, "gate"), row("unknown policy", "none · legacy Boolean true/false only", "warning")], details: [] };
    }
    case "classify": return { headline: `${cfg.classes?.length ?? 0} classes · fixed classifier`, rows: [...scoped(), ...classifyRows(node)], details: [] };
    case "adaptive": {
      const experiment = cfg.modelExperiment;
      return { headline: `${cfg.strategy ?? "balanced"} · ${cfg.maxParallel ?? 2} lanes · ${cfg.maxWaves ?? 2} waves`, rows: [...scoped(), row("selection", `${cfg.strategy ?? "balanced"} capability + availability + bounded project evidence`, "route"), row("bounds", `≤${cfg.maxParallel ?? 2} proposals · ≤${cfg.maxWaves ?? 2} waves · ${cfg.independentReview === false ? "independent review off" : "independent review on non-trivial work"}`, "limit"), row("experiment", `${experiment?.mode ?? "auto"} · ${experiment?.stage ?? "execute"} · value ≥ ${experiment?.minValue ?? .62} · cooldown ${experiment?.cooldownHours ?? 24}h · ≤${experiment?.maxCandidates ?? 2}`, "route"), row("execution", `ACP except Kimi API legacy · timeout ${cfg.timeoutSec ?? 1800}s · execute ${cfg.permissionPolicy ?? "ask"} · read-only stages deny · browser ${cfg.browserMode ?? "headless"} when needed`, "authority"), ...toolRows(node)], details: [] };
    }
    case "model": return { headline: cfg.agentProfile ? `${agentProfile?.definition.name ?? "Pinned profile"} · one visible Model lane` : cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model} · connected candidate overrides` : "provider / model / effort from visible candidate edge", rows: [...scoped(), ...profileRows(node, agentProfile), ...fixedAgentRows(node, !cfg.agentProfile || agentProfile?.definition.modelPolicy.mode !== "exact", { runtime: "acp", permission: "ask", timeout: 1800 })], details: [...(agentProfile ? [detail("Profile instructions", agentProfile.definition.instructions), detail("Profile description", agentProfile.definition.description)] : []), ...(cfg.role ? [detail("Node system role", cfg.role)] : [])] };
    case "review": return { headline: cfg.agentProfile ? `${agentProfile?.definition.name ?? "Pinned profile"} · one visible Review lane` : cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model} review · connected candidate overrides` : "reviewer from visible candidate edge", rows: [...scoped(), ...profileRows(node, agentProfile), ...fixedAgentRows(node, !cfg.agentProfile || agentProfile?.definition.modelPolicy.mode !== "exact", { runtime: "acp", permission: "ask", timeout: 1800 })], details: [...(agentProfile ? [detail("Profile instructions", agentProfile.definition.instructions), detail("Profile description", agentProfile.definition.description)] : []), ...(cfg.role ? [detail("Node review role", cfg.role)] : [])] };
    case "fanout": {
      const branches = branchCount(graph, node.id, "out");
      const isolation = cfg.workspaceIsolation ?? "shared";
      const maxParallel = cfg.maxParallel ?? "unconfigured";
      const settlement = cfg.fanoutFailurePolicy === "fail_fast" ? "fail fast · unstarted branches settle as not started" : cfg.fanoutFailurePolicy === "collect_all" ? "collect all branch outcomes before settlement" : "unconfigured · admission blocked";
      return { headline: `${branches ?? "unknown"} branches · ≤${maxParallel} concurrent · ${cfg.fanoutFailurePolicy ?? "policy required"}`, rows: [...scoped(), row("fan-out", `${branches ?? "unknown"} visible control branches · scheduled under one explicit bound`, "route"), row("parallel bound", cfg.maxParallel ? `at most ${cfg.maxParallel} branch${cfg.maxParallel === 1 ? "" : "es"} executing concurrently` : "unconfigured · admission blocked", cfg.maxParallel ? "limit" : "warning"), row("settlement", settlement, cfg.fanoutFailurePolicy ? "route" : "warning"), row("workspace", isolation === "git-worktree" ? "detached Git worktree per branch · creation failure stops that branch; no shared fallback" : "shared writable workspace · concurrent branches can conflict", isolation === "git-worktree" ? "authority" : "warning")], details: [] };
    }
    case "merge": {
      const inputs = branchCount(graph, node.id, "in");
      return { headline: "collect branch outputs", rows: [...scoped(), row("merge", `concatenate ${inputs ?? "unknown"} visible incoming control outputs`, "data"), row("bound", "no node-level branch or byte bound in this graph schema", "warning")], details: [] };
    }
    case "output": return { headline: "final result", rows: [...scoped(), row("boundary", "terminal control result", "scope")], details: [] };
    default: return assertNever(node.type);
  }
}

export const NODE_LEGIBILITY_TYPES = Object.freeze([
  "input", "task-profile", "provider-state", "literal", "typed-list", "list-update", "list-length", "list-select", "list-slice",
  "envelope", "envelope-get", "fact-gate", "verdict-router", "loop-region", "loop-state", "loop-next", "loop-break", "loop-continue",
  "loop-plan-builder", "loop-plan-gate", "compare", "logic", "branch", "switch", "monitor", "memory-recall", "model-fit", "model-map",
  "rubric-examiner", "synthesis-judge", "model-experiment", "memory-write", "reflection", "condition", "classify", "adaptive", "model",
  "review", "fanout", "merge", "output",
] as const satisfies readonly NodeType[]);
