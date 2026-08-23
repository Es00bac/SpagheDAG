import { randomUUID } from 'node:crypto';
import { Api, isServerDown } from './api.js';
import { directGraph, parseModelSpec } from './direct.js';
import {
  CLI_EXIT_CODE,
  exitCodeForError,
  exitCodeForSignalReason,
  type CliExitCode,
} from './exitCodes.js';
import { resolveProjectSpec } from './projects.js';
import { streamRun, wsErrorMessage, type RunStreamHandle } from './runStream.js';
import {
  AmbiguousCommandError,
  loadLocalCommand,
  resultRunId,
  TaskCommandClient,
} from './taskCommands.js';
import { streamTaskEvents } from './taskEvents.js';
import { promptEnqueueResult } from './taskControl.js';
import {
  parseEventReference,
  resolveTaskReferences,
  type ReferenceDraft,
} from './references.js';
import {
  extensionRequests,
  selectionFromRequests,
  type ExtensionRequest,
} from './extensions.js';
import {
  formatMcpSessionConfigurationHuman,
  mcpSelectionFromCatalog,
} from './mcp.js';
import {
  composedExplicitMcpSelection,
  composedExtensionCandidates,
  formatPluginSessionConfigurationHuman,
  pluginSelectionFromCatalog,
} from './plugins.js';
import { formatHookLifecycleEventHuman } from './hooks.js';
import {
  controlReachableAgentProfileBindings,
  formatAgentProfileLifecycleEventHuman,
  preflightAgentProfilesForStart,
} from './agentProfiles.js';
import {
  TASK_EVENT_PROTOCOL,
  type AgentProfileSelection,
  type ExtensionSelection,
  type Graph,
  type McpSelection,
  type PluginCatalog,
  type PluginSelection,
  type ProjectRecord,
  type TaskReference,
  type WsEvent,
} from './types.js';

export interface HeadlessOptions {
  server: string;
  prompt?: string;
  /** Read one explicit prompt from stdin. Never inferred from a pipe. */
  promptStdin?: boolean;
  /** "provider:model" — Direct single-model mode. */
  model?: string;
  /** Advertised reasoning level for a direct model run. */
  effort?: string;
  /** Saved-graph or template id/name. */
  graph?: string;
  /** Existing durable run to attach to or continue. */
  resume?: string;
  /** Explicitly enqueue a resumed prompt instead of requiring idle admission. */
  queue?: boolean;
  /** Wait for this invocation's exact queued prompt to reach turn-end. */
  wait?: boolean;
  /** ACP graph node to continue; newest durable session is used when omitted. */
  node?: string;
  /** Trusted project id or name for a new run. */
  project?: string;
  cwd?: string;
  json?: boolean;
  /** Compatibility mode for the pre-v1 raw run-event stream. */
  jsonLegacy?: boolean;
  /** Explicit output selection. Legacy --json flags remain aliases. */
  output?: HeadlessOutputMode;
  /** Opt-in human-mode stdout prefix: `[nodeId]` at each lane switch. Off is byte-identical. */
  laneTags?: boolean;
  /** Client invocation wall deadline, in milliseconds. */
  timeoutMs?: number;
  /** Test/embedder override for bounded durable-stop cleanup after termination. */
  terminationGraceMs?: number;
  /** SIGINT/SIGTERM bridge supplied by the executable; injectable for tests. */
  signal?: AbortSignal;
  approval?: 'ask' | 'allow' | 'deny' | 'auto';
  browser?: 'off' | 'headless' | 'headed';
  /** Managed MCP selection for a new task; existing tasks remain frozen. */
  mcp?: 'enabled' | 'none';
  /** Repeatable stable UUIDs imply explicit managed MCP selection. */
  mcpServers?: string[];
  /** Future-task plugin registry selection; existing tasks remain frozen. */
  plugins?: 'enabled' | 'none';
  /** Repeatable stable UUIDs imply explicit plugin selection. */
  pluginIds?: string[];
  /** Stable caller identity for retrying an ambiguous mutating dispatch. */
  commandId?: string;
  /** Repeatable stable extension IDs or unambiguous catalog names. */
  skills?: string[];
  commands?: string[];
  /** Repeatable `<selector>=<raw-arguments>` bindings. */
  skillArgs?: string[];
  commandArgs?: string[];
  /** Per-turn policy for host-controlled model-triggered Skills. */
  implicitSkills?: 'allow' | 'deny';
  /** Repeatable project-relative or absolute paths inside the selected project. */
  files?: string[];
  folders?: string[];
  /** Repeatable local files transferred into the managed upload store. */
  uploads?: string[];
  /** Uploads that must have a recognized image MIME type. */
  images?: string[];
  /** Repeatable project paths; "." means the whole selected project diff. */
  gitDiffs?: string[];
  gitDiffMode?: 'working' | 'staged' | 'both';
  /** Bounded whole-task snapshots. */
  taskRefs?: string[];
  /** Exact durable events in <task-id>:<seq> form. */
  eventRefs?: string[];
  /** Test/embedder override; normal clients use the config directory. */
  commandStateRoot?: string;
  /** Injectable text sinks used by embedders and transport tests. */
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  /** Test/embedder stdin override. */
  stdin?: AsyncIterable<string | Uint8Array>;
}

export type HeadlessOutputMode = 'human' | 'jsonl' | 'final';
type EffectiveOutputMode = HeadlessOutputMode | 'legacy-jsonl';

const MAX_STDIN_PROMPT_BYTES = 8 * 1024 * 1024;

type InvocationTermination = 'timeout' | 'sigint' | 'sigterm';

function invocationTerminationExitCode(reason: InvocationTermination): CliExitCode {
  return reason === 'timeout'
    ? CLI_EXIT_CODE.TIMEOUT
    : exitCodeForSignalReason(reason === 'sigterm' ? 'SIGTERM' : 'SIGINT');
}

function invocationTerminationText(reason: InvocationTermination): string {
  return reason === 'timeout'
    ? 'client wall-time limit reached'
    : `${reason.toUpperCase()} received`;
}

function reportSetupTermination(
  sink: { write(text: string): unknown },
  reason: InvocationTermination,
  error?: unknown,
): void {
  const detail = error instanceof AmbiguousCommandError
    ? `; command ${error.commandId} has an uncertain outcome and was not retried or stopped. `
      + `Re-run with --command-id ${error.commandId}, or inspect "spaghedag command status ${error.commandId}"`
    : error instanceof Error && error.name.startsWith('Ambiguous')
      ? `; ${error.message.replace(/SpagheDAG server not reachable[^.]*\.?\s*/i, 'transport outcome is uncertain. ')}`
      : '; no task turn ownership was established';
  sink.write(`${invocationTerminationText(reason)}${detail}\n`);
}

class HeadlessTerminationError extends Error {
  readonly reason: InvocationTermination;
  readonly exitCode: CliExitCode;

  constructor(reason: InvocationTermination) {
    super(invocationTerminationText(reason));
    this.name = 'HeadlessTerminationError';
    this.reason = reason;
    this.exitCode = invocationTerminationExitCode(reason);
  }
}

interface InvocationLifecycle {
  readonly signal: AbortSignal;
  readonly reason: InvocationTermination | undefined;
  assertMutationAllowed(): void;
  /** A current run-end won the race; later timer/signal callbacks are ignored. */
  acceptTerminal(): void;
  onTerminate(listener: (reason: InvocationTermination) => void): () => void;
  dispose(): void;
}

