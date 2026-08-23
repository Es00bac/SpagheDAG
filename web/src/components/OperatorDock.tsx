import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import * as api from "../api";
import { createReferenceId } from "../references";
import {
  assessTerminalPollSnapshot,
  createTerminalInputQueue,
  type TerminalInputQueue,
  TerminalInputUncertainError,
} from "../terminalTransport";
import {
  operatorSessionScope,
  operatorSessionStaleReason,
  type OperatorSessionStaleReason,
} from "../operatorSessions";
import type {
  BrowserAction,
  BrowserSnapshot,
  RunRecord,
  TerminalSnapshot,
  TaskReferenceInput,
  WorkspaceFile,
  WorkspaceTree,
} from "../types";
import { GitWorkbench } from "./GitWorkbench";
import { BrowserStaleCapture, OperatorSessionStatus } from "./OperatorSessionStatus";

export type OperatorTab = "files" | "changes" | "terminal" | "browser";

interface OperatorDockProps {
  activeTab?: OperatorTab;
  cwd?: string;
  projectId?: string;
  taskId?: string;
  taskRevision?: number;
  taskStatus?: RunRecord["status"] | "idle";
  taskArchived?: boolean;
  serverUnavailable?: boolean;
  onTaskRevision?: (revision: number) => void;
  onTaskReload?: () => Promise<void>;
  onInsertContext?: (context: string) => void;
  onAddReference?: (reference: TaskReferenceInput, presentation: { label: string; provenance: string; size?: number }) => void;
}

