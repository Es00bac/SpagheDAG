// Graph editor: React Flow canvas + palette + inspector + toolbar
import { MissionView, deriveMissionStages } from "./MissionView";
// (templates / saved graphs / save / delete / rename / run).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addEdge,
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type IsValidConnection,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import * as api from "../api";
import {
  graphFromFlow,
  graphToFlow,
  makeNode,
  nextId,
  slugify,
  toFlowNode,
  type AppEdge,
  type AppNode,
} from "../graph";
import type { AgentProfileCatalog, AgentProfileCatalogEntry, AgentProfileRevisionResource, FlowEvolutionView, Graph, GraphEdge, GraphNode, NodeType, ProviderInfo, TaskAgentProfileCatalogView } from "../types";
import {
  inferConnectionChannel,
  validateGraphConnection,
  validateRoutingGraph,
  type GraphDiagnostic,
} from "../routingLanguage";
import { edgeTypes } from "./KindEdge";
import { nodeTypes } from "./nodes";
import { Inspector } from "./Inspector";
import { Palette, AGENT_PROFILE_DRAG_MIME, NODE_DRAG_MIME } from "./Palette";
import { RuntimePathPanel } from "./RuntimePathPanel";
import { DirectPanel } from "./DirectPanel";
import { FlowEvolutionPanel } from "./FlowEvolutionPanel";
import { WorkflowBrief, WorkflowGallery, workflowStageNodeIds } from "./WorkflowBrief";
import type { RuntimeGraphProjection } from "../runtimeGraph";
import { RuntimeNodeInspector } from "./RuntimeNodeInspector";
import { describeNodeLegibility } from "../nodeLegibility";
import {
  authoredFlowNodes,
  displayFlowNode,
  displayFlowNodes,
  NODE_LEGIBILITY_LAYOUT,
} from "../nodeDisplayLayout";
import { setWorkspacePanel, transitionWorkspacePanel, type WorkspacePanelState } from "../workspacePanels";
import { agentProfileNodeIssues, agentProfileRevisionKey, configureAgentProfileLaneNode, frozenProfileForBinding, resolveAgentProfileRevision } from "../agentProfiles";

const COMPACT_WORKSPACE_QUERY = "(max-width: 650px)";

interface GraphEditorProps {
  providers: ProviderInfo[];
  active: boolean;
  maxExtensionArgumentBytes?: number;
  onRun: (graph: Graph) => void;
  onDirectRun: (graph: Graph, prompt: string) => void;
  runtimeProjection?: RuntimeGraphProjection;
}

function starterGraph(): Graph {
  return {
    id: "",
    name: "Untitled adaptive workflow",
    nodes: [
      { id: "n-in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
      {
        id: "work",
        type: "adaptive",
        label: "Adaptive execution",
        config: { runtime: "acp", permissionPolicy: "ask", browserMode: "headless", strategy: "balanced", maxParallel: 2, maxWaves: 2, independentReview: true, modelExperiment: { mode: "auto", stage: "execute", maxCandidates: 2, minValue: 0.62, cooldownHours: 24 }, timeoutSec: 1800 },
        position: { x: 0, y: 210 },
      },
      { id: "reflect", type: "reflection", label: "Reflect when due", config: { reflection: { cadence: "when-due", everyObservations: 12, maxEntries: 3 } }, position: { x: 0, y: 450 } },
      { id: "n-out", type: "output", label: "Result", config: {}, position: { x: 0, y: 650 } },
    ],
    edges: [
      { id: "control-entry", from: "n-in", to: "work", kind: "success", channel: "control", dataType: "control" },
      { id: "control-work-reflect", from: "work", to: "reflect", kind: "success", channel: "control", dataType: "control" },
      { id: "control-reflect-out", from: "reflect", to: "n-out", kind: "success", channel: "control", dataType: "control" },
    ],
  };
}

function decorateFlowNodes(baseNodes: AppNode[], graph: Graph, runtime?: RuntimeGraphProjection, selectedNodeId?: string | null, catalog?: AgentProfileCatalog, taskCatalog?: TaskAgentProfileCatalogView, historical?: ReadonlyMap<string, AgentProfileRevisionResource>): AppNode[] {
  const graphNodes = new Map(baseNodes.map((candidate) => [candidate.id, candidate.data.node] as const));
  const breadcrumb = (node: GraphNode): string[] => {
    const result: string[] = [];
    const seen = new Set<string>();
    let cursor = node.parentLoopId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const parent = graphNodes.get(cursor);
      if (!parent) break;
      result.unshift(parent.label);
      cursor = parent.parentLoopId;
    }
    return result;
  };
  return baseNodes.map((candidate) => ({
    ...candidate,
    ...(selectedNodeId !== undefined ? { selected: candidate.id === selectedNodeId } : {}),
    data: {
      ...candidate.data,
      directMemberCount: candidate.data.node.type === "loop-region" ? baseNodes.filter((item) => item.data.node.parentLoopId === candidate.id).length : undefined,
      nestedLoopCount: candidate.data.node.type === "loop-region" ? baseNodes.filter((item) => item.data.node.type === "loop-region" && item.data.node.parentLoopId === candidate.id).length : undefined,
      scopeBreadcrumb: breadcrumb(candidate.data.node),
      legibility: describeNodeLegibility(candidate.data.node, graph, taskCatalog
        ? frozenProfileForBinding(taskCatalog, candidate.id)?.profile
        : resolveAgentProfileRevision(catalog, candidate.data.node.config.agentProfile, historical)),
      ...(runtime ? { runtime: runtime.nodes[candidate.id] } : {}),
    },
  }));
}

