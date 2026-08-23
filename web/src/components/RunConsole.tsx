import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BrandGlyph } from "./BrandGlyph";
import { FollowUpMessage } from "./FollowUpMessage";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import * as api from "../api";
import {
  continuationOptionLabel,
  deriveRunView,
  filterTimelineByVerbosity,
  loadVerbosityPreference,
  operatorDecisionsFor,
  preferredContinuationNode,
  pretty,
  recordOf,
  runtimeNodeLabel,
  saveVerbosityPreference,
  shouldStickToBottom,
  taskOutcomeBadge,
  timelineWindow,
  TIMELINE_WINDOW_SIZE,
  TIMELINE_WINDOW_STEP,
  toolPresentation,
  type ApprovalView,
  type TaskDisplayStatus,
  type TimelineItem,
  type VerbosityLevel,
} from "../runView";
import {
  mergeTaskEventEnvelopeLedger,
  parseTaskEventEnvelope,
  type RawTaskEvent,
} from "../taskEvents";
import {
  createTaskCommandUuid,
  listUncertainTaskCommands,
  reconcileTaskCommand,
  TaskCommandClientError,
} from "../taskCommands";
import { isSessionLifecycleEvent, parseTaskForkResult } from "../sessionLifecycle";
import {
  clearSessionCommandLock as removeSessionCommandLock,
  isSessionLifecycleIntent,
  locksForTask,
  rememberSessionCommandLock as addSessionCommandLock,
  type SessionCommandLock,
  type SessionCommandLockState,
  type SessionLifecycleIntent,
} from "../sessionCommandLocks";
import {
  isCrashBeforeDispatchRequeue,
  isTaskControlEvent,
  parsePromptEnqueueResult,
  parseTaskTurnControlEvent,
  parseTaskTurnSteerResult,
  queuePromptIndex,
  steerComposerBlockReason,
  steerPromptIssue,
  steerToggleOffered,
  steerUnavailableHint,
  taskControlRunning,
} from "../taskControl";
import {
  createComposerDraftRecord,
  deleteComposerDraft,
  emptyComposerDraftState,
  freshDraftKey,
  getComposerDraft,
  putComposerDraft,
  settleComposerDraftLock,
  settleComposerDraftLockByCommand,
  settleComposerSteerDraftLock,
  taskDraftKey,
  type ComposerDraftCommandLock,
  type ComposerDelivery,
  type ComposerDraftState,
} from "../taskDrafts";
import { mergeComposerReference, readyReferenceDescriptors, type ComposerReference } from "../references";
import {
  buildExtensionSelection,
  extensionStageBlockReason,
  recognizedExtensionAliasInPrompt,
  rebindStagedExtensions,
  stageExtension,
  stagedExtensionIssues,
  stagedSnapshotsStale,
  type StagedExtension,
} from "../extensions";
import { applyGraphPosture, graphPosture } from "../graphPostures";
import { ambientServerInputWeb, dismissAmbientCandidates, filterDismissedAmbient } from "../ambientMcp";
import { bindMcpSelection, mcpBindingStale, mcpSelectionIssues, rebindMcpSelection } from "../mcp";
import {
  dispatchMcpRegistryCommand,
  listUncertainMcpCommands,
  McpCommandClientError,
  reconcileMcpRegistryCommand,
  type McpCommandOutboxRecord,
} from "../mcpCommands";
import {
  bindPluginSelection,
  pluginSelectionIssues,
  selectedPluginEntries,
} from "../plugins";
import {
  dispatchPluginRegistryCommand,
  listUncertainPluginCommands,
  PluginCommandClientError,
  reconcilePluginRegistryCommand,
  type PluginCommandOutboxRecord,
} from "../pluginCommands";
import type {
  AgentProfileCatalog,
  AgentProfileRevisionResource,
  AutomationTaskProvenance,
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionSelection,
  FlowFitResult,
  Graph,
  McpCatalog,
  McpRegistryCommandIntent,
  McpSelection,
  McpServerInput,
  AmbientMcpCandidate,
  PluginCatalog,
  PluginComponentOwner,
  PluginRegistryCommandIntent,
  PluginSelection,
  PromptQueueItemView,
  TaskPermissionMode,
  ProjectRecord,
  ResolvedTaskReference,
  RunOutcome,
  RunRecord,
  RunSummary,
  TaskControlView,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskCommandIntent,
  TaskEventEnvelope,
  TaskForkGoalInheritance,
  TaskGoalDetail,
  TaskGoalList,
  TaskLineageView,
  TaskPluginCatalogView,
  TaskAgentProfileCatalogView,
  TaskReferenceInput,
  Usage,
  WsEvent,
} from "../types";
import { OperatorDock, type OperatorTab } from "./OperatorDock";
import { ComposerMcpNudge, FlowRecommendationSlot, JumpToLatestPill, McpBootstrapNotice, OperatorDecisionCard, shouldOfferFlowRecommendation, TaskLoadErrorBanner } from "./TaskOutcomeCards";
import { InstructionDeliveryCard, InstructionWorkbench } from "./InstructionEvidence";
import {
  ExtensionCatalogDeliveryCard,
  ExtensionInvocationCard,
  ExtensionWorkbench,
} from "./ExtensionEvidence";
import { ReferenceComposer } from "./ReferenceComposer";
import { ReferenceDeliveryCard, ReferenceEvidence } from "./ReferenceEvidence";
import { RuntimeAudit } from "./RuntimeAudit";
import { TaskControlPanel } from "./TaskControlPanel";
import { ContextPanel } from "./ContextPanel";
import { ForkDialog } from "./ForkDialog";
import { GoalPanel, type GoalUpdateInput } from "./GoalPanel";
import { WorkflowBrief } from "./WorkflowBrief";
import { McpSelectionControl, McpSessionConfigurationCard, McpWorkbench } from "./McpWorkbench";
import { ComposerDeliveryToggle, ComposerModeTray, ComposerStatusChips, EvidenceDisclosure, PermissionChip } from "./ComposerChrome";
import {
  PluginSelectionControl,
  PluginSessionConfigurationCard,
  PluginWorkbench,
} from "./PluginWorkbench";
import { deriveRuntimeGraphProjection, type RuntimeGraphProjection } from "../runtimeGraph";
import { parseHookLifecycleEvent } from "../hooks";
import { HookLifecycleCard } from "./TaskHookPanel";
import { AgentProfileLifecycleCard, TaskAgentProfilePanel } from "./TaskAgentProfilePanel";
import {
  agentProfileNodeIssues,
  agentProfileRevisionKey,
  mountedAgentProfileNodes,
  resolveAgentProfileRevision,
  shortAgentProfileId,
} from "../agentProfiles";

type ContextTab = "run" | "context" | "instructions" | "extensions" | "mcp" | "plugins" | "agents" | OperatorTab;

interface RunConsoleProps {
  active?: boolean;
  graph: Graph;
  graphs?: Graph[];
  autoRun?: { prompt: string; cwd?: string };
  onBack: () => void;
  onGraphChange?: (graph: Graph) => void;
  onLaunchFlow?: (graph: Graph, prompt: string) => void;
  onRuntimeProjection?: (projection: RuntimeGraphProjection | undefined) => void;
  openTask?: { taskId: string; requestId: number };
  onOpenAutomation?: (automationId: string) => void;
  serverUnavailable?: boolean;
}

interface CommandNotice {
  tone: "offline" | "uncertain" | "conflict" | "error" | "success";
  text: string;
  commandId?: string;
  taskId?: string;
  intentType?: TaskCommandIntent["type"];
}

function statusLabel(status: TaskDisplayStatus | string): string {
  switch (status) {
    case "waiting_approval":
      return "Waiting for approval";
    case "waiting_hook":
      return "Waiting on hook";
    case "running":
      return "Working";
    case "ok":
      return "Completed";
    case "limit":
      return "Limit reached";
    case "error":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "interrupted":
      return "Interrupted";
    default:
      return "Ready";
  }
}

function formatDuration(ms?: number): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