function readableBytes(value?: number): string {
  if (value === undefined) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function basename(value: string): string {
  return value.split("/").filter(Boolean).at(-1) ?? value;
}

function FilesPanel({
  active,
  cwd,
  projectId,
  onAddReference,
}: {
  active: boolean;
  cwd?: string;
  projectId?: string;
  onAddReference?: OperatorDockProps["onAddReference"];
}) {
  const [tree, setTree] = useState<WorkspaceTree>();
  const [directory, setDirectory] = useState("");
  const [file, setFile] = useState<WorkspaceFile>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const loadTree = useCallback(async (nextDirectory: string) => {
    setLoading(true);
    setError("");
    try {
      const next = await api.getWorkspaceTree(cwd, nextDirectory);
      setTree(next);
      setDirectory(next.path);
      setFile(undefined);
    } catch (nextError) {
      setError((nextError as Error).message);
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    setDirectory("");
    setTree(undefined);
    setFile(undefined);
  }, [cwd]);

  useEffect(() => {
    if (active && !tree && !loading) void loadTree("");
  }, [active, loadTree, loading, tree]);

  const openFile = useCallback(async (path: string) => {
    setLoading(true);
    setError("");
    try {
      setFile(await api.getWorkspaceFile(cwd, path));
    } catch (nextError) {
      setError((nextError as Error).message);
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  const parent = directory.split("/").filter(Boolean).slice(0, -1).join("/");
  const attachCurrent = () => {
    if (!onAddReference) return;
    if (file) {
      const reference: TaskReferenceInput = {
        id: createReferenceId(),
        type: "project_file",
        ...(projectId ? { projectId } : {}),
        path: file.path,
        label: file.name,
      };
      onAddReference(reference, { label: file.path, provenance: "Files workbench", size: file.size });
      return;
    }
    const path = directory || ".";
    const label = directory ? basename(directory) : "Project root";
    const reference: TaskReferenceInput = {
      id: createReferenceId(),
      type: "project_folder",
      ...(projectId ? { projectId } : {}),
      path,
      label,
    };
    onAddReference(reference, { label: directory || "Project root", provenance: "Files workbench · bounded manifest" });
  };
  return (
    <section className="operator-panel files-panel" hidden={!active}>
      <div className="operator-toolbar">
        <button className="tool-icon-button" disabled={!directory || loading} onClick={() => void loadTree(parent)} title="Parent directory">←</button>
        <div className="tool-location" title={tree?.root}>{file ? file.path : directory || basename(tree?.root ?? cwd ?? "Workspace")}</div>
        {onAddReference && <button className="tool-context-button" disabled={loading || (!file && !tree)} onClick={attachCurrent} title={file ? "Attach this file to the next turn" : "Attach this bounded folder manifest to the next turn"}>＋ Context</button>}
        <button className="tool-icon-button" disabled={loading} onClick={() => file ? void openFile(file.path) : void loadTree(directory)} title="Refresh">↻</button>
      </div>
      {error && <div className="tool-panel-error">{error}</div>}
      {file ? (
        <div className="file-viewer">
          <header>
            <button onClick={() => setFile(undefined)}>‹ {directory ? basename(directory) : "Files"}</button>
            <span>{readableBytes(file.size)}{file.truncated ? " · preview truncated" : ""}</span>
          </header>
          {file.dataUrl ? (
            <div className="file-image-wrap"><img src={file.dataUrl} alt={file.name} /></div>
          ) : file.binary ? (
            <div className="tool-empty"><strong>Binary file</strong><span>{file.mimeType} · {readableBytes(file.size)}</span></div>
          ) : (
            <pre className="file-source">{file.content}</pre>
          )}
        </div>
      ) : (
        <div className="file-list">
          {tree?.entries.map((entry) => (
            <button
              key={entry.path}
              className={`file-row file-${entry.type}`}
              onClick={() => entry.type === "directory" ? void loadTree(entry.path) : void openFile(entry.path)}
            >
              <span className="file-kind" aria-hidden="true">{entry.type === "directory" ? "▸" : entry.type === "symlink" ? "↗" : "·"}</span>
              <span>{entry.name}</span>
              <small>{entry.type === "file" ? readableBytes(entry.size) : ""}</small>
            </button>
          ))}
          {tree && tree.entries.length === 0 && <div className="tool-empty"><strong>Empty directory</strong></div>}
          {tree?.truncated && <div className="tool-panel-note">Showing the first 1,000 entries.</div>}
          {loading && !tree && <div className="tool-loading">Reading workspace…</div>}
        </div>
      )}
    </section>
  );
}

function TerminalPanel({
  active,
  cwd,
  ownerKey,
  serverUnavailable = false,
}: {
  active: boolean;
  cwd?: string;
  ownerKey: string;
  serverUnavailable?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal>();
  const fitRef = useRef<FitAddon>();
  const sessionRef = useRef("");
  const sessionKeyRef = useRef("");
  const cursorRef = useRef(0);
  const inputUncertainKeyRef = useRef("");
  const staleReasonRef = useRef<OperatorSessionStaleReason>();
  const generationRef = useRef(0);
  const creatingRef = useRef(false);
  const createAbortRef = useRef<AbortController>();
  const pollRef = useRef<{
    generation: number;
    sessionId: string;
    requestedCursor: number;
    controller: AbortController;
    timeout: number;
    timedOut: boolean;
  }>();
  const inputQueueRef = useRef<TerminalInputQueue>();
  if (!inputQueueRef.current) {
    inputQueueRef.current = createTerminalInputQueue(
      (sessionId, data, signal) => api.writeTerminal(sessionId, data, signal),
    );
  }
  const [snapshot, setSnapshot] = useState<TerminalSnapshot>();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [staleReason, setStaleReason] = useState<OperatorSessionStaleReason>();

  const abortPoll = useCallback(() => {
    const poll = pollRef.current;
    if (!poll) return;
    window.clearTimeout(poll.timeout);
    poll.controller.abort();
    pollRef.current = undefined;
  }, []);

  const closeAfterInput = useCallback((sessionId: string, sessionKey: string) => {
    if (!sessionId) return;
    const drained = sessionKey ? inputQueueRef.current!.drain(sessionKey) : Promise.resolve();
    void drained.finally(() => api.closeTerminal(sessionId).catch(() => undefined));
  }, []);

  const markStale = useCallback((reason: OperatorSessionStaleReason) => {
    if (!sessionRef.current || staleReasonRef.current) return;
    staleReasonRef.current = reason;
    inputUncertainKeyRef.current = sessionKeyRef.current;
    terminalRef.current && (terminalRef.current.options.disableStdin = true);
    abortPoll();
    setStaleReason(reason);
    setError("");
  }, [abortPoll]);

  const retireTransport = useCallback(() => {
    generationRef.current += 1;
    createAbortRef.current?.abort();
    createAbortRef.current = undefined;
    abortPoll();
    creatingRef.current = false;
    const previousId = sessionRef.current;
    const previousKey = sessionKeyRef.current;
    sessionRef.current = "";
    sessionKeyRef.current = "";
    inputUncertainKeyRef.current = "";
    staleReasonRef.current = undefined;
    cursorRef.current = 0;
    closeAfterInput(previousId, previousKey);
    return generationRef.current;
  }, [abortPoll, closeAfterInput]);

  const create = useCallback(async () => {
    if (creatingRef.current) return;
    const generation = retireTransport();
    const controller = new AbortController();
    createAbortRef.current = controller;
    creatingRef.current = true;
    setCreating(true);
    setError("");
    setStaleReason(undefined);
    setSnapshot(undefined);
    terminalRef.current?.reset();
    try {
      fitRef.current?.fit();
      const terminal = terminalRef.current;
      const next = await api.createTerminal(cwd, terminal?.cols ?? 100, terminal?.rows ?? 30, controller.signal);
      if (generationRef.current !== generation || createAbortRef.current !== controller || controller.signal.aborted) {
        closeAfterInput(next.id, "");
        return;
      }
      if (
        typeof next.id !== "string"
        || !next.id
        || typeof next.data !== "string"
        || !Number.isSafeInteger(next.cursor)
        || next.cursor < 0
      ) throw new Error("The terminal server returned an invalid session snapshot.");
      sessionRef.current = next.id;
      sessionKeyRef.current = `${generation}:${next.id}`;
      inputUncertainKeyRef.current = "";
      staleReasonRef.current = undefined;
      cursorRef.current = next.cursor;
      if (terminal) terminal.options.disableStdin = false;
      if (next.data) terminal?.write(next.data);
      setSnapshot(next);
      terminal?.focus();
    } catch (nextError) {
      if (generationRef.current === generation && createAbortRef.current === controller && !controller.signal.aborted) {
        setError((nextError as Error).message);
      }
    } finally {
      if (generationRef.current === generation && createAbortRef.current === controller) {
        createAbortRef.current = undefined;
        creatingRef.current = false;
        setCreating(false);
      }
    }
  }, [closeAfterInput, cwd, retireTransport]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || terminalRef.current) return;
    const fit = new FitAddon();
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: false,
      fontFamily: "'JetBrains Mono', 'SFMono-Regular', Consolas, monospace",
      fontSize: 11,
      lineHeight: 1.25,
      scrollback: 10_000,
      theme: {
        background: "#0b0b0b",
        foreground: "#d4d1c8",
        cursor: "#e4e1d9",
        selectionBackground: "#3b465f",
        black: "#171716",
        red: "#e56a6a",
        green: "#55b982",
        yellow: "#e2a64e",
        blue: "#6f91f7",
        magenta: "#aa8cf2",
        cyan: "#6ebbc5",
        white: "#d4d1c8",
      },
    });
    terminal.loadAddon(fit);
    terminal.open(host);
    terminalRef.current = terminal;
    fitRef.current = fit;
    const input = terminal.onData((data) => {
      const generation = generationRef.current;
      const id = sessionRef.current;
      const sessionKey = sessionKeyRef.current;
      if (!id || !sessionKey || staleReasonRef.current || inputUncertainKeyRef.current === sessionKey) return;
      void inputQueueRef.current!.enqueue(sessionKey, id, data).catch((nextError: Error) => {
        if (
          generationRef.current === generation
          && sessionRef.current === id
          && sessionKeyRef.current === sessionKey
        ) {
          const stale = operatorSessionStaleReason(nextError);
          if (stale) {
            markStale(stale);
          } else if (nextError instanceof TerminalInputUncertainError) {
            inputUncertainKeyRef.current = sessionKey;
            terminal.options.disableStdin = true;
            setError("Terminal input delivery is uncertain: one input chunk timed out and was not retried. This session is input-locked; start a new terminal before sending more input.");
          } else {
            setError(nextError.message);
          }
        }
      });
    });
    const resize = new ResizeObserver(() => {
      if (host.offsetWidth === 0 || host.offsetHeight === 0) return;
      fit.fit();
      const id = sessionRef.current;
      if (id && !staleReasonRef.current) {
        void api.resizeTerminal(id, terminal.cols, terminal.rows).catch((nextError: Error) => {
          const stale = operatorSessionStaleReason(nextError);
          if (stale) markStale(stale);
        });
      }
    });
    resize.observe(host);
    return () => {
      retireTransport();
      resize.disconnect();
      input.dispose();
      terminal.dispose();
      terminalRef.current = undefined;
      fitRef.current = undefined;
    };
  }, [markStale, retireTransport]);

  useEffect(() => {
    retireTransport();
    setCreating(false);
    setSnapshot(undefined);
    setStaleReason(undefined);
    setError("");
    terminalRef.current?.reset();
  }, [cwd, ownerKey, retireTransport]);

  useEffect(() => {
    if (serverUnavailable && sessionRef.current && !snapshot?.exited) markStale("server_disappeared");
  }, [markStale, serverUnavailable, snapshot?.exited]);

  useEffect(() => {
    if (!active) return;
    window.requestAnimationFrame(() => {
      fitRef.current?.fit();
      const terminal = terminalRef.current;
      const id = sessionRef.current;
      if (terminal && id && !staleReasonRef.current) {
        void api.resizeTerminal(id, terminal.cols, terminal.rows).catch((nextError: Error) => {
          const stale = operatorSessionStaleReason(nextError);
          if (stale) markStale(stale);
        });
      }
    });
    if (!sessionRef.current && !creatingRef.current && !error) void create();
  }, [active, create, creating, error, markStale, ownerKey]);

  useEffect(() => {
    if (!active || !snapshot?.id || snapshot.exited || staleReason) return;
    const startPoll = () => {
      if (pollRef.current) return;
      const generation = generationRef.current;
      const sessionId = sessionRef.current;
      const requestedCursor = cursorRef.current;
      if (!sessionId || snapshot.id !== sessionId) return;
      const controller = new AbortController();
      const token = {
        generation,
        sessionId,
        requestedCursor,
        controller,
        timeout: 0,
        timedOut: false,
      };
      token.timeout = window.setTimeout(() => {
        token.timedOut = true;
        controller.abort();
        if (pollRef.current === token) {
          pollRef.current = undefined;
          if (generationRef.current === generation && sessionRef.current === sessionId) {
            setError("Terminal output poll timed out; retrying.");
          }
        }
      }, 5_000);
      pollRef.current = token;
      void api.getTerminalOutput(sessionId, requestedCursor, controller.signal)
        .then((next) => {
          if (
            pollRef.current !== token
            || generationRef.current !== generation
            || sessionRef.current !== sessionId
          ) return;
          const decision = assessTerminalPollSnapshot({
            activeSessionId: sessionRef.current,
            activeCursor: cursorRef.current,
            requestedSessionId: sessionId,
            requestedCursor,
            snapshot: next,
          });
          if (!decision.accepted) {
            if (decision.reason !== "session_mismatch" && decision.reason !== "stale_request") {
              setError(`Terminal output was ignored (${decision.reason.replace(/_/g, " ")}).`);
            }
            return;
          }
          const terminal = terminalRef.current;
          if (decision.reset) terminal?.reset();
          if (next.data) terminal?.write(next.data);
          if (next.exited && terminal) terminal.options.disableStdin = true;
          cursorRef.current = decision.cursor;
          setSnapshot(next);
          setError((current) => current.startsWith("Terminal output poll") ? "" : current);
        })
        .catch((nextError: Error) => {
          if (
            pollRef.current !== token
            || generationRef.current !== generation
            || sessionRef.current !== sessionId
          ) return;
          if (token.timedOut) setError("Terminal output poll timed out; retrying.");
          else if (!controller.signal.aborted) {
            const stale = operatorSessionStaleReason(nextError);
            if (stale) markStale(stale);
            else setError(nextError.message);
          }
        })
        .finally(() => {
          window.clearTimeout(token.timeout);
          if (pollRef.current === token) pollRef.current = undefined;
        });
    };
    startPoll();
    const timer = window.setInterval(startPoll, 180);
    return () => {
      window.clearInterval(timer);
      const current = pollRef.current;
      if (current?.generation === generationRef.current && current.sessionId === sessionRef.current) abortPoll();
    };
  }, [abortPoll, active, markStale, snapshot?.exited, snapshot?.id, staleReason]);

  const sessionState = creating
    ? "starting"
    : staleReason
      ? "stale"
      : snapshot?.exited
        ? "exited"
        : snapshot
          ? "live"
          : "idle";

  return (
    <section className="operator-panel terminal-panel" hidden={!active}>
      <div className="operator-toolbar">
        <span className={`terminal-light${sessionState === "live" ? " live" : sessionState === "stale" ? " stale" : ""}`} />
        <div className="tool-location" title={snapshot?.cwd}>{snapshot ? `${basename(snapshot.cwd)} · ${basename(snapshot.shell)}` : "Terminal"}</div>
        {snapshot?.exited && <span className="terminal-exit">exit {snapshot.exitCode ?? "?"}</span>}
        <button className="tool-icon-button" disabled={creating} onClick={() => void create()} title="New terminal">＋</button>
      </div>
      {(snapshot || creating || staleReason) && (
        <OperatorSessionStatus
          kind="terminal"
          state={sessionState}
          ownerKey={ownerKey}
          sessionId={snapshot?.id}
          staleReason={staleReason}
          replacementBusy={creating}
          onStartReplacement={() => void create()}
        />
      )}
      {error && <div className="tool-panel-error">{error}</div>}
      <div className="xterm-host" ref={hostRef} onClick={() => terminalRef.current?.focus()} />
      {creating && <div className="terminal-overlay">Starting shell…</div>}
    </section>
  );
}

interface LocalBrowserTab {
  snapshot: BrowserSnapshot;
  capturedAt: number;
  staleReason?: OperatorSessionStaleReason;
}

function BrowserPanel({
  active,
  ownerKey,
  serverUnavailable = false,
  onInsertContext,
}: {
  active: boolean;
  ownerKey: string;
  serverUnavailable?: boolean;
  onInsertContext?: (context: string) => void;
}) {
  const [tabs, setTabs] = useState<LocalBrowserTab[]>([]);
  const [activeId, setActiveId] = useState("");
  const [address, setAddress] = useState("");
  const [picker, setPicker] = useState(false);
  const [devtools, setDevtools] = useState<"element" | "console" | "page" | null>(null);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  const tabsRef = useRef<LocalBrowserTab[]>([]);
  const scopeGenerationRef = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const actionQueue = useRef<Promise<void>>(Promise.resolve());
  const textBuffer = useRef("");
  const textTimer = useRef<number>();
  const resizeTimer = useRef<number>();
  const browserTab = tabs.find((tab) => tab.snapshot.id === activeId) ?? tabs[0];
  const browser = browserTab?.snapshot;
  const browserInteractive = Boolean(browser && !browserTab?.staleReason);
  const busy = pending > 0;

  useEffect(() => { tabsRef.current = tabs; }, [tabs]);
  useEffect(() => () => {
    if (textTimer.current) window.clearTimeout(textTimer.current);
    if (resizeTimer.current) window.clearTimeout(resizeTimer.current);
    for (const tab of tabsRef.current) void api.closeBrowser(tab.snapshot.id).catch(() => undefined);
  }, []);

  const updateTab = useCallback((next: BrowserSnapshot) => {
    setTabs((current) => current.map((tab) => tab.snapshot.id === next.id
      ? { snapshot: next, capturedAt: Date.now() }
      : tab));
    if (next.id === activeId && next.url.startsWith("http")) setAddress(next.url);
  }, [activeId]);

  const markTabStale = useCallback((id: string, reason: OperatorSessionStaleReason) => {
    textBuffer.current = "";
    if (textTimer.current) window.clearTimeout(textTimer.current);
    textTimer.current = undefined;
    setPicker(false);
    setTabs((current) => current.map((tab) => tab.snapshot.id === id && !tab.staleReason
      ? { ...tab, staleReason: reason }
      : tab));
    setError("");
  }, []);

  const surfaceBrowserError = useCallback((id: string, nextError: unknown) => {
    const stale = operatorSessionStaleReason(nextError);
    if (stale) markTabStale(id, stale);
    else setError((nextError as Error).message);
  }, [markTabStale]);

  const create = useCallback(async () => {
    const scopeGeneration = scopeGenerationRef.current;
    setPending((value) => value + 1);
    setError("");
    try {
      const next = await api.createBrowser();
      if (scopeGenerationRef.current !== scopeGeneration) {
        void api.closeBrowser(next.id).catch(() => undefined);
        return;
      }
      setTabs((current) => [...current, { snapshot: next, capturedAt: Date.now() }]);
      setActiveId(next.id);
      setAddress(next.url.startsWith("http") ? next.url : "");
    } catch (nextError) {
      if (scopeGenerationRef.current === scopeGeneration) setError((nextError as Error).message);
    } finally {
      setPending((value) => Math.max(0, value - 1));
    }
  }, []);

  useEffect(() => {
    scopeGenerationRef.current += 1;
    const previous = tabsRef.current;
    tabsRef.current = [];
    setTabs([]);
    setActiveId("");
    setAddress("");
    setPicker(false);
    setDevtools(null);
    setPending(0);
    setError("");
    textBuffer.current = "";
    actionQueue.current = Promise.resolve();
    for (const tab of previous) void api.closeBrowser(tab.snapshot.id).catch(() => undefined);
  }, [ownerKey]);

  useEffect(() => {
    if (!serverUnavailable) return;
    for (const tab of tabsRef.current) {
      if (!tab.staleReason) markTabStale(tab.snapshot.id, "server_disappeared");
    }
  }, [markTabStale, serverUnavailable]);

  useEffect(() => {
    if (active && tabs.length === 0 && !busy && !error) void create();
  }, [active, busy, create, error, tabs.length]);

  const closeTab = useCallback((id: string) => {
    const remaining = tabs.filter((tab) => tab.snapshot.id !== id);
    setTabs(remaining);
    if (activeId === id) {
      const next = remaining.at(-1);
      setActiveId(next?.snapshot.id ?? "");
      setAddress(next?.snapshot.url.startsWith("http") ? next.snapshot.url : "");
    }
    void api.closeBrowser(id).catch(() => undefined);
  }, [activeId, tabs]);

  const act = useCallback((action: BrowserAction): Promise<void> => {
    const id = activeId;
    const scopeGeneration = scopeGenerationRef.current;
    const selected = tabsRef.current.find((tab) => tab.snapshot.id === id);
    if (!id || selected?.staleReason) return Promise.resolve();
    setPending((value) => value + 1);
    const operation = actionQueue.current
      .catch(() => undefined)
      .then(async () => {
        if (scopeGenerationRef.current !== scopeGeneration) return;
        const current = tabsRef.current.find((tab) => tab.snapshot.id === id);
        if (!current || current.staleReason) return;
        const next = await api.actBrowser(id, action);
        if (scopeGenerationRef.current !== scopeGeneration) return;
        updateTab(next);
        if (action.type === "inspect") setDevtools("element");
      })
      .catch((nextError: Error) => {
        if (scopeGenerationRef.current === scopeGeneration) surfaceBrowserError(id, nextError);
      })
      .finally(() => setPending((value) => Math.max(0, value - 1)));
    actionQueue.current = operation;
    return operation;
  }, [activeId, surfaceBrowserError, updateTab]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!active || !browser || !browserInteractive || !stage) return;
    const syncViewport = (): void => {
      const width = Math.max(480, Math.min(1_920, Math.floor(stage.clientWidth)));
      const height = Math.max(320, Math.min(1_600, Math.floor(stage.clientHeight)));
      if (width < 480 || height < 320) return;
      if (Math.abs(width - browser.viewport.width) < 3 && Math.abs(height - browser.viewport.height) < 3) return;
      if (resizeTimer.current) window.clearTimeout(resizeTimer.current);
      resizeTimer.current = window.setTimeout(() => void act({ type: "resize", width, height }), 140);
    };
    const observer = new ResizeObserver(syncViewport);
    observer.observe(stage);
    syncViewport();
    return () => {
      observer.disconnect();
      if (resizeTimer.current) window.clearTimeout(resizeTimer.current);
    };
  }, [act, active, browser, browserInteractive]);

  const flushText = useCallback((): Promise<void> => {
    if (textTimer.current) window.clearTimeout(textTimer.current);
    textTimer.current = undefined;
    const text = textBuffer.current;
    textBuffer.current = "";
    return text && browserInteractive ? act({ type: "type", text }) : Promise.resolve();
  }, [act, browserInteractive]);

  const queueText = useCallback((text: string) => {
    if (!browserInteractive) return;
    textBuffer.current += text;
    if (textTimer.current) window.clearTimeout(textTimer.current);
    textTimer.current = window.setTimeout(() => void flushText(), 70);
  }, [browserInteractive, flushText]);

  const navigate = useCallback(async () => {
    if (!browser || !browserInteractive || !address.trim()) return;
    const scopeGeneration = scopeGenerationRef.current;
    await flushText();
    setPending((value) => value + 1);
    setError("");
    try {
      const next = await api.navigateBrowser(browser.id, address);
      if (scopeGenerationRef.current !== scopeGeneration) return;
      updateTab(next);
      setAddress(next.url);
    } catch (nextError) {
      if (scopeGenerationRef.current === scopeGeneration) surfaceBrowserError(browser.id, nextError);
    } finally {
      setPending((value) => Math.max(0, value - 1));
    }
  }, [address, browser, browserInteractive, flushText, surfaceBrowserError, updateTab]);

  const captureCurrent = useCallback(async () => {
    if (!browser || !browserInteractive) return;
    const id = browser.id;
    const scopeGeneration = scopeGenerationRef.current;
    try {
      const next = await api.getBrowserState(id);
      if (scopeGenerationRef.current === scopeGeneration) updateTab(next);
    } catch (nextError) {
      if (scopeGenerationRef.current === scopeGeneration) surfaceBrowserError(id, nextError);
    }
  }, [browser, browserInteractive, surfaceBrowserError, updateTab]);

  const pointFor = useCallback((event: React.MouseEvent<HTMLImageElement>) => {
    if (!browser) return { x: 0, y: 0 };
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * browser.viewport.width,
      y: ((event.clientY - rect.top) / rect.height) * browser.viewport.height,
    };
  }, [browser]);

  const elementContext = useCallback((): string => {
    if (!browser?.selectedElement) return "";
    const element = browser.selectedElement;
    return [
      `Browser element from ${browser.url}`,
      `Selector: ${element.selector}`,
      `Element: ${element.tagName}${element.role ? ` (role=${element.role})` : ""}`,
      element.ariaLabel ? `Accessible label: ${element.ariaLabel}` : "",
      element.text ? `Text: ${element.text}` : "",
      `HTML: ${element.safeHtml}`,
    ].filter(Boolean).join("\n");
  }, [browser]);

  const keyboard = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!browser || !browserInteractive || event.nativeEvent.isComposing) return;
    const modifier = event.metaKey ? "Meta" : event.ctrlKey ? "Control" : event.altKey ? "Alt" : "";
    if (event.key.length === 1 && !modifier) {
      event.preventDefault();
      queueText(event.key);
      return;
    }
    const supported = new Set(["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"]);
    if (supported.has(event.key) || modifier) {
      event.preventDefault();
      const key = [modifier, event.shiftKey ? "Shift" : "", event.key].filter(Boolean).join("+");
      void flushText().then(() => act({ type: "key", key }));
    }
  }, [act, browser, browserInteractive, flushText, queueText]);

  return (
    <section className="operator-panel browser-panel" hidden={!active}>
      <div className="browser-tabs">
        {tabs.map((tab) => (
          <div key={tab.snapshot.id} className={`browser-tab${tab.snapshot.id === browser?.id ? " active" : ""}${tab.staleReason ? " stale" : ""}`}>
            <button className="browser-tab-select" onClick={() => { setActiveId(tab.snapshot.id); setAddress(tab.snapshot.url.startsWith("http") ? tab.snapshot.url : ""); }}>
              <i aria-hidden="true" />
              <span>{tab.snapshot.title || "New page"}</span>
              {tab.staleReason && <em>stale</em>}
            </button>
            <button className="browser-tab-close" onClick={() => closeTab(tab.snapshot.id)} aria-label={`Close ${tab.snapshot.title || "browser page"}`}>×</button>
          </div>
        ))}
        <button className="browser-new-tab" disabled={busy} onClick={() => void create()} title={browserTab?.staleReason ? "Start replacement browser session" : "New isolated browser session"}>＋</button>
      </div>
      <div className="browser-navigation">
        <button disabled={!browserInteractive} onClick={() => void flushText().then(() => act({ type: "back" }))} title="Back">←</button>
        <button disabled={!browserInteractive} onClick={() => void flushText().then(() => act({ type: "forward" }))} title="Forward">→</button>
        <button disabled={!browserInteractive} onClick={() => void flushText().then(() => act({ type: "reload" }))} title="Reload">↻</button>
        <form onSubmit={(event) => { event.preventDefault(); void navigate(); }}>
          <span className="address-security">{address.startsWith("https://") ? "◇" : "○"}</span>
          <input disabled={!browserInteractive} value={address} onChange={(event) => setAddress(event.target.value)} aria-label="Browser address" placeholder="Search or enter address" spellCheck={false} />
        </form>
        <button className={picker ? "active" : ""} disabled={!browserInteractive} onClick={() => setPicker((value) => !value)} title="Select an element as task context">⌖</button>
        <button disabled={!browserInteractive} onClick={() => void captureCurrent()} title="Capture current page">◉</button>
      </div>
      {browserTab && (
        <OperatorSessionStatus
          kind="browser"
          state={browserTab.staleReason ? "stale" : "live"}
          ownerKey={ownerKey}
          sessionId={browserTab.snapshot.id}
          staleReason={browserTab.staleReason}
          capturedAt={browserTab.capturedAt}
          replacementBusy={busy}
          onStartReplacement={() => void create()}
        />
      )}
      {error && <div className="tool-panel-error">{error}</div>}
      <div className="browser-status">
        <span>{browser?.title || "Browser"}</span>
        <span>{browserTab?.staleReason ? "Read-only retained capture" : picker ? "Click an element to inspect it" : "Click the page, then type normally"}</span>
        {busy && <i>{pending} queued…</i>}
      </div>
      <div
        className={`browser-viewport${picker ? " picking" : ""}${browserTab?.staleReason ? " stale" : ""}`}
        ref={stageRef}
        tabIndex={browserInteractive ? 0 : -1}
        aria-disabled={!browserInteractive}
        onKeyDown={keyboard}
        onPaste={(event) => { if (!browserInteractive) return; event.preventDefault(); queueText(event.clipboardData.getData("text")); }}
        onWheel={(event) => { if (!browserInteractive) return; event.preventDefault(); void flushText().then(() => act({ type: "scroll", deltaX: event.deltaX, deltaY: event.deltaY })); }}
      >
        {browser?.screenshot ? (
          <div className="browser-canvas">
            <img
              src={browser.screenshot}
              alt={browser.title || "Browser viewport"}
              draggable={false}
              onClick={(event) => {
                if (!browserInteractive) return;
                stageRef.current?.focus();
                const point = pointFor(event);
                void flushText().then(() => act({ type: picker ? "inspect" : "click", ...point }));
              }}
              onDoubleClick={(event) => {
                if (picker || !browserInteractive) return;
                event.preventDefault();
                void act({ type: "double-click", ...pointFor(event) });
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (!picker && browserInteractive) void act({ type: "click", ...pointFor(event), button: "right" });
              }}
            />
            {browser.selectedElement && (
              <div className="browser-element-outline" style={{
                left: `${(browser.selectedElement.bounds.x / browser.viewport.width) * 100}%`,
                top: `${(browser.selectedElement.bounds.y / browser.viewport.height) * 100}%`,
                width: `${(browser.selectedElement.bounds.width / browser.viewport.width) * 100}%`,
                height: `${(browser.selectedElement.bounds.height / browser.viewport.height) * 100}%`,
              }}><span>{browser.selectedElement.tagName}</span></div>
            )}
            {browserTab?.staleReason && (
              <BrowserStaleCapture capturedAt={browserTab.capturedAt} />
            )}
          </div>
        ) : <div className="tool-loading">Launching Chromium…</div>}
      </div>
      <div className="browser-devtools-tabs">
        <button className={devtools === "element" ? "active" : ""} onClick={() => setDevtools((value) => value === "element" ? null : "element")}>Element{browser?.selectedElement ? " · 1" : ""}</button>
        <button className={devtools === "console" ? "active" : ""} onClick={() => setDevtools((value) => value === "console" ? null : "console")}>Console · {browser?.console.length ?? 0}</button>
        <button className={devtools === "page" ? "active" : ""} onClick={() => setDevtools((value) => value === "page" ? null : "page")}>Page text</button>
        <span>{browser ? `${browser.viewport.width} × ${browser.viewport.height}` : "viewport"}</span>
      </div>
      {devtools && (
        <div className="browser-devtools">
          {devtools === "element" && (browser?.selectedElement ? (
            <div className="element-inspector">
              <header><code>{browser.selectedElement.selector}</code><button disabled={!onInsertContext || !browserInteractive} onClick={() => onInsertContext?.(elementContext())}>Add to prompt</button></header>
              <div><b>{browser.selectedElement.tagName}</b>{browser.selectedElement.role && <span>role={browser.selectedElement.role}</span>}{browser.selectedElement.ariaLabel && <span>aria-label={browser.selectedElement.ariaLabel}</span>}</div>
              {browser.selectedElement.text && <p>{browser.selectedElement.text}</p>}
              <pre>{browser.selectedElement.safeHtml}</pre>
            </div>
          ) : <div className="tool-empty"><strong>No element selected</strong><span>Enable the picker (⌖), then click an element in the page.</span></div>)}
          {devtools === "console" && <div className="browser-console">{browser?.console.length ? browser.console.map((entry, index) => <div key={`${entry.ts}-${index}`} className={`console-${entry.type}`}><time>{new Date(entry.ts).toLocaleTimeString()}</time><b>{entry.type}</b><span>{entry.text}</span></div>) : <div className="tool-empty"><strong>Console is quiet</strong></div>}</div>}
          {devtools === "page" && <pre className="browser-page-source">{browser?.text || "No page text captured."}</pre>}
        </div>
      )}
    </section>
  );
}