function GraphEditorInner({ providers, active, maxExtensionArgumentBytes, onRun, onDirectRun, runtimeProjection }: GraphEditorProps) {
  const rf = useReactFlow();
  const [cardView, setCardView] = useState(true);
  const [meta, setMeta] = useState<Pick<Graph, "id" | "name" | "builtin" | "preset" | "postures" | "languageVersion" | "limits" | "projectId" | "evolutionStatus" | "evolutionExempt" | "sourceGraphId">>({
    id: "",
    name: "Untitled",
  });
  const [nodes, setNodes, onNodesChange] = useNodesState<AppNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<AppEdge>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [templates, setTemplates] = useState<Graph[]>([]);
  const [savedGraphs, setSavedGraphs] = useState<Graph[]>([]);
  const [agentProfileCatalog, setAgentProfileCatalog] = useState<AgentProfileCatalog>();
  const [agentProfileRevisions, setAgentProfileRevisions] = useState<Map<string, AgentProfileRevisionResource>>(new Map());
  const [agentProfileError, setAgentProfileError] = useState("");
  const [status, setStatus] = useState<string>("");
  const [showDirect, setShowDirect] = useState(false);
  const [showPromptDesigner, setShowPromptDesigner] = useState(false);
  const [designerPrompt, setDesignerPrompt] = useState("");
  const [designerBusy, setDesignerBusy] = useState(false);
  const [evolutionView, setEvolutionView] = useState<FlowEvolutionView>();
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showTemplates, setShowTemplates] = useState(true);
  const [compactPanels, setCompactPanels] = useState<boolean>(() => window.matchMedia(COMPACT_WORKSPACE_QUERY).matches);
  const [panels, setPanels] = useState<WorkspacePanelState>(() => (
    window.matchMedia(COMPACT_WORKSPACE_QUERY).matches ? { library: false, inspector: false } : { library: true, inspector: false }
  ));
  const showLibrary = panels.library;
  const showInspector = panels.inspector;
  const setShowLibrary = useCallback(
    (open: boolean) => setPanels((current) => setWorkspacePanel(current, "library", open, compactPanels)),
    [compactPanels],
  );
  const setShowInspector = useCallback(
    (open: boolean) => setPanels((current) => setWorkspacePanel(current, "inspector", open, compactPanels)),
    [compactPanels],
  );
  const libraryToggleRef = useRef<HTMLButtonElement>(null);
  const inspectorToggleRef = useRef<HTMLButtonElement>(null);
  const libraryPanelRef = useRef<HTMLDivElement>(null);
  const inspectorPanelRef = useRef<HTMLDivElement>(null);
  const libraryCloseRef = useRef<HTMLButtonElement>(null);
  const inspectorCloseRef = useRef<HTMLButtonElement>(null);
  const [focusedStage, setFocusedStage] = useState<number>();
  const [sourceTemplateId, setSourceTemplateId] = useState<string>("");
  const [viewMode, setViewMode] = useState<"draft" | "live">("draft");
  const lastRuntimeTaskId = useRef<string>();

  useEffect(() => {
    const mql = window.matchMedia(COMPACT_WORKSPACE_QUERY);
    const handleChange = (event: MediaQueryListEvent) => {
      setCompactPanels(event.matches);
      if (event.matches) setPanels({ library: false, inspector: false });
    };
    mql.addEventListener("change", handleChange);
    return () => mql.removeEventListener("change", handleChange);
  }, []);

  const refreshAgentProfiles = useCallback(async () => {
    const projectId = window.localStorage.getItem("spaghedag.project") || undefined;
    try {
      setAgentProfileCatalog(await api.getAgentProfileCatalog(projectId));
      setAgentProfileError("");
    } catch (error) {
      setAgentProfileCatalog(undefined);
      setAgentProfileError((error as Error).message);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refreshAgentProfiles();
    const refresh = () => void refreshAgentProfiles();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, refreshAgentProfiles]);

  useEffect(() => {
    if (!compactPanels) return;
    if (showLibrary) libraryCloseRef.current?.focus();
    else if (showInspector) inspectorCloseRef.current?.focus();
  }, [compactPanels, showLibrary, showInspector]);

  useEffect(() => {
    if (!compactPanels || (!showLibrary && !showInspector)) return;
    const activePanelRef = showLibrary ? libraryPanelRef : inspectorPanelRef;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (showLibrary) {
          setShowLibrary(false);
          libraryToggleRef.current?.focus();
        } else if (showInspector) {
          setShowInspector(false);
          inspectorToggleRef.current?.focus();
        }
        return;
      }
      if (event.key === "Tab") {
        const container = activePanelRef.current;
        if (!container) return;
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((element) => element.offsetParent !== null);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const activeElement = document.activeElement as HTMLElement | null;
        const inContainer = Boolean(activeElement && container.contains(activeElement));
        if (event.shiftKey) {
          if (!inContainer || activeElement === first) {
            event.preventDefault();
            last.focus();
          }
        } else if (!inContainer || activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [compactPanels, showLibrary, showInspector, setShowLibrary, setShowInspector]);

  useEffect(() => {
    if (!runtimeProjection || runtimeProjection.taskId === lastRuntimeTaskId.current) return;
    lastRuntimeTaskId.current = runtimeProjection.taskId;
    setViewMode("live");
    setSelectedNodeId(runtimeProjection.activeNodeIds.at(-1) ?? null);
    setSelectedEdgeId(null);
  }, [runtimeProjection]);

  // Load the starter canvas plus template/saved-graph lists on mount.
  useEffect(() => {
    loadGraph(starterGraph(), false);
    api
      .getTemplates()
      .then((items) => {
        setTemplates(items);
        const initial = items.find((item) => item.id === "adaptive-whiffletree")
          ?? items.find((item) => item.id === "adaptive-long-horizon")
          ?? items[0];
        if (initial) loadGraph(initial, true);
      })
      .catch((e: Error) => setStatus(`templates: ${e.message}`));
    refreshGraphs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshGraphs = useCallback(() => {
    api
      .getGraphs()
      .then(setSavedGraphs)
      .catch((e: Error) => setStatus(`graphs: ${e.message}`));
  }, []);

  useEffect(() => {
    if (active) refreshGraphs();
  }, [active, refreshGraphs]);

  const loadGraph = useCallback(
    (graph: Graph, asCopy: boolean) => {
      const flow = graphToFlow(graph);
      setNodes(displayFlowNodes(flow.nodes));
      setEdges(flow.edges);
      setMeta(
        asCopy
          ? { id: "", name: `${graph.name} · Custom`, preset: graph.preset, postures: graph.postures, languageVersion: graph.languageVersion, limits: graph.limits, sourceGraphId: graph.sourceGraphId ?? graph.id }
          : {
              id: graph.id,
              name: graph.name,
              builtin: graph.builtin,
              preset: graph.preset,
              postures: graph.postures,
              languageVersion: graph.languageVersion,
              limits: graph.limits,
              projectId: graph.projectId,
              evolutionStatus: graph.evolutionStatus,
              evolutionExempt: graph.evolutionExempt,
              sourceGraphId: graph.sourceGraphId,
            },
      );
      setSourceTemplateId(asCopy && graph.builtin ? graph.id : "");
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setShowInspector(false);
      setFocusedStage(undefined);
      window.setTimeout(() => void rf.fitView({ padding: 0.2 }), 50);
    },
    [rf, setNodes, setEdges],
  );

  const currentGraph = useCallback((): Graph => {
    return graphFromFlow(authoredFlowNodes(nodes), edges, {
      id: meta.id || slugify(meta.name),
      name: meta.name,
      builtin: meta.builtin,
      preset: meta.preset,
      postures: meta.postures,
      languageVersion: meta.languageVersion,
      limits: meta.limits,
      projectId: meta.projectId,
      evolutionStatus: meta.evolutionStatus,
      evolutionExempt: meta.evolutionExempt,
      sourceGraphId: meta.sourceGraphId,
    });
  }, [nodes, edges, meta]);

  // Card presentation is derivable only when the loaded preset declares its
  // stage groups; the wiring view stays one click away and remains the truth.
  const missionAvailable = Boolean(
    meta.preset?.stageNodeIds?.length && deriveMissionStages(currentGraph())?.length,
  );

  const contractForConnection = useCallback((conn: Connection) => {
    if (!conn.source || !conn.target) return undefined;
    const source = nodes.find((item) => item.id === conn.source)?.data.node;
    const target = nodes.find((item) => item.id === conn.target)?.data.node;
    if (!source || !target) return undefined;
    const channel = inferConnectionChannel(source, conn.sourceHandle, target, conn.targetHandle);
    if (!channel) return undefined;
    const graph = graphFromFlow(authoredFlowNodes(nodes), edges, { id: meta.id || "draft", name: meta.name, languageVersion: meta.languageVersion, limits: meta.limits });
    const candidate: GraphEdge = {
      id: "__candidate__",
      from: conn.source,
      to: conn.target,
      kind: "success",
      channel,
      ...(conn.sourceHandle ? { sourceHandle: conn.sourceHandle } : {}),
      ...(conn.targetHandle ? { targetHandle: conn.targetHandle } : {}),
    };
    return { candidate, contract: validateGraphConnection(graph, candidate) };
  }, [edges, meta.id, meta.languageVersion, meta.limits, meta.name, nodes]);

  const isValidConnection = useCallback<IsValidConnection>((connection) => {
    return contractForConnection(connection as Connection)?.contract.valid === true;
  }, [contractForConnection]);

  const onConnect = useCallback((conn: Connection) => {
    const result = contractForConnection(conn);
    if (!result?.contract.valid) {
      setStatus(result?.contract.reason ?? "Those ports are not compatible");
      return;
    }
    setEdges((current) => addEdge({
      ...conn,
      id: nextId("e"),
      type: "kind",
      data: {
        kind: "success",
        channel: result.contract.channel,
        dataType: result.contract.dataType,
        ...(conn.sourceHandle ? { label: conn.sourceHandle } : {}),
        valid: true,
      },
    }, current));
  }, [contractForConnection, setEdges]);

  const onSelectionChange = useCallback(
    ({ nodes: sn, edges: se }: { nodes: AppNode[]; edges: AppEdge[] }) => {
      setSelectedNodeId(sn[0]?.id ?? null);
      setSelectedEdgeId(se[0]?.id ?? null);
      if (sn.length > 0 || se.length > 0) setShowInspector(true);
      setFocusedStage(undefined);
    },
    [],
  );

  const addNodeOfType = useCallback(
    (type: NodeType, position?: { x: number; y: number }) => {
      const visibleCenter = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
      const rootNodes = nodes.filter((candidate) => !candidate.parentId);
      const rightEdge = rootNodes.reduce((maximum, candidate) => Math.max(maximum, candidate.position.x + (candidate.measured?.width ?? candidate.data.node.size?.width ?? 280)), visibleCenter.x);
      const pos = position ?? (type === "loop-region" ? { x: rightEdge + 100, y: Math.max(40, visibleCenter.y - 210) } : visibleCenter);
      const node = displayFlowNode(toFlowNode(makeNode(type, pos)));
      if (type === "fact-gate" || type === "verdict-router" || type.startsWith("loop-")) {
        setMeta((current) => ({
          ...current,
          languageVersion: 2,
          limits: current.limits ?? { maxControlSteps: 10_000, maxLoopDepth: 8 },
        }));
      }
      setNodes((nds) => [...nds.map((candidate) => ({ ...candidate, selected: false })), { ...node, selected: true }]);
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
      setShowInspector(true);
      if (type === "loop-region" && !position) {
        window.setTimeout(() => void rf.setCenter(
          pos.x + (300 * NODE_LEGIBILITY_LAYOUT.x),
          pos.y + (210 * NODE_LEGIBILITY_LAYOUT.y),
          { zoom: 0.72, duration: 350 },
        ), 25);
      }
    },
    [nodes, rf, setNodes],
  );

  const addAgentProfileLane = useCallback((entry: AgentProfileCatalogEntry, type: "model" | "review", position?: { x: number; y: number }) => {
    const visibleCenter = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const node = configureAgentProfileLaneNode(makeNode(type, position ?? visibleCenter), entry);
    const flow = displayFlowNode(toFlowNode(node));
    setNodes((current) => [...current.map((candidate) => ({ ...candidate, selected: false })), { ...flow, selected: true }]);
    setSelectedNodeId(node.id);
    setSelectedEdgeId(null);
    setShowInspector(true);
    setStatus(`added exactly one visible ${type === "model" ? "Model" : "Review"} lane pinned to ${entry.revision.definition.name} · ${entry.currentRevisionId}`);
  }, [rf, setNodes]);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      const profilePayload = e.dataTransfer.getData(AGENT_PROFILE_DRAG_MIME);
      if (profilePayload) {
        e.preventDefault();
        try {
          const parsed = JSON.parse(profilePayload) as { profileId?: string; revisionId?: string; definitionDigest?: string; type?: string };
          const entry = agentProfileCatalog?.entries.find((candidate) => candidate.profileId === parsed.profileId && candidate.currentRevisionId === parsed.revisionId && candidate.revision.definitionDigest === parsed.definitionDigest);
          if (!entry || (parsed.type !== "model" && parsed.type !== "review")) throw new Error("The dragged profile revision is no longer the current eligible catalog entry.");
          addAgentProfileLane(entry, parsed.type, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
        } catch (error) { setStatus(`profile drop rejected: ${(error as Error).message}`); }
        return;
      }
      const type = e.dataTransfer.getData(NODE_DRAG_MIME) as NodeType | "";
      if (!type) return;
      e.preventDefault();
      addNodeOfType(type, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
    },
    [addAgentProfileLane, addNodeOfType, agentProfileCatalog, rf],
  );

  const updateNode = useCallback(
    (id: string, patch: Partial<GraphNode>) =>
      setNodes((nds) => {
        const byId = new Map(nds.map((candidate) => [candidate.id, candidate] as const));
        const absolutePosition = (candidate: AppNode): { x: number; y: number } => {
          let x = candidate.position.x;
          let y = candidate.position.y;
          let parentId = candidate.parentId;
          const seen = new Set<string>();
          while (parentId && !seen.has(parentId)) {
            seen.add(parentId);
            const parent = byId.get(parentId);
            if (!parent) break;
            x += parent.position.x;
            y += parent.position.y;
            parentId = parent.parentId;
          }
          return { x, y };
        };
        return nds.map((n) => {
          if (n.id !== id) return n;
          const nextNode = { ...n.data.node, ...patch };
          if (!("parentLoopId" in patch)) return { ...n, data: { node: nextNode } };
          const absolute = absolutePosition(n);
          const nextParent = patch.parentLoopId ? byId.get(patch.parentLoopId) : undefined;
          const parentAbsolute = nextParent ? absolutePosition(nextParent) : { x: 0, y: 0 };
          return {
            ...n,
            ...(patch.parentLoopId ? { parentId: patch.parentLoopId, extent: undefined, expandParent: false } : { parentId: undefined, extent: undefined, expandParent: undefined }),
            position: patch.parentLoopId
              ? { x: Math.max(40, absolute.x - parentAbsolute.x), y: Math.max(150, absolute.y - parentAbsolute.y) }
              : absolute,
            data: { node: nextNode },
          };
        });
      }),
    [setNodes],
  );

  const updateConfig = useCallback(
    (id: string, patch: Partial<GraphNode["config"]>) =>
      setNodes((nds) =>
        nds.map((n) =>
          n.id === id
            ? {
                ...n,
                data: {
                  node: { ...n.data.node, config: { ...n.data.node.config, ...patch } },
                },
              }
            : n,
        ),
      ),
    [setNodes],
  );

  const updateEdge = useCallback(
    (id: string, patch: Partial<GraphEdge>) =>
      setEdges((eds) =>
        eds.map((e) => {
          if (e.id !== id) return e;
          const data = {
            kind: e.data?.kind ?? ("success" as const),
            channel: e.data?.channel ?? ("control" as const),
            dataType: e.data?.dataType ?? ("control" as const),
            label: e.data?.label,
            valid: e.data?.valid,
            reason: e.data?.reason,
          };
          if (patch.kind) data.kind = patch.kind;
          if ("label" in patch) data.label = patch.label;
          return { ...e, data };
        }),
      ),
    [setEdges],
  );

  const deleteNode = useCallback(
    (id: string) => {
      const target = nodes.find((candidate) => candidate.id === id)?.data.node;
      if (target?.type === "loop-region") {
        const members = nodes.filter((candidate) => candidate.data.node.parentLoopId === id);
        const transfers = edges.filter((edge) => edge.target === id && ["loop-next", "loop-break", "loop-continue"].includes(nodes.find((candidate) => candidate.id === edge.source)?.data.node.type ?? ""));
        if (members.length || transfers.length) {
          setStatus(`cannot delete ${target.label}: move ${members.length} direct members and retarget ${transfers.length} loop transfers first`);
          return;
        }
      }
      setNodes((nds) => nds.filter((n) => n.id !== id));
      setEdges((eds) => eds.filter((e) => e.source !== id && e.target !== id));
      setSelectedNodeId(null);
    },
    [edges, nodes, setNodes, setEdges],
  );

  const deleteEdge = useCallback(
    (id: string) => {
      setEdges((eds) => eds.filter((e) => e.id !== id));
      setSelectedEdgeId(null);
    },
    [setEdges],
  );

  const onSave = useCallback(async () => {
    const graph = currentGraph();
    try {
      await api.saveGraph(graph);
      setMeta((m) => ({ ...m, id: graph.id, builtin: false }));
      setSourceTemplateId("");
      setStatus(`saved "${graph.name}" as ${graph.id}`);
      refreshGraphs();
    } catch (e) {
      setStatus(`save failed: ${(e as Error).message}`);
    }
  }, [currentGraph, refreshGraphs]);

  const onDelete = useCallback(async () => {
    if (!meta.id) return;
    try {
      await api.deleteGraph(meta.id);
      setStatus(`deleted ${meta.id}`);
      loadGraph(starterGraph(), false);
      refreshGraphs();
    } catch (e) {
      setStatus(`delete failed: ${(e as Error).message}`);
    }
  }, [meta.id, loadGraph, refreshGraphs]);

  const compiledGraph = useMemo(() => graphFromFlow(authoredFlowNodes(nodes), edges, {
    id: meta.id || slugify(meta.name),
    name: meta.name,
    builtin: meta.builtin,
    preset: meta.preset,
    postures: meta.postures,
    languageVersion: meta.languageVersion,
    limits: meta.limits,
    projectId: meta.projectId,
    evolutionStatus: meta.evolutionStatus,
    evolutionExempt: meta.evolutionExempt,
    sourceGraphId: meta.sourceGraphId,
  }), [edges, meta, nodes]);
  const evolutionGraph = useMemo(
    () => (sourceTemplateId ? templates.find((graph) => graph.id === sourceTemplateId) : undefined) ?? compiledGraph,
    [compiledGraph, sourceTemplateId, templates],
  );
  useEffect(() => setEvolutionView(undefined), [evolutionGraph.id]);
  useEffect(() => {
    if (!agentProfileCatalog) {
      setAgentProfileRevisions(new Map());
      return;
    }
    const projectId = window.localStorage.getItem("spaghedag.project") || undefined;
    const exactReferences = [...new Map(compiledGraph.nodes
      .map((node) => node.config.agentProfile)
      .filter((reference): reference is NonNullable<GraphNode["config"]["agentProfile"]> => Boolean(reference))
      .map((reference) => [agentProfileRevisionKey(reference), reference])).values()];
    let cancelled = false;
    void Promise.all(exactReferences.map(async (reference) => {
      const current = agentProfileCatalog.entries.find((entry) => entry.profileId === reference.profileId)?.revision;
      if (current?.revisionId === reference.revisionId && current.definitionDigest === reference.definitionDigest) return undefined;
      try {
        return [agentProfileRevisionKey(reference), await api.getAgentProfileRevision(reference.profileId, reference.revisionId, projectId)] as const;
      } catch {
        return undefined;
      }
    })).then((loaded) => {
      if (!cancelled) setAgentProfileRevisions(new Map(loaded.filter((item): item is readonly [string, AgentProfileRevisionResource] => Boolean(item))));
    });
    return () => { cancelled = true; };
  }, [agentProfileCatalog, compiledGraph.nodes]);
  const liveFlow = useMemo(() => {
    if (!runtimeProjection) return undefined;
    const flow = graphToFlow(runtimeProjection.graph);
    return { ...flow, nodes: displayFlowNodes(flow.nodes) };
  }, [runtimeProjection]);
  const displayGraph = viewMode === "live" && runtimeProjection ? runtimeProjection.graph : compiledGraph;
  const diagnostics = useMemo(() => {
    const base = validateRoutingGraph(displayGraph, { maxExtensionArgumentBytes });
    if (viewMode === "live" && runtimeProjection) return base;
    const profileDiagnostics: GraphDiagnostic[] = displayGraph.nodes.flatMap((node) => agentProfileNodeIssues(node, displayGraph, agentProfileCatalog, agentProfileRevisions).map((message) => ({
      severity: /not structurally control-reachable/i.test(message) ? "warning" as const : "error" as const,
      code: /not structurally control-reachable/i.test(message) ? "agent-profile-unreachable" : "agent-profile-binding",
      message: `${node.label}: ${message}`,
      nodeId: node.id,
    })));
    return [...base, ...profileDiagnostics];
  }, [agentProfileCatalog, agentProfileRevisions, displayGraph, maxExtensionArgumentBytes, runtimeProjection, viewMode]);
  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  const warningCount = diagnostics.filter((item) => item.severity === "warning").length;
  const renderedEdges = useMemo(() => edges.map((edge) => {
    const contractEdge = compiledGraph.edges.find((candidate) => candidate.id === edge.id);
    if (!contractEdge) return edge;
    const contract = validateGraphConnection(compiledGraph, contractEdge);
    return {
      ...edge,
      data: {
        ...edge.data!,
        channel: contract.channel,
        dataType: contract.dataType,
        valid: contract.valid,
        reason: contract.reason,
      },
    };
  }), [compiledGraph, edges]);
  const renderedNodes = useMemo(() => decorateFlowNodes(nodes, compiledGraph, undefined, undefined, agentProfileCatalog, undefined, agentProfileRevisions), [agentProfileCatalog, agentProfileRevisions, compiledGraph, nodes]);
  const liveRenderedNodes = useMemo(() => runtimeProjection && liveFlow
    ? decorateFlowNodes(liveFlow.nodes, runtimeProjection.graph, runtimeProjection, selectedNodeId, undefined, runtimeProjection.agentProfiles)
    : [], [liveFlow, runtimeProjection, selectedNodeId]);
  const liveRenderedEdges = useMemo(() => runtimeProjection && liveFlow
    ? liveFlow.edges.map((edge) => ({ ...edge, selected: edge.id === selectedEdgeId, data: { ...edge.data!, runtime: runtimeProjection.edges[edge.id] } }))
    : [], [liveFlow, runtimeProjection, selectedEdgeId]);
  const displayNodes = viewMode === "live" && runtimeProjection ? liveRenderedNodes : renderedNodes;
  const displayEdges = viewMode === "live" && runtimeProjection ? liveRenderedEdges : renderedEdges;
  const selectedNode = displayNodes.find((candidate) => candidate.id === selectedNodeId) ?? null;
  const selectedEdge = displayEdges.find((candidate) => candidate.id === selectedEdgeId) ?? null;
  const liveMode = viewMode === "live" && Boolean(runtimeProjection);

  const focusRuntimeElement = useCallback((attribute: "data-runtime-node-id" | "data-runtime-path-node-id", nodeId: string): void => {
    const element = Array.from(document.querySelectorAll<HTMLElement>(`[${attribute}]`))
      .find((candidate) => candidate.getAttribute(attribute) === nodeId);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  const selectLiveNode = useCallback((nodeId: string, focus: "canvas" | "path" | "none" = "none") => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
    setShowInspector(true);
    const target = displayNodes.find((candidate) => candidate.id === nodeId);
    if (focus === "canvas" && target) {
      void rf.fitView({ nodes: [target], padding: .55, maxZoom: 1, duration: 240 });
      window.setTimeout(() => focusRuntimeElement("data-runtime-node-id", nodeId), 260);
    } else if (focus === "path") {
      setShowLibrary(true);
      window.setTimeout(() => focusRuntimeElement("data-runtime-path-node-id", nodeId), 20);
    }
  }, [displayNodes, focusRuntimeElement, rf]);

  useEffect(() => {
    if (!liveMode || !selectedNodeId) return;
    const element = Array.from(document.querySelectorAll<HTMLElement>("[data-runtime-path-node-id]"))
      .find((candidate) => candidate.dataset.runtimePathNodeId === selectedNodeId);
    element?.scrollIntoView({ block: "nearest" });
  }, [liveMode, selectedNodeId]);

  const focusStage = useCallback((stageIndex: number) => {
    const ids = workflowStageNodeIds(displayGraph, stageIndex);
    const targets = displayNodes.filter((candidate) => ids.includes(candidate.id));
    if (targets.length === 0) return;
    setFocusedStage(stageIndex);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setShowLibrary(false);
    setShowInspector(false);
    window.setTimeout(() => void rf.fitView({ nodes: targets, padding: .34, maxZoom: .82, duration: 320 }), 20);
  }, [displayGraph, displayNodes, rf]);

  useEffect(() => {
    if (!active || displayNodes.length === 0) return;
    const timer = window.setTimeout(() => void rf.fitView({ padding: viewMode === "live" ? .14 : .25 }), 80);
    return () => window.clearTimeout(timer);
  }, [active, displayGraph.id, displayNodes.length, rf, viewMode]);
  return (
    <div className={`editor${liveMode ? " editor-live" : " editor-draft"}`}>
      <div className="toolbar">
        <div className="flow-view-mode" role="tablist" aria-label="Workflow view">
          <button type="button" role="tab" aria-selected={!liveMode} className={!liveMode ? "active" : ""} onClick={() => setViewMode("draft")}>Draft</button>
          <button type="button" role="tab" aria-selected={liveMode} className={liveMode ? "active" : ""} disabled={!runtimeProjection} onClick={() => setViewMode("live")}>Live task{runtimeProjection ? ` · ${runtimeProjection.activeNodeIds.length}` : ""}</button>
          {!liveMode && missionAvailable && (
            <button
              type="button"
              aria-pressed={cardView}
              className={cardView ? "active" : ""}
              onClick={() => setCardView((value) => !value)}
              title="Toggle between stage cards and full wiring"
            >
              {cardView ? "Cards" : "Wiring"}
            </button>
          )}
        </div>
        <input
          className="graph-name"
          value={liveMode ? displayGraph.name : meta.name}
          readOnly={liveMode}
          onChange={(e) => setMeta((m) => ({ ...m, name: e.target.value }))}
          placeholder="graph name"
          title={liveMode ? "Frozen task graph" : "rename"}
        />
        {displayGraph.id && <code className="graph-id">{displayGraph.id}</code>}
        {!liveMode && (
          <select
            className="toolbar-select"
            value={meta.projectId ?? ""}
            disabled={Boolean(meta.id)}
            title={meta.id ? "A saved flow cannot move between scopes; use Customize for this project" : "Flow scope"}
            aria-label="Flow scope"
            onChange={(event) => setMeta((current) => ({ ...current, projectId: event.target.value || undefined }))}
          >
            <option value="">Global flow</option>
            {window.localStorage.getItem("spaghedag.project") && <option value={window.localStorage.getItem("spaghedag.project")!}>This project</option>}
          </select>
        )}
        {!liveMode && <>
          <button className={`btn preset-button${showTemplates ? " active" : ""}`} onClick={() => setShowTemplates((value) => !value)}>presets <span>{showTemplates ? "▴" : "▾"}</span></button>
          <select className="toolbar-select" value="" onChange={(e) => { const g = savedGraphs.find((x) => x.id === e.target.value); if (g) loadGraph(g, false); }}>
            <option value="">my graphs…</option>
            {savedGraphs.filter((g) => !g.builtin).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <button className="btn" onClick={() => {
            const projectId = window.localStorage.getItem("spaghedag.project") || undefined;
            loadGraph({ ...starterGraph(), ...(projectId ? { projectId, evolutionStatus: "active" as const } : {}) }, false);
          }}>new</button>
          <button className={`btn${showPromptDesigner ? " active" : ""}`} onClick={() => setShowPromptDesigner((value) => !value)}>new from prompt…</button>
          <button className="btn btn-primary" onClick={() => void onSave()}>save</button>
          <button className="btn btn-danger" disabled={!meta.id || meta.builtin} onClick={() => void onDelete()}>delete</button>
        </>}
        {liveMode && runtimeProjection && <span className="live-task-identity"><i /> task <code>{runtimeProjection.taskId}</code></span>}
        <span className="toolbar-spacer" />
        <button
          className={`compile-status ${errorCount ? "has-errors" : warningCount ? "has-warnings" : "is-valid"}`}
          onClick={() => setShowDiagnostics((value) => !value)}
          title="Show graph compiler diagnostics"
        >
          <span>{errorCount ? "×" : "✓"}</span>
          {errorCount ? `${errorCount} errors` : warningCount ? `compiled · ${warningCount} warnings` : liveMode ? "frozen · compiled" : "compiled"}
        </button>
        {!liveMode && <><button className="btn" onClick={() => setShowDirect((v) => !v)}>direct</button><button className="btn btn-run" disabled={errorCount > 0 || meta.evolutionStatus === "draft"} title={errorCount ? "Fix compiler errors before running" : meta.evolutionStatus === "draft" ? "Apply the pending designer proposal to activate this compiled draft" : "Run this routing program"} onClick={() => onRun(currentGraph())}>run ▶</button></>}
      </div>
      {!liveMode && showPromptDesigner && (
        <section className="flow-designer-entry">
          <div><strong>New flow from prompt</strong><small>SpagheDAG’s own deny-only designer lanes will author candidates; the host saves only a compiling, posture-bearing graph.</small></div>
          <textarea value={designerPrompt} onChange={(event) => setDesignerPrompt(event.target.value)} placeholder="Describe the work this project flow should handle…" />
          <button type="button" className="button button-primary" disabled={designerBusy || !designerPrompt.trim()} onClick={() => {
            const projectId = window.localStorage.getItem("spaghedag.project") || "";
            if (!projectId) { setStatus("Select a trusted project before designing a project flow"); return; }
            setDesignerBusy(true);
            void api.designFlow(designerPrompt.trim(), projectId)
              .then((operation) => { setShowPromptDesigner(false); onDirectRun(operation.graph, operation.prompt); })
              .catch((error: Error) => setStatus(`designer: ${error.message}`))
              .finally(() => setDesignerBusy(false));
          }}>{designerBusy ? "Preparing designer…" : "Design and compile"}</button>
        </section>
      )}
      <div className="routing-language-bar">
        <strong>{liveMode ? "LIVE EXECUTION" : "ROUTING PROGRAM"}</strong>
        <span><i className="legend-control" /> control flow</span>
        <span><i className="legend-data" /> typed data flow</span>
        <span className="graph-hard-limits">limits · ≤{displayGraph.limits?.maxControlSteps ?? 10_000} control steps · ≤{displayGraph.limits?.maxLoopDepth ?? 8} loop depth</span>
        <span className="language-note">{liveMode ? "Durable events illuminate exact activations, decisions, and loop transfers" : "Live signals are re-evaluated at every routing boundary"}</span>
        <details className="node-structure-legend">
          <summary>Card key</summary>
          <div>
            <span data-tone="route"><i /> route / policy</span>
            <span data-tone="gate"><i /> predicate / decision</span>
            <span data-tone="data"><i /> typed data</span>
            <span data-tone="limit"><i /> hard bound</span>
            <span data-tone="authority"><i /> tools / authority</span>
            <span data-tone="warning"><i /> fallback / unavailable bound</span>
            <p>Collapsed rows are the operational contract. Named side ports are executable typed inputs and outputs; “More context” contains long prose and values only.</p>
          </div>
        </details>
        <div className="workspace-panel-toggles" role="group" aria-label="Canvas panels">
          <button
            type="button"
            ref={libraryToggleRef}
            aria-pressed={showLibrary}
            aria-controls="workspace-node-library-panel"
            aria-expanded={showLibrary}
            onClick={() => setPanels((current) => transitionWorkspacePanel(current, "library", compactPanels))}
          >{liveMode ? "Live path" : "Node library"}</button>
          <button
            type="button"
            ref={inspectorToggleRef}
            aria-pressed={showInspector}
            aria-controls="workspace-inspector-panel"
            aria-expanded={showInspector}
            onClick={() => setPanels((current) => transitionWorkspacePanel(current, "inspector", compactPanels))}
          >Inspector</button>
        </div>
      </div>
      {!liveMode && (meta.id || sourceTemplateId) && (
        <FlowEvolutionPanel
          graph={evolutionGraph}
          active={active}
          onLoadGraph={(graph) => { loadGraph(graph, false); refreshGraphs(); }}
          onLaunch={onDirectRun}
          onViewChange={setEvolutionView}
        />
      )}
      {liveMode ? (
        <div className="live-flow-summary"><WorkflowBrief graph={displayGraph} activeStage={focusedStage} onFocusStage={focusStage} /><span>{runtimeProjection?.path.length ?? 0} visible runtime decisions · {runtimeProjection?.activeLoopStack.length ?? 0} active loop levels</span></div>
      ) : showTemplates ? (
        <WorkflowGallery
          graphs={templates}
          activeId={sourceTemplateId}
          onSelect={(graph) => {
            loadGraph(graph, true);
            setShowTemplates(false);
          }}
          onClose={() => setShowTemplates(false)}
        />
      ) : (
        <WorkflowBrief graph={compiledGraph} activeStage={focusedStage} onFocusStage={focusStage} />
      )}
      {showDiagnostics && (
        <div className="diagnostics-panel">
          {diagnostics.length === 0 ? <span className="diagnostic-ok">No compiler issues.</span> : diagnostics.map((item, index) => (
            <button
              key={`${item.code}-${item.nodeId ?? item.edgeId ?? index}`}
              className={`diagnostic-row diagnostic-${item.severity}`}
              onClick={() => {
                if (item.nodeId) { setSelectedNodeId(item.nodeId); setShowInspector(true); }
                if (item.edgeId) setSelectedEdgeId(item.edgeId);
              }}
            >
              <b>{item.severity === "error" ? "Error" : "Warning"}</b>
              <span>{item.message}</span>
            </button>
          ))}
        </div>
      )}
      {!liveMode && showDirect && (
        <DirectPanel
          providers={providers}
          onRun={(graph, prompt) => {
            setShowDirect(false);
            onDirectRun(graph, prompt);
          }}
          onClose={() => setShowDirect(false)}
        />
      )}
      <div className="editor-body">
        {compactPanels && (showLibrary || showInspector) && (
          <button
            type="button"
            className="workspace-panel-scrim"
            aria-label="Dismiss panel"
            onClick={() => {
              if (showLibrary) { setShowLibrary(false); libraryToggleRef.current?.focus(); }
              else { setShowInspector(false); inspectorToggleRef.current?.focus(); }
            }}
          />
        )}
        {showLibrary && (
          <div
            id="workspace-node-library-panel"
            ref={libraryPanelRef}
            className="workspace-panel-sheet"
            role={compactPanels ? "dialog" : undefined}
            aria-modal={compactPanels ? true : undefined}
            aria-label={liveMode ? "Live path" : "Node library"}
          >
            {compactPanels && (
              <button
                type="button"
                ref={libraryCloseRef}
                className="workspace-panel-sheet-close"
                aria-label="Close node library"
                onClick={() => { setShowLibrary(false); libraryToggleRef.current?.focus(); }}
              >×</button>
            )}
            {liveMode && runtimeProjection
              ? <RuntimePathPanel projection={runtimeProjection} selectedNodeId={selectedNodeId} onSelect={(nodeId) => selectLiveNode(nodeId, "canvas")} />
              : <Palette
                  onAdd={(type) => addNodeOfType(type)}
                  agentProfiles={agentProfileCatalog}
                  agentProfileError={agentProfileError}
                  onAddAgentProfile={addAgentProfileLane}
                />}
          </div>
        )}
        <div className="canvas" onDrop={liveMode || (cardView && missionAvailable) ? undefined : onDrop} onDragOver={liveMode || (cardView && missionAvailable) ? undefined : (e) => e.preventDefault()}>
          {!liveMode && cardView && missionAvailable ? (
            <MissionView
              graph={currentGraph()}
              pendingKnobPatches={(evolutionView?.proposals ?? [])
                .filter((proposal) => proposal.status === "pending")
                .flatMap((proposal) => proposal.knobPatches ?? [])}
            />
          ) : (
          <ReactFlow
            nodes={displayNodes}
            edges={displayEdges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={liveMode ? undefined : onNodesChange}
            onEdgesChange={liveMode ? undefined : onEdgesChange}
            onConnect={liveMode ? undefined : onConnect}
            isValidConnection={liveMode ? undefined : isValidConnection}
            onSelectionChange={onSelectionChange}
            deleteKeyCode={liveMode ? null : ["Backspace", "Delete"]}
            nodesDraggable={!liveMode}
            nodesConnectable={!liveMode}
            fitView
            colorMode="dark"
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={20} />
            <Controls />
            <MiniMap pannable zoomable />
          </ReactFlow>
          )}
        </div>
        {showInspector && (
          <div
            id="workspace-inspector-panel"
            ref={inspectorPanelRef}
            className="workspace-panel-sheet"
            role={compactPanels ? "dialog" : undefined}
            aria-modal={compactPanels ? true : undefined}
            aria-label="Inspector"
          >
            {compactPanels && (
              <button
                type="button"
                ref={inspectorCloseRef}
                className="workspace-panel-sheet-close"
                aria-label="Close inspector"
                onClick={() => { setShowInspector(false); inspectorToggleRef.current?.focus(); }}
              >×</button>
            )}
            {liveMode && runtimeProjection
              ? <RuntimeNodeInspector node={selectedNode?.data.node ?? null} runtime={selectedNode ? runtimeProjection.nodes[selectedNode.id] : undefined} projection={runtimeProjection} onFocusCanvas={(nodeId) => selectLiveNode(nodeId, "canvas")} onFocusPath={(nodeId) => selectLiveNode(nodeId, "path")} onSelectNode={(nodeId) => selectLiveNode(nodeId, "canvas")} />
              : <Inspector
                  node={selectedNode}
                  edge={selectedEdge}
                  graphNodes={nodes.map((candidate) => candidate.data.node)}
                  graph={compiledGraph}
                  agentProfiles={agentProfileCatalog}
                  agentProfileRevisions={agentProfileRevisions}
                  providers={providers}
                  maxExtensionArgumentBytes={maxExtensionArgumentBytes}
                  onUpdateNode={updateNode}
                  onUpdateConfig={updateConfig}
                  onUpdateEdge={updateEdge}
                  onDeleteEdge={deleteEdge}
                  onDeleteNode={deleteNode}
                />}
          </div>
        )}
      </div>
      {status && <div className="status-line">{status}</div>}
    </div>
  );
}

export function GraphEditor(props: GraphEditorProps) {
  return (
    <ReactFlowProvider>
      <GraphEditorInner {...props} />
    </ReactFlowProvider>
  );
}