function relativeTime(timestamp: number | undefined, now: number): string {
  if (!timestamp) return "";
  const delta = Math.max(0, now - timestamp);
  if (delta < 10_000) return "now";
  if (delta < 60_000) return `${Math.floor(delta / 1000)}s`;
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function compactNumber(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function projectNameFromPath(root: string | undefined): string {
  return root?.split("/").filter(Boolean).at(-1) || "Ad hoc workspace";
}

function textFromPlan(payload: unknown): string {
  const object = recordOf(payload);
  if (Array.isArray(payload)) {
    return payload
      .map((item, index) => {
        const row = recordOf(item);
        return `${index + 1}. ${String(row.content ?? row.title ?? row.description ?? pretty(item))}`;
      })
      .join("\n");
  }
  if (Array.isArray(object.entries)) return textFromPlan(object.entries);
  return pretty(payload);
}

function MarkdownText({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          a: ({ children: linkChildren, ...props }) => (
            <a {...props} target="_blank" rel="noreferrer">{linkChildren}</a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

function ToolCard({ item, waiting }: {
  item: Extract<TimelineItem, { kind: "tool" }>;
  waiting: boolean;
}) {
  const presentation = toolPresentation(item.payload);
  const status = waiting ? "waiting" : (item.status ?? "pending");
  const done = status === "completed" || status === "ok";
  const failed = status === "failed" || status === "error";
  return (
    <details className={`tool-card tool-${status}`} open={waiting || status === "in_progress"}>
      <summary>
        <span className="tool-icon" aria-hidden="true">{done ? "✓" : failed ? "×" : waiting ? "!" : "›_"}</span>
        <span className="tool-summary-main">
          <strong>{item.title}</strong>
          {presentation.command && <code>{presentation.command}</code>}
          {!presentation.command && presentation.summary && <span>{presentation.summary}</span>}
        </span>
        <span className={`tool-status tool-status-${status}`}>{waiting ? "approval needed" : status.split("_").join(" ")}</span>
        <span className="disclosure" aria-hidden="true">⌄</span>
      </summary>
      <div className="tool-body">
        {presentation.command && <pre className="terminal-command"><span>$</span> {presentation.command}</pre>}
        {presentation.output && <pre className="terminal-output">{presentation.output}</pre>}
        {presentation.diffs.map((diff, index) => (
          <div className="tool-diff" key={`${String(diff.path ?? "diff")}:${index}`}>
            <header>{String(diff.path ?? "File change")}</header>
            {typeof diff.oldText === "string" && <pre className="diff-old">{diff.oldText}</pre>}
            {typeof diff.newText === "string" && <pre className="diff-new">{diff.newText}</pre>}
          </div>
        ))}
        {!presentation.command && !presentation.output && presentation.diffs.length === 0 && (
          <pre className="raw-event">{pretty(item.payload)}</pre>
        )}
      </div>
    </details>
  );
}

function ApprovalPanel({
  approval,
  label,
  now,
  busy,
  onResolve,
}: {
  approval: ApprovalView;
  label: string;
  now: number;
  busy: boolean;
  onResolve: (optionId?: string) => Promise<void>;
}) {
  const tool = recordOf(approval.toolCall);
  const presentation = toolPresentation(approval.toolCall);
  return (
    <section className="approval-panel" aria-live="assertive">
      <div className="approval-mark" aria-hidden="true">!</div>
      <div className="approval-content">
        <div className="approval-heading">
          <div>
            <strong>Permission required</strong>
            <span>{label} wants to run {String(tool.title ?? tool.name ?? "a tool")}</span>
          </div>
          {approval.requestedAt && <time>{relativeTime(approval.requestedAt, now)} waiting</time>}
        </div>
        {presentation.command && <pre className="approval-command">$ {presentation.command}</pre>}
        {!presentation.command && presentation.summary && <pre className="approval-command">{presentation.summary}</pre>}
        <div className="approval-actions">
          {approval.options.map((option, index) => (
            <button
              key={option.optionId}
              className={`button ${option.kind.startsWith("allow") && index === 0 ? "button-primary" : option.kind.startsWith("reject") ? "button-ghost" : "button-secondary"}`}
              disabled={busy}
              onClick={() => void onResolve(option.optionId)}
            >
              {option.name}
            </button>
          ))}
          <button className="button button-ghost" disabled={busy} onClick={() => void onResolve()}>
            Cancel request
          </button>
        </div>
      </div>
    </section>
  );
}

function Timeline({
  items,
  graph,
  activeNodeId,
  approvals,
  resolvedReferences,
  queuePrompts,
}: {
  items: TimelineItem[];
  graph: Graph;
  activeNodeId?: string;
  approvals: ApprovalView[];
  resolvedReferences: ResolvedTaskReference[];
  queuePrompts?: Map<string, string>;
}) {
  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
  const approvalIds = new Set(approvals.map((approval) => approval.requestId));
  const referenceById = new Map(resolvedReferences.map((reference) => [reference.id, reference]));
  return (
    <div className="timeline">
      {items.map((item) => {
        const itemNodeId = "nodeId" in item ? item.nodeId : undefined;
        const label = itemNodeId ? (labels.get(itemNodeId) ?? runtimeNodeLabel(itemNodeId)) : "Runtime";
        if (item.kind === "stage") {
          const initial = label.trim().charAt(0).toUpperCase() || "A";
          return (
            <div className="stage-marker" key={item.id}>
              <span className="agent-avatar">{initial}</span>
              <div>
                <strong>{label}</strong>
                <span>{[item.provider, item.model].filter(Boolean).join(" · ") || "workflow stage"}</span>
              </div>
              {item.nodeId === activeNodeId && <span className="live-indicator"><i /> live</span>}
            </div>
          );
        }
        if (item.kind === "reasoning") {
          return (
            <details className="reasoning-block" key={item.id} open={item.nodeId === activeNodeId}>
              <summary><span className="reasoning-spark">✦</span> Reasoning <span>⌄</span></summary>
              <div className="reasoning-text">{item.text}</div>
            </details>
          );
        }
        if (item.kind === "message") {
          if (!item.text.trim()) return null;
          return (
            <article className="assistant-message" key={item.id}>
              <div className="message-author">{label}</div>
              <div className="message-text"><MarkdownText>{item.text}</MarkdownText></div>
            </article>
          );
        }
        if (item.kind === "tool") {
          return <ToolCard key={item.id} item={item} waiting={Boolean(item.approvalRequestId && approvalIds.has(item.approvalRequestId))} />;
        }
        if (item.kind === "plan") {
          return (
            <details className="plan-card" key={item.id}>
              <summary><span>☷</span><strong>Plan</strong><span className="disclosure">⌄</span></summary>
              <pre>{textFromPlan(item.payload)}</pre>
            </details>
          );
        }
        if (item.kind === "reference") {
          return (
            <ReferenceDeliveryCard
              key={item.id}
              delivery={item}
              reference={referenceById.get(item.referenceId)}
              node={{
                id: item.nodeId,
                label,
                type: "model",
                status: item.nodeId === activeNodeId ? "running" : "idle",
                provider: item.provider,
                model: item.model,
              }}
            />
          );
        }
        if (item.kind === "instruction") {
          return (
            <InstructionDeliveryCard
              key={item.id}
              delivery={item.delivery}
              nodeLabel={label}
            />
          );
        }
        if (item.kind === "extension-catalog") {
          return <ExtensionCatalogDeliveryCard key={item.id} delivery={item.delivery} nodeLabel={label} />;
        }
        if (item.kind === "extension-invocation") {
          return <ExtensionInvocationCard key={item.id} event={item.event} nodeLabel={label} />;
        }
        if (item.kind === "mcp-configuration") {
          return <McpSessionConfigurationCard key={item.id} event={item.event} nodeLabel={label} />;
        }
        if (item.kind === "plugin-configuration") {
          return <PluginSessionConfigurationCard key={item.id} event={item.event} />;
        }
        if (item.kind === "hook-lifecycle") {
          return <HookLifecycleCard key={item.id} event={item.event} />;
        }
        if (item.kind === "agent-profile-lifecycle") {
          return <AgentProfileLifecycleCard key={item.id} event={item.event} nodeLabel={label} />;
        }
        if (item.kind === "follow-up") {
          return (
            <FollowUpMessage
              key={item.id}
              item={item}
              prompt={item.queueItemId ? queuePrompts?.get(item.queueItemId) : undefined}
              nodeLabel={itemNodeId ? (labels.get(itemNodeId) ?? runtimeNodeLabel(itemNodeId)) : undefined}
            />
          );
        }
        return (
          <div className={`timeline-notice notice-${item.tone}${item.accent ? ` notice-${item.accent}` : ""}`} key={item.id}>
            <span>{item.tone === "warning" ? "!" : item.tone === "error" ? "×" : item.tone === "success" ? "✓" : "i"}</span>
            <div><strong>{item.title}</strong>{item.detail && <p>{item.detail}</p>}</div>
          </div>
        );
      })}
    </div>
  );
}

export function RunConsole({ active = true, graph, graphs = [], autoRun, onBack, onGraphChange, onLaunchFlow, onRuntimeProjection, openTask, onOpenAutomation, serverUnavailable = false }: RunConsoleProps) {
  const [activeGraph, setActiveGraph] = useState(graph);
  const [runId, setRunId] = useState<string | null>(null);
  const [recordStatus, setRecordStatus] = useState<RunRecord["status"] | "idle">("idle");
  const [recordOutcome, setRecordOutcome] = useState<RunOutcome>();
  const [recordPostureId, setRecordPostureId] = useState<string>();
  const [recordFinal, setRecordFinal] = useState("");
  const [recordUsage, setRecordUsage] = useState<Usage>({ inputTokens: 0, outputTokens: 0 });
  const [taskLoadError, setTaskLoadError] = useState<{ id: string; message: string }>();
  const [visibleTimelineCount, setVisibleTimelineCount] = useState(TIMELINE_WINDOW_SIZE);
  const [verbosity, setVerbosity] = useState<VerbosityLevel>(() => loadVerbosityPreference(window.localStorage));
  const selectVerbosity = useCallback((level: VerbosityLevel) => {
    setVerbosity(level);
    saveVerbosityPreference(window.localStorage, level);
  }, []);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [taskAutomation, setTaskAutomation] = useState<AutomationTaskProvenance>();
  const [draft, setDraft] = useState(autoRun?.prompt ?? "");
  const [references, setReferences] = useState<ComposerReference[]>([]);
  const [requestedReferences, setRequestedReferences] = useState<TaskReferenceInput[]>([]);
  const [resolvedReferences, setResolvedReferences] = useState<ResolvedTaskReference[]>([]);
  const [referenceEvidenceError, setReferenceEvidenceError] = useState("");
  const [extensionCatalog, setExtensionCatalog] = useState<ExtensionCatalog>();
  const [extensionCatalogLoading, setExtensionCatalogLoading] = useState(false);
  const [extensionCatalogError, setExtensionCatalogError] = useState("");
  const [stagedExtensions, setStagedExtensions] = useState<StagedExtension[]>([]);
  const [implicitExtensions, setImplicitExtensions] = useState<ExtensionSelection["implicit"]>("allow");
  const [mcpCatalog, setMcpCatalog] = useState<McpCatalog>();
  const [mcpCatalogLoading, setMcpCatalogLoading] = useState(false);
  const [mcpCatalogError, setMcpCatalogError] = useState("");
  const [mcpSelection, setMcpSelection] = useState<McpSelection>({ mode: "enabled" });
  const [mcpCommandLock, setMcpCommandLock] = useState<McpCommandOutboxRecord>();
  const [mcpBusy, setMcpBusy] = useState<string | undefined>("journal-check");
  const [mcpNotice, setMcpNotice] = useState<{ tone: "success" | "error" | "uncertain"; text: string }>();
  const [pluginCatalog, setPluginCatalog] = useState<PluginCatalog>();
  const [taskPluginCatalog, setTaskPluginCatalog] = useState<TaskPluginCatalogView>();
  const [pluginCatalogLoading, setPluginCatalogLoading] = useState(false);
  const [pluginCatalogError, setPluginCatalogError] = useState("");
  const [pluginSelection, setPluginSelection] = useState<PluginSelection>({ mode: "none" });
  const [permissionMode, setPermissionMode] = useState<TaskPermissionMode>("ask");
  const [postureId, setPostureId] = useState<string>("");
  const [pluginCommandLock, setPluginCommandLock] = useState<PluginCommandOutboxRecord>();
  const [pluginBusy, setPluginBusy] = useState<string | undefined>("journal-check");
  const [pluginNotice, setPluginNotice] = useState<{ tone: "success" | "error" | "uncertain"; text: string }>();
  const [agentProfileCatalog, setAgentProfileCatalog] = useState<AgentProfileCatalog>();
  const [taskAgentProfileCatalog, setTaskAgentProfileCatalog] = useState<TaskAgentProfileCatalogView>();
  const [agentProfileRevisions, setAgentProfileRevisions] = useState<Map<string, AgentProfileRevisionResource>>(new Map());
  const [agentProfileLoading, setAgentProfileLoading] = useState(false);
  const [agentProfileError, setAgentProfileError] = useState("");
  const [cwd, setCwd] = useState(autoRun?.cwd ?? "");
  const [events, setEvents] = useState<WsEvent[]>([]);
  const eventsRef = useRef<WsEvent[]>([]);
  const [eventEnvelopes, setEventEnvelopes] = useState<TaskEventEnvelope<RawTaskEvent>[]>([]);
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [historyError, setHistoryError] = useState("");
  const [historySearchDraft, setHistorySearchDraft] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [flowFit, setFlowFit] = useState<FlowFitResult>();
  const [flowFitLoading, setFlowFitLoading] = useState(false);
  const [manualFlowChoice, setManualFlowChoice] = useState(false);
  const [flowDesigning, setFlowDesigning] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Chat-first: the composer's setup panels collapse behind one row so the
  // transcript owns the screen, matching the harness interface convention.
  const [setupOpen, setSetupOpen] = useState(false);
  const [turnOpen, setTurnOpen] = useState(false);
  const [projectFormOpen, setProjectFormOpen] = useState(false);
  const [projectRootDraft, setProjectRootDraft] = useState(autoRun?.cwd ?? "");
  const [projectNameDraft, setProjectNameDraft] = useState("");
  const [projectTrusted, setProjectTrusted] = useState(false);
  const [projectSaving, setProjectSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [lifecycleNotice, setLifecycleNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [taskTitleValue, setTaskTitleValue] = useState("");
  const [taskPinned, setTaskPinned] = useState(false);
  const [taskArchived, setTaskArchived] = useState(false);
  const [taskRevision, setTaskRevision] = useState(0);
  const [taskMenuOpen, setTaskMenuOpen] = useState(false);
  const [renamingTask, setRenamingTask] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [taskActionBusy, setTaskActionBusy] = useState<string | null>(null);
  const [continuationNode, setContinuationNode] = useState("");
  const [delivery, setDelivery] = useState<ComposerDelivery>({ mode: "queue" });
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [commandNotice, setCommandNotice] = useState<CommandNotice | null>(null);
  const [reconcilingCommand, setReconcilingCommand] = useState<string | null>(null);
  const [recoveringTask, setRecoveringTask] = useState(false);
  const [taskControl, setTaskControl] = useState<TaskControlView>();
  const [taskControlLoading, setTaskControlLoading] = useState(false);
  const [taskControlError, setTaskControlError] = useState("");
  const [taskControlBusy, setTaskControlBusy] = useState<string>();
  const [goalList, setGoalList] = useState<TaskGoalList>();
  const [goalDetail, setGoalDetail] = useState<TaskGoalDetail>();
  const [selectedGoalId, setSelectedGoalId] = useState<string>();
  const [goalLoading, setGoalLoading] = useState(false);
  const [goalError, setGoalError] = useState("");
  const [lineage, setLineage] = useState<TaskLineageView>();
  const [lineageLoading, setLineageLoading] = useState(false);
  const [lineageError, setLineageError] = useState("");
  const [taskContext, setTaskContext] = useState<TaskContextView>();
  const [contextDetail, setContextDetail] = useState<TaskContextRevisionDetail>();
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState("");
  const [sessionBusy, setSessionBusy] = useState<string>();
  const [sessionCommandLocks, setSessionCommandLocks] = useState<SessionCommandLockState>({});
  const [forkOpen, setForkOpen] = useState(false);
  const [draftLock, setDraftLock] = useState<ComposerDraftCommandLock>();
  const [draftStorageError, setDraftStorageError] = useState("");
  const [draftSwitching, setDraftSwitching] = useState(false);
  const [contextTab, setContextTab] = useState<ContextTab>("run");
  const [toolExpanded, setToolExpanded] = useState(false);
  const [contextWidth, setContextWidth] = useState(500);
  const [now, setNow] = useState(Date.now());
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== "hidden");
  const wsRef = useRef<WebSocket | null>(null);
  const wsGeneration = useRef(0);
  const reconnectTimer = useRef<number | null>(null);
  const reconnectAttempt = useRef(0);
  const taskEventCursor = useRef<{ taskId: string | null; seq: number }>({ taskId: null, seq: 0 });
  const eventEnvelopesRef = useRef<TaskEventEnvelope<RawTaskEvent>[]>([]);
  const runIdRef = useRef<string | null>(null);
  const taskMenuRef = useRef<HTMLDivElement | null>(null);
  const extensionCatalogGeneration = useRef(0);
  const extensionCatalogContext = useRef("");
  const mcpCatalogGeneration = useRef(0);
  const mcpCatalogContext = useRef("");
  const pluginCatalogGeneration = useRef(0);
  const pluginCatalogContext = useRef("");
  const agentProfileCatalogGeneration = useRef(0);
  const agentProfileCatalogContext = useRef("");
  const taskControlGeneration = useRef(0);
  const goalGeneration = useRef(0);
  const lineageGeneration = useRef(0);
  const contextGeneration = useRef(0);
  const contextDetailRef = useRef<TaskContextRevisionDetail>();
  const enqueueDispatchRef = useRef(false);
  const steerDispatchRef = useRef(false);
  const startDispatchRef = useRef(false);
  const lastExternalTaskRequest = useRef<number>();
  const connectRef = useRef<(id: string) => void>(() => undefined);
  const autoStarted = useRef(false);
  const draftScopeRef = useRef(freshDraftKey(undefined, autoRun?.cwd));
  const draftSwitchGeneration = useRef(0);
  const draftHydratedRef = useRef(true);
  const draftSnapshotRef = useRef<ComposerDraftState>({
    text: autoRun?.prompt ?? "",
    references: [],
    extensions: [],
    implicitPolicy: "allow",
    mcpSelection: { mode: "enabled" },
    pluginSelection: { mode: "none" },
    delivery: { mode: "queue" },
  });
  const taskSessionCommandLocks = locksForTask(sessionCommandLocks, runId);
  const sessionCommandLock = taskSessionCommandLocks[0];
  const rememberSessionCommandLock = useCallback((lock: SessionCommandLock): void => {
    setSessionCommandLocks((current) => addSessionCommandLock(current, lock));
  }, []);
  const clearSessionCommandLock = useCallback((taskId: string, commandId: string): void => {
    setSessionCommandLocks((current) => removeSessionCommandLock(current, taskId, commandId));
  }, []);

  const view = useMemo(
    () => deriveRunView(activeGraph, events, recordStatus, recordFinal),
    [activeGraph, events, recordFinal, recordStatus],
  );
  const filteredTimeline = useMemo(
    () => filterTimelineByVerbosity(view.timeline, verbosity),
    [view.timeline, verbosity],
  );
  const windowedTimeline = useMemo(
    () => timelineWindow(filteredTimeline, visibleTimelineCount),
    [filteredTimeline, visibleTimelineCount],
  );
  const queuePrompts = useMemo(() => queuePromptIndex(taskControl), [taskControl]);
  const operatorDecisions = useMemo(
    () => (recordOutcome === "needs_operator" ? operatorDecisionsFor(events) : []),
    [events, recordOutcome],
  );
  const mcpBootstrapNotice = useMemo(() => {
    const latest = events.filter((event): event is Extract<WsEvent, { type: "mcp-bootstrap" }> => event.type === "mcp-bootstrap").at(-1);
    return latest ? { serverNames: latest.serverNames, registered: latest.registered, ts: latest.ts } : undefined;
  }, [events]);

  // Transcript tail-following: while the operator is stuck to the bottom the
  // newest cards stay in view; scrolling away detaches and counts what was
  // missed until the jump pill re-engages the tail.
  const conversationScrollRef = useRef<HTMLDivElement | null>(null);
  const [stuckToBottom, setStuckToBottom] = useState(true);
  const [unseenCards, setUnseenCards] = useState(0);
  const timelineLengthRef = useRef(0);
  const loadEarlierAnchorRef = useRef<number | null>(null);
  const handleConversationScroll = useCallback(() => {
    const el = conversationScrollRef.current;
    if (!el) return;
    const stuck = shouldStickToBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
    setStuckToBottom(stuck);
    if (stuck) setUnseenCards(0);
  }, []);
  const scrollTailIntoView = useCallback((behavior: ScrollBehavior) => {
    const el = conversationScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);
  useEffect(() => {
    const length = filteredTimeline.length;
    const previousLength = timelineLengthRef.current;
    timelineLengthRef.current = length;
    if (length > previousLength && !stuckToBottom) {
      setUnseenCards((count) => count + (length - previousLength));
    }
    if (!stuckToBottom) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const frame = requestAnimationFrame(() => scrollTailIntoView(reduced ? "instant" : "smooth"));
    return () => cancelAnimationFrame(frame);
  }, [filteredTimeline, scrollTailIntoView, stuckToBottom, view.finalOutput]);
  const jumpToLatest = useCallback(() => {
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    setStuckToBottom(true);
    setUnseenCards(0);
    scrollTailIntoView(reduced ? "instant" : "smooth");
  }, [scrollTailIntoView]);
  const loadEarlierEvents = useCallback(() => {
    const el = conversationScrollRef.current;
    loadEarlierAnchorRef.current = el ? el.scrollHeight : null;
    setVisibleTimelineCount((count) => count + TIMELINE_WINDOW_STEP);
  }, []);
  // Revealing older cards prepends content: keep the viewport anchored to the
  // previously topmost card by compensating scrollTop for the height delta.
  useLayoutEffect(() => {
    const previousScrollHeight = loadEarlierAnchorRef.current;
    if (previousScrollHeight === null) return;
    loadEarlierAnchorRef.current = null;
    const el = conversationScrollRef.current;
    if (!el) return;
    const delta = el.scrollHeight - previousScrollHeight;
    if (delta > 0) el.scrollTop += delta;
  }, [visibleTimelineCount]);
  const runtimeGraphProjection = useMemo(
    () => runId ? deriveRuntimeGraphProjection(runId, activeGraph, events, taskAgentProfileCatalog) : undefined,
    [activeGraph, events, runId, taskAgentProfileCatalog],
  );
  useEffect(() => {
    onRuntimeProjection?.(runtimeGraphProjection);
  }, [onRuntimeProjection, runtimeGraphProjection]);
  useEffect(() => () => onRuntimeProjection?.(undefined), [onRuntimeProjection]);
  const running = taskControl?.taskId === runId
    ? taskControlRunning(taskControl)
    : recordStatus === "running";
  const labels = useMemo(
    () => new Map(view.nodes.map((node) => [node.id, node.label])),
    [view.nodes],
  );
  const sessionNodes = useMemo(() => view.sessions.map((session) => session.nodeId), [view.sessions]);
  const queueNodeIds = useMemo(() => [...new Set([
    ...(taskControl?.activeTurn?.nodeId ? [taskControl.activeTurn.nodeId] : []),
    ...sessionNodes,
  ])], [sessionNodes, taskControl?.activeTurn?.nodeId]);
  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId),
    [projects, selectedProjectId],
  );
  const composerFlows = useMemo(() => {
    const visible = (graphs.length ? graphs : [activeGraph]).filter((flow) =>
      flow.evolutionStatus !== "draft"
      && !flow.evolutionExempt
      && (!flow.projectId || flow.projectId === selectedProjectId));
    return visible.some((flow) => flow.id === activeGraph.id) ? visible : [activeGraph, ...visible];
  }, [activeGraph, graphs, selectedProjectId]);
  useEffect(() => {
    if (runId || !activeGraph.projectId || activeGraph.projectId === selectedProjectId) return;
    const fallback = graphs.find((flow) => !flow.projectId && !flow.evolutionExempt && flow.evolutionStatus !== "draft");
    if (!fallback) return;
    setActiveGraph(fallback);
    setManualFlowChoice(false);
    setPostureId("");
    onGraphChange?.(fallback);
  }, [activeGraph.projectId, graphs, onGraphChange, runId, selectedProjectId]);
  const stagedPluginEntries = useMemo(
    () => !runId && pluginCatalog ? selectedPluginEntries(pluginCatalog, pluginSelection) : [],
    [pluginCatalog, pluginSelection, runId],
  );
  const pluginExtensionEntries = useMemo(
    () => stagedPluginEntries.flatMap((entry) => entry.materialization.extensionDefinitions.map((definition) => definition.entry)),
    [stagedPluginEntries],
  );
  const pluginMcpCandidates = useMemo(
    () => stagedPluginEntries.flatMap((entry) => entry.materialization.mcpDefinitions.map((definition) => ({ server: definition.server, owner: definition.owner }))),
    [stagedPluginEntries],
  );
  const composerExtensionCatalog = useMemo(() => {
    if (!extensionCatalog || pluginExtensionEntries.length === 0) return extensionCatalog;
    const ids = new Set(extensionCatalog.entries.map((entry) => entry.id));
    return {
      ...extensionCatalog,
      entries: [...extensionCatalog.entries, ...pluginExtensionEntries.filter((entry) => !ids.has(entry.id))],
    };
  }, [extensionCatalog, pluginExtensionEntries]);
  const reachableAgentProfileNodes = useMemo(() => mountedAgentProfileNodes(activeGraph), [activeGraph]);
  const agentProfileProblems = useMemo(() => {
    if (runId || reachableAgentProfileNodes.length === 0) return [];
    if (agentProfileLoading) return ["The exact agent profile revisions are still loading."];
    const issues = reachableAgentProfileNodes.flatMap((node) => agentProfileNodeIssues(node, activeGraph, agentProfileCatalog, agentProfileRevisions));
    const selectedPluginIds = new Set(pluginCatalog && pluginSelection.mode !== "none"
      ? pluginSelection.mode === "enabled" ? pluginCatalog.enabledPluginIds : pluginSelection.pluginIds
      : []);
    const selectedMcpIds = new Set(mcpSelection.mode === "none" ? [] : mcpSelection.mode === "explicit"
      ? mcpSelection.serverIds ?? []
      : [
          ...(mcpCatalog?.entries.filter((entry) => entry.enabled).map((entry) => entry.serverId) ?? []),
          ...pluginMcpCandidates.map((candidate) => candidate.server.serverId),
        ]);
    const availableExtensionIds = new Set(composerExtensionCatalog?.entries.map((entry) => entry.id) ?? []);
    for (const node of reachableAgentProfileNodes) {
      const revision = resolveAgentProfileRevision(agentProfileCatalog, node.config.agentProfile, agentProfileRevisions);
      if (!revision) continue;
      if (revision.source.type === "plugin") {
        const source = revision.source;
        const owner = pluginCatalog?.entries.find((entry) => entry.pluginId === source.pluginId);
        if (!owner) issues.push(`${node.label}: required owner plugin ${source.pluginId} is not visible in this project catalog.`);
        else if (!owner.enabled) issues.push(`${node.label}: required owner plugin ${owner.manifest.name} is disabled.`);
        else if (owner.revisionId !== source.pluginRevisionId) issues.push(`${node.label}: profile requires plugin revision ${source.pluginRevisionId}, but ${owner.manifest.name} currently exposes ${owner.revisionId}.`);
        else if (!selectedPluginIds.has(owner.pluginId)) issues.push(`${node.label}: add required plugin ${owner.manifest.name} to this next task; the profile cannot widen plugin selection.`);
      }
      for (const id of revision.definition.requiredExtensionIds) if (!availableExtensionIds.has(id)) issues.push(`${node.label}: required extension ${id} is absent from the composed task catalog.`);
      for (const id of revision.definition.requiredMcpServerIds) if (!selectedMcpIds.has(id)) issues.push(`${node.label}: required MCP server ${id} is not selected for this task.`);
    }
    return [...new Set(issues)];
  }, [activeGraph, agentProfileCatalog, agentProfileLoading, agentProfileRevisions, composerExtensionCatalog, mcpCatalog, mcpSelection, pluginCatalog, pluginMcpCandidates, pluginSelection, reachableAgentProfileNodes, runId]);
  const missingRequiredProfilePluginIds = useMemo(() => {
    if (runId || !pluginCatalog) return [];
    const selected = new Set(pluginSelection.mode === "none" ? [] : pluginSelection.mode === "enabled" ? pluginCatalog.enabledPluginIds : pluginSelection.pluginIds);
    const ids = reachableAgentProfileNodes.flatMap((node) => {
      const source = resolveAgentProfileRevision(agentProfileCatalog, node.config.agentProfile, agentProfileRevisions)?.source;
      if (source?.type !== "plugin") return [];
      const owner = pluginCatalog.entries.find((entry) => entry.pluginId === source.pluginId);
      return owner?.enabled && owner.revisionId === source.pluginRevisionId && !selected.has(source.pluginId) ? [source.pluginId] : [];
    });
    return [...new Set(ids)];
  }, [agentProfileCatalog, agentProfileRevisions, pluginCatalog, pluginSelection, reachableAgentProfileNodes, runId]);
  const draftMemoryRef = useRef(new Map<string, ComposerDraftState>());

  useEffect(() => {
    if (!shouldOfferFlowRecommendation({ prompt: draft, manualChoice: manualFlowChoice, hasTask: Boolean(runId) })) {
      setFlowFit(undefined);
      setFlowFitLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setFlowFitLoading(true);
      void api.getFlowFit(draft.trim(), selectedProjectId || undefined)
        .then((result) => { if (!cancelled) setFlowFit(result); })
        .catch(() => { if (!cancelled) setFlowFit(undefined); })
        .finally(() => { if (!cancelled) setFlowFitLoading(false); });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [draft, manualFlowChoice, runId, selectedProjectId]);

  useEffect(() => {
    draftSnapshotRef.current = {
      text: draft,
      references,
      extensions: stagedExtensions,
      implicitPolicy: implicitExtensions,
      mcpSelection,
      pluginSelection,
      delivery,
      ...(permissionMode ? { permissionMode } : {}),
      ...(postureId ? { postureId } : {}),
      ...(draftLock ? { lock: draftLock } : {}),
    };
  }, [delivery, draft, draftLock, implicitExtensions, mcpSelection, permissionMode, pluginSelection, postureId, references, stagedExtensions]);

  const applyComposerDraft = useCallback((state: ComposerDraftState) => {
    draftSnapshotRef.current = state;
    setDraft(state.text);
    setReferences(state.references);
    setStagedExtensions(state.extensions);
    setImplicitExtensions(state.implicitPolicy);
    setMcpSelection(state.mcpSelection);
    setPluginSelection(state.pluginSelection);
    setDelivery(state.delivery);
    setPermissionMode(state.permissionMode ?? "ask");
    setPostureId(state.postureId ?? "");
    setDraftLock(state.lock);
  }, []);

  const rememberComposerDraft = useCallback((key: string, state: ComposerDraftState) => {
    const normalized = createComposerDraftRecord(key, state);
    const memoryState: ComposerDraftState = {
      text: normalized.text,
      references: normalized.references,
      extensions: normalized.extensions,
      implicitPolicy: normalized.implicitPolicy,
      mcpSelection: normalized.mcpSelection,
      pluginSelection: normalized.pluginSelection,
      delivery: normalized.delivery,
      ...(normalized.permissionMode ? { permissionMode: normalized.permissionMode } : {}),
      ...(normalized.postureId ? { postureId: normalized.postureId } : {}),
      ...(normalized.lock ? { lock: normalized.lock } : {}),
    };
    draftMemoryRef.current.set(key, memoryState);
    return memoryState;
  }, []);

  const persistComposerDraft = useCallback(async (key = draftScopeRef.current): Promise<void> => {
    if (!draftHydratedRef.current) return;
    const state = rememberComposerDraft(key, draftSnapshotRef.current);
    try {
      await putComposerDraft(key, state);
      setDraftStorageError("");
    } catch (error) {
      setDraftStorageError(`Draft is retained in this tab but durable storage failed: ${(error as Error).message}`);
    }
  }, [rememberComposerDraft]);

  const switchComposerDraftScope = useCallback(async (
    nextKey: string,
    options: { saveCurrent?: boolean; fallback?: ComposerDraftState } = {},
  ): Promise<void> => {
    const generation = draftSwitchGeneration.current + 1;
    draftSwitchGeneration.current = generation;
    setDraftSwitching(true);
    const currentKey = draftScopeRef.current;
    if (options.saveCurrent !== false && draftHydratedRef.current) {
      const current = rememberComposerDraft(currentKey, draftSnapshotRef.current);
      try {
        await putComposerDraft(currentKey, current);
        setDraftStorageError("");
      } catch (error) {
        setDraftStorageError(`Draft is retained in this tab but durable storage failed: ${(error as Error).message}`);
      }
    }
    if (generation !== draftSwitchGeneration.current) return;
    draftHydratedRef.current = false;
    draftScopeRef.current = nextKey;
    let restored = draftMemoryRef.current.get(nextKey);
    if (!restored) {
      try {
        const durable = await getComposerDraft(nextKey);
        if (durable) {
          restored = {
            text: durable.text,
            references: durable.references,
            extensions: durable.extensions,
            implicitPolicy: durable.implicitPolicy,
            mcpSelection: durable.mcpSelection,
            pluginSelection: durable.pluginSelection,
            delivery: durable.delivery,
            ...(durable.lock ? { lock: durable.lock } : {}),
          };
          draftMemoryRef.current.set(nextKey, restored);
        }
        setDraftStorageError("");
      } catch (error) {
        setDraftStorageError(`Draft is retained only in this tab: ${(error as Error).message}`);
      }
    }
    if (generation !== draftSwitchGeneration.current) return;
    const next = restored ?? options.fallback ?? emptyComposerDraftState();
    applyComposerDraft(next);
    draftHydratedRef.current = true;
    setDraftSwitching(false);
  }, [applyComposerDraft, rememberComposerDraft]);

  const clearComposerDraft = useCallback(async (scopeKey = draftScopeRef.current): Promise<void> => {
    draftMemoryRef.current.delete(scopeKey);
    try {
      await deleteComposerDraft(scopeKey);
      setDraftStorageError("");
    } catch (error) {
      setDraftStorageError(`The accepted draft was cleared here, but durable cleanup failed: ${(error as Error).message}`);
    }
    // A receipt may settle after the operator has switched tasks. Clear only
    // the exact submitted scope; never erase the newly selected task's draft.
    if (draftScopeRef.current !== scopeKey) return;
    const empty = emptyComposerDraftState();
    applyComposerDraft(empty);
    draftHydratedRef.current = true;
  }, [applyComposerDraft]);

  useEffect(() => {
    if (!draftHydratedRef.current) return;
    const key = draftScopeRef.current;
    const timer = window.setTimeout(() => {
      if (key === draftScopeRef.current) void persistComposerDraft(key);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [delivery, draft, draftLock, implicitExtensions, mcpSelection, persistComposerDraft, pluginSelection, references, stagedExtensions]);

  useEffect(() => {
    if (autoRun?.prompt) return;
    void switchComposerDraftScope(draftScopeRef.current, { saveCurrent: false, fallback: draftSnapshotRef.current });
  }, [autoRun?.prompt, switchComposerDraftScope]);

  const groupedHistory = useMemo(() => {
    const groups = new Map<string, { project?: ProjectRecord; label: string; items: RunSummary[] }>();
    for (const item of history) {
      const project = projects.find((candidate) =>
        candidate.id === item.projectId || (!item.projectId && candidate.root === item.cwd));
      const key = project?.id ?? `adhoc:${item.cwd ?? "unknown"}`;
      const group = groups.get(key) ?? {
        project,
        label: project?.name ?? projectNameFromPath(item.cwd),
        items: [],
      };
      group.items.push(item);
      groups.set(key, group);
    }
    return [...groups.values()].map((group) => ({
      ...group,
      items: [...group.items].sort((left, right) =>
        Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))
        || (right.updatedAt ?? right.startedAt ?? 0) - (left.updatedAt ?? left.startedAt ?? 0)),
    }));
  }, [history, projects]);

  const extensionContextKey = runId
    ? `task:${runId}`
    : selectedProjectId
      ? `project:${selectedProjectId}`
      : cwd.trim()
        ? `cwd:${cwd.trim()}`
        : "";

  const loadExtensionCatalog = useCallback(async () => {
    const contextKey = extensionContextKey;
    if (!contextKey) {
      setExtensionCatalog(undefined);
      setExtensionCatalogError("");
      setExtensionCatalogLoading(false);
      return;
    }
    const generation = ++extensionCatalogGeneration.current;
    setExtensionCatalogLoading(true);
    setExtensionCatalogError("");
    try {
      const next = runId
        ? await api.getRunExtensions(runId)
        : await api.getExtensionCatalog({
            ...(selectedProjectId ? { projectId: selectedProjectId } : { cwd: cwd.trim() }),
          });
      if (generation !== extensionCatalogGeneration.current || extensionCatalogContext.current !== contextKey) return;
      setExtensionCatalog(next);
    } catch (nextError) {
      if (generation !== extensionCatalogGeneration.current || extensionCatalogContext.current !== contextKey) return;
      setExtensionCatalogError((nextError as Error).message);
    } finally {
      if (generation === extensionCatalogGeneration.current && extensionCatalogContext.current === contextKey) {
        setExtensionCatalogLoading(false);
      }
    }
  }, [cwd, extensionContextKey, runId, selectedProjectId]);

  useEffect(() => {
    extensionCatalogGeneration.current += 1;
    const changedContext = extensionCatalogContext.current !== extensionContextKey;
    extensionCatalogContext.current = extensionContextKey;
    if (changedContext) {
      setExtensionCatalog(undefined);
      setExtensionCatalogError("");
    }
    if (!extensionContextKey) {
      setExtensionCatalogLoading(false);
      return;
    }
    void loadExtensionCatalog();
  }, [extensionContextKey, loadExtensionCatalog]);

  const mcpContextKey = runId ? `task:${runId}` : `registry:${selectedProjectId || "user"}`;
  const loadMcpCatalog = useCallback(async () => {
    const contextKey = mcpContextKey;
    const generation = ++mcpCatalogGeneration.current;
    setMcpCatalogLoading(true);
    setMcpCatalogError("");
    try {
      const next = runId
        ? await api.getRunMcp(runId)
        : await api.getMcpCatalog(selectedProjectId || undefined);
      if (generation !== mcpCatalogGeneration.current || mcpCatalogContext.current !== contextKey) return;
      setMcpCatalog(next);
    } catch (nextError) {
      if (generation !== mcpCatalogGeneration.current || mcpCatalogContext.current !== contextKey) return;
      setMcpCatalogError((nextError as Error).message);
    } finally {
      if (generation === mcpCatalogGeneration.current && mcpCatalogContext.current === contextKey) setMcpCatalogLoading(false);
    }
  }, [mcpContextKey, runId, selectedProjectId]);

  useEffect(() => {
    mcpCatalogGeneration.current += 1;
    const changed = mcpCatalogContext.current !== mcpContextKey;
    mcpCatalogContext.current = mcpContextKey;
    if (changed) {
      setMcpCatalog(undefined);
      setMcpCatalogError("");
      setMcpNotice(undefined);
    }
    void loadMcpCatalog();
  }, [loadMcpCatalog, mcpContextKey]);

  useEffect(() => {
    if (runId || !mcpCatalog || mcpSelection.expectedCatalogDigest) return;
    const currentIds = mcpSelection.mode === "explicit" ? mcpSelection.serverIds ?? [] : [];
    if (mcpSelection.mode === "explicit" && currentIds.length === 0) return;
    setMcpSelection(bindMcpSelection(mcpCatalog, mcpSelection.mode, currentIds));
  }, [mcpCatalog, mcpSelection, runId]);

  useEffect(() => {
    void listUncertainMcpCommands()
      .then((records) => {
        setMcpCommandLock(records[0]);
        if (records.length > 1) setMcpNotice({ tone: "uncertain", text: `${records.length} MCP mutations require exact receipt reconciliation; registry changes remain locked.` });
        setMcpBusy((current) => current === "journal-check" ? undefined : current);
      })
      .catch((error) => {
        setMcpCatalogError(`MCP command journal unavailable: ${(error as Error).message}`);
        setMcpBusy("journal-unavailable");
      });
  }, []);

  const pluginContextKey = runId ? `task:${runId}` : `registry:${selectedProjectId || "user"}`;
  const loadPluginCatalog = useCallback(async () => {
    const contextKey = pluginContextKey;
    const generation = ++pluginCatalogGeneration.current;
    setPluginCatalogLoading(true);
    setPluginCatalogError("");
    try {
      if (runId) {
        const next = await api.getRunPlugins(runId);
        if (generation !== pluginCatalogGeneration.current || pluginCatalogContext.current !== contextKey) return;
        setTaskPluginCatalog(next);
        setPluginCatalog(undefined);
      } else {
        const next = await api.getPluginCatalog(selectedProjectId || undefined);
        if (generation !== pluginCatalogGeneration.current || pluginCatalogContext.current !== contextKey) return;
        setPluginCatalog(next);
        setTaskPluginCatalog(undefined);
      }
    } catch (nextError) {
      if (generation !== pluginCatalogGeneration.current || pluginCatalogContext.current !== contextKey) return;
      setPluginCatalogError((nextError as Error).message);
    } finally {
      if (generation === pluginCatalogGeneration.current && pluginCatalogContext.current === contextKey) setPluginCatalogLoading(false);
    }
  }, [pluginContextKey, runId, selectedProjectId]);

  useEffect(() => {
    pluginCatalogGeneration.current += 1;
    const changed = pluginCatalogContext.current !== pluginContextKey;
    pluginCatalogContext.current = pluginContextKey;
    if (changed) {
      setPluginCatalog(undefined);
      setTaskPluginCatalog(undefined);
      setPluginCatalogError("");
      setPluginNotice(undefined);
    }
    void loadPluginCatalog();
  }, [loadPluginCatalog, pluginContextKey]);

  useEffect(() => {
    if (runId || !pluginCatalog || pluginSelection.mode === "none" || pluginSelection.expectedCatalogDigest) return;
    const ids = pluginSelection.mode === "explicit" ? pluginSelection.pluginIds : [];
    if (pluginSelection.mode === "explicit" && ids.length === 0) return;
    setPluginSelection(bindPluginSelection(pluginCatalog, pluginSelection.mode, ids));
  }, [pluginCatalog, pluginSelection, runId]);

  const authoredAgentProfileKey = useMemo(() => activeGraph.nodes
    .map((node) => node.config.agentProfile)
    .filter((reference): reference is NonNullable<typeof reference> => Boolean(reference))
    .map((reference) => agentProfileRevisionKey(reference))
    .sort()
    .join("|"), [activeGraph.nodes]);
  const agentProfileContextKey = runId ? `task:${runId}` : `registry:${selectedProjectId || "user"}:${authoredAgentProfileKey}`;
  const loadAgentProfiles = useCallback(async () => {
    const contextKey = agentProfileContextKey;
    const generation = ++agentProfileCatalogGeneration.current;
    setAgentProfileLoading(true);
    setAgentProfileError("");
    try {
      if (runId) {
        const next = await api.getRunAgentProfiles(runId);
        if (generation !== agentProfileCatalogGeneration.current || agentProfileCatalogContext.current !== contextKey) return;
        setTaskAgentProfileCatalog(next);
        setAgentProfileCatalog(undefined);
        setAgentProfileRevisions(new Map());
      } else {
        const next = await api.getAgentProfileCatalog(selectedProjectId || undefined);
        const references = [...new Map(activeGraph.nodes
          .map((node) => node.config.agentProfile)
          .filter((reference): reference is NonNullable<typeof reference> => Boolean(reference))
          .map((reference) => [agentProfileRevisionKey(reference), reference])).values()];
        const loaded = await Promise.all(references.map(async (reference) => {
          const current = next.entries.find((entry) => entry.profileId === reference.profileId)?.revision;
          if (current?.revisionId === reference.revisionId && current.definitionDigest === reference.definitionDigest) return undefined;
          try {
            return [agentProfileRevisionKey(reference), await api.getAgentProfileRevision(reference.profileId, reference.revisionId, selectedProjectId || undefined)] as const;
          } catch {
            return undefined;
          }
        }));
        if (generation !== agentProfileCatalogGeneration.current || agentProfileCatalogContext.current !== contextKey) return;
        setAgentProfileCatalog(next);
        setTaskAgentProfileCatalog(undefined);
        setAgentProfileRevisions(new Map(loaded.filter((item): item is readonly [string, AgentProfileRevisionResource] => Boolean(item))));
      }
    } catch (nextError) {
      if (generation !== agentProfileCatalogGeneration.current || agentProfileCatalogContext.current !== contextKey) return;
      setAgentProfileError((nextError as Error).message);
    } finally {
      if (generation === agentProfileCatalogGeneration.current && agentProfileCatalogContext.current === contextKey) setAgentProfileLoading(false);
    }
  }, [activeGraph.nodes, agentProfileContextKey, runId, selectedProjectId]);

  useEffect(() => {
    agentProfileCatalogGeneration.current += 1;
    const changed = agentProfileCatalogContext.current !== agentProfileContextKey;
    agentProfileCatalogContext.current = agentProfileContextKey;
    if (changed) {
      setAgentProfileCatalog(undefined);
      setTaskAgentProfileCatalog(undefined);
      setAgentProfileRevisions(new Map());
      setAgentProfileError("");
    }
    void loadAgentProfiles();
  }, [agentProfileContextKey, loadAgentProfiles]);

  useEffect(() => {
    void listUncertainPluginCommands()
      .then((records) => {
        setPluginCommandLock(records[0]);
        if (records.length > 1) setPluginNotice({ tone: "uncertain", text: `${records.length} plugin mutations require exact-envelope replay; registry changes remain locked.` });
        setPluginBusy((current) => current === "journal-check" ? undefined : current);
      })
      .catch((error) => {
        setPluginCatalogError(`Plugin command journal unavailable: ${(error as Error).message}`);
        setPluginBusy("journal-unavailable");
      });
  }, []);

  useEffect(() => {
    const changed = (): void => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(
      () => setNow(Date.now()),
      active && pageVisible && running ? 1000 : 30_000,
    );
    return () => window.clearInterval(timer);
  }, [active, pageVisible, running]);

  useEffect(() => {
    if (!runId) setActiveGraph(graph);
  }, [graph, runId]);

  const disconnect = useCallback(() => {
    wsGeneration.current += 1;
    if (reconnectTimer.current !== null) {
      window.clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    const socket = wsRef.current;
    wsRef.current = null;
    socket?.close();
  }, []);

  const refreshHistory = useCallback(async () => {
    try {
      const runs = await api.getRuns({
        q: historyQuery || undefined,
        archived: showArchived ? "true" : "false",
      });
      setHistory(runs);
      setHistoryError("");
    } catch (error) {
      setHistoryError((error as Error).message);
    }
  }, [historyQuery, showArchived]);

  useEffect(() => {
    const timer = window.setTimeout(() => setHistoryQuery(historySearchDraft.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [historySearchDraft]);

  useEffect(() => {
    if (!taskMenuOpen) return;
    const focusFrame = window.requestAnimationFrame(() => {
      taskMenuRef.current?.querySelector<HTMLButtonElement>(".task-actions-menu button:not(:disabled)")?.focus();
    });
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!taskMenuRef.current?.contains(event.target as Node)) setTaskMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTaskMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [taskMenuOpen]);

  const syncTaskMetadata = useCallback((record: Pick<RunSummary, "title" | "pinned" | "archived" | "revision">) => {
    setTaskTitleValue(record.title ?? "");
    setTaskPinned(Boolean(record.pinned));
    setTaskArchived(Boolean(record.archived));
    if (Number.isSafeInteger(record.revision) && (record.revision ?? -1) >= 0) {
      setTaskRevision(record.revision as number);
    }
  }, []);

  const refreshTaskControl = useCallback(async (id = runIdRef.current): Promise<TaskControlView | undefined> => {
    if (!id) return undefined;
    const generation = taskControlGeneration.current + 1;
    taskControlGeneration.current = generation;
    setTaskControlLoading(true);
    try {
      const next = await api.getRunControl(id);
      if (generation !== taskControlGeneration.current || runIdRef.current !== id) return undefined;
      setTaskControl(next);
      setTaskRevision(next.taskRevision);
      if (next.activeTurn) setRecordStatus("running");
      setTaskControlError("");
      return next;
    } catch (error) {
      if (generation === taskControlGeneration.current && runIdRef.current === id) {
        setTaskControlError((error as Error).message);
      }
      return undefined;
    } finally {
      if (generation === taskControlGeneration.current && runIdRef.current === id) {
        setTaskControlLoading(false);
      }
    }
  }, []);

  const refreshGoals = useCallback(async (id = runIdRef.current): Promise<TaskGoalList | undefined> => {
    if (!id) return undefined;
    const generation = goalGeneration.current + 1;
    goalGeneration.current = generation;
    setGoalLoading(true);
    try {
      const next = await api.getRunGoals(id);
      if (generation !== goalGeneration.current || runIdRef.current !== id) return undefined;
      setGoalList(next);
      setTaskRevision((current) => Math.max(current, next.taskRevision));
      const goalId = selectedGoalId && next.goals.some((goal) => goal.goalId === selectedGoalId)
        ? selectedGoalId
        : next.activeGoalId ?? next.goals[0]?.goalId;
      setSelectedGoalId(goalId);
      if (!goalId) {
        setGoalDetail(undefined);
        setGoalError("");
        return next;
      }
      const detail = await api.getRunGoal(id, goalId);
      if (generation !== goalGeneration.current || runIdRef.current !== id) return undefined;
      setGoalDetail(detail);
      setGoalError("");
      return next;
    } catch (error) {
      if (generation === goalGeneration.current && runIdRef.current === id) setGoalError((error as Error).message);
      return undefined;
    } finally {
      if (generation === goalGeneration.current && runIdRef.current === id) setGoalLoading(false);
    }
  }, [selectedGoalId]);

  const selectGoal = useCallback(async (goalId: string): Promise<void> => {
    const id = runIdRef.current;
    if (!id) return;
    const generation = goalGeneration.current + 1;
    goalGeneration.current = generation;
    setSelectedGoalId(goalId);
    setGoalLoading(true);
    setGoalError("");
    try {
      const detail = await api.getRunGoal(id, goalId);
      if (generation !== goalGeneration.current || runIdRef.current !== id) return;
      setGoalDetail(detail);
    } catch (error) {
      if (generation === goalGeneration.current && runIdRef.current === id) setGoalError((error as Error).message);
    } finally {
      if (generation === goalGeneration.current && runIdRef.current === id) setGoalLoading(false);
    }
  }, []);

  const refreshLineage = useCallback(async (id = runIdRef.current): Promise<TaskLineageView | undefined> => {
    if (!id) return undefined;
    const generation = lineageGeneration.current + 1;
    lineageGeneration.current = generation;
    setLineageLoading(true);
    try {
      const next = await api.getRunLineage(id);
      if (generation !== lineageGeneration.current || runIdRef.current !== id) return undefined;
      setLineage(next);
      setTaskRevision((current) => Math.max(current, next.taskRevision));
      setLineageError("");
      return next;
    } catch (error) {
      if (generation === lineageGeneration.current && runIdRef.current === id) setLineageError((error as Error).message);
      return undefined;
    } finally {
      if (generation === lineageGeneration.current && runIdRef.current === id) setLineageLoading(false);
    }
  }, []);

  const refreshContext = useCallback(async (id = runIdRef.current): Promise<TaskContextView | undefined> => {
    if (!id) return undefined;
    const generation = contextGeneration.current + 1;
    contextGeneration.current = generation;
    setContextLoading(true);
    try {
      const next = await api.getRunContext(id);
      if (generation !== contextGeneration.current || runIdRef.current !== id) return undefined;
      setTaskContext(next);
      setTaskRevision((current) => Math.max(current, next.taskRevision));
      const currentDetail = contextDetailRef.current;
      const revisionId = currentDetail && next.revisions.some((revision) => revision.contextRevisionId === currentDetail.contextRevisionId)
        ? currentDetail.contextRevisionId
        : next.activeContextRevisionId;
      const detail = await api.getRunContextRevision(id, revisionId);
      if (generation !== contextGeneration.current || runIdRef.current !== id) return undefined;
      setContextDetail(detail);
      contextDetailRef.current = detail;
      setContextError("");
      return next;
    } catch (error) {
      if (generation === contextGeneration.current && runIdRef.current === id) setContextError((error as Error).message);
      return undefined;
    } finally {
      if (generation === contextGeneration.current && runIdRef.current === id) setContextLoading(false);
    }
  }, []);

  const selectContextRevision = useCallback(async (revisionId: string): Promise<void> => {
    const id = runIdRef.current;
    if (!id) return;
    const generation = contextGeneration.current + 1;
    contextGeneration.current = generation;
    setContextLoading(true);
    setContextError("");
    try {
      const detail = await api.getRunContextRevision(id, revisionId);
      if (generation !== contextGeneration.current || runIdRef.current !== id) return;
      setContextDetail(detail);
      contextDetailRef.current = detail;
    } catch (error) {
      if (generation === contextGeneration.current && runIdRef.current === id) setContextError((error as Error).message);
    } finally {
      if (generation === contextGeneration.current && runIdRef.current === id) setContextLoading(false);
    }
  }, []);

  const refreshSessionLifecycle = useCallback(async (id = runIdRef.current): Promise<void> => {
    if (!id) return;
    await Promise.all([refreshGoals(id), refreshLineage(id), refreshContext(id)]);
  }, [refreshContext, refreshGoals, refreshLineage]);

  const resetSessionLifecycle = useCallback((): void => {
    goalGeneration.current += 1;
    lineageGeneration.current += 1;
    contextGeneration.current += 1;
    setGoalList(undefined);
    setGoalDetail(undefined);
    setSelectedGoalId(undefined);
    setGoalLoading(false);
    setGoalError("");
    setLineage(undefined);
    setLineageLoading(false);
    setLineageError("");
    setTaskContext(undefined);
    setContextDetail(undefined);
    contextDetailRef.current = undefined;
    setContextLoading(false);
    setContextError("");
    setSessionBusy(undefined);
    setForkOpen(false);
  }, []);

  const applyRawEventSnapshot = useCallback((id: string, rawEvents: WsEvent[], force = false) => {
    if (force || taskEventCursor.current.taskId !== id) {
      taskEventCursor.current = { taskId: id, seq: 0 };
      eventEnvelopesRef.current = [];
      setEventEnvelopes([]);
      eventsRef.current = rawEvents;
      setEvents(rawEvents);
      return;
    }
    if (eventEnvelopesRef.current.length > 0) return;
    eventsRef.current = rawEvents;
    setEvents(rawEvents);
  }, []);

  const refreshRestartRequeueState = useCallback(async (id: string): Promise<void> => {
    const [recordResult, controlResult] = await Promise.allSettled([
      api.getRun(id),
      refreshTaskControl(id),
    ]);
    if (runIdRef.current !== id) return;
    if (recordResult.status === "fulfilled") {
      const record = recordResult.value;
      applyRawEventSnapshot(id, record.events ?? []);
      setRecordStatus(record.status);
      setRecordOutcome(record.outcome);
      setRecordFinal(record.finalOutput ?? "");
      setRecordUsage(record.totalUsage ?? { inputTokens: 0, outputTokens: 0 });
      setCwd(record.cwd ?? "");
      setTaskAutomation(record.automation);
      syncTaskMetadata(record);
      if (record.graph) setActiveGraph(record.graph);
    }
    if (recordResult.status === "rejected" || controlResult.status === "rejected" || !controlResult.value) {
      setMessage("An undispatched turn was returned to its durable queue, but exact task state is still synchronizing.");
    }
    window.setTimeout(refreshHistory, 200);
  }, [applyRawEventSnapshot, refreshHistory, refreshTaskControl, syncTaskMetadata]);

  const acceptTaskEventEnvelopes = useCallback((
    id: string,
    envelopes: TaskEventEnvelope<RawTaskEvent>[],
  ): TaskEventEnvelope<RawTaskEvent>[] => {
    if (taskEventCursor.current.taskId !== id || envelopes.length === 0) return [];
    for (const envelope of envelopes) {
      if (envelope.payload.type === "turn-control") parseTaskTurnControlEvent(envelope.payload);
      if (envelope.payload.type === "hook-activation" || envelope.payload.type === "hook-run" || envelope.payload.type === "hook-decision") {
        parseHookLifecycleEvent(envelope.payload);
      }
    }
    const before = taskEventCursor.current.seq;
    const merged = mergeTaskEventEnvelopeLedger(eventEnvelopesRef.current, envelopes);
    if (!merged.appended) return [];
    eventEnvelopesRef.current = merged.envelopes;
    taskEventCursor.current = { taskId: id, seq: merged.acceptedSeq };
    setEventEnvelopes(merged.envelopes);
    const payloads = merged.envelopes.map((envelope) => envelope.payload as WsEvent);
    eventsRef.current = payloads;
    setEvents(payloads);
    setNow(Date.now());
    return merged.envelopes.filter((envelope) => envelope.seq > before);
  }, []);

  const replayDurableTaskEvents = useCallback(async (id: string): Promise<number> => {
    const initialCursor = taskEventCursor.current;
    const afterSeq = initialCursor.taskId === id ? initialCursor.seq : 0;
    const suffix = await api.getRunTaskEventSuffix(id, afterSeq);
    const accepted = acceptTaskEventEnvelopes(id, suffix);
    if (!accepted.length) return 0;
    const appendedEvents = accepted.map((envelope) => envelope.payload as WsEvent);
    const latestEnd = appendedEvents.filter((event): event is Extract<WsEvent, { type: "run-end" }> => event.type === "run-end").at(-1);
    if (latestEnd) {
      setRecordStatus(latestEnd.status);
      setRecordOutcome(latestEnd.outcome);
      setRecordFinal(latestEnd.finalOutput);
      if (latestEnd.totalUsage) setRecordUsage(latestEnd.totalUsage);
    }
    const requeuedBeforeDispatch = appendedEvents.some(isCrashBeforeDispatchRequeue);
    const latestTurnEnd = appendedEvents.filter(
      (event): event is Extract<WsEvent, { type: "turn-end" }> => event.type === "turn-end" && !isCrashBeforeDispatchRequeue(event),
    ).at(-1);
    if (latestTurnEnd) {
      setRecordStatus(latestTurnEnd.status === "succeeded" ? "ok" : latestTurnEnd.status === "interrupted" ? "interrupted" : "error");
      setRecordFinal(latestTurnEnd.finalOutput);
      setRecordUsage(latestTurnEnd.totalUsage);
    }
    if (requeuedBeforeDispatch) await refreshRestartRequeueState(id);
    else if (appendedEvents.some(isTaskControlEvent)) void refreshTaskControl(id);
    if (appendedEvents.some(isSessionLifecycleEvent)) void refreshSessionLifecycle(id);
    return accepted.length;
  }, [acceptTaskEventEnvelopes, refreshRestartRequeueState, refreshSessionLifecycle, refreshTaskControl]);

  const refreshProjects = useCallback(async () => {
    try {
      const next = await api.getProjects();
      setProjects(next);
      setProjectsLoaded(true);
    } catch (error) {
      setProjectsLoaded(true);
      setMessage(`Could not load projects: ${(error as Error).message}`);
    }
  }, []);

  const connect = useCallback((id: string) => {
    disconnect();
    if (taskEventCursor.current.taskId !== id) {
      taskEventCursor.current = { taskId: id, seq: 0 };
    }
    const generation = wsGeneration.current;
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const afterSeq = taskEventCursor.current.seq;
    const socket = new WebSocket(
      `${protocol}://${window.location.host}/ws/tasks/${encodeURIComponent(id)}/events?afterSeq=${afterSeq}`,
    );
    wsRef.current = socket;
    let replayReason = "";
    let protocolFailed = false;
    const failProtocol = (reason: string) => {
      if (protocolFailed) return;
      protocolFailed = true;
      setMessage(reason);
      if (socket.readyState !== WebSocket.CLOSING && socket.readyState !== WebSocket.CLOSED) {
        socket.close(1002, "Invalid task event envelope");
      }
    };
    const replayFromCursor = (reason: string) => {
      if (replayReason) return;
      replayReason = reason;
      setMessage(reason);
      if (socket.readyState !== WebSocket.CLOSING && socket.readyState !== WebSocket.CLOSED) socket.close();
    };
    socket.onopen = () => {
      reconnectAttempt.current = 0;
      setMessage("");
      void refreshTaskControl(id);
    };
    socket.onmessage = (messageEvent) => {
      if (generation !== wsGeneration.current) return;
      const incoming: TaskEventEnvelope<RawTaskEvent>[] = [];
      let batchCursor = taskEventCursor.current.seq;
      for (const line of String(messageEvent.data).split("\n")) {
        if (!line.trim()) continue;
        let decoded: unknown;
        try {
          decoded = JSON.parse(line) as unknown;
        } catch {
          failProtocol("Live event protocol error: received malformed JSON.");
          break;
        }

        let envelope;
        try {
          envelope = parseTaskEventEnvelope(decoded, id);
        } catch (error) {
          failProtocol(`Live event protocol error: ${(error as Error).message}.`);
          break;
        }

        if (envelope.seq <= batchCursor) continue;
        const expectedSeq = batchCursor + 1;
        if (envelope.seq !== expectedSeq) {
          replayFromCursor(
            `Live event gap: expected sequence ${expectedSeq}, received ${envelope.seq}. Replaying from sequence ${batchCursor}…`,
          );
          break;
        }

        batchCursor = envelope.seq;
        const event = envelope.payload as WsEvent;
        incoming.push(envelope);
        if (event.type === "run-end") {
          setRecordStatus(event.status);
          setRecordOutcome(event.outcome);
          setRecordFinal(event.finalOutput);
          if (event.totalUsage) setRecordUsage(event.totalUsage);
          window.setTimeout(refreshHistory, 200);
        }
        if (event.type === "turn-end" && !isCrashBeforeDispatchRequeue(event)) {
          setRecordStatus(event.status === "succeeded" ? "ok" : event.status === "interrupted" ? "interrupted" : "error");
          setRecordOutcome(undefined);
          setRecordFinal(event.finalOutput);
          setRecordUsage(event.totalUsage);
          window.setTimeout(refreshHistory, 200);
        }
      }
      if (incoming.length) {
        let accepted: TaskEventEnvelope<RawTaskEvent>[];
        try {
          accepted = acceptTaskEventEnvelopes(id, incoming);
        } catch (error) {
          failProtocol(`Live event payload error: ${(error as Error).message}.`);
          return;
        }
        if (accepted.some((envelope) => isCrashBeforeDispatchRequeue(envelope.payload as WsEvent))) {
          window.setTimeout(() => void refreshRestartRequeueState(id), 30);
        } else if (accepted.some((envelope) => isTaskControlEvent(envelope.payload as WsEvent))) {
          window.setTimeout(() => void refreshTaskControl(id), 30);
        }
        if (accepted.some((envelope) => isSessionLifecycleEvent(envelope.payload as WsEvent))) {
          window.setTimeout(() => void refreshSessionLifecycle(id), 30);
        }
      }
    };
    socket.onerror = () => {
      if (!replayReason && !protocolFailed) setMessage("Live connection interrupted; syncing from durable history…");
    };
    socket.onclose = () => {
      if (generation !== wsGeneration.current) return;
      if (wsRef.current === socket) wsRef.current = null;
      if (protocolFailed) return;
      const attempt = reconnectAttempt.current + 1;
      reconnectAttempt.current = attempt;
      const delay = Math.min(5_000, 500 * (2 ** Math.min(attempt - 1, 4)));
      setMessage(`${replayReason || "Live connection interrupted"} Reconnecting in ${Math.ceil(delay / 1000)}s…`);
      reconnectTimer.current = window.setTimeout(() => {
        reconnectTimer.current = null;
        if (generation !== wsGeneration.current) return;
        if (replayReason) {
          // A rejected frame was never accepted into the cursor. Ask the v1
          // stream for that exact suffix again so gaps cannot be skipped by a
          // compatibility snapshot observed later in time.
          connectRef.current(id);
          return;
        }
        void api.getRun(id)
          .then((record) => {
            if (generation !== wsGeneration.current) return;
            const durableEvents = record.events ?? [];
            applyRawEventSnapshot(id, durableEvents);
            setRecordStatus(record.status);
            setRecordOutcome(record.outcome);
            setRecordFinal(record.finalOutput ?? "");
            setRecordUsage(record.totalUsage ?? { inputTokens: 0, outputTokens: 0 });
            setCwd(record.cwd ?? "");
            setTaskAutomation(record.automation);
            syncTaskMetadata(record);
            if (record.graph) setActiveGraph(record.graph);
            if (record.status !== "running") {
              setMessage(record.status === "interrupted"
                ? "The server recovered this task as interrupted. Continue one of its durable model sessions to resume work."
                : "");
              window.setTimeout(refreshHistory, 200);
            }
            connectRef.current(id);
          })
          .catch(() => {
            if (generation === wsGeneration.current) connectRef.current(id);
          });
      }, delay);
    };
  }, [acceptTaskEventEnvelopes, applyRawEventSnapshot, disconnect, refreshHistory, refreshRestartRequeueState, refreshSessionLifecycle, refreshTaskControl, syncTaskMetadata]);
  connectRef.current = connect;

  const syncRecord = useCallback(async (id: string) => {
    const record = await api.getRun(id);
    applyRawEventSnapshot(id, record.events ?? []);
    setRecordStatus(record.status);
    setRecordOutcome(record.outcome);
    setRecordPostureId(record.postureId);
    setRecordFinal(record.finalOutput ?? "");
    setRecordUsage(record.totalUsage ?? { inputTokens: 0, outputTokens: 0 });
    setCwd(record.cwd ?? "");
    setTaskAutomation(record.automation);
    syncTaskMetadata(record);
    if (record.graph) setActiveGraph(record.graph);
    return record;
  }, [applyRawEventSnapshot, syncTaskMetadata]);

  const refreshReferenceEvidence = useCallback(async (id: string, surfaceFailure = false) => {
    try {
      setResolvedReferences(await api.getRunReferences(id));
      setReferenceEvidenceError("");
    } catch (error) {
      if (surfaceFailure) {
        const message = (error as Error).message;
        setReferenceEvidenceError(message);
        setMessage(`The task command was applied, but its context ledger could not be verified: ${message}`);
      }
    }
  }, []);

  const surfaceCommandError = useCallback(async (
    error: unknown,
    action: string,
    draftKept = false,
    intentType?: TaskCommandIntent["type"],
  ): Promise<boolean> => {
    if (!(error instanceof TaskCommandClientError)) return false;
    const suffix = draftKept ? " Your draft was kept." : "";
    if (error.kind === "revision-conflict") {
      if (runId) {
        try {
          await syncRecord(runId);
        } catch {
          // The receipt still carries the authoritative conflict revision.
          if (error.receipt?.revisionBefore !== undefined) {
            setTaskRevision(error.receipt.revisionBefore);
          }
        }
      }
      setCommandNotice({
        tone: "conflict",
        text: `${action} was not applied because this task changed in another client. The latest revision was loaded; review and try again.${suffix}`,
        commandId: error.commandId,
        taskId: error.taskId,
        intentType,
      });
      return true;
    }
    if (error.kind === "known-offline") {
      setCommandNotice({
        tone: "offline",
        text: `${action} was not sent because the browser is offline. Nothing was queued.${suffix}`,
        taskId: error.taskId,
        intentType,
      });
      return true;
    }
    if (error.kind === "uncertain" || error.kind === "protocol") {
      setCommandNotice({
        tone: "uncertain",
        text: `${action} began dispatch, but its outcome is uncertain. Do not submit it again; reconcile the original command ID.${suffix}`,
        commandId: error.commandId,
        taskId: error.taskId,
        intentType,
      });
      return true;
    }
    if (error.kind === "storage") {
      setCommandNotice({
        tone: "error",
        text: `${action} was not sent because its durable command record could not be saved.${suffix}`,
        commandId: error.commandId,
        taskId: error.taskId,
        intentType,
      });
      return true;
    }
    setCommandNotice({
      tone: "error",
      text: `${action} was rejected: ${error.message}${suffix}`,
      commandId: error.commandId,
      taskId: error.taskId,
      intentType,
    });
    return true;
  }, [runId, syncRecord]);

  const selectFreshProject = useCallback(async (project?: ProjectRecord) => {
    if (runIdRef.current) return;
    await switchComposerDraftScope(freshDraftKey(project?.id, project?.root));
    setSelectedProjectId(project?.id ?? "");
    setManualFlowChoice(false);
    setFlowFit(undefined);
    setCwd(project?.root ?? "");
    if (project) window.localStorage.setItem("spaghedag.project", project.id);
  }, [switchComposerDraftScope]);

  const addProject = useCallback(async () => {
    const root = projectRootDraft.trim();
    if (!root || !projectTrusted) return;
    setProjectSaving(true);
    setMessage("");
    try {
      const project = await api.createProject({
        root,
        name: projectNameDraft.trim() || undefined,
        trusted: true,
        defaultGraphId: activeGraph.id,
        isolation: "shared",
      });
      await refreshProjects();
      await selectFreshProject(project);
      setProjectFormOpen(false);
      setSidebarOpen(false);
      setProjectRootDraft("");
      setProjectNameDraft("");
      setProjectTrusted(false);
    } catch (error) {
      setMessage(`Could not add project: ${(error as Error).message}`);
    } finally {
      setProjectSaving(false);
    }
  }, [activeGraph.id, projectNameDraft, projectRootDraft, projectTrusted, refreshProjects, selectFreshProject]);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  useEffect(() => () => disconnect(), [disconnect]);

  useEffect(() => {
    if (!active || !pageVisible) return;
    void refreshHistory();
    const timer = window.setInterval(() => void refreshHistory(), running ? 5_000 : 12_000);
    return () => window.clearInterval(timer);
  }, [active, pageVisible, refreshHistory, running]);

  useEffect(() => {
    if (!active || !pageVisible || !runId) return;
    void refreshTaskControl(runId);
    const timer = window.setInterval(() => void refreshTaskControl(runId), running ? 2_500 : 6_000);
    return () => window.clearInterval(timer);
  }, [active, pageVisible, refreshTaskControl, runId, running]);

  useEffect(() => {
    if (!active || !pageVisible || !runId) return;
    void refreshSessionLifecycle(runId);
    const timer = window.setInterval(() => void refreshSessionLifecycle(runId), running ? 6_000 : 12_000);
    return () => window.clearInterval(timer);
  }, [active, pageVisible, refreshSessionLifecycle, runId, running]);

  useEffect(() => {
    if (!projectsLoaded || selectedProjectId || runId) return;
    const remembered = window.localStorage.getItem("spaghedag.project");
    const project = projects.find((candidate) => candidate.root === autoRun?.cwd)
      ?? projects.find((candidate) => candidate.id === remembered)
      ?? projects[0];
    if (project) {
      void selectFreshProject(project);
    } else {
      setProjectFormOpen(true);
      setSidebarOpen(true);
    }
  }, [autoRun?.cwd, projects, projectsLoaded, runId, selectFreshProject, selectedProjectId]);

  useEffect(() => {
    if (!selectedProject || runId) return;
    setCwd(selectedProject.root);
    window.localStorage.setItem("spaghedag.project", selectedProject.id);
  }, [runId, selectedProject]);

  useEffect(() => {
    if (!active || !pageVisible || !runId || recordStatus !== "running") return;
    const timer = window.setInterval(() => {
      void syncRecord(runId).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [active, pageVisible, recordStatus, runId, syncRecord]);

  useEffect(() => {
    if (!runId || events.at(-1)?.type !== "reference-delivery") return;
    void refreshReferenceEvidence(runId, true);
  }, [events, refreshReferenceEvidence, runId]);

  const stageCatalogEntry = useCallback((entry: ExtensionCatalogEntry) => {
    if (!extensionCatalog) {
      setMessage("The extension catalog is not available yet. Retry the catalog before staging this definition.");
      return;
    }
    const blocked = extensionStageBlockReason(entry);
    if (blocked) {
      setMessage(`${entry.name}: ${blocked}`);
      setContextTab("extensions");
      return;
    }
    if (stagedExtensions.some((item) => item.extensionId === entry.id)) {
      setMessage(`${entry.name} is already staged for this turn. Edit its argument chip instead of adding an ambiguous duplicate.`);
      return;
    }
    setStagedExtensions((current) => stageExtension(current, entry, extensionCatalog.digest));
    setMessage(entry.support === "degraded"
      ? `${entry.name} is staged with degraded compatibility. Review its warnings before sending.`
      : "");
  }, [extensionCatalog, stagedExtensions]);

  const mutateMcpRegistry = useCallback(async (intent: McpRegistryCommandIntent): Promise<boolean> => {
    if (!mcpCatalog || mcpCatalog.frozen || mcpCommandLock || mcpBusy) return false;
    setMcpBusy(intent.type);
    setMcpNotice(undefined);
    try {
      const receipt = await dispatchMcpRegistryCommand({ expectedRevision: mcpCatalog.revision, intent });
      setMcpNotice({
        tone: "success",
        text: `${intent.type === "mcp.delete" ? "Deleted" : intent.type === "mcp.set-enabled" ? intent.enabled ? "Enabled" : "Disabled" : "Saved"} MCP configuration at registry revision ${receipt.revisionAfter}.`,
      });
      await loadMcpCatalog();
      return true;
    } catch (error) {
      if (error instanceof McpCommandClientError) {
        if (error.kind === "uncertain") {
          const records = await listUncertainMcpCommands().catch(() => []);
          setMcpCommandLock(records.find((record) => record.commandId === error.details.commandId) ?? records[0]);
          setMcpNotice({ tone: "uncertain", text: `${error.message} The original command is locked and must not be replaced.` });
          return false;
        }
        if (error.kind === "revision-conflict") await loadMcpCatalog();
      }
      setMcpNotice({ tone: "error", text: (error as Error).message });
      return false;
    } finally {
      setMcpBusy(undefined);
    }
  }, [loadMcpCatalog, mcpBusy, mcpCatalog, mcpCommandLock]);

  const reconcileMcpCommand = useCallback(async (commandId: string): Promise<void> => {
    setMcpBusy("reconcile");
    try {
      const receipt = await reconcileMcpRegistryCommand(commandId);
      setMcpCommandLock(undefined);
      setMcpNotice({ tone: "success", text: `Original MCP command reconciled as applied at revision ${receipt.revisionAfter}.` });
      const remaining = await listUncertainMcpCommands();
      setMcpCommandLock(remaining[0]);
      await loadMcpCatalog();
    } catch (error) {
      if (error instanceof McpCommandClientError && error.kind !== "uncertain" && error.kind !== "known-offline") {
        const remaining = await listUncertainMcpCommands().catch(() => []);
        setMcpCommandLock(remaining[0]);
        await loadMcpCatalog();
      }
      setMcpNotice({ tone: error instanceof McpCommandClientError && error.kind === "uncertain" ? "uncertain" : "error", text: (error as Error).message });
    } finally {
      setMcpBusy(undefined);
    }
  }, [loadMcpCatalog]);

  const mutatePluginRegistry = useCallback(async (intent: PluginRegistryCommandIntent): Promise<boolean> => {
    if (!pluginCatalog || pluginCommandLock || pluginBusy) return false;
    setPluginBusy(intent.type);
    setPluginNotice(undefined);
    try {
      const receipt = await dispatchPluginRegistryCommand({ expectedRevision: pluginCatalog.revision, intent });
      setPluginNotice({
        tone: "success",
        text: `${intent.type === "plugin.delete" ? "Deleted live pointer" : intent.type === "plugin.set-enabled" ? intent.enabled ? "Enabled" : "Disabled" : intent.type === "plugin.set-hook-trust" ? "Stored exact hook authorization" : "Installed immutable revision"} at plugin registry revision ${receipt.revisionAfter}.`,
      });
      await loadPluginCatalog();
      return true;
    } catch (error) {
      if (error instanceof PluginCommandClientError) {
        if (error.kind === "uncertain") {
          const records = await listUncertainPluginCommands().catch(() => []);
          setPluginCommandLock(records.find((record) => record.commandId === error.details.commandId) ?? records[0]);
          setPluginNotice({ tone: "uncertain", text: `${error.message} The original envelope is locked and must not be replaced.` });
          return false;
        }
        if (error.kind === "revision-conflict") await loadPluginCatalog();
      }
      setPluginNotice({ tone: "error", text: (error as Error).message });
      return false;
    } finally {
      setPluginBusy(undefined);
    }
  }, [loadPluginCatalog, pluginBusy, pluginCatalog, pluginCommandLock]);

  const reconcilePluginCommand = useCallback(async (commandId: string): Promise<void> => {
    setPluginBusy("reconcile");
    try {
      const receipt = await reconcilePluginRegistryCommand(commandId);
      setPluginCommandLock(undefined);
      setPluginNotice({ tone: "success", text: `Original plugin command replayed and confirmed applied at revision ${receipt.revisionAfter}.` });
      const remaining = await listUncertainPluginCommands();
      setPluginCommandLock(remaining[0]);
      await loadPluginCatalog();
    } catch (error) {
      if (error instanceof PluginCommandClientError && error.kind !== "uncertain" && error.kind !== "known-offline") {
        const remaining = await listUncertainPluginCommands().catch(() => []);
        setPluginCommandLock(remaining[0]);
        await loadPluginCatalog();
      }
      setPluginNotice({ tone: error instanceof PluginCommandClientError && error.kind === "uncertain" ? "uncertain" : "error", text: (error as Error).message });
    } finally {
      setPluginBusy(undefined);
    }
  }, [loadPluginCatalog]);

  const stagePluginMcp = useCallback((server: McpServerInput, _owner: PluginComponentOwner): void => {
    if (!mcpCatalog || runId) return;
    const current = mcpSelection.mode === "explicit" ? mcpSelection.serverIds ?? [] : [];
    if (current.includes(server.serverId)) {
      setMessage(`${server.name} is already staged in the exact MCP set.`);
      return;
    }
    const serverIds = [...current, server.serverId];
    if (serverIds.length > mcpCatalog.limits.maxSelectedServers) {
      setMessage(`A task can stage at most ${mcpCatalog.limits.maxSelectedServers} MCP servers.`);
      return;
    }
    setMcpSelection(bindMcpSelection(mcpCatalog, "explicit", serverIds));
    setMessage(`${server.name} was staged by its plugin-owned stable MCP ID. Admission will validate the composed catalog.`);
  }, [mcpCatalog, mcpSelection, runId]);

  const start = useCallback(async (prompt: string, directory: string, options?: { rebind?: boolean }) => {
    const text = prompt.trim();
    if (!text || startDispatchRef.current) return;
    const submissionScope = draftScopeRef.current;
    const stagedReferences = readyReferenceDescriptors(references);
    if (stagedReferences.length !== references.length) {
      setMessage("Wait for every context upload to finish, or remove the failed reference, before starting this task.");
      return;
    }
    // Digest binding: an empty effective MCP set never blocks on drift (it
    // rebinds silently); a non-empty stale set rebinds only through the
    // operator's explicit bind-and-start action. Staged skills rebind the
    // same way, re-resolved against the current catalog.
    const mcpStale = mcpBindingStale(mcpCatalog, mcpSelection, pluginMcpCandidates);
    const effectiveMcpEmpty = mcpSelection.mode === "none"
      || (mcpSelection.mode === "explicit" && (mcpSelection.serverIds?.length ?? 0) === 0)
      || (mcpSelection.mode === "enabled" && (mcpCatalog?.entries.filter((entry) => entry.enabled).length ?? 0) === 0);
    const rebindMcpNow = mcpStale && (options?.rebind === true || effectiveMcpEmpty);
    const submittedMcpSelection = rebindMcpNow && mcpCatalog
      ? rebindMcpSelection(mcpSelection, mcpCatalog.digest)
      : mcpSelection;
    const extStale = stagedSnapshotsStale(composerExtensionCatalog, stagedExtensions);
    const submittedStaged = options?.rebind === true && extStale && composerExtensionCatalog
      ? rebindStagedExtensions(stagedExtensions, composerExtensionCatalog)
      : stagedExtensions;
    const extensionProblems = stagedExtensionIssues(composerExtensionCatalog, submittedStaged);
    if (extensionProblems.length) {
      setMessage(`Review the staged extension${extensionProblems.length === 1 ? "" : "s"}: ${extensionProblems.join(" ")}`);
      setContextTab("extensions");
      return;
    }
    const extensionSelection = buildExtensionSelection(
      submittedStaged,
      implicitExtensions,
      extensionCatalog?.digest,
    );
    const mcpProblems = mcpSelectionIssues(mcpCatalog, submittedMcpSelection, pluginMcpCandidates);
    if (mcpProblems.length) {
      setMessage(`Review MCP task configuration: ${mcpProblems.join(" ")}`);
      setContextTab("mcp");
      return;
    }
    const pluginProblems = pluginSelectionIssues(pluginCatalog, pluginSelection);
    if (pluginProblems.length) {
      setMessage(`Review plugin task admission: ${pluginProblems.join(" ")}`);
      setContextTab("plugins");
      return;
    }
    if (agentProfileProblems.length) {
      setMessage(`Review agent profile admission: ${agentProfileProblems.join(" ")}`);
      setContextTab("agents");
      return;
    }
    const project = projects.find((candidate) => candidate.id === selectedProjectId);
    if (!project && !directory.trim()) {
      setMessage("Choose or add a trusted project before starting this task.");
      setProjectFormOpen(true);
      return;
    }
    setMessage("");
    setCommandNotice(null);
    setLifecycleNotice(null);
    startDispatchRef.current = true;
    setTaskControlBusy("task.start");
    try {
      // The posture is plain data: the composer applies it to the graph it
      // sends (the full patched graph remains the contract) and postureId
      // rides the record as provenance of the choice.
      const selectedPosture = activeGraph.postures?.find((posture) => posture.id === postureId);
      const startedGraph = selectedPosture
        ? applyGraphPosture(activeGraph, selectedPosture.id)
        : activeGraph;
      const started = await api.startRun({
        graph: startedGraph,
        prompt: text,
        ...(project ? { projectId: project.id } : { cwd: directory.trim() }),
        ...(permissionMode ? { permissionMode } : {}),
        ...(selectedPosture ? { postureId: selectedPosture.id } : {}),
        ...(stagedReferences.length ? { references: stagedReferences } : {}),
        extensions: extensionSelection,
        mcp: submittedMcpSelection,
        plugins: pluginSelection,
        ...(reachableAgentProfileNodes.length && agentProfileCatalog ? { agentProfiles: { expectedCatalogDigest: agentProfileCatalog.digest } } : {}),
      });
      disconnect();
      const submittedScopeStillSelected = draftScopeRef.current === submissionScope;
      await clearComposerDraft(submissionScope);
      await switchComposerDraftScope(taskDraftKey(started.value.runId), {
        saveCurrent: !submittedScopeStillSelected,
        fallback: emptyComposerDraftState(),
      });
      setTaskPrompt(text);
      setRequestedReferences(stagedReferences);
      setResolvedReferences([]);
      const acknowledged = new Set(started.value.referenceIds);
      if (stagedReferences.length && stagedReferences.some((reference) => !acknowledged.has(reference.id))) {
        setReferenceEvidenceError("The applied command did not acknowledge every requested reference ID.");
        setCommandNotice({
          tone: "error",
          text: "Task started, but the server did not prove that every requested context reference was frozen. Do not resend the task; inspect the context ledger before assuming a model received it.",
          commandId: started.receipt.commandId,
          taskId: started.value.runId,
        });
      } else {
        setReferenceEvidenceError("");
      }
      if (!started.value.mcpDigest || !/^[0-9a-f]{64}$/.test(started.value.mcpDigest)) {
        setCommandNotice({
          tone: "error",
          text: "Task started, but its applied receipt did not include a valid frozen MCP digest. Do not resend it; inspect the task MCP snapshot before trusting tool configuration.",
          commandId: started.receipt.commandId,
          taskId: started.value.runId,
        });
      }
      if (!started.value.pluginDigest || !/^[0-9a-f]{64}$/.test(started.value.pluginDigest)) {
        setCommandNotice({
          tone: "error",
          text: "Task started, but its applied receipt did not include a valid frozen plugin digest. Do not resend it; inspect the immutable task plugin snapshot before trusting component visibility.",
          commandId: started.receipt.commandId,
          taskId: started.value.runId,
        });
      }
      if (reachableAgentProfileNodes.length && (!started.value.agentProfileDigest || !/^[0-9a-f]{64}$/.test(started.value.agentProfileDigest))) {
        setCommandNotice({
          tone: "error",
          text: "Task started, but its applied receipt did not include a valid frozen agent-profile digest. Do not resend it; inspect the immutable task profile snapshot before trusting the mounted lanes.",
          commandId: started.receipt.commandId,
          taskId: started.value.runId,
        });
      }
      setEvents([]);
      eventsRef.current = [];
      setStuckToBottom(true);
      setUnseenCards(0);
      timelineLengthRef.current = 0;
      setRecordPostureId(selectedPosture?.id);
      setRecordFinal("");
      setRecordUsage({ inputTokens: 0, outputTokens: 0 });
      setTaskTitleValue("");
      setTaskPinned(false);
      setTaskArchived(false);
      setTaskRevision(started.receipt.revisionAfter ?? 1);
      resetSessionLifecycle();
      runIdRef.current = started.value.runId;
      setRunId(started.value.runId);
      setRecordStatus("running");
      setRecordOutcome(undefined);
      setTaskControl(undefined);
      setTaskControlError("");
      taskEventCursor.current = { taskId: started.value.runId, seq: 0 };
      connect(started.value.runId);
      void refreshTaskControl(started.value.runId);
      void refreshSessionLifecycle(started.value.runId);
      if (stagedReferences.length) {
        window.setTimeout(() => void refreshReferenceEvidence(started.value.runId, true), 80);
      }
      window.setTimeout(refreshHistory, 300);
    } catch (error) {
      if (error instanceof TaskCommandClientError
        && (error.kind === "uncertain" || error.kind === "protocol")
        && error.commandId && error.taskId) {
        const lock: ComposerDraftCommandLock = {
          commandId: error.commandId,
          taskId: error.taskId,
          intentType: "task.start",
          createdAt: Date.now(),
        };
        const locked = rememberComposerDraft(submissionScope, { ...draftSnapshotRef.current, lock });
        if (draftScopeRef.current === submissionScope) applyComposerDraft(locked);
        try {
          await putComposerDraft(submissionScope, locked);
          setDraftStorageError("");
        } catch (storageError) {
          setDraftStorageError(`The exact task.start draft is locked in this tab, but durable draft storage failed: ${(storageError as Error).message}`);
        }
      }
      if (!await surfaceCommandError(error, "Start task", true, "task.start")) {
        setMessage(`Could not start task: ${(error as Error).message}`);
      }
    } finally {
      startDispatchRef.current = false;
      setTaskControlBusy(undefined);
    }
  }, [activeGraph, agentProfileCatalog, agentProfileProblems, applyComposerDraft, clearComposerDraft, composerExtensionCatalog, connect, disconnect, extensionCatalog, implicitExtensions, mcpCatalog, mcpSelection, permissionMode, pluginCatalog, pluginMcpCandidates, pluginSelection, postureId, projects, reachableAgentProfileNodes.length, references, refreshHistory, refreshReferenceEvidence, refreshSessionLifecycle, refreshTaskControl, rememberComposerDraft, resetSessionLifecycle, selectedProjectId, stagedExtensions, surfaceCommandError, switchComposerDraftScope]);

  useEffect(() => {
    if (autoRun && !autoStarted.current && (autoRun.cwd?.trim() || selectedProject)) {
      autoStarted.current = true;
      void start(autoRun.prompt, selectedProject?.root ?? autoRun.cwd ?? "");
    }
  }, [autoRun, selectedProject, start]);

  const loadTranscript = useCallback(async (id: string) => {
    setMessage("");
    try {
      const record = await api.getRun(id);
      await switchComposerDraftScope(taskDraftKey(record.id));
      disconnect();
      const loadedGraph = record.graph ?? graph;
      resetSessionLifecycle();
      runIdRef.current = record.id;
      setRunId(record.id);
      setTaskPrompt(record.prompt ?? "");
      setRequestedReferences([]);
      setResolvedReferences([]);
      setReferenceEvidenceError("");
      setCwd(record.cwd ?? "");
      const boundProject = projects.find((project) =>
        project.id === record.projectId || (!record.projectId && project.root === record.cwd));
      setSelectedProjectId(boundProject?.id ?? "");
      setActiveGraph(loadedGraph);
      applyRawEventSnapshot(record.id, record.events ?? [], true);
      setRecordStatus(record.status);
      setRecordOutcome(record.outcome);
      setRecordPostureId(record.postureId);
      setRecordFinal(record.finalOutput ?? "");
      setRecordUsage(record.totalUsage ?? { inputTokens: 0, outputTokens: 0 });
      setTaskAutomation(record.automation);
      syncTaskMetadata(record);
      setTaskControl(undefined);
      setTaskControlError("");
      setTaskControlBusy(undefined);
      setCommandNotice(null);
      setTaskLoadError(undefined);
      setVisibleTimelineCount(TIMELINE_WINDOW_SIZE);
      setStuckToBottom(true);
      setUnseenCards(0);
      timelineLengthRef.current = 0;
      connect(record.id);
      void refreshTaskControl(record.id);
      void refreshSessionLifecycle(record.id);
      void refreshReferenceEvidence(record.id);
      setSidebarOpen(false);
    } catch (error) {
      console.error("task load failed", error);
      setTaskLoadError({ id, message: (error as Error).message });
      setMessage(`Could not load task: ${(error as Error).message}`);
    }
  }, [applyRawEventSnapshot, connect, disconnect, graph, projects, refreshReferenceEvidence, refreshSessionLifecycle, refreshTaskControl, resetSessionLifecycle, switchComposerDraftScope, syncTaskMetadata]);

  useEffect(() => {
    if (!active || !openTask || lastExternalTaskRequest.current === openTask.requestId) return;
    lastExternalTaskRequest.current = openTask.requestId;
    void loadTranscript(openTask.taskId);
  }, [active, loadTranscript, openTask]);

  const newTask = useCallback(async () => {
    const freshKey = freshDraftKey(selectedProject?.id, selectedProject?.root ?? cwd);
    await switchComposerDraftScope(freshKey);
    disconnect();
    runIdRef.current = null;
    setRunId(null);
    setRecordStatus("idle");
    setRecordOutcome(undefined);
    setRecordPostureId(undefined);
    setRecordFinal("");
    setRecordUsage({ inputTokens: 0, outputTokens: 0 });
    setTaskLoadError(undefined);
    setVisibleTimelineCount(TIMELINE_WINDOW_SIZE);
    setStuckToBottom(true);
    setUnseenCards(0);
    timelineLengthRef.current = 0;
    setTaskPrompt("");
    setTaskAutomation(undefined);
    setRequestedReferences([]);
    setResolvedReferences([]);
    setReferenceEvidenceError("");
    setEvents([]);
    eventsRef.current = [];
    setEventEnvelopes([]);
    eventEnvelopesRef.current = [];
    taskEventCursor.current = { taskId: null, seq: 0 };
    taskControlGeneration.current += 1;
    resetSessionLifecycle();
    setTaskControl(undefined);
    setTaskControlLoading(false);
    setTaskControlError("");
    setTaskControlBusy(undefined);
    setMessage("");
    setLifecycleNotice(null);
    setTaskTitleValue("");
    setTaskPinned(false);
    setTaskArchived(false);
    setTaskRevision(0);
    setCommandNotice(null);
    setReconcilingCommand(null);
    setTaskMenuOpen(false);
    setRenamingTask(false);
    setShowArchived(false);
    setContinuationNode("");
    if (selectedProject) setCwd(selectedProject.root);
    setSidebarOpen(false);
  }, [cwd, disconnect, resetSessionLifecycle, selectedProject, switchComposerDraftScope]);

  const handleSessionCommandError = useCallback(async (
    error: unknown,
    intentType: SessionLifecycleIntent,
    action: string,
  ): Promise<void> => {
    if (error instanceof TaskCommandClientError
      && (error.kind === "uncertain" || error.kind === "protocol")
      && error.commandId
      && error.taskId) {
      rememberSessionCommandLock({ taskId: error.taskId, commandId: error.commandId, intentType });
    }
    if (!await surfaceCommandError(error, action, true, intentType)) {
      setCommandNotice({ tone: "error", text: `${action} failed: ${(error as Error).message}`, taskId: runId ?? undefined, intentType });
    }
  }, [rememberSessionCommandLock, runId, surfaceCommandError]);

  const createGoal = useCallback(async (input: {
    objective: string;
    budget: Parameters<typeof api.setRunGoal>[0]["budget"];
    verification: Parameters<typeof api.setRunGoal>[0]["verification"];
  }): Promise<boolean> => {
    if (!runId || !goalList || sessionCommandLock) return false;
    const goalId = createTaskCommandUuid();
    setSessionBusy("goal.set");
    setGoalError("");
    setCommandNotice(null);
    try {
      const command = await api.setRunGoal({
        taskId: runId,
        expectedRevision: goalList.taskRevision,
        goalId,
        ...input,
      });
      setTaskRevision(command.receipt.revisionAfter ?? goalList.taskRevision + 1);
      clearSessionCommandLock(runId, command.receipt.commandId);
      setSelectedGoalId(goalId);
      setCommandNotice({ tone: "success", text: "Durable goal created. Goal pause is separate from queue admission.", commandId: command.receipt.commandId, taskId: runId, intentType: "goal.set" });
      await Promise.all([refreshGoals(runId), refreshContext(runId), refreshLineage(runId), refreshTaskControl(runId)]);
      return true;
    } catch (error) {
      await handleSessionCommandError(error, "goal.set", "Create durable goal");
      setGoalError((error as Error).message);
      return false;
    } finally {
      setSessionBusy(undefined);
    }
  }, [clearSessionCommandLock, goalList, handleSessionCommandError, refreshContext, refreshGoals, refreshLineage, refreshTaskControl, runId, sessionCommandLock]);

  const updateGoal = useCallback(async (goalId: string, update: GoalUpdateInput): Promise<boolean> => {
    if (!runId || !goalList || sessionCommandLock) return false;
    setSessionBusy("goal.update");
    setGoalError("");
    setCommandNotice(null);
    try {
      const command = await api.updateRunGoal({
        taskId: runId,
        expectedRevision: goalList.taskRevision,
        goalId,
        ...update,
      });
      setTaskRevision(command.receipt.revisionAfter ?? goalList.taskRevision + 1);
      clearSessionCommandLock(runId, command.receipt.commandId);
      setSelectedGoalId(goalId);
      setCommandNotice({ tone: "success", text: "Goal record updated with a revision-checked durable receipt.", commandId: command.receipt.commandId, taskId: runId, intentType: "goal.update" });
      await Promise.all([refreshGoals(runId), refreshContext(runId), refreshLineage(runId), refreshTaskControl(runId)]);
      return true;
    } catch (error) {
      await handleSessionCommandError(error, "goal.update", "Update durable goal");
      setGoalError((error as Error).message);
      return false;
    } finally {
      setSessionBusy(undefined);
    }
  }, [clearSessionCommandLock, goalList, handleSessionCommandError, refreshContext, refreshGoals, refreshLineage, refreshTaskControl, runId, sessionCommandLock]);

  const compactContext = useCallback(async (input: {
    summary: string;
    reason?: string;
    summarySourceEventSeq?: number;
  }): Promise<boolean> => {
    if (!runId || !taskContext || !taskContext.eligibility.canCompact || sessionCommandLock) return false;
    const contextRevisionId = createTaskCommandUuid();
    setSessionBusy("context.compact");
    setContextError("");
    setCommandNotice(null);
    try {
      const command = await api.compactRunContext({
        taskId: runId,
        expectedRevision: taskContext.taskRevision,
        contextRevisionId,
        baseContextRevisionId: taskContext.activeContextRevisionId,
        expectedHeadSeq: taskContext.eligibility.headSeq,
        ...input,
      });
      setTaskRevision(command.receipt.revisionAfter ?? taskContext.taskRevision + 1);
      clearSessionCommandLock(runId, command.receipt.commandId);
      setCommandNotice({ tone: "success", text: "Compacted context revision created. The transcript remains intact; later turns use fresh-session replay.", commandId: command.receipt.commandId, taskId: runId, intentType: "context.compact" });
      await Promise.all([refreshContext(runId), refreshLineage(runId), refreshTaskControl(runId)]);
      return true;
    } catch (error) {
      await handleSessionCommandError(error, "context.compact", "Compact context");
      setContextError((error as Error).message);
      return false;
    } finally {
      setSessionBusy(undefined);
    }
  }, [clearSessionCommandLock, handleSessionCommandError, refreshContext, refreshLineage, refreshTaskControl, runId, sessionCommandLock, taskContext]);

  const openForkDialog = useCallback((): void => {
    if (!runId) return;
    setTaskMenuOpen(false);
    setForkOpen(true);
    void Promise.all([refreshLineage(runId), refreshGoals(runId), refreshContext(runId), refreshTaskControl(runId)]);
  }, [refreshContext, refreshGoals, refreshLineage, refreshTaskControl, runId]);

  const createFork = useCallback(async (goalInheritance: TaskForkGoalInheritance): Promise<void> => {
    const boundary = lineage?.eligibleBoundary;
    if (!runId || !lineage || !boundary || !lineage.eligibility.canFork || sessionCommandLock) return;
    const childTaskId = createTaskCommandUuid();
    setSessionBusy("task.fork");
    setLineageError("");
    setCommandNotice(null);
    try {
      const command = await api.forkRun({
        taskId: runId,
        expectedRevision: lineage.taskRevision,
        childTaskId,
        baseTurnId: boundary.baseTurnId,
        expectedHeadSeq: boundary.headSeq,
        goalInheritance,
      });
      let resultValid = true;
      let resultEvidenceError = "";
      try {
        parseTaskForkResult(command.value, runId, childTaskId);
      } catch (receiptError) {
        resultValid = false;
        resultEvidenceError = (receiptError as Error).message;
      }
      setTaskRevision(command.receipt.revisionAfter ?? lineage.taskRevision + 1);
      clearSessionCommandLock(runId, command.receipt.commandId);
      setForkOpen(false);
      await refreshHistory();
      await loadTranscript(childTaskId);
      if (resultValid) {
        setCommandNotice({
          tone: "success",
          text: `Conversation fork created in an isolated Git worktree from turn ${boundary.baseTurnId.slice(0, 10)}. Parent task and completed external effects were not rewound.`,
          commandId: command.receipt.commandId,
          taskId: runId,
          intentType: "task.fork",
        });
      } else {
        setCommandNotice({
          tone: "error",
          text: `Fork was confirmed applied, but its result evidence was invalid: ${resultEvidenceError}. The known child ID was opened; do not create another fork.`,
          commandId: command.receipt.commandId,
          taskId: runId,
          intentType: "task.fork",
        });
      }
    } catch (error) {
      await handleSessionCommandError(error, "task.fork", "Create conversation fork");
      setLineageError((error as Error).message);
    } finally {
      setSessionBusy(undefined);
    }
  }, [clearSessionCommandLock, handleSessionCommandError, lineage, loadTranscript, refreshHistory, runId, sessionCommandLock]);

  const recoverTask = useCallback(async () => {
    if (!runId || recordStatus !== "interrupted") return;
    setRecoveringTask(true);
    setCommandNotice(null);
    setMessage("");
    try {
      const recovered = await api.recoverRun(runId, taskRevision);
      setTaskRevision(recovered.receipt.revisionAfter ?? taskRevision + 1);
      disconnect();
      await syncRecord(runId);
      setRecordStatus("running");
      setRecordOutcome(undefined);
      connect(runId);
      setCommandNotice({
        tone: "success",
        text: `Recovery resumed from the verified ${recovered.value.frontier.nodeId} frontier.`,
        commandId: recovered.receipt.commandId,
        taskId: runId,
      });
      window.setTimeout(refreshHistory, 200);
    } catch (error) {
      if (!await surfaceCommandError(error, "Recover task")) {
        setMessage(`Could not recover task: ${(error as Error).message}`);
      }
    } finally {
      setRecoveringTask(false);
    }
  }, [connect, disconnect, recordStatus, refreshHistory, runId, surfaceCommandError, syncRecord, taskRevision]);

  const clearAcceptedSteerText = useCallback(async (
    scopeKey: string,
    submitted: ComposerDraftState,
  ): Promise<void> => {
    const currentScope = draftScopeRef.current === scopeKey;
    const current = currentScope ? draftSnapshotRef.current : draftMemoryRef.current.get(scopeKey);
    if (current && current.text !== submitted.text) return;
    const base = current ?? submitted;
    const next: ComposerDraftState = { ...base, text: "" };
    delete next.lock;
    const remembered = rememberComposerDraft(scopeKey, next);
    if (currentScope) applyComposerDraft(remembered);
    try {
      await putComposerDraft(scopeKey, remembered);
      setDraftStorageError("");
    } catch (error) {
      setDraftStorageError(`The accepted steer text was cleared here, but durable draft storage failed: ${(error as Error).message}`);
    }
  }, [applyComposerDraft, rememberComposerDraft]);

  const enqueuePrompt = useCallback(async () => {
    if (!runId || !taskControl || !draft.trim() || draftLock || enqueueDispatchRef.current) return;
    const submissionScope = draftScopeRef.current;
    const submittedDraft: ComposerDraftState = {
      text: draft,
      references,
      extensions: stagedExtensions,
      implicitPolicy: implicitExtensions,
      mcpSelection,
      pluginSelection,
      delivery,
    };
    // Client-side executor preference: an explicit operator selection wins,
    // then the active turn's node, then the newest execute-stage (write-
    // capable) session, then the newest session — never a read-only judge
    // lane by accident.
    const nodeId = continuationNode
      || preferredContinuationNode(sessionNodes, taskControl.activeTurn?.nodeId);
    if (!nodeId) {
      setMessage("No exact resumable model node is available for this queued prompt.");
      return;
    }
    const stagedReferences = readyReferenceDescriptors(references);
    if (stagedReferences.length !== references.length) {
      setMessage("Wait for every context upload to finish, or remove the failed reference, before queueing this prompt.");
      return;
    }
    const extensionProblems = stagedExtensionIssues(extensionCatalog, stagedExtensions);
    if (extensionProblems.length) {
      setMessage(`Review the staged extension${extensionProblems.length === 1 ? "" : "s"}: ${extensionProblems.join(" ")}`);
      setContextTab("extensions");
      return;
    }
    const extensionSelection = buildExtensionSelection(
      stagedExtensions,
      implicitExtensions,
      extensionCatalog?.digest,
    );
    setMessage("");
    setCommandNotice(null);
    enqueueDispatchRef.current = true;
    setTaskControlBusy("prompt.enqueue");
    try {
      const queued = await api.enqueueRunPrompt(
        runId,
        nodeId,
        draft.trim(),
        taskControl.taskRevision,
        stagedReferences,
        extensionSelection,
      );
      setTaskRevision(queued.receipt.revisionAfter ?? taskControl.taskRevision + 1);
      await clearComposerDraft(submissionScope);
      let queueReceipt;
      try {
        queueReceipt = parsePromptEnqueueResult(queued.value, nodeId);
      } catch (receiptError) {
        setCommandNotice({
          tone: "error",
          text: `The enqueue command is confirmed applied, but its queue receipt was invalid: ${(receiptError as Error).message}. The accepted draft was cleared and must not be re-sent.`,
          commandId: queued.receipt.commandId,
          taskId: runId,
        });
        await refreshTaskControl(runId);
        return;
      }
      setRequestedReferences((current) => [...current, ...stagedReferences.filter((reference) => !current.some((item) => item.id === reference.id))]);
      const acknowledged = new Set(queueReceipt.referenceIds);
      if (stagedReferences.length && stagedReferences.some((reference) => !acknowledged.has(reference.id))) {
        setReferenceEvidenceError("The queued prompt did not acknowledge every requested reference ID.");
        setCommandNotice({
          tone: "error",
          text: "The prompt was queued, but the server did not prove every requested context snapshot. Do not resend it; inspect the queue receipt and context ledger.",
          commandId: queued.receipt.commandId,
          taskId: runId,
        });
      } else {
        setCommandNotice({
          tone: "success",
          text: `Queued follow-up #${queueReceipt.ordinal} at FIFO position ${queueReceipt.position}.`,
          commandId: queued.receipt.commandId,
          taskId: runId,
        });
      }
      await refreshTaskControl(runId);
      if (stagedReferences.length) window.setTimeout(() => void refreshReferenceEvidence(runId, true), 80);
      refreshHistory();
    } catch (error) {
      if (
        error instanceof TaskCommandClientError
        && (error.kind === "uncertain" || error.kind === "protocol")
        && error.commandId
      ) {
        const lock: ComposerDraftCommandLock = {
          commandId: error.commandId,
          taskId: runId,
          intentType: "prompt.enqueue",
          createdAt: Date.now(),
        };
        const lockedState: ComposerDraftState = { ...submittedDraft, lock };
        if (draftScopeRef.current === submissionScope) applyComposerDraft(lockedState);
        const remembered = rememberComposerDraft(submissionScope, lockedState);
        try {
          await putComposerDraft(submissionScope, remembered);
          setDraftStorageError("");
        } catch (storageError) {
          setDraftStorageError(`The locked draft remains in this tab, but durable storage failed: ${(storageError as Error).message}`);
        }
      }
      if (!await surfaceCommandError(error, "Queue prompt", true)) {
        setMessage(`Could not queue prompt: ${(error as Error).message}`);
      }
    } finally {
      enqueueDispatchRef.current = false;
      setTaskControlBusy(undefined);
    }
  }, [applyComposerDraft, clearComposerDraft, continuationNode, delivery, draft, draftLock, extensionCatalog, implicitExtensions, mcpSelection, pluginSelection, references, refreshHistory, refreshReferenceEvidence, refreshTaskControl, rememberComposerDraft, runId, sessionNodes, stagedExtensions, surfaceCommandError, taskControl]);

  const steerPrompt = useCallback(async () => {
    if (!runId || !taskControl || delivery.mode !== "steer" || draftLock || steerDispatchRef.current) return;
    const target = taskControl.steerTargets.find((candidate) =>
      candidate.turnId === delivery.turnId && candidate.nodeId === delivery.nodeId);
    if (!target || target.mode !== "immediate" || target.availability !== "ready") {
      setMessage("The selected same-turn steer target is no longer authoritative. Nothing was queued; choose Queue next or another ready target.");
      return;
    }
    if (references.length || stagedExtensions.length) {
      setMessage("Steer is exact raw text only. Remove staged context and explicit extensions, or choose Queue next to deliver them.");
      return;
    }
    const alias = recognizedExtensionAliasInPrompt(draft, extensionCatalog);
    if (alias) {
      setMessage(`“${alias}” resolves to a known extension. Queue this prompt to deliver the extension, or remove the alias before steering.`);
      return;
    }
    const promptIssue = steerPromptIssue(draft);
    if (promptIssue) {
      setMessage(promptIssue);
      return;
    }
    const submissionScope = draftScopeRef.current;
    const submittedDraft: ComposerDraftState = {
      text: draft,
      references,
      extensions: stagedExtensions,
      implicitPolicy: implicitExtensions,
      mcpSelection,
      pluginSelection,
      delivery,
    };
    setMessage("");
    setCommandNotice(null);
    steerDispatchRef.current = true;
    setTaskControlBusy(`turn.steer:${target.turnId}:${target.nodeId}`);
    try {
      const steered = await api.steerRunTurn(
        runId,
        target.turnId,
        target.nodeId,
        draft,
        taskControl.taskRevision,
      );
      setTaskRevision(steered.receipt.revisionAfter ?? taskControl.taskRevision + 1);
      await clearAcceptedSteerText(submissionScope, submittedDraft);
      let result;
      try {
        result = parseTaskTurnSteerResult(steered.value, {
          turnId: target.turnId,
          nodeId: target.nodeId,
          promptBytes: new TextEncoder().encode(draft).byteLength,
        });
      } catch (receiptError) {
        setCommandNotice({
          tone: "error",
          text: `The steer command is confirmed applied, but its adapter evidence was invalid: ${(receiptError as Error).message}. The exact text was cleared and must not be sent again.`,
          commandId: steered.receipt.commandId,
          taskId: runId,
          intentType: "turn.steer",
        });
        await refreshTaskControl(runId);
        return;
      }
      const effectiveAdapterEvidence = result.hookActivationId !== undefined
        && result.effectivePromptSha256 !== undefined
        && result.effectivePromptBytes !== undefined
        ? ` Submitted raw text was ${result.promptBytes} UTF-8 bytes (SHA-256 ${result.promptSha256.slice(0, 12)}…); hook activation ${result.hookActivationId} produced ${result.effectivePromptBytes} adapter-bound bytes (SHA-256 ${result.effectivePromptSha256.slice(0, 12)}…). Added hook context is not exposed.`
        : ` Submitted raw text and adapter-bound payload matched at ${result.promptBytes} UTF-8 bytes (SHA-256 ${result.promptSha256.slice(0, 12)}…).`;
      setCommandNotice({
        tone: "success",
        text: `Raw text was adapter-accepted into the same turn on ${labels.get(result.nodeId) ?? runtimeNodeLabel(result.nodeId)}.${effectiveAdapterEvidence} This proves delivery acceptance, not model consumption.`,
        commandId: steered.receipt.commandId,
        taskId: runId,
        intentType: "turn.steer",
      });
      await refreshTaskControl(runId);
      void replayDurableTaskEvents(runId);
    } catch (error) {
      if (
        error instanceof TaskCommandClientError
        && (error.kind === "uncertain" || error.kind === "protocol")
        && error.commandId
      ) {
        const lock: ComposerDraftCommandLock = {
          commandId: error.commandId,
          taskId: runId,
          intentType: "turn.steer",
          turnId: target.turnId,
          nodeId: target.nodeId,
          createdAt: Date.now(),
        };
        const lockedState: ComposerDraftState = { ...submittedDraft, lock };
        if (draftScopeRef.current === submissionScope) applyComposerDraft(lockedState);
        const remembered = rememberComposerDraft(submissionScope, lockedState);
        try {
          await putComposerDraft(submissionScope, remembered);
          setDraftStorageError("");
        } catch (storageError) {
          setDraftStorageError(`The locked steer text remains in this tab, but durable storage failed: ${(storageError as Error).message}`);
        }
      }
      if (!await surfaceCommandError(error, "Steer current turn", true, "turn.steer")) {
        setMessage(`Could not steer current turn: ${(error as Error).message}`);
      }
      if (error instanceof TaskCommandClientError && (error.kind === "rejected" || error.kind === "revision-conflict")) {
        await refreshTaskControl(runId);
      }
    } finally {
      steerDispatchRef.current = false;
      setTaskControlBusy(undefined);
    }
  }, [applyComposerDraft, clearAcceptedSteerText, delivery, draft, draftLock, extensionCatalog, implicitExtensions, labels, mcpSelection, pluginSelection, references, refreshTaskControl, rememberComposerDraft, replayDurableTaskEvents, runId, stagedExtensions, surfaceCommandError, taskControl]);

  const send = useCallback((bindAndStart = false) => {
    if (runId && delivery.mode === "steer") void steerPrompt();
    else if (runId) void enqueuePrompt();
    else void start(draft, cwd, bindAndStart ? { rebind: true } : undefined);
  }, [cwd, delivery.mode, draft, enqueuePrompt, runId, start, steerPrompt]);

  const cancelQueuedPrompt = useCallback(async (item: PromptQueueItemView) => {
    if (!runId || !taskControl || item.status !== "queued") return;
    const busy = `prompt.cancel:${item.queueItemId}`;
    setTaskControlBusy(busy);
    setCommandNotice(null);
    try {
      const cancelled = await api.cancelQueuedPrompt(
        runId,
        item.queueItemId,
        taskControl.taskRevision,
      );
      setTaskRevision(cancelled.receipt.revisionAfter ?? taskControl.taskRevision + 1);
      setCommandNotice({
        tone: "success",
        text: `Cancelled queued follow-up #${item.ordinal}. Already admitted turns are never reported as cancelled.`,
        commandId: cancelled.receipt.commandId,
        taskId: runId,
      });
      await refreshTaskControl(runId);
    } catch (error) {
      if (!await surfaceCommandError(error, "Cancel queued prompt")) {
        setMessage(`Could not cancel queued prompt: ${(error as Error).message}`);
      }
      await refreshTaskControl(runId);
    } finally {
      setTaskControlBusy(undefined);
    }
  }, [refreshTaskControl, runId, surfaceCommandError, taskControl]);

  const changeQueuePause = useCallback(async (paused: boolean) => {
    if (!runId || !taskControl) return;
    const intent = paused ? "queue.pause" : "queue.resume";
    setTaskControlBusy(intent);
    setCommandNotice(null);
    try {
      const changed = await api.setRunQueuePaused(runId, paused, taskControl.taskRevision);
      setTaskRevision(changed.receipt.revisionAfter ?? taskControl.taskRevision + 1);
      setCommandNotice({
        tone: "success",
        text: paused
          ? "Queue admissions paused. The current turn continues; queued prompts remain durable."
          : "Queue admissions resumed. Eligible queued prompts will admit in FIFO order.",
        commandId: changed.receipt.commandId,
        taskId: runId,
      });
      await refreshTaskControl(runId);
    } catch (error) {
      if (!await surfaceCommandError(error, paused ? "Pause queue" : "Resume queue")) {
        setMessage(`Could not ${paused ? "pause" : "resume"} queue admissions: ${(error as Error).message}`);
      }
      await refreshTaskControl(runId);
    } finally {
      setTaskControlBusy(undefined);
    }
  }, [refreshTaskControl, runId, surfaceCommandError, taskControl]);

  const interruptTurn = useCallback(async (turnId: string) => {
    if (!runId || !taskControl || taskControl.activeTurn?.turnId !== turnId) {
      setMessage("The selected turn is no longer active. Task control was refreshed without sending an interrupt.");
      if (runId) await refreshTaskControl(runId);
      return;
    }
    if (taskControl.capabilities.interruptMode === "unsupported") {
      setMessage("This runtime does not advertise safe turn interruption.");
      return;
    }
    const busy = `turn.interrupt:${turnId}`;
    setTaskControlBusy(busy);
    setCommandNotice(null);
    try {
      const interrupted = await api.interruptRunTurn(runId, turnId, taskControl.taskRevision);
      setTaskRevision(interrupted.receipt.revisionAfter ?? taskControl.taskRevision + 1);
      setTaskControl((current) => current?.activeTurn?.turnId === turnId
        ? { ...current, activeTurn: { ...current.activeTurn, status: "cancelling" } }
        : current);
      setCommandNotice({
        tone: "success",
        text: "Interrupt accepted for the exact active turn. Completed tool and external effects remain; queued prompts were not removed.",
        commandId: interrupted.receipt.commandId,
        taskId: runId,
      });
      window.setTimeout(() => void refreshTaskControl(runId), 80);
    } catch (error) {
      if (!await surfaceCommandError(error, "Interrupt turn")) {
        setMessage(`Could not interrupt turn: ${(error as Error).message}`);
      }
      await refreshTaskControl(runId);
    } finally {
      setTaskControlBusy(undefined);
    }
  }, [refreshTaskControl, runId, surfaceCommandError, taskControl]);

  // Esc interrupts the active turn — the harness-parity escape hatch — but
  // only when no menu, modal, editor, or search field is open; the dedicated
  // Escape handlers (task menu, rename editor, task search) keep precedence.
  const activeTurnId = taskControl?.activeTurn?.turnId;
  useEffect(() => {
    if (!activeTurnId) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (taskMenuOpen || renamingTask || forkOpen || projectFormOpen || setupOpen) return;
      event.preventDefault();
      void interruptTurn(activeTurnId);
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [activeTurnId, forkOpen, interruptTurn, projectFormOpen, renamingTask, setupOpen, taskMenuOpen]);

  const stopHookBlockedTask = useCallback(async () => {
    const block = taskControl?.hookBlock;
    const activeTurn = taskControl?.activeTurn;
    if (!runId || !taskControl || !block || activeTurn?.status !== "waiting_hook" || activeTurn.hookActivationId !== block.activationId) {
      setMessage("The task is no longer waiting on that exact hook activation. Task control was refreshed without sending a stop command.");
      if (runId) await refreshTaskControl(runId);
      return;
    }
    const existingLock = taskSessionCommandLocks.find((lock) => lock.intentType === "task.stop");
    if (existingLock) {
      setCommandNotice({
        tone: "uncertain",
        text: "The exact task-stop outcome is still unknown. Reconcile its original command; no second stop was sent.",
        commandId: existingLock.commandId,
        taskId: runId,
        intentType: "task.stop",
      });
      return;
    }
    const busy = `task.stop:${block.activationId}`;
    setTaskControlBusy(busy);
    setCommandNotice(null);
    try {
      const stopped = await api.stopRun(runId, taskControl.taskRevision);
      clearSessionCommandLock(runId, stopped.receipt.commandId);
      setTaskRevision(stopped.receipt.revisionAfter ?? taskControl.taskRevision + 1);
      setCommandNotice({
        tone: "success",
        text: "Task stop was confirmed. Completed effects remain, and the blocked hook was not retroactively marked successful.",
        commandId: stopped.receipt.commandId,
        taskId: runId,
        intentType: "task.stop",
      });
      await Promise.all([syncRecord(runId), refreshTaskControl(runId), refreshHistory()]);
    } catch (error) {
      if (error instanceof TaskCommandClientError
        && (error.kind === "uncertain" || error.kind === "protocol")
        && error.commandId
        && error.taskId) {
        rememberSessionCommandLock({ taskId: error.taskId, commandId: error.commandId, intentType: "task.stop" });
      }
      if (!await surfaceCommandError(error, "Stop hook-blocked task", false, "task.stop")) {
        setMessage(`Could not stop the hook-blocked task: ${(error as Error).message}`);
      }
      await refreshTaskControl(runId);
    } finally {
      setTaskControlBusy(undefined);
    }
  }, [clearSessionCommandLock, refreshHistory, refreshTaskControl, rememberSessionCommandLock, runId, surfaceCommandError, syncRecord, taskControl, taskSessionCommandLocks]);

  const refreshExtensionEventEvidence = useCallback(async (): Promise<void> => {
    if (!runId) return;
    await replayDurableTaskEvents(runId);
  }, [replayDurableTaskEvents, runId]);

  const resolveApproval = useCallback(async (approval: ApprovalView, optionId?: string) => {
    if (!runId) return;
    setApprovalBusy(approval.requestId);
    setCommandNotice(null);
    try {
      const resolved = optionId
        ? await api.resolveApproval(runId, approval.requestId, optionId, taskRevision)
        : await api.cancelApproval(runId, approval.requestId, taskRevision);
      setTaskRevision(resolved.receipt.revisionAfter ?? taskRevision + 1);
      await syncRecord(runId);
    } catch (error) {
      if (!await surfaceCommandError(error, "Approval")) {
        setMessage(`Approval failed: ${(error as Error).message}`);
      }
    } finally {
      setApprovalBusy(null);
    }
  }, [runId, surfaceCommandError, syncRecord, taskRevision]);

  const chooseGraph = useCallback((id: string) => {
    const selected = graphs.find((candidate) => candidate.id === id);
    if (!selected || runId) return;
    setManualFlowChoice(true);
    setFlowFit(undefined);
    setActiveGraph(selected);
    setPostureId((current) =>
      current && selected.postures?.some((posture) => posture.id === current) ? current : "");
    onGraphChange?.(selected);
  }, [graphs, onGraphChange, runId]);

  const designFlowForDraft = useCallback(async () => {
    if (!selectedProjectId || !draft.trim() || !onLaunchFlow) return;
    setFlowDesigning(true);
    setMessage("");
    try {
      const designed = await api.designFlow(draft.trim(), selectedProjectId);
      onLaunchFlow(designed.graph, designed.prompt);
    } catch (error) {
      setMessage(`Could not start the flow designer: ${(error as Error).message}`);
    } finally {
      setFlowDesigning(false);
    }
  }, [draft, onLaunchFlow, selectedProjectId]);

  useEffect(() => {
    if (continuationNode && queueNodeIds.includes(continuationNode)) return;
    setContinuationNode(preferredContinuationNode(sessionNodes, taskControl?.activeTurn?.nodeId) ?? "");
  }, [continuationNode, queueNodeIds, sessionNodes, taskControl?.activeTurn?.nodeId]);

  const status: TaskDisplayStatus = taskControl?.activeTurn
    ? taskControl.activeTurn.status === "waiting_approval"
      ? "waiting_approval"
      : taskControl.activeTurn.status === "waiting_hook" ? "waiting_hook" : "running"
    : view.status;
  const activeLabel = view.activeNode ? (labels.get(view.activeNode.id) ?? view.activeNode.label) : undefined;
  const taskTitle = taskTitleValue.trim()
    || taskPrompt.trim().split("\n")[0]?.slice(0, 96)
    || "New task";
  const elapsed = runId
    ? formatDuration(now - (history.find((item) => item.id === runId)?.startedAt ?? now))
    : "";
  const hasFinalDuplicate = view.timeline.some((item) => item.kind === "message" && item.text.trim() === view.finalOutput.trim());
  const continuing = Boolean(runId);
  const referencesReady = references.every((reference) => reference.state === "ready" && reference.descriptor);
  const extensionProblems = stagedExtensionIssues(runId ? extensionCatalog : composerExtensionCatalog, stagedExtensions);
  const extensionsReady = extensionProblems.length === 0;
  const mcpProblems = runId ? [] : mcpSelectionIssues(mcpCatalog, mcpSelection, pluginMcpCandidates);
  const mcpReady = mcpProblems.length === 0;
  const pluginProblems = runId ? [] : pluginSelectionIssues(pluginCatalog, pluginSelection);
  const pluginsReady = pluginProblems.length === 0;
  const agentProfilesReady = runId || agentProfileProblems.length === 0;
  const composerMcpSelection: McpSelection = runId && mcpCatalog
    ? mcpCatalog.selectedServerIds.length
      ? { mode: "explicit", serverIds: mcpCatalog.selectedServerIds, expectedCatalogDigest: mcpCatalog.digest }
      : { mode: "none", expectedCatalogDigest: mcpCatalog.digest }
    : mcpSelection;
  const [ambientMcpCandidates, setAmbientMcpCandidates] = useState<AmbientMcpCandidate[]>([]);
  const [mcpNudgeDismissed, setMcpNudgeDismissed] = useState(false);
  useEffect(() => {
    if (runId) return;
    let cancelled = false;
    void api.getMcpAmbientCandidates()
      .then((candidates) => {
        if (!cancelled) setAmbientMcpCandidates(filterDismissedAmbient(candidates.filter((candidate) => !candidate.alreadyRegistered)));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [runId]);
  // Nudge/bootstrap inline action: register ambient servers through the same
  // recorded mcp.put command flow as manual registration, then bind the
  // current draft's selection to the refreshed catalog including them.
  const addAmbientMcpForTask = useCallback(async () => {
    const candidates = ambientMcpCandidates.filter((candidate) => candidate.registrable);
    if (candidates.length === 0) return;
    const previousEffective = mcpCatalog
      ? mcpSelection.mode === "explicit"
        ? mcpSelection.serverIds ?? []
        : mcpCatalog.entries.filter((entry) => entry.enabled).map((entry) => entry.serverId)
      : [];
    const registered: string[] = [];
    for (const candidate of candidates) {
      const server = ambientServerInputWeb(candidate, selectedProjectId || undefined);
      if (await mutateMcpRegistry({ type: "mcp.put", server })) registered.push(server.serverId);
    }
    if (registered.length === 0) return;
    try {
      const fresh = await api.getMcpCatalog(selectedProjectId || undefined);
      setMcpSelection(bindMcpSelection(fresh, "explicit", [...new Set([...previousEffective, ...registered])]));
    } catch (error) {
      setMessage(`Registered ${registered.length} MCP server${registered.length === 1 ? "" : "s"}, but could not re-bind the selection: ${(error as Error).message}`);
    }
    dismissAmbientCandidates(candidates);
    setAmbientMcpCandidates([]);
    setMcpNudgeDismissed(true);
  }, [ambientMcpCandidates, mcpCatalog, mcpSelection, mutateMcpRegistry, selectedProjectId]);

  const changeProjectInheritance = useCallback(async (mode: "off" | "inherit") => {
    if (!selectedProjectId) return;
    try {
      await api.updateProject(selectedProjectId, { mcpInheritance: mode });
      await refreshProjects();
    } catch (error) {
      setMessage(`Could not change the project MCP inheritance policy: ${(error as Error).message}`);
    }
  }, [refreshProjects, selectedProjectId]);

  const composerMcpEmpty = mcpSelection.mode === "none"
    || (mcpSelection.mode === "explicit" && (mcpSelection.serverIds?.length ?? 0) === 0)
    || (mcpSelection.mode === "enabled" && (mcpCatalog?.entries.filter((entry) => entry.enabled).length ?? 0) === 0);
  const queueNodeId = continuationNode
    || preferredContinuationNode(sessionNodes, taskControl?.activeTurn?.nodeId);
  const continuationAdmitsNow = Boolean(
    runId
    && taskControl
    && !taskControl.activeTurn
    && taskControl.queue.admission === "eligible",
  );
  const recognizedSteerAlias = runId ? recognizedExtensionAliasInPrompt(draft, extensionCatalog) : undefined;
  const steerPayloadBlockReason = steerComposerBlockReason({
    referenceCount: references.length,
    explicitExtensionCount: stagedExtensions.length,
    recognizedExtensionAlias: recognizedSteerAlias,
    implicitPolicy: implicitExtensions,
  });
  const selectedSteerTarget = delivery.mode === "steer"
    ? taskControl?.steerTargets.find((target) => target.turnId === delivery.turnId && target.nodeId === delivery.nodeId)
    : undefined;
  const exactSteerTargetReady = selectedSteerTarget?.mode === "immediate" && selectedSteerTarget.availability === "ready";
  const steerQuietHint = taskControl ? steerUnavailableHint(taskControl.steerTargets) : undefined;
  // A steer draft whose live target ended (or never supported steering) must
  // fall back to queue delivery instead of wedging the composer.
  useEffect(() => {
    if (delivery.mode !== "steer") return;
    if (!taskControl || !taskControl.steerTargets.some((target) =>
      target.mode === "immediate" && target.turnId === delivery.turnId && target.nodeId === delivery.nodeId)) {
      setDelivery({ mode: "queue" });
    }
  }, [delivery, taskControl]);
  const steerTextProblem = delivery.mode === "steer" ? steerPromptIssue(draft) : undefined;
  const composerBusy = taskControlBusy === "task.start"
    || taskControlBusy === "prompt.enqueue"
    || taskControlBusy?.startsWith("turn.steer:") === true;
  const canSend = Boolean(draft.trim())
    && !draftLock
    && !draftSwitching
    && !composerBusy
    && (runId
      ? delivery.mode === "steer"
        ? Boolean(taskControl && exactSteerTargetReady && !steerPayloadBlockReason && !steerTextProblem)
        : Boolean(taskControl && queueNodeId && referencesReady && extensionsReady)
      : Boolean(selectedProject && referencesReady && extensionsReady && mcpReady && pluginsReady && agentProfilesReady));
  // When the ONLY blocker is a stale catalog binding, Start stays actionable
  // as an explicit one-click rebind instead of failing silently.
  const mcpReboundIssues = mcpCatalog
    ? mcpSelectionIssues(mcpCatalog, rebindMcpSelection(mcpSelection, mcpCatalog.digest), pluginMcpCandidates)
    : [];
  const mcpStaleOnly = !mcpReady && mcpBindingStale(mcpCatalog, mcpSelection, pluginMcpCandidates) && mcpReboundIssues.length === 0;
  const extReboundIssues = composerExtensionCatalog
    ? stagedExtensionIssues(composerExtensionCatalog, rebindStagedExtensions(stagedExtensions, composerExtensionCatalog))
    : [];
  const extStaleOnly = !extensionsReady && stagedSnapshotsStale(composerExtensionCatalog, stagedExtensions) && extReboundIssues.length === 0;
  const bindAndStartReady = !runId
    && Boolean(draft.trim())
    && !draftLock
    && !draftSwitching
    && !composerBusy
    && Boolean(selectedProject)
    && referencesReady
    && pluginsReady
    && agentProfilesReady
    && (mcpReady || mcpStaleOnly)
    && (extensionsReady || extStaleOnly)
    && (mcpStaleOnly || extStaleOnly);
  const referenceDeliveries = events.filter(
    (event): event is Extract<WsEvent, { type: "reference-delivery" }> => event.type === "reference-delivery",
  );
  const instructionDeliveries = events.filter(
    (event): event is Extract<WsEvent, { type: "instruction-delivery" }> => event.type === "instruction-delivery",
  );
  const extensionInvocationEvents = events.filter(
    (event): event is Extract<WsEvent, { type: "extension-invocation" }> => event.type === "extension-invocation",
  );
  const extensionDeliveryEvents = events.filter(
    (event): event is Extract<WsEvent, { type: "extension-catalog-delivery" }> => event.type === "extension-catalog-delivery",
  );
  const pluginSessionEvents = events.filter(
    (event): event is Extract<WsEvent, { type: "plugin-session-configuration" }> => event.type === "plugin-session-configuration",
  );
  const hookRefreshKey = eventEnvelopes.reduce((latest, envelope) =>
    envelope.payload.type === "hook-activation" || envelope.payload.type === "hook-run" || envelope.payload.type === "hook-decision"
      ? Math.max(latest, envelope.seq)
      : latest, 0);
  const taskProjectLabel = selectedProject?.name ?? (cwd ? projectNameFromPath(cwd) : "No project selected");

  const updateTaskLifecycle = useCallback(async (
    patch: Partial<Pick<RunRecord, "title" | "pinned" | "archived">>,
    action: string,
    successText: string,
  ): Promise<boolean> => {
    if (!runId) return false;
    if (patch.archived === true && running) {
      setLifecycleNotice({ tone: "error", text: "Stop this task before archiving it." });
      return false;
    }
    setTaskActionBusy(action);
    setLifecycleNotice(null);
    setCommandNotice(null);
    try {
      const command = await api.updateRun(runId, patch, taskRevision);
      const updated = command.value;
      setTaskRevision(command.receipt.revisionAfter ?? updated.revision ?? taskRevision + 1);
      if (updated?.id) syncTaskMetadata(updated);
      if (typeof patch.title === "string") setTaskTitleValue(patch.title);
      if (typeof patch.pinned === "boolean") setTaskPinned(patch.pinned);
      if (typeof patch.archived === "boolean") setTaskArchived(patch.archived);
      if (typeof patch.archived === "boolean") setShowArchived(patch.archived);
      else await refreshHistory();
      setLifecycleNotice({ tone: "success", text: successText });
      setTaskMenuOpen(false);
      return true;
    } catch (error) {
      if (!await surfaceCommandError(error, action, typeof patch.title === "string")) {
        setLifecycleNotice({ tone: "error", text: `${action} failed: ${(error as Error).message}` });
      }
      return false;
    } finally {
      setTaskActionBusy(null);
    }
  }, [refreshHistory, runId, running, surfaceCommandError, syncTaskMetadata, taskRevision]);

  const beginRename = useCallback(() => {
    setRenameDraft(taskTitle);
    setRenamingTask(true);
    setTaskMenuOpen(false);
    setLifecycleNotice(null);
  }, [taskTitle]);

  const saveRename = useCallback(async () => {
    const nextTitle = renameDraft.trim();
    if (!nextTitle) return;
    const saved = await updateTaskLifecycle({ title: nextTitle }, "Rename", "Task renamed.");
    if (saved) setRenamingTask(false);
  }, [renameDraft, updateTaskLifecycle]);

  const exportTask = useCallback(async () => {
    if (!runId) return;
    setTaskActionBusy("Export");
    setLifecycleNotice(null);
    try {
      const exported = await api.getRunExport(runId);
      const url = URL.createObjectURL(exported.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = exported.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setLifecycleNotice({ tone: "success", text: "Versioned task bundle downloaded." });
      setTaskMenuOpen(false);
    } catch (error) {
      setLifecycleNotice({ tone: "error", text: `Export failed: ${(error as Error).message}` });
    } finally {
      setTaskActionBusy(null);
    }
  }, [runId]);

  const settleQueueDraft = useCallback(async (
    taskId: string,
    commandId: string,
    outcome: "applied" | "rejected",
  ): Promise<void> => {
    const key = taskDraftKey(taskId);
    const currentScope = draftScopeRef.current === key;
    const current = currentScope ? draftSnapshotRef.current : draftMemoryRef.current.get(key);
    if (current?.lock?.commandId === commandId) {
      if (outcome === "applied") {
        draftMemoryRef.current.delete(key);
        if (currentScope) await clearComposerDraft();
      } else {
        const unlocked: ComposerDraftState = { ...current };
        delete unlocked.lock;
        draftMemoryRef.current.set(key, unlocked);
        if (currentScope) applyComposerDraft(unlocked);
      }
    }
    try {
      await settleComposerDraftLock(key, commandId, outcome);
      setDraftStorageError("");
    } catch (error) {
      setDraftStorageError(`Draft receipt was reconciled in this tab, but durable draft storage failed: ${(error as Error).message}`);
    }
  }, [applyComposerDraft, clearComposerDraft]);

  const settleSteerDraft = useCallback(async (
    taskId: string,
    commandId: string,
    outcome: "applied" | "rejected",
  ): Promise<void> => {
    const key = taskDraftKey(taskId);
    const currentScope = draftScopeRef.current === key;
    const current = currentScope ? draftSnapshotRef.current : draftMemoryRef.current.get(key);
    if (current?.lock?.commandId === commandId && current.lock.intentType === "turn.steer") {
      const next: ComposerDraftState = {
        ...current,
        text: outcome === "applied" ? "" : current.text,
      };
      delete next.lock;
      draftMemoryRef.current.set(key, next);
      if (currentScope) applyComposerDraft(next);
    }
    try {
      const durable = await settleComposerSteerDraftLock(key, commandId, outcome);
      if (durable) {
        const state: ComposerDraftState = {
          text: durable.text,
          references: durable.references,
          extensions: durable.extensions,
          implicitPolicy: durable.implicitPolicy,
          mcpSelection: durable.mcpSelection,
          pluginSelection: durable.pluginSelection,
          delivery: durable.delivery,
          ...(durable.lock ? { lock: durable.lock } : {}),
        };
        draftMemoryRef.current.set(key, state);
        if (currentScope) applyComposerDraft(state);
      }
      setDraftStorageError("");
    } catch (error) {
      setDraftStorageError(`Steer receipt was reconciled in this tab, but durable draft storage failed: ${(error as Error).message}`);
    }
  }, [applyComposerDraft]);

  const settleStartDraft = useCallback(async (
    commandId: string,
    outcome: "applied" | "rejected",
  ): Promise<void> => {
    const memoryMatches = [...draftMemoryRef.current.entries()].filter(([, state]) => state.lock?.commandId === commandId);
    if (memoryMatches.length > 1) {
      setDraftStorageError("The same task.start command lock appeared in multiple draft scopes; no draft was changed.");
      return;
    }
    const memoryMatch = memoryMatches[0];
    if (memoryMatch) {
      const [key, current] = memoryMatch;
      if (outcome === "applied") {
        draftMemoryRef.current.delete(key);
        if (draftScopeRef.current === key) await clearComposerDraft(key);
      } else {
        const unlocked: ComposerDraftState = { ...current };
        delete unlocked.lock;
        draftMemoryRef.current.set(key, unlocked);
        if (draftScopeRef.current === key) applyComposerDraft(unlocked);
      }
    }
    try {
      const durable = await settleComposerDraftLockByCommand(commandId, outcome);
      if (durable?.record) {
        const state: ComposerDraftState = {
          text: durable.record.text,
          references: durable.record.references,
          extensions: durable.record.extensions,
          implicitPolicy: durable.record.implicitPolicy,
          mcpSelection: durable.record.mcpSelection,
          pluginSelection: durable.record.pluginSelection,
          delivery: durable.record.delivery,
        };
        draftMemoryRef.current.set(durable.key, state);
        if (draftScopeRef.current === durable.key) applyComposerDraft(state);
      } else if (durable && outcome === "applied") {
        draftMemoryRef.current.delete(durable.key);
      }
      setDraftStorageError("");
    } catch (error) {
      setDraftStorageError(`Task-start receipt was reconciled in this tab, but durable draft storage failed: ${(error as Error).message}`);
    }
  }, [applyComposerDraft, clearComposerDraft]);

  const reconcileCommand = useCallback(async (
    commandId: string,
    hintedTaskId?: string,
    hintedIntentType?: TaskCommandIntent["type"],
  ) => {
    setReconcilingCommand(commandId);
    try {
      const outcome = await reconcileTaskCommand(commandId);
      if (outcome.state === "applied") {
        if (isSessionLifecycleIntent(outcome.receipt.intentType)) {
          clearSessionCommandLock(outcome.taskId, commandId);
        }
        if (outcome.receipt.intentType === "prompt.enqueue") {
          await settleQueueDraft(outcome.taskId, commandId, "applied");
          if (outcome.taskId === runId) await refreshTaskControl(outcome.taskId);
        }
        if (outcome.receipt.intentType === "turn.steer") {
          await settleSteerDraft(outcome.taskId, commandId, "applied");
          if (outcome.taskId === runId) await refreshTaskControl(outcome.taskId);
        }
        if (outcome.receipt.intentType === "task.start") {
          await settleStartDraft(commandId, "applied");
        }
        if (outcome.receipt.revisionAfter !== undefined) {
          setTaskRevision(outcome.receipt.revisionAfter);
        }
        let forkChildTaskId: string | undefined;
        if (outcome.receipt.intentType === "task.fork") {
          try {
            forkChildTaskId = parseTaskForkResult(outcome.receipt.result, outcome.taskId).childTaskId;
          } catch (error) {
            setCommandNotice({
              tone: "error",
              text: `Fork was confirmed applied, but its result evidence was invalid: ${(error as Error).message}. Do not create another fork.`,
              taskId: outcome.taskId,
              intentType: outcome.receipt.intentType,
            });
          }
        }
        if (forkChildTaskId) {
          await loadTranscript(forkChildTaskId);
        } else if (outcome.receipt.intentType === "task.start" && outcome.taskId !== runId) {
          await loadTranscript(outcome.taskId);
        } else if (outcome.taskId === runId) {
          await syncRecord(outcome.taskId);
          if (isSessionLifecycleIntent(outcome.receipt.intentType)) await refreshSessionLifecycle(outcome.taskId);
          if (outcome.receipt.intentType === "task.stop") await refreshTaskControl(outcome.taskId);
        }
        await refreshHistory();
        if (outcome.receipt.intentType !== "task.fork" || forkChildTaskId) {
          setCommandNotice({
            tone: "success",
            text: `${outcome.receipt.intentType} was confirmed applied from its durable receipt.`,
            taskId: outcome.taskId,
            intentType: outcome.receipt.intentType,
          });
        }
        return;
      }
      if (outcome.state === "rejected") {
        if (isSessionLifecycleIntent(outcome.receipt.intentType)) {
          clearSessionCommandLock(outcome.taskId, commandId);
        }
        if (outcome.receipt.intentType === "prompt.enqueue") {
          await settleQueueDraft(outcome.taskId, commandId, "rejected");
        }
        if (outcome.receipt.intentType === "turn.steer") {
          await settleSteerDraft(outcome.taskId, commandId, "rejected");
        }
        if (outcome.receipt.intentType === "task.start") {
          await settleStartDraft(commandId, "rejected");
        }
        const conflict = outcome.receipt.error?.code === "revision_conflict";
        if (outcome.taskId === runId) {
          try {
            await syncRecord(outcome.taskId);
            if (outcome.receipt.intentType === "task.stop") await refreshTaskControl(outcome.taskId);
          } catch {
            if (outcome.receipt.revisionBefore !== undefined) {
              setTaskRevision(outcome.receipt.revisionBefore);
            }
          }
        }
        setCommandNotice({
          tone: conflict ? "conflict" : "error",
          text: conflict
            ? "The command was confirmed rejected because the task revision changed. The current task state was reloaded."
            : `The command was confirmed rejected: ${outcome.receipt.error?.message ?? "no reason was provided"}`,
          taskId: outcome.taskId,
          intentType: outcome.receipt.intentType,
        });
        return;
      }
      setCommandNotice({
        tone: "uncertain",
        text: outcome.message,
        commandId: outcome.commandId,
        taskId: outcome.taskId ?? hintedTaskId,
        intentType: hintedIntentType,
      });
      if (isSessionLifecycleIntent(hintedIntentType) && (outcome.taskId ?? hintedTaskId)) {
        rememberSessionCommandLock({
          taskId: (outcome.taskId ?? hintedTaskId)!,
          commandId,
          intentType: hintedIntentType,
        });
      }
    } catch (error) {
      setCommandNotice({
        tone: "uncertain",
        text: `Could not reconcile command ${commandId.slice(0, 8)}: ${(error as Error).message}`,
        commandId,
        taskId: hintedTaskId,
        intentType: hintedIntentType,
      });
    } finally {
      setReconcilingCommand(null);
    }
  }, [clearSessionCommandLock, loadTranscript, refreshHistory, refreshSessionLifecycle, refreshTaskControl, rememberSessionCommandLock, runId, settleQueueDraft, settleStartDraft, settleSteerDraft, syncRecord]);

  useEffect(() => {
    let disposed = false;
    const recover = async (): Promise<void> => {
      let records;
      try {
        records = await listUncertainTaskCommands();
      } catch {
        return;
      }
      if (disposed || records.length === 0) return;
      for (const record of records.slice(0, -1)) {
        if (isSessionLifecycleIntent(record.envelope.intent.type)) {
          rememberSessionCommandLock({
            taskId: record.envelope.taskId,
            commandId: record.commandId,
            intentType: record.envelope.intent.type,
          });
        }
        try {
          const outcome = await reconcileTaskCommand(record.commandId);
          if ((outcome.state === "applied" || outcome.state === "rejected")
            && isSessionLifecycleIntent(record.envelope.intent.type)) {
            clearSessionCommandLock(record.envelope.taskId, record.commandId);
          }
        } catch {
          // The durable record remains available for a later online pass.
        }
      }
      const latest = records.at(-1);
      if (!disposed && latest) {
        if (isSessionLifecycleIntent(latest.envelope.intent.type)) {
          rememberSessionCommandLock({
            taskId: latest.envelope.taskId,
            commandId: latest.commandId,
            intentType: latest.envelope.intent.type,
          });
        }
        await reconcileCommand(latest.commandId, latest.envelope.taskId, latest.envelope.intent.type);
      }
    };
    void recover();
    const onOnline = (): void => { void recover(); };
    window.addEventListener("online", onOnline);
    return () => {
      disposed = true;
      window.removeEventListener("online", onOnline);
    };
  }, [clearSessionCommandLock, reconcileCommand, rememberSessionCommandLock]);

  return (
    <div className="task-shell">
      {sidebarOpen && <button className="sidebar-scrim" aria-label="Close tasks and projects" onClick={() => setSidebarOpen(false)} />}
      <aside className={`task-sidebar${sidebarOpen ? " mobile-open" : ""}`}>
        <div className="sidebar-heading">
          <h2>Tasks</h2>
          <div>
            <button className="icon-button" title="Refresh tasks" onClick={refreshHistory}>↻</button>
            <button className="icon-button sidebar-mobile-close" title="Close tasks and projects" onClick={() => setSidebarOpen(false)}>×</button>
          </div>
        </div>
        <div className={`project-switcher${selectedProject ? " selected" : ""}`}>
          <span className="project-color" style={{ background: selectedProject?.color ?? "#686864" }} />
          <label>
            <span>{runId ? "Bound project" : "Active project"}</span>
            <select
              value={selectedProjectId}
              disabled={Boolean(runId)}
              onChange={(event) => {
                const project = projects.find((candidate) => candidate.id === event.target.value);
                void selectFreshProject(project);
              }}
              title="Tasks are immutably bound to this project root"
            >
              <option value="">Select a project…</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}{project.mcpInheritance === "inherit" ? " · MCP inherit" : ""}</option>)}
            </select>
          </label>
          <button className="icon-button" disabled={Boolean(runId)} onClick={() => setProjectFormOpen((value) => !value)} title="Add trusted project">＋</button>
          <code title={selectedProject?.root ?? cwd}>{selectedProject?.root ?? (cwd || "No workspace selected")}</code>
        </div>
        {projectFormOpen && !runId && (
          <section className="project-register-panel">
            <header><strong>Add a project</strong><button onClick={() => setProjectFormOpen(false)}>×</button></header>
            <p>Use an absolute folder path. SpagheDAG will bind every file, terminal, browser artifact, and model turn to its canonical root.</p>
            <input value={projectRootDraft} onChange={(event) => setProjectRootDraft(event.target.value)} placeholder="/absolute/path/to/project" autoFocus />
            <input value={projectNameDraft} onChange={(event) => setProjectNameDraft(event.target.value)} placeholder="Display name (optional)" />
            <label className="project-trust-check">
              <input type="checkbox" checked={projectTrusted} onChange={(event) => setProjectTrusted(event.target.checked)} />
              <span>I trust agents to work inside this folder.</span>
            </label>
            <button className="button button-primary" disabled={projectSaving || !projectRootDraft.trim() || !projectTrusted} onClick={() => void addProject()}>
              {projectSaving ? "Adding…" : "Trust & add project"}
            </button>
          </section>
        )}
        <button className="new-task-button" onClick={() => void newTask()}><span>＋</span> {running ? "Detach & new task" : "New task"} <kbd>⌘ N</kbd></button>
        <div className="task-history-tools">
          <div className="task-search" role="search">
            <span aria-hidden="true">⌕</span>
            <input
              value={historySearchDraft}
              onChange={(event) => setHistorySearchDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") setHistoryQuery(historySearchDraft.trim());
                if (event.key === "Escape" && historySearchDraft) {
                  setHistorySearchDraft("");
                  setHistoryQuery("");
                }
              }}
              placeholder="Search tasks"
              aria-label="Search tasks"
            />
            {historySearchDraft && (
              <button
                type="button"
                aria-label="Clear task search"
                onClick={() => {
                  setHistorySearchDraft("");
                  setHistoryQuery("");
                }}
              >×</button>
            )}
          </div>
          <button
            className={`archive-filter${showArchived ? " active" : ""}`}
            aria-pressed={showArchived}
            title={showArchived ? "Showing archived tasks; click to return to active tasks" : "Show archived tasks"}
            onClick={() => setShowArchived((value) => !value)}
          >
            <span aria-hidden="true">▣</span>Archived
          </button>
        </div>
        {historyError && <div className="sidebar-error">{historyError}</div>}
        <div className="task-list" aria-label={showArchived ? "Archived tasks" : "Active tasks"}>
          {history.length === 0 && !historyError && (
            <div className="task-list-empty">
              <span>{historyQuery ? "No matching tasks" : showArchived ? "Archive is empty" : "No tasks yet"}</span>
              <small>{historyQuery ? "Try a different search." : showArchived ? "Archived tasks will appear here." : "Start a task in the selected project."}</small>
            </div>
          )}
          {groupedHistory.map((group) => (
            <section className="task-project-group" key={group.project?.id ?? `adhoc:${group.items[0]?.cwd ?? group.label}`}>
              <header><i style={{ background: group.project?.color ?? "#686864" }} /><span>{group.label}</span><b>{group.items.length}</b></header>
              {group.items.map((item) => {
                const itemStatus = item.displayStatus ?? item.status ?? "idle";
                const outcomeBadge = taskOutcomeBadge(itemStatus, item.outcome);
                return (
                  <button key={item.id} className={`task-row${item.id === runId ? " selected" : ""}`} onClick={() => void loadTranscript(item.id)}>
                    <span className={`status-dot status-${itemStatus}`} />
                    <span className="task-row-copy">
                      <span className="task-row-title-line">
                        {item.pinned && <i className="task-pin" title="Pinned" aria-label="Pinned">◆</i>}
                        <strong>{item.title?.trim() || item.prompt?.trim().split("\n")[0]?.slice(0, 64) || "Untitled task"}</strong>
                        {item.archived && <em>Archived</em>}
                        {outcomeBadge && (
                          <em
                            className={`task-outcome-badge${outcomeBadge === "needs_operator" ? " needs-operator" : " advisory"}`}
                            title={outcomeBadge === "needs_operator" ? "Completed with decisions deferred to the operator" : "Completed with advice only; no deliverables were produced"}
                          >
                            {outcomeBadge === "needs_operator" ? "!" : "○"} {outcomeBadge === "needs_operator" ? "needs operator" : "advisory"}
                          </em>
                        )}
                        {item.automation && <em className="task-automation-badge" title={`Automation occurrence ${item.automation.occurrenceId}`}>◷ {item.automation.trigger === "manual" ? "Run now" : "Scheduled"}</em>}
                      </span>
                      <span>{item.graphName ?? item.graphId ?? "Workflow"}{item.activeProvider ? ` · ${item.activeProvider}` : ""}</span>
                    </span>
                    <span className="task-row-meta">
                      <time>{relativeTime(item.updatedAt ?? item.startedAt, now)}</time>
                      {(itemStatus === "waiting_approval" || itemStatus === "waiting_hook") && <b>{itemStatus === "waiting_hook" ? "⌁" : "!"}</b>}
                    </span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>
      </aside>

      <main className="task-main">
        {taskLoadError && (
          <TaskLoadErrorBanner
            error={taskLoadError}
            onRetry={(id) => void loadTranscript(id)}
            onDismiss={() => setTaskLoadError(undefined)}
          />
        )}
        <header className="task-header">
          <button className="icon-button sidebar-toggle" title="Open tasks and projects" onClick={() => setSidebarOpen(true)}>☰</button>
          <div className="task-title-block">
            {renamingTask ? (
              <form className="task-title-editor" onSubmit={(event) => { event.preventDefault(); void saveRename(); }}>
                <input
                  value={renameDraft}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setRenamingTask(false);
                  }}
                  aria-label="Task title"
                  maxLength={160}
                  autoFocus
                />
                <button className="button button-primary" disabled={!renameDraft.trim() || taskActionBusy === "Rename"} type="submit">Save</button>
                <button className="button button-ghost" onClick={() => setRenamingTask(false)} type="button">Cancel</button>
              </form>
            ) : (
              <h1>{taskPinned && <span className="header-pin" title="Pinned">◆</span>}{taskTitle}</h1>
            )}
            <div className="task-meta">
              <span className={`task-status status-${status}`}><i /> {statusLabel(status)}</span>
              {runId && (
                <span className="task-flow-meta" title={graphPosture(activeGraph, recordPostureId)?.description}>
                  {activeGraph.name}{graphPosture(activeGraph, recordPostureId) ? ` · ${graphPosture(activeGraph, recordPostureId)!.label}` : ""}
                </span>
              )}
              {taskArchived && <span className="archived-badge">Archived</span>}
              {taskAutomation && (
                <button
                  type="button"
                  className="task-automation-origin-link"
                  title={`Open automation ${taskAutomation.automationId}`}
                  onClick={() => onOpenAutomation?.(taskAutomation.automationId)}
                >◷ {taskAutomation.trigger === "manual" ? "Automation · run now" : "Scheduled automation"}</button>
              )}
              <span className="task-project-meta" title={cwd}><i style={{ background: selectedProject?.color ?? "#686864" }} />{taskProjectLabel}</span>
              {activeLabel && <span>{activeLabel}</span>}
              {elapsed && running && <span>{elapsed}</span>}
              {runId && <code title="Durable task command revision">rev {taskRevision}</code>}
              {runId && <code title={runId}>{runId.slice(0, 8)}</code>}
            </div>
          </div>
          <div className="task-header-actions">
            <div className="operator-shortcuts" aria-label="Development tools">
              {([
                ["files", "Files"],
                ["changes", "Diff"],
                ["terminal", "Terminal"],
                ["browser", "Browser"],
              ] as Array<[OperatorTab, string]>).map(([id, label]) => (
                <button
                  key={id}
                  className={`button button-ghost${contextTab === id ? " active" : ""}`}
                  onClick={() => setContextTab((current) => {
                    const next = current === id ? "run" : id;
                    setToolExpanded(next === "browser" || next === "changes");
                    return next;
                  })}
                >
                  {label}
                </button>
              ))}
            </div>
            {runId && (
              <div className="task-actions" ref={taskMenuRef}>
                <button
                  className="icon-button task-actions-trigger"
                  aria-label="Task actions"
                  aria-haspopup="menu"
                  aria-expanded={taskMenuOpen}
                  title="Task actions"
                  onClick={() => setTaskMenuOpen((value) => !value)}
                >•••</button>
                {taskMenuOpen && (
                  <div
                    className="task-actions-menu"
                    role="menu"
                    aria-label="Task actions"
                    aria-busy={Boolean(taskActionBusy)}
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                      event.preventDefault();
                      const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
                      const current = options.indexOf(document.activeElement as HTMLButtonElement);
                      const offset = event.key === "ArrowDown" ? 1 : -1;
                      options[(current + offset + options.length) % options.length]?.focus();
                    }}
                  >
                    <button role="menuitem" disabled={Boolean(taskActionBusy)} onClick={beginRename}><span>✎</span><div><strong>Rename</strong><small>Give this task a durable title</small></div></button>
                    <button
                      role="menuitem"
                      disabled={Boolean(taskActionBusy)}
                      onClick={() => void updateTaskLifecycle(
                        { pinned: !taskPinned },
                        taskPinned ? "Unpin" : "Pin",
                        taskPinned ? "Task unpinned." : "Task pinned to the top of its project.",
                      )}
                    ><span>◆</span><div><strong>{taskPinned ? "Unpin" : "Pin"}</strong><small>{taskPinned ? "Return to recent ordering" : "Keep at the top of its project"}</small></div></button>
                    <button role="menuitem" disabled={Boolean(taskActionBusy)} onClick={openForkDialog}><span>⑂</span><div><strong>Fork / checkpoint</strong><small>New isolated task from the exact completed boundary</small></div></button>
                    <button role="menuitem" disabled={Boolean(taskActionBusy)} onClick={() => void exportTask()}><span>⇩</span><div><strong>Export</strong><small>Download a versioned JSON bundle</small></div></button>
                    <div className="task-menu-divider" role="separator" />
                    <button
                      role="menuitem"
                      className={taskArchived ? "restore-action" : "archive-action"}
                      disabled={Boolean(taskActionBusy) || (running && !taskArchived)}
                      title={running && !taskArchived ? "Stop this task before archiving it" : undefined}
                      onClick={() => void updateTaskLifecycle(
                        { archived: !taskArchived },
                        taskArchived ? "Restore" : "Archive",
                        taskArchived ? "Task restored to active tasks." : "Task moved to the archive.",
                      )}
                    ><span>{taskArchived ? "↥" : "▣"}</span><div><strong>{taskArchived ? "Restore" : "Archive"}</strong><small>{running && !taskArchived ? "Available after the task stops" : taskArchived ? "Return to active tasks" : "Hide without deleting history"}</small></div></button>
                  </div>
                )}
              </div>
            )}
            <button className="button button-ghost" onClick={onBack}>Workflow</button>
            <button className="icon-button" title={running ? "Detach and start a new task; current work continues" : "Start a new task"} onClick={() => void newTask()}>＋</button>
          </div>
        </header>

        {lifecycleNotice && (
          <div className={`task-lifecycle-notice ${lifecycleNotice.tone}`} role={lifecycleNotice.tone === "error" ? "alert" : "status"}>
            <span>{lifecycleNotice.tone === "error" ? "!" : "✓"}</span>
            <p>{lifecycleNotice.text}</p>
            <button aria-label="Dismiss" onClick={() => setLifecycleNotice(null)}>×</button>
          </div>
        )}

        {commandNotice && (
          <div
            className={`task-command-notice ${commandNotice.tone}`}
            role={commandNotice.tone === "error" || commandNotice.tone === "conflict" ? "alert" : "status"}
          >
            <span aria-hidden="true">
              {commandNotice.tone === "success" ? "✓" : commandNotice.tone === "offline" ? "○" : commandNotice.tone === "uncertain" ? "?" : "!"}
            </span>
            <div>
              <strong>
                {commandNotice.tone === "success" ? "Command confirmed" : commandNotice.tone === "offline" ? "Not sent" : commandNotice.tone === "uncertain" ? "Delivery uncertain" : commandNotice.tone === "conflict" ? "Revision conflict" : "Command failed"}
              </strong>
              <p>{commandNotice.text}</p>
              {commandNotice.commandId && <code title={commandNotice.commandId}>command {commandNotice.commandId.slice(0, 8)}</code>}
            </div>
            {commandNotice.tone === "uncertain" && commandNotice.commandId && (
              <button
                className="button button-ghost"
                disabled={reconcilingCommand === commandNotice.commandId}
                onClick={() => void reconcileCommand(commandNotice.commandId!, commandNotice.taskId, commandNotice.intentType)}
              >{reconcilingCommand === commandNotice.commandId ? "Checking…" : "Check receipt"}</button>
            )}
            <button className="command-notice-dismiss" aria-label="Dismiss command notice" onClick={() => setCommandNotice(null)}>×</button>
          </div>
        )}

        {taskAutomation && (
          <section className="task-automation-origin" aria-label="Automation occurrence provenance">
            <div>
              <span className="eyebrow">Automation → occurrence → task</span>
              <strong>{taskAutomation.trigger === "manual" ? "Run-now occurrence" : "Scheduled occurrence"}</strong>
              <p>This task is the immutable execution record for definition revision {taskAutomation.definitionRevision}. Execution completion does not imply objective verification.</p>
            </div>
            <dl>
              <div><dt>Scheduled</dt><dd><time dateTime={new Date(taskAutomation.scheduledUtc).toISOString()}>{new Date(taskAutomation.scheduledUtc).toLocaleString()}</time></dd></div>
              <div><dt>Captured</dt><dd><time dateTime={new Date(taskAutomation.capturedAt).toISOString()}>{new Date(taskAutomation.capturedAt).toLocaleString()}</time></dd></div>
              <div><dt>Dispatched</dt><dd>{taskAutomation.dispatchedAt === undefined ? "Unavailable — not dispatched" : <time dateTime={new Date(taskAutomation.dispatchedAt).toISOString()}>{new Date(taskAutomation.dispatchedAt).toLocaleString()}</time>}</dd></div>
              <div><dt>Occurrence</dt><dd><code title={taskAutomation.occurrenceId}>{taskAutomation.occurrenceId.slice(0, 12)}</code></dd></div>
              <div><dt>Selector evidence</dt><dd><code title={taskAutomation.selectorDigest}>{taskAutomation.selectorDigest.slice(0, 12)}</code></dd></div>
            </dl>
            {onOpenAutomation && <button className="button button-ghost" onClick={() => onOpenAutomation(taskAutomation.automationId)}>Open definition</button>}
          </section>
        )}

        <div className="task-body">
          <div className="conversation-column">
            <div className="transcript-toolbar" aria-label="Transcript controls">
              <span className="transcript-toolbar-label">Transcript</span>
              <div className="transcript-verbosity" role="group" aria-label="Transcript verbosity">
                {([
                  ["narrate", "Narrate", "Milestones, stage and role changes, outcomes, approvals, and operator decisions only"],
                  ["work", "Work", "Narrate plus tool cards and text — the working transcript"],
                  ["debug", "Debug", "Everything the host recorded, including reasoning and routing internals"],
                ] as Array<[VerbosityLevel, string, string]>).map(([level, label, title]) => (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={verbosity === level}
                    className={verbosity === level ? "active" : ""}
                    title={title}
                    onClick={() => selectVerbosity(level)}
                  >{label}</button>
                ))}
              </div>
            </div>
            {!stuckToBottom && <JumpToLatestPill unseenCount={unseenCards} onJump={jumpToLatest} />}
            <div
              className="conversation-scroll"
              ref={conversationScrollRef}
              onScroll={handleConversationScroll}
            >
              {!runId && !taskPrompt && (
                <section className="empty-task">
                  <BrandGlyph className="empty-mark" />
                  <h2>What should the team build?</h2>
                  <p>Describe the outcome. SpagheDAG will route the work across your paid coding agents and keep every step in one durable task.</p>
                </section>
              )}
              {taskPrompt && (
                <article className="user-message">
                  <div className="message-author">You</div>
                  <div className="message-text">{taskPrompt}</div>
                </article>
              )}
              <ReferenceEvidence
                requested={requestedReferences}
                resolved={resolvedReferences}
                deliveries={referenceDeliveries}
                nodes={view.nodes}
                error={referenceEvidenceError}
              />
              {windowedTimeline.hiddenCount > 0 && (
                <button
                  type="button"
                  className="timeline-window-control"
                  onClick={loadEarlierEvents}
                >
                  Load earlier events ({windowedTimeline.hiddenCount} hidden)
                </button>
              )}
              {operatorDecisions.length > 0 && <OperatorDecisionCard decisions={operatorDecisions} />}
              {runId && mcpBootstrapNotice && (
                <McpBootstrapNotice
                  key={mcpBootstrapNotice.ts}
                  serverNames={mcpBootstrapNotice.serverNames}
                  registered={mcpBootstrapNotice.registered}
                  onAdd={() => {
                    void api.getMcpAmbientCandidates()
                      .then((candidates) => {
                        setAmbientMcpCandidates(filterDismissedAmbient(candidates.filter((candidate) => !candidate.alreadyRegistered)));
                        setMcpNudgeDismissed(false);
                      })
                      .then(() => addAmbientMcpForTask())
                      .catch(() => undefined);
                  }}
                />
              )}
              <Timeline
                items={windowedTimeline.visible}
                graph={activeGraph}
                activeNodeId={view.activeNode?.id}
                approvals={view.approvals}
                resolvedReferences={resolvedReferences}
                queuePrompts={queuePrompts}
              />
              {view.finalOutput && !hasFinalDuplicate && (
                <article className="assistant-message final-message">
                  <div className="message-author">Result</div>
                  <div className="message-text"><MarkdownText>{view.finalOutput}</MarkdownText></div>
                </article>
              )}
              {running && !taskControl?.hookBlock && view.approvals.length === 0 && (
                <div className="working-row"><span className="thinking-dots"><i /><i /><i /></span><span>{activeLabel ? `${activeLabel} is working` : "Starting workflow"}</span></div>
              )}
              {message && <div className="inline-error">{message}</div>}
            </div>

            <div className="composer-area">
              {runId && (
                <ComposerStatusChips
                  status={status}
                  activeLabel={activeLabel}
                  elapsed={running ? elapsed : undefined}
                  queued={taskControl?.queue?.queued}
                  blockedReason={taskControl?.queue?.admission === "blocked"
                    ? taskControl.queue.reason ?? "admission blocked"
                    : undefined}
                  paused={taskControl?.queue?.mode === "paused"}
                  onTogglePause={() => void changeQueuePause(taskControl?.queue?.mode !== "paused")}
                  onInterrupt={taskControl?.activeTurn?.turnId
                    ? () => void interruptTurn(taskControl.activeTurn!.turnId!)
                    : undefined}
                  interruptible={Boolean(taskControl?.activeTurn?.turnId)}
                  expanded={turnOpen}
                  onToggleExpanded={() => setTurnOpen((value) => !value)}
                />
              )}
              {turnOpen && runId && (
                <TaskControlPanel
                  control={taskControl}
                  loading={taskControlLoading}
                  error={taskControlError}
                  busyAction={taskControlBusy}
                  lastEventSeq={eventEnvelopes.at(-1)?.seq}
                  nodeLabel={(nodeId) => labels.get(nodeId) ?? runtimeNodeLabel(nodeId)}
                  onRefresh={() => void refreshTaskControl(runId)}
                  onPauseChange={(paused) => void changeQueuePause(paused)}
                  onCancel={(item) => void cancelQueuedPrompt(item)}
                  onInterrupt={(turnId) => void interruptTurn(turnId)}
                  onStopTask={() => void stopHookBlockedTask()}
                  stopLocked={taskSessionCommandLocks.some((lock) => lock.intentType === "task.stop")}
                />
              )}
              {runId && taskControl && steerToggleOffered(taskControl.steerTargets) && (
                <ComposerDeliveryToggle
                  mode={delivery.mode}
                  onChange={(mode: "queue" | "steer") => {
                    const target = mode === "steer"
                      ? taskControl.steerTargets.find((candidate) => candidate.mode === "immediate")
                      : undefined;
                    setDelivery(target ? { mode: "steer", turnId: target.turnId, nodeId: target.nodeId } : { mode: "queue" });
                  }}
                  disabled={Boolean(draftLock) || Boolean(composerBusy)}
                />
              )}
              {view.approvals.map((approval) => (
                <ApprovalPanel
                  key={approval.requestId}
                  approval={approval}
                  label={labels.get(approval.nodeId) ?? approval.nodeId}
                  now={now}
                  busy={approvalBusy === approval.requestId}
                  onResolve={(optionId) => resolveApproval(approval, optionId)}
                />
              ))}
              {draftLock && (
                <section className="composer-draft-lock" role="alert">
                  <span aria-hidden="true">⌁</span>
                  <div>
                    <strong>{draftLock.intentType === "task.start" ? "Task start delivery is uncertain" : draftLock.intentType === "turn.steer" ? "Same-turn steer delivery is uncertain" : "Queued prompt delivery is uncertain"}</strong>
                    <p>
                      This exact draft is locked to command <code>{draftLock.commandId.slice(0, 8)}</code>.
                      {draftLock.intentType === "turn.steer" ? ` It targets turn ${draftLock.turnId} on node ${draftLock.nodeId}; it was not queued.` : ""}
                      {" "}Check its receipt before editing or sending anything else.
                    </p>
                  </div>
                  <button
                    className="button button-ghost"
                    disabled={reconcilingCommand === draftLock.commandId}
                    onClick={() => void reconcileCommand(draftLock.commandId, draftLock.taskId)}
                  >{reconcilingCommand === draftLock.commandId ? "Checking…" : "Check receipt"}</button>
                </section>
              )}
              {setupOpen && (
                <section className="composer-setup-popover" aria-label="Task setup">
                  <header><strong>Task setup</strong><button type="button" aria-label="Close task setup" onClick={() => setSetupOpen(false)}>×</button></header>
                  {!runId && !continuing && <WorkflowBrief graph={activeGraph} variant="strip" />}
                  {!runId && (
                    <PluginSelectionControl
                      catalog={pluginCatalog}
                      selection={pluginSelection}
                      disabled={Boolean(draftLock) || Boolean(pluginCommandLock) || pluginCatalogLoading || taskControlBusy === "task.start"}
                      onChange={setPluginSelection}
                      onOpen={() => { setContextTab("plugins"); setToolExpanded(true); }}
                    />
                  )}
                  {!runId && reachableAgentProfileNodes.length > 0 && (
                <section className={`agent-profile-composer-control${agentProfileProblems.length ? " invalid" : ""}`} aria-label="Agent profile task admission">
                  <div><span className="agent-profile-mark" aria-hidden="true">◈</span><div><strong>{reachableAgentProfileNodes.length} reachable profile lane{reachableAgentProfileNodes.length === 1 ? "" : "s"}</strong><small>{agentProfileCatalog ? `${agentProfileCatalog.entries.length} exact lane revision${agentProfileCatalog.entries.length === 1 ? "" : "s"} frozen` : agentProfileLoading ? "Loading exact revisions…" : "Catalog unavailable"}</small></div><b>{agentProfileProblems.length ? `${agentProfileProblems.length} blocked` : "Ready"}</b></div>
                  {agentProfileProblems.length > 0 && <p role="alert">{agentProfileProblems[0]}</p>}
                  <div><button type="button" className="button button-ghost" onClick={() => { setContextTab("agents"); setToolExpanded(true); }}>Inspect profile admission</button>{missingRequiredProfilePluginIds.length > 0 && pluginCatalog && <button type="button" className="button button-secondary" disabled={Boolean(draftLock) || pluginSelection.mode === "enabled" || missingRequiredProfilePluginIds.length + (pluginSelection.mode === "explicit" ? pluginSelection.pluginIds.length : 0) > pluginCatalog.limits.maxSelectedPlugins} onClick={() => {
                    const current = pluginSelection.mode === "explicit" ? pluginSelection.pluginIds : [];
                    setPluginSelection(bindPluginSelection(pluginCatalog, "explicit", [...new Set([...current, ...missingRequiredProfilePluginIds])]));
                  }}>Add required plugin{missingRequiredProfilePluginIds.length === 1 ? "" : "s"} to next task</button>}</div>
                  <p>Profile requirements never widen plugin, extension, MCP, browser, permission, or workspace authority without an explicit visible node/task choice.</p>
                </section>
              )}
              {!runId && composerMcpEmpty && !mcpNudgeDismissed && ambientMcpCandidates.some((candidate) => candidate.registrable) && (
                <ComposerMcpNudge
                  count={ambientMcpCandidates.filter((candidate) => candidate.registrable).length}
                  onAdd={() => void addAmbientMcpForTask()}
                  onOpenWorkbench={() => setContextTab("mcp")}
                  onDismiss={() => {
                    dismissAmbientCandidates(ambientMcpCandidates);
                    setAmbientMcpCandidates([]);
                    setMcpNudgeDismissed(true);
                  }}
                />
              )}
                  <McpSelectionControl
                    catalog={mcpCatalog}
                    selection={composerMcpSelection}
                    frozen={Boolean(runId)}
                    pluginCandidates={runId ? [] : pluginMcpCandidates}
                    disabled={Boolean(draftLock) || Boolean(mcpCommandLock) || mcpCatalogLoading || taskControlBusy === "task.start"}
                    onChange={setMcpSelection}
                    onOpen={() => { setContextTab("mcp"); setToolExpanded(true); }}
                  />
                </section>
              )}
              <ReferenceComposer
                value={draft}
                onChange={setDraft}
                references={references}
                onReferencesChange={setReferences}
                disabled={Boolean(draftLock) || Boolean(composerBusy)}
                textOnly={Boolean(runId && delivery.mode === "steer")}
                placeholder={draftLock
                  ? "Check the original command receipt to unlock this draft"
                  : continuing
                    ? delivery.mode === "steer"
                      ? "Steer the exact current provider turn with raw text…"
                      : running
                      ? "Queue the next turn… Type @ to add frozen context."
                      : "Add the next turn… It will auto-admit when eligible."
                    : "Describe a task… Type @ to add context."}
                cwd={cwd}
                projectId={selectedProjectId || undefined}
                currentTaskId={runId ?? undefined}
                events={events}
                history={history}
                onSubmit={() => { if (canSend) send(); }}
                extensionCatalog={runId ? extensionCatalog : composerExtensionCatalog}
                extensionCatalogLoading={extensionCatalogLoading}
                extensionCatalogError={extensionCatalogError}
                stagedExtensions={stagedExtensions}
                onStagedExtensionsChange={setStagedExtensions}
                implicitExtensions={implicitExtensions}
                onImplicitExtensionsChange={setImplicitExtensions}
                onStageExtension={stageCatalogEntry}
                onOpenExtensions={() => {
                  setContextTab("extensions");
                  setToolExpanded(true);
                }}
                controls={(
                  <>
                    {!runId && (
                      <PermissionChip mode={permissionMode} onChange={setPermissionMode} disabled={Boolean(draftLock) || taskControlBusy === "task.start"} />
                    )}
                    {!runId && (
                      <button type="button" className={`chip-icon setup-gear${setupOpen ? " active" : ""}`} aria-pressed={setupOpen} title="Task setup — plugins, agent lanes, MCP" aria-label="Toggle task setup" onClick={() => setSetupOpen((value) => !value)}>⚙</button>
                    )}
                    {continuing && delivery.mode === "queue" ? (
                      <select
                        value={continuationNode}
                        disabled={Boolean(draftLock) || Boolean(composerBusy) || queueNodeIds.length === 0}
                        onChange={(event) => setContinuationNode(event.target.value)}
                        title="Exact model node for the queued prompt"
                        aria-label="Queue target model node"
                      >
                        {queueNodeIds.length === 0 && <option value="">No resumable node</option>}
                        {queueNodeIds.map((nodeId) => (
                          <option key={nodeId} value={nodeId} title={nodeId}>
                            {continuationOptionLabel(nodeId, labels.get(nodeId))}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    {!runId && selectedProject && (
                      <span className="composer-project" title={selectedProject.root}>
                        <i style={{ background: selectedProject.color }} />{selectedProject.name}<code>{selectedProject.root}</code>
                      </span>
                    )}
                    {!runId && !selectedProject && (
                      <button className="composer-project missing" onClick={() => {
                        setProjectFormOpen(true);
                        setSidebarOpen(true);
                      }}>＋ Select a trusted project</button>
                    )}
                    {runId && (
                      <span className="composer-context">
                        {delivery.mode === "steer"
                          ? exactSteerTargetReady ? "Steer current · exact live target" : "Steer target unavailable · nothing queues"
                          : `${continuationAdmitsNow ? "Send follow-up · admits now" : "Queue next · immutable FIFO"}${steerQuietHint ? ` · ${steerQuietHint}` : ""}`}
                      </span>
                    )}
                  </>
                )}
                action={(
                  <div className="composer-action-row">
                  {!runId && !continuing && (
                    <ComposerModeTray
                      flows={composerFlows.map((flow) => ({ id: flow.id, name: flow.name }))}
                      selectedFlowId={activeGraph.id}
                      onSelectFlow={chooseGraph}
                      postures={activeGraph.postures ?? []}
                      selectedPostureId={postureId}
                      onSelectPosture={setPostureId}
                      disabled={Boolean(draftLock) || taskControlBusy === "task.start"}
                    />
                  )}
                  <button
                    className={`send-button${runId ? ` queue-send-button${delivery.mode === "steer" ? " steer-send-button" : ""}` : ""}`}
                    disabled={!canSend && !bindAndStartReady}
                    onClick={() => send(Boolean(bindAndStartReady && !canSend))}
                    title={bindAndStartReady && !canSend
                      ? "Catalogs changed since this selection was bound. This action re-binds to the current catalog and starts."
                      : runId
                      ? delivery.mode === "steer"
                        ? "Inject raw text into the exact selected provider turn; nothing is queued"
                        : continuationAdmitsNow
                        ? "Continue this task on the exact selected node"
                        : "Queue this prompt for the exact selected node"
                      : "Start task"}
                  ><span aria-hidden="true">{runId && delivery.mode === "steer" ? "↝" : runId && !continuationAdmitsNow ? "↳" : "↑"}</span><strong>{runId
                    ? taskControlBusy?.startsWith("turn.steer:")
                      ? "Steering…"
                      : taskControlBusy === "prompt.enqueue"
                      ? continuationAdmitsNow ? "Sending…" : "Queueing…"
                      : delivery.mode === "steer" ? "Steer" : continuationAdmitsNow ? "Continue" : "Queue next"
                    : bindAndStartReady && !canSend ? "Catalogs changed — bind and start" : "Start"}</strong></button>
                  </div>
                )}
              />
              {!runId && !continuing && (
                <>
                  {shouldOfferFlowRecommendation({ prompt: draft, manualChoice: manualFlowChoice, hasTask: Boolean(runId) }) && (
                    <FlowRecommendationSlot
                      recommendation={flowFit?.recommended}
                      offerDesigner={Boolean(flowFit?.offerDesigner)}
                      loading={flowFitLoading}
                      designing={flowDesigning}
                      canDesign={Boolean(selectedProjectId && onLaunchFlow)}
                      onAccept={chooseGraph}
                      onDesign={() => void designFlowForDraft()}
                    />
                  )}

                </>
              )}
              <div className="composer-hint">
                {draftStorageError ? `${draftStorageError} · ` : ""}
                {draftLock ? "Draft locked pending receipt · " : ""}
                {references.length > 0 && !referencesReady ? "Resolve or remove unfinished context · " : ""}
                {extensionProblems.length > 0 ? `${extensionProblems[0]} · ` : ""}
                {mcpProblems.length > 0 ? `${mcpProblems[0]} · ` : ""}
                {pluginProblems.length > 0 ? `${pluginProblems[0]} · ` : ""}
                {agentProfileProblems.length > 0 ? `${agentProfileProblems[0]} · ` : ""}
                {delivery.mode === "steer" && steerPayloadBlockReason ? `${steerPayloadBlockReason} · ` : ""}
                {delivery.mode === "steer" && steerTextProblem ? `${steerTextProblem} · ` : ""}
                {runId && !taskControl ? "Synchronizing exact task control · " : ""}
                {selectedProject ? `${selectedProject.root} · ` : ""}
                {runId && delivery.mode === "steer"
                  ? "Raw text only · no context or extension resolution"
                  : "@ skills/context · / commands"}
                {" · "}Enter {runId ? delivery.mode === "steer" ? "steer current" : continuationAdmitsNow ? "continue" : "queue" : "send"} · Shift+Enter newline
              </div>
            </div>
          </div>

          <aside
            className={`task-context context-${contextTab}${toolExpanded && contextTab !== "run" ? " tool-expanded" : ""}`}
            style={toolExpanded && contextTab !== "run" ? undefined : { width: contextTab === "run" ? Math.min(contextWidth, 420) : contextWidth, flexBasis: contextTab === "run" ? Math.min(contextWidth, 420) : contextWidth }}
          >
            <div
              className="context-resizer"
              title="Drag to resize tool panel"
              onPointerDown={(event) => {
                if (toolExpanded && contextTab !== "run") return;
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = contextTab === "run" ? Math.min(contextWidth, 420) : contextWidth;
                const move = (next: PointerEvent): void => setContextWidth(Math.max(320, Math.min(window.innerWidth * 0.78, startWidth + startX - next.clientX)));
                const stop = (): void => {
                  window.removeEventListener("pointermove", move);
                  window.removeEventListener("pointerup", stop);
                };
                window.addEventListener("pointermove", move);
                window.addEventListener("pointerup", stop, { once: true });
              }}
            />
            <nav className="context-tabs" aria-label="Task tools">
              {([
                ["run", "Run"],
                ["context", "Context"],
                ["instructions", "Instructions"],
                ["extensions", "Skills"],
                ["mcp", "MCP"],
                ["plugins", "Plugins"],
                ["agents", "Agents"],
                ["files", "Files"],
                ["changes", "Diff"],
                ["terminal", "Terminal"],
                ["browser", "Browser"],
              ] as Array<[ContextTab, string]>).map(([id, label]) => (
                <button
                  key={id}
                  className={`${id === "context" ? "task-context-tab " : id === "instructions" ? "instructions-tab " : id === "extensions" ? "extensions-tab " : id === "mcp" ? "mcp-tab " : id === "plugins" ? "plugins-tab " : id === "agents" ? "agents-tab " : ""}${contextTab === id ? "active" : ""}`}
                  onClick={() => { setContextTab(id); if (id === "run") setToolExpanded(false); }}
                >{label}</button>
              ))}
              {contextTab !== "run" && <button className="context-expand" onClick={() => setToolExpanded((value) => !value)} title={toolExpanded ? "Restore side panel" : "Expand workbench"}>{toolExpanded ? "↘" : "↖"}</button>}
            </nav>
            <div className="run-context" hidden={contextTab !== "run"}>
              <section className="context-section">
                <header><span>Route</span><b>{activeGraph.name}</b></header>
                <WorkflowBrief graph={activeGraph} variant="context" />
                <div className="route-list">
                  {view.nodes.filter((node) => node.type !== "input" && node.type !== "output").map((node) => (
                    <div className={`route-node route-${node.status}`} key={node.id}>
                      <span className="route-status">{node.status === "ok" ? "✓" : node.status === "waiting_hook" ? "⌁" : node.status === "waiting_approval" ? "!" : node.status === "running" ? "●" : node.status === "error" ? "×" : "○"}</span>
                      <div><strong>{node.label}</strong><span>{[node.provider, node.model].filter(Boolean).join(" · ") || node.type}</span></div>
                      {node.durationMs != null && <time>{formatDuration(node.durationMs)}</time>}
                    </div>
                  ))}
                </div>
              </section>

              <section className="context-section metrics-section">
                <header><span>Task</span></header>
                {cwd && <div className="metric-row"><span>Workspace</span><code title={cwd}>{cwd.split("/").filter(Boolean).at(-1) ?? cwd}</code></div>}
                <div className="metric-row"><span>Input</span><b>{compactNumber(recordUsage.inputTokens || view.usage.inputTokens)} tokens</b></div>
                <div className="metric-row"><span>Output</span><b>{compactNumber(recordUsage.outputTokens || view.usage.outputTokens)} tokens</b></div>
                {view.context && (
                  <>
                    <div className="context-meter"><i style={{ width: `${Math.min(100, (view.context.used / view.context.size) * 100)}%` }} /></div>
                    <div className="metric-row"><span>Context</span><b>{compactNumber(view.context.used)} / {compactNumber(view.context.size)}</b></div>
                    {view.context.cost && <div className="metric-row"><span>Reported cost</span><b>{view.context.cost.amount} {view.context.cost.currency}</b></div>}
                  </>
                )}
              </section>

              {runId && (
                <GoalPanel
                  goals={goalList}
                  detail={goalDetail}
                  selectedGoalId={selectedGoalId}
                  loading={goalLoading}
                  error={goalError}
                  busyAction={sessionBusy}
                  commandLocked={Boolean(sessionCommandLock)}
                  latestEventSeq={eventEnvelopes.at(-1)?.seq}
                  onRefresh={() => void refreshGoals(runId)}
                  onSelect={selectGoal}
                  onCreate={createGoal}
                  onUpdate={updateGoal}
                />
              )}

              <ReferenceEvidence
                requested={requestedReferences}
                resolved={resolvedReferences}
                deliveries={referenceDeliveries}
                nodes={view.nodes}
                compact
                error={referenceEvidenceError}
              />

              {runId && (
                <RuntimeAudit
                  taskId={runId}
                  taskStatus={recordStatus}
                  refreshKey={`${recordStatus}:${taskRevision}`}
                  recovering={recoveringTask}
                  onRecover={recoverTask}
                />
              )}

              {view.sessions.length > 0 && (
                <section className="context-section sessions-section">
                  <header><span>Native sessions</span><b>{view.sessions.length}</b></header>
                  {view.sessions.map((session) => (
                    <div className="session-row" key={`${session.nodeId}:${session.sessionId}`}>
                      <span className={`provider-mark provider-${session.backend}`}>{session.backend.charAt(0).toUpperCase()}</span>
                      <div><strong>{labels.get(session.nodeId) ?? runtimeNodeLabel(session.nodeId)}</strong><span>{session.resumed ? "resumed session" : `new session · ACP ${session.protocolVersion}`}</span></div>
                    </div>
                  ))}
                  <EvidenceDisclosure label="Session evidence">
                    {view.sessions.map((session) => (
                      <div className="mcp-evidence-row" key={`${session.nodeId}:${session.sessionId}`}>
                        <span>{labels.get(session.nodeId) ?? runtimeNodeLabel(session.nodeId)} · {session.backend}</span>
                        <code title={session.sessionId}>{session.sessionId}</code>
                      </div>
                    ))}
                  </EvidenceDisclosure>
                </section>
              )}
            </div>
            <div className="task-context-workbench" hidden={contextTab !== "context"}>
              {runId ? (
                <ContextPanel
                  taskId={runId}
                  context={taskContext}
                  detail={contextDetail}
                  lineage={lineage}
                  loading={contextLoading || lineageLoading}
                  error={contextError || lineageError}
                  busyAction={sessionBusy}
                  commandLocked={Boolean(sessionCommandLock)}
                  onRefresh={() => void Promise.all([refreshContext(runId), refreshLineage(runId)])}
                  onSelectRevision={selectContextRevision}
                  onCompact={compactContext}
                  onConversationCheckpoint={openForkDialog}
                  onOpenFileCheckpoints={() => { setContextTab("changes"); setToolExpanded(true); }}
                />
              ) : <div className="tool-empty"><strong>No task context yet</strong><span>Start a task before inspecting context revisions.</span></div>}
            </div>
            <div className="instruction-context" hidden={contextTab !== "instructions"}>
              <InstructionWorkbench
                taskId={runId ?? undefined}
                refreshKey={`${runId ?? "none"}:${instructionDeliveries.length}:${instructionDeliveries.at(-1)?.digest ?? ""}`}
              />
            </div>
            <div className="extension-context" hidden={contextTab !== "extensions"}>
              <ExtensionWorkbench
                catalog={extensionCatalog}
                loading={extensionCatalogLoading}
                error={extensionCatalogError}
                taskId={runId ?? undefined}
                projectId={!runId && selectedProjectId ? selectedProjectId : undefined}
                cwd={!runId && !selectedProjectId ? cwd : undefined}
                active={active && contextTab === "extensions"}
                refreshKey={`${runId ?? "preview"}:${extensionDeliveryEvents.length}:${extensionInvocationEvents.length}:${extensionInvocationEvents.at(-1)?.phase ?? ""}`}
                invocationEvents={extensionInvocationEvents}
                onRetry={loadExtensionCatalog}
                onRefreshEvents={refreshExtensionEventEvidence}
                onStage={stageCatalogEntry}
              />
            </div>
            <div className="mcp-context" hidden={contextTab !== "mcp"}>
              <McpWorkbench
                catalog={mcpCatalog}
                loading={mcpCatalogLoading}
                error={mcpCatalogError}
                taskId={runId ?? undefined}
                projectId={!runId && selectedProjectId ? selectedProjectId : undefined}
                lock={mcpCommandLock}
                busy={mcpBusy}
                notice={mcpNotice}
                onRefresh={() => void loadMcpCatalog()}
                onMutate={mutateMcpRegistry}
                onReconcile={reconcileMcpCommand}
                project={!runId ? selectedProject : undefined}
                onProjectInheritanceChange={changeProjectInheritance}
              />
            </div>
            <div className="plugin-context" hidden={contextTab !== "plugins"}>
              <PluginWorkbench
                catalog={pluginCatalog}
                taskCatalog={taskPluginCatalog}
                loading={pluginCatalogLoading}
                error={pluginCatalogError}
                taskId={runId ?? undefined}
                projectId={!runId && selectedProjectId ? selectedProjectId : undefined}
                lock={pluginCommandLock}
                busy={pluginBusy}
                notice={pluginNotice}
                sessionEvents={pluginSessionEvents}
                hookRefreshKey={hookRefreshKey}
                onRefresh={() => void loadPluginCatalog()}
                onMutate={mutatePluginRegistry}
                onReconcile={reconcilePluginCommand}
                onStageExtension={stageCatalogEntry}
                onStageMcp={stagePluginMcp}
              />
            </div>
            <div className="agent-profile-context" hidden={contextTab !== "agents"}>
              {runId ? <TaskAgentProfilePanel catalog={taskAgentProfileCatalog} loading={agentProfileLoading} error={agentProfileError} onRefresh={() => void loadAgentProfiles()} /> : <section className="task-agent-profile-panel"><header><div><span className="agent-profile-mark" aria-hidden="true">◈</span><div><h2>Next-task agent profiles</h2><p>Exact pins on structurally control-reachable Model and Review lanes</p></div><b>Preflight</b></div></header><div className="agent-profile-truth-banner"><span aria-hidden="true">i</span><p><strong>The graph remains authoritative.</strong> Disconnected profile pins are inspectable diagnostics but do not enter catalog CAS or the frozen task snapshot.</p></div>{reachableAgentProfileNodes.map((node) => {
                const revision = resolveAgentProfileRevision(agentProfileCatalog, node.config.agentProfile, agentProfileRevisions);
                const issues = agentProfileNodeIssues(node, activeGraph, agentProfileCatalog, agentProfileRevisions);
                return <article className={`agent-profile-preflight-row${issues.length ? " invalid" : ""}`} key={node.id}><header><div><strong>{node.label}</strong><span>{node.type} · <code>{node.id}</code></span></div><b>{issues.length ? "Blocked" : "Ready"}</b></header>{revision ? <dl><div><dt>Profile</dt><dd>{revision.definition.name} · <code>{shortAgentProfileId(revision.revisionId)}</code></dd></div><div><dt>Route</dt><dd>{revision.definition.modelPolicy.mode === "exact" ? `${revision.definition.modelPolicy.provider}/${revision.definition.modelPolicy.model}` : "inherits node route"}</dd></div><div><dt>Requirements</dt><dd>{revision.definition.requiredExtensionIds.length} extensions · {revision.definition.requiredMcpServerIds.length} MCP</dd></div><div><dt>Source</dt><dd>{revision.source.type === "plugin" ? `plugin ${revision.source.pluginId} @ ${revision.source.pluginRevisionId}` : `${revision.source.scope} native`}</dd></div></dl> : <p>Exact retained revision unavailable; the pin was not substituted.</p>}{issues.length > 0 && <ul>{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}</article>;
              })}{reachableAgentProfileNodes.length === 0 && <div className="agent-profile-empty"><strong>No reachable profile lanes</strong><span>Add a profile to a visible Model or Review node in Flows. Disconnected drafts do not affect admission.</span></div>}{agentProfileError && <p className="agent-profile-inline-error" role="alert">{agentProfileError}</p>}<button className="button button-ghost" onClick={() => void loadAgentProfiles()}>Refresh exact catalog</button></section>}
            </div>
            <OperatorDock
              activeTab={!active || contextTab === "run" || contextTab === "context" || contextTab === "instructions" || contextTab === "extensions" || contextTab === "mcp" || contextTab === "plugins" || contextTab === "agents" ? undefined : contextTab}
              cwd={cwd}
              projectId={selectedProjectId || undefined}
              taskId={runId ?? undefined}
              taskRevision={taskRevision}
              taskStatus={recordStatus}
              taskArchived={taskArchived}
              serverUnavailable={serverUnavailable}
              onTaskRevision={setTaskRevision}
              onTaskReload={async () => {
                if (runId) await syncRecord(runId);
              }}
              onAddReference={(descriptor, presentation) => {
                if (references.length >= 20) {
                  setMessage("A turn can include at most 20 context references.");
                  return;
                }
                const next = mergeComposerReference(references, {
                  id: descriptor.id,
                  kind: descriptor.type,
                  label: presentation.label,
                  provenance: presentation.provenance,
                  state: "ready",
                  descriptor,
                  ...(presentation.size !== undefined ? { size: presentation.size } : {}),
                });
                if (next === references) setMessage("That context is already staged for the next turn.");
                else {
                  setReferences(next);
                  setMessage("");
                }
              }}
              onInsertContext={(context) => {
                setDraft((current) => `${current.trimEnd()}${current.trim() ? "\n\n" : ""}${context}\n\n`);
                setToolExpanded(false);
              }}
            />
          </aside>
        </div>
        <ForkDialog
          open={forkOpen}
          taskTitle={taskTitle}
          lineage={lineage}
          goals={goalList}
          loading={lineageLoading || goalLoading}
          error={lineageError}
          busy={sessionBusy === "task.fork"}
          commandLocked={Boolean(sessionCommandLock)}
          onRefresh={() => { if (runId) void Promise.all([refreshLineage(runId), refreshGoals(runId), refreshContext(runId), refreshTaskControl(runId)]); }}
          onClose={() => setForkOpen(false)}
          onConfirm={(inheritance) => void createFork(inheritance)}
        />
      </main>
    </div>
  );
}