function createInvocationLifecycle(opts: Pick<HeadlessOptions, 'timeoutMs' | 'signal'>): InvocationLifecycle {
  const controller = new AbortController();
  let reason: InvocationTermination | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let terminalAccepted = false;
  const terminate = (next: InvocationTermination): void => {
    if (reason || terminalAccepted) return;
    reason = next;
    controller.abort(next);
  };
  const onExternalAbort = (): void => {
    terminate(opts.signal?.reason === 'SIGTERM' ? 'sigterm' : 'sigint');
  };
  if (opts.signal) {
    opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    if (opts.signal.aborted) onExternalAbort();
  }
  if (opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
    timeout = setTimeout(() => terminate('timeout'), opts.timeoutMs);
  }
  return {
    signal: controller.signal,
    get reason() { return reason; },
    assertMutationAllowed: () => {
      if (reason) throw new HeadlessTerminationError(reason);
    },
    acceptTerminal: () => {
      if (reason || terminalAccepted) return;
      terminalAccepted = true;
      if (timeout) clearTimeout(timeout);
      timeout = undefined;
      opts.signal?.removeEventListener('abort', onExternalAbort);
    },
    onTerminate: (listener) => {
      const handler = (): void => {
        if (reason) listener(reason);
      };
      controller.signal.addEventListener('abort', handler, { once: true });
      if (reason) listener(reason);
      return () => controller.signal.removeEventListener('abort', handler);
    },
    dispose: () => {
      if (timeout) clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export function resolveHeadlessOutputMode(opts: Pick<HeadlessOptions, 'output' | 'json' | 'jsonLegacy'>): EffectiveOutputMode {
  if (opts.output !== undefined && (opts.json || opts.jsonLegacy)) {
    throw new Error('--output cannot be combined with --json or --json-legacy');
  }
  if (opts.json && opts.jsonLegacy) {
    throw new Error('--json and --json-legacy are mutually exclusive');
  }
  if (opts.output !== undefined && !['human', 'jsonl', 'final'].includes(opts.output)) {
    throw new Error('--output must be human, jsonl, or final');
  }
  if (opts.jsonLegacy) return 'legacy-jsonl';
  if (opts.json) return 'jsonl';
  return opts.output ?? 'human';
}

/** Read an explicit UTF-8 prompt, preserving content except one pipeline newline. */
export async function readPromptFromStdin(
  source: AsyncIterable<string | Uint8Array> = process.stdin,
  signal?: AbortSignal,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const iterator = source[Symbol.asyncIterator]();
  const nextChunk = async (): Promise<IteratorResult<string | Uint8Array>> => {
    if (!signal) return iterator.next();
    if (signal.aborted) throw new HeadlessTerminationError(
      signal.reason === 'timeout' ? 'timeout' : signal.reason === 'sigterm' ? 'sigterm' : 'sigint',
    );
    return new Promise((resolve, reject) => {
      const onAbort = (): void => reject(new HeadlessTerminationError(
        signal.reason === 'timeout' ? 'timeout' : signal.reason === 'sigterm' ? 'sigterm' : 'sigint',
      ));
      signal.addEventListener('abort', onAbort, { once: true });
      void iterator.next().then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };
  try {
    while (true) {
      const item = await nextChunk();
      if (item.done) break;
      const chunk = item.value;
      const encoded = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
      bytes += encoded.byteLength;
      if (bytes > MAX_STDIN_PROMPT_BYTES) {
        throw new Error(`stdin prompt exceeds ${MAX_STDIN_PROMPT_BYTES} bytes`);
      }
      chunks.push(encoded);
    }
  } catch (error) {
    void iterator.return?.();
    throw error;
  }
  let prompt: string;
  try {
    prompt = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error('stdin prompt is not valid UTF-8');
  }
  if (prompt.endsWith('\r\n')) prompt = prompt.slice(0, -2);
  else if (prompt.endsWith('\n')) prompt = prompt.slice(0, -1);
  return prompt;
}

export async function resolveHeadlessPrompt(
  opts: Pick<HeadlessOptions, 'prompt' | 'promptStdin' | 'stdin'>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (opts.prompt !== undefined && opts.promptStdin) {
    throw new Error('-p/--prompt and --prompt-stdin are mutually exclusive');
  }
  const prompt = opts.promptStdin ? await readPromptFromStdin(opts.stdin, signal) : opts.prompt;
  if (prompt !== undefined && !prompt.trim()) throw new Error('prompt cannot be empty');
  return prompt;
}

export function referenceDraftsFromHeadlessOptions(opts: HeadlessOptions): ReferenceDraft[] {
  const drafts: ReferenceDraft[] = [];
  for (const path of opts.files ?? []) drafts.push({ kind: 'file', path });
  for (const path of opts.folders ?? []) drafts.push({ kind: 'folder', path });
  for (const path of opts.uploads ?? []) drafts.push({ kind: 'upload', path, imageOnly: false });
  for (const path of opts.images ?? []) drafts.push({ kind: 'upload', path, imageOnly: true });
  for (const path of opts.gitDiffs ?? []) {
    drafts.push({ kind: 'git_diff', mode: opts.gitDiffMode ?? 'both', path });
  }
  for (const taskId of opts.taskRefs ?? []) {
    const normalized = taskId.trim();
    if (!normalized) throw new Error('--task-ref cannot be empty');
    if (Array.from(normalized).length > 300) throw new Error('--task-ref exceeds 300 characters');
    drafts.push({ kind: 'task', taskId: normalized });
  }
  for (const spec of opts.eventRefs ?? []) {
    drafts.push({ kind: 'event', ...parseEventReference(spec) });
  }
  return drafts;
}

function projectForTask(
  projects: ProjectRecord[],
  task: { projectId?: unknown },
): ProjectRecord | undefined {
  if (typeof task.projectId !== 'string' || !task.projectId) return undefined;
  const project = projects.find((item) => item.id === task.projectId);
  if (!project) throw new Error(`task project ${task.projectId} is unavailable`);
  return project;
}

function durableRetryReferences(
  commandId: string | undefined,
  stateRoot: string | undefined,
  intentType: 'task.start' | 'turn.continue' | 'prompt.enqueue',
): TaskReference[] | undefined {
  if (!commandId) return undefined;
  const local = loadLocalCommand(commandId, stateRoot);
  if (!local || local.envelope.intent.type !== intentType) return undefined;
  return local.envelope.intent.references;
}

function durableRetryExtensions(
  commandId: string | undefined,
  stateRoot: string | undefined,
  intentType: 'task.start' | 'turn.continue' | 'prompt.enqueue',
): ExtensionSelection | undefined {
  if (!commandId) return undefined;
  const local = loadLocalCommand(commandId, stateRoot);
  if (!local || local.envelope.intent.type !== intentType) return undefined;
  return local.envelope.intent.extensions;
}

function durableRetryMcpSelection(
  commandId: string | undefined,
  stateRoot: string | undefined,
): McpSelection | undefined {
  if (!commandId) return undefined;
  const local = loadLocalCommand(commandId, stateRoot);
  if (!local || local.envelope.intent.type !== 'task.start') return undefined;
  return local.envelope.intent.mcp;
}

function durableRetryPluginSelection(
  commandId: string | undefined,
  stateRoot: string | undefined,
): PluginSelection | undefined {
  if (!commandId) return undefined;
  const local = loadLocalCommand(commandId, stateRoot);
  if (!local || local.envelope.intent.type !== 'task.start') return undefined;
  return local.envelope.intent.plugins;
}

function durableRetryAgentProfileSelection(
  commandId: string | undefined,
  stateRoot: string | undefined,
): AgentProfileSelection | undefined {
  if (!commandId) return undefined;
  const local = loadLocalCommand(commandId, stateRoot);
  if (!local || local.envelope.intent.type !== 'task.start') return undefined;
  return local.envelope.intent.agentProfiles;
}

function priorEventCursor(events: unknown[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const raw = events[index];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const candidate = raw as { protocol?: unknown; seq?: unknown };
    if (
      candidate.protocol === TASK_EVENT_PROTOCOL &&
      Number.isSafeInteger(candidate.seq) &&
      (candidate.seq as number) >= 0
    ) {
      return candidate.seq as number;
    }
  }
  return 0;
}

function unwrapTaskEvent(type: string, payload: unknown): WsEvent {
  const fields =
    typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? payload
      : {};
  // The envelope discriminator is authoritative. Migration servers may retain
  // the legacy payload's own `type` field; newer writers may omit it.
  return { ...fields, type } as WsEvent;
}

function usageSummary(u: Record<string, unknown> | undefined): string {
  if (!u) return '';
  const input = typeof u.inputTokens === 'number' ? u.inputTokens : undefined;
  const output = typeof u.outputTokens === 'number' ? u.outputTokens : undefined;
  if (input === undefined && output === undefined) return JSON.stringify(u);
  return `input=${input ?? '?'} output=${output ?? '?'}`;
}

async function resolveGraph(
  api: Api,
  spec: string,
): Promise<{ graphId?: string; graph?: Graph }> {
  // Try saved graphs and builtin templates by id or (case-insensitive) name.
  let graphs: Graph[] = [];
  let templates: Graph[] = [];
  try {
    [graphs, templates] = await Promise.all([api.graphs(), api.templates()]);
  } catch (err) {
    if (isServerDown(err)) throw err;
    throw new Error(
      `cannot safely resolve graph ${spec} for Agent Profile preflight: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const needle = spec.toLowerCase();
  const match = [...graphs, ...templates].find(
    (g) => g.id === spec || g.name.toLowerCase() === needle,
  );
  if (!match) throw new Error(`graph ${spec} is not visible; exact client preflight requires a resolved graph`);
  return { graph: match };
}

async function validateDirectEffort(
  api: Api,
  providerId: string,
  modelId: string,
  effort: string | undefined,
): Promise<string | undefined> {
  if (effort === undefined) return undefined;
  const normalized = effort.trim();
  if (!normalized) throw new Error('--effort cannot be empty');
  const provider = (await api.providers()).find((candidate) => candidate.id === providerId);
  if (!provider) throw new Error(`--effort cannot be validated: provider ${providerId} is not advertised`);
  const profile = provider.modelProfiles?.find((candidate) => candidate.id === modelId);
  const levels = profile?.reasoningLevels ?? provider.reasoningLevels ?? [];
  if (!levels.includes(normalized)) {
    const modelLabel = profile ? `${providerId}:${modelId}` : providerId;
    throw new Error(
      `unsupported --effort ${JSON.stringify(normalized)} for ${modelLabel}; `
      + `advertised levels: ${levels.length ? levels.join(', ') : '(none)'}`,
    );
  }
  return normalized;
}

function applyAcpOptions(
  graph: Graph,
  approval: 'ask' | 'allow' | 'deny' | 'auto',
  browser: 'off' | 'headless' | 'headed',
): Graph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (!['classify', 'model', 'review'].includes(node.type)) return node;
      if (node.config.provider === 'kimi-api') return node;
      return {
        ...node,
        config: {
          ...node.config,
          runtime: 'acp',
          permissionPolicy: approval,
          browserMode: browser,
        },
      };
    }),
  };
}

/**
 * The single actionable line for the approval dead-end: how to resolve, and the
 * exact attach command afterwards. stderr only — the stdout contract is untouched.
 */
function approvalResumeGuidance(runId: string, requestId?: string): string {
  const approve = requestId
    ? `/approve ${requestId} <option-id>`
    : '/approve <request-id> <option-id>';
  return `approve in the web UI or TUI (${approve}), then attach with: spaghedag --resume ${runId}\n`;
}

async function runHeadlessWithLifecycle(
  opts: HeadlessOptions,
  lifecycle: InvocationLifecycle,
): Promise<number> {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  let outputMode: EffectiveOutputMode;
  let prompt: string | undefined;
  let referenceDrafts: ReferenceDraft[];
  let requestedExtensions: ExtensionRequest[];
  try {
    outputMode = resolveHeadlessOutputMode(opts);
    prompt = await resolveHeadlessPrompt(opts, lifecycle.signal);
    referenceDrafts = referenceDraftsFromHeadlessOptions(opts);
    requestedExtensions = extensionRequests(
      opts.skills,
      opts.commands,
      opts.skillArgs,
      opts.commandArgs,
    );
    if (opts.implicitSkills !== undefined && !['allow', 'deny'].includes(opts.implicitSkills)) {
      throw new Error('--implicit-skills must be allow or deny');
    }
    if (opts.mcp !== undefined && !['enabled', 'none'].includes(opts.mcp)) {
      throw new Error('--mcp must be enabled or none');
    }
    if (opts.mcp !== undefined && (opts.mcpServers?.length ?? 0) > 0) {
      throw new Error('--mcp and --mcp-server are mutually exclusive');
    }
    if (opts.plugins !== undefined && !['enabled', 'none'].includes(opts.plugins)) {
      throw new Error('--plugins must be enabled or none');
    }
    if (opts.plugins !== undefined && (opts.pluginIds?.length ?? 0) > 0) {
      throw new Error('--plugins and --plugin are mutually exclusive');
    }
    if (opts.wait && !opts.queue) throw new Error('--wait requires --queue');
    if (opts.queue && !opts.resume) throw new Error('--queue requires --resume <run-id>');
    if (opts.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
      throw new Error('--timeout must be a positive number of seconds');
    }
  } catch (error) {
    if (lifecycle.reason) {
      reportSetupTermination(stderr, lifecycle.reason, error);
      return invocationTerminationExitCode(lifecycle.reason);
    }
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof HeadlessTerminationError ? error.exitCode : CLI_EXIT_CODE.INVALID_INPUT;
  }

  const human = outputMode === 'human';
  // Read-only setup, uploads, and command dispatch obey the hard invocation
  // wall. An aborted command POST remains in the durable outbox as uncertain.
  const api = new Api(opts.server, lifecycle.signal);
  const controlApi = new Api(opts.server);
  let commandClient: TaskCommandClient | undefined;
  const commands = (): TaskCommandClient => {
    commandClient ??= new TaskCommandClient(api, {
      ...(opts.commandStateRoot ? { stateRoot: opts.commandStateRoot } : {}),
      beforeDispatch: lifecycle.assertMutationAllowed,
    });
    return commandClient;
  };
  let effectiveCommandId = opts.commandId;
  const hasExtensionControl = requestedExtensions.length > 0 || opts.implicitSkills !== undefined;
  const hasPluginControl = opts.plugins !== undefined || (opts.pluginIds?.length ?? 0) > 0;
  if ((referenceDrafts.length > 0 || hasExtensionControl || hasPluginControl) && !effectiveCommandId) {
    effectiveCommandId = randomUUID();
  }

  let runId = '';
  let skipEvents = 0;
  let ownsTurn = false;
  let targetQueueItemId: string | undefined;
  let targetTurnId: string | undefined;
  let queuedWaitIsObservation = false;
  let followTaskStream = true;
  let ownedRevision: number | undefined;
  let attachInitialStatus: string | undefined;
  let attachInitialCursor = 0;
  try {
    if (opts.resume) {
      if (
        opts.model || opts.effort || opts.graph || opts.project || opts.cwd || opts.approval
        || opts.browser || opts.mcp || (opts.mcpServers?.length ?? 0) > 0
        || opts.plugins || (opts.pluginIds?.length ?? 0) > 0
      ) {
        stderr.write('--resume cannot be combined with --model, --effort, --graph, --project, --cwd, --approval, --browser, --mcp, --mcp-server, --plugins, or --plugin; resumed tasks retain frozen MCP/plugin snapshots\n');
        return CLI_EXIT_CODE.INVALID_INPUT;
      }
      runId = opts.resume;
      const [existing, control] = await Promise.all([api.run(runId), api.taskControl(runId)]);
      const priorEvents = Array.isArray(existing.events)
        ? existing.events
        : Array.isArray(existing.transcript)
          ? existing.transcript
          : [];
      attachInitialStatus = typeof existing.status === 'string' ? existing.status : undefined;
      attachInitialCursor = priorEventCursor(priorEvents);

      if (prompt !== undefined) {
        if (outputMode === 'legacy-jsonl') {
          stderr.write('--json-legacy cannot preserve queueItemId/turnId ownership; use --output jsonl\n');
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        if (!opts.queue && (
          control.activeTurn !== undefined
          || control.queue.queued > 0
          || control.queue.admission !== 'eligible'
        )) {
          stderr.write(
            `task ${runId} is not idle/eligible; use --resume ${runId} -p <prompt> --queue`
              + ' to durably enqueue it\n',
          );
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        skipEvents = priorEventCursor(priorEvents);
        let nodeId = opts.node;
        if (!nodeId && opts.queue && control.activeTurn?.nodeId) nodeId = control.activeTurn.nodeId;
        if (!nodeId) {
          const sessions = await api.acpSessions(runId);
          const session =
            sessions.find((item) => item.status === 'idle') ??
            sessions.find((item) => item.status === 'closed') ??
            (opts.queue ? sessions.find((item) => item.status === 'running') : undefined) ??
            sessions.find((item) => item.status !== 'error');
          if (!session) {
            stderr.write(
              `run ${runId} has no durable ACP session to continue; pass --node after an ACP node has run\n`,
            );
            return CLI_EXIT_CODE.INVALID_INPUT;
          }
          nodeId = session.nodeId;
        }
        if (human) stderr.write(`${opts.queue ? 'queueing' : 'continuing'} run ${runId} · node ${nodeId}\n`);
        let references = durableRetryReferences(
          effectiveCommandId,
          opts.commandStateRoot,
          'prompt.enqueue',
        );
        let extensions = durableRetryExtensions(
          effectiveCommandId,
          opts.commandStateRoot,
          'prompt.enqueue',
        );
        if (referenceDrafts.length > 0) {
          effectiveCommandId ??= randomUUID();
          const taskProject = projectForTask(await api.projects(true), existing);
          try {
            references = (await resolveTaskReferences(api, referenceDrafts, {
              commandId: effectiveCommandId,
              ...(taskProject ? { project: taskProject } : {}),
              ...(!taskProject && typeof existing.cwd === 'string' && existing.cwd
                ? { workspace: { root: existing.cwd, label: `task ${runId}` } }
                : {}),
              ...(taskProject
                ? { localBase: taskProject.root }
                : typeof existing.cwd === 'string' && existing.cwd
                  ? { localBase: existing.cwd }
                  : {}),
            })).references;
          } catch (error) {
            const code = exitCodeForError(error);
            if (lifecycle.reason) {
              reportSetupTermination(stderr, lifecycle.reason, error);
              return invocationTerminationExitCode(lifecycle.reason);
            }
            stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
            return code === CLI_EXIT_CODE.RUN_FAILURE ? CLI_EXIT_CODE.INVALID_INPUT : code;
          }
        }
        if (!extensions && hasExtensionControl) {
          const catalog = await api.taskExtensions(runId);
          if (catalog.taskId !== runId) {
            throw new Error('server returned an extension catalog for a different task');
          }
          extensions = selectionFromRequests(
            catalog,
            requestedExtensions,
            opts.implicitSkills ?? 'allow',
          );
        }
        const enqueued = await commands().forTask(
          runId,
          {
            type: 'prompt.enqueue',
            nodeId,
            prompt,
            ...(references?.length ? { references } : {}),
            ...(extensions ? { extensions } : {}),
          },
          effectiveCommandId,
          control.taskRevision,
        );
        const queueResult = promptEnqueueResult(enqueued.result);
        targetQueueItemId = queueResult.queueItemId;
        ownedRevision = enqueued.result.revisionAfter;
        if (outputMode === 'jsonl' && opts.queue && !opts.wait) {
          stdout.write(`${JSON.stringify(enqueued.result)}\n`);
        } else {
          stderr.write(
            `queued ${queueResult.queueItemId} · position ${queueResult.position}`
              + ` · command ${enqueued.envelope.commandId}${opts.queue && !opts.wait ? '' : ' · waiting for exact turn-end'}\n`,
          );
        }
        if (opts.queue && !opts.wait) return CLI_EXIT_CODE.SUCCESS;
        ownsTurn = !opts.queue;
        queuedWaitIsObservation = opts.queue === true;
      } else if (opts.node) {
        stderr.write('--node only has an effect with an explicit prompt and --resume\n');
        return CLI_EXIT_CODE.INVALID_INPUT;
      } else if (opts.queue || opts.wait) {
        stderr.write('--queue and --wait require an explicit prompt with --resume\n');
        return CLI_EXIT_CODE.INVALID_INPUT;
      } else {
        if (referenceDrafts.length > 0) {
          stderr.write('references require a new task prompt or an explicit prompted --resume continuation\n');
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        if (hasExtensionControl) {
          stderr.write('Skill/command controls require a new task prompt or an explicit prompted --resume continuation\n');
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        if (opts.commandId) {
          stderr.write('--command-id only applies when starting or continuing a task\n');
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        if (human) {
          stderr.write(`attaching to run ${runId} · ${String(existing.status ?? 'unknown')} · stdin not consumed\n`);
        }
        if (control.activeTurn) {
          targetTurnId = control.activeTurn.turnId;
          queuedWaitIsObservation = true;
          skipEvents = priorEventCursor(priorEvents);
          if (human) stderr.write(`waiting for exact active turn ${targetTurnId}\n`);
        } else {
          followTaskStream = false;
          skipEvents = 0;
        }
      }
    } else {
      if (prompt === undefined) {
        stderr.write('headless mode needs -p/--prompt, --prompt-stdin, or --resume <run-id>\n');
        return CLI_EXIT_CODE.INVALID_INPUT;
      }
      const approval = opts.approval ?? 'allow';
      const browser = opts.browser ?? 'off';
      if (opts.project && opts.cwd) {
        stderr.write('--project and --cwd are mutually exclusive workspace selectors\n');
        return CLI_EXIT_CODE.INVALID_INPUT;
      }
      if (!opts.project && !opts.cwd) {
        stderr.write(
          'new headless tasks require a trusted --project or explicit --cwd; the launch directory is never guessed\n',
        );
        return CLI_EXIT_CODE.INVALID_INPUT;
      }
      let projectId: string | undefined;
      let selectedProject: ProjectRecord | undefined;
      if (opts.project) {
        try {
          selectedProject = resolveProjectSpec(await api.projects(), opts.project);
        } catch (error) {
          const code = exitCodeForError(error);
          if (lifecycle.reason) {
            reportSetupTermination(stderr, lifecycle.reason, error);
            return invocationTerminationExitCode(lifecycle.reason);
          }
          stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
          return code === CLI_EXIT_CODE.RUN_FAILURE ? CLI_EXIT_CODE.INVALID_INPUT : code;
        }
        projectId = selectedProject.id;
      }
      let payload: {
        graphId?: string;
        graph?: Graph;
        prompt: string;
        cwd?: string;
        projectId?: string;
        references?: TaskReference[];
        extensions?: ExtensionSelection;
        mcp?: McpSelection;
        plugins?: PluginSelection;
        agentProfiles?: AgentProfileSelection;
      };
      if (opts.model) {
        const spec = parseModelSpec(opts.model);
        if (!spec) {
          stderr.write(`invalid --model "${opts.model}" — expected provider:model\n`);
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        const effort = await validateDirectEffort(api, spec.provider, spec.model, opts.effort);
        payload = {
          graph: directGraph(spec.provider, spec.model, effort, approval, browser),
          prompt,
        };
      } else if (opts.graph) {
        if (opts.effort) {
          stderr.write('--effort requires a direct --model provider:model run\n');
          return CLI_EXIT_CODE.INVALID_INPUT;
        }
        const resolved = await resolveGraph(api, opts.graph);
        payload = {
          ...resolved,
          ...(resolved.graph ? { graph: applyAcpOptions(resolved.graph, approval, browser) } : {}),
          prompt,
        };
      } else {
        stderr.write(opts.effort
          ? '--effort requires --model provider:model\n'
          : 'headless mode needs --model provider:model or --graph <id>\n');
        return CLI_EXIT_CODE.INVALID_INPUT;
      }
      if (projectId) payload.projectId = projectId;
      else payload.cwd = opts.cwd;

      let references = durableRetryReferences(
        effectiveCommandId,
        opts.commandStateRoot,
        'task.start',
      );
      if (referenceDrafts.length > 0) {
        effectiveCommandId ??= randomUUID();
        try {
          references = (await resolveTaskReferences(api, referenceDrafts, {
            commandId: effectiveCommandId,
            ...(selectedProject ? { project: selectedProject } : {}),
            ...(!selectedProject && opts.cwd
              ? { workspace: { root: opts.cwd, label: 'explicit cwd' } }
              : {}),
            ...(selectedProject
              ? { localBase: selectedProject.root }
              : opts.cwd
                ? { localBase: opts.cwd }
                : {}),
          })).references;
        } catch (error) {
          const code = exitCodeForError(error);
          if (lifecycle.reason) {
            reportSetupTermination(stderr, lifecycle.reason, error);
            return invocationTerminationExitCode(lifecycle.reason);
          }
          stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
          return code === CLI_EXIT_CODE.RUN_FAILURE ? CLI_EXIT_CODE.INVALID_INPUT : code;
        }
      }
      if (references?.length) payload = { ...payload, references };

      const durablePlugins = durableRetryPluginSelection(effectiveCommandId, opts.commandStateRoot);
      const requestedPluginMode: PluginSelection['mode'] = (opts.pluginIds?.length ?? 0) > 0
        ? 'explicit'
        : opts.plugins ?? 'none';
      let pluginSelection: PluginSelection | undefined;
      let livePluginCatalog: PluginCatalog | undefined;
      if (durablePlugins) {
        const durableIds = durablePlugins.mode === 'explicit' ? durablePlugins.pluginIds : [];
        const requestedIds = (opts.pluginIds ?? []).map((id) => id.toLowerCase());
        if (hasPluginControl && (
          durablePlugins.mode !== requestedPluginMode
          || (requestedPluginMode === 'explicit' && JSON.stringify(durableIds) !== JSON.stringify(requestedIds))
        )) {
          throw new Error(
            `--command-id ${effectiveCommandId} is already bound to plugin mode ${durablePlugins.mode}`
              + `${durableIds.length ? ` with ${durableIds.join(', ')}` : ''}`,
          );
        }
        pluginSelection = durablePlugins;
      } else if (hasPluginControl) {
        if (requestedPluginMode === 'none') pluginSelection = { mode: 'none' };
        else {
          livePluginCatalog = await api.pluginCatalog(projectId);
          pluginSelection = pluginSelectionFromCatalog(
            livePluginCatalog,
            requestedPluginMode,
            opts.pluginIds ?? [],
          );
        }
      }
      if (pluginSelection) payload = { ...payload, plugins: pluginSelection };

      const graphForProfilePreflight = payload.graph;
      if (graphForProfilePreflight) {
        const reachableProfileBindings = controlReachableAgentProfileBindings(graphForProfilePreflight);
        const durableAgentProfiles = durableRetryAgentProfileSelection(
          effectiveCommandId,
          opts.commandStateRoot,
        );
        if (reachableProfileBindings.length > 0) {
          if (durableAgentProfiles) {
            payload = { ...payload, agentProfiles: durableAgentProfiles };
          } else {
            const profileCatalog = await api.agentProfileCatalog(projectId);
            const resolvedProfiles = await preflightAgentProfilesForStart(
              graphForProfilePreflight,
              profileCatalog,
              (profileId, revisionId) => api.agentProfileRevision(profileId, revisionId, projectId),
            );
            if (!resolvedProfiles) throw new Error('Agent Profile preflight unexpectedly produced no selection');
            const selectedPluginIds = new Set(
              pluginSelection?.mode === 'explicit'
                ? pluginSelection.pluginIds
                : pluginSelection?.mode === 'enabled'
                  ? livePluginCatalog?.enabledPluginIds ?? []
                  : [],
            );
            for (const { nodeId, reference } of resolvedProfiles.bindings) {
              const entry = profileCatalog.entries.find((candidate) => candidate.profileId === reference.profileId);
              if (entry?.revision.source.type === 'plugin'
                && !selectedPluginIds.has(entry.revision.source.pluginId)) {
                throw new Error(
                  `Agent Profile ${reference.profileId} on node ${nodeId} is plugin-owned; `
                  + `select its exact plugin with --plugin ${entry.revision.source.pluginId} (or --plugins enabled)`,
                );
              }
            }
            payload = {
              ...payload,
              agentProfiles: { expectedCatalogDigest: resolvedProfiles.expectedCatalogDigest },
            };
          }
        } else if (durableAgentProfiles) {
          throw new Error(`--command-id ${effectiveCommandId} is bound to Agent Profiles but the current graph has no control-reachable profile mounts`);
        }
      }

      let extensions = durableRetryExtensions(
        effectiveCommandId,
        opts.commandStateRoot,
        'task.start',
      );
      if (!extensions && hasExtensionControl) {
        const baseCatalog = await api.extensions(projectId ? { projectId } : { cwd: opts.cwd! });
        if (pluginSelection && pluginSelection.mode !== 'none' && !livePluginCatalog) {
          livePluginCatalog = await api.pluginCatalog(projectId);
        }
        const catalog = livePluginCatalog
          ? composedExtensionCandidates(baseCatalog, livePluginCatalog, pluginSelection)
          : baseCatalog;
        extensions = selectionFromRequests(
          catalog,
          requestedExtensions,
          opts.implicitSkills ?? 'allow',
        );
      }
      if (extensions) payload = { ...payload, extensions };

      const durableMcp = durableRetryMcpSelection(effectiveCommandId, opts.commandStateRoot);
      const hasMcpControl = opts.mcp !== undefined || (opts.mcpServers?.length ?? 0) > 0;
      const requestedMcpMode: McpSelection['mode'] = (opts.mcpServers?.length ?? 0) > 0
        ? 'explicit'
        : opts.mcp ?? 'enabled';
      if (durableMcp) {
        const durableIds = durableMcp.serverIds ?? [];
        const requestedIds = (opts.mcpServers ?? []).map((id) => id.toLowerCase());
        if (hasMcpControl && (
          durableMcp.mode !== requestedMcpMode
          || (requestedMcpMode === 'explicit'
            && JSON.stringify(durableIds) !== JSON.stringify(requestedIds))
        )) {
          throw new Error(
            `--command-id ${effectiveCommandId} is already bound to MCP mode ${durableMcp.mode}`
              + `${durableIds.length ? ` with ${durableIds.join(', ')}` : ''}`,
          );
        }
        payload = { ...payload, mcp: durableMcp };
      } else if (hasMcpControl) {
        if (requestedMcpMode === 'none') payload = { ...payload, mcp: { mode: 'none' } };
        else {
          const baseMcp = await api.mcpCatalog(projectId);
          if (requestedMcpMode === 'explicit' && pluginSelection && pluginSelection.mode !== 'none') {
            livePluginCatalog ??= await api.pluginCatalog(projectId);
            payload = {
              ...payload,
              mcp: composedExplicitMcpSelection(
                baseMcp,
                livePluginCatalog,
                pluginSelection,
                opts.mcpServers ?? [],
              ),
            };
          } else {
            payload = {
              ...payload,
              mcp: mcpSelectionFromCatalog(baseMcp, requestedMcpMode, opts.mcpServers ?? []),
            };
          }
        }
      }

      const started = await commands().start({ type: 'task.start', ...payload }, effectiveCommandId);
      runId = resultRunId(started);
      ownsTurn = true;
      ownedRevision = started.result.revisionAfter;
      if (human) stderr.write(`run ${runId}\n`);
    }
  } catch (error) {
    if (lifecycle.reason) {
      reportSetupTermination(stderr, lifecycle.reason, error);
      return invocationTerminationExitCode(lifecycle.reason);
    }
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof HeadlessTerminationError) return error.exitCode;
    return exitCodeForError(error);
  }

  let terminalExit: CliExitCode = CLI_EXIT_CODE.RUN_FAILURE;
  let sawRunEnd = false;
  let sawTargetTerminal = false;
  let lastNodeStatus: 'ok' | 'limit' | 'error' | undefined;
  let lastNodeError = '';
  let lastFinalOutput: string | undefined;
  let streamedText = 0;
  let lastLaneTagNode: string | undefined;
  let printedWsError = false;
  let streamFailed = false;
  let handle: RunStreamHandle | undefined;
  let termination: InvocationTermination | undefined;
  let stopAttempted = false;
  let stopPromise: Promise<void> | undefined;
  let stopCommandClient: TaskCommandClient | undefined;
  let approvalRequired = false;
  let approvalCheck: Promise<void> | undefined;
  let approvalRecheckNeeded = false;
  const pendingRequestIds = new Set<string>();

  const currentEvent = (seq: number | undefined): boolean => {
    if (ownsTurn) return true;
    // A run that was already terminal at initial GET is a snapshot replay.
    // Its historical run-end is never live completion: later Git/checkpoint
    // events must remain visible until the server closes the full snapshot.
    return attachInitialStatus === 'running'
      && seq !== undefined
      && seq > attachInitialCursor;
  };

  const targetTerminalAccepted = (): boolean => (
    targetQueueItemId !== undefined || targetTurnId !== undefined ? sawTargetTerminal : sawRunEnd
  );

  const stopOwnedTurn = (): void => {
    if (!ownsTurn || queuedWaitIsObservation || stopAttempted || !runId || targetTerminalAccepted()) return;
    stopAttempted = true;
    const stopCommandId = randomUUID();
    const stopController = new AbortController();
    const graceMs = Math.max(25, opts.terminationGraceMs ?? 1_500);
    const graceTimer = setTimeout(
      () => stopController.abort('termination-cleanup-timeout'),
      graceMs,
    );
    stopCommandClient ??= new TaskCommandClient(new Api(opts.server, stopController.signal), {
      ...(opts.commandStateRoot ? { stateRoot: opts.commandStateRoot } : {}),
    });
    const cleanupIntent = targetQueueItemId
      ? targetTurnId
        ? { type: 'turn.interrupt' as const, turnId: targetTurnId }
        : { type: 'prompt.cancel' as const, queueItemId: targetQueueItemId }
      : { type: 'task.stop' as const };
    stderr.write(
      `bounded durable ${cleanupIntent.type} cleanup for task ${runId} · command ${stopCommandId} · grace ${graceMs}ms\n`,
    );
    stopPromise = stopCommandClient.forTask(
      runId,
      cleanupIntent,
      stopCommandId,
      ownedRevision,
    ).then(
      (command) => {
        stderr.write(`durable ${cleanupIntent.type} requested for task ${runId} · command ${command.envelope.commandId}\n`);
      },
      (error: unknown) => {
        stderr.write(`durable stop attempt for task ${runId} failed: ${error instanceof Error ? error.message : String(error)}\n`);
      },
    ).finally(() => clearTimeout(graceTimer));
  };

  const requestTermination = (reason: InvocationTermination): void => {
    // A verified current run-end is an accepted terminal outcome. It wins over
    // a later wall timer or signal while the peer's socket close is lagging.
    if (targetTerminalAccepted() || termination) return;
    termination = reason;
    handle?.close();
    if (ownsTurn && !queuedWaitIsObservation) {
      stderr.write(`${reason === 'timeout' ? 'client wall-time limit reached' : reason.toUpperCase()}; stopping this invocation's task turn\n`);
      stopOwnedTurn();
    } else {
      stderr.write(`${reason === 'timeout' ? 'observation wall-time limit reached' : reason.toUpperCase()}; observed task/queue item left unchanged\n`);
    }
  };

  const confirmPendingApproval = (): void => {
    if (termination || sawRunEnd || approvalRequired) return;
    if (approvalCheck) {
      approvalRecheckNeeded = true;
      return;
    }
    approvalCheck = api.pendingApprovals(runId).then(
      (pending) => {
        const request = pending.find((item) => pendingRequestIds.has(item.requestId));
        if (!request || termination || sawRunEnd) return;
        approvalRequired = true;
        stderr.write(`task ${runId} requires operator approval; task remains pending\n`);
        stderr.write(approvalResumeGuidance(runId, request.requestId));
        handle?.close();
      },
      (error: unknown) => {
        streamFailed = true;
        if (!printedWsError) {
          printedWsError = true;
          stderr.write(`could not reconcile pending approval state: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        handle?.close();
      },
    ).finally(() => {
      approvalCheck = undefined;
      if (approvalRecheckNeeded) {
        approvalRecheckNeeded = false;
        confirmPendingApproval();
      }
    });
  };

  const consumeEvent = (ev: WsEvent, seq?: number, envelopeTurnId?: string): void => {
    const belongsToTarget = targetQueueItemId === undefined && targetTurnId === undefined
      || (targetTurnId !== undefined && envelopeTurnId === targetTurnId);
    switch (ev.type) {
      case 'prompt-queue':
        if (
          targetQueueItemId !== undefined
          && ev.queueItemId === targetQueueItemId
          && ev.action === 'cancelled'
        ) {
          if (targetTurnId !== undefined) {
            streamFailed = true;
            stderr.write(`queue item ${targetQueueItemId} was cancelled after admission as turn ${targetTurnId}\n`);
            handle?.close();
            break;
          }
          sawTargetTerminal = true;
          lifecycle.acceptTerminal();
          terminalExit = CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE;
          if (human) stderr.write(`\n[prompt-queue cancelled · ${targetQueueItemId}]\n`);
          handle?.close();
          break;
        }
        if (
          targetQueueItemId !== undefined
          && ev.queueItemId === targetQueueItemId
          && ev.action === 'admitted'
          && ev.turnId
        ) {
          targetTurnId = ev.turnId;
          if (human) stderr.write(`queue item ${ev.queueItemId} admitted as turn ${ev.turnId}\n`);
        }
        break;
      case 'turn-state':
        if (targetQueueItemId !== undefined && ev.queueItemId === targetQueueItemId) {
          if (targetTurnId && targetTurnId !== ev.turnId) {
            streamFailed = true;
            stderr.write(`queue item ${targetQueueItemId} changed turnId from ${targetTurnId} to ${ev.turnId}\n`);
            handle?.close();
            break;
          }
          targetTurnId = ev.turnId;
        }
        break;
      case 'turn-end': {
        if (targetQueueItemId !== undefined || targetTurnId !== undefined) {
          if (targetTurnId !== undefined) {
            if (ev.turnId !== targetTurnId) {
              if (targetQueueItemId !== undefined && ev.queueItemId === targetQueueItemId) {
                streamFailed = true;
                stderr.write(`turn-end for queue item ${targetQueueItemId} used unexpected turnId ${ev.turnId}\n`);
                handle?.close();
              }
              break;
            }
            if (
              targetQueueItemId !== undefined
              && ev.queueItemId !== undefined
              && ev.queueItemId !== targetQueueItemId
            ) {
              streamFailed = true;
              stderr.write(`turn ${targetTurnId} ended with unexpected queueItemId ${ev.queueItemId}\n`);
              handle?.close();
              break;
            }
          } else if (targetQueueItemId !== undefined && ev.queueItemId !== targetQueueItemId) {
            break;
          }
          if (
            targetQueueItemId !== undefined
            && targetTurnId !== undefined
            && ev.queueItemId === targetQueueItemId
            && ev.turnId === targetTurnId
            && ev.status === 'interrupted'
            && ev.reason === 'crash_before_dispatch_requeued'
          ) {
            const abandonedTurnId = targetTurnId;
            targetTurnId = undefined;
            if (human) {
              stderr.write(
                `queue item ${targetQueueItemId} was safely requeued after a pre-dispatch crash`
                  + ` · abandoned turn ${abandonedTurnId} · waiting for next admission\n`,
              );
            }
            break;
          }
          targetTurnId = ev.turnId;
          sawTargetTerminal = true;
          lifecycle.acceptTerminal();
          lastFinalOutput = ev.finalOutput;
          terminalExit = ev.status === 'succeeded'
            ? CLI_EXIT_CODE.SUCCESS
            : ev.status === 'interrupted'
              ? CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE
              : /timeout/i.test(ev.reason ?? '')
                ? CLI_EXIT_CODE.TIMEOUT
                : CLI_EXIT_CODE.RUN_FAILURE;
          if (human) {
            stderr.write(`\n[turn-end ${ev.status} · ${ev.turnId}] ${usageSummary(ev.totalUsage)}${ev.reason ? ` · ${ev.reason}` : ''}\n`);
            if (terminalExit !== CLI_EXIT_CODE.SUCCESS && streamedText === 0 && ev.finalOutput) {
              stdout.write(`${ev.finalOutput}${ev.finalOutput.endsWith('\n') ? '' : '\n'}`);
            }
          }
          handle?.close();
        }
        break;
      }
      case 'mcp-session-configuration':
        if (!belongsToTarget) break;
        if (human) {
          stderr.write('\n');
          for (const line of formatMcpSessionConfigurationHuman(ev)) stderr.write(`[mcp] ${line}\n`);
        }
        break;
      case 'plugin-session-configuration':
        if (!belongsToTarget) break;
        if (human) {
          stderr.write('\n');
          for (const line of formatPluginSessionConfigurationHuman(ev)) stderr.write(`[plugin] ${line}\n`);
        }
        break;
      case 'hook-activation':
      case 'hook-run':
      case 'hook-decision':
        if (!belongsToTarget) break;
        if (human) {
          stderr.write('\n');
          for (const line of formatHookLifecycleEventHuman(ev)) stderr.write(`[hook] ${line}\n`);
        }
        break;
      case 'agent-profile-bound':
      case 'agent-lane-result':
        if (!belongsToTarget) break;
        if (human) stderr.write(`\n[profile] ${formatAgentProfileLifecycleEventHuman(ev)}\n`);
        break;
      case 'agent-turn-start':
        if (!belongsToTarget) break;
        lastNodeStatus = undefined;
        lastNodeError = '';
        break;
      case 'node-start':
        if (!belongsToTarget) break;
        if (human) {
          stderr.write(`\n[node ${ev.nodeId}${ev.provider ? ` · ${ev.provider}/${ev.model ?? ''}` : ''}]\n`);
        }
        break;
      case 'text':
        if (!belongsToTarget) break;
        streamedText += ev.delta.length;
        if (human) {
          if (opts.laneTags === true && ev.nodeId !== lastLaneTagNode) {
            lastLaneTagNode = ev.nodeId;
            stdout.write(`[${ev.nodeId}] `);
          }
          stdout.write(ev.delta);
        }
        break;
      case 'node-end': {
        if (!belongsToTarget) break;
        lastNodeStatus = ev.status;
        lastNodeError = typeof ev.error === 'string' ? ev.error : '';
        if (human) {
          const ms = typeof ev.durationMs === 'number' ? ` in ${(ev.durationMs / 1000).toFixed(1)}s` : '';
          stderr.write(`\n[node ${ev.nodeId} ${ev.status}${ms}] ${usageSummary(ev.usage)}${lastNodeError ? ` · ${lastNodeError}` : ''}\n`);
        }
        break;
      }
      case 'failover':
        if (!belongsToTarget) break;
        if (human) {
          stderr.write(`\n*** ${ev.reason === 'limit' ? 'LIMIT' : 'ERROR'} on ${ev.fromNodeId} — rerouting to ${ev.toNodeId} ***\n`);
        }
        break;
      case 'approval-request':
        if (!belongsToTarget) break;
        pendingRequestIds.add(ev.requestId);
        if (human) stderr.write(`\n[approval required ${ev.requestId} · node ${ev.nodeId}]\n`);
        // The envelope is not sufficient: it may be historical and resolved
        // later in the same replay. Ask the authoritative broker before exit.
        if (currentEvent(seq)) confirmPendingApproval();
        break;
      case 'approval-resolved':
        if (!belongsToTarget) break;
        pendingRequestIds.delete(ev.requestId);
        if (pendingRequestIds.size > 0 && currentEvent(seq)) confirmPendingApproval();
        break;
      case 'run-end': {
        if (targetQueueItemId !== undefined || targetTurnId !== undefined) break;
        const acceptedCurrentTerminal = currentEvent(seq);
        if (acceptedCurrentTerminal) {
          sawRunEnd = true;
          lifecycle.acceptTerminal();
        }
        lastFinalOutput = ev.finalOutput;
        if (ev.status === 'ok') terminalExit = CLI_EXIT_CODE.SUCCESS;
        else if (ev.status === 'limit' || lastNodeStatus === 'limit') {
          terminalExit = CLI_EXIT_CODE.PROVIDER_LIMIT;
        } else if (/timeout/i.test(lastNodeError)) {
          terminalExit = CLI_EXIT_CODE.TIMEOUT;
        } else {
          terminalExit = CLI_EXIT_CODE.RUN_FAILURE;
        }
        if (human) {
          stderr.write(`\n[run-end ${ev.status}] ${usageSummary(ev.totalUsage)}\n`);
          if (terminalExit !== CLI_EXIT_CODE.SUCCESS && streamedText === 0 && ev.finalOutput) {
            stdout.write(`${ev.finalOutput}${ev.finalOutput.endsWith('\n') ? '' : '\n'}`);
          }
        }
        // A current terminal envelope is sufficient durable completion
        // evidence; do not wait for a lagging websocket close. Historical
        // run-end envelopes remain streamable during full attach replay.
        if (acceptedCurrentTerminal || outputMode === 'legacy-jsonl') handle?.close();
        break;
      }
    }
  };

  const reportStreamError = (error: Error): void => {
    streamFailed = true;
    if (!printedWsError) {
      printedWsError = true;
      stderr.write(`${wsErrorMessage(error)}\n`);
    }
  };

  const reconnect = (attempt: number, delayMs: number): void => {
    if (human || attempt === 1) {
      stderr.write(`run stream disconnected; reconnecting in ${delayMs}ms (attempt ${attempt})\n`);
    }
  };

  const unsubscribeTermination = lifecycle.onTerminate(requestTermination);
  if (termination) {
    if (stopPromise) await stopPromise;
    unsubscribeTermination();
    return invocationTerminationExitCode(termination);
  }

  if (outputMode === 'legacy-jsonl') {
    let legacySeq = skipEvents;
    handle = streamRun(
      opts.server,
      runId,
      (event) => {
        legacySeq += 1;
        stdout.write(`${JSON.stringify(event)}\n`);
        consumeEvent(event, legacySeq);
      },
      reportStreamError,
      { skipEvents, onReconnect: reconnect },
    );
  } else {
    handle = streamTaskEvents(
      opts.server,
      runId,
      (envelope, rawEnvelope) => {
        if (outputMode === 'jsonl') stdout.write(`${rawEnvelope}\n`);
        consumeEvent(unwrapTaskEvent(envelope.type, envelope.payload), envelope.seq, envelope.turnId);
      },
      reportStreamError,
      { afterSeq: skipEvents, follow: followTaskStream, onReconnect: reconnect },
    );
  }

  try {
    await handle.done;
    while (approvalCheck) await approvalCheck;
    if (stopPromise) await stopPromise;
  } finally {
    unsubscribeTermination();
  }

  if (termination) return invocationTerminationExitCode(termination);
  if (approvalRequired) return CLI_EXIT_CODE.APPROVAL_REQUIRED;

  let final: Awaited<ReturnType<Api['run']>> | undefined;
  try {
    final = await api.run(runId);
    if (targetQueueItemId === undefined && targetTurnId === undefined && typeof final.finalOutput === 'string') {
      lastFinalOutput = final.finalOutput;
    }
  } catch (error) {
    if (!targetTerminalAccepted()) {
      stderr.write(`run stream ended and durable state could not be read: ${error instanceof Error ? error.message : String(error)}\n`);
      return CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
    }
  }

  if (targetQueueItemId === undefined && targetTurnId === undefined && final && (final.status === 'waiting_approval' || pendingRequestIds.size > 0)) {
    try {
      const pending = await api.pendingApprovals(runId);
      if (pending.length > 0) {
        stderr.write(`task ${runId} requires operator approval; task remains pending\n`);
        stderr.write(approvalResumeGuidance(runId, pending[0]?.requestId));
        return CLI_EXIT_CODE.APPROVAL_REQUIRED;
      }
    } catch (error) {
      stderr.write(`could not reconcile pending approval state: ${error instanceof Error ? error.message : String(error)}\n`);
      return CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
    }
  }
  if (targetQueueItemId === undefined && targetTurnId === undefined) {
    if (final?.status === 'interrupted' || final?.status === 'stopped') {
      terminalExit = CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE;
    } else if (!sawRunEnd && final?.status === 'ok') {
      terminalExit = CLI_EXIT_CODE.SUCCESS;
    } else if (!sawRunEnd && final?.status === 'error') {
      terminalExit = /timeout/i.test(String(final.error ?? ''))
        ? CLI_EXIT_CODE.TIMEOUT
        : lastNodeStatus === 'limit'
          ? CLI_EXIT_CODE.PROVIDER_LIMIT
          : CLI_EXIT_CODE.RUN_FAILURE;
    } else if (!sawRunEnd && final?.status === 'running') {
      terminalExit = CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
    } else if (!sawRunEnd && !final) {
      terminalExit = CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
    }
  }
  if ((targetQueueItemId !== undefined || targetTurnId !== undefined) && !sawTargetTerminal) {
    terminalExit = CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
  } else if (streamFailed && !targetTerminalAccepted()) terminalExit = CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;

  if (outputMode === 'final' && lastFinalOutput) {
    stdout.write(`${lastFinalOutput}${lastFinalOutput.endsWith('\n') ? '' : '\n'}`);
  }
  return terminalExit;
}

/** Execute one scriptable task mutation or attach-only observation. */
export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  // Constructed before any parsing, stdin read, upload, or server preflight so
  // --timeout is an invocation wall deadline rather than merely a stream timer.
  const lifecycle = createInvocationLifecycle(opts);
  try {
    return await runHeadlessWithLifecycle(opts, lifecycle);
  } finally {
    lifecycle.dispose();
  }
}