export function OperatorDock({
  activeTab,
  cwd,
  projectId,
  taskId,
  taskRevision,
  taskStatus,
  taskArchived,
  serverUnavailable = false,
  onTaskRevision,
  onTaskReload,
  onInsertContext,
  onAddReference,
}: OperatorDockProps) {
  const normalizedCwd = useMemo(() => cwd?.trim() || undefined, [cwd]);
  const sessionScope = useMemo(() => operatorSessionScope({ taskId, projectId, cwd: normalizedCwd }), [normalizedCwd, projectId, taskId]);
  if (activeTab && activeTab !== "browser" && !normalizedCwd) {
    return (
      <div className="operator-dock">
        <div className="tool-empty">
          <strong>No project workspace selected</strong>
          <span>Choose or add a trusted project before opening files, Git changes, or a terminal.</span>
        </div>
      </div>
    );
  }
  return (
    <div className="operator-dock" hidden={!activeTab}>
      <FilesPanel active={activeTab === "files"} cwd={normalizedCwd} projectId={projectId} onAddReference={onAddReference} />
      <GitWorkbench
        active={activeTab === "changes"}
        cwd={normalizedCwd}
        projectId={projectId}
        taskId={taskId}
        taskRevision={taskRevision}
        taskStatus={taskStatus}
        taskArchived={taskArchived}
        onTaskRevision={onTaskRevision}
        onTaskReload={onTaskReload}
        onAddReference={onAddReference}
      />
      <TerminalPanel
        active={activeTab === "terminal"}
        cwd={normalizedCwd}
        ownerKey={sessionScope.key}
        serverUnavailable={serverUnavailable}
      />
      <BrowserPanel
        active={activeTab === "browser"}
        ownerKey={sessionScope.key}
        serverUnavailable={serverUnavailable}
        onInsertContext={onInsertContext}
      />
    </div>
  );
}
