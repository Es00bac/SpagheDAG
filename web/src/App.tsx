import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import { BrandGlyph } from "./components/BrandGlyph";
import { AutomationNotificationCenter } from "./components/AutomationNotificationCenter";
import { AutomationWorkbench } from "./components/AutomationWorkbench";
import { AgentProfileWorkbench } from "./components/AgentProfileWorkbench";
import { GraphEditor } from "./components/GraphEditor";
import { KnowledgeBase } from "./components/KnowledgeBase";
import { ProviderBar } from "./components/ProviderBar";
import { RunConsole } from "./components/RunConsole";
import type { Graph, ProviderInfo, ProviderSchedule } from "./types";
import type { RuntimeGraphProjection } from "./runtimeGraph";

interface TaskSeed {
  graph: Graph;
  autoRun?: { prompt: string; cwd?: string };
  key: number;
}

export default function App() {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<ProviderSchedule[]>([]);
  const [templates, setTemplates] = useState<Graph[]>([]);
  const [taskSeed, setTaskSeed] = useState<TaskSeed | null>(null);
  const [runtimeGraph, setRuntimeGraph] = useState<RuntimeGraphProjection>();
  const [surface, setSurface] = useState<"tasks" | "workflows" | "agents" | "automations" | "knowledge">("tasks");
  const [automationInboxOpen, setAutomationInboxOpen] = useState(false);
  const [automationUnread, setAutomationUnread] = useState({ count: 0, overflow: false });
  const [taskOpenRequest, setTaskOpenRequest] = useState<{ taskId: string; requestId: number }>();
  const [automationOpenRequest, setAutomationOpenRequest] = useState<{ automationId: string; requestId: number }>();
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== "hidden");
  const providerRefreshInFlight = useRef(false);

  const refreshProviders = useCallback(async () => {
    if (providerRefreshInFlight.current) return;
    providerRefreshInFlight.current = true;
    try {
      const [providerList, scheduler] = await Promise.all([api.getProviders(), api.getScheduler()]);
      setProviders(providerList);
      setSchedule(scheduler);
      setProvidersError(null);
    } catch (error) {
      setProvidersError((error as Error).message);
    } finally {
      providerRefreshInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    const changed = (): void => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);

  useEffect(() => {
    if (surface !== "tasks") return;
    let cancelled = false;
    void Promise.all([api.getTemplates(), api.getGraphs()]).then(([builtins, saved]) => {
      if (!cancelled) setTemplates([...saved, ...builtins.filter((builtin) => !saved.some((item) => item.id === builtin.id))]);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [surface]);

  useEffect(() => {
    if (!pageVisible) return;
    void refreshProviders();
    const timer = window.setInterval(() => void refreshProviders(), 10_000);
    return () => window.clearInterval(timer);
  }, [pageVisible, refreshProviders]);

  useEffect(() => {
    Promise.all([api.getTemplates(), api.getGraphs()])
      .then(([builtins, saved]) => {
        const graphs = [...saved, ...builtins.filter((builtin) => !saved.some((item) => item.id === builtin.id))];
        setTemplates(graphs);
        const initial = builtins.find((item) => item.id === "adaptive-whiffletree")
          ?? builtins.find((item) => item.id === "adaptive-long-horizon")
          ?? builtins[0];
        if (initial) setTaskSeed((current) => current ?? { graph: initial, key: 0 });
      })
      .catch((error: Error) => setProvidersError(error.message));
  }, []);

  const startRunView = useCallback((graph: Graph, autoRun?: { prompt: string; cwd?: string }) => {
    setTaskOpenRequest(undefined);
    setTaskSeed((previous) => ({ graph, autoRun, key: (previous?.key ?? 0) + 1 }));
    setSurface("tasks");
  }, []);

  const openTask = useCallback((taskId: string) => {
    setTaskOpenRequest((current) => ({ taskId, requestId: (current?.requestId ?? 0) + 1 }));
    setSurface("tasks");
  }, []);

  const openAutomation = useCallback((automationId: string) => {
    setAutomationOpenRequest((current) => ({ automationId, requestId: (current?.requestId ?? 0) + 1 }));
    setSurface("automations");
  }, []);

  return (
    <div className="app-shell">
      <nav className="app-rail" aria-label="Primary navigation">
        <BrandGlyph />
        <button className={`rail-button${surface === "tasks" ? " active" : ""}`} onClick={() => setSurface("tasks")} title="Tasks">
          <span aria-hidden="true">◫</span><small>Tasks</small>
        </button>
        <button className={`rail-button${surface === "workflows" ? " active" : ""}`} onClick={() => setSurface("workflows")} title="Workflows">
          <span aria-hidden="true">⌘</span><small>Flows</small>
        </button>
        <button className={`rail-button${surface === "agents" ? " active" : ""}`} onClick={() => setSurface("agents")} title="Reusable agent profiles">
          <span aria-hidden="true">◈</span><small>Agents</small>
        </button>
        <button className={`rail-button${surface === "automations" ? " active" : ""}`} onClick={() => setSurface("automations")} title="Automations">
          <span aria-hidden="true">◷</span><small>Schedule</small>
        </button>
        <button className={`rail-button${surface === "knowledge" ? " active" : ""}`} onClick={() => setSurface("knowledge")} title="Knowledge">
          <span aria-hidden="true">◈</span><small>Memory</small>
        </button>
        <div className="rail-spacer" />
        <button
          className={`rail-button rail-inbox-button${automationInboxOpen ? " active" : ""}`}
          onClick={() => setAutomationInboxOpen((value) => !value)}
          title="Automation inbox"
          aria-expanded={automationInboxOpen}
          aria-controls="automation-inbox"
        >
          <span aria-hidden="true">▤</span><small>Inbox</small>
          {automationUnread.count > 0 && <b className="rail-unread" aria-label={`${automationUnread.count}${automationUnread.overflow ? " or more" : ""} unread automation notifications`}>{automationUnread.overflow ? `${automationUnread.count}+` : automationUnread.count}</b>}
        </button>
        <span className={`server-indicator${providersError ? " offline" : ""}`} title={providersError ?? "Local server connected"} />
      </nav>

      <div className="app-workspace">
        <ProviderBar
          providers={providers}
          schedule={schedule}
          error={providersError}
          onRefresh={refreshProviders}
          onClearCooldown={async (provider) => {
            await api.clearProviderCooldown(provider);
            refreshProviders();
          }}
        />

        <div className={`app-surface${surface === "tasks" ? " active" : ""}`} aria-hidden={surface !== "tasks"}>
          {taskSeed ? (
            <RunConsole
              key={taskSeed.key}
              active={surface === "tasks"}
              graph={taskSeed.graph}
              graphs={templates}
              autoRun={taskSeed.autoRun}
              onBack={() => setSurface("workflows")}
              onGraphChange={(graph) => setTaskSeed((current) => current ? { ...current, graph } : { graph, key: 0 })}
              onLaunchFlow={(graph, prompt) => startRunView(graph, { prompt })}
              onRuntimeProjection={setRuntimeGraph}
              openTask={taskOpenRequest}
              onOpenAutomation={openAutomation}
              serverUnavailable={Boolean(providersError && /server unreachable/i.test(providersError))}
            />
          ) : (
            <div className="app-loading"><span /><p>Loading workflows…</p></div>
          )}
        </div>

        <div className={`app-surface${surface === "workflows" ? " active" : ""}`} aria-hidden={surface !== "workflows"}>
          <GraphEditor
            providers={providers}
            active={surface === "workflows"}
            runtimeProjection={runtimeGraph}
            onRun={(graph) => startRunView(graph)}
            onDirectRun={(graph, prompt) => startRunView(graph, { prompt })}
          />
        </div>

        <div className={`app-surface${surface === "knowledge" ? " active" : ""}`} aria-hidden={surface !== "knowledge"}>
          <KnowledgeBase active={surface === "knowledge"} />
        </div>

        <div className={`app-surface${surface === "agents" ? " active" : ""}`} aria-hidden={surface !== "agents"}>
          <AgentProfileWorkbench active={surface === "agents"} providers={providers} />
        </div>

        <div className={`app-surface${surface === "automations" ? " active" : ""}`} aria-hidden={surface !== "automations"}>
          <AutomationWorkbench active={surface === "automations"} onOpenTask={openTask} openAutomation={automationOpenRequest} />
        </div>
      </div>

      <AutomationNotificationCenter
        open={automationInboxOpen}
        onClose={() => setAutomationInboxOpen(false)}
        onUnreadChange={(count, overflow) => setAutomationUnread({ count, overflow })}
        onOpenAutomation={openAutomation}
        onOpenTask={openTask}
      />
    </div>
  );
}
