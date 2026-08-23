import { POSTURE_PATCH_KEYS } from "./graphPostures.js";
import {
  ROUTING_NODE_TYPES,
  ROUTING_COMMON_CONFIG_REFERENCE,
  getRoutingConfigReference,
  getRoutingPorts,
  routingDataTypeKey,
} from "./routingLanguage.js";
import type { GraphNode, NodeType } from "./types.js";

function referenceConfig(type: NodeType): GraphNode["config"] {
  if (type === "literal") return { literalType: "text", literalValue: "" };
  if (type === "typed-list") return { typedList: { itemType: "text", items: [] } };
  if (type === "list-update") return { listUpdate: { itemType: "text", operation: "append" } };
  if (type === "list-select") return { listSelect: { itemType: "text", index: 0, missing: "unknown" } };
  if (type === "list-slice") return { listSlice: { itemType: "text", start: 0, count: 1 } };
  if (type === "envelope") return { envelope: { itemType: "text", entries: [] } };
  if (type === "envelope-get") return { envelopeGet: { itemType: "text", key: "key", missing: "unknown" } };
  if (type === "fact-gate") return { factGate: { operator: "equals", missing: "unknown" } };
  if (type === "verdict-router") return { verdictRouter: { facet: "verdict" } };
  if (type === "loop-region") return { loop: { maxIterations: 2, entries: [{ id: "entry", label: "Entry" }], exits: [{ id: "complete", label: "Complete", kind: "complete" }], exhaustedExitId: "complete" } };
  if (type === "loop-state") return { loopState: { valueType: "text", maxBytes: 1024 } };
  if (type === "loop-plan-builder") return { loopPlan: { targetLoopId: "loop", entryId: "entry", purpose: "bounded work", maxIterations: 2, conditions: [] } };
  if (type === "loop-plan-gate") return { loopPlanGate: { conditionId: "condition" } };
  if (type === "compare") return { comparison: { operator: "equals" } };
  if (type === "logic") return { logic: { operator: "and" } };
  if (type === "switch") return { cases: ["case-a", "case-b"] };
  if (type === "provider-state") return { providerState: { provider: "codex" } };
  if (type === "model-fit") return { modelFit: { scope: "both", stage: "plan" } };
  if (type === "model-map") return { modelMap: { stage: "plan", maxCandidates: 3, maxParallel: 3, failurePolicy: "allow-partial" } };
  if (type === "rubric-examiner") return { rubricExaminer: { selection: "least-cost-qualified", stage: "judge", rubric: "Evidence-backed correctness.", passThreshold: 0.7, unknownPolicy: "route-unknown" } };
  if (type === "synthesis-judge") return { synthesisJudge: { selection: "least-cost-qualified", rubric: "Evidence-backed synthesis.", instruction: "Synthesize the supplied results.", passThreshold: 0.7, unknownPolicy: "route-unknown" } };
  if (type === "fanout") return { maxParallel: 2, fanoutFailurePolicy: "collect_all" };
  return {};
}

/** Canonical bounded fixture used to ask the live port catalog about a node type. */
export function routingLanguageReferenceNode(type: NodeType): GraphNode {
  return { id: `reference-${type}`, type, label: type, config: referenceConfig(type), position: { x: 0, y: 0 } };
}

export interface FlowLanguageReferenceStructure {
  commonConfig: Array<{ path: string; rule: string }>;
  nodeTypes: Array<{
    type: NodeType;
    ports: Array<{ id: string; direction: "input" | "output"; channel: "control" | "data"; dataType: string; required: boolean; maxConnections?: number }>;
    config: Array<{ path: string; rule: string }>;
  }>;
  posturePatchKeys: string[];
  edgeRules: string[];
  limits: string[];
}

/** Machine-readable companion used by drift tests and prompt rendering. */
export function routingLanguageReferenceStructure(): FlowLanguageReferenceStructure {
  return {
    commonConfig: ROUTING_COMMON_CONFIG_REFERENCE.map((field) => ({ ...field })),
    nodeTypes: ROUTING_NODE_TYPES.map((type) => {
      const node = routingLanguageReferenceNode(type);
      return {
        type,
        ports: getRoutingPorts(node).map((port) => ({
          id: port.id ?? "default",
          direction: port.direction,
          channel: port.channel,
          dataType: routingDataTypeKey(port.dataType),
          required: port.required === true,
          ...(port.maxConnections === undefined ? {} : { maxConnections: port.maxConnections }),
        })),
        config: getRoutingConfigReference(type).map((field) => ({ ...field })),
      };
    }),
    posturePatchKeys: [...POSTURE_PATCH_KEYS].sort(),
    edgeRules: [
      "Every edge names existing source and target nodes and an actual source/target port.",
      "Control and data channels never connect to one another; data types must be compatible.",
      "A required data input has one writer; all data inputs are single-writer even when control inputs accept multiple routes.",
      "Ordinary control outputs select at most one route. Intentional parallelism uses Fan-out and an explicit settlement policy.",
      "Legacy control cycles are rejected. Repetition uses languageVersion 2 Loop Regions with named entries/exits and finite bounds.",
    ],
    limits: [
      "Graph maxControlSteps is compiler-enforced (default 10000).",
      "Graph maxLoopDepth is compiler-enforced (default 8).",
      "Node-specific collection, prompt, candidate, parallelism, state, and iteration bounds are listed below.",
    ],
  };
}

/** Canonical bounded, prompt-sized routing-language documentation. */
export function describeRoutingLanguage(): string {
  const reference = routingLanguageReferenceStructure();
  const nodeSections = reference.nodeTypes.map((node) => {
    const ports = node.ports.length === 0
      ? "- ports: none"
      : node.ports.map((port) => `- ${port.direction} ${port.channel} \`${port.id}\`: \`${port.dataType}\`${port.required ? " (required)" : ""}${port.maxConnections ? ` (max ${port.maxConnections})` : ""}`).join("\n");
    const config = node.config.length === 0
      ? "- config: none"
      : node.config.map((field) => `- config \`${field.path}\`: ${field.rule}`).join("\n");
    return `### ${node.type}\n${ports}\n${config}`;
  }).join("\n\n");
  const markdown = [
    "# SpagheDAG routing language reference",
    "Generated from the runtime node/port catalog, validator-owned config reference, compiler rules, and posture allowlist.",
    "## Edge and region rules",
    ...reference.edgeRules.map((rule) => `- ${rule}`),
    "## Hard limits",
    ...reference.limits.map((rule) => `- ${rule}`),
    "## Common node configuration",
    ...reference.commonConfig.map((field) => `- config \`${field.path}\`: ${field.rule}`),
    "## Machine-tunable posture keys",
    ...reference.posturePatchKeys.map((key) => `- \`${key}\``),
    "Provider/model pins, permissionPolicy, and runtime are never machine-tunable.",
    "## Node catalog",
    nodeSections,
  ].join("\n\n");
  return Buffer.byteLength(markdown, "utf8") <= 96 * 1024
    ? markdown
    : `${markdown.slice(0, 95 * 1024)}\n\n[reference truncated at host bound]`;
}
